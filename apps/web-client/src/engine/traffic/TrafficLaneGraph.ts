import * as THREE from 'three';
import type { RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import type { TrafficLaneDescriptor } from '@/engine/traffic/signals/IntersectionDetector';
import { getRoadHalfWidth } from '@/engine/world/props/RoadRetainingWallBuilder';

/** 单条有向机动车道折线及其下游连接拓扑 */
export interface DirectedLane extends TrafficLaneDescriptor {
  id: number;
  points: THREE.Vector3[];
  cumLengths: number[];
  totalLength: number;
  speedLimitMs: number;
  nextLanes: number[];
}

/** 单个 AI 车流智能体的仿真状态 */
export interface AiVehicleAgent {
  id: number;
  kind: 'car' | 'bus';
  batchIndex: number;
  isTaxi: boolean;
  lengthMeters: number;
  wheelRadius: number;
  laneId: number;
  nextLaneId: number;
  s: number;
  speedMs: number;
  desiredSpeedMs: number;
  wheelAngle: number;
  braking: boolean;
  hornYieldTimerSec: number;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  forward: THREE.Vector3;
}

/**
 * 渝中立体路网有向车道图构建与弧长采样器
 * 将 OSM 分级道路转化为靠右偏移的双向/单向机动车道拓扑，并自动连接三维空间顺行上下游
 */
export class TrafficLaneGraph {
  public readonly lanes: DirectedLane[] = [];
  public readonly entryLaneIds: number[] = [];
  public readonly featuredBridgeLaneIds: number[] = [];

  private static readonly LANE_RIGHT_OFFSET = 2.05;

  public buildFromRoads(roads: RadarRoadSegment[]): void {
    const drivableRoads = roads.filter((r) => r.tier === 0 || r.tier === 1);

    interface RawChain {
      pts: THREE.Vector3[];
      speedLimitMs: number;
      featured: boolean;
    }
    const rawChains: RawChain[] = [];

    for (const rd of drivableRoads) {
      const clipped = rd.pts.filter((p) => Math.abs(p[0]) <= 890 && Math.abs(p[2]) <= 890);
      if (clipped.length < 2) {
        continue;
      }
      const speedMs = rd.bridge ? 17.5 : rd.tier === 0 ? 15.2 : 12.4;
      const featured = rd.name.includes('千厮门') || rd.name.includes('滨江');
      const basePts = clipped.map((p) => new THREE.Vector3(p[0], p[1], p[2]));

      // 单向双车道及以上桥面与主次干道分别按真实车道中心偏移，彻底杜绝车辆骑行在中央白色虚线上
      const halfW = getRoadHalfWidth(rd);
      if (rd.oneway) {
        if (halfW >= 2.8) {
          const edgeOff = Math.max(1.75, halfW - 0.62);
          const laneOff = halfW >= 4.8 ? edgeOff * 0.66 : edgeOff * 0.5;
          rawChains.push({
            pts: this.offsetPolylineRight(basePts, laneOff),
            speedLimitMs: speedMs,
            featured,
          });
          rawChains.push({
            pts: this.offsetPolylineRight(basePts, -laneOff),
            speedLimitMs: speedMs * 1.08,
            featured,
          });
        } else {
          rawChains.push({ pts: basePts, speedLimitMs: speedMs, featured });
        }
      } else {
        const laneOff = Math.min(TrafficLaneGraph.LANE_RIGHT_OFFSET, Math.max(1.2, halfW - 1.65));
        rawChains.push({
          pts: this.offsetPolylineRight(basePts, laneOff),
          speedLimitMs: speedMs,
          featured,
        });
        const revPts = [...basePts].reverse();
        rawChains.push({
          pts: this.offsetPolylineRight(revPts, laneOff),
          speedLimitMs: speedMs,
          featured,
        });
      }
    }

    for (const ch of rawChains) {
      const cum: number[] = [0];
      let acc = 0;
      for (let i = 1; i < ch.pts.length; i += 1) {
        acc += ch.pts[i].distanceTo(ch.pts[i - 1]);
        cum.push(acc);
      }
      if (acc < 22) {
        continue;
      }
      const laneId = this.lanes.length;
      this.lanes.push({
        id: laneId,
        points: ch.pts,
        cumLengths: cum,
        totalLength: acc,
        speedLimitMs: ch.speedLimitMs,
        nextLanes: [],
      });
      if (ch.featured && acc >= 120) {
        this.featuredBridgeLaneIds.push(laneId);
      }
    }

    // 连接三维空间相邻且转向角顺畅（避免 180° 原地掉头折返）的上下游车道
    for (const laneA of this.lanes) {
      const endPt = laneA.points[laneA.points.length - 1];
      const prevPt = laneA.points[laneA.points.length - 2];
      const dirA = new THREE.Vector3().subVectors(endPt, prevPt).normalize();

      for (const laneB of this.lanes) {
        if (laneA.id === laneB.id) {
          continue;
        }
        const startPt = laneB.points[0];
        const planarDist = Math.hypot(endPt.x - startPt.x, endPt.z - startPt.z);
        const vertDist = Math.abs(endPt.y - startPt.y);
        if (planarDist <= 9.5 && vertDist <= 3.8) {
          const dirB = new THREE.Vector3().subVectors(laneB.points[1], startPt).normalize();
          if (dirA.dot(dirB) > -0.35) {
            laneA.nextLanes.push(laneB.id);
          }
        }
      }

      if (laneA.totalLength >= 65 && laneA.nextLanes.length > 0) {
        this.entryLaneIds.push(laneA.id);
      }
    }

    if (this.entryLaneIds.length === 0) {
      for (const l of this.lanes) {
        this.entryLaneIds.push(l.id);
      }
    }
  }

  public pickNextLaneId(lane: DirectedLane, seed: number): number {
    if (lane.nextLanes.length === 0) {
      return -1;
    }
    const idx = Math.abs(Math.floor(seed)) % lane.nextLanes.length;
    return lane.nextLanes[idx];
  }

  public samplePose(
    lane: DirectedLane,
    s: number,
    outPos: THREE.Vector3,
    outForward: THREE.Vector3,
  ): void {
    const clamped = Math.max(0, Math.min(lane.totalLength, s));
    let low = 0;
    let high = lane.cumLengths.length - 1;
    while (low < high - 1) {
      const mid = (low + high) >> 1;
      if (lane.cumLengths[mid] <= clamped) {
        low = mid;
      } else {
        high = mid;
      }
    }

    const s0 = lane.cumLengths[low];
    const s1 = lane.cumLengths[high];
    const t = (clamped - s0) / Math.max(1e-4, s1 - s0);
    const p0 = lane.points[low];
    const p1 = lane.points[high];
    outPos.lerpVectors(p0, p1, t);
    outForward.subVectors(p1, p0).normalize();
  }

  private offsetPolylineRight(pts: THREE.Vector3[], rightMeters: number): THREE.Vector3[] {
    const out: THREE.Vector3[] = [];
    for (let i = 0; i < pts.length; i += 1) {
      const curr = pts[i];
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const dx = next.x - prev.x;
      const dz = next.z - prev.z;
      const len = Math.hypot(dx, dz) || 1;
      // Three.js (X=东, Z=南) 下前进方向 (dx, dz) 的右侧法向量为 (-dz/len, dx/len)
      const rx = -dz / len;
      const rz = dx / len;
      out.push(
        new THREE.Vector3(curr.x + rx * rightMeters, curr.y + 0.04, curr.z + rz * rightMeters),
      );
    }
    return out;
  }
}
