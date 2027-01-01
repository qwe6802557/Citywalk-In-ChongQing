import * as THREE from 'three';
import type {
  RadarBuildingFootprint,
  RadarPackData,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';
import type { SignalPolePlacement } from '@/engine/traffic/signals/IntersectionDetector';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import {
  computeMiterOffsets,
  getRoadHalfWidth,
  type CopingSegment,
} from '@/engine/world/props/RoadRetainingWallBuilder';
import type { StreetFurnitureLayout } from '@/engine/world/props/furniture/StreetFurnitureLayout';
import {
  extractMonorailPierCoords,
  sampleGroundHuggedStepY,
  type StepDeckChain,
  type StepHandrailChain,
  type StreetPropObstacle,
} from '@/engine/world/props/streetlife/ChongqingStreetLifeLayout';

/** 路边视觉地面精确采样回调（联合地形、沥青路面、跨江桥面、站台露台与石阶梯坎空间索引） */
export interface VisualGroundSampleBuffer {
  y: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  isRoadAsphalt: boolean;
}

export type VisualGroundSampler = (
  worldX: number,
  worldZ: number,
  refY?: number,
  out?: VisualGroundSampleBuffer,
) => {
  y: number;
  normalX?: number;
  normalY: number;
  normalZ?: number;
  isRoadAsphalt?: boolean;
} | null;

/** 单条可供 NPC 行人巡游的三维步行样条路径（覆盖路缘外侧人行道、商圈广场、石阶梯坎与跨江大桥步道） */
export interface PedestrianPath {
  id: number;
  points: THREE.Vector3[];
  cumLengths: number[];
  totalLength: number;
  isHotspot: boolean;
  isStairs: boolean;
  /** 是否属于高架桥独立步道或山城石阶（不受路边地形高程与车道外排约束） */
  isElevatedWalkway: boolean;
  nextPaths: number[];
}

/** 从堡坎、街景家具、街头烟火道具与红绿灯系统汇聚的全城静态行人障碍真源 */
export interface PedestrianStaticObstacles {
  copingSegments: readonly CopingSegment[];
  furnitureLayout: StreetFurnitureLayout | null;
  signalPoles: readonly SignalPolePlacement[];
  streetPropObstacles?: readonly StreetPropObstacle[];
  stepDeckChains?: readonly StepDeckChain[];
  stepHandrailChains?: readonly StepHandrailChain[];
}

interface IndexedBuildingBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Array<[number, number]>;
}

interface IndexedCarLane {
  roadId: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  innerHalfW: number;
}

interface IndexedLinearBarrier {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  clearance: number;
}

interface IndexedPointObstacle {
  x: number;
  y: number;
  z: number;
  radiusSq: number;
}

const WORLD_LIMIT = 860;
const PED_BODY_RADIUS = 0.36;
const BUILDING_CLEARANCE = 0.72;

