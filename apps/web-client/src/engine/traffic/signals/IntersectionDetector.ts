import type * as THREE from 'three';
import type {
  RadarBuildingFootprint,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';
import {
  getRoadHalfWidth,
  isClosedUnnamedPedestrianLoop,
} from '@/engine/world/props/RoadRetainingWallBuilder';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';

/** 交叉口正交相位轴组：A 为主干轴，B 为相交次轴 */
export type SignalAxisGroup = 'A' | 'B';

/** 单根悬臂式交通信号灯杆的世界空间布设参数 */
export interface SignalPolePlacement {
  intersectionId: number;
  axisGroup: SignalAxisGroup;
  x: number;
  y: number;
  z: number;
  /** 灯箱面向来车方向的水平朝向角（局部 +Z 朝向来车） */
  yaw: number;
}

/** 经三维空间聚类后的标准平面红绿灯交叉口 */
export interface SignalIntersection {
  id: number;
  x: number;
  y: number;
  z: number;
  primaryAngle: number;
  phaseOffsetSec: number;
  poles: SignalPolePlacement[];
}

/** 绑定至单条 AI 有向车道的红绿灯停止线里程记录 */
export interface LaneStopLine {
  intersectionId: number;
  axisGroup: SignalAxisGroup;
  stopS: number;
}

/** 供路口停止线绑定消费的有向车道只读描述符 */
export interface TrafficLaneDescriptor {
  id: number;
  points: readonly THREE.Vector3[];
  cumLengths: readonly number[];
}

interface RawJunctionNode {
  id: number;
  x: number;
  y: number;
  z: number;
  dirs: number[];
  hasArterial: boolean;
}

const MAX_INTERSECTIONS = 24;
const WORLD_LIMIT = 815;

function normalizeAnglePi(angle: number): number {
  let a = angle % Math.PI;
  if (a < 0) {
    a += Math.PI;
  }
  return a;
}

function acuteAxisDiff(a: number, b: number): number {
  const diff = Math.abs(normalizeAnglePi(a) - normalizeAnglePi(b));
  return Math.min(diff, Math.PI - diff);
}

function angleDiff2Pi(a: number, b: number): number {
  return Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
}

function dedupeAngles(angles: number[], minGapRad: number): number[] {
  const unique: number[] = [];
  for (const ang of angles) {
    if (!unique.some((u) => angleDiff2Pi(u, ang) < minGapRad)) {
      unique.push(ang);
    }
  }
  return unique;
}

/** 判断一组射线分支是否构成真实正交/斜交路口（排除纯弯道与极小夹角匝道汇流） */
function hasCrossingBranches(uniqueDirs: number[]): boolean {
  if (uniqueDirs.length < 3) {
    return false;
  }
  const minCross = (42 * Math.PI) / 180;
  const maxCross = (138 * Math.PI) / 180;
  for (let i = 0; i < uniqueDirs.length; i += 1) {
    for (let j = i + 1; j < uniqueDirs.length; j += 1) {
      const diff = angleDiff2Pi(uniqueDirs[i], uniqueDirs[j]);
      if (diff >= minCross && diff <= maxCross) {
        return true;
      }
    }
  }
  return false;
}

function isNearLandmark(x: number, z: number, viewpoints: LandmarkViewpoint[]): boolean {
  const minR2 = 13.5 * 13.5;
  for (const vp of viewpoints) {
    const dx = x - vp.x;
    const dz = z - vp.z;
    if (dx * dx + dz * dz < minR2) {
      return true;
    }
  }
  return false;
}

function isInsideAnyBuilding(
  x: number,
  z: number,
  buildings: readonly RadarBuildingFootprint[],
  pad: number,
): boolean {
  for (const b of buildings) {
    if (b.pts.length < 3) {
      continue;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [px, pz] of b.pts) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
    }
    if (x < minX - pad || x > maxX + pad || z < minZ - pad || z > maxZ + pad) {
      continue;
    }
    let inside = false;
    for (let i = 0, j = b.pts.length - 1; i < b.pts.length; j = i, i += 1) {
      const [xi, zi] = b.pts[i];
      const [xj, zj] = b.pts[j];
      if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi) {
        inside = !inside;
      }
    }
    if (inside) {
      return true;
    }
    if (pad > 0) {
      const padSq = pad * pad;
      for (let i = 0; i < b.pts.length; i += 1) {
        const [ax, az] = b.pts[i];
        const [bx, bz] = b.pts[(i + 1) % b.pts.length];
        const dx = bx - ax;
        const dz = bz - az;
        const l2 = dx * dx + dz * dz;
        const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
        const ox = x - (ax + dx * t);
        const oz = z - (az + dz * t);
        if (ox * ox + oz * oz < padSq) {
          return true;
        }
      }
    }
  }
  return false;
}

