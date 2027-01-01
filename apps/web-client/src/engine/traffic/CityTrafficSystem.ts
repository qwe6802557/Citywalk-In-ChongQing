import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import type { TrafficLaneDescriptor } from '@/engine/traffic/signals/IntersectionDetector';
import type { TrafficSignalQuery } from '@/engine/traffic/signals/TrafficSignalSystem';
import { TrafficBatchRenderer } from '@/engine/traffic/TrafficBatchRenderer';
import {
  TrafficLaneGraph,
  type AiVehicleAgent,
  type TrafficRoadSurfaceSampler,
} from '@/engine/traffic/TrafficLaneGraph';
import type { LightingPreset } from '@/game/types';

/** 投递给 Rapier3D 物理分级唤醒池的近距 AI 车辆刚体姿态契约 */
export interface TrafficColliderPose {
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  isBus?: boolean;
}

/** 投递给 3D 小地图雷达的近距动态车流光点契约 */
export interface RadarTrafficDot {
  x: number;
  y: number;
  z: number;
  isTaxi: boolean;
  isBus?: boolean;
}

/**
 * 山城立体路网 AI 车流仿真系统
 * 依托 TrafficLaneGraph 有向立体车道与 TrafficBatchRenderer 合批渲染器，
 * 执行 IDM 纵向跟车防追尾、信号灯排队、跨路口互撞拦截、玩家避让与鸣笛提速礼让
 */
export class CityTrafficSystem {
  private readonly laneGraph = new TrafficLaneGraph();
  private readonly batchRenderer = new TrafficBatchRenderer();
  private readonly agents: AiVehicleAgent[] = [];
  private signalQuery: TrafficSignalQuery | null = null;

  private readonly lookMat = new THREE.Matrix4();
  private readonly targetQuat = new THREE.Quaternion();
  private readonly upVec = new THREE.Vector3(0, 1, 0);
  private readonly tempA = new THREE.Vector3();
  private readonly tempB = new THREE.Vector3();
  private readonly tempDiff = new THREE.Vector3();

  private static readonly VEHICLE_COUNT = 48;
  private static readonly BUS_COUNT = 8;

  public async initialize(
    scene: THREE.Scene,
    roads: RadarRoadSegment[],
    assetLoader: AssetLoader,
    sampleRoadSurface: TrafficRoadSurfaceSampler,
  ): Promise<void> {
    this.laneGraph.buildFromRoads(roads, sampleRoadSurface);
    await this.batchRenderer.initialize(
      scene,
      assetLoader,
      CityTrafficSystem.VEHICLE_COUNT,
      CityTrafficSystem.BUS_COUNT,
    );
    this.spawnVehicles();
    this.batchRenderer.applyInitialColors(this.agents);
    this.batchRenderer.updateBuffers(this.agents);
  }

  public getLaneDescriptors(): readonly TrafficLaneDescriptor[] {
    return this.laneGraph.lanes;
  }

  public setSignalQuery(query: TrafficSignalQuery | null): void {
    this.signalQuery = query;
  }

