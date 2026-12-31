import type {
  RadarBuildingFootprint,
  RadarPackData,
} from '@/engine/minimap/RadarTypes';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import {
  computeMiterOffsets,
  getRoadHalfWidth,
  isClosedUnnamedPedestrianLoop,
  type CopingSegment,
} from '@/engine/world/props/RoadRetainingWallBuilder';
import type { StreetFurnitureLayout } from '@/engine/world/props/furniture/StreetFurnitureLayout';

/** 连续梯坎不锈钢扶手与夜间踏步灯折线链 */
export interface StepHandrailChain {
  points: Array<[number, number, number]>;
}

/** 连续实心条石梯坎踏步与混凝土护肩基础链（高出坡面地形杜绝绿草掩埋） */
export interface StepDeckChain {
  points: Array<[number, number, number]>;
  halfWidth: number;
}

/** 连续两江滨江防洪堤景观灯带与亲水栏杆折线链 */
export interface BinjiangRibbonChain {
  points: Array<[number, number, number]>;
  outwardNormals: Array<[number, number]>;
  isYangtze: boolean;
}

/** 单个山城街头烟火道具的世界空间姿态 */
export interface StreetPropPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
}

/** 供行人避障导航图消费的静态街头道具圆形障碍 */
export interface StreetPropObstacle {
  x: number;
  y: number;
  z: number;
  radius: number;
}

/** 第三枪完整布局结果：梯坎扶手、滨江灯带、5 类街头烟火道具及行人避障圆清单 */
export interface ChongqingStreetLifeLayout {
  stepDeckChains: StepDeckChain[];
  stepHandrailChains: StepHandrailChain[];
  binjiangRibbonChains: BinjiangRibbonChain[];
  busShelters: StreetPropPlacement[];
  hotpotTables: StreetPropPlacement[];
  kiosks: StreetPropPlacement[];
  trashBins: StreetPropPlacement[];
  bollards: StreetPropPlacement[];
  pedestrianObstacles: StreetPropObstacle[];
}

export interface VisualGroundSample {
  y: number;
  normalY: number;
  isRoadAsphalt?: boolean;
}

/** 提取轻轨 2 号线（穿楼段外部）独柱高架桥墩的世界空间水平坐标，与 Blender 雕刻器 1:1 对齐 */
export function extractMonorailPierCoords(pack: RadarPackData): Array<{ x: number; z: number }> {
  const piers: Array<{ x: number; z: number }> = [];
  const lines = pack.transitLines;
  if (!lines) {
    return piers;
  }
  const l2 = lines.find((line) => line.id === 'line2_pierce');
  if (!l2 || l2.pts.length < 3) {
    return piers;
  }
  // 站厅大楼中心 (-328.0, -136.5)，半宽 27m + 4.5m 外扩区无独立桥墩，与 liziba_monorail_sculptor.py 严格一致
  const stationX = -328.0;
  const stationZ = -136.5;
  const ang = (1.12 * Math.PI) / 180;
  const ux = Math.cos(ang);
  const uz = -Math.sin(ang);
  for (let i = 2; i < l2.pts.length - 1; i += 2) {
    const pt = l2.pts[i];
    const relU = (pt[0] - stationX) * ux + (pt[2] - stationZ) * uz;
    if (Math.abs(relU) > 31.5) {
      piers.push({ x: pt[0], z: pt[2] });
    }
  }
  return piers;
}

/** 单点梯坎高程贴合计算（唯一真源：供梯坎建模与行人阶梯路径共用，杜绝 OSM 高差漂移导致的平台悬空） */
export function sampleGroundHuggedStepY(
  px: number,
  py: number,
  pz: number,
  rx: number,
  rz: number,
  halfStep: number,
  localGrade: number,
  sampleTerrainY: (worldX: number, worldZ: number) => number,
  sampleVisualGround: ((worldX: number, worldZ: number) => VisualGroundSample | null) | null,
): { y: number; normalY: number; detached: boolean } {
  const centerHit = sampleVisualGround ? sampleVisualGround(px, pz) : null;
  const centerY = centerHit ? centerHit.y : sampleTerrainY(px, pz);
  const centerNormalY = centerHit ? centerHit.normalY : 1.0;

  if (Math.abs(centerY - py) > 4.5) {
    return { y: centerY, normalY: centerNormalY, detached: true };
  }
  // 采用横断面 5 点地形包络抬升并按横坡限幅，兼顾陡峭绿草山坡越草（如李子坝梯坎）与平缓地形防过度悬空
  let bestY = centerY;
  const maxUphillCap = bestY + (centerNormalY < 0.94 || localGrade >= 0.1 ? 0.68 : 0.28);
  const probeOffsets = [-halfStep * 0.65, halfStep * 0.65, -(halfStep + 0.22), halfStep + 0.22];
  for (let k = 0; k < probeOffsets.length; k += 1) {
    const lat = probeOffsets[k];
    const gx = px + rx * lat;
    const gz = pz + rz * lat;
    const hit = sampleVisualGround ? sampleVisualGround(gx, gz) : null;
    const gy = hit ? hit.y : sampleTerrainY(gx, gz);
    if (Math.abs(gy - centerY) <= 1.8 && gy > bestY) {
      bestY = Math.min(gy, maxUphillCap);
    }
  }

  const lift = centerNormalY < 0.94 || localGrade >= 0.1 ? 0.24 : 0.1;
  return { y: bestY + lift, normalY: centerNormalY, detached: false };
}

interface IndexedRoadSeg {
  roadId: number;
  isStairs: boolean;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  halfW: number;
}

interface IndexedBldg {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Array<[number, number]>;
}

const WORLD_BOUND = 885;
const GRID_CELL = 30;

