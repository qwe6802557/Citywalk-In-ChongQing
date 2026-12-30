import * as THREE from 'three';
import type { RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import type { SignalIntersection } from '@/engine/traffic/signals/IntersectionDetector';
import {
  computeMiterOffsets,
  getRoadHalfWidth,
} from '@/engine/world/props/RoadRetainingWallBuilder';

interface RibbonAccumulator {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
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

/**
 * 基于渝中半岛真实 OSM 三维路网与红绿灯路口真源生成全城国标（GB 5768）热熔道路标线：
 * - 路口空间自动退让裁剪，杜绝十字/丁字路口标线交叉重叠成网
 * - 实线采用斜接顶点连续铺设，消除弯道三角缺口与折线断层
 * - 覆盖主干道/次干道/城市支路（含解放碑环路）、单向高架、千厮门双幅及路口斑马线/停止线/导向箭头
 * - 融合做旧热熔漆纹理与轮胎磨痕粗糙度，全部标线合批为 2 次 Draw Call
 */
export class RoadMarkingsBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];

  /** 构建全城道路标线、路口斑马线、停止线与导向箭头并挂载至场景 */
  public build(
    scene: THREE.Scene,
    roads: RadarRoadSegment[],
    intersections: readonly SignalIntersection[] = [],
  ): void {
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
      if (seg.tier === 3 || seg.pts.length < 2) {
        continue;
      }
      const clipped = this.clipPointsToWorld(seg.pts);
      if (clipped.length < 2) {
        continue;
      }
      const halfW = getRoadHalfWidth(seg);
      const liftY = seg.bridge
        ? 0.068
        : seg.tier === 0
          ? 0.066
          : seg.tier === 1
            ? 0.06
            : 0.056;
      preparedRoads.push({ seg, clipped, halfW, liftY });

      // 第一阶段：全城优先布设路口斑马线、停止线与导向箭头，汇总全局斑马线净空区并跨路段去重
      if (!seg.bridge && halfW >= 2.6) {
        this.emitJunctionApproachMarkings(
          seg,
          clipped,
          halfW,
          liftY + 0.014,
          roadBuckets,
          junctions,
          whiteAcc,
          allCrosswalkZones,
        );
      }
    }

    // 第二阶段：依据全城完整斑马线净空区裁切每一条纵向黄/白实虚线，彻底杜绝任何标线横穿相邻路段斑马线
    for (const { seg, clipped, halfW, liftY } of preparedRoads) {
      this.emitRoadSegmentMarkings(
        seg,
        clipped,
        halfW,
        liftY,
        roadBuckets,
        junctions,
        allCrosswalkZones,
        yellowAcc,
        whiteAcc,
      );
    }

    const paintMaps = this.createWeatheredPaintTextures();
    // 黄色热熔标线混入国标玻璃微珠柔和反光微自发光，防止中分护栏投影区内的右侧黄线发暗失衡
    const yellowMesh = this.createBatchMesh(yellowAcc, '#e8ac2c', paintMaps, '#4d3507', 0.3);
    const whiteMesh = this.createBatchMesh(whiteAcc, '#d4dbe2', paintMaps);

    if (yellowMesh) {
      this.root.add(yellowMesh);
    }
    if (whiteMesh) {
      this.root.add(whiteMesh);
    }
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

  private indexRoadSegments(roads: RadarRoadSegment[]): Map<string, IndexedRoadSeg[]> {
    const buckets = new Map<string, IndexedRoadSeg[]>();
    for (const rd of roads) {
      if (rd.tier === 3 || rd.pts.length < 2) {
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
      if (rd.tier === 3 || rd.bridge || rd.name.includes('隧道') || rd.pts.length < 2) {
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

  /** 按每条纵向标线的实际横向偏移点独立检测路口、交叉车道与斑马线净空，从几何根源杜绝边线 X 交叉与穿斑马线 */
  private extractTrimmedLateralRuns(
    seg: RadarRoadSegment,
    clipped: Array<[number, number, number]>,
    lateralOffset: number,
    halfW: number,
    roadBuckets: Map<string, IndexedRoadSeg[]>,
    junctions: readonly UrbanJunctionNode[],
    crosswalkZones: ReadonlyArray<{ x: number; y: number; z: number; radius: number }>,
  ): Array<Array<[number, number, number]>> {
    const runs: Array<Array<[number, number, number]>> = [];
    let current: Array<[number, number, number]> = [];
    const centerPad = seg.bridge ? 0.55 : Math.min(1.35, halfW * 0.22 + 0.42);
    const edgePad = seg.bridge ? 0.78 : 0.48;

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
        const ex = px + rightX * lateralOffset;
        const ez = pz + rightZ * lateralOffset;

        const blocked =
          (!seg.bridge &&
            (this.isInsideJunctionBox(px, py, pz, junctions, 0.96) ||
              this.isInsideJunctionBox(ex, py, ez, junctions, 1.02) ||
              this.isInsideCrosswalkZone(px, py, pz, crosswalkZones) ||
              this.isInsideCrosswalkZone(ex, py, ez, crosswalkZones))) ||
          this.isInsideCrossingRoad(seg.id, seg.tier, px, py, pz, dirX, dirZ, roadBuckets, centerPad) ||
          this.isInsideCrossingRoad(seg.id, seg.tier, ex, py, ez, dirX, dirZ, roadBuckets, edgePad);

        if (!blocked) {
          current.push([px, py, pz]);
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
    return runs;
  }

  /** 按中国道路交通标线规范（GB 5768）对单条道路的每条实/虚标带独立裁剪并输出 */
  private emitRoadSegmentMarkings(
    seg: RadarRoadSegment,
    clipped: Array<[number, number, number]>,
    halfW: number,
    liftY: number,
    roadBuckets: Map<string, IndexedRoadSeg[]>,
    junctions: readonly UrbanJunctionNode[],
    crosswalkZones: ReadonlyArray<{ x: number; y: number; z: number; radius: number }>,
    yellowAcc: RibbonAccumulator,
    whiteAcc: RibbonAccumulator,
  ): void {
    const emitSolid = (acc: RibbonAccumulator, lat: number, w: number, yLift = liftY): void => {
      const runs = this.extractTrimmedLateralRuns(
        seg,
        clipped,
        lat,
        halfW,
        roadBuckets,
        junctions,
        crosswalkZones,
      );
      for (const run of runs) {
        this.appendMiteredSolidLine(acc, run, lat, w, yLift);
      }
    };
    const emitDashed = (
      acc: RibbonAccumulator,
      lat: number,
      w: number,
      dashLen: number,
      gapLen: number,
    ): void => {
      const runs = this.extractTrimmedLateralRuns(
        seg,
        clipped,
        lat,
        halfW,
        roadBuckets,
        junctions,
        crosswalkZones,
      );
      for (const run of runs) {
        this.appendDashedPolyline(acc, run, lat, w, dashLen, gapLen, liftY);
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
      const edgeOff = Math.max(1.75, halfW - 0.62);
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

    const sampleAt = (sDist: number): { x: number; y: number; z: number; dx: number; dz: number } => {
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
      return {
        x: a[0] + (b[0] - a[0]) * t,
        y: a[1] + (b[1] - a[1]) * t,
        z: a[2] + (b[2] - a[2]) * t,
        dx: (b[0] - a[0]) / len,
        dz: (b[2] - a[2]) / len,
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
        // 沿路臂向外逐级寻优，确保斑马线四角全宽完全脱离交叉口圆角与相交路肩后再落地
        let chosenS = -1;
        let cPose: { x: number; y: number; z: number; dx: number; dz: number } | null = null;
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
          if (isFootprintClear(pose, edgeOff, 1.45, 0.94, 0.45)) {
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

        // 标准人行横道斑马线（深 2.6m，条宽 0.40m，间距 0.80m）
        const rightX = -cPose.dz;
        const rightZ = cPose.dx;
        const usableHalf = Math.max(1.4, edgeOff - 0.16);
        const pitch = 0.82;
        const count = Math.max(3, Math.floor((usableHalf * 2) / pitch));
        const startLat = -((count - 1) * pitch) * 0.5;
        const stripeHalfLen = 1.3;
        const aPt = new THREE.Vector3();
        const bPt = new THREE.Vector3();
        const rVec = new THREE.Vector3(rightX, 0, rightZ);
        for (let k = 0; k < count; k += 1) {
          const lat = startLat + k * pitch;
          aPt.set(
            cPose.x - cPose.dx * stripeHalfLen,
            cPose.y + liftY,
            cPose.z - cPose.dz * stripeHalfLen,
          );
          bPt.set(
            cPose.x + cPose.dx * stripeHalfLen,
            cPose.y + liftY,
            cPose.z + cPose.dz * stripeHalfLen,
          );
          this.appendQuad(whiteAcc, aPt, bPt, rVec, lat, 0.4, 0, stripeHalfLen * 2);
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
        const travelRightX = -travelZ;
        const travelRightZ = travelX;

        const stopMinLat = seg.oneway ? -edgeOff + 0.1 : 0.16;
        const stopMaxLat = edgeOff - 0.1;
        this.appendTransverseBar(
          whiteAcc,
          stPose.x,
          stPose.y + liftY + 0.012,
          stPose.z,
          travelX,
          travelZ,
          travelRightX,
          travelRightZ,
          stopMinLat,
          stopMaxLat,
          0.4,
        );

        const sArrow = chosenS + dirSign * 5.85;
        if (sArrow >= 3.0 && sArrow <= totalLen - 3.0) {
          const arPose = sampleAt(sArrow);
          if (isFootprintClear(arPose, edgeOff * 0.82, 1.75, 0.96, 0.4)) {
            const aTravX = -dirSign * arPose.dx;
            const aTravZ = -dirSign * arPose.dz;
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
                arPose.y + liftY + 0.008,
                arPose.z + aRightZ * lc,
                aTravX,
                aTravZ,
                aRightX,
                aRightZ,
              );
            }
          }
        }
      }
    }
  }

  /** 使用斜接法向沿连续子折线绘制零缺口实线标带 */
  private appendMiteredSolidLine(
    acc: RibbonAccumulator,
    run: Array<[number, number, number]>,
    lateralOffset: number,
    width: number,
    liftY: number,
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
      const baseIdx = acc.positions.length / 3;

      acc.positions.push(
        l0[0], l0[1] + liftY, l0[2],
        r0[0], r0[1] + liftY, r0[2],
        r1[0], r1[1] + liftY, r1[2],
        l1[0], l1[1] + liftY, l1[2],
      );
      acc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
      acc.uvs.push(0, v0, 1, v0, 1, v1, 0, v1);
      acc.indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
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
  ): void {
    const p0 = new THREE.Vector3();
    const p1 = new THREE.Vector3();
    const dir = new THREE.Vector3();
    const right = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();

    const cycle = dashLen + gapLen;
    let distAcc = 0;

    for (let i = 0; i < run.length - 1; i += 1) {
      p0.set(run[i][0], run[i][1] + liftY, run[i][2]);
      p1.set(run[i + 1][0], run[i + 1][1] + liftY, run[i + 1][2]);
      dir.subVectors(p1, p0);
      const segLen = dir.length();
      if (segLen < 0.25) continue;
      dir.divideScalar(segLen);
      right.crossVectors(dir, up);
      if (right.lengthSq() < 1e-4) continue;
      right.normalize();

      const firstIdx = Math.floor(distAcc / cycle);
      const lastIdx = Math.floor((distAcc + segLen) / cycle);
      for (let k = firstIdx; k <= lastIdx; k += 1) {
        const dashStart = Math.max(0, k * cycle - distAcc);
        const dashEnd = Math.min(segLen, k * cycle + dashLen - distAcc);
        if (dashEnd - dashStart > 0.45) {
          a.copy(p0).addScaledVector(dir, dashStart);
          b.copy(p0).addScaledVector(dir, dashEnd);
          this.appendQuad(acc, a, b, right, lateralOffset, width, dashStart * 0.25, dashEnd * 0.25);
        }
      }
      distAcc += segLen;
    }
  }

  private appendTransverseBar(
    acc: RibbonAccumulator,
    cx: number,
    cy: number,
    cz: number,
    fwdX: number,
    fwdZ: number,
    rightX: number,
    rightZ: number,
    minLat: number,
    maxLat: number,
    thickness: number,
  ): void {
    const ht = thickness * 0.5;
    const span = Math.max(0.2, maxLat - minLat);
    // 沿横断面细分 4 段并加厚抬升，彻底杜绝拱形/横坡沥青路面吞没横向停止线
    const segs = 4;
    for (let s = 0; s < segs; s += 1) {
      const l0 = minLat + (span * s) / segs;
      const l1 = minLat + (span * (s + 1)) / segs;
      const u0 = ((l0 - minLat) / span) * span * 0.35;
      const u1 = ((l1 - minLat) / span) * span * 0.35;
      const baseIdx = acc.positions.length / 3;
      acc.positions.push(
        cx + rightX * l0 - fwdX * ht, cy, cz + rightZ * l0 - fwdZ * ht,
        cx + rightX * l1 - fwdX * ht, cy, cz + rightZ * l1 - fwdZ * ht,
        cx + rightX * l1 + fwdX * ht, cy, cz + rightZ * l1 + fwdZ * ht,
        cx + rightX * l0 + fwdX * ht, cy, cz + rightZ * l0 + fwdZ * ht,
      );
      acc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
      acc.uvs.push(u0, 0, u1, 0, u1, 1, u0, 1);
      acc.indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
    }
  }

  /** 绘制标准白色直行车道导向箭头（总长 3.2m） */
  private appendStraightArrow(
    acc: RibbonAccumulator,
    cx: number,
    cy: number,
    cz: number,
    fwdX: number,
    fwdZ: number,
    rightX: number,
    rightZ: number,
  ): void {
    const a = new THREE.Vector3(cx - fwdX * 1.6, cy, cz - fwdZ * 1.6);
    const b = new THREE.Vector3(cx + fwdX * 0.35, cy, cz + fwdZ * 0.35);
    const r = new THREE.Vector3(rightX, 0, rightZ);
    this.appendQuad(acc, a, b, r, 0, 0.24, 0, 0.8);

    const headBaseIdx = acc.positions.length / 3;
    const tipX = cx + fwdX * 1.65;
    const tipZ = cz + fwdZ * 1.65;
    const baseMidX = cx + fwdX * 0.3;
    const baseMidZ = cz + fwdZ * 0.3;
    const wing = 0.44;
    acc.positions.push(
      baseMidX - rightX * wing, cy, baseMidZ - rightZ * wing,
      baseMidX + rightX * wing, cy, baseMidZ + rightZ * wing,
      tipX, cy, tipZ,
    );
    acc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
    acc.uvs.push(0, 0, 1, 0, 0.5, 1);
    acc.indices.push(headBaseIdx, headBaseIdx + 1, headBaseIdx + 2);
  }

  private appendQuad(
    acc: RibbonAccumulator,
    a: THREE.Vector3,
    b: THREE.Vector3,
    right: THREE.Vector3,
    lateralOffset: number,
    width: number,
    v0: number,
    v1: number,
  ): void {
    const halfW = width * 0.5;
    const offL = lateralOffset - halfW;
    const offR = lateralOffset + halfW;
    const baseIdx = acc.positions.length / 3;

    acc.positions.push(
      a.x + right.x * offL, a.y, a.z + right.z * offL,
      a.x + right.x * offR, a.y, a.z + right.z * offR,
      b.x + right.x * offR, b.y, b.z + right.z * offR,
      b.x + right.x * offL, b.y, b.z + right.z * offL,
    );
    acc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    acc.uvs.push(0, v0, 1, v0, 1, v1, 0, v1);
    acc.indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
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