  public update(
    dt: number,
    activeObstacles: THREE.Vector3[],
    focusRefPos: THREE.Vector3,
    hornPulse?: { position: THREE.Vector3; forward: THREE.Vector3 } | null,
  ): void {
    if (this.agents.length === 0) {
      return;
    }

    if (hornPulse) {
      for (const ag of this.agents) {
        this.tempDiff.subVectors(ag.position, hornPulse.position);
        if (Math.abs(this.tempDiff.y) > 4.0) {
          continue;
        }
        const fwd = this.tempDiff.dot(hornPulse.forward);
        if (fwd > 2.5 && fwd < 30) {
          const latSq = Math.max(0, this.tempDiff.lengthSq() - fwd * fwd);
          if (latSq < 25 && ag.forward.dot(hornPulse.forward) > 0.45) {
            ag.hornYieldTimerSec = 2.6;
          }
        }
      }
    }

    // 按当前所在车道分组排序，实现 O(1) 前车车距检测
    const laneOccupancy = new Map<number, AiVehicleAgent[]>();
    for (const ag of this.agents) {
      const list = laneOccupancy.get(ag.laneId);
      if (list) {
        list.push(ag);
      } else {
        laneOccupancy.set(ag.laneId, [ag]);
      }
    }
    for (const list of laneOccupancy.values()) {
      list.sort((a, b) => a.s - b.s);
    }

    const orientLerp = 1 - Math.exp(-11 * dt);

    for (const ag of this.agents) {
      const lane = this.laneGraph.lanes[ag.laneId];
      const sameLaneList = laneOccupancy.get(ag.laneId) ?? [];
      const myIdx = sameLaneList.indexOf(ag);

      let minGap = Infinity;
      let leadSpeed = ag.desiredSpeedMs;

      if (myIdx >= 0 && myIdx < sameLaneList.length - 1) {
        const ahead = sameLaneList[myIdx + 1];
        const combinedHalf = (ag.lengthMeters + ahead.lengthMeters) * 0.5 + 0.55;
        minGap = ahead.s - ag.s - combinedHalf;
        leadSpeed = ahead.speedMs;
      } else if (ag.nextLaneId >= 0) {
        const remainOnCurrent = lane.totalLength - ag.s;
        if (remainOnCurrent < 24) {
          const nextList = laneOccupancy.get(ag.nextLaneId);
          if (nextList && nextList.length > 0) {
            const firstNext = nextList[0];
            const combinedHalf = (ag.lengthMeters + firstNext.lengthMeters) * 0.5 + 0.55;
            minGap = remainOnCurrent + firstNext.s - combinedHalf;
            leadSpeed = firstNext.speedMs;
          }
        }
      }

      let clippedObstacle = false;
      for (const obstacle of activeObstacles) {
        this.tempDiff.subVectors(obstacle, ag.position);
        if (Math.abs(this.tempDiff.y) < 4.2) {
          const distXZ = Math.hypot(this.tempDiff.x, this.tempDiff.z);
          // 若 AI 社会车因玩家瞬移或窄路错车已落入玩家/停放载具包围盒内，立即回收至远端入口车道杜绝钻车底顶飞
          if (distXZ < ag.lengthMeters * 0.5 + 3.4) {
            this.recycleAgentToEntry(ag, focusRefPos);
            clippedObstacle = true;
            break;
          }
          const fwdDist = this.tempDiff.dot(ag.forward);
          if (fwdDist > -3.5 && fwdDist < 34) {
            const latSq = Math.max(0, this.tempDiff.lengthSq() - fwdDist * fwdDist);
            if (latSq < 12.25) {
              const obsGap = Math.max(0, fwdDist - (ag.lengthMeters * 0.5 + 5.6));
              if (obsGap < minGap) {
                minGap = obsGap;
                leadSpeed = 0;
              }
            }
          }
        }
      }
      if (clippedObstacle) {
        continue;
      }

      for (const other of this.agents) {
        if (other.id === ag.id) {
          continue;
        }
        this.tempDiff.subVectors(other.position, ag.position);
        if (Math.abs(this.tempDiff.y) > 2.8) {
          continue;
        }
        const dSq = this.tempDiff.lengthSq();
        if (dSq > 16 * 16) {
          continue;
        }
        const fwdDist = this.tempDiff.dot(ag.forward);
        if (fwdDist > 0.2 && fwdDist < 16) {
          const latSq = Math.max(0, dSq - fwdDist * fwdDist);
          if (latSq < 5.2) {
            const crossGap = Math.max(0, fwdDist - 5.0);
            if (crossGap < minGap) {
              minGap = crossGap;
              leadSpeed = Math.max(0, other.speedMs * ag.forward.dot(other.forward));
            }
          }
        }
      }

      if (this.signalQuery) {
        const stopDist = this.signalQuery.getStopDistanceForLane(ag.laneId, ag.s);
        if (stopDist < 30) {
          const signalGap = Math.max(0, stopDist - ag.lengthMeters * 0.5);
          if (signalGap < minGap) {
            minGap = signalGap;
            leadSpeed = 0;
          }
        }
      }

      // IDM 智能驾驶员纵向跟车加速度模型（受主角鸣笛催促时短时提速礼让）
      if (ag.hornYieldTimerSec > 0) {
        ag.hornYieldTimerSec = Math.max(0, ag.hornYieldTimerSec - dt);
      }
      const v = ag.speedMs;
      const yieldBoost = ag.hornYieldTimerSec > 0 ? 1.28 : 1.0;
      const v0 = Math.min(
        ag.desiredSpeedMs * yieldBoost,
        lane.speedLimitMs * (ag.hornYieldTimerSec > 0 ? 1.18 : 1.0),
      );
      const maxAccel = ag.hornYieldTimerSec > 0 ? 5.2 : 3.6;
      const comfortDecel = 5.6;

      let accel = maxAccel * (1 - Math.pow(v / Math.max(1, v0), 4));
      if (minGap < 26) {
        const safeGap = Math.max(0.25, minGap);
        const deltaV = v - leadSpeed;
        const desiredGap =
          3.4 + Math.max(0, v * 1.15 + (v * deltaV) / (2 * Math.sqrt(maxAccel * comfortDecel)));
        accel -= maxAccel * Math.pow(desiredGap / safeGap, 2);
      }

      if (minGap <= 0.75) {
        ag.speedMs = 0;
      } else if (minGap <= 2.2) {
        ag.speedMs = Math.max(0, ag.speedMs - 14.0 * dt);
      } else {
        ag.speedMs = Math.max(0, Math.min(v0, ag.speedMs + Math.max(-11.0, accel) * dt));
      }

      ag.braking = accel < -1.1 || (ag.speedMs < 0.6 && minGap < 8.5);
      ag.s += ag.speedMs * dt;
      if (ag.speedMs > 0.08) {
        ag.wheelAngle += (ag.speedMs / ag.wheelRadius) * dt;
      }

      if (ag.s >= lane.totalLength) {
        const overflow = ag.s - lane.totalLength;
        if (ag.nextLaneId >= 0) {
          ag.laneId = ag.nextLaneId;
          const nextLane = this.laneGraph.lanes[ag.laneId];
          ag.s = Math.min(nextLane.totalLength * 0.5, overflow);
          ag.nextLaneId = this.laneGraph.pickNextLaneId(nextLane, ag.id);
        } else {
          this.recycleAgentToEntry(ag, focusRefPos);
        }
      }

      this.laneGraph.samplePose(this.laneGraph.lanes[ag.laneId], ag.s, this.tempA, this.tempB);
      ag.position.copy(this.tempA);
      ag.forward.copy(this.tempB);

      this.lookMat.lookAt(
        this.tempA,
        this.tempDiff.copy(this.tempA).sub(this.tempB),
        this.upVec,
      );
      this.targetQuat.setFromRotationMatrix(this.lookMat);
      ag.quaternion.slerp(this.targetQuat, orientLerp);
    }

    this.batchRenderer.updateBuffers(this.agents);
  }

