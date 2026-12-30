import * as THREE from 'three';
import {
  getJacketPalette,
  NPC_HAIR_PALETTE,
  NPC_INNER_SHIRT_PALETTE,
  NPC_PANTS_PALETTE,
  type PedestrianGender,
  type PedestrianWalkStyle,
} from '@/engine/pedestrians/PedestrianGeometries';
import type {
  PedestrianObstacleGuard,
  PedestrianPath,
} from '@/engine/pedestrians/PedestrianGraphBuilder';
import type { PedestrianAgent } from '@/engine/pedestrians/PedestrianTypes';

/**
 * 行人路径容量调度器
 * 托管全城步行路径数组、双向走廊实时人数占用、均匀防扎堆布点、路口低密度分流与视距外回流调度
 */
export class PedestrianRouteScheduler {
  private paths: PedestrianPath[] = [];
  private pathOccupancy: Int32Array = new Int32Array(0);

  public setPaths(paths: PedestrianPath[]): void {
    this.paths = paths;
    this.pathOccupancy = new Int32Array(paths.length);
  }

  public getPathCount(): number {
    return this.paths.length;
  }

  public getPath(pathId: number): PedestrianPath {
    return this.paths[pathId];
  }

  public setAgentPath(ag: PedestrianAgent, nextPathId: number, nextS: number): void {
    if (ag.pathId >= 0 && ag.pathId < this.pathOccupancy.length) {
      this.pathOccupancy[ag.pathId] = Math.max(0, this.pathOccupancy[ag.pathId] - 1);
    }
    ag.pathId = nextPathId;
    ag.s = nextS;
    if (nextPathId >= 0 && nextPathId < this.pathOccupancy.length) {
      this.pathOccupancy[nextPathId] += 1;
    }
  }