function isInsideAnyRoadway(
  x: number,
  y: number,
  z: number,
  roads: readonly RadarRoadSegment[],
  extraPad: number,
): boolean {
  for (const rd of roads) {
    if (rd.tier === 3 || rd.pts.length < 2 || isClosedUnnamedPedestrianLoop(rd)) {
      continue;
    }
    const hw = getRoadHalfWidth(rd) + extraPad;
    const hwSq = hw * hw;
    for (let i = 0; i < rd.pts.length - 1; i += 1) {
      const a = rd.pts[i];
      const b = rd.pts[i + 1];
      const dx = b[0] - a[0];
      const dz = b[2] - a[2];
      const l2 = dx * dx + dz * dz;
      const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[2]) * dz) / l2)) : 0;
      const cx = a[0] + dx * t;
      const cz = a[2] + dz * t;
      const ox = x - cx;
      const oz = z - cz;
      if (ox * ox + oz * oz < hwSq) {
        const cy = a[1] + (b[1] - a[1]) * t;
        if (Math.abs(y - cy) < 3.4) {
          return true;
        }
      }
    }
  }
  return false;
}

/** 校验信号灯杆确实紧贴至少一条真实车行道外侧（0.85~4.2m），防止立柱孤立落在空旷斜坡或广场中央 */
function isAdjacentToDriveway(
  x: number,
  y: number,
  z: number,
  roads: readonly RadarRoadSegment[],
): boolean {
  for (const rd of roads) {
    if (
      rd.tier > 2 ||
      rd.bridge ||
      rd.name.includes('隧道') ||
      rd.pts.length < 2 ||
      isClosedUnnamedPedestrianLoop(rd)
    ) {
      continue;
    }
    const hw = getRoadHalfWidth(rd);
    const minDist = hw + 0.85;
    const maxDist = hw + 4.2;
    const maxDistSq = maxDist * maxDist;
    for (let i = 0; i < rd.pts.length - 1; i += 1) {
      const a = rd.pts[i];
      const b = rd.pts[i + 1];
      const dx = b[0] - a[0];
      const dz = b[2] - a[2];
      const l2 = dx * dx + dz * dz;
      const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[2]) * dz) / l2)) : 0;
      const ox = x - (a[0] + dx * t);
      const oz = z - (a[2] + dz * t);
      const dSq = ox * ox + oz * oz;
      if (dSq >= minDist * minDist && dSq <= maxDistSq) {
        const cy = a[1] + (b[1] - a[1]) * t;
        if (Math.abs(y - cy) <= 1.15) {
          return true;
        }
      }
    }
  }
  return false;
}

/** 信号灯杆视觉地表采样结果（用于校验非沥青平地与精确贴地高程） */
export interface SignalVisualGroundSample {
  y: number;
  normalY: number;
  isRoadAsphalt: boolean;
}

/**
 * 从渝中半岛真实 OSM 主次干道中三维聚类并提取标准平面信号灯路口与无穿模转角悬臂灯杆位姿
 */
