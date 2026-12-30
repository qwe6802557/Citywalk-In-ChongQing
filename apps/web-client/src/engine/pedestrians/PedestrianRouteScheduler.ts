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
        ? Math.max(2, Math.floor(p.totalLength / 14))
        : Math.max(1, Math.floor(p.totalLength / 28)),
    );
    const assignedPerPath = new Int32Array(this.paths.length);
    const pathWeight = (p: PedestrianPath): number =>
      p.totalLength * (p.isHotspot ? (p.isElevatedWalkway ? 3.4 : 2.3) : 1.0);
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

      for (let retry = 0; retry < 20; retry += 1) {
        if (retry > 0) {
          chosenPathId = pickSpreadPath(i + 1 + retry * 37, wantPair && retry < 10);
        }
        const path = this.paths[chosenPathId];
        const minDist = path.isHotspot ? 3.8 : 6.8;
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
        let localCount = 0;
        const localCap = path.isHotspot ? 1 : 1;
        for (let k = 0; k < outAgents.length; k += 1) {
          const other = outAgents[k];
          if (Math.abs(other.position.y - pos.y) < 2.4) {
            const dx = other.position.x - pos.x;
            const dz = other.position.z - pos.z;
            const d2 = dx * dx + dz * dz;
            if (d2 < minDistSq) {
              tooClose = true;
              break;
            }
            if (d2 < 4.8 * 4.8) {
              localCount += 1;
              if (localCount >= localCap) {
                tooClose = true;
                break;
              }
            }
          }
        }
        if (!tooClose) {
          break;
        }
      }

      const path = this.paths[chosenPathId];
      if (wantPair && path.totalLength >= 18) {
        const rightX = -fwd.z;
        const rightZ = fwd.x;
        const pairLat = 0.46;
        const candAx = pos.x - rightX * pairLat;
        const candAz = pos.z - rightZ * pairLat;
        const aClear = !guard || !guard.isDetourBlocked(candAx, pos.y, candAz, path.isElevatedWalkway);
        const posB = new THREE.Vector3();
        const fwdB = new THREE.Vector3();
        const sB = THREE.MathUtils.clamp(chosenS - 0.3, 0.25, Math.max(0.5, path.totalLength - 0.25));
        this.samplePose(path, sB, posB, fwdB);
        const candBx = posB.x + rightX * pairLat;
        const candBz = posB.z + rightZ * pairLat;
        const bClear = !guard || !guard.isDetourBlocked(candBx, posB.y, candBz, path.isElevatedWalkway);
        // 仅当左右双侧均满足安全横向净空（间距 >= 0.92m）时编组并肩同行，否则退回单人杜绝出生贴身重影
        if (aClear && bClear) {
          const posA = pos.clone();
          posA.x = candAx;
          posA.z = candAz;
          posB.x = candBx;
          posB.z = candBz;
          const pairSpeed = 1.06 + ((i * 13) % 5) * 0.045;
          const agA = makeAgent(i, chosenPathId, chosenS, posA, fwd, -pairLat, i + 1, -1, pairSpeed);
          const agB = makeAgent(i + 1, chosenPathId, sB, posB, fwdB, pairLat, i, 1, pairSpeed);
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
      } else {
        const ag = makeAgent(i, chosenPathId, chosenS, pos, fwd, 0, -1, 0);
        outAgents.push(ag);
        assignedPerPath[chosenPathId] += 1;
        this.pathOccupancy[chosenPathId] += 1;
        i += 1;
      }
    }
  }

  /** 统计候选落点给定水平半径内同楼层已有行人数，防止跨路径汇聚形成路口扎堆 */
  public countLocalNeighbors(
    agents: readonly PedestrianAgent[],
    excludeId: number,
    x: number,
    y: number,
    z: number,
    radius: number,
  ): number {
    const r2 = radius * radius;
    let count = 0;
    for (let k = 0; k < agents.length; k += 1) {
      const other = agents[k];
      if (other.id === excludeId || Math.abs(other.position.y - y) > 2.2) {
        continue;
      }
      const dx = other.position.x - x;
      const dz = other.position.z - z;
      if (dx * dx + dz * dz < r2) {
        count += 1;
      }
    }
    return count;
  }

  /** 行人到达当前路段末端时按双向走廊限容与局部密度门控分流至下一段或安全折返 */
  public advanceToNextPath(
    ag: PedestrianAgent,
    agents: PedestrianAgent[],
    focusPos: THREE.Vector3,
  ): void {
    const prevPath = this.paths[ag.pathId];
    if (
      prevPath.isHotspot &&
      Math.random() < 0.14 &&
      !this.hasNearbyPausedAgent(agents, ag.position, 11.0)
    ) {
      ag.pauseTimerSec = 3.0 + Math.random() * 2.8;
      ag.idleStyle = 'phone';
    }

    const candPos = new THREE.Vector3();
    const candFwd = new THREE.Vector3();
    const isSpotClear = (x: number, y: number, z: number, minGap: number, maxCluster: number): boolean => {
      const minR2 = minGap * minGap;
      let clusterCount = 0;
      for (let k = 0; k < agents.length; k += 1) {
        const other = agents[k];
        if (other.id === ag.id || Math.abs(other.position.y - y) > 2.2) {
          continue;
        }
        const dx = other.position.x - x;
        const dz = other.position.z - z;
        const d2 = dx * dx + dz * dz;
        if (d2 < minR2) {
          return false;
        }
        if (d2 < 4.5 * 4.5) {
          clusterCount += 1;
          if (clusterCount >= maxCluster) {
            return false;
          }
        }
      }
      return true;
    };

    if (prevPath.nextPaths.length > 0) {
      const ranked = [...prevPath.nextPaths]
        .map((candId) => {
          const p = this.paths[candId];
          const occ = this.getCorridorOccupancy(candId);
          const cap = this.getCorridorCapacity(candId);
          const overCapPenalty = occ >= cap ? 2.5 : 0;
          const density = (occ + Math.random() * 0.5) / Math.max(14, p.totalLength) + overCapPenalty;
          return { candId, density, occ, cap };
        })
        .sort((a, b) => a.density - b.density);

      for (const { candId, occ, cap } of ranked) {
        if (occ >= cap + 1) {
          continue;
        }
        const nextPath = this.paths[candId];
        const clusterLimit = nextPath.isHotspot ? 2 : 2;
        for (const entryS of [0.55, 2.25, 3.9]) {
          if (entryS >= nextPath.totalLength - 0.6) {
            continue;
          }
          this.samplePose(nextPath, entryS, candPos, candFwd);
          if (isSpotClear(candPos.x, candPos.y, candPos.z, 2.35, clusterLimit)) {
            this.setAgentPath(ag, candId, entryS);
            ag.lateralOffset = 0;
            return;
          }
        }
      }
    }

    // 中远距断头或周边走廊已饱和时直接回流至空旷低密度人行道，从源头杜绝路口/断头扎堆
    if (ag.position.distanceToSquared(focusPos) > 26 * 26) {
      if (this.relocateNearFocus(ag, agents, focusPos)) {
        return;
      }
    }

    const revCand = ag.pathId % 2 === 0 ? ag.pathId + 1 : ag.pathId - 1;
    if (revCand >= 0 && revCand < this.paths.length) {
      const revPath = this.paths[revCand];
      for (const entryS of [0.45, 1.85, 3.25]) {
        if (entryS >= revPath.totalLength - 0.5) {
          continue;
        }
        this.samplePose(revPath, entryS, candPos, candFwd);
        if (isSpotClear(candPos.x, candPos.y, candPos.z, 2.0, 2)) {
          this.setAgentPath(ag, revCand, entryS);
          // 反向折返时保持同一物理世界侧位置（局部 lateralOffset 取反），避免单帧跳回中线撞脸
          ag.lateralOffset = -ag.lateralOffset;
          return;
        }
      }
      // 折返口临时拥堵时原地短暂等候腾出净空，禁止硬叠到 s=0.35
      ag.s = Math.max(0.25, prevPath.totalLength - 0.35);
      ag.speedMs = 0;
      ag.pauseTimerSec = 0.75;
      ag.idleStyle = 'wait';
    } else {
      ag.s = 0.35;
    }
  }

  /** 将远离焦点或陷入过密区的行人优先回流至周边 24~220m 未满载人行道 */
  public relocateNearFocus(
    ag: PedestrianAgent,
    agents: PedestrianAgent[],
    focusPos: THREE.Vector3,
  ): boolean {
    const minR2 = 24 * 24;
    const maxR2 = 220 * 220;
    const coarseMaxR2 = 280 * 280;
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

      const clearDist = p.isHotspot ? 4.4 : 7.2;
      const clearDistSq = clearDist * clearDist;
      const localCap = p.isHotspot ? 2 : 1;
      let localCount = 0;
      let crowded = false;
      for (let j = 0; j < agents.length; j += 1) {
        if (agents[j].id === ag.id) {
          continue;
        }
        const other = agents[j];
        if (Math.abs(other.position.y - candPos.y) < 2.5) {
          const dx = other.position.x - candPos.x;
          const dz = other.position.z - candPos.z;
          const od2 = dx * dx + dz * dz;
          if (od2 < clearDistSq) {
            crowded = true;
            break;
          }
          if (od2 < 6.0 * 6.0) {
            localCount += 1;
            if (localCount >= localCap) {
              crowded = true;
              break;
            }
          }
        }
      }
      if (crowded) {
        continue;
      }

      const density =
        this.getCorridorOccupancy(candId) /
        Math.max(12, p.isHotspot ? p.totalLength * 1.8 : p.totalLength);
      const deadEndPenalty = p.nextPaths.length === 0 && !p.isElevatedWalkway ? 0.05 : 0;
      const hotspotBonus = p.isHotspot ? -0.04 : 0;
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

  /** 当焦点周边人行道局部饱和时，全城扫描视距外完全空旷的低密度走廊承接疏散行人，确保零长效扎堆 */
  public relocateAnywhereQuiet(
    ag: PedestrianAgent,
    agents: PedestrianAgent[],
    focusPos: THREE.Vector3,
  ): boolean {
    const minFocusR2 = 22 * 22;
    const startOffset = (ag.id * 31 + Math.floor(ag.gaitPhase * 17)) % this.paths.length;
    const candPos = new THREE.Vector3();
    const candFwd = new THREE.Vector3();

    for (let step = 0; step < this.paths.length; step += 1) {
      const candId = (startOffset + step) % this.paths.length;
      const p = this.paths[candId];
      if (this.getCorridorOccupancy(candId) >= this.getCorridorCapacity(candId)) {
        continue;
      }
      const s = p.totalLength * (0.2 + ((ag.id * 0.29 + step * 0.13) % 0.6));
      this.samplePose(p, s, candPos, candFwd);
      if (candPos.distanceToSquared(focusPos) < minFocusR2) {
        continue;
      }
      if (this.countLocalNeighbors(agents, ag.id, candPos.x, candPos.y, candPos.z, 6.5) > 0) {
        continue;
      }
      this.setAgentPath(ag, candId, s);
      ag.lateralOffset = 0;
      ag.detourSide = 0;
      ag.detourHoldSec = 0;
      ag.stuckTimerSec = 0;
      ag.pauseTimerSec = 0;
      ag.pauseTargetYaw = null;
      ag.position.copy(candPos);
      ag.forward.copy(candFwd);
      ag.yaw = Math.atan2(candFwd.x, candFwd.z);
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
      ? Math.max(2, Math.floor(p.totalLength / 14))
      : Math.max(1, Math.floor(p.totalLength / 28));
  }
}