  /**
   * 按商圈/地标热点聚集梯度（热点容量 3 倍于静街）投放全城行人，
   * 并自动编组约 28% 双人结伴同行及初始地标/摊点驻足观景姿态，兼顾烟火气与零穿模防扎堆
   */
  public spawnUniformly(
    totalCount: number,
    outAgents: PedestrianAgent[],
    guard: PedestrianObstacleGuard | null = null,
  ): void {
    const pathCaps = this.paths.map((p) =>
      p.isHotspot
        ? Math.max(2, Math.floor(p.totalLength / 7.5))
        : Math.max(1, Math.floor(p.totalLength / 21)),
    );
    const assignedPerPath = new Int32Array(this.paths.length);
    const pathWeight = (p: PedestrianPath): number =>
      p.totalLength * (p.isHotspot ? (p.isElevatedWalkway ? 6.2 : 4.4) : 1.0);
    const totalWeight = this.paths.reduce((acc, p) => acc + pathWeight(p), 0);

    const pickSpreadPath = (seed: number, preferHotspot = false): number => {
      for (let attempt = 0; attempt < 28; attempt += 1) {
        const u = ((seed * 0.6180339887 + attempt * 0.2718281828) % 1) * totalWeight;
        let acc = 0;
        for (let pid = 0; pid < this.paths.length; pid += 1) {
          acc += pathWeight(this.paths[pid]);
          if (acc >= u) {
            if (
              assignedPerPath[pid] < pathCaps[pid] &&
              (!preferHotspot || this.paths[pid].isHotspot)
            ) {
              return pid;
            }
            break;
          }
        }
      }
      // 确定性选择当前每米密度最低的合法路径，保持全城人群空间均衡
      let bestId = 0;
      let bestDensity = Infinity;
      for (let pid = 0; pid < this.paths.length; pid += 1) {
        const p = this.paths[pid];
        const weightDiv = p.isHotspot ? Math.max(8, p.totalLength * 2.6) : Math.max(14, p.totalLength);
        const density = assignedPerPath[pid] / weightDiv;
        if (density < bestDensity) {
          bestDensity = density;
          bestId = pid;
        }
      }
      return bestId;
    };

    const makeAgent = (
      id: number,
      chosenPathId: number,
      chosenS: number,
      pos: THREE.Vector3,
      fwd: THREE.Vector3,
      lateralOffset: number,
      companionId: number,
      companionSide: -1 | 0 | 1,
      syncedSpeed?: number,
    ): PedestrianAgent => {
      const gender: PedestrianGender = (id + (companionSide === 1 ? 1 : 0)) % 2 === 0 ? 'male' : 'female';
      const walkStyle: PedestrianWalkStyle = (id * 5) % 9 < 5 ? 'primary' : 'relaxed';
      const jacketPalette = getJacketPalette(gender);
      const jacketIdx = Math.floor(id / 2) % jacketPalette.length;
      const innerIdx = (id * 3) % NPC_INNER_SHIRT_PALETTE.length;
      const pantsIdx = (id * 3) % NPC_PANTS_PALETTE.length;
      const hairIdx = id % NPC_HAIR_PALETTE.length;

      const jitter = ((id * 19) % 7) * 0.025;
      const baseWalk =
        syncedSpeed ??
        (gender === 'male'
          ? walkStyle === 'primary'
            ? 1.32 + jitter
            : 1.02 + jitter * 0.8
          : walkStyle === 'primary'
            ? 1.24 + jitter * 0.85
            : 0.96 + jitter * 0.8);
      const heightScale = 0.96 + ((id * 17) % 9) * 0.01;
      const isHotspot = this.paths[chosenPathId]?.isHotspot ?? false;
      const initialPause = isHotspot && id % 6 === 0 ? 4.0 + ((id * 31) % 6) : 0;

      return {
        id,
        gender,
        walkStyle,
        idleStyle: initialPause > 0 ? (id % 12 === 0 ? 'wait' : 'phone') : 'wait',
        pathId: chosenPathId,
        s: chosenS,
        speedMs: initialPause > 0 ? 0 : baseWalk,
        baseWalkSpeedMs: baseWalk,
        speedDriftFactor: 0.92 + ((id * 23) % 9) * 0.024,
        pauseTimerSec: initialPause,
        pauseTargetYaw: null,
        nextBehaviorSec: 4.5 + ((id * 29) % 13),
        companionId,
        companionSide,
        gaitPhase: (id * 1.17) % (Math.PI * 2),
        heightScale,
        jacketColorIndex: jacketIdx,
        innerColorIndex: innerIdx,
        pantsColorIndex: pantsIdx,
        hairColorIndex: hairIdx,
        lateralOffset,
        detourSide: 0,
        detourHoldSec: 0,
        stuckTimerSec: 0,
        yieldTurnCooldownSec: 0,
        recycleCooldownSec: 0,
        startleTimerSec: 0,
        carriesUmbrella: id % 10 !== 0,
        position: pos,
        groundNormal: new THREE.Vector3(0, 1, 0),
        forward: fwd,
        yaw: Math.atan2(fwd.x, fwd.z),
      };
    };

    let i = 0;
    while (i < totalCount) {
      const wantPair = i + 1 < totalCount && i % 7 === 0;
      let chosenPathId = pickSpreadPath(i + 1, wantPair);
      let chosenS = 0;
      const pos = new THREE.Vector3();
      const fwd = new THREE.Vector3();

      for (let retry = 0; retry < 14; retry += 1) {
        if (retry > 0) {
          chosenPathId = pickSpreadPath(i + 1 + retry * 37, wantPair && retry < 8);
        }
        const path = this.paths[chosenPathId];
        const minDist = path.isHotspot ? 2.4 : 5.4;
        const minDistSq = minDist * minDist;
        const slotIndex = assignedPerPath[chosenPathId];
        const cap = Math.max(1, pathCaps[chosenPathId]);
        const frac = THREE.MathUtils.clamp(
          (slotIndex + 0.5 + (((i * 13 + retry * 7) % 10) - 5) * 0.04) / cap,
          0.08,
          0.92,
        );
        chosenS = path.totalLength * frac;
        this.samplePose(path, chosenS, pos, fwd);

        let tooClose = false;
        for (let k = 0; k < outAgents.length; k += 1) {
          const other = outAgents[k];
          if (Math.abs(other.position.y - pos.y) < 2.4) {
            const dx = other.position.x - pos.x;
            const dz = other.position.z - pos.z;
            if (dx * dx + dz * dz < minDistSq) {
              tooClose = true;
              break;
            }
          }
        }
        if (!tooClose) {
          break;
        }
      }

      const path = this.paths[chosenPathId];
      if (wantPair && path.totalLength >= 16) {
        const rightX = -fwd.z;
        const rightZ = fwd.x;
        const pairLat = 0.42;
        const candAx = pos.x - rightX * pairLat;
        const candAz = pos.z - rightZ * pairLat;
        const latA =
          !guard || !guard.isDetourBlocked(candAx, pos.y, candAz, path.isElevatedWalkway)
            ? -pairLat
            : 0;
        const posA = pos.clone();
        posA.x += rightX * latA;
        posA.z += rightZ * latA;
        const posB = new THREE.Vector3();
        const fwdB = new THREE.Vector3();
        const sB = THREE.MathUtils.clamp(chosenS - 0.28, 0.2, Math.max(0.4, path.totalLength - 0.2));
        this.samplePose(path, sB, posB, fwdB);
        const candBx = posB.x + rightX * pairLat;
        const candBz = posB.z + rightZ * pairLat;
        const latB =
          !guard || !guard.isDetourBlocked(candBx, posB.y, candBz, path.isElevatedWalkway)
            ? pairLat
            : 0;
        posB.x += rightX * latB;
        posB.z += rightZ * latB;

        const pairSpeed = 1.06 + ((i * 13) % 5) * 0.045;
        const agA = makeAgent(i, chosenPathId, chosenS, posA, fwd, latA, i + 1, -1, pairSpeed);
        const agB = makeAgent(i + 1, chosenPathId, sB, posB, fwdB, latB, i, 1, pairSpeed);
        agB.pauseTimerSec = agA.pauseTimerSec;
        agB.idleStyle = agA.idleStyle;
        outAgents.push(agA, agB);
        assignedPerPath[chosenPathId] += 2;
        this.pathOccupancy[chosenPathId] += 2;
        i += 2;
      } else {
        const ag = makeAgent(i, chosenPathId, chosenS, pos, fwd, 0, -1, 0);
        outAgents.push(ag);
        assignedPerPath[chosenPathId] += 1;
        this.pathOccupancy[chosenPathId] += 1;
        i += 1;
      }
    }
  }