export function detectSignalIntersections(
  roads: RadarRoadSegment[],
  viewpoints: LandmarkViewpoint[],
  sampleTerrainY: (worldX: number, worldZ: number) => number,
  waterY: number,
  buildings: readonly RadarBuildingFootprint[] = [],
  sampleVisualGround: ((worldX: number, worldZ: number, refY?: number) => SignalVisualGroundSample | null) | null = null,
): SignalIntersection[] {
  const buckets = new Map<string, number[]>();
  const rawNodes: RawJunctionNode[] = [];

  const getOrCreate = (x: number, y: number, z: number): number => {
    const bx = Math.floor(x / 6);
    const by = Math.floor(y / 4.2);
    const bz = Math.floor(z / 6);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const list = buckets.get(`${bx + dx}_${by + dy}_${bz + dz}`);
          if (!list) {
            continue;
          }
          for (const nid of list) {
            const n = rawNodes[nid];
            if (Math.hypot(n.x - x, n.z - z) <= 5.5 && Math.abs(n.y - y) <= 4.0) {
              return nid;
            }
          }
        }
      }
    }
    const id = rawNodes.length;
    rawNodes.push({ id, x, y, z, dirs: [], hasArterial: false });
    const key = `${bx}_${by}_${bz}`;
    const arr = buckets.get(key);
    if (arr) {
      arr.push(id);
    } else {
      buckets.set(key, [id]);
    }
    return id;
  };

  for (const rd of roads) {
    if (
      rd.tier > 2 ||
      rd.bridge ||
      rd.name.includes('隧道') ||
      rd.pts.length < 2 ||
      isClosedUnnamedPedestrianLoop(rd)
    ) {
      continue;
    }
    const isArterial = rd.tier <= 1;
    let prevId = -1;
    for (let i = 0; i < rd.pts.length; i += 1) {
      const [px, py, pz] = rd.pts[i];
      const curId = getOrCreate(px, py, pz);
      if (isArterial) {
        rawNodes[curId].hasArterial = true;
      }
      if (prevId >= 0 && prevId !== curId) {
        const a = rawNodes[prevId];
        const b = rawNodes[curId];
        a.dirs.push(Math.atan2(b.z - a.z, b.x - a.x));
        b.dirs.push(Math.atan2(a.z - b.z, a.x - b.x));
      }
      prevId = curId;
    }
  }

  // 仅保留至少包含一条主次干道（tier 0/1）的真实干支/干干平交口，优先渝中核心区
  const candidates = rawNodes
    .filter(
      (n) =>
        n.hasArterial &&
        n.dirs.length >= 3 &&
        Math.abs(n.x) <= WORLD_LIMIT &&
        Math.abs(n.z) <= WORLD_LIMIT &&
        !isNearLandmark(n.x, n.z, viewpoints),
    )
    .sort((a, b) => {
      const scoreA = a.dirs.length * 40 - Math.hypot(a.x + 180, a.z - 80) * 0.15;
      const scoreB = b.dirs.length * 40 - Math.hypot(b.x + 180, b.z - 80) * 0.15;
      return scoreB - scoreA;
    });

  interface Cluster {
    sumX: number;
    sumY: number;
    sumZ: number;
    count: number;
    dirs: number[];
  }
  const clusters: Cluster[] = [];

  for (const node of candidates) {
    let merged = false;
    for (const cl of clusters) {
      const cx = cl.sumX / cl.count;
      const cy = cl.sumY / cl.count;
      const cz = cl.sumZ / cl.count;
      if (Math.hypot(cx - node.x, cz - node.z) <= 28 && Math.abs(cy - node.y) <= 4.2) {
        cl.sumX += node.x;
        cl.sumY += node.y;
        cl.sumZ += node.z;
        cl.count += 1;
        cl.dirs.push(...node.dirs);
        merged = true;
        break;
      }
    }
    if (!merged) {
      clusters.push({
        sumX: node.x,
        sumY: node.y,
        sumZ: node.z,
        count: 1,
        dirs: [...node.dirs],
      });
    }
  }

  const intersections: SignalIntersection[] = [];

  for (const cl of clusters) {
    if (intersections.length >= MAX_INTERSECTIONS) {
      break;
    }
    const cx = cl.sumX / cl.count;
    const cy = cl.sumY / cl.count;
    const cz = cl.sumZ / cl.count;
    if (cy <= waterY + 3.0) {
      continue;
    }

    const uniqueDirs = dedupeAngles(cl.dirs, (36 * Math.PI) / 180);
    if (!hasCrossingBranches(uniqueDirs)) {
      continue;
    }

    const primaryAngle = normalizeAnglePi(uniqueDirs[0]);
    const interId = intersections.length;
    const poles: SignalPolePlacement[] = [];

    // 在各入路口支路的右侧人行道转角搜索无穿路、无穿楼、零落沥青且贴合局部真实地表的安全点位竖立悬臂信号灯
    const lateralCandidates = [6.2, 7.0, 7.8, 5.4, 8.6, 9.6];
    const setbackCandidates = [9.5, 11.5, 13.5, 8.2, 15.2];
    const baseProbeOffsets: ReadonlyArray<[number, number]> = [
      [0.48, 0],
      [-0.48, 0],
      [0, 0.48],
      [0, -0.48],
    ];
    for (const branchAngle of uniqueDirs.slice(0, 4)) {
      const bx = Math.cos(branchAngle);
      const bz = Math.sin(branchAngle);
      const rightX = bz;
      const rightZ = -bx;

      let chosen: { x: number; y: number; z: number } | null = null;
      for (const setback of setbackCandidates) {
        for (const lat of lateralCandidates) {
          const px = cx + bx * setback + rightX * lat;
          const pz = cz + bz * setback + rightZ * lat;
          if (poles.some((existing) => Math.hypot(existing.x - px, existing.z - pz) < 4.5)) {
            continue;
          }
          let groundY: number;
          if (sampleVisualGround) {
            const gHit = sampleVisualGround(px, pz, cy + 2.0);
            if (
              !gHit ||
              gHit.isRoadAsphalt ||
              gHit.normalY < 0.87 ||
              gHit.y <= waterY + 1.8 ||
              Math.abs(gHit.y - cy) > 4.2
            ) {
              continue;
            }
            let baseOk = true;
            for (let k = 0; k < baseProbeOffsets.length; k += 1) {
              const pHit = sampleVisualGround(
                px + baseProbeOffsets[k][0],
                pz + baseProbeOffsets[k][1],
                gHit.y + 1.5,
              );
              if (
                !pHit ||
                (pHit.isRoadAsphalt && Math.abs(pHit.y - gHit.y) < 2.6) ||
                pHit.normalY < 0.82 ||
                Math.abs(pHit.y - gHit.y) > 0.5
              ) {
                baseOk = false;
                break;
              }
            }
            if (!baseOk) {
              continue;
            }
            groundY = gHit.y;
          } else {
            const terrainY = sampleTerrainY(px, pz);
            if (terrainY <= waterY + 1.8 || Math.abs(terrainY - cy) > 4.2) {
              continue;
            }
            groundY = terrainY;
          }
          const py = groundY - 0.1;
          if (isInsideAnyBuilding(px, pz, buildings, 0.75)) {
            continue;
          }
          if (isInsideAnyRoadway(px, py, pz, roads, 0.85)) {
            continue;
          }
          if (!isAdjacentToDriveway(px, py, pz, roads)) {
            continue;
          }
          chosen = { x: px, y: py, z: pz };
          break;
        }
        if (chosen) {
          break;
        }
      }
      if (!chosen) {
        continue;
      }

      const yaw = Math.atan2(bx, bz);
      const axisGroup: SignalAxisGroup =
        acuteAxisDiff(branchAngle, primaryAngle) <= Math.PI * 0.25 ? 'A' : 'B';
      poles.push({
        intersectionId: interId,
        axisGroup,
        x: chosen.x,
        y: chosen.y,
        z: chosen.z,
        yaw,
      });
    }

    if (poles.length < 2) {
      continue;
    }

    const hash = Math.abs(Math.sin(cx * 0.037 + cz * 0.053) * 43758.5453);
    intersections.push({
      id: interId,
      x: cx,
      y: cy,
      z: cz,
      primaryAngle,
      phaseOffsetSec: (hash - Math.floor(hash)) * 38.0,
      poles,
    });
  }

  return intersections;
}

