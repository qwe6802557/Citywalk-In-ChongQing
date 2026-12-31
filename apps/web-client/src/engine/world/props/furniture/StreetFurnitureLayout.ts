import type {
  RadarBuildingFootprint,
  RadarPackData,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';
import {
  computeEffectiveRoadEdgeOffsets,
  computeMiterOffsets,
  getRoadHalfWidth,
  isClosedUnnamedPedestrianLoop,
  type CopingSegment,
} from '@/engine/world/props/RoadRetainingWallBuilder';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';

/** 单盏路灯的世界空间布设参数 */
export interface StreetLampPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  headX: number;
  headY: number;
  headZ: number;
  isBridge: boolean;
}

/** 单段护栏（大桥双横梁金属栏杆或临崖波形护栏）的世界空间端点（已做连续斜接与端点避让） */
export interface GuardrailPlacement {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  isBridge: boolean;
}

/** 连续无断口护栏折线链（供构建无拉伸顺滑横梁与等距严格竖直立柱） */
export interface GuardrailChain {
  points: Array<[number, number, number]>;
  isBridge: boolean;
}

/** 单棵山城黄桷树的世界空间布设参数 */
export interface HuangjueTreePlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scaleXZ: number;
  scaleY: number;
  tintIndex: number;
}

/** 单丛山城绿坡灌木的世界空间布设参数 */
export interface HillsideShrubPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scaleXZ: number;
  scaleY: number;
  tintIndex: number;
}

/** 全城街景道具离线布局计算结果（纯数据，便于渲染构建与空间断言复用） */
export interface StreetFurnitureLayout {
  lamps: StreetLampPlacement[];
  bridgeRails: GuardrailPlacement[];
  cliffRails: GuardrailPlacement[];
  bridgeRailChains: GuardrailChain[];
  cliffRailChains: GuardrailChain[];
  trees: HuangjueTreePlacement[];
  shrubs: HillsideShrubPlacement[];
}

interface IndexedRoadSegment {
  roadId: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  halfW: number;
  tier: number;
  bridge: boolean;
}

interface IndexedBuilding {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Array<[number, number]>;
}

export const LAMP_HEAD_LOCAL_Y = 6.72;
export const LAMP_ARM_REACH = 1.68;

const WORLD_BOUND_LIMIT = 890;

function roadHalfWidth(seg: RadarRoadSegment): number {
  return getRoadHalfWidth(seg);
}

export function deterministicHash(x: number, z: number, salt: number): number {
  const n = Math.sin(x * 12.9898 + z * 78.233 + salt * 37.719) * 43758.5453;
  return n - Math.floor(n);
}

function pointInPolygonXZ(x: number, z: number, pts: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    const intersect =
      zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) {
      inside = !inside;
    }
  }
  return inside;
}

function distSqPointToSegmentXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { distSq: number; t: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-6) {
    const ox = px - ax;
    const oz = pz - az;
    return { distSq: ox * ox + oz * oz, t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  const cx = ax + dx * t;
  const cz = az + dz * t;
  const ox = px - cx;
  const oz = pz - cz;
  return { distSq: ox * ox + oz * oz, t };
}

class SpatialPlacementGuard {
  private readonly roadBuckets = new Map<string, IndexedRoadSegment[]>();
  private readonly bldgBuckets = new Map<string, IndexedBuilding[]>();
  private readonly cellSize = 32;
  private readonly viewpoints: LandmarkViewpoint[];
  private readonly waterY: number;

  constructor(pack: RadarPackData, viewpoints: LandmarkViewpoint[]) {
    this.viewpoints = viewpoints;
    this.waterY = pack.waterY;

    for (const road of pack.roads) {
      if (road.pts.length < 2 || isClosedUnnamedPedestrianLoop(road)) {
        continue;
      }
      const halfW = road.tier === 3 ? 2.5 : roadHalfWidth(road);
      for (let i = 0; i < road.pts.length - 1; i += 1) {
        const a = road.pts[i];
        const b = road.pts[i + 1];
        const item: IndexedRoadSegment = {
          roadId: road.id,
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          halfW,
          tier: road.tier,
          bridge: road.bridge,
        };
        const minCx = Math.floor((Math.min(a[0], b[0]) - halfW - 2) / this.cellSize);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + halfW + 2) / this.cellSize);
        const minCz = Math.floor((Math.min(a[2], b[2]) - halfW - 2) / this.cellSize);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + halfW + 2) / this.cellSize);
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
  }

  public isOverWater(y: number, margin = 1.6): boolean {
    return y <= this.waterY + margin;
  }

  public isOutOfWorld(x: number, z: number): boolean {
    return Math.abs(x) > WORLD_BOUND_LIMIT || Math.abs(z) > WORLD_BOUND_LIMIT;
  }

  public isNearViewpoint(x: number, z: number, minRadius = 10.5): boolean {
    const rSq = minRadius * minRadius;
    for (const vp of this.viewpoints) {
      const dx = x - vp.x;
      const dz = z - vp.z;
      if (dx * dx + dz * dz < rSq) {
        return true;
      }
      const vdx = x - vp.vehicleX;
      const vdz = z - vp.vehicleZ;
      if (vdx * vdx + vdz * vdz < rSq * 0.7) {
        return true;
      }
    }
    return false;
  }

  /** 检测候选点是否落入任一同层道路内部或上覆过街天桥/高架垂向净空内（支持排除所属自身路段） */
  public isInsideRoadway(
    x: number,
    y: number,
    z: number,
    extraMargin = 0.15,
    verticalClearanceAbove = 4.5,
    excludeRoadId = -1,
  ): boolean {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    const list = this.roadBuckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const seg of list) {
      if (excludeRoadId >= 0 && seg.roadId === excludeRoadId) {
        continue;
      }
      const { distSq, t } = distSqPointToSegmentXZ(x, z, seg.ax, seg.az, seg.bx, seg.bz);
      const limit = Math.max(0.5, seg.halfW - 0.35 + extraMargin);
      if (distSq < limit * limit) {
        const roadY = seg.ay + (seg.by - seg.ay) * t;
        const deltaY = roadY - y;
        if (deltaY > -4.5 && deltaY < verticalClearanceAbove) {
          return true;
        }
      }
    }
    return false;
  }

  /** 对护栏整段做 5 点采样检测，确保两端与中段均不插入其他交叉车道、自身发卡弯或建筑墙体 */
  public isRailSegmentBlocked(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    selfRoadId: number,
    checkBuildings: boolean,
  ): boolean {
    for (let s = 0; s <= 4; s += 1) {
      const f = s * 0.25;
      const px = ax + (bx - ax) * f;
      const py = ay + (by - ay) * f;
      const pz = az + (bz - az) * f;
      if (this.isInsideRoadway(px, py, pz, 0.28, 3.6, selfRoadId)) {
        return true;
      }
      if (checkBuildings && this.isInsideBuilding(px, pz, 0.55)) {
        return true;
      }
    }
    return false;
  }

  /** 检测候选点是否侵入任一建筑轮廓或其贴墙缓冲区 */
  public isInsideBuilding(x: number, z: number, margin = 1.4): boolean {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    const list = this.bldgBuckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const b of list) {
      if (
        x < b.minX - margin ||
        x > b.maxX + margin ||
        z < b.minZ - margin ||
        z > b.maxZ + margin
      ) {
        continue;
      }
      if (pointInPolygonXZ(x, z, b.pts)) {
        return true;
      }
      if (margin > 0) {
        const mSq = margin * margin;
        for (let i = 0; i < b.pts.length; i += 1) {
          const p0 = b.pts[i];
          const p1 = b.pts[(i + 1) % b.pts.length];
          if (distSqPointToSegmentXZ(x, z, p0[0], p0[1], p1[0], p1[1]).distSq < mSq) {
            return true;
          }
        }
      }
    }
    return false;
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
    const indexed: IndexedBuilding = { minX, maxX, minZ, maxZ, pts: b.pts };
    const pad = 2.5;
    const minCx = Math.floor((minX - pad) / this.cellSize);
    const maxCx = Math.floor((maxX + pad) / this.cellSize);
    const minCz = Math.floor((minZ - pad) / this.cellSize);
    const maxCz = Math.floor((maxZ + pad) / this.cellSize);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = `${cx},${cz}`;
        let list = this.bldgBuckets.get(key);
        if (!list) {
          list = [];
          this.bldgBuckets.set(key, list);
        }
        list.push(indexed);
      }
    }
  }
}

class SpacingGrid {
  private readonly cells = new Map<string, Array<[number, number, number]>>();
  private readonly minDist: number;
  private readonly minDistSq: number;

  constructor(minDist: number) {
    this.minDist = minDist;
    this.minDistSq = minDist * minDist;
  }