function pointInPolyXZ(x: number, z: number, pts: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

interface SegDistHit {
  distSq: number;
  t: number;
}

function encodeCellKey(cx: number, cz: number): number {
  return (cx + 2048) * 4096 + (cz + 2048);
}

function distSqToSegmentXZInto(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  out: SegDistHit,
): SegDistHit {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  if (l2 < 1e-6) {
    const ox = px - ax;
    const oz = pz - az;
    out.distSq = ox * ox + oz * oz;
    out.t = 0;
    return out;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  const ox = px - (ax + dx * t);
  const oz = pz - (az + dz * t);
  out.distSq = ox * ox + oz * oz;
  out.t = t;
  return out;
}

/**
 * 全城统一 O(1) 行人空间避障栅格：
 * 合并建筑外扩缓冲、混凝土路缘压顶条石、桥梁/临崖护栏链、路灯与信号灯杆、黄桷树干及交叉机动车道，
 * 同时服务于离线路径生成与运行时动态侧让防穿模校验
 */
export class PedestrianObstacleGuard {
  private readonly bldgBuckets = new Map<number, IndexedBuildingBox[]>();
  private readonly laneBuckets = new Map<number, IndexedCarLane[]>();
  private readonly fullRoadBuckets = new Map<number, IndexedCarLane[]>();
  private readonly barrierBuckets = new Map<number, IndexedLinearBarrier[]>();
  private readonly stepDeckBuckets = new Map<number, IndexedLinearBarrier[]>();
  private readonly pointBuckets = new Map<number, IndexedPointObstacle[]>();
  private readonly monorailPiers: Array<{ x: number; z: number }>;
  private readonly groundSampler: VisualGroundSampler | null;
  private readonly waterY: number;
  private readonly tempSegHit: SegDistHit = { distSq: 0, t: 0 };
  private readonly tempGroundSample: VisualGroundSampleBuffer = {
    y: 0,
    normalX: 0,
    normalY: 1,
    normalZ: 0,
    isRoadAsphalt: false,
  };
  private static readonly CELL = 28;

  constructor(
    pack: RadarPackData,
    obstacles?: PedestrianStaticObstacles,
    groundSampler: VisualGroundSampler | null = null,
  ) {
    this.groundSampler = groundSampler;
    this.waterY = pack.waterY;
    this.monorailPiers = extractMonorailPierCoords(pack);
    this.indexBuildings(pack.buildings);
    this.indexCarriageways(pack.roads);
    // 解放碑英雄地标八角大理石基座与白色石栏杆外缘（半径 14.0m）显式加入禁入区，杜绝行人穿进护栏内部
    this.addPointObstacle(-352.67, 77.8, 376.78, 14.0);

    if (obstacles) {
      for (const c of obstacles.copingSegments) {
        this.addLinearBarrier({
          ax: c.ax,
          ay: c.ay,
          az: c.az,
          bx: c.bx,
          by: c.by,
          bz: c.bz,
          clearance: c.halfWidth + PED_BODY_RADIUS,
        });
      }
      if (obstacles.furnitureLayout) {
        for (const chain of obstacles.furnitureLayout.bridgeRailChains) {
          for (let i = 0; i < chain.points.length - 1; i += 1) {
            const a = chain.points[i];
            const b = chain.points[i + 1];
            this.addLinearBarrier({
              ax: a[0],
              ay: a[1] - 0.9,
              az: a[2],
              bx: b[0],
              by: b[1] - 0.9,
              bz: b[2],
              clearance: 0.44,
            });
          }
        }
        for (const chain of obstacles.furnitureLayout.cliffRailChains) {
          for (let i = 0; i < chain.points.length - 1; i += 1) {
            const a = chain.points[i];
            const b = chain.points[i + 1];
            this.addLinearBarrier({
              ax: a[0],
              ay: a[1],
              az: a[2],
              bx: b[0],
              by: b[1],
              bz: b[2],
              clearance: 0.46,
            });
          }
        }
        for (const lamp of obstacles.furnitureLayout.lamps) {
          this.addPointObstacle(lamp.x, lamp.y, lamp.z, 0.94);
        }
        for (const tree of obstacles.furnitureLayout.trees) {
          this.addPointObstacle(tree.x, tree.y, tree.z, 1.48);
        }
      }
      for (const pole of obstacles.signalPoles) {
        this.addPointObstacle(pole.x, pole.y, pole.z, 0.88);
      }
      if (obstacles.streetPropObstacles) {
        for (const prop of obstacles.streetPropObstacles) {
          this.addPointObstacle(prop.x, prop.y, prop.z, prop.radius);
        }
      }
      if (obstacles.stepHandrailChains) {
        for (const chain of obstacles.stepHandrailChains) {
          for (let i = 0; i < chain.points.length - 1; i += 1) {
            const a = chain.points[i];
            const b = chain.points[i + 1];
            this.addLinearBarrier({
              ax: a[0],
              ay: a[1],
              az: a[2],
              bx: b[0],
              by: b[1],
              bz: b[2],
              clearance: 0.42,
            });
          }
        }
      }
      if (obstacles.stepDeckChains) {
        for (const chain of obstacles.stepDeckChains) {
          for (let i = 0; i < chain.points.length - 1; i += 1) {
            const a = chain.points[i];
            const b = chain.points[i + 1];
            this.addStepDeckZone({
              ax: a[0],
              ay: a[1],
              az: a[2],
              bx: b[0],
              by: b[1],
              bz: b[2],
              clearance: chain.halfWidth + 0.62,
            });
          }
        }
      }
    }
  }

  /** 判断非梯坎普通人行道点位是否侵入实心石阶梯坎主体或扶手边界，避免平地人行道横穿梯坎台面造成腰部埋入 */
  public isInsideStepDeck(x: number, y: number, z: number): boolean {
    const cx = Math.floor(x / PedestrianObstacleGuard.CELL);
    const cz = Math.floor(z / PedestrianObstacleGuard.CELL);
    const list = this.stepDeckBuckets.get(encodeCellKey(cx, cz));
    if (!list) {
      return false;
    }
    const segHit = this.tempSegHit;
    for (let i = 0; i < list.length; i += 1) {
      const seg = list[i];
      distSqToSegmentXZInto(x, z, seg.ax, seg.az, seg.bx, seg.bz, segHit);
      if (segHit.distSq < seg.clearance * seg.clearance) {
        const sy = seg.ay + (seg.by - seg.ay) * segHit.t;
        if (Math.abs(y - sy) < 2.35) {
          return true;
        }
      }
    }
    return false;
  }

  /** 判断候选三维点是否侵入建筑（含人体肩宽缓冲）、路缘压顶条石、护栏、灯杆或树干 */
  public isStaticBlocked(x: number, y: number, z: number): boolean {
    if (this.isInsideBuildingWithMargin(x, z)) {
      return true;
    }
    if (y < 36.0) {
      const pierRSq = 2.25 * 2.25;
      for (let i = 0; i < this.monorailPiers.length; i += 1) {
        const p = this.monorailPiers[i];
        const dx = x - p.x;
        const dz = z - p.z;
        if (dx * dx + dz * dz < pierRSq) {
          return true;
        }
      }
    }
    const cx = Math.floor(x / PedestrianObstacleGuard.CELL);
    const cz = Math.floor(z / PedestrianObstacleGuard.CELL);
    const key = encodeCellKey(cx, cz);

    const barriers = this.barrierBuckets.get(key);
    if (barriers) {
      const segHit = this.tempSegHit;
      for (let i = 0; i < barriers.length; i += 1) {
        const seg = barriers[i];
        distSqToSegmentXZInto(x, z, seg.ax, seg.az, seg.bx, seg.bz, segHit);
        if (segHit.distSq < seg.clearance * seg.clearance) {
          const sy = seg.ay + (seg.by - seg.ay) * segHit.t;
          if (Math.abs(y - sy) < 2.15) {
            return true;
          }
        }
      }
    }

    const pts = this.pointBuckets.get(key);
    if (pts) {
      for (let i = 0; i < pts.length; i += 1) {
        const p = pts[i];
        const dx = x - p.x;
        const dz = z - p.z;
        if (dx * dx + dz * dz < p.radiusSq && Math.abs(y - p.y) < 3.2) {
          return true;
        }
      }
    }

    return false;
  }

  /** 判断候选三维点是否落入其他道路的同层机动车道行车区 */
  public isInsideOtherCarLane(selfRoadId: number, x: number, y: number, z: number): boolean {
    const cx = Math.floor(x / PedestrianObstacleGuard.CELL);
    const cz = Math.floor(z / PedestrianObstacleGuard.CELL);
    const list = this.laneBuckets.get(encodeCellKey(cx, cz));
    if (!list) {
      return false;
    }
    const segHit = this.tempSegHit;
    for (let i = 0; i < list.length; i += 1) {
      const seg = list[i];
      if (seg.roadId === selfRoadId) {
        continue;
      }
      distSqToSegmentXZInto(x, z, seg.ax, seg.az, seg.bx, seg.bz, segHit);
      if (segHit.distSq < seg.innerHalfW * seg.innerHalfW) {
        const cy = seg.ay + (seg.by - seg.ay) * segHit.t;
        if (Math.abs(y - cy) < 2.5) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * 判断候选三维点是否落入任意一条机动车道柏油路面：
   * - 运行时默认走 O(1) 空间栅格（halfW + 1.48m）零射线开销；
   * - 离线构图期启用 5 点视觉地面射线探针，拦截路口斜接外扩角等一切视觉沥青面
   */
  public isInsideAnyRoadAsphalt(
    x: number,
    y: number,
    z: number,
    includeGroundProbe = false,
  ): boolean {
    const cx = Math.floor(x / PedestrianObstacleGuard.CELL);
    const cz = Math.floor(z / PedestrianObstacleGuard.CELL);
    const list = this.fullRoadBuckets.get(encodeCellKey(cx, cz));
    if (list) {
      const segHit = this.tempSegHit;
      for (let i = 0; i < list.length; i += 1) {
        const seg = list[i];
        distSqToSegmentXZInto(x, z, seg.ax, seg.az, seg.bx, seg.bz, segHit);
        if (segHit.distSq < seg.innerHalfW * seg.innerHalfW) {
          const cy = seg.ay + (seg.by - seg.ay) * segHit.t;
          if (Math.abs(y - cy) < 2.6) {
            return true;
          }
        }
      }
    }
    if (includeGroundProbe && this.groundSampler) {
      const probeR = 1.85;
      const diagR = probeR * 0.707;
      const probes: ReadonlyArray<[number, number]> = [
        [0, 0],
        [probeR, 0],
        [-probeR, 0],
        [0, probeR],
        [0, -probeR],
        [diagR, diagR],
        [-diagR, diagR],
        [diagR, -diagR],
        [-diagR, -diagR],
      ];
      for (let i = 0; i < probes.length; i += 1) {
        const hit = this.groundSampler(
          x + probes[i][0],
          z + probes[i][1],
          undefined,
          this.tempGroundSample,
        );
        if (hit && hit.isRoadAsphalt && Math.abs(hit.y - y) < 2.2) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * 绕路避让时的全量禁行判定：
   * - 严禁侵入建筑、压顶条石、护栏、灯杆、树干；
   * - 在普通路边人行道上严禁跨下马路柏油路面，亦严禁迈入陡崖或落差超过 0.75m 的斜坡
   */
  public isDetourBlocked(
    x: number,
    y: number,
    z: number,
    isElevatedWalkway: boolean,
  ): boolean {
    if (this.isStaticBlocked(x, y, z)) {
      return true;
    }
    if (!isElevatedWalkway) {
      if (this.isInsideAnyRoadAsphalt(x, y, z) || this.isInsideStepDeck(x, y, z)) {
        return true;
      }
      if (this.groundSampler) {
        const hit = this.groundSampler(x, z, undefined, this.tempGroundSample);
        if (
          !hit ||
          hit.isRoadAsphalt ||
          hit.normalY < 0.88 ||
          hit.y <= this.waterY + 1.5 ||
          Math.abs(hit.y - y) > 0.78
        ) {
          return true;
        }
      }
    } else if (this.groundSampler) {
      const hit = this.groundSampler(x, z, y, this.tempGroundSample);
      if (hit && hit.isRoadAsphalt && Math.abs(hit.y - y) < 2.4) {
        return true;
      }
    }
    return false;
  }

  /** 校验整条线段是否沿程（每 1.0m 采样）均避开压顶、护栏、灯杆、建筑、轻轨桥墩与柏油机动车道 */
  public isSegmentClear(
    a: THREE.Vector3,
    b: THREE.Vector3,
    selfRoadId: number,
    checkCarLanes: boolean,
    forbidAnyAsphalt = false,
    forbidStepDeck = forbidAnyAsphalt,
  ): boolean {
    const len = a.distanceTo(b);
    const steps = Math.max(1, Math.ceil(len / 1.0));
    for (let s = 0; s <= steps; s += 1) {
      const f = s / steps;
      const px = a.x + (b.x - a.x) * f;
      const py = a.y + (b.y - a.y) * f;
      const pz = a.z + (b.z - a.z) * f;
      if (this.isStaticBlocked(px, py, pz)) {
        return false;
      }
      if (forbidAnyAsphalt && this.isInsideAnyRoadAsphalt(px, py, pz, true)) {
        return false;
      }
      if (forbidStepDeck && this.isInsideStepDeck(px, py, pz)) {
        return false;
      }
      if (checkCarLanes && this.isInsideOtherCarLane(selfRoadId, px, py, pz)) {
        return false;
      }
    }
    return true;
  }

  private isInsideBuildingWithMargin(x: number, z: number): boolean {
    const cx = Math.floor(x / PedestrianObstacleGuard.CELL);
    const cz = Math.floor(z / PedestrianObstacleGuard.CELL);
    const list = this.bldgBuckets.get(encodeCellKey(cx, cz));
    if (!list) {
      return false;
    }
    const m = BUILDING_CLEARANCE;
    const mSq = m * m;
    const segHit = this.tempSegHit;
    for (let bi = 0; bi < list.length; bi += 1) {
      const b = list[bi];
      if (x < b.minX - m || x > b.maxX + m || z < b.minZ - m || z > b.maxZ + m) {
        continue;
      }
      if (pointInPolyXZ(x, z, b.pts)) {
        return true;
      }
      for (let i = 0; i < b.pts.length; i += 1) {
        const p0 = b.pts[i];
        const p1 = b.pts[(i + 1) % b.pts.length];
        if (distSqToSegmentXZInto(x, z, p0[0], p0[1], p1[0], p1[1], segHit).distSq < mSq) {
          return true;
        }
      }
    }
    return false;
  }

  private indexBuildings(buildings: RadarBuildingFootprint[]): void {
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
      const box: IndexedBuildingBox = { minX, maxX, minZ, maxZ, pts: b.pts };
      const pad = BUILDING_CLEARANCE + 0.5;
      const minCx = Math.floor((minX - pad) / PedestrianObstacleGuard.CELL);
      const maxCx = Math.floor((maxX + pad) / PedestrianObstacleGuard.CELL);
      const minCz = Math.floor((minZ - pad) / PedestrianObstacleGuard.CELL);
      const maxCz = Math.floor((maxZ + pad) / PedestrianObstacleGuard.CELL);
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const key = encodeCellKey(cx, cz);
          let list = this.bldgBuckets.get(key);
          if (!list) {
            list = [];
            this.bldgBuckets.set(key, list);
          }
          list.push(box);
        }
      }
    }
  }

  private indexCarriageways(roads: RadarRoadSegment[]): void {
    for (const rd of roads) {
      if (rd.tier === 3 || rd.pts.length < 2) {
        continue;
      }
      const trueHalfW = getRoadHalfWidth(rd);
      const innerHalfW = Math.max(1.5, trueHalfW - 1.15);
      const fullAsphaltHalfW = trueHalfW + 1.48;
      for (let i = 0; i < rd.pts.length - 1; i += 1) {
        const a = rd.pts[i];
        const b = rd.pts[i + 1];
        const seg: IndexedCarLane = {
          roadId: rd.id,
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          innerHalfW,
        };
        const fullSeg: IndexedCarLane = {
          roadId: rd.id,
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          innerHalfW: fullAsphaltHalfW,
        };
        const pad = fullAsphaltHalfW + 1;
        const minCx = Math.floor((Math.min(a[0], b[0]) - pad) / PedestrianObstacleGuard.CELL);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + pad) / PedestrianObstacleGuard.CELL);
        const minCz = Math.floor((Math.min(a[2], b[2]) - pad) / PedestrianObstacleGuard.CELL);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + pad) / PedestrianObstacleGuard.CELL);
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          for (let cz = minCz; cz <= maxCz; cz += 1) {
            const key = encodeCellKey(cx, cz);
            let list = this.laneBuckets.get(key);
            if (!list) {
              list = [];
              this.laneBuckets.set(key, list);
            }
            list.push(seg);

            let fList = this.fullRoadBuckets.get(key);
            if (!fList) {
              fList = [];
              this.fullRoadBuckets.set(key, fList);
            }
            fList.push(fullSeg);
          }
        }
      }
    }
  }

  private addLinearBarrier(seg: IndexedLinearBarrier): void {
    const pad = seg.clearance + 0.5;
    const minCx = Math.floor((Math.min(seg.ax, seg.bx) - pad) / PedestrianObstacleGuard.CELL);
    const maxCx = Math.floor((Math.max(seg.ax, seg.bx) + pad) / PedestrianObstacleGuard.CELL);
    const minCz = Math.floor((Math.min(seg.az, seg.bz) - pad) / PedestrianObstacleGuard.CELL);
    const maxCz = Math.floor((Math.max(seg.az, seg.bz) + pad) / PedestrianObstacleGuard.CELL);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = encodeCellKey(cx, cz);
        let list = this.barrierBuckets.get(key);
        if (!list) {
          list = [];
          this.barrierBuckets.set(key, list);
        }
        list.push(seg);
      }
    }
  }

  private addStepDeckZone(seg: IndexedLinearBarrier): void {
    const pad = seg.clearance + 0.5;
    const minCx = Math.floor((Math.min(seg.ax, seg.bx) - pad) / PedestrianObstacleGuard.CELL);
    const maxCx = Math.floor((Math.max(seg.ax, seg.bx) + pad) / PedestrianObstacleGuard.CELL);
    const minCz = Math.floor((Math.min(seg.az, seg.bz) - pad) / PedestrianObstacleGuard.CELL);
    const maxCz = Math.floor((Math.max(seg.az, seg.bz) + pad) / PedestrianObstacleGuard.CELL);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = encodeCellKey(cx, cz);
        let list = this.stepDeckBuckets.get(key);
        if (!list) {
          list = [];
          this.stepDeckBuckets.set(key, list);
        }
        list.push(seg);
      }
    }
  }

  private addPointObstacle(x: number, y: number, z: number, radius: number): void {
    const item: IndexedPointObstacle = { x, y, z, radiusSq: radius * radius };
    const minCx = Math.floor((x - radius) / PedestrianObstacleGuard.CELL);
    const maxCx = Math.floor((x + radius) / PedestrianObstacleGuard.CELL);
    const minCz = Math.floor((z - radius) / PedestrianObstacleGuard.CELL);
    const maxCz = Math.floor((z + radius) / PedestrianObstacleGuard.CELL);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = encodeCellKey(cx, cz);
        let list = this.pointBuckets.get(key);
        if (!list) {
          list = [];
          this.pointBuckets.set(key, list);
        }
        list.push(item);
      }
    }
  }
}

