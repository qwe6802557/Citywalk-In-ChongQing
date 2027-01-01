import * as THREE from 'three';
import type { RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import type { TrafficLaneDescriptor } from '@/engine/traffic/signals/IntersectionDetector';
import {
  BRIDGE_EDGE_MARGIN,
  GROUND_EDGE_MARGIN,
  MAX_SUBDIV_STEP,
  MIN_DRIVABLE_NORMAL_Y,
  computeRightNormals,
  planDualLaneOffsets,
  planSingleLaneOffsets,
  subdivideAndClean,
  type LaneFrame2D,
} from '@/engine/traffic/LaneOffsetPlanner';
import {
  computeEffectiveRoadEdgeOffsets,
  getRoadHalfWidth,
} from '@/engine/world/props/RoadRetainingWallBuilder';

/** 单条有向机动车道折线及其下游连接拓扑 */
export interface DirectedLane extends TrafficLaneDescriptor {
  id: number;
  /** 来源雷达道路 ID，仅供回归验证与拓扑溯源读取，不参与运行期连边 */
  roadId: number;
  points: THREE.Vector3[];
  cumLengths: number[];
  totalLength: number;
  speedLimitMs: number;
  nextLanes: number[];
}

/** 构建期用于校验车道与左右轮迹落地的真实视觉路面采样契约 */
export interface TrafficRoadSurfaceSample {
  y: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  isBridge: boolean;
  blockedByTerrain: boolean;
}

export type TrafficRoadSurfaceSampler = (
  worldX: number,
  worldZ: number,
  refY: number,
) => TrafficRoadSurfaceSample | null;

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

const ROAD_SURFACE_LIFT = 0.02;
const MAX_CHORD_HEIGHT_ERR = 0.14;
const MAX_SEGMENT_SLOPE = 0.45;
const MAX_REFINE_DEPTH = 5;

function isDrivable(
  hit: TrafficRoadSurfaceSample | null,
): hit is TrafficRoadSurfaceSample {
  return Boolean(hit && !hit.blockedByTerrain && hit.normalY >= MIN_DRIVABLE_NORMAL_Y);
}

/**
 * 渝中立体路网有向车道图构建与弧长采样器
 * 将 OSM 分级道路转化为贴合有效收口路幅、通过连贯高程与双侧轮迹校验的机动车道拓扑，并连接三维空间顺行上下游
 */
export class TrafficLaneGraph {
  public readonly lanes: DirectedLane[] = [];
  public readonly entryLaneIds: number[] = [];
  public readonly featuredBridgeLaneIds: number[] = [];

  private static readonly LANE_RIGHT_OFFSET = 2.05;

  public buildFromRoads(
    roads: RadarRoadSegment[],
    sampleRoadSurface: TrafficRoadSurfaceSampler,
  ): void {
    this.lanes.length = 0;
    this.entryLaneIds.length = 0;
    this.featuredBridgeLaneIds.length = 0;

    const drivableRoads = roads.filter((r) => r.tier === 0 || r.tier === 1);

    interface RawChain {
      roadId: number;
      pts: THREE.Vector3[];
      speedLimitMs: number;
      featured: boolean;
    }
    const rawChains: RawChain[] = [];

    for (const rd of drivableRoads) {
      const clipped = rd.pts.filter((p) => Math.abs(p[0]) <= 890 && Math.abs(p[2]) <= 890);
      const densePts = subdivideAndClean(clipped, MAX_SUBDIV_STEP);
      if (densePts.length < 2) {
        continue;
      }

      const speedMs = rd.bridge ? 17.5 : rd.tier === 0 ? 15.2 : 12.4;
      const featured = rd.name.includes('千厮门') || rd.name.includes('滨江');
      const halfW = getRoadHalfWidth(rd);
      const { leftHw, rightHw } = computeEffectiveRoadEdgeOffsets(rd, densePts, roads);
      const frame = computeRightNormals(densePts);
      const edgeMargin = rd.bridge ? BRIDGE_EDGE_MARGIN : GROUND_EDGE_MARGIN;
      const isBridge = Boolean(rd.bridge);

      const pushChain = (lats: Float32Array, reverse: boolean, speed: number): void => {
        const pts = this.buildLanePoints(
          rd.id,
          densePts,
          frame,
          lats,
          leftHw,
          rightHw,
          reverse,
          isBridge,
          sampleRoadSurface,
        );
        rawChains.push({ roadId: rd.id, pts, speedLimitMs: speed, featured });
      };

      if (rd.oneway) {
        const reverseOneway = rd.onewayDir === -1;
        if (halfW >= 2.8) {
          const edgeOff = Math.max(1.75, halfW - 0.62);
          const baseOff = halfW >= 4.8 ? edgeOff * 0.66 : edgeOff * 0.5;
          const [rightLat, leftLat] = planDualLaneOffsets(
            densePts,
            frame,
            leftHw,
            rightHw,
            baseOff,
            -baseOff,
            edgeMargin,
            isBridge,
            sampleRoadSurface,
          );
          // 逆点序单行道按行车方向对调左右车道偏移，确保慢车道靠右、快车道靠左
          if (reverseOneway) {
            pushChain(leftLat, true, speedMs);
            pushChain(rightLat, true, speedMs * 1.08);
          } else {
            pushChain(rightLat, false, speedMs);
            pushChain(leftLat, false, speedMs * 1.08);
          }
        } else {
          const singleLat = planSingleLaneOffsets(
            densePts,
            frame,
            leftHw,
            rightHw,
            0,
            edgeMargin,
            isBridge,
            sampleRoadSurface,
          );
          pushChain(singleLat, reverseOneway, speedMs);
        }
      } else {
        const baseOff = Math.min(TrafficLaneGraph.LANE_RIGHT_OFFSET, Math.max(1.2, halfW - 1.65));
        const [fwdLat, revLat] = planDualLaneOffsets(
          densePts,
          frame,
          leftHw,
          rightHw,
          baseOff,
          -baseOff,
          edgeMargin,
          isBridge,
          sampleRoadSurface,
        );
        pushChain(fwdLat, false, speedMs);
        pushChain(revLat, true, speedMs);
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
        roadId: ch.roadId,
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

  /**
   * 沿道路中心线以连贯高程追踪真实路面顶面，遇端盖裁边或重叠层跳变时仅在自身路幅内微调，
   * 对缺失支撑显式抛错，杜绝静默退回旧雷达高程引发跨层穿模。
   */
  private buildLanePoints(
    roadId: number,
    pts: ReadonlyArray<[number, number, number]>,
    frame: LaneFrame2D,
    lats: Float32Array,
    leftHw: Float32Array,
    rightHw: Float32Array,
    reverse: boolean,
    isBridge: boolean,
    sampleRoadSurface: TrafficRoadSurfaceSampler,
  ): THREE.Vector3[] {
    const n = pts.length;
    const base: THREE.Vector3[] = new Array(n);
    const resolvedLats = new Float32Array(lats);
    let prevY: number | null = null;

    for (let i = 0; i < n; i += 1) {
      const prevRawY = i > 0 ? pts[i - 1][1] : pts[i][1];
      const expectedY =
        prevY === null
          ? pts[i][1]
          : prevY + Math.max(-1.25, Math.min(1.25, pts[i][1] - prevRawY));

      const isEndpoint = i === 0 || i === n - 1;
      const snapped = this.snapNodeCoherently(
        roadId,
        i,
        pts,
        frame,
        resolvedLats[i],
        expectedY,
        prevY,
        leftHw[i],
        rightHw[i],
        isBridge,
        isEndpoint,
        sampleRoadSurface,
      );
      resolvedLats[i] = snapped.lat;
      base[i] = snapped.pos;
      prevY = snapped.pos.y - ROAD_SURFACE_LIFT;
    }

    // 连贯纵坡复核：当相邻节点出现跨层跳变（纵坡 >0.45 或相对原折线高差突变 >0.45m）时，双向试探连续路面层并替换脱离主坡面的短段节点
    for (let pass = 0; pass < 3; pass += 1) {
      let changed = false;
      for (let i = 1; i < n; i += 1) {
        const a = base[i - 1];
        const b = base[i];
        const hl = Math.hypot(b.x - a.x, b.z - a.z);
        if (hl < 1e-4) {
          continue;
        }
        const rawDy = pts[i][1] - pts[i - 1][1];
        const isCrossLayerStep =
          Math.abs(b.y - a.y) / hl > MAX_SEGMENT_SLOPE ||
          Math.abs(b.y - a.y - rawDy) > 0.45;
        if (!isCrossLayerStep) {
          continue;
        }
        // 从跃迁低侧向高侧所在半边回溯，或沿前后连续锚点线性内插重采（上限 8 节点）
        let bestFixed = false;
        for (const dir of [-1, 1] as const) {
          let seedY = (dir === -1 ? b.y : a.y) - ROAD_SURFACE_LIFT;
          const updates: Array<{ idx: number; y: number }> = [];
          let k = dir === -1 ? i - 1 : i;
          let steps = 0;
          while (k >= 0 && k < n && steps < 28) {
            const rawDelta = dir === -1 ? pts[k][1] - pts[k + 1][1] : pts[k][1] - pts[k - 1][1];
            const probeY = seedY + Math.max(-1.25, Math.min(1.25, rawDelta));
            const hit = sampleRoadSurface(base[k].x, base[k].z, probeY);
            if (!isDrivable(hit) || Math.abs(hit.y - probeY) > 0.45) {
              break;
            }
            const nextPtY = hit.y + ROAD_SURFACE_LIFT;
            if (Math.abs(nextPtY - base[k].y) < 0.05) {
              bestFixed = true;
              break;
            }
            updates.push({ idx: k, y: nextPtY });
            seedY = hit.y;
            k += dir;
            steps += 1;
          }
          if (bestFixed && updates.length > 0) {
            for (const u of updates) {
              base[u.idx].y = u.y;
            }
            changed = true;
            break;
          }
        }
        if (bestFixed) {
          continue;
        }
        // 若两侧属于不同层交叉，尝试在 [i-3..i+3] 窗口内以两端连贯坡线重新对齐被遮挡节点
        const loIdx = Math.max(0, i - 3);
        const hiIdx = Math.min(n - 1, i + 2);
        const p0 = base[loIdx];
        const p1 = base[hiIdx];
        for (let k = loIdx + 1; k < hiIdx; k += 1) {
          const d0 = Math.hypot(base[k].x - p0.x, base[k].z - p0.z);
          const d1 = Math.hypot(p1.x - base[k].x, p1.z - base[k].z);
          const f = d0 + d1 > 1e-4 ? d0 / (d0 + d1) : 0.5;
          const interpY = p0.y + (p1.y - p0.y) * f - ROAD_SURFACE_LIFT;
          const retry = sampleRoadSurface(base[k].x, base[k].z, interpY);
          if (
            isDrivable(retry) &&
            Math.abs(retry.y - interpY) + 0.08 < Math.abs(base[k].y - ROAD_SURFACE_LIFT - interpY)
          ) {
            base[k].y = retry.y + ROAD_SURFACE_LIFT;
            changed = true;
          }
        }
      }
      if (!changed) {
        break;
      }
    }

    const refined: THREE.Vector3[] = [base[0]];
    for (let i = 0; i < n - 1; i += 1) {
      const rx = 0.5 * (frame.rx[i] + frame.rx[i + 1]);
      const rz = 0.5 * (frame.rz[i] + frame.rz[i + 1]);
      const rLen = Math.hypot(rx, rz) || 1;
      const ux = rx / rLen;
      const uz = rz / rLen;
      this.refineChord(
        roadId,
        base[i],
        base[i + 1],
        pts[i],
        pts[i + 1],
        resolvedLats[i],
        resolvedLats[i + 1],
        Math.min(leftHw[i], leftHw[i + 1]),
        Math.min(rightHw[i], rightHw[i + 1]),
        ux,
        uz,
        isBridge,
        0,
        sampleRoadSurface,
        refined,
      );
      refined.push(base[i + 1]);
    }

    if (reverse) {
      refined.reverse();
    }
    return refined;
  }

  private snapNodeCoherently(
    roadId: number,
    index: number,
    pts: ReadonlyArray<[number, number, number]>,
    frame: LaneFrame2D,
    desiredLat: number,
    expectedY: number,
    prevY: number | null,
    leftHw: number,
    rightHw: number,
    isBridge: boolean,
    isEndpoint: boolean,
    sampleRoadSurface: TrafficRoadSurfaceSampler,
  ): { pos: THREE.Vector3; lat: number } {
    const pt = pts[index];
    const rx = frame.rx[index];
    const rz = frame.rz[index];
    const minLat = -leftHw + (isBridge ? 0.35 : 0.25);
    const maxLat = rightHw - (isBridge ? 0.35 : 0.25);
    const startLat =
      minLat <= maxLat ? Math.max(minLat, Math.min(maxLat, desiredLat)) : (rightHw - leftHw) * 0.5;

    const tryPoint = (x: number, z: number, refY: number): TrafficRoadSurfaceSample | null => {
      const hit = sampleRoadSurface(x, z, refY);
      return isDrivable(hit) ? hit : null;
    };

    const horizFromPrev =
      prevY !== null && index > 0
        ? Math.hypot(pt[0] + rx * startLat - (pts[index - 1][0] + frame.rx[index - 1] * desiredLat), pt[2] + rz * startLat - (pts[index - 1][2] + frame.rz[index - 1] * desiredLat))
        : 0;
    const maxJump = prevY !== null ? Math.max(0.35, horizFromPrev * 0.55) : 1.8;

    const baseHit = tryPoint(pt[0] + rx * startLat, pt[2] + rz * startLat, expectedY);
    if (baseHit && (prevY === null || Math.abs(baseHit.y - prevY) <= maxJump)) {
      return {
        pos: new THREE.Vector3(pt[0] + rx * startLat, baseHit.y + ROAD_SURFACE_LIFT, pt[2] + rz * startLat),
        lat: startLat,
      };
    }

    // 在自身有效路幅内向中心与内侧微调，优先保住连贯高程与同层桥/路属性
    let bestPos: THREE.Vector3 | null = null;
    let bestLat = startLat;
    let bestCost = Infinity;
    const span = Math.max(0, maxLat - minLat);
    for (let d = 0; d <= span + 1e-4; d += 0.2) {
      for (const sign of d === 0 ? [0] : [-1, 1]) {
        const candLat = startLat + sign * d;
        if (candLat < minLat || candLat > maxLat) {
          continue;
        }
        const cx = pt[0] + rx * candLat;
        const cz = pt[2] + rz * candLat;
        const hit = tryPoint(cx, cz, expectedY);
        if (!hit) {
          continue;
        }
        const layerDiff = prevY !== null ? Math.abs(hit.y - prevY) : Math.abs(hit.y - expectedY);
        if (prevY !== null && layerDiff > maxJump + 0.35) {
          continue;
        }
        const bridgePenalty = hit.isBridge === isBridge ? 0 : 0.8;
        const cost = d + layerDiff * 3.0 + bridgePenalty;
        if (cost < bestCost) {
          bestCost = cost;
          bestLat = candLat;
          bestPos = new THREE.Vector3(cx, hit.y + ROAD_SURFACE_LIFT, cz);
        }
      }
      if (bestPos && bestCost < 0.6) {
        return { pos: bestPos, lat: bestLat };
      }
    }
    if (bestPos) {
      return { pos: bestPos, lat: bestLat };
    }

    // 极端端盖处若顶点外悬几厘米，沿切线微退至实体路面边缘而不离路
    if (isEndpoint && pts.length >= 2) {
      const neighbor = index === 0 ? pts[1] : pts[pts.length - 2];
      const dx = neighbor[0] - pt[0];
      const dz = neighbor[2] - pt[2];
      const len = Math.hypot(dx, dz);
      if (len > 1e-4) {
        for (const stepM of [0.1, 0.2, 0.35, 0.55]) {
          if (stepM >= len * 0.5) break;
          const nx = pt[0] + (dx / len) * stepM + rx * startLat;
          const nz = pt[2] + (dz / len) * stepM + rz * startLat;
          const hit = tryPoint(nx, nz, expectedY);
          if (hit) {
            return {
              pos: new THREE.Vector3(nx, hit.y + ROAD_SURFACE_LIFT, nz),
              lat: startLat,
            };
          }
        }
      }
    }

    throw new Error(
      `车道构建失败: road=${roadId} idx=${index} 缺少可用路面支撑 (${pt[0].toFixed(2)}, ${expectedY.toFixed(2)}, ${pt[2].toFixed(2)})`,
    );
  }

  /** 递归加密弦高偏离路面或跨越接缝/陡坡的折线段，确保每段 0.25m 步长贴合真实路面 */
  private refineChord(
    roadId: number,
    a: THREE.Vector3,
    b: THREE.Vector3,
    rawA: readonly [number, number, number],
    rawB: readonly [number, number, number],
    latA: number,
    latB: number,
    leftHw: number,
    rightHw: number,
    ux: number,
    uz: number,
    isBridge: boolean,
    depth: number,
    sampleRoadSurface: TrafficRoadSurfaceSampler,
    out: THREE.Vector3[],
  ): void {
    const horizLen = Math.hypot(b.x - a.x, b.z - a.z);
    if (depth >= MAX_REFINE_DEPTH || horizLen < 0.45) {
      return;
    }

    const mx = 0.5 * (a.x + b.x);
    const my = 0.5 * (a.y + b.y);
    const mz = 0.5 * (a.z + b.z);
    const midHit = sampleRoadSurface(mx, mz, my - ROAD_SURFACE_LIFT);
    const midOk = isDrivable(midHit);
    const heightErr = midOk ? Math.abs(midHit.y + ROAD_SURFACE_LIFT - my) : Infinity;
    const slopeAB = Math.abs(b.y - a.y) / horizLen;

    if (midOk && heightErr <= MAX_CHORD_HEIGHT_ERR && slopeAB <= MAX_SEGMENT_SLOPE) {
      return;
    }

    let midPt: THREE.Vector3 | null = null;
    const baseMidLat = 0.5 * (latA + latB);
    let midLat = baseMidLat;
    const validSmoothMid = (cand: THREE.Vector3): boolean => {
      const ha = Math.hypot(cand.x - a.x, cand.z - a.z);
      const hb = Math.hypot(b.x - cand.x, b.z - cand.z);
      if (ha < 0.05 || hb < 0.05) return false;
      return Math.abs(cand.y - a.y) / ha <= 0.48 && Math.abs(b.y - cand.y) / hb <= 0.48;
    };
    if (midOk && heightErr <= 0.55) {
      const cand = new THREE.Vector3(mx, midHit.y + ROAD_SURFACE_LIFT, mz);
      if (validSmoothMid(cand)) {
        midPt = cand;
      }
    }
    if (!midPt && (heightErr > MAX_CHORD_HEIGHT_ERR || slopeAB > MAX_SEGMENT_SLOPE)) {
      const cX = 0.5 * (rawA[0] + rawB[0]);
      const cZ = 0.5 * (rawA[2] + rawB[2]);
      const minLat = -leftHw + (isBridge ? 0.35 : 0.25);
      const maxLat = rightHw - (isBridge ? 0.35 : 0.25);
      const maxSideShift = isBridge ? 0.45 : Math.max(leftHw, rightHw) + 0.1;
      let bestCost = Infinity;
      for (let d = 0.2; d <= maxSideShift; d += 0.2) {
        for (const sign of [-1, 1]) {
          const candLat = baseMidLat + sign * d;
          if (candLat < minLat || candLat > maxLat) {
            continue;
          }
          const sx = cX + ux * candLat;
          const sz = cZ + uz * candLat;
          const sHit = sampleRoadSurface(sx, sz, my - ROAD_SURFACE_LIFT);
          if (!isDrivable(sHit) || Math.abs(sHit.y + ROAD_SURFACE_LIFT - my) > 0.24) {
            continue;
          }
          const cand = new THREE.Vector3(sx, sHit.y + ROAD_SURFACE_LIFT, sz);
          if (!validSmoothMid(cand)) {
            continue;
          }
          const cost = d + Math.abs(cand.y - my) * 3.0 + (sHit.isBridge === isBridge ? 0 : 0.8);
          if (cost < bestCost) {
            bestCost = cost;
            midLat = candLat;
            midPt = cand;
          }
        }
        if (midPt && bestCost < 0.8) {
          break;
        }
      }
    }

    if (!midPt) {
      if (midOk && heightErr <= 0.24) {
        // 中点路面连续且偏差低于 0.25m 行车面门限，避免将平滑弦段切碎成跨层锯齿
        return;
      }
      throw new Error(
        `车道弦段细化失败: road=${roadId} 中点缺少路面支撑 (${mx.toFixed(2)}, ${my.toFixed(2)}, ${mz.toFixed(2)})`,
      );
    }

    const rawMid: [number, number, number] = [
      0.5 * (rawA[0] + rawB[0]),
      0.5 * (rawA[1] + rawB[1]),
      0.5 * (rawA[2] + rawB[2]),
    ];
    this.refineChord(roadId, a, midPt, rawA, rawMid, latA, midLat, leftHw, rightHw, ux, uz, isBridge, depth + 1, sampleRoadSurface, out);
    out.push(midPt);
    this.refineChord(roadId, midPt, b, rawMid, rawB, midLat, latB, leftHw, rightHw, ux, uz, isBridge, depth + 1, sampleRoadSurface, out);
  }
}