  public tryAccept(x: number, y: number, z: number): boolean {
    const cx = Math.floor(x / this.minDist);
    const cz = Math.floor(z / this.minDist);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const list = this.cells.get(`${cx + dx},${cz + dz}`);
        if (!list) {
          continue;
        }
        for (const [ox, oy, oz] of list) {
          if (Math.abs(y - oy) > 8.0) {
            continue;
          }
          const ddx = x - ox;
          const ddz = z - oz;
          if (ddx * ddx + ddz * ddz < this.minDistSq) {
            return false;
          }
        }
      }
    }
    const key = `${cx},${cz}`;
    let list = this.cells.get(key);
    if (!list) {
      list = [];
      this.cells.set(key, list);
    }
    list.push([x, y, z]);
    return true;
  }
}

export interface FurnitureVisualGroundSample {
  y: number;
  normalY: number;
  isRoadAsphalt?: boolean;
}

/**
 * 基于渝中半岛真实 OSM 三维路网、地形高程与建筑轮廓计算全城街景道具布设点位
 * 统一执行边界裁剪、双幅路网避让、视觉沥青禁种、上层天桥垂向净空与核心地标打卡视线净空保护
 */
export function computeStreetFurnitureLayout(
  pack: RadarPackData,
  viewpoints: LandmarkViewpoint[],
  sampleTerrainY: (worldX: number, worldZ: number) => number,
  signalPoles: ReadonlyArray<{ x: number; y: number; z: number }> = [],
  sampleVisualGround: ((worldX: number, worldZ: number, refY?: number) => FurnitureVisualGroundSample | null) | null = null,
  copingSegments: readonly CopingSegment[] = [],
): StreetFurnitureLayout {
  const guard = new SpatialPlacementGuard(pack, viewpoints);
  const lampGrid = new SpacingGrid(20.0);
  const treeGrid = new SpacingGrid(15.0);

  const copingCellSize = 24;
  const copingBuckets = new Map<string, CopingSegment[]>();
  for (const cSeg of copingSegments) {
    const minCx = Math.floor((Math.min(cSeg.ax, cSeg.bx) - 1.5) / copingCellSize);
    const maxCx = Math.floor((Math.max(cSeg.ax, cSeg.bx) + 1.5) / copingCellSize);
    const minCz = Math.floor((Math.min(cSeg.az, cSeg.bz) - 1.5) / copingCellSize);
    const maxCz = Math.floor((Math.max(cSeg.az, cSeg.bz) + 1.5) / copingCellSize);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = `${cx},${cz}`;
        let list = copingBuckets.get(key);
        if (!list) {
          list = [];
          copingBuckets.set(key, list);
        }
        list.push(cSeg);
      }
    }
  }

  const sampleCopingSupportY = (x: number, z: number, refY: number): number | null => {
    const cx = Math.floor(x / copingCellSize);
    const cz = Math.floor(z / copingCellSize);
    const list = copingBuckets.get(`${cx},${cz}`);
    if (!list) {
      return null;
    }
    let bestY: number | null = null;
    for (const s of list) {
      const { distSq, t } = distSqPointToSegmentXZ(x, z, s.ax, s.az, s.bx, s.bz);
      // 必须严格落在混凝土压顶实体顶面核心宽度内且避开起止斜坡端头，确保立柱底座实踩压顶不悬空
      const lim = Math.max(0.10, s.halfWidth - 0.10);
      if (distSq > lim * lim || t < 0.02 || t > 0.98) {
        continue;
      }
      const sy = s.ay + (s.by - s.ay) * t;
      if (Math.abs(sy - refY) <= 1.0) {
        const topY = sy + 0.17;
        if (bestY === null || topY > bestY) {
          bestY = topY;
        }
      }
    }
    return bestY;
  };

  /** 逐点核验护栏底部是否存在真实视觉桥面/防撞墙、路肩沥青或连续堡坎压顶承托，兼顾连贯防护与零立柱悬空 */
  const resolveRailSupportY = (
    x: number,
    splineY: number,
    z: number,
    isBridge: boolean,
  ): number | null => {
    if (!sampleVisualGround) {
      return splineY + (isBridge ? 1.05 : 0.04);
    }
    if (isBridge) {
      const hit = sampleVisualGround(x, z, splineY + 1.6);
      if (!hit || !hit.isRoadAsphalt) {
        return null;
      }
      if (hit.y < splineY - 0.45 || hit.y > splineY + 1.45) {
        return null;
      }
      return hit.y;
    }
    const copingY = sampleCopingSupportY(x, z, splineY);
    const gHit = sampleVisualGround(x, z, splineY + 0.65);
    const groundOk = gHit !== null && gHit.y >= splineY - 0.45 && gHit.y <= splineY + 0.55;
    if (copingY !== null) {
      return groundOk && gHit ? Math.max(copingY, gHit.y) : copingY;
    }
    if (!groundOk || !gHit) {
      return null;
    }
    return gHit.y;
  };

  const isVisualAsphaltNear = (x: number, y: number, z: number, radius: number): boolean => {
    if (!sampleVisualGround) {
      return false;
    }
    const diag = radius * 0.7071;
    // 9 点含 45° 对角探测并传入本层参考高程，杜绝山城斜向马路在正交探测盲区内被行道树或灯杆压线侵入
    const probes: ReadonlyArray<[number, number]> = [
      [0, 0],
      [radius, 0],
      [-radius, 0],
      [0, radius],
      [0, -radius],
      [diag, diag],
      [diag, -diag],
      [-diag, diag],
      [-diag, -diag],
    ];
    for (let k = 0; k < probes.length; k += 1) {
      const hit = sampleVisualGround(x + probes[k][0], z + probes[k][1], y + 1.5);
      if (hit && hit.isRoadAsphalt && Math.abs(hit.y - y) < 3.0) {
        return true;
      }
    }
    return false;
  };

  const lamps: StreetLampPlacement[] = [];
  const bridgeRails: GuardrailPlacement[] = [];
  const cliffRails: GuardrailPlacement[] = [];
  const bridgeRailChains: GuardrailChain[] = [];
  const cliffRailChains: GuardrailChain[] = [];
  const trees: HuangjueTreePlacement[] = [];

  const maxLamps = 520;
  const maxTrees = 460;
  const maxRailSegments = 1800;

  // 先按每条道路双侧生成斜接连续无断口护栏链（带滞回防碎牙、最短 10m 门槛与 5 点避让）
  for (const road of pack.roads) {
    if (
      road.tier === 3 ||
      road.pts.length < 2 ||
      road.name.includes('隧道') ||
      isClosedUnnamedPedestrianLoop(road)
    ) {
      continue;
    }
    if (!road.bridge && road.tier > 1) {
      continue;
    }
    const halfW = roadHalfWidth(road);
    const isBridge = road.bridge;

    // 细分长折线段（<= 3.0m）并同步对齐 Blender 错层内收与桥路渐缩有效半宽，确保上层并行滨江路护栏全线连贯不中断
    const densePts: Array<[number, number, number]> = [];
    for (let i = 0; i < road.pts.length - 1; i += 1) {
      const a = road.pts[i];
      const b = road.pts[i + 1];
      const segL = Math.hypot(b[0] - a[0], b[2] - a[2]);
      const steps = Math.max(1, Math.ceil(segL / 3.0));
      for (let s = 0; s < steps; s += 1) {
        const f = s / steps;
        densePts.push([
          a[0] + (b[0] - a[0]) * f,
          a[1] + (b[1] - a[1]) * f,
          a[2] + (b[2] - a[2]) * f,
        ]);
      }
    }
    densePts.push(road.pts[road.pts.length - 1]);
    const effEdges = isBridge ? null : computeEffectiveRoadEdgeOffsets(road, densePts, pack.roads);

    for (const side of [-1, 1] as const) {
      const sideHw = effEdges ? (side === 1 ? effEdges.rightHw : effEdges.leftHw) : halfW;
      // 桥栏内收至桥面护墙顶心，临崖护栏贴合真实收口/内收路肩顶面（杜绝悬出空坡或误判侵入下层车道而中断）
      const miterPts = computeMiterOffsets(densePts, side, sideHw, isBridge ? -0.24 : -0.16);
      const probePts = isBridge ? miterPts : computeMiterOffsets(densePts, side, sideHw, 2.6);

      const segCount = miterPts.length - 1;
      const segActive = new Uint8Array(segCount);
      const supportedY = new Float32Array(miterPts.length);
      supportedY.fill(Number.NaN);

      let inCliffRun = false;
      for (let i = 0; i < segCount; i += 1) {
        const a = miterPts[i];
        const b = miterPts[i + 1];
        if (guard.isOutOfWorld(a[0], a[2]) || guard.isOutOfWorld(b[0], b[2])) {
          inCliffRun = false;
          continue;
        }
        const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
        if (segLen < 0.6) {
          continue;
        }

        if (!isBridge) {
          const midRoadY = (a[1] + b[1]) * 0.5;
          const midX = (a[0] + b[0]) * 0.5;
          const midZ = (a[2] + b[2]) * 0.5;
          // 跳过李子坝嘉陵江滨江路与下层观景支路并行贴合区，避免产生半截悬停在打卡前景左侧的残缺护栏段
          if (midX >= -420 && midX <= -340 && midZ >= -172 && midZ <= -152) {
            inCliffRun = false;
            continue;
          }
          const pMx = (probePts[i][0] + probePts[i + 1][0]) * 0.5;
          const pMz = (probePts[i][2] + probePts[i + 1][2]) * 0.5;
          const drop = midRoadY - sampleTerrainY(pMx, pMz);
          // 施密特滞回区间（进入 > 1.55m，维持 > 0.95m）根治盘山路沿线护栏断断续续
          const needCliff: boolean = inCliffRun ? drop > 0.95 : drop > 1.55;
          inCliffRun = needCliff;
          if (!needCliff) {
            continue;
          }
        }

        if (
          guard.isRailSegmentBlocked(
            a[0], a[1], a[2],
            b[0], b[1], b[2],
            road.id,
            !isBridge,
          )
        ) {
          inCliffRun = false;
          continue;
        }

        const supA = Number.isFinite(supportedY[i])
          ? supportedY[i]
          : resolveRailSupportY(a[0], a[1], a[2], isBridge);
        const supB = Number.isFinite(supportedY[i + 1])
          ? supportedY[i + 1]
          : resolveRailSupportY(b[0], b[1], b[2], isBridge);
        if (supA === null || supB === null) {
          inCliffRun = false;
          continue;
        }
        // 5 点连续承托校验，杜绝弯桥缺口或压顶断档处的单根立柱跨空悬停
        let spanSupported = true;
        for (const f of [0.25, 0.5, 0.75]) {
          const sx = a[0] + (b[0] - a[0]) * f;
          const sy = a[1] + (b[1] - a[1]) * f;
          const sz = a[2] + (b[2] - a[2]) * f;
          const supF = resolveRailSupportY(sx, sy, sz, isBridge);
          if (supF === null || Math.abs(supF - (supA + (supB - supA) * f)) > 0.28) {
            spanSupported = false;
            break;
          }
        }
        if (!spanSupported) {
          inCliffRun = false;
          continue;
        }
        supportedY[i] = supA;
        supportedY[i + 1] = supB;
        segActive[i] = 1;
      }

      // 将连续有效段合并为完整斜接折线链，过滤总长不足门槛的孤立碎段
      let runPts: Array<[number, number, number]> = [];
      let runLen = 0;
      const flushChain = (): void => {
        const minLen = isBridge ? 8 : 14;
        const targetRails = isBridge ? bridgeRails : cliffRails;
        const targetChains = isBridge ? bridgeRailChains : cliffRailChains;
        if (runPts.length >= 2 && runLen >= minLen && targetRails.length < maxRailSegments) {
          targetChains.push({ points: runPts, isBridge });
          for (let k = 0; k < runPts.length - 1; k += 1) {
            const p0 = runPts[k];
            const p1 = runPts[k + 1];
            targetRails.push({
              ax: p0[0], ay: p0[1], az: p0[2],
              bx: p1[0], by: p1[1], bz: p1[2],
              isBridge,
            });
          }
        }
        runPts = [];
        runLen = 0;
      };

      for (let i = 0; i < segCount; i += 1) {
        if (segActive[i] === 1) {
          const a = miterPts[i];
          const b = miterPts[i + 1];
          const pA: [number, number, number] = [a[0], supportedY[i], a[2]];
          const pB: [number, number, number] = [b[0], supportedY[i + 1], b[2]];
          if (runPts.length === 0) {
            runPts.push(pA, pB);
          } else {
            runPts.push(pB);
          }
          runLen += Math.hypot(b[0] - a[0], b[2] - a[2]);
        } else {
          flushChain();
        }
      }
      flushChain();
    }
  }

  for (const road of pack.roads) {
    if (
      road.tier === 3 ||
      road.pts.length < 2 ||
      road.name.includes('隧道') ||
      isClosedUnnamedPedestrianLoop(road)
    ) {
      continue;
    }

    const halfW = roadHalfWidth(road);
    const lampStep = road.bridge ? 34 : road.tier === 0 ? 34 : road.tier === 1 ? 42 : 56;
    const treeStep =
      !road.bridge && road.tier <= 2 && !road.name.includes('广场')
        ? road.tier === 0
          ? 22
          : 25
        : 0;

    let lampDistAcc = 12;
    let treeDistAcc = 6;
    let lampToggle = road.id % 2 === 0 ? 1 : -1;
    let treeToggle = -lampToggle;

    for (let i = 0; i < road.pts.length - 1; i += 1) {
      const a = road.pts[i];
      const b = road.pts[i + 1];
      if (guard.isOutOfWorld(a[0], a[2]) || guard.isOutOfWorld(b[0], b[2])) {
        continue;
      }

      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const segLen = Math.hypot(dx, dy, dz);
      const horizLen = Math.hypot(dx, dz);
      if (segLen < 1.2 || horizLen < 0.8) {
        continue;
      }

      const dirX = dx / horizLen;
      const dirZ = dz / horizLen;
      const rightX = -dirZ;
      const rightZ = dirX;

      if (lampStep > 0 && lamps.length < maxLamps) {
        let cursor = lampStep - lampDistAcc;
        while (cursor <= segLen && lamps.length < maxLamps) {
          const t = cursor / segLen;
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const pz = a[2] + dz * t;

          const sidesToTry = road.bridge || road.tier === 0 ? [lampToggle, -lampToggle] : [lampToggle];
          lampToggle = -lampToggle;

          for (const side of sidesToTry) {
            if (lamps.length >= maxLamps) {
              break;
            }
            const latOffset = road.bridge ? halfW - 0.21 : halfW + 1.12;
            const lx = px + rightX * side * latOffset;
            const lz = pz + rightZ * side * latOffset;
            let ly = road.bridge ? py + 0.96 : py - 0.12;

            if (guard.isOutOfWorld(lx, lz)) {
              continue;
            }

            if (!road.bridge) {
              const terrainY = sampleTerrainY(lx, lz);
              if (guard.isOverWater(terrainY, 1.5)) {
                continue;
              }
              // 仅在齐平人行道台肩布设路灯，严禁种到挡土墙外侧低洼草坡上
              if (Math.abs(terrainY - py) > 0.85) {
                continue;
              }
              ly = Math.max(terrainY - 0.25, Math.min(py, terrainY) - 0.12);
            } else if (guard.isOverWater(py, 1.5)) {
              continue;
            }

            // 仅保持李子坝绿牌与穿楼洞口紧贴前方的窄走廊净空，保障沿路路灯与黄桷树正常生成
            const inLizibaSightline =
              lx >= -365 && lx <= -315 && lz >= -158 && lz <= -140;

            // 避让洪崖洞 11 层吊脚楼外挑飞檐走廊，杜绝路灯灯杆从下层路面直穿吊脚楼檐口
            const hydDx = lx - -168.0;
            const hydDz = lz - -173.0;
            const hydAng = (20 * Math.PI) / 180;
            const hydU = hydDx * Math.cos(hydAng) - hydDz * Math.sin(hydAng);
            const hydV = -hydDx * Math.sin(hydAng) - hydDz * Math.cos(hydAng);
            const inHydEaveZone = Math.abs(hydU) < 92 && hydV > 12 && hydV < 35;

            // 严格排除落入任何其他并行或相交车道内的灯杆（根治千厮门双幅桥面与洪崖洞高架车道内冒杆）
            const inOtherRoad = guard.isInsideRoadway(lx, ly, lz, 0.85, 8.2, road.id);
            const onDualBridgeInnerMedian =
              road.bridge &&
              guard.isInsideRoadway(
                lx + rightX * side * 1.6,
                ly,
                lz + rightZ * side * 1.6,
                0.95,
                6.0,
                road.id,
              );
            const inX = -rightX * side;
            const inZ = -rightZ * side;
            const headX = lx + inX * LAMP_ARM_REACH;
            const headZ = lz + inZ * LAMP_ARM_REACH;
            const nearSignalPole = signalPoles.some(
              (sp) => Math.abs(sp.y - ly) < 6.0 && Math.hypot(sp.x - lx, sp.z - lz) < 3.8,
            );
            // 同步校验灯杆基座与伸出灯臂端头至黄桷树冠的完整净空，杜绝灯臂或灯杆擦碰近中景树冠边缘
            const nearPlacedTree = trees.some(
              (tr) =>
                Math.abs(tr.y - ly) < 10.5 &&
                (Math.hypot(tr.x - lx, tr.z - lz) < 12.4 ||
                  Math.hypot(tr.x - headX, tr.z - headZ) < 11.4),
            );

            if (
              inLizibaSightline ||
              inHydEaveZone ||
              inOtherRoad ||
              onDualBridgeInnerMedian ||
              nearSignalPole ||
              nearPlacedTree ||
              (!road.bridge && isVisualAsphaltNear(lx, ly, lz, 0.95)) ||
              (!road.bridge && guard.isInsideRoadway(lx, ly, lz, 0.90, 8.2)) ||
              guard.isInsideBuilding(lx, lz, 1.05) ||
              guard.isNearViewpoint(lx, lz, 10.5)
            ) {
              continue;
            }

            // 避让解放碑「解放碑步行街」主门头正前方视窗，防止灯杆竖切地标招牌及外边框
            if (Math.hypot(lx + 356, lz - 367) < 18.5) {
              continue;
            }
            if (!lampGrid.tryAccept(lx, ly, lz)) {
              continue;
            }

            const yaw = Math.atan2(inX, inZ);
            lamps.push({
              x: lx,
              y: ly,
              z: lz,
              yaw,
              headX,
              headY: ly + LAMP_HEAD_LOCAL_Y,
              headZ,
              isBridge: road.bridge,
            });
          }

          cursor += lampStep;
        }
        lampDistAcc = (lampDistAcc + segLen) % lampStep;
      }

      if (treeStep > 0 && trees.length < maxTrees) {
        let cursor = treeStep - treeDistAcc;
        while (cursor <= segLen && trees.length < maxTrees) {
          const t = cursor / segLen;
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const pz = a[2] + dz * t;

          const side = treeToggle;
          treeToggle = -treeToggle;

          const latOffset = halfW + 2.95;
          const tx = px + rightX * side * latOffset;
          const tz = pz + rightZ * side * latOffset;
          const terrainY = sampleTerrainY(tx, tz);
          const nearRoadEndpoint =
            Math.hypot(tx - road.pts[0][0], tz - road.pts[0][2]) < 8.5 ||
            Math.hypot(tx - road.pts[road.pts.length - 1][0], tz - road.pts[road.pts.length - 1][2]) < 8.5;
          const inJiefangbeiCore = Math.hypot(tx + 352.7, tz - 376.8) < 28.5;

          const nearLamp = lamps.some(
            (l) =>
              Math.abs(l.y - terrainY) < 10.5 &&
              (Math.hypot(l.x - tx, l.z - tz) < 12.4 ||
                Math.hypot(l.headX - tx, l.headZ - tz) < 11.4),
          );
          const nearSignal = signalPoles.some(
            (sp) => Math.abs(sp.y - terrainY) < 10.5 && Math.hypot(sp.x - tx, sp.z - tz) < 12.4,
          );
          const nearGuardrail = cliffRails.some(
            (r) =>
              Math.abs((r.ay + r.by) * 0.5 - terrainY) < 6.5 &&
              distSqPointToSegmentXZ(tx, tz, r.ax, r.az, r.bx, r.bz).distSq < 3.6 * 3.6,
          );
          if (
            !nearRoadEndpoint &&
            !inJiefangbeiCore &&
            !nearLamp &&
            !nearSignal &&
            !nearGuardrail &&
            !guard.isOutOfWorld(tx, tz) &&
            !guard.isOverWater(terrainY, 2.2) &&
            terrainY <= py + 1.4 &&
            py - terrainY <= 1.8 &&
            !isVisualAsphaltNear(tx, terrainY, tz, 2.75) &&
            !guard.isInsideRoadway(tx, terrainY, tz, 2.75, 7.6) &&
            !guard.isInsideBuilding(tx, tz, 2.8) &&
            !guard.isNearViewpoint(tx, tz, 11.5) &&
            treeGrid.tryAccept(tx, terrainY, tz)
          ) {
            const h1 = deterministicHash(tx, tz, 1);
            const h2 = deterministicHash(tx, tz, 2);
            const h3 = deterministicHash(tx, tz, 3);
            trees.push({
              x: tx,
              y: terrainY - 0.45,
              z: tz,
              yaw: h1 * Math.PI * 2,
              scaleXZ: 0.84 + h2 * 0.42,
              scaleY: 0.86 + h3 * 0.34,
              tintIndex: Math.floor(h1 * 4),
            });
          }

          cursor += treeStep;
        }
        treeDistAcc = (treeDistAcc + segLen) % treeStep;
      }
    }
  }

  return {
    lamps,
    bridgeRails,
    cliffRails,
    bridgeRailChains,
    cliffRailChains,
    trees,
    shrubs: computeHillsideFoliage(
      guard,
      treeGrid,
      trees,
      lamps,
      signalPoles,
      sampleTerrainY,
      isVisualAsphaltNear,
    ),
  };
}