  /** 筛选玩家周边半径内最近的 AI 车辆，供 Rapier3D 物理分级唤醒池绑定实体碰撞体 */
  public collectNearbyColliders(
    focusPos: THREE.Vector3,
    activationRadiusMeters: number,
    maxCount: number,
  ): TrafficColliderPose[] {
    const rSq = activationRadiusMeters * activationRadiusMeters;
    const candidates: Array<{ distSq: number; agent: AiVehicleAgent }> = [];

    for (const ag of this.agents) {
      const dSq = ag.position.distanceToSquared(focusPos);
      if (dSq <= rSq) {
        candidates.push({ distSq: dSq, agent: ag });
      }
    }

    candidates.sort((a, b) => a.distSq - b.distSq);
    const limit = Math.min(maxCount, candidates.length);
    const out: TrafficColliderPose[] = [];

    for (let i = 0; i < limit; i += 1) {
      const ag = candidates[i].agent;
      out.push({
        x: ag.position.x,
        y: ag.position.y + 0.58,
        z: ag.position.z,
        qx: ag.quaternion.x,
        qy: ag.quaternion.y,
        qz: ag.quaternion.z,
        qw: ag.quaternion.w,
        isBus: ag.kind === 'bus',
      });
    }
    return out;
  }

  /** 收集玩家周边车流点位供左下角 GTA 3D 雷达实时呈现道路车流态势 */
  public collectRadarDots(focusPos: THREE.Vector3, radiusMeters = 240): RadarTrafficDot[] {
    const rSq = radiusMeters * radiusMeters;
    const dots: RadarTrafficDot[] = [];
    for (const ag of this.agents) {
      if (ag.position.distanceToSquared(focusPos) <= rSq) {
        dots.push({
          x: ag.position.x,
          y: ag.position.y,
          z: ag.position.z,
          isTaxi: ag.isTaxi,
          isBus: ag.kind === 'bus',
        });
      }
    }
    return dots;
  }

  public applyLightingPreset(preset: LightingPreset): void {
    this.batchRenderer.applyLightingPreset(preset);
  }

  public dispose(): void {
    this.batchRenderer.dispose();
  }