/** 为 AI 车流有向车道预计算各红绿灯路口前方的停止线里程（支持单条长车道经过多个路口） */
export function bindLanesToIntersections(
  lanes: readonly TrafficLaneDescriptor[],
  intersections: readonly SignalIntersection[],
): Map<number, LaneStopLine[]> {
  const result = new Map<number, LaneStopLine[]>();
  if (intersections.length === 0) {
    return result;
  }

  for (const lane of lanes) {
    const stops: LaneStopLine[] = [];
    const seenIntersections = new Set<number>();

    for (let i = 0; i < lane.points.length - 1; i += 1) {
      const a = lane.points[i];
      const b = lane.points[i + 1];
      const segDx = b.x - a.x;
      const segDz = b.z - a.z;
      const segLen = Math.hypot(segDx, segDz);
      if (segLen < 0.5) {
        continue;
      }
      const dirX = segDx / segLen;
      const dirZ = segDz / segLen;
      const headingAngle = Math.atan2(dirZ, dirX);

      for (const inter of intersections) {
        if (seenIntersections.has(inter.id)) {
          continue;
        }
        const midY = (a.y + b.y) * 0.5;
        if (Math.abs(midY - inter.y) > 4.2) {
          continue;
        }

        const tRaw = ((inter.x - a.x) * dirX + (inter.z - a.z) * dirZ) / segLen;
        const t = Math.max(0, Math.min(1, tRaw));
        const closestX = a.x + segDx * t;
        const closestZ = a.z + segDz * t;
        const dist = Math.hypot(closestX - inter.x, closestZ - inter.z);
        if (dist > 14.5) {
          continue;
        }

        const approachS = lane.cumLengths[i] + segLen * t;
        const stopS = approachS - 10.5;
        if (stopS < 3.5) {
          continue;
        }

        seenIntersections.add(inter.id);
        const axisGroup: SignalAxisGroup =
          acuteAxisDiff(headingAngle, inter.primaryAngle) <= Math.PI * 0.25 ? 'A' : 'B';
        stops.push({
          intersectionId: inter.id,
          axisGroup,
          stopS,
        });
      }
    }

    if (stops.length > 0) {
      stops.sort((x, y) => x.stopS - y.stopS);
      result.set(lane.id, stops);
    }
  }

  return result;
}