  /** 行人到达当前路段末端时按双向走廊最低密度路由至下一段或原地平滑折返 */
  public advanceToNextPath(
    ag: PedestrianAgent,
    agents: PedestrianAgent[],
    focusPos: THREE.Vector3,
  ): void {
    const prevPath = this.paths[ag.pathId];
    if (
      prevPath.isHotspot &&
      Math.random() < 0.16 &&
      !this.hasNearbyPausedAgent(agents, ag.position, 10.0)
    ) {
      ag.pauseTimerSec = 3.0 + Math.random() * 3.0;
      ag.idleStyle = 'phone';
    }

    if (prevPath.nextPaths.length > 0) {
      const candPos = new THREE.Vector3();
      const candFwd = new THREE.Vector3();
      const isSpotClear = (x: number, y: number, z: number): boolean => {
        const minR2 = 1.05 * 1.05;
        for (let k = 0; k < agents.length; k += 1) {
          const other = agents[k];
          if (other.id === ag.id || Math.abs(other.position.y - y) > 2.2) {
            continue;
          }
          const dx = other.position.x - x;
          const dz = other.position.z - z;
          if (dx * dx + dz * dz < minR2) {
            return false;
          }
        }
        return true;
      };

      const ranked = [...prevPath.nextPaths]
        .map((candId) => {
          const p = this.paths[candId];
          const density =
            (this.getCorridorOccupancy(candId) + Math.random() * 0.6) / Math.max(12, p.totalLength);
          return { candId, density };
        })
        .sort((a, b) => a.density - b.density);

      for (const { candId } of ranked) {
        const nextPath = this.paths[candId];
        for (const entryS of [0.4, 1.55, 2.7]) {
          if (entryS >= nextPath.totalLength - 0.5) {
            continue;
          }
          this.samplePose(nextPath, entryS, candPos, candFwd);
          if (isSpotClear(candPos.x, candPos.y, candPos.z)) {
            this.setAgentPath(ag, candId, entryS);
            ag.lateralOffset = 0;
            return;
          }
        }
      }
    }

    // 处于视野中远距且在过饱和断头短桩处折返时直接回流至周边低密度人行道，杜绝断头扎堆
    if (
      ag.position.distanceToSquared(focusPos) > 34 * 34 &&
      this.getCorridorOccupancy(ag.pathId) > this.getCorridorCapacity(ag.pathId)
    ) {
      this.relocateNearFocus(ag, agents, focusPos);
      return;
    }

    const revCand = ag.pathId % 2 === 0 ? ag.pathId + 1 : ag.pathId - 1;
    if (revCand >= 0 && revCand < this.paths.length) {
      this.setAgentPath(ag, revCand, 0.35);
      // 反向折返时保持同一物理世界侧位置（局部 lateralOffset 取反），避免单帧跳回中线撞脸
      ag.lateralOffset = -ag.lateralOffset;
    } else {
      ag.s = 0.35;
    }
  }