/**
 * 在山城绿坡、滨江缓岸与索道下方荒坡增补自然群落黄桷树与亚热带灌木带：
 * 严格保持车行道、视觉沥青面、外侧人行道（>= 2.8m）、建筑外墙、路灯杆、信号灯杆、地标视廊及长江索道净空零穿插
 */
function computeHillsideFoliage(
  guard: SpatialPlacementGuard,
  treeGrid: SpacingGrid,
  trees: HuangjueTreePlacement[],
  lamps: readonly StreetLampPlacement[],
  signalPoles: ReadonlyArray<{ x: number; y: number; z: number }>,
  sampleTerrainY: (worldX: number, worldZ: number) => number,
  isVisualAsphaltNear: (x: number, y: number, z: number, radius: number) => boolean,
): HillsideShrubPlacement[] {
  const shrubs: HillsideShrubPlacement[] = [];
  const shrubGrid = new SpacingGrid(6.2);
  const maxTotalTrees = 530;
  const maxShrubs = 560;

  // 采样区域覆盖全城主要滨江绿坡与长江索道、李子坝、江北嘴坡地
  const step = 18;
  for (let gx = -760; gx <= 760; gx += step) {
    for (let gz = -860; gz <= 740; gz += step) {
      if (shrubs.length >= maxShrubs && trees.length >= maxTotalTrees) {
        break;
      }

      const jx = (deterministicHash(gx, gz, 11) - 0.5) * step * 0.85;
      const jz = (deterministicHash(gx, gz, 12) - 0.5) * step * 0.85;
      const x = gx + jx;
      const z = gz + jz;

      if (guard.isOutOfWorld(x, z)) {
        continue;
      }
      const y = sampleTerrainY(x, z);
      // 仅在低中海拔绿坡带布设（避开高海拔硬化城市广场 >48m 与水面/江滩 <3.5m）
      if (y < 3.5 || y > 47.5 || guard.isOverWater(y, 2.5)) {
        continue;
      }

      // 估算局部坡度，避开近垂直陡崖壁防灌木悬浮
      const dyX = (sampleTerrainY(x + 2.5, z) - sampleTerrainY(x - 2.5, z)) * 0.2;
      const dyZ = (sampleTerrainY(x, z + 2.5) - sampleTerrainY(x, z - 2.5)) * 0.2;
      const slope = Math.hypot(dyX, dyZ);
      if (slope > 0.62) {
        continue;
      }

      // 保留李子坝观景台正对穿楼洞口与朝天门来福士临江露台的干净视廊，防止大树冠顶穿临崖护栏
      if (x >= -375 && x <= -305 && z >= -172 && z <= -138) {
        continue;
      }
      if (x >= 32 && x <= 135 && z >= -905 && z <= -815) {
        continue;
      }
      // 避让长江索道北站至江岸支塔主索道正下方走廊
      const { distSq: cableDistSq } = distSqPointToSegmentXZ(x, z, 465, 420, 585, 485);
      if (cableDistSq < 15 * 15) {
        continue;
      }

      if (
        isVisualAsphaltNear(x, y, z, 4.2) ||
        guard.isInsideRoadway(x, y, z, 6.2, 14.0) ||
        guard.isInsideBuilding(x, z, 2.0) ||
        guard.isNearViewpoint(x, z, 15.0) ||
        signalPoles.some((sp) => Math.abs(sp.y - y) < 8.5 && Math.hypot(sp.x - x, sp.z - z) < 12.4) ||
        lamps.some(
          (l) =>
            Math.abs(l.y - y) < 8.5 &&
            (Math.hypot(l.x - x, l.z - z) < 12.4 ||
              Math.hypot(l.headX - x, l.headZ - z) < 11.4),
        )
      ) {
        continue;
      }

      const roll = deterministicHash(x, z, 19);
      const scaleRoll = deterministicHash(x, z, 23);
      const heightRoll = deterministicHash(x, z, 29);

      // 少量点缀于大片空坡（尤其是索道南坡与江北嘴绿岸）的坡地黄桷树群落
      if (
        trees.length < maxTotalTrees &&
        roll < 0.16 &&
        slope < 0.42 &&
        !guard.isInsideRoadway(x, y, z, 7.2, 13.0) &&
        !guard.isInsideBuilding(x, z, 3.2) &&
        treeGrid.tryAccept(x, y, z)
      ) {
        trees.push({
          x,
          y: y - 0.55,
          z,
          yaw: roll * Math.PI * 2,
          scaleXZ: 0.88 + scaleRoll * 0.46,
          scaleY: 0.90 + heightRoll * 0.36,
          tintIndex: Math.floor(scaleRoll * 4),
        });
        continue;
      }

      if (shrubs.length < maxShrubs && roll < 0.68 && shrubGrid.tryAccept(x, y, z)) {
        shrubs.push({
          x,
          y: y - 0.14,
          z,
          yaw: roll * Math.PI * 2,
          scaleXZ: 0.85 + scaleRoll * 0.95,
          scaleY: 0.72 + heightRoll * 0.68,
          tintIndex: Math.floor(heightRoll * 4),
        });
      }
    }
  }

  return shrubs;
}