/**
 * 路缘外侧真实人行道（路边里面）偏移距离：
 * 严格落在沥青马路与混凝土路缘压顶条石外侧（压顶外缘为 Tier 0: 6.04m / Tier 1: 4.64m / Tier 2: 3.44m），
 * 让行人彻底离开机动车道、走在路边建筑前区人行道上
 */
function outerSidewalkOffsetMeters(road: RadarRoadSegment): number {
  if (road.tier === 3) {
    return 0;
  }
  const halfW = getRoadHalfWidth(road);
  return halfW <= 3.1 ? halfW + 3.15 : halfW + 3.05;
}

function isNearHotspot(x: number, z: number, viewpoints: LandmarkViewpoint[]): boolean {
  const hotR2 = 175 * 175;
  for (const vp of viewpoints) {
    const dx = x - vp.x;
    const dz = z - vp.z;
    if (dx * dx + dz * dz <= hotR2) {
      return true;
    }
  }
  return false;
}

/**
 * 基于渝中半岛真实 OSM 三维路网、视觉地形 BVH 与静态障碍真源生成严格位于「路边人行道/广场/石阶」的零穿模步行网络
 */
export function buildPedestrianWalkGraph(
  pack: RadarPackData,
  viewpoints: LandmarkViewpoint[],
  sampleTerrainY: (worldX: number, worldZ: number) => number,
  obstacles?: PedestrianStaticObstacles,
  visualGroundSampler: VisualGroundSampler | null = null,
): { paths: PedestrianPath[]; obstacleGuard: PedestrianObstacleGuard } {
  const obstacleGuard = new PedestrianObstacleGuard(pack, obstacles, visualGroundSampler);
  const paths: PedestrianPath[] = [];

  const pushPolyline = (
    rawPts: THREE.Vector3[],
    isStairs: boolean,
    isElevatedWalkway: boolean,
  ): void => {
    if (rawPts.length < 2) {
      return;
    }
    const cum: number[] = [0];
    let acc = 0;
    for (let i = 1; i < rawPts.length; i += 1) {
      acc += rawPts[i].distanceTo(rawPts[i - 1]);
      cum.push(acc);
    }
    if (acc < 12) {
      return;
    }
    const mid = rawPts[Math.floor(rawPts.length * 0.5)];
    paths.push({
      id: paths.length,
      points: rawPts,
      cumLengths: cum,
      totalLength: acc,
      isHotspot: isNearHotspot(mid.x, mid.z, viewpoints),
      isStairs,
      isElevatedWalkway,
      nextPaths: [],
    });
  };

  for (const road of pack.roads) {
    if (road.pts.length < 2 || road.name.includes('隧道') || road.bridge) {
      continue;
    }
    const isQiansimenBridge = false;

    const clipped = road.pts.filter(
      (p) => Math.abs(p[0]) <= WORLD_LIMIT && Math.abs(p[2]) <= WORLD_LIMIT,
    );
    if (clipped.length < 2) {
      continue;
    }

    const isStairs = road.tier === 3;
    const isElevated = isStairs || isQiansimenBridge;
    const offset = isQiansimenBridge
      ? Math.max(2.9, getRoadHalfWidth(road) - 0.65)
      : outerSidewalkOffsetMeters(road);
    const sides: Array<-1 | 0 | 1> = isStairs ? [0] : isQiansimenBridge ? [1] : [-1, 1];

    for (const side of sides) {
      const offsetPts =
        side === 0 ? clipped : computeMiterOffsets(clipped, side, offset);
      // 非高架路边人行道按 <= 3.5m 细分采样并保留路外单位法向，便于遇到路灯/树干时就地平滑绕杆而不切断人行道
      const samplePts: Array<{
        pt: [number, number, number];
        outX: number;
        outZ: number;
        detached?: boolean;
      }> = [];
      if (isElevated) {
        for (let i = 0; i < offsetPts.length - 1; i += 1) {
          const a = offsetPts[i];
          const b = offsetPts[i + 1];
          const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
          const subSteps = isStairs ? Math.max(1, Math.ceil(segLen / 2.6)) : 1;
          const halfStep = (road.width ?? 3.2) * 0.5;
          const segGrade = segLen > 0.25 ? Math.abs(b[1] - a[1]) / segLen : 0;
          const stairRx = segLen > 0.25 ? -(b[2] - a[2]) / segLen : 0;
          const stairRz = segLen > 0.25 ? (b[0] - a[0]) / segLen : 1;
          for (let s = 0; s <= subSteps; s += 1) {
            if (i > 0 && s === 0) {
              continue;
            }
            const f = s / subSteps;
            const px = a[0] + (b[0] - a[0]) * f;
            const py = a[1] + (b[1] - a[1]) * f;
            const pz = a[2] + (b[2] - a[2]) * f;
            let raisedY = py;
            let isDetached = false;
            if (isStairs) {
              const gHit = visualGroundSampler ? visualGroundSampler(px, pz, py) : null;
              if (gHit && Math.abs(gHit.y - py) <= 4.5) {
                if (gHit.isRoadAsphalt) {
                  isDetached = true;
                } else {
                  raisedY = gHit.y;
                }
              } else {
                const hugged = sampleGroundHuggedStepY(
                  px,
                  py,
                  pz,
                  stairRx,
                  stairRz,
                  halfStep,
                  segGrade,
                  sampleTerrainY,
                  visualGroundSampler,
                );
                if (hugged.detached) {
                  isDetached = true;
                } else {
                  raisedY = hugged.y;
                }
              }
            }
            samplePts.push({ pt: [px, raisedY, pz], outX: 0, outZ: 0, detached: isDetached });
          }
        }
      } else {
        for (let i = 0; i < offsetPts.length - 1; i += 1) {
          const a = offsetPts[i];
          const b = offsetPts[i + 1];
          const ca = clipped[i];
          const cb = clipped[i + 1];
          const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
          const subSteps = Math.max(1, Math.ceil(segLen / 3.5));
          for (let s = 0; s <= subSteps; s += 1) {
            if (i > 0 && s === 0) {
              continue;
            }
            const f = s / subSteps;
            const px = a[0] + (b[0] - a[0]) * f;
            const py = a[1] + (b[1] - a[1]) * f;
            const pz = a[2] + (b[2] - a[2]) * f;
            const cx = ca[0] + (cb[0] - ca[0]) * f;
            const cz = ca[2] + (cb[2] - ca[2]) * f;
            const odx = px - cx;
            const odz = pz - cz;
            const olen = Math.hypot(odx, odz) || 1;
            samplePts.push({
              pt: [px, py, pz],
              outX: odx / olen,
              outZ: odz / olen,
            });
          }
        }
      }

      let currentRun: THREE.Vector3[] = [];
      const lateralProbes = isElevated ? [0] : [0, 1.15, 2.2, 3.2];

      for (let i = 0; i < samplePts.length; i += 1) {
        const { pt, outX, outZ, detached } = samplePts[i];
        let bestWx = pt[0];
        let bestWy = pt[1];
        let bestWz = pt[2];
        let valid = false;

        if (!detached) {
          for (let pi = 0; pi < lateralProbes.length; pi += 1) {
            const shift = lateralProbes[pi];
            const wx = pt[0] + outX * shift;
            const wz = pt[2] + outZ * shift;
            let wy = pt[1];

            if (isElevated) {
              if (wy <= pack.waterY + 1.6) {
                continue;
              }
              const onStepDeck = obstacleGuard.isInsideStepDeck(wx, wy, wz);
              const inLizibaGrassBank =
                wx >= -445 && wx <= -290 && wz >= -182 && wz <= -100;
              if (inLizibaGrassBank && !onStepDeck) {
                continue;
              }
              const gHit = visualGroundSampler ? visualGroundSampler(wx, wz, wy) : null;
              if (gHit && gHit.isRoadAsphalt && Math.abs(gHit.y - wy) < 2.6) {
                continue;
              }
              // 海拔 < 46.5m 地形为非硬化绿草坡/崖壁，若未铺设真实青石梯坎则禁止行人直接横穿裸草坡
              if (!onStepDeck && gHit && (gHit.normalY < 0.92 || gHit.y < 46.5)) {
                continue;
              }
              if (obstacleGuard.isInsideAnyRoadAsphalt(wx, wy, wz, true)) {
                continue;
              }
            } else {
              // 路边人行道严格采样真实视觉地面高程，自动剔除沥青车行道、李子坝未硬化草坡护岸与陡坎墙面
              const inLizibaGrassBank =
                wx >= -445 && wx <= -290 && wz >= -182 && wz <= -100;
              if (inLizibaGrassBank) {
                continue;
              }
              const groundHit = visualGroundSampler ? visualGroundSampler(wx, wz) : null;
              if (visualGroundSampler && (!groundHit || groundHit.isRoadAsphalt)) {
                continue;
              }
              const terrY = groundHit ? groundHit.y : sampleTerrainY(wx, wz);
              // 50m 以上硬化城区台地放行缓坡（normalY >= 0.945）；50m 以下绿坡崖壁带严格限平地亲水步道（normalY >= 0.978），杜绝行人踩陡草坡
              const minNormalY = terrY >= 49.5 ? 0.945 : 0.978;
              const maxRelY = terrY >= 49.5 ? 0.85 : 0.65;
              const slopeOk = groundHit ? groundHit.normalY >= minNormalY : false;
              const relY = terrY - pt[1];
              if (!slopeOk || terrY <= pack.waterY + 1.6 || relY < -maxRelY || relY > maxRelY) {
                continue;
              }
              wy = terrY;
            }

            if (obstacleGuard.isStaticBlocked(wx, wy, wz)) {
              continue;
            }
            if (!isElevated && (obstacleGuard.isInsideAnyRoadAsphalt(wx, wy, wz, true) || obstacleGuard.isInsideStepDeck(wx, wy, wz))) {
              continue;
            }
            if (isQiansimenBridge && obstacleGuard.isInsideOtherCarLane(road.id, wx, wy, wz)) {
              continue;
            }

            bestWx = wx;
            bestWy = wy;
            bestWz = wz;
            valid = true;
            break;
          }
        }

        const candidate = new THREE.Vector3(bestWx, bestWy, bestWz);
        if (valid && currentRun.length > 0) {
          const prev = currentRun[currentRun.length - 1];
          const stepDyOk = isElevated || Math.abs(candidate.y - prev.y) <= 0.85;
          if (
            !stepDyOk ||
            !obstacleGuard.isSegmentClear(
              prev,
              candidate,
              road.id,
              isQiansimenBridge,
              true,
              !isElevated,
            )
          ) {
            if (currentRun.length >= 2) {
              pushPolyline(currentRun, isStairs, isElevated);
              pushPolyline([...currentRun].reverse(), isStairs, isElevated);
            }
            currentRun = [candidate];
            continue;
          }
        }

        if (valid) {
          currentRun.push(candidate);
        } else {
          if (currentRun.length >= 2) {
            pushPolyline(currentRun, isStairs, isElevated);
            pushPolyline([...currentRun].reverse(), isStairs, isElevated);
          }
          currentRun = [];
        }
      }

      if (currentRun.length >= 2) {
        pushPolyline(currentRun, isStairs, isElevated);
        pushPolyline([...currentRun].reverse(), isStairs, isElevated);
      }
    }
  }

  // 核心地标广场近景漫步环线（按 1.5m 细分，无条件贴合真实视觉地面，命中失效或陡坡直接截断杜绝浮空）
  const pushValidatedManualLoop = (waypoints: THREE.Vector3[]): void => {
    let run: THREE.Vector3[] = [];
    for (let i = 0; i < waypoints.length - 1; i += 1) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const steps = Math.max(1, Math.ceil(a.distanceTo(b) / 1.5));
      for (let s = 0; s <= steps; s += 1) {
        if (i > 0 && s === 0) {
          continue;
        }
        const pt = new THREE.Vector3().lerpVectors(a, b, s / steps);
        let groundValid = true;
        if (visualGroundSampler) {
          const hit = visualGroundSampler(pt.x, pt.z);
          if (!hit || hit.isRoadAsphalt || hit.normalY < 0.86 || hit.y <= pack.waterY + 1.6) {
            groundValid = false;
          } else {
            pt.y = hit.y;
          }
        } else {
          pt.y = sampleTerrainY(pt.x, pt.z);
          if (pt.y <= pack.waterY + 1.6) {
            groundValid = false;
          }
        }
        const blocked =
          !groundValid ||
          obstacleGuard.isStaticBlocked(pt.x, pt.y, pt.z) ||
          obstacleGuard.isInsideAnyRoadAsphalt(pt.x, pt.y, pt.z, true) ||
          obstacleGuard.isInsideStepDeck(pt.x, pt.y, pt.z);
        if (!blocked) {
          const prev = run.length > 0 ? run[run.length - 1] : null;
          const stepOk =
            !prev ||
            (Math.abs(pt.y - prev.y) <= 0.65 &&
              obstacleGuard.isSegmentClear(prev, pt, -1, false, true));
          if (stepOk) {
            run.push(pt);
          } else {
            if (run.length >= 2) {
              pushPolyline(run, false, false);
              pushPolyline([...run].reverse(), false, false);
            }
            run = [pt];
          }
        } else {
          if (run.length >= 2) {
            pushPolyline(run, false, false);
            pushPolyline([...run].reverse(), false, false);
          }
          run = [];
        }
      }
    }
    if (run.length >= 2) {
      pushPolyline(run, false, false);
      pushPolyline([...run].reverse(), false, false);
    }
  };

  const jfbVp = viewpoints.find((v) => v.id === 'jiefangbei');
  if (jfbVp) {
    // 解放碑内圈大理石广场（严格内缩避开 r=14m 碑座护栏与南侧路缘边线）及南/东侧外围宽幅步行带
    pushValidatedManualLoop([
      new THREE.Vector3(-367, jfbVp.y - 0.8, 385),
      new THREE.Vector3(-368, jfbVp.y - 0.8, 369),
      new THREE.Vector3(-340, jfbVp.y - 0.8, 365),
      new THREE.Vector3(-336, jfbVp.y - 0.8, 383),
      new THREE.Vector3(-354, jfbVp.y - 0.8, 389),
      new THREE.Vector3(-367, jfbVp.y - 0.8, 385),
    ]);
    pushValidatedManualLoop([
      new THREE.Vector3(-348, jfbVp.y - 0.8, 412),
      new THREE.Vector3(-326, jfbVp.y - 0.8, 404),
      new THREE.Vector3(-315.5, jfbVp.y - 0.8, 380),
      new THREE.Vector3(-319.5, jfbVp.y - 0.8, 358),
    ]);
  }

  const hydVp = viewpoints.find((v) => v.id === 'hongyadong');
  if (hydVp) {
    pushValidatedManualLoop([
      new THREE.Vector3(hydVp.x - 36, hydVp.y - 0.84, hydVp.z + 18),
      new THREE.Vector3(hydVp.x - 14, hydVp.y - 0.84, hydVp.z + 6),
      new THREE.Vector3(hydVp.x + 12, hydVp.y - 0.84, hydVp.z - 8),
      new THREE.Vector3(hydVp.x + 38, hydVp.y - 0.84, hydVp.z - 22),
    ]);
  }

  // 江北嘴来福士亲水观景露台（与 JBZ_Shore_Base 露台平面 y=9.28 精准对齐，内缩栏杆 3.2m 防穿栏）
  const pushElevatedScenicLoop = (pts: THREE.Vector3[]): void => {
    const cum: number[] = [0];
    let acc = 0;
    for (let i = 1; i < pts.length; i += 1) {
      acc += pts[i].distanceTo(pts[i - 1]);
      cum.push(acc);
    }
    if (acc < 10) return;
    paths.push({
      id: paths.length,
      points: pts,
      cumLengths: cum,
      totalLength: acc,
      isHotspot: true,
      isStairs: false,
      isElevatedWalkway: true,
      nextPaths: [],
    });
    const rev = [...pts].reverse();
    const revCum: number[] = [0];
    let revAcc = 0;
    for (let i = 1; i < rev.length; i += 1) {
      revAcc += rev[i].distanceTo(rev[i - 1]);
      revCum.push(revAcc);
    }
    paths.push({
      id: paths.length,
      points: rev,
      cumLengths: revCum,
      totalLength: revAcc,
      isHotspot: true,
      isStairs: false,
      isElevatedWalkway: true,
      nextPaths: [],
    });
  };

  const rDeckYaw = (24 * Math.PI) / 180;
  const rCs = Math.cos(rDeckYaw);
  const rSn = Math.sin(rDeckYaw);
  const toRafflesWorld = (lx: number, lz: number): THREE.Vector3 =>
    new THREE.Vector3(62.0 + lx * rCs - lz * rSn, 11.52, -856.0 + lx * rSn + lz * rCs);
  pushElevatedScenicLoop([
    toRafflesWorld(-16.5, 5.2),
    toRafflesWorld(0.0, 5.4),
    toRafflesWorld(16.5, 5.2),
    toRafflesWorld(16.5, -3.5),
    toRafflesWorld(0.0, -4.0),
    toRafflesWorld(-16.5, -3.5),
    toRafflesWorld(-16.5, 5.2),
  ]);
  // 增补来福士平台前景与中景纵深漫步环线（避让 lz=-1.6 观景长椅），让游客自然分布在平台前后景
  pushElevatedScenicLoop([
    toRafflesWorld(-14.5, 1.4),
    toRafflesWorld(0.0, 1.8),
    toRafflesWorld(14.5, 1.4),
    toRafflesWorld(14.5, -5.4),
    toRafflesWorld(0.0, -5.8),
    toRafflesWorld(-14.5, -5.4),
    toRafflesWorld(-14.5, 1.4),
  ]);

  // 长江索道新华路北站观景露台与站前宽幅广场游客漫步环线（覆盖悬挑主露台、左侧延展临崖带与站房入站广场）
  const cYaw = Math.atan2(380, 230);
  const cCs = Math.cos(cYaw);
  const cSn = Math.sin(cYaw);
  const toCableWorld = (lx: number, lz: number): THREE.Vector3 =>
    new THREE.Vector3(457.2 + lx * cCs + lz * cSn, 56.57, 398.6 - lx * cSn + lz * cCs);
  // 长江索道新华路北站悬挑主露台与左侧 (+X) 延伸平台严格贴合混凝土顶面 y=56.57（彻底根除采样到台下地形导致的半沉穿模）
  pushElevatedScenicLoop([
    toCableWorld(-5.4, -1.5),
    toCableWorld(5.4, -1.5),
    toCableWorld(22.2, -1.5),
    toCableWorld(22.2, -3.7),
    toCableWorld(5.4, -3.7),
    toCableWorld(-5.4, -3.7),
    toCableWorld(-5.4, -1.5),
  ]);
  // 索道北站站前宽幅实心广场漫步环线（保持在悬挑台后方 lz <= -6.8 实心硬化地砖区，让游客自然分布在广场中轴与左翼）
  pushValidatedManualLoop([
    toCableWorld(-4.0, -7.2),
    toCableWorld(4.5, -7.2),
    toCableWorld(13.5, -7.2),
    toCableWorld(14.5, -11.8),
    toCableWorld(5.5, -12.8),
    toCableWorld(-4.5, -11.8),
    toCableWorld(-4.0, -7.2),
  ]);

  // 仅当相邻街口端点间距 <= 5.5m 且过渡连线不穿越压顶/护栏/建筑时建立续行连通
  const startBuckets = new Map<string, number[]>();
  const cell = 10;
  for (const p of paths) {
    const s = p.points[0];
    const key = `${Math.floor(s.x / cell)}_${Math.floor(s.z / cell)}`;
    let list = startBuckets.get(key);
    if (!list) {
      list = [];
      startBuckets.set(key, list);
    }
    list.push(p.id);
  }

  for (const pA of paths) {
    const endPt = pA.points[pA.points.length - 1];
    const prevPt = pA.points[pA.points.length - 2];
    const dirAx = endPt.x - prevPt.x;
    const dirAz = endPt.z - prevPt.z;
    const lenA = Math.hypot(dirAx, dirAz) || 1;

    const bx = Math.floor(endPt.x / cell);
    const bz = Math.floor(endPt.z / cell);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const list = startBuckets.get(`${bx + dx}_${bz + dz}`);
        if (!list) {
          continue;
        }
        for (const bid of list) {
          if (bid === pA.id) {
            continue;
          }
          const pB = paths[bid];
          const startB = pB.points[0];
          if (
            Math.hypot(endPt.x - startB.x, endPt.z - startB.z) > 7.5 ||
            Math.abs(endPt.y - startB.y) > 2.2
          ) {
            continue;
          }
          const nextB = pB.points[1];
          const dirBx = nextB.x - startB.x;
          const dirBz = nextB.z - startB.z;
          const lenB = Math.hypot(dirBx, dirBz) || 1;
          const dot = (dirAx * dirBx + dirAz * dirBz) / (lenA * lenB);
          const forbidAsphalt = !pA.isElevatedWalkway && !pB.isElevatedWalkway;
          if (dot > -0.35 && obstacleGuard.isSegmentClear(endPt, startB, -1, false, forbidAsphalt)) {
            pA.nextPaths.push(bid);
          }
        }
      }
    }
  }

  return { paths, obstacleGuard };
}