function hash01(x: number, z: number, salt: number): number {
  const n = Math.sin(x * 12.9898 + z * 78.233 + salt * 37.719) * 43758.5453;
  return n - Math.floor(n);
}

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

function distSqToSegXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { distSq: number; t: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  if (l2 < 1e-6) {
    const ox = px - ax;
    const oz = pz - az;
    return { distSq: ox * ox + oz * oz, t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  const ox = px - (ax + dx * t);
  const oz = pz - (az + dz * t);
  return { distSq: ox * ox + oz * oz, t };
}

class StreetLifeCollisionGuard {
  private readonly roadBuckets = new Map<string, IndexedRoadSeg[]>();
  private readonly bldgBuckets = new Map<string, IndexedBldg[]>();
  private readonly copingBuckets = new Map<string, CopingSegment[]>();
  private readonly stairBuckets = new Map<string, Array<{ ax: number; ay: number; az: number; bx: number; by: number; bz: number; hw: number }>>();
  private readonly placedBuckets = new Map<string, Array<{ x: number; y: number; z: number; r: number }>>();
  private readonly monorailPiers: Array<{ x: number; z: number }>;
  private readonly viewpoints: LandmarkViewpoint[];
  private readonly waterY: number;

  constructor(
    pack: RadarPackData,
    viewpoints: LandmarkViewpoint[],
    furniture: StreetFurnitureLayout,
    copingSegments: CopingSegment[],
    signalPoles: ReadonlyArray<{ x: number; y: number; z: number }> = [],
  ) {
    this.viewpoints = viewpoints;
    this.waterY = pack.waterY;
    this.monorailPiers = extractMonorailPierCoords(pack);

    for (const road of pack.roads) {
      if (road.pts.length < 2 || isClosedUnnamedPedestrianLoop(road)) {
        continue;
      }
      const halfW = road.tier === 3 ? 1.85 : getRoadHalfWidth(road);
      for (let i = 0; i < road.pts.length - 1; i += 1) {
        const a = road.pts[i];
        const b = road.pts[i + 1];
        const item: IndexedRoadSeg = {
          roadId: road.id,
          isStairs: road.tier === 3,
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          halfW,
        };
        const minCx = Math.floor((Math.min(a[0], b[0]) - halfW - 3) / GRID_CELL);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + halfW + 3) / GRID_CELL);
        const minCz = Math.floor((Math.min(a[2], b[2]) - halfW - 3) / GRID_CELL);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + halfW + 3) / GRID_CELL);
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          for (let cz = minCz; cz <= maxCz; cz += 1) {
            const key = `${cx},${cz}`;
            let list = this.roadBuckets.get(key);
            if (!list) {
              list = [];
              this.roadBuckets.set(key, list);
            }
            list.push(item);
          }
        }
      }
    }

    for (const b of pack.buildings) {
      this.indexBuilding(b);
    }

    for (const c of copingSegments) {
      const minCx = Math.floor((Math.min(c.ax, c.bx) - 2) / GRID_CELL);
      const maxCx = Math.floor((Math.max(c.ax, c.bx) + 2) / GRID_CELL);
      const minCz = Math.floor((Math.min(c.az, c.bz) - 2) / GRID_CELL);
      const maxCz = Math.floor((Math.max(c.az, c.bz) + 2) / GRID_CELL);
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const key = `${cx},${cz}`;
          let list = this.copingBuckets.get(key);
          if (!list) {
            list = [];
            this.copingBuckets.set(key, list);
          }
          list.push(c);
        }
      }
    }

    for (const lamp of furniture.lamps) {
      this.recordObstacle(lamp.x, lamp.y, lamp.z, 1.85);
    }
    for (const tree of furniture.trees) {
      this.recordObstacle(tree.x, tree.y, tree.z, 2.85);
    }
    for (const pole of signalPoles) {
      this.recordObstacle(pole.x, pole.y, pole.z, 2.65);
    }
    for (const chain of [...furniture.bridgeRailChains, ...furniture.cliffRailChains]) {
      for (let i = 0; i < chain.points.length - 1; i += 1) {
        const a = chain.points[i];
        const b = chain.points[i + 1];
        this.recordStairOrRailZone(a[0], a[1], a[2], b[0], b[1], b[2], 0.45);
      }
    }
  }

  public recordStairOrRailZone(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    hw: number,
  ): void {
    const item = { ax, ay, az, bx, by, bz, hw };
    const pad = hw + 3.0;
    const minCx = Math.floor((Math.min(ax, bx) - pad) / GRID_CELL);
    const maxCx = Math.floor((Math.max(ax, bx) + pad) / GRID_CELL);
    const minCz = Math.floor((Math.min(az, bz) - pad) / GRID_CELL);
    const maxCz = Math.floor((Math.max(az, bz) + pad) / GRID_CELL);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = `${cx},${cz}`;
        let list = this.stairBuckets.get(key);
        if (!list) {
          list = [];
          this.stairBuckets.set(key, list);
        }
        list.push(item);
      }
    }
  }

  public isNearStairOrRail(x: number, y: number, z: number, margin: number): boolean {
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    const list = this.stairBuckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const s of list) {
      const { distSq, t } = distSqToSegXZ(x, z, s.ax, s.az, s.bx, s.bz);
      const lim = s.hw + margin;
      if (distSq < lim * lim) {
        const sy = s.ay + (s.by - s.ay) * t;
        if (Math.abs(sy - y) < 3.5) {
          return true;
        }
      }
    }
    return false;
  }

  public isNearMonorailPier(x: number, z: number, margin: number): boolean {
    const rSq = margin * margin;
    for (let i = 0; i < this.monorailPiers.length; i += 1) {
      const p = this.monorailPiers[i];
      const dx = x - p.x;
      const dz = z - p.z;
      if (dx * dx + dz * dz < rSq) {
        return true;
      }
    }
    return false;
  }

  public isSegmentNearMonorailPier(
    ax: number,
    az: number,
    bx: number,
    bz: number,
    margin: number,
  ): boolean {
    const rSq = margin * margin;
    for (let i = 0; i < this.monorailPiers.length; i += 1) {
      const p = this.monorailPiers[i];
      if (distSqToSegXZ(p.x, p.z, ax, az, bx, bz).distSq < rSq) {
        return true;
      }
    }
    return false;
  }

  public isOutOfWorld(x: number, z: number): boolean {
    return Math.abs(x) > WORLD_BOUND || Math.abs(z) > WORLD_BOUND;
  }

  public isOverWater(y: number, margin = 1.6): boolean {
    return y <= this.waterY + margin;
  }

  public isNearViewpoint(x: number, z: number, minRadius = 8.4): boolean {
    const rSq = minRadius * minRadius;
    for (const vp of this.viewpoints) {
      const dx = x - vp.x;
      const dz = z - vp.z;
      if (dx * dx + dz * dz < rSq) {
        return true;
      }
      const vdx = x - vp.vehicleX;
      const vdz = z - vp.vehicleZ;
      if (vdx * vdx + vdz * vdz < rSq * 0.72) {
        return true;
      }
    }
    return false;
  }

  public isInsideRoadway(
    x: number,
    y: number,
    z: number,
    extraMargin: number,
    excludeRoadId = -1,
    verticalBand = 4.2,
    ignoreStairs = false,
  ): boolean {
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    const list = this.roadBuckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const seg of list) {
      if (excludeRoadId >= 0 && seg.roadId === excludeRoadId) {
        continue;
      }
      if (ignoreStairs && seg.isStairs) {
        continue;
      }
      const { distSq, t } = distSqToSegXZ(x, z, seg.ax, seg.az, seg.bx, seg.bz);
      const limit = Math.max(0.5, seg.halfW - 0.15 + extraMargin);
      if (distSq < limit * limit) {
        const roadY = seg.ay + (seg.by - seg.ay) * t;
        const deltaY = roadY - y;
        if (deltaY > -verticalBand && deltaY < verticalBand + 0.3) {
          return true;
        }
      }
    }
    return false;
  }

  public isInsideBuilding(x: number, z: number, margin: number): boolean {
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    const list = this.bldgBuckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    const mSq = margin * margin;
    for (const b of list) {
      if (
        x < b.minX - margin ||
        x > b.maxX + margin ||
        z < b.minZ - margin ||
        z > b.maxZ + margin
      ) {
        continue;
      }
      if (pointInPolyXZ(x, z, b.pts)) {
        return true;
      }
      if (margin > 0) {
        for (let i = 0; i < b.pts.length; i += 1) {
          const p0 = b.pts[i];
          const p1 = b.pts[(i + 1) % b.pts.length];
          if (distSqToSegXZ(x, z, p0[0], p0[1], p1[0], p1[1]).distSq < mSq) {
            return true;
          }
        }
      }
    }
    return false;
  }

  public isNearCoping(x: number, y: number, z: number, margin: number): boolean {
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    const list = this.copingBuckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const c of list) {
      const { distSq, t } = distSqToSegXZ(x, z, c.ax, c.az, c.bx, c.bz);
      const lim = c.halfWidth + margin;
      if (distSq < lim * lim) {
        const cy = c.ay + (c.by - c.ay) * t;
        if (Math.abs(cy - y) < 3.5) {
          return true;
        }
      }
    }
    return false;
  }

  public isBlockedByExistingProp(x: number, y: number, z: number, radius: number): boolean {
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const list = this.placedBuckets.get(`${cx + dx},${cz + dz}`);
        if (!list) {
          continue;
        }
        for (const item of list) {
          if (Math.abs(item.y - y) > 5.0) {
            continue;
          }
          const minSep = item.r + radius;
          const ox = x - item.x;
          const oz = z - item.z;
          if (ox * ox + oz * oz < minSep * minSep) {
            return true;
          }
        }
      }
    }
    return false;
  }

  public recordObstacle(x: number, y: number, z: number, radius: number): void {
    const item = { x, y, z, r: radius };
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    const key = `${cx},${cz}`;
    let list = this.placedBuckets.get(key);
    if (!list) {
      list = [];
      this.placedBuckets.set(key, list);
    }
    list.push(item);
  }

  private indexBuilding(b: RadarBuildingFootprint): void {
    if (b.pts.length < 3) {
      return;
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
    const item: IndexedBldg = { minX, maxX, minZ, maxZ, pts: b.pts };
    const pad = 3.0;
    const minCx = Math.floor((minX - pad) / GRID_CELL);
    const maxCx = Math.floor((maxX + pad) / GRID_CELL);
    const minCz = Math.floor((minZ - pad) / GRID_CELL);
    const maxCz = Math.floor((maxZ + pad) / GRID_CELL);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = `${cx},${cz}`;
        let list = this.bldgBuckets.get(key);
        if (!list) {
          list = [];
          this.bldgBuckets.set(key, list);
        }
        list.push(item);
      }
    }
  }
}

