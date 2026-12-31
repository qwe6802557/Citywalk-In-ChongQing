import * as THREE from 'three';
import type {
  RadarBuildingFootprint,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';
import type { SignalIntersection } from '@/engine/traffic/signals/IntersectionDetector';
import {
  computeEffectiveRoadEdgeOffsets,
  computeMiterOffsets,
  getRoadHalfWidth,
  isClosedUnnamedPedestrianLoop,
} from '@/engine/world/props/RoadRetainingWallBuilder';

/** 真实视觉车行道/桥面多层射线采样结果 */
export interface RoadSurfaceSample {
  y: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  isBridge: boolean;
  blockedByTerrain: boolean;
}

/** 真实视觉地表采样结果（用于校验斑马线两侧人行道与平缓平台可达性） */
export interface MarkingVisualGroundSample {
  y: number;
  normalY: number;
  isRoadAsphalt: boolean;
}

interface RibbonAccumulator {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

interface IndexedBuildingBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Array<[number, number]>;
}

interface IndexedRoadSeg {
  roadId: number;
  tier: number;
  halfW: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  dirX: number;
  dirZ: number;
}

interface UrbanJunctionNode {
  x: number;
  y: number;
  z: number;
  radius: number;
}

const WORLD_LIMIT = 892;
const GRID_CELL = 24;
const MAX_CROSSWALK_GRADE = 0.085;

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

/**
 * 基于渝中半岛真实 OSM 三维路网与红绿灯路口真源生成全城国标（GB 5768）热熔道路标线：
 * - 路口空间自动退让裁剪，杜绝十字/丁字路口标线交叉重叠成网
 * - 逐顶点三维贴合真实视觉路面/桥面网格，消除陡坡悬空、埋地吞没与跨层错位
 * - 斑马线强制校验纵坡 <= 8.5% 且双侧均具备可通行平缓人行道/梯坎平台，拒绝陡坡草坡违章斑马线
 * - 融合做旧热熔漆纹理与轮胎磨痕粗糙度，全部标线合批为 2 次 Draw Call
 */
export class RoadMarkingsBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private sampleRoadSurface: ((worldX: number, worldZ: number, refY: number) => RoadSurfaceSample | null) | null = null;
  private sampleVisualGround: ((worldX: number, worldZ: number, refY?: number) => MarkingVisualGroundSample | null) | null = null;
  private bldgBuckets = new Map<string, IndexedBuildingBox[]>();

  /** 构建全城道路标线、路口斑马线、停止线与导向箭头并挂载至场景 */
  public build(
    scene: THREE.Scene,
    roads: RadarRoadSegment[],
    intersections: readonly SignalIntersection[] = [],
    sampleRoadSurface?: (worldX: number, worldZ: number, refY: number) => RoadSurfaceSample | null,
    sampleVisualGround?: (worldX: number, worldZ: number, refY?: number) => MarkingVisualGroundSample | null,
    buildings: readonly RadarBuildingFootprint[] = [],
  ): void {
    this.sampleRoadSurface = sampleRoadSurface ?? null;
    this.sampleVisualGround = sampleVisualGround ?? null;
    this.bldgBuckets = this.indexBuildings(buildings);
    const yellowAcc: RibbonAccumulator = { positions: [], normals: [], uvs: [], indices: [] };
    const whiteAcc: RibbonAccumulator = { positions: [], normals: [], uvs: [], indices: [] };

    const roadBuckets = this.indexRoadSegments(roads);
    const junctions = this.collectUrbanJunctions(roads, intersections);
    const allCrosswalkZones: Array<{ x: number; y: number; z: number; radius: number }> = [];

    interface PreparedRoad {
      seg: RadarRoadSegment;
      clipped: Array<[number, number, number]>;
      halfW: number;
      liftY: number;
    }
    const preparedRoads: PreparedRoad[] = [];

    for (const seg of roads) {
      if (seg.tier === 3 || seg.pts.length < 2 || isClosedUnnamedPedestrianLoop(seg)) {
        continue;
      }
      const clipped = this.clipPointsToWorld(seg.pts);
      if (clipped.length < 2) {
        continue;
      }
      const halfW = getRoadHalfWidth(seg);
      const liftY = seg.bridge
        ? 0.058
        : seg.tier === 0
          ? 0.054
          : seg.tier === 1
            ? 0.05
            : 0.048;
      preparedRoads.push({ seg, clipped, halfW, liftY });

      // 优先全城布设通过坡度与双侧人行道校验的路口斑马线、停止线与导向箭头，汇总斑马线净空区并跨路段去重
      if (!seg.bridge && halfW >= 2.6) {
        this.emitJunctionApproachMarkings(
          seg,
          clipped,
          halfW,
          liftY + 0.012,
          roadBuckets,
          junctions,
          whiteAcc,
          allCrosswalkZones,
        );
      }
    }

    // 依据全城完整斑马线净空区裁切纵向黄/白实虚线，并同步对齐 Blender 桥路渐缩收口与错层内收边线
    for (const { seg, clipped, halfW, liftY } of preparedRoads) {
      this.emitRoadSegmentMarkings(
        seg,
        clipped,
        halfW,
        liftY,
        roads,
        roadBuckets,
        junctions,
        allCrosswalkZones,
        yellowAcc,
        whiteAcc,
      );
    }

    this.sampleRoadSurface = null;
    this.sampleVisualGround = null;
    this.bldgBuckets.clear();

    const paintMaps = this.createWeatheredPaintTextures();
    // 黄色热熔标线混入国标玻璃微珠柔和反光微自发光，防止中分护栏投影区内的右侧黄线发暗失衡
    const yellowMesh = this.createBatchMesh(yellowAcc, '#e8ac2c', paintMaps, '#4d3507', 0.3);
    const whiteMesh = this.createBatchMesh(whiteAcc, '#d4dbe2', paintMaps);

    if (yellowMesh) {
      yellowMesh.name = 'Road_Markings_Yellow';
      this.root.add(yellowMesh);
    }
    if (whiteMesh) {
      whiteMesh.name = 'Road_Markings_White';
      this.root.add(whiteMesh);
    }
    this.root.name = 'Road_Markings';
    scene.add(this.root);
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  private clipPointsToWorld(pts: Array<[number, number, number]>): Array<[number, number, number]> {
    const out: Array<[number, number, number]> = [];
    for (const p of pts) {
      if (Math.abs(p[0]) <= WORLD_LIMIT && Math.abs(p[2]) <= WORLD_LIMIT) {
        out.push(p);
      }
    }
    return out;
  }

  private indexBuildings(
    buildings: readonly RadarBuildingFootprint[],
  ): Map<string, IndexedBuildingBox[]> {
    const buckets = new Map<string, IndexedBuildingBox[]>();
    for (const b of buildings) {
      if (b.pts.length < 3) continue;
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
      const minCx = Math.floor((minX - 1.5) / GRID_CELL);
      const maxCx = Math.floor((maxX + 1.5) / GRID_CELL);
      const minCz = Math.floor((minZ - 1.5) / GRID_CELL);
      const maxCz = Math.floor((maxZ + 1.5) / GRID_CELL);
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const key = `${cx}_${cz}`;
          let list = buckets.get(key);
          if (!list) {
            list = [];
            buckets.set(key, list);
          }
          list.push(box);
        }
      }
    }
    return buckets;
  }

  private isInsideBuilding(x: number, z: number, pad = 0.15): boolean {
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    const list = this.bldgBuckets.get(`${cx}_${cz}`);
    if (!list) return false;
    for (const b of list) {
      if (x < b.minX - pad || x > b.maxX + pad || z < b.minZ - pad || z > b.maxZ + pad) {
        continue;
      }
      if (pointInPolyXZ(x, z, b.pts)) {
        return true;
      }
    }
    return false;
  }

  /** 将标线顶点贴合至真实视觉路面并剔除悬空/埋地/竖直防撞墙侧面的非法顶点 */
  private resolveSurfaceVertex(
    x: number,
    z: number,
    refY: number,
    liftY: number,
    maxDelta = 0.65,
  ): { y: number; nx: number; ny: number; nz: number } | null {
    if (!this.sampleRoadSurface) {
      return { y: refY + liftY, nx: 0, ny: 1, nz: 0 };
    }
    const hit = this.sampleRoadSurface(x, z, refY);
    if (!hit || hit.blockedByTerrain || hit.normalY < 0.9 || Math.abs(hit.y - refY) > maxDelta) {
      return null;
    }
    return {
      y: hit.y + liftY,
      nx: hit.normalX,
      ny: hit.normalY,
      nz: hit.normalZ,
    };
  }

  /** 按真实视觉路面逐角点投影构建零浮沉四边形，自动校验绕序确保法线朝上 */
  private pushConformingQuad(
    acc: RibbonAccumulator,
    p0x: number,
    p0z: number,
    refY0: number,
    p1x: number,
    p1z: number,
    refY1: number,
    p2x: number,
    p2z: number,
    refY2: number,
    p3x: number,
    p3z: number,
    refY3: number,
    liftY: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    maxDelta = 0.65,
  ): boolean {
    const c0 = this.resolveSurfaceVertex(p0x, p0z, refY0, liftY, maxDelta);
    const c1 = this.resolveSurfaceVertex(p1x, p1z, refY1, liftY, maxDelta);
    const c2 = this.resolveSurfaceVertex(p2x, p2z, refY2, liftY, maxDelta);
    const c3 = this.resolveSurfaceVertex(p3x, p3z, refY3, liftY, maxDelta);
    if (!c0 || !c1 || !c2 || !c3) {
      return false;
    }

    const ux = p1x - p0x;
    const uz = p1z - p0z;
    const vx = p3x - p0x;
    const vz = p3z - p0z;
    const crossY = uz * vx - ux * vz;

    const baseIdx = acc.positions.length / 3;
    acc.positions.push(
      p0x, c0.y, p0z,
      p1x, c1.y, p1z,
      p2x, c2.y, p2z,
      p3x, c3.y, p3z,
    );
    acc.normals.push(
      c0.nx, c0.ny, c0.nz,
      c1.nx, c1.ny, c1.nz,
      c2.nx, c2.ny, c2.nz,
      c3.nx, c3.ny, c3.nz,
    );
    acc.uvs.push(u0, v0, u1, v0, u1, v1, u0, v1);
    if (crossY < 0) {
      acc.indices.push(baseIdx, baseIdx + 2, baseIdx + 1, baseIdx, baseIdx + 3, baseIdx + 2);
    } else {
      acc.indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
    }
    return true;
  }

  private indexRoadSegments(roads: RadarRoadSegment[]): Map<string, IndexedRoadSeg[]> {
    const buckets = new Map<string, IndexedRoadSeg[]>();
    for (const rd of roads) {
      if (rd.tier === 3 || rd.pts.length < 2 || isClosedUnnamedPedestrianLoop(rd)) {
        continue;
      }
      const halfW = getRoadHalfWidth(rd);
      for (let i = 0; i < rd.pts.length - 1; i += 1) {
        const a = rd.pts[i];
        const b = rd.pts[i + 1];
        const dx = b[0] - a[0];
        const dz = b[2] - a[2];
        const len = Math.hypot(dx, dz);
        if (len < 0.4) {
          continue;
        }
        const entry: IndexedRoadSeg = {
          roadId: rd.id,
          tier: rd.tier,
          halfW,
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          dirX: dx / len,
          dirZ: dz / len,
        };
        const minCx = Math.floor((Math.min(a[0], b[0]) - halfW - 3) / GRID_CELL);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + halfW + 3) / GRID_CELL);
        const minCz = Math.floor((Math.min(a[2], b[2]) - halfW - 3) / GRID_CELL);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + halfW + 3) / GRID_CELL);
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          for (let cz = minCz; cz <= maxCz; cz += 1) {
            const key = `${cx}_${cz}`;
            let list = buckets.get(key);
            if (!list) {
              list = [];
              buckets.set(key, list);
            }
            list.push(entry);
          }
        }
      }
    }
    return buckets;
  }

  /** 汇聚红绿灯路口及城内所有主次干支路平面丁字/十字交叉口，用于统一路口退让与斑马线布设 */
  private collectUrbanJunctions(
    roads: RadarRoadSegment[],
    intersections: readonly SignalIntersection[],
  ): UrbanJunctionNode[] {
    const nodes: UrbanJunctionNode[] = [];
    for (const inter of intersections) {
      nodes.push({ x: inter.x, y: inter.y, z: inter.z, radius: 8.6 });
    }

    interface RawNode {
      x: number;
      y: number;
      z: number;
      maxHalfW: number;
      dirs: number[];
    }
    const raw: RawNode[] = [];
    const buckets = new Map<string, number[]>();

    const getOrAdd = (x: number, y: number, z: number, hw: number): number => {
      const bx = Math.floor(x / 6);
      const bz = Math.floor(z / 6);
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const list = buckets.get(`${bx + dx}_${bz + dz}`);
          if (!list) continue;
          for (const id of list) {
            const n = raw[id];
            if (Math.hypot(n.x - x, n.z - z) <= 5.5 && Math.abs(n.y - y) <= 3.2) {
              if (hw > n.maxHalfW) n.maxHalfW = hw;
              return id;
            }
          }
        }
      }
      const id = raw.length;
      raw.push({ x, y, z, maxHalfW: hw, dirs: [] });
      const key = `${bx}_${bz}`;
      const list = buckets.get(key);
      if (list) list.push(id);
      else buckets.set(key, [id]);
      return id;
    };

    for (const rd of roads) {
      if (
        rd.tier === 3 ||
        rd.bridge ||
        rd.name.includes('隧道') ||
        rd.pts.length < 2 ||
        isClosedUnnamedPedestrianLoop(rd)
      ) {
        continue;
      }
      const hw = getRoadHalfWidth(rd);
      let prev = -1;
      for (const p of rd.pts) {
        if (Math.abs(p[0]) > WORLD_LIMIT || Math.abs(p[2]) > WORLD_LIMIT) {
          prev = -1;
          continue;
        }
        const cur = getOrAdd(p[0], p[1], p[2], hw);
        if (prev >= 0 && prev !== cur) {
          const a = raw[prev];
          const b = raw[cur];
          a.dirs.push(Math.atan2(b.z - a.z, b.x - a.x));
          b.dirs.push(Math.atan2(a.z - b.z, a.x - b.x));
        }
        prev = cur;
      }
    }

    for (const n of raw) {
      if (n.dirs.length < 3) continue;
      const uniq: number[] = [];
      for (const ang of n.dirs) {
        if (!uniq.some((u) => Math.abs(Math.atan2(Math.sin(u - ang), Math.cos(u - ang))) < 0.24)) {
          uniq.push(ang);
        }
      }
      if (uniq.length < 3) continue;
      let hasCross = false;
      for (let i = 0; i < uniq.length && !hasCross; i += 1) {
        for (let j = i + 1; j < uniq.length; j += 1) {
          const diff = Math.abs(Math.atan2(Math.sin(uniq[i] - uniq[j]), Math.cos(uniq[i] - uniq[j])));
          if (diff >= 0.26 && diff <= 2.88) {
            hasCross = true;
            break;
          }
        }
      }
      if (!hasCross) continue;
      if (nodes.some((e) => Math.hypot(e.x - n.x, e.z - n.z) < 12 && Math.abs(e.y - n.y) < 3.6)) {
        continue;
      }
      nodes.push({
        x: n.x,
        y: n.y,
        z: n.z,
        radius: Math.max(6.4, Math.min(9.6, n.maxHalfW + 2.8)),
      });
    }
    return nodes;
  }

  private isInsideCrossingRoad(
    selfRoadId: number,
    selfTier: number,
    x: number,
    y: number,
    z: number,
    dirX: number,
    dirZ: number,
    roadBuckets: Map<string, IndexedRoadSeg[]>,
    extraPad: number,
  ): boolean {
    const cx = Math.floor(x / GRID_CELL);
    const cz = Math.floor(z / GRID_CELL);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const list = roadBuckets.get(`${cx + dx}_${cz + dz}`);
        if (!list) continue;
        for (const o of list) {
          if (o.roadId === selfRoadId) continue;
          const sdx = o.bx - o.ax;
          const sdz = o.bz - o.az;
          const l2 = sdx * sdx + sdz * sdz;
          const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - o.ax) * sdx + (z - o.az) * sdz) / l2)) : 0;
          const px = o.ax + sdx * t;
          const py = o.ay + (o.by - o.ay) * t;
          const pz = o.az + sdz * t;
          if (Math.abs(y - py) > 2.2) continue;

          const align = Math.abs(dirX * o.dirX + dirZ * o.dirZ);
          // 仅放行直线同向首尾续接的同级路段，对 Y 型分叉、匝道三角端与并行低等级辅道重叠严格退让
          const isCrossing = align < 0.985;
          const isLowerUnderOverlap = align >= 0.9 && o.tier < selfTier;
          if (!isCrossing && !isLowerUnderOverlap) continue;

          const lim = o.halfW + extraPad + (isLowerUnderOverlap ? 0.65 : 0);
          const ox = x - px;
          const oz = z - pz;
          if (ox * ox + oz * oz < lim * lim) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private isInsideJunctionBox(
    x: number,
    y: number,
    z: number,
    junctions: readonly UrbanJunctionNode[],
    scale = 1.0,
  ): boolean {
    for (let i = 0; i < junctions.length; i += 1) {
      const j = junctions[i];
      if (Math.abs(y - j.y) > 3.0) continue;
      const dx = x - j.x;
      const dz = z - j.z;
      const r = j.radius * scale;
      if (dx * dx + dz * dz < r * r) {
        return true;
      }
    }
    return false;
  }

  private isInsideCrosswalkZone(
    x: number,
    y: number,
    z: number,
    zones: ReadonlyArray<{ x: number; y: number; z: number; radius: number }>,
  ): boolean {
    for (let i = 0; i < zones.length; i += 1) {
      const zc = zones[i];
      if (Math.abs(y - zc.y) > 2.2) continue;
      const dx = x - zc.x;
      const dz = z - zc.z;
      if (dx * dx + dz * dz < zc.radius * zc.radius) {
        return true;
      }
    }
    return false;
  }

  /** 按每条纵向标线的实际横向偏移点独立检测路口、交叉车道与斑马线净空，并沿渐缩收口路缘平滑过渡边线 */
  private extractTrimmedLateralRuns(
    seg: RadarRoadSegment,
    clipped: Array<[number, number, number]>,
    lateralOffset: number,
    halfW: number,
    effEdges: { leftHw: Float32Array; rightHw: Float32Array; hasEndpointTaper: boolean } | null,
    isEdgeLine: boolean,
    isDashed: boolean,
    roadBuckets: Map<string, IndexedRoadSeg[]>,
    junctions: readonly UrbanJunctionNode[],
    crosswalkZones: ReadonlyArray<{ x: number; y: number; z: number; radius: number }>,
  ): { runs: Array<Array<[number, number, number]>>; preOffset: boolean } {
    const runs: Array<Array<[number, number, number]>> = [];
    let current: Array<[number, number, number]> = [];
    const centerPad = seg.bridge ? 0.55 : Math.min(1.35, halfW * 0.22 + 0.42);
    const edgePad = seg.bridge ? 0.78 : 0.48;
    const preOffset = Boolean(effEdges && isEdgeLine);

    for (let i = 0; i < clipped.length - 1; i += 1) {
      const a = clipped[i];
      const b = clipped[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const segLen = Math.hypot(dx, dz);
      if (segLen < 0.35) continue;
      const dirX = dx / segLen;
      const dirZ = dz / segLen;
      const rightX = -dirZ;
      const rightZ = dirX;
      const steps = Math.max(1, Math.ceil(segLen / 1.0));

      for (let s = 0; s <= steps; s += 1) {
        if (i > 0 && s === 0) continue;
        const f = s / steps;
        const px = a[0] + dx * f;
        const py = a[1] + dy * f;
        const pz = a[2] + dz * f;

        let effLat = lateralOffset;
        let blockedByTaper = false;
        if (effEdges) {
          const effL = effEdges.leftHw[i] + (effEdges.leftHw[i + 1] - effEdges.leftHw[i]) * f;
          const effR = effEdges.rightHw[i] + (effEdges.rightHw[i + 1] - effEdges.rightHw[i]) * f;
          if (isEdgeLine) {
            const sideHw = lateralOffset >= 0 ? effR : effL;
            const sign = lateralOffset >= 0 ? 1 : -1;
            const margin = Math.max(0.56, halfW - Math.abs(lateralOffset));
            effLat = sign * Math.max(1.35, Math.min(Math.abs(lateralOffset), sideHw - margin));
          } else if (isDashed) {
            const sideHw = lateralOffset >= 0 ? effR : effL;
            const squeezedOut = Math.abs(lateralOffset) > sideHw - 1.15;
            const inEndpointFunnel =
              effEdges.hasEndpointTaper && Math.min(effL, effR) < halfW - 0.35 && (i <= 2 || i >= clipped.length - 4);
            if (squeezedOut || inEndpointFunnel) {
              // 宽路接窄桥渐缩过渡带与错层内收挤压区暂停冲突分道虚线，避免 3/2 车道虚线在合流缝处错位打架
              blockedByTaper = true;
            }
          }
        }

        const ex = px + rightX * effLat;
        const ez = pz + rightZ * effLat;

        let blocked =
          blockedByTaper ||
          (!seg.bridge &&
            (this.isInsideJunctionBox(px, py, pz, junctions, 0.96) ||
              this.isInsideJunctionBox(ex, py, ez, junctions, 1.02) ||
              this.isInsideCrosswalkZone(px, py, pz, crosswalkZones) ||
              this.isInsideCrosswalkZone(ex, py, ez, crosswalkZones))) ||
          this.isInsideCrossingRoad(seg.id, seg.tier, px, py, pz, dirX, dirZ, roadBuckets, centerPad) ||
          this.isInsideCrossingRoad(seg.id, seg.tier, ex, py, ez, dirX, dirZ, roadBuckets, edgePad);

        if (!blocked && this.sampleRoadSurface) {
          const maxVertDelta = seg.bridge ? 0.38 : 0.65;
          const rHit = this.sampleRoadSurface(ex, ez, py);
          if (!rHit || rHit.blockedByTerrain || rHit.normalY < 0.9 || Math.abs(rHit.y - py) > maxVertDelta) {
            blocked = true;
          }
        }

        if (!blocked) {
          current.push(preOffset ? [ex, py, ez] : [px, py, pz]);
        } else {
          if (current.length >= 2) {
            runs.push(current);
          }
          current = [];
        }
      }
    }
    if (current.length >= 2) {
      runs.push(current);
    }
    return { runs, preOffset };
  }

  /** 按中国道路交通标线规范（GB 5768）对单条道路的每条实/虚标带独立裁剪并输出 */
  private emitRoadSegmentMarkings(
    seg: RadarRoadSegment,
    clipped: Array<[number, number, number]>,
    halfW: number,
    liftY: number,
    allRoads: readonly RadarRoadSegment[],
    roadBuckets: Map<string, IndexedRoadSeg[]>,
    junctions: readonly UrbanJunctionNode[],
    crosswalkZones: ReadonlyArray<{ x: number; y: number; z: number; radius: number }>,
    yellowAcc: RibbonAccumulator,
    whiteAcc: RibbonAccumulator,
  ): void {
    const maxVertDelta = seg.bridge ? 0.38 : 0.65;
    const effEdges = seg.bridge ? null : computeEffectiveRoadEdgeOffsets(seg, clipped, allRoads);
    const emitSolid = (acc: RibbonAccumulator, lat: number, w: number, yLift = liftY): void => {
      const isEdgeLine = Math.abs(lat) > halfW * 0.65;
      const { runs, preOffset } = this.extractTrimmedLateralRuns(
        seg,
        clipped,
        lat,
        halfW,
        effEdges,
        isEdgeLine,
        false,
        roadBuckets,
        junctions,
        crosswalkZones,
      );
      for (const run of runs) {
        this.appendMiteredSolidLine(acc, run, preOffset ? 0 : lat, w, yLift, maxVertDelta);
      }
    };
    const emitDashed = (
      acc: RibbonAccumulator,
      lat: number,
      w: number,
      dashLen: number,
      gapLen: number,
    ): void => {
      const { runs } = this.extractTrimmedLateralRuns(
        seg,
        clipped,
        lat,
        halfW,
        effEdges,
        false,
        true,
        roadBuckets,
        junctions,
        crosswalkZones,
      );
      for (const run of runs) {
        this.appendDashedPolyline(acc, run, lat, w, dashLen, gapLen, liftY, maxVertDelta);
      }
    };

    const isQiansimen = Boolean(seg.bridge && seg.name.includes('千厮门'));
    const isDividedExpress = Boolean(seg.oneway && seg.tier === 0 && halfW >= 3.0);

    if (isQiansimen) {
      // 千厮门单向双幅公轨大桥：内侧黄实线向车道内侧多退让 1.02m 避开中央护栏投影带，确保双幅观感对称鲜明
      const innerYellowOff = Math.max(2.55, halfW - 1.02);
      const outerWhiteOff = Math.max(2.95, halfW - 0.54);
      emitSolid(yellowAcc, -innerYellowOff, 0.13, liftY + 0.008);
      emitSolid(whiteAcc, outerWhiteOff, 0.12, liftY);
      emitDashed(whiteAcc, 0, 0.12, 4.4, 5.6);
      return;
    }

    if (seg.oneway) {
      const edgeOff = seg.bridge ? Math.max(1.45, halfW - 0.74) : Math.max(1.75, halfW - 0.62);
      if (isDividedExpress) {
        emitSolid(yellowAcc, -edgeOff, 0.11);
        emitSolid(whiteAcc, edgeOff, 0.11);
      } else {
        emitSolid(whiteAcc, -edgeOff, 0.1);
        emitSolid(whiteAcc, edgeOff, 0.1);
      }

      if (halfW >= 4.8) {
        const laneOff = edgeOff * 0.34;
        emitDashed(whiteAcc, -laneOff, 0.11, 4.2, 5.4);
        emitDashed(whiteAcc, laneOff, 0.11, 4.2, 5.4);
      } else if (halfW >= 2.65) {
        emitDashed(whiteAcc, 0, 0.11, 3.8, 5.0);
      }
      return;
    }

    const edgeOff = Math.max(1.9, halfW - 0.56);
    emitSolid(whiteAcc, -edgeOff, 0.1);
    emitSolid(whiteAcc, edgeOff, 0.1);

    if (seg.tier === 0 || halfW >= 4.3) {
      emitSolid(yellowAcc, -0.13, 0.09);
      emitSolid(yellowAcc, 0.13, 0.09);
      const laneOff = Math.min(2.15, edgeOff * 0.5);
      emitDashed(whiteAcc, -laneOff, 0.1, 4.2, 5.4);
      emitDashed(whiteAcc, laneOff, 0.1, 4.2, 5.4);
    } else if (seg.tier === 1) {
      emitSolid(yellowAcc, 0, 0.12);
    } else {
      emitDashed(yellowAcc, 0, 0.11, 3.0, 4.2);
    }
  }

  /** 在接近平交路口的合法路臂上绘制人行横道斑马线、停止线与车道导向箭头 */
  private emitJunctionApproachMarkings(
    seg: RadarRoadSegment,
    clipped: Array<[number, number, number]>,
    halfW: number,
    liftY: number,
    roadBuckets: Map<string, IndexedRoadSeg[]>,
    junctions: readonly UrbanJunctionNode[],
    whiteAcc: RibbonAccumulator,
    crosswalkZones: Array<{ x: number; y: number; z: number; radius: number }>,
  ): void {
    const cum: number[] = [0];
    for (let i = 1; i < clipped.length; i += 1) {
      cum.push(
        cum[i - 1] +
          Math.hypot(clipped[i][0] - clipped[i - 1][0], clipped[i][2] - clipped[i - 1][2]),
      );
    }
    const totalLen = cum[cum.length - 1];
    if (totalLen < 16) return;

    const sampleAt = (
      sDist: number,
    ): { x: number; y: number; z: number; dx: number; dz: number; slopeY: number; grade: number } => {
      const clamped = Math.max(0, Math.min(totalLen, sDist));
      let lo = 0;
      let hi = cum.length - 1;
      while (lo < hi - 1) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] <= clamped) lo = mid;
        else hi = mid;
      }
      const span = Math.max(1e-4, cum[hi] - cum[lo]);
      const t = (clamped - cum[lo]) / span;
      const a = clipped[lo];
      const b = clipped[hi];
      const len = Math.hypot(b[0] - a[0], b[2] - a[2]) || 1;
      const slopeY = (b[1] - a[1]) / len;
      return {
        x: a[0] + (b[0] - a[0]) * t,
        y: a[1] + (b[1] - a[1]) * t,
        z: a[2] + (b[2] - a[2]) * t,
        dx: (b[0] - a[0]) / len,
        dz: (b[2] - a[2]) / len,
        slopeY,
        grade: Math.abs(slopeY),
      };
    };

    const isFootprintClear = (
      pose: { x: number; y: number; z: number; dx: number; dz: number },
      latSpan: number,
      longHalf: number,
      jScale: number,
      roadPad: number,
    ): boolean => {
      const rx = -pose.dz;
      const rz = pose.dx;
      const probes: Array<[number, number]> = [
        [0, 0],
        [-latSpan, -longHalf],
        [latSpan, -longHalf],
        [-latSpan, longHalf],
        [latSpan, longHalf],
      ];
      for (const [lat, lng] of probes) {
        const px = pose.x + rx * lat + pose.dx * lng;
        const pz = pose.z + rz * lat + pose.dz * lng;
        if (
          this.isInsideJunctionBox(px, pose.y, pz, junctions, jScale) ||
          this.isInsideCrossingRoad(seg.id, seg.tier, px, pose.y, pz, pose.dx, pose.dz, roadBuckets, roadPad)
        ) {
          return false;
        }
      }
      return true;
    };

    /** 校验斑马线选址合法性：坡度平缓（<= 8.5%）、真实沥青全宽贴合、且道路双侧均连接平缓可通行人行道或梯坎 */
    const isCrosswalkSiteValid = (
      candS: number,
      pose: { x: number; y: number; z: number; dx: number; dz: number; slopeY: number; grade: number },
      latSpan: number,
    ): boolean => {
      if (pose.grade > MAX_CROSSWALK_GRADE) {
        return false;
      }
      const pPrev = sampleAt(candS - 1.5);
      const pNext = sampleAt(candS + 1.5);
      if (Math.abs(pNext.y - pPrev.y) / 3.0 > MAX_CROSSWALK_GRADE + 0.006) {
        return false;
      }

      const rx = -pose.dz;
      const rz = pose.dx;

      if (this.sampleRoadSurface) {
        const roadProbes: Array<[number, number]> = [
          [0, 0],
          [-latSpan, -1.25],
          [latSpan, -1.25],
          [-latSpan, 1.25],
          [latSpan, 1.25],
        ];
        for (const [lat, lng] of roadProbes) {
          const px = pose.x + rx * lat + pose.dx * lng;
          const pz = pose.z + rz * lat + pose.dz * lng;
          const expectedY = pose.y + pose.slopeY * lng;
          const rHit = this.sampleRoadSurface(px, pz, expectedY);
          if (
            !rHit ||
            rHit.blockedByTerrain ||
            rHit.normalY < 0.96 ||
            Math.abs(rHit.y - expectedY) > 0.42
          ) {
            return false;
          }
        }
      }

      if (this.sampleVisualGround) {
        for (const side of [-1, 1] as const) {
          // 紧邻路缘外侧不得存在垂直堡坎深跌落差
          const curbX = pose.x + rx * side * (halfW + 0.7);
          const curbZ = pose.z + rz * side * (halfW + 0.7);
          const curbHit = this.sampleVisualGround(curbX, curbZ, pose.y);
          if (curbHit && pose.y - curbHit.y > 0.85) {
            return false;
          }

          let landingHits = 0;
          for (const lng of [-0.85, 0, 0.85]) {
            const expectedY = pose.y + pose.slopeY * lng;
            let stationOk = false;
            for (const latOff of [halfW + 1.05, halfW + 1.75, halfW + 2.45]) {
              const px = pose.x + rx * side * latOff + pose.dx * lng;
              const pz = pose.z + rz * side * latOff + pose.dz * lng;
              if (this.isInsideBuilding(px, pz, 0.12)) {
                continue;
              }
              const gHit = this.sampleVisualGround(px, pz, expectedY);
              if (
                gHit &&
                !gHit.isRoadAsphalt &&
                gHit.normalY >= 0.91 &&
                Math.abs(gHit.y - expectedY) <= 0.72
              ) {
                stationOk = true;
                break;
              }
            }
            if (stationOk) {
              landingHits += 1;
            }
          }
          if (landingHits < 2) {
            return false;
          }
        }
      }
      return true;
    };

    const placedS: number[] = [];
    const edgeOff = Math.max(1.8, halfW - 0.62);

    for (const j of junctions) {
      let bestDistSq = 12 * 12;
      let bestS = -1;
      for (let i = 0; i < clipped.length - 1; i += 1) {
        const a = clipped[i];
        const b = clipped[i + 1];
        if (Math.abs((a[1] + b[1]) * 0.5 - j.y) > 3.2) continue;
        const sdx = b[0] - a[0];
        const sdz = b[2] - a[2];
        const segL = Math.hypot(sdx, sdz);
        if (segL < 0.4) continue;
        const t = Math.max(0, Math.min(1, ((j.x - a[0]) * sdx + (j.z - a[2]) * sdz) / (segL * segL)));
        const px = a[0] + sdx * t;
        const pz = a[2] + sdz * t;
        const d2 = (px - j.x) * (px - j.x) + (pz - j.z) * (pz - j.z);
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestS = cum[i] + segL * t;
        }
      }
      if (bestS < 0) continue;

      for (const dirSign of [-1, 1] as const) {
        // 沿路臂向外逐级寻优，确保斑马线四角脱离交叉口且满足平缓纵坡与双侧人行道落地条件
        let chosenS = -1;
        let cPose: { x: number; y: number; z: number; dx: number; dz: number; slopeY: number; grade: number } | null = null;
        for (const extra of [0, 1.6, 3.2, 4.8, 6.6, 8.8]) {
          const candS = bestS + dirSign * (j.radius + 1.85 + extra);
          if (candS < 4.5 || candS > totalLen - 4.5) continue;
          if (placedS.some((ps) => Math.abs(ps - candS) < 14)) continue;
          const pose = sampleAt(candS);
          const nearExistingCrosswalk = crosswalkZones.some(
            (cz) =>
              Math.abs(cz.y - pose.y) < 2.8 &&
              Math.hypot(cz.x - pose.x, cz.z - pose.z) < 13.0,
          );
          if (nearExistingCrosswalk) continue;
          if (
            isFootprintClear(pose, edgeOff, 1.45, 0.94, 0.45) &&
            isCrosswalkSiteValid(candS, pose, edgeOff)
          ) {
            chosenS = candS;
            cPose = pose;
            break;
          }
        }
        if (chosenS < 0 || !cPose) continue;

        placedS.push(chosenS);
        crosswalkZones.push({
          x: cPose.x,
          y: cPose.y,
          z: cPose.z,
          radius: Math.max(3.2, halfW * 0.96),
        });

        // 标准人行横道斑马线（深 2.6m，条宽 0.40m，纵向分 2 段贴合三维路面曲率）
        const rightX = -cPose.dz;
        const rightZ = cPose.dx;
        const usableHalf = Math.max(1.4, edgeOff - 0.16);
        const pitch = 0.82;
        const count = Math.max(3, Math.floor((usableHalf * 2) / pitch));
        const startLat = -((count - 1) * pitch) * 0.5;
        const stripeHalfLen = 1.3;
        const halfStripeW = 0.2;
        const lngStops: ReadonlyArray<[number, number, number, number]> = [
          [-stripeHalfLen, 0, 0, stripeHalfLen],
          [0, stripeHalfLen, stripeHalfLen, stripeHalfLen * 2],
        ];
        for (let k = 0; k < count; k += 1) {
          const lat = startLat + k * pitch;
          const offL = lat - halfStripeW;
          const offR = lat + halfStripeW;
          for (const [lngA, lngB, v0, v1] of lngStops) {
            const refYA = cPose.y + cPose.slopeY * lngA;
            const refYB = cPose.y + cPose.slopeY * lngB;
            const ax = cPose.x + cPose.dx * lngA;
            const az = cPose.z + cPose.dz * lngA;
            const bx = cPose.x + cPose.dx * lngB;
            const bz = cPose.z + cPose.dz * lngB;
            this.pushConformingQuad(
              whiteAcc,
              ax + rightX * offL, az + rightZ * offL, refYA,
              ax + rightX * offR, az + rightZ * offR, refYA,
              bx + rightX * offR, bz + rightZ * offR, refYB,
              bx + rightX * offL, bz + rightZ * offL, refYB,
              liftY,
              0, v0, 1, v1,
              0.42,
            );
          }
        }

        // 驶入路口方向绘制白色停止线与车道导向直行箭头（单向道仅在来车侧 dirSign=-1 绘制）
        const isIncomingLeg = seg.oneway ? dirSign === -1 : true;
        if (!isIncomingLeg) continue;

        const sStop = chosenS + dirSign * 2.35;
        if (sStop < 2.5 || sStop > totalLen - 2.5) continue;
        const stPose = sampleAt(sStop);
        if (!isFootprintClear(stPose, edgeOff * 0.9, 0.35, 0.92, 0.3)) {
          continue;
        }

        const travelX = -dirSign * stPose.dx;
        const travelZ = -dirSign * stPose.dz;
        const travelSlopeY = -dirSign * stPose.slopeY;
        const travelRightX = -travelZ;
        const travelRightZ = travelX;

        const stopMinLat = seg.oneway ? -edgeOff + 0.1 : 0.16;
        const stopMaxLat = edgeOff - 0.1;
        this.appendTransverseBar(
          whiteAcc,
          stPose.x,
          stPose.y,
          stPose.z,
          travelX,
          travelZ,
          travelSlopeY,
          travelRightX,
          travelRightZ,
          stopMinLat,
          stopMaxLat,
          0.4,
          liftY + 0.012,
        );

        const sArrow = chosenS + dirSign * 5.85;
        if (sArrow >= 3.0 && sArrow <= totalLen - 3.0) {
          const arPose = sampleAt(sArrow);
          if (arPose.grade <= 0.14 && isFootprintClear(arPose, edgeOff * 0.82, 1.75, 0.96, 0.4)) {
            const aTravX = -dirSign * arPose.dx;
            const aTravZ = -dirSign * arPose.dz;
            const aSlopeY = -dirSign * arPose.slopeY;
            const aRightX = -aTravZ;
            const aRightZ = aTravX;

            const laneCenters: number[] = [];
            if (seg.oneway) {
              if (halfW >= 4.8) {
                laneCenters.push(-edgeOff * 0.66, 0, edgeOff * 0.66);
              } else if (halfW >= 2.65) {
                laneCenters.push(-edgeOff * 0.5, edgeOff * 0.5);
              } else {
                laneCenters.push(0);
              }
            } else if (seg.tier === 0 || halfW >= 4.3) {
              laneCenters.push(edgeOff * 0.28, edgeOff * 0.74);
            } else {
              laneCenters.push(edgeOff * 0.52);
            }

            for (const lc of laneCenters) {
              this.appendStraightArrow(
                whiteAcc,
                arPose.x + aRightX * lc,
                arPose.y,
                arPose.z + aRightZ * lc,
                aTravX,
                aTravZ,
                aSlopeY,
                aRightX,
                aRightZ,
                liftY + 0.008,
              );
            }
          }
        }
      }
    }
  }

  /** 使用斜接法向沿连续子折线绘制零缺口、三维贴地实线标带 */
  private appendMiteredSolidLine(
    acc: RibbonAccumulator,
    run: Array<[number, number, number]>,
    lateralOffset: number,
    width: number,
    liftY: number,
    maxDelta = 0.65,
  ): void {
    const halfW = width * 0.5;
    const leftPts = computeMiterOffsets(run, 1, lateralOffset - halfW);
    const rightPts = computeMiterOffsets(run, 1, lateralOffset + halfW);

    let dist = 0;
    for (let i = 0; i < run.length - 1; i += 1) {
      const segLen = Math.hypot(run[i + 1][0] - run[i][0], run[i + 1][2] - run[i][2]);
      if (segLen < 0.05) continue;

      const l0 = leftPts[i];
      const r0 = rightPts[i];
      const r1 = rightPts[i + 1];
      const l1 = leftPts[i + 1];
      const v0 = dist * 0.25;
      const v1 = (dist + segLen) * 0.25;

      this.pushConformingQuad(
        acc,
        l0[0], l0[2], l0[1],
        r0[0], r0[2], r0[1],
        r1[0], r1[2], r1[1],
        l1[0], l1[2], l1[1],
        liftY,
        0, v0, 1, v1,
        maxDelta,
      );
      dist += segLen;
    }
  }

  private appendDashedPolyline(
    acc: RibbonAccumulator,
    run: Array<[number, number, number]>,
    lateralOffset: number,
    width: number,
    dashLen: number,
    gapLen: number,
    liftY: number,
    maxDelta = 0.65,
  ): void {
    const halfW = width * 0.5;
    const offL = lateralOffset - halfW;
    const offR = lateralOffset + halfW;
    const cycle = dashLen + gapLen;
    let distAcc = 0;

    for (let i = 0; i < run.length - 1; i += 1) {
      const a0 = run[i];
      const b0 = run[i + 1];
      const dx = b0[0] - a0[0];
      const dy = b0[1] - a0[1];
      const dz = b0[2] - a0[2];
      const horizLen = Math.hypot(dx, dz);
      if (horizLen < 0.25) continue;
      const dirX = dx / horizLen;
      const dirZ = dz / horizLen;
      const rightX = -dirZ;
      const rightZ = dirX;

      const firstIdx = Math.floor(distAcc / cycle);
      const lastIdx = Math.floor((distAcc + horizLen) / cycle);
      for (let k = firstIdx; k <= lastIdx; k += 1) {
        const dashStart = Math.max(0, k * cycle - distAcc);
        const dashEnd = Math.min(horizLen, k * cycle + dashLen - distAcc);
        const span = dashEnd - dashStart;
        if (span > 0.45) {
          const subs = span > 2.2 ? 2 : 1;
          for (let s = 0; s < subs; s += 1) {
            const s0 = dashStart + (span * s) / subs;
            const s1 = dashStart + (span * (s + 1)) / subs;
            const f0 = s0 / horizLen;
            const f1 = s1 / horizLen;
            const ax = a0[0] + dx * f0;
            const ay = a0[1] + dy * f0;
            const az = a0[2] + dz * f0;
            const bx = a0[0] + dx * f1;
            const by = a0[1] + dy * f1;
            const bz = a0[2] + dz * f1;
            this.pushConformingQuad(
              acc,
              ax + rightX * offL, az + rightZ * offL, ay,
              ax + rightX * offR, az + rightZ * offR, ay,
              bx + rightX * offR, bz + rightZ * offR, by,
              bx + rightX * offL, bz + rightZ * offL, by,
              liftY,
              0, s0 * 0.25, 1, s1 * 0.25,
              maxDelta,
            );
          }
        }
      }
      distAcc += horizLen;
    }
  }

  private appendTransverseBar(
    acc: RibbonAccumulator,
    cx: number,
    cy: number,
    cz: number,
    fwdX: number,
    fwdZ: number,
    slopeY: number,
    rightX: number,
    rightZ: number,
    minLat: number,
    maxLat: number,
    thickness: number,
    liftY: number,
  ): void {
    const ht = thickness * 0.5;
    const span = Math.max(0.2, maxLat - minLat);
    const refYBack = cy - slopeY * ht;
    const refYFront = cy + slopeY * ht;
    // 沿横断面细分 4 段并逐顶点贴合真实路面，彻底杜绝拱形或横坡路面吞没停止线
    const segs = 4;
    for (let s = 0; s < segs; s += 1) {
      const l0 = minLat + (span * s) / segs;
      const l1 = minLat + (span * (s + 1)) / segs;
      const u0 = ((l0 - minLat) / span) * span * 0.35;
      const u1 = ((l1 - minLat) / span) * span * 0.35;
      this.pushConformingQuad(
        acc,
        cx + rightX * l0 - fwdX * ht, cz + rightZ * l0 - fwdZ * ht, refYBack,
        cx + rightX * l1 - fwdX * ht, cz + rightZ * l1 - fwdZ * ht, refYBack,
        cx + rightX * l1 + fwdX * ht, cz + rightZ * l1 + fwdZ * ht, refYFront,
        cx + rightX * l0 + fwdX * ht, cz + rightZ * l0 + fwdZ * ht, refYFront,
        liftY,
        u0, 0, u1, 1,
        0.45,
      );
    }
  }

  /** 绘制三维贴地标准白色直行车道导向箭头（总长 3.2m，任一角点脱路则整箭放弃） */
  private appendStraightArrow(
    acc: RibbonAccumulator,
    cx: number,
    cy: number,
    cz: number,
    fwdX: number,
    fwdZ: number,
    slopeY: number,
    rightX: number,
    rightZ: number,
    liftY: number,
  ): void {
    const hw = 0.12;
    const wing = 0.44;
    const pt = (lng: number, lat: number): [number, number, number] => [
      cx + fwdX * lng + rightX * lat,
      cz + fwdZ * lng + rightZ * lat,
      cy + slopeY * lng,
    ];

    const s0L = pt(-1.6, -hw);
    const s0R = pt(-1.6, hw);
    const s1L = pt(-0.62, -hw);
    const s1R = pt(-0.62, hw);
    const s2L = pt(0.35, -hw);
    const s2R = pt(0.35, hw);
    const hL = pt(0.3, -wing);
    const hR = pt(0.3, wing);
    const hTip = pt(1.65, 0);

    const v0L = this.resolveSurfaceVertex(s0L[0], s0L[1], s0L[2], liftY, 0.45);
    const v0R = this.resolveSurfaceVertex(s0R[0], s0R[1], s0R[2], liftY, 0.45);
    const v1L = this.resolveSurfaceVertex(s1L[0], s1L[1], s1L[2], liftY, 0.45);
    const v1R = this.resolveSurfaceVertex(s1R[0], s1R[1], s1R[2], liftY, 0.45);
    const v2L = this.resolveSurfaceVertex(s2L[0], s2L[1], s2L[2], liftY, 0.45);
    const v2R = this.resolveSurfaceVertex(s2R[0], s2R[1], s2R[2], liftY, 0.45);
    const vHL = this.resolveSurfaceVertex(hL[0], hL[1], hL[2], liftY, 0.45);
    const vHR = this.resolveSurfaceVertex(hR[0], hR[1], hR[2], liftY, 0.45);
    const vTip = this.resolveSurfaceVertex(hTip[0], hTip[1], hTip[2], liftY, 0.45);
    if (!v0L || !v0R || !v1L || !v1R || !v2L || !v2R || !vHL || !vHR || !vTip) {
      return;
    }

    const pushRawQuad = (
      a: [number, number, number], ca: { y: number; nx: number; ny: number; nz: number },
      b: [number, number, number], cb: { y: number; nx: number; ny: number; nz: number },
      c: [number, number, number], cc: { y: number; nx: number; ny: number; nz: number },
      d: [number, number, number], cd: { y: number; nx: number; ny: number; nz: number },
      vStart: number,
      vEnd: number,
    ): void => {
      const ux = b[0] - a[0];
      const uz = b[1] - a[1];
      const vx = d[0] - a[0];
      const vz = d[1] - a[1];
      const baseIdx = acc.positions.length / 3;
      acc.positions.push(
        a[0], ca.y, a[1],
        b[0], cb.y, b[1],
        c[0], cc.y, c[1],
        d[0], cd.y, d[1],
      );
      acc.normals.push(
        ca.nx, ca.ny, ca.nz,
        cb.nx, cb.ny, cb.nz,
        cc.nx, cc.ny, cc.nz,
        cd.nx, cd.ny, cd.nz,
      );
      acc.uvs.push(0, vStart, 1, vStart, 1, vEnd, 0, vEnd);
      if (uz * vx - ux * vz < 0) {
        acc.indices.push(baseIdx, baseIdx + 2, baseIdx + 1, baseIdx, baseIdx + 3, baseIdx + 2);
      } else {
        acc.indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
      }
    };

    pushRawQuad(s0L, v0L, s0R, v0R, s1R, v1R, s1L, v1L, 0, 0.4);
    pushRawQuad(s1L, v1L, s1R, v1R, s2R, v2R, s2L, v2L, 0.4, 0.8);

    const headBaseIdx = acc.positions.length / 3;
    const hUx = hR[0] - hL[0];
    const hUz = hR[1] - hL[1];
    const hVx = hTip[0] - hL[0];
    const hVz = hTip[1] - hL[1];
    acc.positions.push(
      hL[0], vHL.y, hL[1],
      hR[0], vHR.y, hR[1],
      hTip[0], vTip.y, hTip[1],
    );
    acc.normals.push(
      vHL.nx, vHL.ny, vHL.nz,
      vHR.nx, vHR.ny, vHR.nz,
      vTip.nx, vTip.ny, vTip.nz,
    );
    acc.uvs.push(0, 0, 1, 0, 0.5, 1);
    if (hUz * hVx - hUx * hVz < 0) {
      acc.indices.push(headBaseIdx, headBaseIdx + 2, headBaseIdx + 1);
    } else {
      acc.indices.push(headBaseIdx, headBaseIdx + 1, headBaseIdx + 2);
    }
  }

  /** 生成带沥青微粒穿透与纵向轮胎磨痕的真实做旧热熔标线纹理 */
  private createWeatheredPaintTextures(): { map: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
    const size = 256;
    const colorCanvas = document.createElement('canvas');
    colorCanvas.width = size;
    colorCanvas.height = size;
    const cCtx = colorCanvas.getContext('2d');

    const roughCanvas = document.createElement('canvas');
    roughCanvas.width = size;
    roughCanvas.height = size;
    const rCtx = roughCanvas.getContext('2d');

    if (cCtx && rCtx) {
      cCtx.fillStyle = '#eceef0';
      cCtx.fillRect(0, 0, size, size);
      rCtx.fillStyle = '#b4b4b4';
      rCtx.fillRect(0, 0, size, size);

      let seed = 48271;
      const rand = (): number => {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
      };

      // 细微沥青骨料颗粒渗透与边沿柔化磨损，告别塑料纯色片感
      for (let i = 0; i < 2400; i += 1) {
        const x = rand() * size;
        const y = rand() * size;
        const r = 0.8 + rand() * 2.2;
        const shade = Math.floor(170 + rand() * 68);
        cCtx.fillStyle = `rgba(${shade},${shade},${shade},${0.16 + rand() * 0.24})`;
        cCtx.fillRect(x, y, r, r);

        const rVal = Math.floor(150 + rand() * 80);
        rCtx.fillStyle = `rgb(${rVal},${rVal},${rVal})`;
        rCtx.fillRect(x, y, r + 0.6, r + 0.6);
      }

      // 纵向车轮压痕微暗纹理
      for (let i = 0; i < 36; i += 1) {
        const sx = rand() * size;
        const sw = 3 + rand() * 11;
        cCtx.fillStyle = `rgba(128,132,138,${0.05 + rand() * 0.09})`;
        cCtx.fillRect(sx, 0, sw, size);
      }
    }

    const map = new THREE.CanvasTexture(colorCanvas);
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;
    map.needsUpdate = true;

    const roughnessMap = new THREE.CanvasTexture(roughCanvas);
    roughnessMap.wrapS = THREE.RepeatWrapping;
    roughnessMap.wrapT = THREE.RepeatWrapping;
    roughnessMap.anisotropy = 8;
    roughnessMap.needsUpdate = true;

    this.disposables.push(map, roughnessMap);
    return { map, roughnessMap };
  }

  private createBatchMesh(
    acc: RibbonAccumulator,
    hexColor: string,
    paintMaps: { map: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture },
    emissiveHex?: string,
    emissiveIntensity = 0,
  ): THREE.Mesh | null {
    if (acc.indices.length === 0) {
      return null;
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(acc.normals, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(acc.uvs, 2));
    geom.setIndex(acc.indices);
    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    const mat = new THREE.MeshStandardMaterial({
      color: hexColor,
      map: paintMaps.map,
      roughnessMap: paintMaps.roughnessMap,
      roughness: 0.84,
      metalness: 0.03,
      emissive: emissiveHex ? new THREE.Color(emissiveHex) : new THREE.Color(0x000000),
      emissiveIntensity,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });

    this.disposables.push(geom, mat);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    return mesh;
  }
}
