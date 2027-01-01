import * as THREE from 'three';
import type {
  RadarBuildingFootprint,
  RadarPackData,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';

/** 道路边沿混凝土压顶条石空间线段（供行人路径与运行时避让做零穿模检测） */
export interface CopingSegment {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  halfWidth: number;
}

interface WallGeoAcc {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

interface IndexedRoad {
  roadId: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  halfW: number;
}

interface IndexedBuildingBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Array<[number, number]>;
}

const WORLD_LIMIT = 888;
const CELL_SIZE = 28;

/** 识别 OSM 中无名闭合步行广场多边形（非车行道，防止被误作高架/马路生成悬空桥箱、标线或挡墙阻断） */
export function isClosedUnnamedPedestrianLoop(seg: RadarRoadSegment): boolean {
  if (seg.name || seg.pts.length < 4 || seg.tier !== 2) {
    return false;
  }
  const first = seg.pts[0];
  const last = seg.pts[seg.pts.length - 1];
  return Math.hypot(first[0] - last[0], first[2] - last[2]) < 0.8;
}

/** 读取路段真实渲染半宽（优先采用与 Blender 桥/路网格严格同源的 width 字段） */
export function getRoadHalfWidth(seg: RadarRoadSegment): number {
  if (seg.width !== undefined && seg.width > 0) {
    return seg.width * 0.5;
  }
  if (seg.bridge) {
    return seg.tier === 0 ? 5.5 : 4.2;
  }
  if (seg.tier === 0) return 5.8;
  if (seg.tier === 1) return 4.4;
  return 3.2;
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

/** 生成重庆山城青砂岩条石堡坎挡土墙程序化漫反射贴图（暖灰错缝条石 + 砖缝阴影 + 泄水孔与底部潮湿青苔） */
function createChongqingMasonryTexture(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.fillStyle = '#737a80';
    ctx.fillRect(0, 0, size, size);

    const rows = 10;
    const rowH = size / rows;
    for (let r = 0; r < rows; r += 1) {
      const cols = 4;
      const colW = size / cols;
      const stagger = (r % 2) * (colW * 0.5);
      for (let c = -1; c <= cols; c += 1) {
        const seed = Math.sin((r * 31 + c * 17) * 12.9898) * 43758.5453;
        const frac = seed - Math.floor(seed);
        const lum = Math.round(138 + frac * 38);
        const warm = Math.round(6 + frac * 10);
        ctx.fillStyle = `rgb(${lum + warm}, ${lum + Math.round(warm * 0.65)}, ${lum - 4})`;
        const x = c * colW + stagger + 2.5;
        const y = r * rowH + 2.5;
        ctx.fillRect(x, y, colW - 5, rowH - 5);
      }
      ctx.fillStyle = 'rgba(42, 46, 52, 0.55)';
      ctx.fillRect(0, r * rowH, size, 3);
    }

    // 底部轻度潮湿青苔渐变与排水泄水孔
    const mossGrad = ctx.createLinearGradient(0, size * 0.68, 0, size);
    mossGrad.addColorStop(0, 'rgba(46, 66, 50, 0)');
    mossGrad.addColorStop(1, 'rgba(38, 56, 44, 0.36)');
    ctx.fillStyle = mossGrad;
    ctx.fillRect(0, size * 0.68, size, size * 0.32);

    ctx.fillStyle = '#2d3339';
    for (let i = 0; i < 4; i += 1) {
      ctx.beginPath();
      ctx.arc(64 + i * 128, size * 0.72, 6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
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

/**
 * 同步复现 Blender 侧的起终点宽窄渐缩（16m 平滑收口）与错层并行上层路内收，
 * 供挡土墙、临崖护栏与道路标线共享严格同源的逐顶点左右有效半宽
 */
export function computeEffectiveRoadEdgeOffsets(
  road: RadarRoadSegment,
  pts: ReadonlyArray<[number, number, number]>,
  allRoads: readonly RadarRoadSegment[],
): { leftHw: Float32Array; rightHw: Float32Array; hasEndpointTaper: boolean } {
  const n = pts.length;
  const halfW = getRoadHalfWidth(road);
  const leftHw = new Float32Array(n);
  const rightHw = new Float32Array(n);
  leftHw.fill(halfW);
  rightHw.fill(halfW);
  if (n < 2) {
    return { leftHw, rightHw, hasEndpointTaper: false };
  }
  if (road.bridge) {
    // 同步 Blender 共端小夹角高架桥梁分叉高幅内缘退让（road_ribbon_builder.py），避免车流与标线越入低幅分叉口
    const firstPt = pts[0];
    const lastPt = pts[n - 1];
    const forkBridges: Array<{ hw: number; pts: Array<[number, number, number]>; connX: number; connZ: number }> = [];
    for (const o of allRoads) {
      if (o.id === road.id || !o.bridge || o.pts.length < 2) continue;
      const oFirst = o.pts[0];
      const oLast = o.pts[o.pts.length - 1];
      for (const [myEnd, myNext] of [
        [firstPt, pts[1]],
        [lastPt, pts[n - 2]],
      ] as const) {
        for (const [oEnd, oNext] of [
          [oFirst, o.pts[1]],
          [oLast, o.pts[o.pts.length - 2]],
        ] as const) {
          if (Math.hypot(myEnd[0] - oEnd[0], myEnd[2] - oEnd[2]) < 1.8 && Math.abs(myEnd[1] - oEnd[1]) < 1.2) {
            const ax = myNext[0] - myEnd[0];
            const az = myNext[2] - myEnd[2];
            const bx = oNext[0] - oEnd[0];
            const bz = oNext[2] - oEnd[2];
            const al = Math.hypot(ax, az);
            const bl = Math.hypot(bx, bz);
            if (al > 1e-4 && bl > 1e-4 && (ax * bx + az * bz) / (al * bl) > 0.82) {
              forkBridges.push({ hw: getRoadHalfWidth(o), pts: o.pts, connX: myEnd[0], connZ: myEnd[2] });
            }
          }
        }
      }
    }
    if (forkBridges.length > 0) {
      for (let i = 0; i < n; i += 1) {
        const cx = pts[i][0];
        const cy = pts[i][1];
        const cz = pts[i][2];
        const dx = i === 0 ? pts[1][0] - pts[0][0] : i === n - 1 ? pts[n - 1][0] - pts[n - 2][0] : pts[i + 1][0] - pts[i - 1][0];
        const dz = i === 0 ? pts[1][2] - pts[0][2] : i === n - 1 ? pts[n - 1][2] - pts[n - 2][2] : pts[i + 1][2] - pts[i - 1][2];
        const tLen = Math.hypot(dx, dz);
        if (tLen < 1e-5) continue;
        const rightX = -dz / tLen;
        const rightZ = dx / tLen;
        for (const fb of forkBridges) {
          if (Math.hypot(cx - fb.connX, cz - fb.connZ) > 34.0) continue;
          let bestDist = Infinity;
          let bestOx = 0;
          let bestOy = cy;
          let bestOz = 0;
          for (let k = 0; k < fb.pts.length - 1; k += 1) {
            const a = fb.pts[k];
            const b = fb.pts[k + 1];
            const { distSq, t } = distSqToSegXZ(cx, cz, a[0], a[2], b[0], b[2]);
            if (distSq < bestDist) {
              bestDist = distSq;
              bestOx = a[0] + (b[0] - a[0]) * t;
              bestOy = a[1] + (b[1] - a[1]) * t;
              bestOz = a[2] + (b[2] - a[2]) * t;
            }
          }
          const cDist = Math.sqrt(bestDist);
          const dzH = cy - bestOy;
          if (dzH < -0.05 || dzH >= 4.0) continue;
          let toX = bestOx - cx;
          let toZ = bestOz - cz;
          if (Math.abs(dzH) <= 0.02 && Math.hypot(cx - fb.connX, cz - fb.connZ) <= 3.5) {
            const probeIdx = i < 2 ? Math.min(n - 1, 2) : Math.max(0, n - 3);
            const pp = pts[probeIdx];
            let pBest = Infinity;
            let pOy = pp[1];
            let pOx = pp[0];
            let pOz = pp[2];
            for (let k = 0; k < fb.pts.length - 1; k += 1) {
              const a = fb.pts[k];
              const b = fb.pts[k + 1];
              const { distSq, t } = distSqToSegXZ(pp[0], pp[2], a[0], a[2], b[0], b[2]);
              if (distSq < pBest) {
                pBest = distSq;
                pOx = a[0] + (b[0] - a[0]) * t;
                pOy = a[1] + (b[1] - a[1]) * t;
                pOz = a[2] + (b[2] - a[2]) * t;
              }
            }
            if (pp[1] <= pOy + 0.02) continue;
            toX = pOx - pp[0];
            toZ = pOz - pp[2];
          } else if (dzH <= 0.02) {
            continue;
          }
          const sideDot = toX * rightX + toZ * rightZ;
          if (Math.abs(sideDot) <= 0.05) continue;
          const safe = Math.max(1.25, Math.min(halfW, cDist - 1.65));
          if (sideDot > 0) {
            if (safe < rightHw[i]) rightHw[i] = safe;
          } else if (safe < leftHw[i]) {
            leftHw[i] = safe;
          }
        }
      }
    }
    return { leftHw, rightHw, hasEndpointTaper: false };
  }

  const cumS = new Float32Array(n);
  for (let i = 1; i < n; i += 1) {
    cumS[i] = cumS[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][2] - pts[i - 1][2]);
  }
  const totalLen = cumS[n - 1];

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const px = pts[i][0];
    const pz = pts[i][2];
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (pz < minZ) minZ = pz;
    if (pz > maxZ) maxZ = pz;
  }
  const searchPad = halfW + 14;
  const nearby: Array<{ id: number; hw: number; isBridge: boolean; pts: Array<[number, number, number]> }> = [];
  for (const o of allRoads) {
    if (o.id === road.id || o.tier === 3 || o.pts.length < 2 || isClosedUnnamedPedestrianLoop(o)) {
      continue;
    }
    const oHw = getRoadHalfWidth(o);
    let hit = false;
    for (let k = 0; k < o.pts.length; k += 1) {
      const p = o.pts[k];
      if (
        p[0] >= minX - searchPad - oHw &&
        p[0] <= maxX + searchPad + oHw &&
        p[2] >= minZ - searchPad - oHw &&
        p[2] <= maxZ + searchPad + oHw
      ) {
        hit = true;
        break;
      }
    }
    if (hit) {
      nearby.push({ id: o.id, hw: oHw, isBridge: Boolean(o.bridge), pts: o.pts });
    }
  }

  const findConnHw = (ep: [number, number, number]): number | null => {
    let best: number | null = null;
    for (const o of nearby) {
      const oFirst = o.pts[0];
      const oLast = o.pts[o.pts.length - 1];
      for (const cand of [oFirst, oLast]) {
        if (Math.hypot(ep[0] - cand[0], ep[2] - cand[2]) < 1.8 && Math.abs(ep[1] - cand[1]) < 1.2) {
          if (best === null || o.hw < best) {
            best = o.hw;
          }
        }
      }
    }
    return best;
  };

  const startConnHw = findConnHw(pts[0]);
  const endConnHw = findConnHw(pts[n - 1]);
  const hasStartTaper = startConnHw !== null && startConnHw < halfW - 0.45;
  const hasEndTaper = endConnHw !== null && endConnHw < halfW - 0.45;
  const taperSpan = Math.min(38.0, totalLen * 0.45);

  const trimSide = (
    cx: number,
    cy: number,
    cz: number,
    curS: number,
    ux: number,
    uz: number,
    dirX: number,
    dirZ: number,
    baseHw: number,
  ): number => {
    let eff = baseHw;
    for (const o of nearby) {
      for (let k = 0; k < o.pts.length - 1; k += 1) {
        const a = o.pts[k];
        const b = o.pts[k + 1];
        const vx = b[0] - a[0];
        const vz = b[2] - a[2];
        const l2 = vx * vx + vz * vz;
        if (l2 < 1e-6) continue;
        const t = Math.max(0, Math.min(1, ((cx - a[0]) * vx + (cz - a[2]) * vz) / l2));
        const ox = a[0] + vx * t;
        const oy = a[1] + (b[1] - a[1]) * t;
        const oz = a[2] + vz * t;
        const toX = ox - cx;
        const toZ = oz - cz;
        if (toX * dirX + toZ * dirZ <= 0.2) continue;
        const cDist = Math.hypot(toX, toZ);
        const dz = cy - oy;
        if (dz > 0.35 && dz < 8.5) {
          if (cDist < eff + o.hw - 0.1) {
            const safe = Math.max(1.65, cDist - o.hw - 0.28);
            if (safe < eff) {
              eff = safe;
            }
          }
        } else if (!o.isBridge && -dz > 0.35 && -dz < 3.6) {
          const ol = Math.sqrt(l2);
          const dotAbs = Math.abs(ux * (vx / ol) + uz * (vz / ol));
          if (dotAbs > 0.78) {
            // 同步 Blender 侧错层双幅下幅低净空退让，留出独立分幅挡墙带
            const upperEff = Math.max(1.65, Math.min(o.hw, cDist - baseHw - 0.28));
            if (cDist < eff + upperEff + 0.34) {
              const safe = Math.max(1.65, cDist - upperEff - 0.34);
              if (safe < eff) {
                eff = safe;
              }
            }
          }
        }
      }
    }
    // 同路 U 形折返非相邻段（弧长间隔 > 24m）同步参与错层上下幅内收
    for (let k = 0; k < n - 1; k += 1) {
      const segMidS = 0.5 * (cumS[k] + cumS[k + 1]);
      if (Math.abs(segMidS - curS) < 24.0) continue;
      const a = pts[k];
      const b = pts[k + 1];
      const vx = b[0] - a[0];
      const vz = b[2] - a[2];
      const l2 = vx * vx + vz * vz;
      if (l2 < 1e-6) continue;
      const t = Math.max(0, Math.min(1, ((cx - a[0]) * vx + (cz - a[2]) * vz) / l2));
      const ox = a[0] + vx * t;
      const oy = a[1] + (b[1] - a[1]) * t;
      const oz = a[2] + vz * t;
      const toX = ox - cx;
      const toZ = oz - cz;
      if (toX * dirX + toZ * dirZ <= 0.2) continue;
      const cDist = Math.hypot(toX, toZ);
      const dz = cy - oy;
      if (dz > 0.35 && dz < 8.5 && cDist < eff + halfW - 0.1) {
        const safe = Math.max(1.65, cDist - halfW - 0.28);
        if (safe < eff) {
          eff = safe;
        }
      } else if (-dz > 0.35 && -dz < 3.6) {
        const ol = Math.sqrt(l2);
        const dotAbs = Math.abs(ux * (vx / ol) + uz * (vz / ol));
        if (dotAbs > 0.78) {
          const upperEff = Math.max(1.65, Math.min(halfW, cDist - baseHw - 0.28));
          if (cDist < eff + upperEff + 0.34) {
            const safe = Math.max(1.65, cDist - upperEff - 0.34);
            if (safe < eff) {
              eff = safe;
            }
          }
        }
      }
    }
    return eff;
  };

  for (let i = 0; i < n; i += 1) {
    let localHw = halfW;
    if (totalLen > 4.0) {
      if (hasStartTaper && startConnHw !== null && cumS[i] < taperSpan) {
        const u = cumS[i] / taperSpan;
        const s = u * u * (3 - 2 * u);
        localHw = Math.min(localHw, startConnHw + (halfW - startConnHw) * s);
      }
      const rem = totalLen - cumS[i];
      if (hasEndTaper && endConnHw !== null && rem < taperSpan) {
        const u = rem / taperSpan;
        const s = u * u * (3 - 2 * u);
        localHw = Math.min(localHw, endConnHw + (halfW - endConnHw) * s);
      }
    }
    const dx = i === 0 ? pts[1][0] - pts[0][0] : i === n - 1 ? pts[n - 1][0] - pts[n - 2][0] : pts[i + 1][0] - pts[i - 1][0];
    const dz = i === 0 ? pts[1][2] - pts[0][2] : i === n - 1 ? pts[n - 1][2] - pts[n - 2][2] : pts[i + 1][2] - pts[i - 1][2];
    const tLen = Math.hypot(dx, dz) || 1;
    const ux = dx / tLen;
    const uz = dz / tLen;
    const rightX = -uz;
    const rightZ = ux;
    rightHw[i] = trimSide(pts[i][0], pts[i][1], pts[i][2], cumS[i], ux, uz, rightX, rightZ, localHw);
    leftHw[i] = trimSide(pts[i][0], pts[i][1], pts[i][2], cumS[i], ux, uz, -rightX, -rightZ, localHw);
  }

  return { leftHw, rightHw, hasEndpointTaper: hasStartTaper || hasEndTaper };
}

/** 计算折线每个顶点的限幅斜接法向量（支持恒定偏移或逐顶点动态有效半宽），保证急弯与渐缩收口边缘平滑不飞尖 */
export function computeMiterOffsets(
  pts: Array<[number, number, number]>,
  side: 1 | -1,
  offsetDist: number | ArrayLike<number>,
  offsetDelta = 0,
): Array<[number, number, number]> {
  const n = pts.length;
  const out: Array<[number, number, number]> = [];
  const isArr = typeof offsetDist !== 'number';
  for (let i = 0; i < n; i += 1) {
    let nx: number;
    let nz: number;
    if (i === 0) {
      const dx = pts[1][0] - pts[0][0];
      const dz = pts[1][2] - pts[0][2];
      const len = Math.hypot(dx, dz) || 1;
      nx = (-dz / len) * side;
      nz = (dx / len) * side;
    } else if (i === n - 1) {
      const dx = pts[n - 1][0] - pts[n - 2][0];
      const dz = pts[n - 1][2] - pts[n - 2][2];
      const len = Math.hypot(dx, dz) || 1;
      nx = (-dz / len) * side;
      nz = (dx / len) * side;
    } else {
      const dx0 = pts[i][0] - pts[i - 1][0];
      const dz0 = pts[i][2] - pts[i - 1][2];
      const len0 = Math.hypot(dx0, dz0) || 1;
      const n0x = (-dz0 / len0) * side;
      const n0z = (dx0 / len0) * side;

      const dx1 = pts[i + 1][0] - pts[i][0];
      const dz1 = pts[i + 1][2] - pts[i][2];
      const len1 = Math.hypot(dx1, dz1) || 1;
      const n1x = (-dz1 / len1) * side;
      const n1z = (dx1 / len1) * side;

      const bx = n0x + n1x;
      const bz = n0z + n1z;
      const bLen = Math.hypot(bx, bz);
      if (bLen < 1e-4) {
        nx = n1x;
        nz = n1z;
      } else {
        const mx = bx / bLen;
        const mz = bz / bLen;
        const cosHalf = Math.max(0.55, mx * n1x + mz * n1z);
        const miterScale = Math.min(1.18, 1 / cosHalf);
        nx = mx * miterScale;
        nz = mz * miterScale;
      }
    }
    const dist = (isArr ? offsetDist[i] : offsetDist) + offsetDelta;
    out.push([
      pts[i][0] + nx * dist,
      pts[i][1],
      pts[i][2] + nz * dist,
    ]);
  }
  return out;
}

/**
 * 重庆山城道路分级堡坎挡土墙与护坡封堵构建器（仅 2 次 Draw Call + 1 组 Rapier 实体碰撞网格）
 * - 为全城盘山错层马路、临崖路基与上下级折返坡道自动砌筑 1:6 收坡条石堡坎与混凝土路缘压顶
 * - 智能避让下穿车道净空（下穿路面处不落实体墙，防止封堵下层通车）
 * - 输出可注册至物理世界与相机防穿墙列表的实体碰撞体，杜绝钻入路底空隙或悬空漂浮感
 */
export class RoadRetainingWallBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private wallMesh: THREE.Mesh | null = null;
  private colliderMesh: THREE.Mesh | null = null;

  public build(
    scene: THREE.Scene,
    pack: RadarPackData,
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    sampleVisualTerrainY?: (worldX: number, worldZ: number) => number | null,
  ): {
    colliderMesh: THREE.Mesh | null;
    occluderMesh: THREE.Mesh | null;
    copingSegments: CopingSegment[];
  } {
    // 预构建每条道路的稠密采样与动态有效半宽（同步复现 Blender 宽窄渐缩与错层内收），避免避让检测误用未收口原始路宽
    const roadDenseMap = new Map<number, Array<[number, number, number]>>();
    const roadEffMap = new Map<number, { leftHw: Float32Array; rightHw: Float32Array; hasEndpointTaper: boolean }>();
    const connectedEndsMap = new Map<number, Array<{ otherId: number; x: number; z: number }>>();

    for (const road of pack.roads) {
      if (road.tier === 3 || road.pts.length < 2 || isClosedUnnamedPedestrianLoop(road)) {
        continue;
      }
      const densePts: Array<[number, number, number]> = [];
      for (let i = 0; i < road.pts.length - 1; i += 1) {
        const a = road.pts[i];
        const b = road.pts[i + 1];
        const segL = Math.hypot(b[0] - a[0], b[2] - a[2]);
        const steps = Math.max(1, Math.ceil(segL / 3.5));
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
      roadDenseMap.set(road.id, densePts);
      roadEffMap.set(road.id, computeEffectiveRoadEdgeOffsets(road, densePts, pack.roads));
    }

    // 仅识别首尾顺直衔接（出射夹角接近 180°）的同走廊桥路对接点，严禁豁免岔口交叉臂而把挡墙/压顶石砌进相邻车道
    const endpointDirXZ = (
      pts: ReadonlyArray<[number, number, number]>,
      atStart: boolean,
    ): [number, number] | null => {
      const p0 = atStart ? pts[0] : pts[pts.length - 1];
      const step = atStart ? 1 : -1;
      for (let k = atStart ? 1 : pts.length - 2; k >= 0 && k < pts.length; k += step) {
        const dx = pts[k][0] - p0[0];
        const dz = pts[k][2] - p0[2];
        const len = Math.hypot(dx, dz);
        if (len >= 0.5) {
          return [dx / len, dz / len];
        }
      }
      return null;
    };
    for (let i = 0; i < pack.roads.length; i += 1) {
      const ra = pack.roads[i];
      if (!roadDenseMap.has(ra.id)) continue;
      const aEnds: ReadonlyArray<readonly [boolean, [number, number, number]]> = [
        [true, ra.pts[0]],
        [false, ra.pts[ra.pts.length - 1]],
      ];
      for (let j = i + 1; j < pack.roads.length; j += 1) {
        const rb = pack.roads[j];
        if (!roadDenseMap.has(rb.id)) continue;
        const bEnds: ReadonlyArray<readonly [boolean, [number, number, number]]> = [
          [true, rb.pts[0]],
          [false, rb.pts[rb.pts.length - 1]],
        ];
        for (const [aStart, ea] of aEnds) {
          const da = endpointDirXZ(ra.pts, aStart);
          if (!da) continue;
          for (const [bStart, eb] of bEnds) {
            if (Math.hypot(ea[0] - eb[0], ea[2] - eb[2]) < 2.0 && Math.abs(ea[1] - eb[1]) < 1.2) {
              const db = endpointDirXZ(rb.pts, bStart);
              if (!db || da[0] * db[0] + da[1] * db[1] > -0.78) {
                continue;
              }
              const listA = connectedEndsMap.get(ra.id) ?? [];
              listA.push({ otherId: rb.id, x: ea[0], z: ea[2] });
              connectedEndsMap.set(ra.id, listA);
              const listB = connectedEndsMap.get(rb.id) ?? [];
              listB.push({ otherId: ra.id, x: eb[0], z: eb[2] });
              connectedEndsMap.set(rb.id, listB);
            }
          }
        }
      }
    }

    const roadBuckets = this.indexAllRoads(pack.roads, roadDenseMap, roadEffMap);
    const bldgBuckets = this.indexAllBuildings(pack.buildings);
    const masonryAcc: WallGeoAcc = { positions: [], normals: [], uvs: [], indices: [] };
    const copingAcc: WallGeoAcc = { positions: [], normals: [], uvs: [], indices: [] };
    const barrierAcc: WallGeoAcc = { positions: [], normals: [], uvs: [], indices: [] };
    const copingSegments: CopingSegment[] = [];

    const sampleDeepestGroundY = (x: number, z: number): number => {
      const gridY = sampleTerrainY(x, z);
      const visY = sampleVisualTerrainY ? sampleVisualTerrainY(x, z) : null;
      return visY !== null ? Math.min(gridY, visY) : gridY;
    };

    for (const road of pack.roads) {
      if (
        road.bridge ||
        road.tier === 3 ||
        road.name.includes('隧道') ||
        road.pts.length < 2 ||
        isClosedUnnamedPedestrianLoop(road)
      ) {
        continue;
      }
      const densePts = roadDenseMap.get(road.id);
      const effEdges = roadEffMap.get(road.id);
      if (!densePts || !effEdges) {
        continue;
      }
      const connectedEnds = connectedEndsMap.get(road.id) ?? [];

      for (const side of [-1, 1] as const) {
        const sideHw = side === 1 ? effEdges.rightHw : effEdges.leftHw;
        const topEdge = computeMiterOffsets(densePts, side, sideHw, -0.08);
        const toeEdge = computeMiterOffsets(densePts, side, sideHw, 0.85);
        const copingIn = computeMiterOffsets(densePts, side, sideHw, -0.32);
        const copingOut = computeMiterOffsets(densePts, side, sideHw, 0.24);

        const segCount = densePts.length - 1;
        const activeSeg = new Uint8Array(segCount);
        const botHeights = new Float32Array(densePts.length);

        for (let i = 0; i < densePts.length; i += 1) {
          const [ex, ey, ez] = topEdge[i];
          const [tx, , tz] = toeEdge[i];
          const terrEdge = sampleDeepestGroundY(ex, ez);
          const terrToe = sampleDeepestGroundY(tx, tz);
          const lowestGround = Math.min(terrEdge, terrToe);
          // 堡坎底部深插真实山坡与河床地表下 2.4m，严禁按水面截断造成临江护岸底部悬空
          botHeights[i] = Math.min(ey - 0.6, lowestGround - 2.4);
        }

        const segDrops = new Float32Array(segCount);
        const segSafe = new Uint8Array(segCount);
        for (let i = 0; i < segCount; i += 1) {
          const a = topEdge[i];
          const b = topEdge[i + 1];
          if (
            Math.abs(a[0]) > WORLD_LIMIT ||
            Math.abs(a[2]) > WORLD_LIMIT ||
            Math.abs(b[0]) > WORLD_LIMIT ||
            Math.abs(b[2]) > WORLD_LIMIT
          ) {
            continue;
          }
          if (Math.max(a[1], b[1]) <= pack.waterY + 0.5) {
            continue;
          }
          const dropA = a[1] - Math.min(sampleDeepestGroundY(a[0], a[2]), sampleDeepestGroundY(toeEdge[i][0], toeEdge[i][2]));
          const dropB = b[1] - Math.min(sampleDeepestGroundY(b[0], b[2]), sampleDeepestGroundY(toeEdge[i + 1][0], toeEdge[i + 1][2]));
          segDrops[i] = Math.max(dropA, dropB);
          let segBlocked = false;
          for (let s = 0; s <= 4; s += 1) {
            const f = s * 0.25;
            const px = a[0] + (b[0] - a[0]) * f;
            const py = a[1] + (b[1] - a[1]) * f;
            const pz = a[2] + (b[2] - a[2]) * f;
            const by = botHeights[i] + (botHeights[i + 1] - botHeights[i]) * f;
            if (
              this.blocksOtherRoad(roadBuckets, road.id, px, py, pz, by, -0.45, connectedEnds) ||
              this.isInsideBuilding(bldgBuckets, px, pz, 0.06)
            ) {
              segBlocked = true;
              break;
            }
          }
          if (!segBlocked) {
            segSafe[i] = 1;
            // 仅在真正高坎（>= 1.15m）处起墙，避免 0.8~1.05m 缓草弯道因偶遇建筑退让留下外露三角灰刺
            if (segDrops[i] >= 1.15) {
              activeSeg[i] = 1;
            }
          }
        }

        // 双向施密特滞回缓收（进入 >= 1.15m，延续 >= 0.24m），让挡土墙顺着山坡自然收零埋地而非齐茬截断留出悬垂灰刺
        for (let i = 1; i < segCount; i += 1) {
          if (activeSeg[i] === 0 && activeSeg[i - 1] === 1 && segSafe[i] === 1 && segDrops[i] >= 0.24) {
            activeSeg[i] = 1;
          }
        }
        for (let i = segCount - 2; i >= 0; i -= 1) {
          if (activeSeg[i] === 0 && activeSeg[i + 1] === 1 && segSafe[i] === 1 && segDrops[i] >= 0.24) {
            activeSeg[i] = 1;
          }
        }

        // 平滑桥接单段小洼隙，保证盘山堡坎整片连贯且绝不穿透相邻道路或建筑轮廓
        for (let i = 1; i < segCount - 1; i += 1) {
          if (activeSeg[i] === 0 && activeSeg[i - 1] === 1 && activeSeg[i + 1] === 1 && segSafe[i] === 1) {
            activeSeg[i] = 1;
          }
        }

        // 剔除急弯尖端与并线口总长不足 5.5m 的孤立碎段压顶/挡墙，防止发卡弯或并道处冒出突兀灰刺与短桥台
        let runStart = -1;
        for (let i = 0; i <= segCount; i += 1) {
          if (i < segCount && activeSeg[i] === 1) {
            if (runStart < 0) runStart = i;
          } else if (runStart >= 0) {
            let runLen = 0;
            for (let k = runStart; k < i; k += 1) {
              runLen += Math.hypot(topEdge[k + 1][0] - topEdge[k][0], topEdge[k + 1][2] - topEdge[k][2]);
            }
            if (runLen < 5.5) {
              for (let k = runStart; k < i; k += 1) activeSeg[k] = 0;
            }
            runStart = -1;
          }
        }

        let uDist = 0;
        for (let i = 0; i < segCount; i += 1) {
          const a = topEdge[i];
          const b = topEdge[i + 1];
          const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
          if (activeSeg[i] === 0 || segLen < 0.4) {
            uDist += segLen;
            continue;
          }

          const isStartCap = i === 0 || activeSeg[i - 1] === 0;
          const isEndCap = i === segCount - 1 || activeSeg[i + 1] === 0;

          // 按高度比例做 1:5 重庆传统堡坎放坡；在起止端头、临近他路或建筑处自动收紧坡脚防止外露尖角或侵墙
          const hA = Math.max(1.1, a[1] - botHeights[i]);
          const hB = Math.max(1.1, b[1] - botHeights[i + 1]);
          let batterA = isStartCap ? 0.06 : Math.min(2.6, Math.max(0.45, hA * 0.22));
          let batterB = isEndCap ? 0.06 : Math.min(2.6, Math.max(0.45, hB * 0.22));

          const outDirAx = toeEdge[i][0] - a[0];
          const outDirAz = toeEdge[i][2] - a[2];
          const outLenA = Math.hypot(outDirAx, outDirAz) || 1;
          const outDirBx = toeEdge[i + 1][0] - b[0];
          const outDirBz = toeEdge[i + 1][2] - b[2];
          const outLenB = Math.hypot(outDirBx, outDirBz) || 1;
          const oAx = outDirAx / outLenA;
          const oAz = outDirAz / outLenA;
          const oBx = outDirBx / outLenB;
          const oBz = outDirBz / outLenB;
          const outNx = (oAx + oBx) * 0.5;
          const outNz = (oAz + oBz) * 0.5;

          if (
            this.blocksOtherRoad(roadBuckets, road.id, a[0] + oAx * batterA, a[1], a[2] + oAz * batterA, botHeights[i], 0.45, connectedEnds) ||
            this.isInsideBuilding(bldgBuckets, a[0] + oAx * batterA, a[2] + oAz * batterA, 0.35)
          ) {
            batterA = 0.06;
          }
          if (
            this.blocksOtherRoad(roadBuckets, road.id, b[0] + oBx * batterB, b[1], b[2] + oBz * batterB, botHeights[i + 1], 0.45, connectedEnds) ||
            this.isInsideBuilding(bldgBuckets, b[0] + oBx * batterB, b[2] + oBz * batterB, 0.35)
          ) {
            batterB = 0.06;
          }

          const topA: [number, number, number] = [a[0], a[1] + 0.04, a[2]];
          const topB: [number, number, number] = [b[0], b[1] + 0.04, b[2]];
          const botA: [number, number, number] = [
            a[0] + oAx * batterA,
            botHeights[i],
            a[2] + oAz * batterA,
          ];
          const botB: [number, number, number] = [
            b[0] + oBx * batterB,
            botHeights[i + 1],
            b[2] + oBz * batterB,
          ];

          const u0 = uDist * 0.18;
          const u1 = (uDist + segLen) * 0.18;
          const vTop = 0;
          const vBotA = hA * 0.22;
          const vBotB = hB * 0.22;

          // 外侧条石堡坎主斜面（强制校准法线朝路外受光，彻底避免道路左侧壁面法线反转发黑）
          this.pushQuad(masonryAcc, topA, topB, botB, botA, u0, u1, vTop, vBotB, vBotA, outNx, 0.2, outNz);

          // 物理防撞面采用严格竖直挡墙（零斜坡法线分量），彻底消除擦碰背坡时将车辆压穿地面的向下挤压分力
          const colTopLift = Math.max(hA, hB) >= 3.2 ? 0.92 : 0.22;
          const colTopA: [number, number, number] = [a[0], a[1] + colTopLift, a[2]];
          const colTopB: [number, number, number] = [b[0], b[1] + colTopLift, b[2]];
          const colBotA: [number, number, number] = [a[0], botHeights[i], a[2]];
          const colBotB: [number, number, number] = [b[0], botHeights[i + 1], b[2]];
          this.pushQuad(barrierAcc, colTopA, colTopB, colBotB, colBotA, 0, 1, 0, 1, 1, outNx, 0, outNz);

          // 顶缘混凝土路缘压顶石在普通收尾处自然斜坡落平至路面；若直连桥梁端头则保持 0.17m 与桥面护墙起高齐平无断阶
          const startAtBridge =
            isStartCap &&
            connectedEnds.some((ce) => Math.hypot(a[0] - ce.x, a[2] - ce.z) < 6.0);
          const endAtBridge =
            isEndCap &&
            connectedEnds.some((ce) => Math.hypot(b[0] - ce.x, b[2] - ce.z) < 6.0);
          const liftA = isStartCap && !startAtBridge ? 0.04 : 0.17;
          const liftB = isEndCap && !endAtBridge ? 0.04 : 0.17;
          const cInA: [number, number, number] = [copingIn[i][0], a[1] + liftA, copingIn[i][2]];
          const cInB: [number, number, number] = [copingIn[i + 1][0], b[1] + liftB, copingIn[i + 1][2]];
          // 直连桥头端点的压顶石外缘与桥宽齐平（零外挑），避免与高架护墙衔接处产生 24cm 错台折角
          const outXA = startAtBridge ? a[0] + oAx * 0.08 : copingOut[i][0];
          const outZA = startAtBridge ? a[2] + oAz * 0.08 : copingOut[i][2];
          const outXB = endAtBridge ? b[0] + oBx * 0.08 : copingOut[i + 1][0];
          const outZB = endAtBridge ? b[2] + oBz * 0.08 : copingOut[i + 1][2];
          const cOutA: [number, number, number] = [outXA, a[1] + liftA, outZA];
          const cOutB: [number, number, number] = [outXB, b[1] + liftB, outZB];
          const cDropOutA: [number, number, number] = [outXA, a[1] - 0.14, outZA];
          const cDropOutB: [number, number, number] = [outXB, b[1] - 0.14, outZB];
          const cDropInA: [number, number, number] = [copingIn[i][0], a[1] - 0.04, copingIn[i][2]];
          const cDropInB: [number, number, number] = [copingIn[i + 1][0], b[1] - 0.04, copingIn[i + 1][2]];

          this.pushQuad(copingAcc, cInA, cInB, cOutB, cOutA, u0, u1, 0, 0.2, 0.2, 0, 1, 0);
          this.pushQuad(copingAcc, cOutA, cOutB, cDropOutB, cDropOutA, u0, u1, 0, 0.15, 0.15, outNx, 0, outNz);
          this.pushQuad(copingAcc, cDropInA, cDropInB, cInB, cInA, u0, u1, 0, 0.15, 0.15, -outNx, 0, -outNz);
          if (isStartCap) {
            this.pushQuad(copingAcc, cOutA, cInA, cDropInA, cDropOutA, 0, 0.2, 0, 0.15, 0.15, -outNz, 0, outNx);
          }
          if (isEndCap) {
            this.pushQuad(copingAcc, cInB, cOutB, cDropOutB, cDropInB, 0, 0.2, 0, 0.15, 0.15, outNz, 0, -outNx);
          }
          copingSegments.push({
            ax: (copingIn[i][0] + copingOut[i][0]) * 0.5,
            ay: a[1],
            az: (copingIn[i][2] + copingOut[i][2]) * 0.5,
            bx: (copingIn[i + 1][0] + copingOut[i + 1][0]) * 0.5,
            by: b[1],
            bz: (copingIn[i + 1][2] + copingOut[i + 1][2]) * 0.5,
            halfWidth: 0.28,
          });

          uDist += segLen;
        }
      }
    }

    if (masonryAcc.indices.length === 0) {
      return { colliderMesh: null, occluderMesh: null, copingSegments };
    }

    const masonryGeom = this.finalizeGeom(masonryAcc);
    const masonryTex = createChongqingMasonryTexture();
    const masonryMat = new THREE.MeshStandardMaterial({
      map: masonryTex,
      roughness: 0.9,
      metalness: 0.04,
      side: THREE.DoubleSide,
    });
    this.wallMesh = new THREE.Mesh(masonryGeom, masonryMat);
    this.wallMesh.name = 'Vis_RetainingWalls_Yuzhong';
    this.wallMesh.castShadow = true;
    this.wallMesh.receiveShadow = true;
    this.wallMesh.geometry.computeBoundsTree();
    this.root.add(this.wallMesh);

    const copingGeom = this.finalizeGeom(copingAcc);
    const copingMat = new THREE.MeshStandardMaterial({
      color: '#7c858f',
      roughness: 0.84,
      metalness: 0.06,
      side: THREE.DoubleSide,
    });
    const copingMesh = new THREE.Mesh(copingGeom, copingMat);
    copingMesh.name = 'Vis_RetainingWall_Coping';
    copingMesh.receiveShadow = true;
    this.root.add(copingMesh);

    // 独立不可见物理碰撞网格（融合挡土墙体与临崖护栏防撞高度，阻挡车辆与角色穿墙坠落）
    const barrierGeom = this.finalizeGeom(barrierAcc);
    this.colliderMesh = new THREE.Mesh(barrierGeom);
    this.colliderMesh.name = 'Col_RetainingWalls_Yuzhong';
    this.colliderMesh.visible = false;

    this.buildOverlandViaductPiers(pack, roadBuckets, bldgBuckets, sampleTerrainY);

    scene.add(this.root);
    this.disposables.push(
      masonryGeom,
      masonryTex,
      masonryMat,
      copingGeom,
      copingMat,
      barrierGeom,
    );
    return { colliderMesh: this.colliderMesh, occluderMesh: this.wallMesh, copingSegments };
  }

  /** 为全城非跨江主桥的陆上高架与滨江立交匝道补齐等距混凝土 T 型落地桥墩（全宽盖梁 + 柱身双向避让车行道与建筑） */
  private buildOverlandViaductPiers(
    pack: RadarPackData,
    roadBuckets: Map<string, IndexedRoad[]>,
    bldgBuckets: Map<string, IndexedBuildingBox[]>,
    sampleTerrainY: (worldX: number, worldZ: number) => number,
  ): void {
    interface PierSpec {
      x: number;
      topY: number;
      botY: number;
      z: number;
      yaw: number;
      capWidth: number;
    }
    const piers: PierSpec[] = [];
    const spacing = 22;

    for (const road of pack.roads) {
      if (
        !road.bridge ||
        road.tier === 3 ||
        road.name.includes('千厮门') ||
        road.name.includes('东水门') ||
        road.name.includes('隧道') ||
        road.pts.length < 2 ||
        isClosedUnnamedPedestrianLoop(road)
      ) {
        continue;
      }
      const deckW = getRoadHalfWidth(road) * 2;
      const nominalCapWidth = Math.max(1.8, Math.min(deckW - 0.65, road.tier === 0 ? 5.2 : 4.0));
      let distAcc = 10;

      for (let i = 0; i < road.pts.length - 1; i += 1) {
        const a = road.pts[i];
        const b = road.pts[i + 1];
        if (Math.abs(a[0]) > WORLD_LIMIT || Math.abs(a[2]) > WORLD_LIMIT) {
          continue;
        }
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.8) {
          continue;
        }
        const yaw = Math.atan2(dx, dz);
        const rx = Math.cos(yaw);
        const rz = -Math.sin(yaw);
        const fx = Math.sin(yaw);
        const fz = Math.cos(yaw);
        let cursor = spacing - distAcc;
        while (cursor <= segLen) {
          const t = cursor / segLen;
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const pz = a[2] + dz * t;
          const terrY = sampleTerrainY(px, pz);
          const clearH = py - terrY;
          if (terrY > pack.waterY + 1.2 && clearH >= 2.5 && clearH <= 42) {
            const topY = py - 1.1;
            const botY = terrY - 1.6;
            // 先校验 1.15m 方形墩柱四角是否侵入下穿道路或建筑体
            let shaftBlocked = false;
            for (const sx of [-0.72, 0, 0.72]) {
              for (const sz of [-0.72, 0, 0.72]) {
                const cx = px + rx * sx + fx * sz;
                const cz = pz + rz * sx + fz * sz;
                if (
                  this.blocksOtherRoad(roadBuckets, road.id, cx, topY, cz, botY, 0.5) ||
                  this.isInsideBuilding(bldgBuckets, cx, cz, 0.85)
                ) {
                  shaftBlocked = true;
                  break;
                }
              }
              if (shaftBlocked) break;
            }

            if (!shaftBlocked) {
              // 逐档尝试全宽盖梁并做全跨度 5 点探测，严禁盖梁两端刺穿相邻并行高架护墙或侵入他路净空
              const capCandidates = [
                nominalCapWidth,
                Math.min(nominalCapWidth, 3.6),
                Math.min(nominalCapWidth, 2.4),
                1.65,
              ];
              let safeCapW = 0;
              for (const candW of capCandidates) {
                const hw = candW * 0.5;
                let capBlocked = false;
                for (const lat of [-hw, -hw * 0.5, 0, hw * 0.5, hw]) {
                  for (const fwd of [-0.75, 0.75]) {
                    const cx = px + rx * lat + fx * fwd;
                    const cz = pz + rz * lat + fz * fwd;
                    if (
                      this.blocksOtherRoad(roadBuckets, road.id, cx, topY + 0.35, cz, topY - 0.85, 0.52) ||
                      this.isInsideBuilding(bldgBuckets, cx, cz, 0.55)
                    ) {
                      capBlocked = true;
                      break;
                    }
                  }
                  if (capBlocked) break;
                }
                if (!capBlocked) {
                  safeCapW = candW;
                  break;
                }
              }

              if (safeCapW > 0) {
                piers.push({
                  x: px,
                  topY,
                  botY,
                  z: pz,
                  yaw,
                  capWidth: safeCapW,
                });
              }
            }
          }
          cursor += spacing;
        }
        distAcc = (distAcc + segLen) % spacing;
      }
    }

    if (piers.length === 0) {
      return;
    }

    const shaftGeo = new THREE.BoxGeometry(1.15, 1.0, 1.15);
    const capGeo = new THREE.BoxGeometry(1.0, 0.85, 1.45);
    const pierMat = new THREE.MeshStandardMaterial({
      color: '#88919a',
      roughness: 0.86,
      metalness: 0.06,
    });

    const shaftInst = new THREE.InstancedMesh(shaftGeo, pierMat, piers.length);
    const capInst = new THREE.InstancedMesh(capGeo, pierMat, piers.length);
    shaftInst.castShadow = true;
    shaftInst.receiveShadow = true;
    capInst.receiveShadow = true;
    shaftInst.frustumCulled = false;
    capInst.frustumCulled = false;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < piers.length; i += 1) {
      const p = piers[i];
      const h = Math.max(1.2, p.topY - p.botY);
      dummy.position.set(p.x, p.botY + h * 0.5, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(1, h, 1);
      dummy.updateMatrix();
      shaftInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(p.x, p.topY - 0.15, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(p.capWidth, 1, 1);
      dummy.updateMatrix();
      capInst.setMatrixAt(i, dummy.matrix);
    }

    shaftInst.instanceMatrix.needsUpdate = true;
    capInst.instanceMatrix.needsUpdate = true;
    shaftInst.computeBoundingSphere();
    capInst.computeBoundingSphere();

    this.root.add(shaftInst, capInst);
    this.disposables.push(shaftGeo, capGeo, pierMat);
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }

  private indexAllRoads(
    roads: RadarRoadSegment[],
    roadDenseMap: Map<number, Array<[number, number, number]>>,
    roadEffMap: Map<number, { leftHw: Float32Array; rightHw: Float32Array; hasEndpointTaper: boolean }>,
  ): Map<string, IndexedRoad[]> {
    const buckets = new Map<string, IndexedRoad[]>();
    for (const rd of roads) {
      if (rd.tier === 3 || rd.pts.length < 2 || isClosedUnnamedPedestrianLoop(rd)) {
        continue;
      }
      const pts = roadDenseMap.get(rd.id) ?? rd.pts;
      const eff = roadEffMap.get(rd.id);
      const fallbackHw = getRoadHalfWidth(rd);
      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i];
        const b = pts[i + 1];
        const hw = eff
          ? Math.max(eff.leftHw[i], eff.rightHw[i], eff.leftHw[i + 1], eff.rightHw[i + 1])
          : fallbackHw;
        const item: IndexedRoad = {
          roadId: rd.id,
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          halfW: hw,
        };
        const minCx = Math.floor((Math.min(a[0], b[0]) - hw - 2) / CELL_SIZE);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + hw + 2) / CELL_SIZE);
        const minCz = Math.floor((Math.min(a[2], b[2]) - hw - 2) / CELL_SIZE);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + hw + 2) / CELL_SIZE);
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          for (let cz = minCz; cz <= maxCz; cz += 1) {
            const key = `${cx},${cz}`;
            let list = buckets.get(key);
            if (!list) {
              list = [];
              buckets.set(key, list);
            }
            list.push(item);
          }
        }
      }
    }
    return buckets;
  }

  private indexAllBuildings(
    buildings: readonly RadarBuildingFootprint[],
  ): Map<string, IndexedBuildingBox[]> {
    const buckets = new Map<string, IndexedBuildingBox[]>();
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
      const pad = 2.0;
      const minCx = Math.floor((minX - pad) / CELL_SIZE);
      const maxCx = Math.floor((maxX + pad) / CELL_SIZE);
      const minCz = Math.floor((minZ - pad) / CELL_SIZE);
      const maxCz = Math.floor((maxZ + pad) / CELL_SIZE);
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const key = `${cx},${cz}`;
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

  private isInsideBuilding(
    buckets: Map<string, IndexedBuildingBox[]>,
    x: number,
    z: number,
    margin: number,
  ): boolean {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);
    const list = buckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    const mSq = margin * margin;
    for (const b of list) {
      if (x < b.minX - margin || x > b.maxX + margin || z < b.minZ - margin || z > b.maxZ + margin) {
        continue;
      }
      if (pointInPolyXZ(x, z, b.pts)) {
        return true;
      }
      for (let i = 0; i < b.pts.length; i += 1) {
        const p0 = b.pts[i];
        const p1 = b.pts[(i + 1) % b.pts.length];
        if (distSqToSegXZ(x, z, p0[0], p0[1], p1[0], p1[1]).distSq < mSq) {
          return true;
        }
      }
    }
    return false;
  }

  /** 判断在 (x, topY..botY, z) 砌筑竖墙或桥墩是否会插入其他道路的同层车道、护墙或正下方立体下穿通道 */
  private blocksOtherRoad(
    buckets: Map<string, IndexedRoad[]>,
    selfRoadId: number,
    x: number,
    topY: number,
    z: number,
    botY: number,
    extraPad = 0.35,
    connectedEnds: ReadonlyArray<{ otherId: number; x: number; z: number }> = [],
  ): boolean {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);
    const list = buckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const seg of list) {
      if (seg.roadId === selfRoadId) {
        continue;
      }
      if (
        connectedEnds.length > 0 &&
        connectedEnds.some(
          (ce) => ce.otherId === seg.roadId && Math.hypot(x - ce.x, z - ce.z) < 7.5,
        )
      ) {
        continue;
      }
      const { distSq, t } = distSqToSegXZ(x, z, seg.ax, seg.az, seg.bx, seg.bz);
      const otherY = seg.ay + (seg.by - seg.ay) * t;
      if (otherY < botY - 1.2 || otherY > topY + 2.8) {
        continue;
      }
      // 对下方错层并行道路仅严防侵入其有效行车道内，允许上层山路在紧邻坡坎处砌筑直立挡墙消除悬空路面
      const lim = otherY < topY - 1.8 ? Math.max(0.5, seg.halfW - 0.15) : seg.halfW + extraPad;
      if (distSq < lim * lim) {
        return true;
      }
    }
    return false;
  }

  private pushQuad(
    acc: WallGeoAcc,
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    u0: number,
    u1: number,
    vTop: number,
    vBot1: number,
    vBot0: number,
    prefNx: number,
    prefNy: number,
    prefNz: number,
  ): void {
    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const uz = p1[2] - p0[2];
    const vx = p3[0] - p0[0];
    const vy = p3[1] - p0[1];
    const vz = p3[2] - p0[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;

    const flip = nx * prefNx + ny * prefNy + nz * prefNz < 0;
    if (flip) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }

    const base = acc.positions.length / 3;
    acc.positions.push(
      p0[0], p0[1], p0[2],
      p1[0], p1[1], p1[2],
      p2[0], p2[1], p2[2],
      p3[0], p3[1], p3[2],
    );
    acc.normals.push(
      nx, ny, nz,
      nx, ny, nz,
      nx, ny, nz,
      nx, ny, nz,
    );
    acc.uvs.push(
      u0, vTop,
      u1, vTop,
      u1, vBot1,
      u0, vBot0,
    );
    if (flip) {
      acc.indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    } else {
      acc.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  private finalizeGeom(acc: WallGeoAcc): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(acc.normals, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(acc.uvs, 2));
    g.setIndex(acc.indices);
    g.computeBoundingSphere();
    return g;
  }
}