function isSpacingOk(
  list: StreetPropPlacement[],
  x: number,
  y: number,
  z: number,
  minDist: number,
): boolean {
  const sq = minDist * minDist;
  for (const p of list) {
    if (Math.abs(p.y - y) > 7.0) {
      continue;
    }
    const dx = x - p.x;
    const dz = z - p.z;
    if (dx * dx + dz * dz < sq) {
      return false;
    }
  }
  return true;
}

/**
 * 计算第三枪全城山城梯坎扶手地灯、两江滨江景观灯带及 5 类街头烟火道具的零穿模空间布局
 */
export function computeChongqingStreetLifeLayout(
  pack: RadarPackData,
  viewpoints: LandmarkViewpoint[],
  furniture: StreetFurnitureLayout,
  copingSegments: CopingSegment[],
  sampleTerrainY: (worldX: number, worldZ: number) => number,
  sampleVisualGround: (worldX: number, worldZ: number) => VisualGroundSample | null,
  signalPoles: ReadonlyArray<{ x: number; y: number; z: number }> = [],
): ChongqingStreetLifeLayout {
  const guard = new StreetLifeCollisionGuard(
    pack,
    viewpoints,
    furniture,
    copingSegments,
    signalPoles,
  );
  const layout: ChongqingStreetLifeLayout = {
    stepDeckChains: [],
    stepHandrailChains: [],
    binjiangRibbonChains: [],
    busShelters: [],
    hotpotTables: [],
    kiosks: [],
    trashBins: [],
    bollards: [],
    pedestrianObstacles: [],
  };

  // 先预筛全部真实攀升型山坡梯坎，剔除平地广场伪梯坎与侧倾绿草坡上的近水平碎步悬空混凝土块
  interface EvaluatedStair {
    road: RadarPackData['roads'][number];
    halfStep: number;
    railOffset: number;
    raisedCenter: Array<[number, number, number]>;
    detachedFlags: boolean[];
    totalHoriz: number;
    isGenuineHillside: boolean;
  }
  const evaluatedStairs: EvaluatedStair[] = [];

  for (const road of pack.roads) {
    if (road.tier !== 3 || road.pts.length < 2) {
      continue;
    }
    const halfStep = (road.width ?? 3.2) * 0.5;
    const railOffset = Math.max(1.25, halfStep - 0.12);

    const raisedCenter: Array<[number, number, number]> = [];
    const detachedFlags: boolean[] = [];
    let minSampleY = Infinity;
    let maxSampleY = -Infinity;
    let maxGrade = 0;
    let totalHoriz = 0;
    let validCount = 0;

    for (let i = 0; i < road.pts.length - 1; i += 1) {
      const a = road.pts[i];
      const b = road.pts[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const horiz = Math.hypot(dx, dz);
      if (horiz < 0.25) {
        continue;
      }
      totalHoriz += horiz;
      const segGrade = Math.abs(dy) / horiz;
      if (segGrade > maxGrade) {
        maxGrade = segGrade;
      }
      const rx = -dz / horiz;
      const rz = dx / horiz;
      const steps = Math.max(1, Math.ceil(horiz / 2.6));
      for (let s = 0; s <= steps; s += 1) {
        if (i > 0 && s === 0) {
          continue;
        }
        const t = s / steps;
        const px = a[0] + dx * t;
        const py = a[1] + dy * t;
        const pz = a[2] + dz * t;
        const sampled = sampleGroundHuggedStepY(
          px,
          py,
          pz,
          rx,
          rz,
          halfStep,
          segGrade,
          sampleTerrainY,
          sampleVisualGround,
        );
        if (!sampled.detached) {
          if (sampled.y < minSampleY) minSampleY = sampled.y;
          if (sampled.y > maxSampleY) maxSampleY = sampled.y;
          validCount += 1;
        }
        raisedCenter.push([px, sampled.y, pz]);
        detachedFlags.push(sampled.detached);
      }
    }
    if (raisedCenter.length < 2 || validCount < 2) {
      continue;
    }
    const totalRise = maxSampleY - minSampleY;
    const overallGrade = totalHoriz > 0.5 ? totalRise / totalHoriz : 0;
    // 真实梯坎必须具备显著垂直爬升与陡坡梯度，彻底剔除侧倾绿草坡上的近水平死胡同悬空混凝土横台
    const isGenuineHillside =
      (totalRise >= 2.6 && overallGrade >= 0.16) ||
      (totalRise >= 4.2 && overallGrade >= 0.12);
    evaluatedStairs.push({
      road,
      halfStep,
      railOffset,
      raisedCenter,
      detachedFlags,
      totalHoriz,
      isGenuineHillside,
    });
  }

  // 收集真实山坡梯坎的端点与折点，仅保留与其紧邻衔接且长度适中的短折返过渡平台段
  const hillsideAnchors: Array<[number, number, number]> = [];
  for (const st of evaluatedStairs) {
    if (!st.isGenuineHillside) continue;
    for (let i = 0; i < st.raisedCenter.length; i += 1) {
      if (!st.detachedFlags[i]) {
        hillsideAnchors.push(st.raisedCenter[i]);
      }
    }
  }
  const connectsToHillside = (st: EvaluatedStair): boolean => {
    if (st.totalHoriz > 14.0) {
      return false;
    }
    const endA = st.raisedCenter[0];
    const endB = st.raisedCenter[st.raisedCenter.length - 1];
    let hitA = false;
    let hitB = false;
    for (let k = 0; k < hillsideAnchors.length; k += 1) {
      const anc = hillsideAnchors[k];
      if (!hitA && Math.hypot(endA[0] - anc[0], endA[2] - anc[2]) <= 4.5 && Math.abs(endA[1] - anc[1]) <= 1.8) {
        hitA = true;
      }
      if (!hitB && Math.hypot(endB[0] - anc[0], endB[2] - anc[2]) <= 4.5 && Math.abs(endB[1] - anc[1]) <= 1.8) {
        hitB = true;
      }
      if (hitA && hitB) {
        return true;
      }
    }
    return false;
  };

  for (const st of evaluatedStairs) {
    if (!st.isGenuineHillside && !connectsToHillside(st)) {
      continue;
    }
    const { road, halfStep, railOffset, raisedCenter, detachedFlags } = st;
    const pierClearance = halfStep + 1.85;

    const survivingRuns: Array<Array<[number, number, number]>> = [];
    let deckChain: Array<[number, number, number]> = [];
    const flushDeckChain = (): void => {
      if (deckChain.length >= 2) {
        let runLen = 0;
        let runMinY = Infinity;
        let runMaxY = -Infinity;
        for (let k = 0; k < deckChain.length; k += 1) {
          const p = deckChain[k];
          if (p[1] < runMinY) runMinY = p[1];
          if (p[1] > runMaxY) runMaxY = p[1];
          if (k > 0) {
            runLen += Math.hypot(p[0] - deckChain[k - 1][0], p[2] - deckChain[k - 1][2]);
          }
        }
        const runRise = runMaxY - runMinY;
        const keepRun = runLen >= 6.5 && runRise >= 1.65;
        if (keepRun) {
          survivingRuns.push(deckChain);
          layout.stepDeckChains.push({ points: deckChain, halfWidth: halfStep });
          for (let k = 0; k < deckChain.length - 1; k += 1) {
            const p0 = deckChain[k];
            const p1 = deckChain[k + 1];
            guard.recordStairOrRailZone(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], halfStep + 0.35);
          }
        }
      }
      deckChain = [];
    };
    const isPointNearRoadOrAsphalt = (px: number, py: number, pz: number): boolean => {
      const hit = sampleVisualGround(px, pz);
      if (hit && hit.isRoadAsphalt && Math.abs(hit.y - py) < 2.8) {
        return true;
      }
      return (
        guard.isOverWater(py, 1.2) ||
        guard.isInsideRoadway(px, py, pz, 1.35, road.id, 4.5, true) ||
        guard.isInsideBuilding(px, pz, 0.45)
      );
    };

    for (let i = 0; i < raisedCenter.length - 1; i += 1) {
      if (detachedFlags[i] || detachedFlags[i + 1]) {
        flushDeckChain();
        continue;
      }
      const rawA = raisedCenter[i];
      const rawB = raisedCenter[i + 1];
      const rawLen = Math.hypot(rawB[0] - rawA[0], rawB[2] - rawA[2]);
      const subSteps = Math.max(1, Math.ceil(rawLen / 2.2));
      for (let s = 0; s < subSteps; s += 1) {
        const f0 = s / subSteps;
        const f1 = (s + 1) / subSteps;
        const a: [number, number, number] = [
          rawA[0] + (rawB[0] - rawA[0]) * f0,
          rawA[1] + (rawB[1] - rawA[1]) * f0,
          rawA[2] + (rawB[2] - rawA[2]) * f0,
        ];
        const b: [number, number, number] = [
          rawA[0] + (rawB[0] - rawA[0]) * f1,
          rawA[1] + (rawB[1] - rawA[1]) * f1,
          rawA[2] + (rawB[2] - rawA[2]) * f1,
        ];
        if (guard.isOutOfWorld(a[0], a[2]) || guard.isOutOfWorld(b[0], b[2])) {
          flushDeckChain();
          continue;
        }
        const mx = (a[0] + b[0]) * 0.5;
        const my = (a[1] + b[1]) * 0.5;
        const mz = (a[2] + b[2]) * 0.5;
        if (
          guard.isSegmentNearMonorailPier(a[0], a[2], b[0], b[2], pierClearance) ||
          isPointNearRoadOrAsphalt(a[0], a[1], a[2]) ||
          isPointNearRoadOrAsphalt(mx, my, mz) ||
          isPointNearRoadOrAsphalt(b[0], b[1], b[2])
        ) {
          flushDeckChain();
          continue;
        }
        if (deckChain.length === 0) {
          deckChain.push(a, b);
        } else {
          deckChain.push(b);
        }
      }
    }
    flushDeckChain();

    // 扶手链严格从已通过桥墩与孤段裁剪的实心踏步链同步派生，彻底杜绝无踏步悬浮栏杆或扶手穿桥墩
    for (const run of survivingRuns) {
      for (const side of [-1, 1] as const) {
        const miterPts = computeMiterOffsets(run, side, railOffset);
        const railPts: Array<[number, number, number]> = [];
        for (let i = 0; i < miterPts.length; i += 1) {
          const p = miterPts[i];
          railPts.push([p[0], p[1] + 0.04, p[2]]);
        }
        if (railPts.length >= 2) {
          layout.stepHandrailChains.push({ points: railPts });
        }
      }
    }
  }

  // 两江滨江路临水侧双层暖金景观灯带与亲水栏杆（双距探针锁定真实临江岸线，精准覆盖洪崖洞/李子坝嘉陵江滨江路与长江滨江路）
  for (const road of pack.roads) {
    if (road.bridge || road.tier === 3 || road.pts.length < 2 || road.name.includes('隧道')) {
      continue;
    }
    const isNamedBinjiang =
      road.name.includes('滨江') ||
      road.name.includes('北滨') ||
      road.name.includes('嘉滨') ||
      road.name.includes('长滨');
    if (!isNamedBinjiang && road.avgY > 26.0) {
      continue;
    }
    const halfW = getRoadHalfWidth(road);
    const isYangtze = road.name.includes('长江') || road.pts[0][2] > 260;

    for (const side of [-1, 1] as const) {
      const miterPts = computeMiterOffsets(road.pts, side, halfW + 0.34);
      const nearProbePts = computeMiterOffsets(road.pts, side, halfW + 14.0);
      const farProbePts = computeMiterOffsets(road.pts, side, halfW + 30.0);
      let chainPts: Array<[number, number, number]> = [];
      let chainNormals: Array<[number, number]> = [];
      let chainLen = 0;

      const flushRibbon = (): void => {
        if (chainPts.length >= 2 && chainLen >= 8.0) {
          layout.binjiangRibbonChains.push({
            points: chainPts,
            outwardNormals: chainNormals,
            isYangtze,
          });
        }
        chainPts = [];
        chainNormals = [];
        chainLen = 0;
      };

      for (let i = 0; i < miterPts.length - 1; i += 1) {
        const a = miterPts[i];
        const b = miterPts[i + 1];
        if (guard.isOutOfWorld(a[0], a[2]) || guard.isOutOfWorld(b[0], b[2])) {
          flushRibbon();
          continue;
        }
        const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
        if (segLen < 0.8) {
          continue;
        }

        const midX = (a[0] + b[0]) * 0.5;
        const midY = (a[1] + b[1]) * 0.5;
        const midZ = (a[2] + b[2]) * 0.5;
        // 李子坝嘉陵江滨江路北侧存在下层并行观景支路，跳过上层车道此段滨江栏杆杜绝打卡前景左下角断头短桩
        if (midX >= -420 && midX <= -335 && midZ >= -176 && midZ <= -152) {
          flushRibbon();
          continue;
        }
        const nearY = sampleTerrainY(
          (nearProbePts[i][0] + nearProbePts[i + 1][0]) * 0.5,
          (nearProbePts[i][2] + nearProbePts[i + 1][2]) * 0.5,
        );
        const farY = sampleTerrainY(
          (farProbePts[i][0] + farProbePts[i + 1][0]) * 0.5,
          (farProbePts[i][2] + farProbePts[i + 1][2]) * 0.5,
        );
        const facesRiver =
          nearY <= pack.waterY + 5.2 || (farY <= pack.waterY + 3.2 && midY <= 22.0);
        if (!facesRiver) {
          flushRibbon();
          continue;
        }

        const hasOverlappingCliffRail = furniture.cliffRails.some(
          (r) =>
            Math.abs((r.ay + r.by) * 0.5 - midY) < 2.6 &&
            distSqToSegXZ(midX, midZ, r.ax, r.az, r.bx, r.bz).distSq < 2.4 * 2.4,
        );
        if (
          hasOverlappingCliffRail ||
          guard.isNearViewpoint(midX, midZ, 2.0) ||
          guard.isInsideRoadway(midX, midY, midZ, 0.25, road.id, 1.9) ||
          guard.isInsideBuilding(midX, midZ, 0.55)
        ) {
          flushRibbon();
          continue;
        }

        const dx = b[0] - a[0];
        const dz = b[2] - a[2];
        const ox = (-dz / segLen) * side;
        const oz = (dx / segLen) * side;

        const aPt: [number, number, number] = [a[0], a[1] + 0.16, a[2]];
        const bPt: [number, number, number] = [b[0], b[1] + 0.16, b[2]];
        if (chainPts.length === 0) {
          chainPts.push(aPt, bPt);
          chainNormals.push([ox, oz], [ox, oz]);
        } else {
          chainPts.push(bPt);
          chainNormals.push([ox, oz]);
        }
        chainLen += segLen;
      }
      flushRibbon();
    }
  }

  // 通用高精度人行道/广场平地落位校验（BVH 视觉地表采样 + 坡度门限 + 四角平稳校验）
  const sampleFlatSpot = (
    x: number,
    z: number,
    refRoadY: number | null,
    footprintR: number,
    minNormalY: number,
    checkCorners: boolean,
  ): number | null => {
    if (guard.isOutOfWorld(x, z)) {
      return null;
    }
    const ground = sampleVisualGround(x, z);
    if (!ground || ground.isRoadAsphalt || ground.normalY < minNormalY || guard.isOverWater(ground.y, 2.2)) {
      return null;
    }
    if (refRoadY !== null && Math.abs(ground.y - refRoadY) > 1.55) {
      return null;
    }
    if (
      guard.isNearViewpoint(x, z, 7.6) ||
      guard.isNearMonorailPier(x, z, footprintR + 1.85) ||
      guard.isInsideRoadway(x, ground.y, z, footprintR + 0.58) ||
      guard.isInsideBuilding(x, z, footprintR + 0.68) ||
      guard.isNearCoping(x, ground.y, z, footprintR * 0.45 + 0.16) ||
      guard.isNearStairOrRail(x, ground.y, z, footprintR + 0.65) ||
      guard.isBlockedByExistingProp(x, ground.y, z, footprintR + 0.58)
    ) {
      return null;
    }

    // 对宽体道具（伞桌/报刊亭/候车亭）执行八向视觉沥青与平整度复核，杜绝在路口窄三角导流岛边缘压入柏油车道
    const edgeR = footprintR + 0.42;
    const edgeDiag = edgeR * 0.707;
    const asphaltProbeOffsets: Array<[number, number]> = checkCorners
      ? [
          [edgeR, 0],
          [-edgeR, 0],
          [0, edgeR],
          [0, -edgeR],
          [edgeDiag, edgeDiag],
          [-edgeDiag, edgeDiag],
          [edgeDiag, -edgeDiag],
          [-edgeDiag, -edgeDiag],
        ]
      : [
          [edgeR, 0],
          [-edgeR, 0],
          [0, edgeR],
          [0, -edgeR],
        ];
    for (const [ox, oz] of asphaltProbeOffsets) {
      const cg = sampleVisualGround(x + ox, z + oz);
      if (!cg || (cg.isRoadAsphalt && Math.abs(cg.y - ground.y) < 2.6)) {
        return null;
      }
      if (checkCorners && (cg.normalY < minNormalY - 0.05 || Math.abs(cg.y - ground.y) > 0.34)) {
        return null;
      }
    }
    return ground.y;
  };

  // 核心商圈与花岗岩广场热点区（出生点广场、解放碑步行街、洪崖洞周边、李子坝滨江）优先点缀重庆红伞火锅摊、小卖亭与石材防撞球
  const commercialCenters: Array<{ x: number; z: number; radius: number }> = [
    { x: 54, z: -25, radius: 135 },
    { x: -353, z: 377, radius: 220 },
    { x: -168, z: -173, radius: 185 },
    { x: -328, z: -136, radius: 145 },
    { x: 452, z: 396, radius: 120 },
  ];
  const isInCommercialZone = (x: number, z: number): boolean =>
    commercialCenters.some((c) => (x - c.x) * (x - c.x) + (z - c.z) * (z - c.z) <= c.radius * c.radius);

  const isBlockingJfbStorefrontSightline = (x: number, z: number): boolean =>
    distSqToSegXZ(x, z, -328.0, 404.0, -360.6, 319.3).distSq < 11.5 * 11.5;

  const tryPlaceHotpotCluster = (
    cx: number,
    cz: number,
    yaw: number,
    refY: number | null,
    maxCount: number,
  ): void => {
    if (layout.hotpotTables.length >= maxCount || isBlockingJfbStorefrontSightline(cx, cz)) {
      return;
    }
    const gy = sampleFlatSpot(cx, cz, refY, 1.55, 0.91, true);
    if (gy === null || !isSpacingOk(layout.hotpotTables, cx, gy, cz, 5.8)) {
      return;
    }
    layout.hotpotTables.push({ x: cx, y: gy, z: cz, yaw, scale: 0.96 + hash01(cx, cz, 11) * 0.08 });
    guard.recordObstacle(cx, gy, cz, 2.15);
    layout.pedestrianObstacles.push({ x: cx, y: gy, z: cz, radius: 2.1 });

    // 尝试在紧邻侧方再排 1 桌形成结伴山城露天坝坝茶/火锅氛围
    if (layout.hotpotTables.length < maxCount) {
      const tx = Math.cos(yaw) * 3.85;
      const tz = -Math.sin(yaw) * 3.85;
      if (isBlockingJfbStorefrontSightline(cx + tx, cz + tz)) {
        return;
      }
      const gy2 = sampleFlatSpot(cx + tx, cz + tz, refY, 1.55, 0.91, true);
      if (gy2 !== null && isSpacingOk(layout.hotpotTables, cx + tx, gy2, cz + tz, 3.4)) {
        layout.hotpotTables.push({
          x: cx + tx,
          y: gy2,
          z: cz + tz,
          yaw: yaw + 0.35,
          scale: 0.94 + hash01(cx + tx, cz + tz, 17) * 0.1,
        });
        guard.recordObstacle(cx + tx, gy2, cz + tz, 2.15);
        layout.pedestrianObstacles.push({ x: cx + tx, y: gy2, z: cz + tz, radius: 2.1 });
      }
    }
  };

  // 在出生点与解放碑核心广场默认视野前景开阔花岗岩铺装区预先落位精选红伞火锅摊、报刊亭与防撞石球
  const plazaAnchors: Array<{ x: number; z: number; yaw: number; kind: 'hotpot' | 'kiosk' | 'bollard_row' }> = [
    // 出生点左前花岗岩宽广人行广场（面向默认 NE 视线，报刊亭正面暖光售货窗朝向出生点广场）
    { x: 54.0, z: -45.5, yaw: 2.35, kind: 'hotpot' },
    { x: 47.0, z: -41.5, yaw: 2.15, kind: 'hotpot' },
    { x: 51.0, z: -53.5, yaw: -0.72, kind: 'kiosk' },
    // 解放碑步行街前广场左侧开阔平缓花岗岩区（退离广场外侧混凝土地台台阶，彻底杜绝桌凳腿穿入台阶）
    { x: -347.2, z: 396.2, yaw: 0.75, kind: 'hotpot' },
    { x: -342.4, z: 403.5, yaw: 0.55, kind: 'hotpot' },
    { x: -358.0, z: 391.5, yaw: 0.9, kind: 'kiosk' },
    { x: -328.0, z: 377.5, yaw: -2.3, kind: 'kiosk' },
    { x: -337.0, z: 392.0, yaw: 0.75, kind: 'bollard_row' },
    { x: -344.5, z: 399.5, yaw: 0.75, kind: 'bollard_row' },
    { x: 56.0, z: -39.0, yaw: 2.35, kind: 'bollard_row' },
  ];
  for (const a of plazaAnchors) {
    if (a.kind === 'hotpot') {
      tryPlaceHotpotCluster(a.x, a.z, a.yaw, null, 64);
    } else if (a.kind === 'kiosk' && layout.kiosks.length < 22) {
      const ky = sampleFlatSpot(a.x, a.z, null, 1.85, 0.91, true);
      if (ky !== null && isSpacingOk(layout.kiosks, a.x, ky, a.z, 26)) {
        layout.kiosks.push({ x: a.x, y: ky, z: a.z, yaw: a.yaw, scale: 1.0 });
        guard.recordObstacle(a.x, ky, a.z, 2.1);
        layout.pedestrianObstacles.push({ x: a.x, y: ky, z: a.z, radius: 1.9 });
      }
    } else if (a.kind === 'bollard_row') {
      const tx = Math.cos(a.yaw);
      const tz = -Math.sin(a.yaw);
      for (let bi = -2; bi <= 2; bi += 1) {
        const bx = a.x + tx * bi * 2.4;
        const bz = a.z + tz * bi * 2.4;
        const by = sampleFlatSpot(bx, bz, null, 0.4, 0.88, false);
        if (by !== null && isSpacingOk(layout.bollards, bx, by, bz, 2.0)) {
          layout.bollards.push({ x: bx, y: by, z: bz, yaw: a.yaw, scale: 1.0 });
          guard.recordObstacle(bx, by, bz, 0.48);
        }
      }
    }
  }

  // 沿全城非高架道路安全人行道布设公交候车亭、报刊亭、露天火锅伞、垃圾箱与步行街防撞石球
  const maxBusShelters = 28;
  const maxHotpot = 58;
  const maxKiosks = 18;
  const maxBins = 76;
  const maxBollards = 88;

  for (const road of pack.roads) {
    if (road.bridge || road.tier === 3 || road.pts.length < 2 || road.name.includes('隧道')) {
      continue;
    }
    const halfW = getRoadHalfWidth(road);
    const isArterial = road.tier === 0 || road.tier === 1;

    let distAcc = 0;
    for (let i = 0; i < road.pts.length - 1; i += 1) {
      const a = road.pts[i];
      const b = road.pts[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const segLen = Math.hypot(dx, dz);
      if (segLen < 2.0) {
        continue;
      }

      const tx = dx / segLen;
      const tz = dz / segLen;
      const stepDist = 11.0;
      let cursor = Math.max(2.5, stepDist - (distAcc % stepDist));

      while (cursor < segLen - 1.5) {
        const frac = cursor / segLen;
        const rx = a[0] + dx * frac;
        const ry = a[1] + dy * frac;
        const rz = a[2] + dz * frac;

        for (const side of [-1, 1] as const) {
          // 外侧法向量指向人行道，faceX/faceZ 指向马路中心
          const outX = -tz * side;
          const outZ = tx * side;
          const faceYaw = Math.atan2(-outX, -outZ);
          const hVal = hash01(rx + outX * 3, rz + outZ * 3, side * 13);

          // 主次干道布设重庆公交候车亭
          if (isArterial && layout.busShelters.length < maxBusShelters && hVal > 0.42) {
            const bx = rx + outX * (halfW + 2.75);
            const bz = rz + outZ * (halfW + 2.75);
            const by = sampleFlatSpot(bx, bz, ry, 2.35, 0.91, true);
            if (by !== null && isSpacingOk(layout.busShelters, bx, by, bz, 68.0)) {
              layout.busShelters.push({ x: bx, y: by, z: bz, yaw: faceYaw, scale: 1.0 });
              guard.recordObstacle(bx, by, bz, 2.65);
              layout.pedestrianObstacles.push({ x: bx, y: by, z: bz, radius: 2.4 });
              continue;
            }
          }

          // 商业热点区与宽阔步行街布置露天红伞火锅桌与便民报刊亭
          const hotZone = isInCommercialZone(rx, rz);
          if (hotZone && layout.kiosks.length < maxKiosks && hVal < 0.16) {
            const kx = rx + outX * (halfW + 3.4);
            const kz = rz + outZ * (halfW + 3.4);
            const ky = sampleFlatSpot(kx, kz, ry, 1.85, 0.91, true);
            if (ky !== null && isSpacingOk(layout.kiosks, kx, ky, kz, 54.0)) {
              layout.kiosks.push({ x: kx, y: ky, z: kz, yaw: faceYaw, scale: 1.0 });
              guard.recordObstacle(kx, ky, kz, 2.15);
              layout.pedestrianObstacles.push({ x: kx, y: ky, z: kz, radius: 1.9 });
              continue;
            }
          }

          if (
            (hotZone || road.tier === 2) &&
            layout.hotpotTables.length < maxHotpot &&
            hVal >= 0.16 &&
            hVal < 0.46
          ) {
            const hx = rx + outX * (halfW + 3.6);
            const hz = rz + outZ * (halfW + 3.6);
            tryPlaceHotpotCluster(hx, hz, faceYaw + hVal * 0.6, ry, maxHotpot);
            continue;
          }

          // 商业广场与花岗岩步行街路缘成排布设石材防撞球（每组 4 颗，间距 2.8m）
          if (hotZone && layout.bollards.length + 4 <= maxBollards && hVal > 0.72) {
            const anchorX = rx + outX * (halfW + 1.15);
            const anchorZ = rz + outZ * (halfW + 1.15);
            const ay = sampleFlatSpot(anchorX, anchorZ, ry, 0.45, 0.88, false);
            if (ay !== null && isSpacingOk(layout.bollards, anchorX, ay, anchorZ, 18.0)) {
              for (let bi = 0; bi < 4; bi += 1) {
                const shift = (bi - 1.5) * 2.8;
                const px = anchorX + tx * shift;
                const pz = anchorZ + tz * shift;
                const py = sampleFlatSpot(px, pz, ry, 0.42, 0.87, false);
                if (py !== null) {
                  layout.bollards.push({ x: px, y: py, z: pz, yaw: faceYaw, scale: 1.0 });
                  guard.recordObstacle(px, py, pz, 0.48);
                }
              }
              continue;
            }
          }

          // 全城人行道规整布设蓝绿双分类垃圾箱
          if (layout.trashBins.length < maxBins && hVal >= 0.46 && hVal <= 0.72) {
            const gx = rx + outX * (halfW + 1.48);
            const gz = rz + outZ * (halfW + 1.48);
            const gy = sampleFlatSpot(gx, gz, ry, 0.65, 0.86, false);
            if (gy !== null && isSpacingOk(layout.trashBins, gx, gy, gz, 34.0)) {
              layout.trashBins.push({ x: gx, y: gy, z: gz, yaw: faceYaw, scale: 1.0 });
              guard.recordObstacle(gx, gy, gz, 0.78);
            }
          }
        }

        cursor += stepDist;
      }

      distAcc += segLen;
    }
  }

  return layout;
}