  /** 将远离焦点的行人优先回流至周边 16~152m 未满载热点广场/人行道 */
  public relocateNearFocus(
    ag: PedestrianAgent,
    agents: PedestrianAgent[],
    focusPos: THREE.Vector3,
  ): boolean {
    const minR2 = 16 * 16;
    const maxR2 = 152 * 152;
    const coarseMaxR2 = 210 * 210;
    const startOffset = (ag.id * 17 + Math.floor(ag.gaitPhase * 10)) % this.paths.length;

    let bestPathId = -1;
    let bestS = 0;
    let bestScore = Infinity;
    const candPos = new THREE.Vector3();
    const candFwd = new THREE.Vector3();

    for (let step = 0; step < this.paths.length; step += 1) {
      const candId = (startOffset + step) % this.paths.length;
      const p = this.paths[candId];
      if (this.getCorridorOccupancy(candId) >= this.getCorridorCapacity(candId)) {
        continue;
      }

      const mid = p.points[p.points.length >> 1];
      const mdx = mid.x - focusPos.x;
      const mdz = mid.z - focusPos.z;
      if (mdx * mdx + mdz * mdz > coarseMaxR2) {
        continue;
      }

      const frac = 0.14 + ((ag.id * 0.37 + step * 0.19) % 0.72);
      const s = p.totalLength * frac;
      this.samplePose(p, s, candPos, candFwd);
      const d2 = candPos.distanceToSquared(focusPos);
      if (d2 < minR2 || d2 > maxR2) {
        continue;
      }

      const clearDist = p.isHotspot ? 2.6 : 6.2;
      const clearDistSq = clearDist * clearDist;
      let crowded = false;
      for (let j = 0; j < agents.length; j += 1) {
        if (j === ag.id) {
          continue;
        }
        const other = agents[j];
        if (Math.abs(other.position.y - candPos.y) < 2.5) {
          const dx = other.position.x - candPos.x;
          const dz = other.position.z - candPos.z;
          if (dx * dx + dz * dz < clearDistSq) {
            crowded = true;
            break;
          }
        }
      }
      if (crowded) {
        continue;
      }

      const density =
        this.getCorridorOccupancy(candId) /
        Math.max(10, p.isHotspot ? p.totalLength * 2.5 : p.totalLength);
      const deadEndPenalty = p.nextPaths.length === 0 && !p.isElevatedWalkway ? 0.04 : 0;
      const hotspotBonus = p.isHotspot ? -0.08 : 0;
      const score = density + deadEndPenalty + hotspotBonus;
      if (score < bestScore) {
        bestScore = score;
        bestPathId = candId;
        bestS = s;
      }
    }

    if (bestPathId >= 0) {
      this.setAgentPath(ag, bestPathId, bestS);
      ag.lateralOffset = 0;
      ag.detourSide = 0;
      ag.detourHoldSec = 0;
      ag.stuckTimerSec = 0;
      ag.pauseTimerSec = 0;
      ag.pauseTargetYaw = null;
      this.samplePose(this.paths[bestPathId], bestS, ag.position, ag.forward);
      ag.yaw = Math.atan2(ag.forward.x, ag.forward.z);
      return true;
    }
    return false;
  }

  /** 二分查找弧长区间并线性插值路径世界坐标与水平切向量 */
  public samplePose(
    path: PedestrianPath,
    s: number,
    outPos: THREE.Vector3,
    outFwd: THREE.Vector3,
  ): void {
    const clamped = Math.max(0, Math.min(path.totalLength, s));
    let low = 0;
    let high = path.cumLengths.length - 1;
    while (low < high - 1) {
      const mid = (low + high) >> 1;
      if (path.cumLengths[mid] <= clamped) {
        low = mid;
      } else {
        high = mid;
      }
    }
    const s0 = path.cumLengths[low];
    const s1 = path.cumLengths[high];
    const t = (clamped - s0) / Math.max(1e-4, s1 - s0);
    const p0 = path.points[low];
    const p1 = path.points[high];
    outPos.lerpVectors(p0, p1, t);
    outFwd.subVectors(p1, p0);
    outFwd.y = 0;
    if (outFwd.lengthSq() > 1e-5) {
      outFwd.normalize();
    } else {
      outFwd.set(0, 0, 1);
    }
  }

  private hasNearbyPausedAgent(
    agents: PedestrianAgent[],
    pos: THREE.Vector3,
    minDist: number,
  ): boolean {
    const r2 = minDist * minDist;
    for (let i = 0; i < agents.length; i += 1) {
      const other = agents[i];
      if (other.pauseTimerSec <= 0 || Math.abs(other.position.y - pos.y) > 2.5) {
        continue;
      }
      const dx = other.position.x - pos.x;
      const dz = other.position.z - pos.z;
      if (dx * dx + dz * dz < r2) {
        return true;
      }
    }
    return false;
  }

  private getCorridorOccupancy(pathId: number): number {
    const evenId = pathId & ~1;
    const oddId = evenId + 1;
    const a = evenId < this.pathOccupancy.length ? this.pathOccupancy[evenId] : 0;
    const b = oddId < this.pathOccupancy.length ? this.pathOccupancy[oddId] : 0;
    return a + b;
  }

  private getCorridorCapacity(pathId: number): number {
    const p = this.paths[pathId];
    return p.isHotspot
      ? Math.max(2, Math.floor(p.totalLength / 7.5))
      : Math.max(1, Math.floor(p.totalLength / 21));
  }
}