  private spawnVehicles(): void {
    const { lanes, entryLaneIds, featuredBridgeLaneIds } = this.laneGraph;
    if (lanes.length === 0) {
      return;
    }

    const spawnSafeX = 56;
    const spawnSafeZ = -27;
    const pickClearS = (lane: { totalLength: number }, baseFrac: number, posOut: THREE.Vector3, fwdOut: THREE.Vector3): number => {
      for (let shift = 0; shift < 4; shift += 1) {
        const f = ((baseFrac + shift * 0.21) % 0.82) + 0.08;
        const candS = lane.totalLength * f;
        this.laneGraph.samplePose(lane as Parameters<TrafficLaneGraph['samplePose']>[0], candS, posOut, fwdOut);
        if (Math.hypot(posOut.x - spawnSafeX, posOut.z - spawnSafeZ) > 34) {
          return candS;
        }
      }
      const fallbackS = lane.totalLength * baseFrac;
      this.laneGraph.samplePose(lane as Parameters<TrafficLaneGraph['samplePose']>[0], fallbackS, posOut, fwdOut);
      return fallbackS;
    };

    for (let i = 0; i < CityTrafficSystem.VEHICLE_COUNT; i += 1) {
      const isTaxi = i % 5 < 3;
      const useFeatured = i < 10 && featuredBridgeLaneIds.length > 0;
      const laneId = useFeatured
        ? featuredBridgeLaneIds[i % featuredBridgeLaneIds.length]
        : entryLaneIds[(i * 7) % entryLaneIds.length];
      const lane = lanes[laneId];
      const frac = useFeatured
        ? ((i * 0.23 + 0.12) % 0.78) + 0.08
        : ((i * 0.37) % 0.82) + 0.08;

      const pos = new THREE.Vector3();
      const fwd = new THREE.Vector3();
      const s = pickClearS(lane, frac, pos, fwd);
      this.lookMat.lookAt(pos, this.tempDiff.copy(pos).sub(fwd), this.upVec);

      this.agents.push({
        id: i,
        kind: 'car',
        batchIndex: i,
        isTaxi,
        lengthMeters: 4.5,
        wheelRadius: 0.36,
        laneId,
        nextLaneId: this.laneGraph.pickNextLaneId(lane, i),
        s,
        speedMs: lane.speedLimitMs * 0.72,
        desiredSpeedMs: isTaxi ? 15.8 + (i % 4) * 0.9 : 12.8 + (i % 5) * 0.8,
        wheelAngle: 0,
        braking: false,
        hornYieldTimerSec: 0,
        position: pos,
        quaternion: new THREE.Quaternion().setFromRotationMatrix(this.lookMat),
        forward: fwd,
      });
    }

    for (let bi = 0; bi < CityTrafficSystem.BUS_COUNT; bi += 1) {
      const useFeatured = bi < 4 && featuredBridgeLaneIds.length > 0;
      const laneId = useFeatured
        ? featuredBridgeLaneIds[bi % featuredBridgeLaneIds.length]
        : entryLaneIds[(bi * 13 + 3) % entryLaneIds.length];
      const lane = lanes[laneId];
      const frac = ((bi * 0.29 + 0.16) % 0.74) + 0.12;
      const s = lane.totalLength * frac;

      const pos = new THREE.Vector3();
      const fwd = new THREE.Vector3();
      this.laneGraph.samplePose(lane, s, pos, fwd);
      this.lookMat.lookAt(pos, this.tempDiff.copy(pos).sub(fwd), this.upVec);

      this.agents.push({
        id: CityTrafficSystem.VEHICLE_COUNT + bi,
        kind: 'bus',
        batchIndex: bi,
        isTaxi: false,
        lengthMeters: 9.8,
        wheelRadius: 0.5,
        laneId,
        nextLaneId: this.laneGraph.pickNextLaneId(lane, bi + 9),
        s,
        speedMs: lane.speedLimitMs * 0.56,
        desiredSpeedMs: 10.6 + (bi % 3) * 0.75,
        wheelAngle: 0,
        braking: false,
        hornYieldTimerSec: 0,
        position: pos,
        quaternion: new THREE.Quaternion().setFromRotationMatrix(this.lookMat),
        forward: fwd,
      });
    }
  }

  private recycleAgentToEntry(ag: AiVehicleAgent, playerPos: THREE.Vector3): void {
    const { lanes, entryLaneIds } = this.laneGraph;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candId =
        entryLaneIds[(ag.id * 11 + attempt * 5 + Math.floor(ag.wheelAngle)) % entryLaneIds.length];
      const candLane = lanes[candId];
      const startPt = candLane.points[0];
      if (startPt.distanceToSquared(playerPos) > 85 * 85) {
        ag.laneId = candId;
        ag.s = 2.0;
        ag.nextLaneId = this.laneGraph.pickNextLaneId(candLane, ag.id + attempt);
        return;
      }
    }
    ag.laneId = entryLaneIds[ag.id % entryLaneIds.length];
    ag.s = 2.0;
    ag.nextLaneId = this.laneGraph.pickNextLaneId(lanes[ag.laneId], ag.id);
  }
}
