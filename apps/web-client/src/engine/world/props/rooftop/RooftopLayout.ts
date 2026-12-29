import * as THREE from 'three';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';

export type BuildingRoofStyle = 'glass_tower' | 'modern_midrise' | 'hillside_block';

/** 单段建筑女儿墙边段几何契约 */
export interface ParapetSegment {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  inX: number;
  inZ: number;
  roofY: number;
  height: number;
  style: BuildingRoofStyle;
}

/** 天台工业设备实例空间姿态 */
export interface RooftopPropPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
}

/** 重庆楼顶镂空发光字与背撑钢架姿态 */
export interface RooftopSignPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  width: number;
  height: number;
  slotIndex: number;
}

/** 全城 414 栋建筑屋顶天台生态完整布局结果 */
export interface RooftopEcologyLayout {
  surveyedBuildings: number;
  parapets: ParapetSegment[];
  waterTanks: RooftopPropPlacement[];
  acUnits: RooftopPropPlacement[];
  penthouses: RooftopPropPlacement[];
  beaconMasts: RooftopPropPlacement[];
  rooftopSigns: RooftopSignPlacement[];
}

function hash01(seed: number): number {
  const n = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function pointInPolygon(x: number, z: number, pts: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    const intersect = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) {
      inside = !inside;
    }
  }
  return inside;
}

function minEdgeDistance(x: number, z: number, pts: Array<[number, number]>): number {
  let minDistSq = Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const [ax, az] = pts[i];
    const [bx, bz] = pts[(i + 1) % pts.length];
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 1e-6) {
      continue;
    }
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lenSq));
    const px = ax + dx * t;
    const pz = az + dz * t;
    const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (dSq < minDistSq) {
      minDistSq = dSq;
    }
  }
  return Math.sqrt(minDistSq);
}

function signedAreaXZ(pts: Array<[number, number]>): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[(i + 1) % pts.length];
    sum += x0 * z1 - x1 * z0;
  }
  return sum * 0.5;
}

function classifyBuildingStyle(meshName: string): BuildingRoofStyle {
  if (meshName.includes('GlassTower')) {
    return 'glass_tower';
  }
  if (meshName.includes('ModernMidrise')) {
    return 'modern_midrise';
  }
  return 'hillside_block';
}

/**
 * 利用预建 BVH 的实景建筑网格毫米级测量 414 栋非地标建筑的真实平顶标高与建筑类型，
 * 生成零悬空、零探出外墙的女儿墙、不锈钢水箱、商用空调外机群、电梯机房、航空障碍灯桅杆与重庆楼顶发光字点位
 */
export function computeRooftopEcologyLayout(
  pack: RadarPackData,
  buildingMeshes: THREE.Mesh[],
): RooftopEcologyLayout {
  const layout: RooftopEcologyLayout = {
    surveyedBuildings: 0,
    parapets: [],
    waterTanks: [],
    acUnits: [],
    penthouses: [],
    beaconMasts: [],
    rooftopSigns: [],
  };

  if (buildingMeshes.length === 0) {
    return layout;
  }

  const raycaster = new THREE.Raycaster();
  raycaster.firstHitOnly = true;
  const rayOrigin = new THREE.Vector3();
  const rayDir = new THREE.Vector3(0, -1, 0);
  const tempNormal = new THREE.Vector3();
  const normalMatrices = new Map<THREE.Mesh, THREE.Matrix3>();

  for (const m of buildingMeshes) {
    m.updateMatrixWorld(true);
    normalMatrices.set(m, new THREE.Matrix3().getNormalMatrix(m.matrixWorld));
  }

  const sampleRoof = (
    x: number,
    z: number,
  ): { y: number; style: BuildingRoofStyle } | null => {
    rayOrigin.set(x, 480, z);
    raycaster.set(rayOrigin, rayDir);
    raycaster.far = 540;
    const hits = raycaster.intersectObjects(buildingMeshes, false);
    if (hits.length === 0) {
      return null;
    }
    const hit = hits[0];
    if (!(hit.object instanceof THREE.Mesh) || !hit.face) {
      return null;
    }
    const nm = normalMatrices.get(hit.object);
    if (nm) {
      tempNormal.copy(hit.face.normal).applyMatrix3(nm).normalize();
      if (Math.abs(tempNormal.y) < 0.72) {
        return null;
      }
    }
    return {
      y: hit.point.y,
      style: classifyBuildingStyle(hit.object.name),
    };
  };

  // 重庆核心楼顶发光字优先落点片区（解放碑、洪崖洞周边、出生街区、千厮门与江岸天际线）
  const signFocusZones: Array<{ x: number; z: number; radius: number }> = [
    { x: -353, z: 377, radius: 340 },
    { x: -168, z: -173, radius: 320 },
    { x: 54, z: -25, radius: 320 },
    { x: -250, z: 60, radius: 360 },
    { x: 380, z: 260, radius: 300 },
  ];
  const placedSigns: Array<{ x: number; z: number }> = [];
  const maxRooftopSigns = 48;

  for (let bi = 0; bi < pack.buildings.length; bi += 1) {
    const b = pack.buildings[bi];
    if (b.hero || b.pts.length < 3) {
      continue;
    }

    const rawArea = signedAreaXZ(b.pts);
    const area = Math.abs(rawArea);
    if (area < 42) {
      continue;
    }
    // 统一为 (x, z) 平面正向环绕，使每条边左侧固定指向建筑屋顶内部
    const pts = rawArea >= 0 ? b.pts : [...b.pts].reverse();

    // 对多边形内多个候选点做 BVH 屋顶探测，取中位平顶标高消除凹形中庭与邻楼遮挡误判
    const probes: Array<[number, number]> = [[b.cx, b.cz]];
    const n = pts.length;
    const step = Math.max(1, Math.floor(n / 6));
    for (let i = 0; i < n; i += step) {
      const mx = b.cx * 0.55 + pts[i][0] * 0.45;
      const mz = b.cz * 0.55 + pts[i][1] * 0.45;
      probes.push([mx, mz]);
    }
    for (let i = 0; i < n; i += step) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % n];
      const ex = p1[0] - p0[0];
      const ez = p1[1] - p0[1];
      const elen = Math.hypot(ex, ez);
      if (elen > 4) {
        const inX = -ez / elen;
        const inZ = ex / elen;
        probes.push([(p0[0] + p1[0]) * 0.5 + inX * 1.4, (p0[1] + p1[1]) * 0.5 + inZ * 1.4]);
      }
    }

    const hits: Array<{ y: number; style: BuildingRoofStyle }> = [];
    for (const [px, pz] of probes) {
      if (!pointInPolygon(px, pz, pts)) {
        continue;
      }
      const h = sampleRoof(px, pz);
      if (h && h.y > b.y + 2.5) {
        hits.push(h);
      }
    }
    if (hits.length === 0) {
      continue;
    }

    hits.sort((a, c) => a.y - c.y);
    const medianHit = hits[Math.floor(hits.length * 0.5)];
    const roofY = medianHit.y;
    const style = medianHit.style;
    const approxHeight = roofY - (b.y - 5.0);
    layout.surveyedBuildings += 1;

    // 找出建筑最长外边，使天台机房、水箱与空调群严格平行建筑轴线排布
    let longestLen = 0;
    let axisUx = 1;
    let axisUz = 0;
    let bestSignEdge: {
      mx: number;
      mz: number;
      outX: number;
      outZ: number;
      inX: number;
      inZ: number;
      len: number;
    } | null = null;

    const parapetH = style === 'glass_tower' ? 0.92 : style === 'modern_midrise' ? 1.02 : 1.08;

    for (let i = 0; i < n; i += 1) {
      const [x0, z0] = pts[i];
      const [x1, z1] = pts[(i + 1) % n];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const len = Math.hypot(dx, dz);
      if (len < 1.2) {
        continue;
      }
      // rawArea >= 0 (CCW in XZ): 向量 (dx, dz) 左侧 (-dz, dx) 指向多边形内部
      let inX = -dz / len;
      let inZ = dx / len;
      const midX = (x0 + x1) * 0.5;
      const midZ = (z0 + z1) * 0.5;
      if (!pointInPolygon(midX + inX * 0.45, midZ + inZ * 0.45, pts)) {
        inX = -inX;
        inZ = -inZ;
      }

      if (len > longestLen) {
        longestLen = len;
        axisUx = dx / len;
        axisUz = dz / len;
      }

      // 校验边内侧实测屋顶标高与本栋一致，杜绝女儿墙跨越相邻错层体块或悬空
      const edgeRoof = sampleRoof(midX + inX * 0.35, midZ + inZ * 0.35);
      if (edgeRoof && Math.abs(edgeRoof.y - roofY) <= 0.38) {
        layout.parapets.push({
          x0,
          z0,
          x1,
          z1,
          inX,
          inZ,
          roofY,
          height: parapetH,
          style,
        });

        if (len >= 15.5 && (!bestSignEdge || len > bestSignEdge.len)) {
          bestSignEdge = {
            mx: midX,
            mz: midZ,
            outX: -inX,
            outZ: -inZ,
            inX,
            inZ,
            len,
          };
        }
      }
    }

    const axisVx = -axisUz;
    const axisVz = axisUx;
    const alignYaw = Math.atan2(axisUx, axisUz);

    const roofOccupied: Array<{ x: number; z: number; r: number }> = [];
    const canPlaceProp = (wx: number, wz: number, radius: number): boolean => {
      if (!pointInPolygon(wx, wz, pts)) {
        return false;
      }
      if (minEdgeDistance(wx, wz, pts) < radius + 0.68) {
        return false;
      }
      for (const occ of roofOccupied) {
        const minSep = occ.r + radius + 0.75;
        const dx = wx - occ.x;
        const dz = wz - occ.z;
        if (dx * dx + dz * dz < minSep * minSep) {
          return false;
        }
      }
      const centerHit = sampleRoof(wx, wz);
      if (!centerHit || Math.abs(centerHit.y - roofY) > 0.22) {
        return false;
      }
      // 抽检四个角点确保完整落地不悬空
      const offsets: Array<[number, number]> = [
        [radius * 0.75, 0],
        [-radius * 0.75, 0],
        [0, radius * 0.75],
        [0, -radius * 0.75],
      ];
      for (const [ox, oz] of offsets) {
        const cornerHit = sampleRoof(wx + ox, wz + oz);
        if (!cornerHit || Math.abs(cornerHit.y - roofY) > 0.25) {
          return false;
        }
      }
      return true;
    };

    const tryCommitProp = (
      list: RooftopPropPlacement[],
      wx: number,
      wz: number,
      yaw: number,
      scale: number,
      radius: number,
    ): boolean => {
      if (!canPlaceProp(wx, wz, radius)) {
        return false;
      }
      roofOccupied.push({ x: wx, z: wz, r: radius });
      list.push({ x: wx, y: roofY, z: wz, yaw, scale });
      return true;
    };

    // 围绕质心沿主轴构造网格候选槽位，有序安放电梯机房、储水箱、空调机组与摩天航空桅杆
    const s0 = hash01(bi * 1.37 + 0.41);
    const s1 = hash01(bi * 2.91 + 7.13);
    const s2 = hash01(bi * 5.03 + 19.7);

    // 面积达标的建筑放置 1 座出屋面电梯机房
    if (area >= 135) {
      const pentScale = style === 'glass_tower' ? 1.15 : 0.92 + s0 * 0.22;
      const pentRad = 2.85 * pentScale;
      const pentOffsets: Array<[number, number]> = [
        [0, 0],
        [2.5, 0],
        [-2.5, 0],
        [0, 2.5],
        [0, -2.5],
      ];
      for (const [du, dv] of pentOffsets) {
        const px = b.cx + axisUx * du + axisVx * dv;
        const pz = b.cz + axisUz * du + axisVz * dv;
        if (tryCommitProp(layout.penthouses, px, pz, alignYaw, pentScale, pentRad)) {
          break;
        }
      }
    }

    // 超高层玻璃塔楼顶部架设 1~2 根航空障碍红闪天线桅杆，点亮渝中半岛摩天天际线
    if ((style === 'glass_tower' || approxHeight >= 44) && area >= 160) {
      const mastOffsets: Array<[number, number]> = [
        [5.2, 3.6],
        [-5.2, -3.6],
        [3.4, -4.2],
        [-3.4, 4.2],
        [0, 4.8],
        [0, -4.8],
      ];
      let placedMasts = 0;
      const targetMasts = approxHeight >= 68 ? 2 : 1;
      for (const [du, dv] of mastOffsets) {
        if (placedMasts >= targetMasts) {
          break;
        }
        const mx = b.cx + axisUx * du + axisVx * dv;
        const mz = b.cz + axisUz * du + axisVz * dv;
        if (tryCommitProp(layout.beaconMasts, mx, mz, alignYaw, 1.0 + s1 * 0.28, 0.95)) {
          placedMasts += 1;
        }
      }
    }

    // 居民楼与中高层配置重庆标志性不锈钢卧式储水箱
    const targetTanks =
      style === 'glass_tower' ? (s1 > 0.65 ? 1 : 0) : area >= 280 ? 2 : 1;
    let placedTanks = 0;
    const tankSlots: Array<[number, number]> = [
      [-5.2, 2.8],
      [-5.2, -2.8],
      [5.2, 2.8],
      [5.2, -2.8],
      [0, 5.2],
      [0, -5.2],
      [-2.6, 2.2],
      [2.6, -2.2],
    ];
    for (let ti = 0; ti < tankSlots.length && placedTanks < targetTanks; ti += 1) {
      const [du, dv] = tankSlots[(ti + Math.floor(s2 * 4)) % tankSlots.length];
      const tx = b.cx + axisUx * du + axisVx * dv;
      const tz = b.cz + axisUz * du + axisVz * dv;
      const tScale = 0.88 + hash01(bi * 7.3 + ti) * 0.24;
      if (tryCommitProp(layout.waterTanks, tx, tz, alignYaw, tScale, 1.45 * tScale)) {
        placedTanks += 1;
      }
    }

    // 成排规整布置商用中央空调外机群
    const targetAc = area >= 360 ? 4 : area >= 180 ? 3 : 2;
    let placedAc = 0;
    const acRows: Array<[number, number]> = [
      [4.4, -3.2],
      [4.4, 0.0],
      [4.4, 3.2],
      [-4.4, -3.2],
      [-4.4, 0.0],
      [-4.4, 3.2],
      [1.8, 4.4],
      [-1.8, 4.4],
      [1.8, -4.4],
      [-1.8, -4.4],
      [0.0, 2.2],
      [0.0, -2.2],
    ];
    for (let ai = 0; ai < acRows.length && placedAc < targetAc; ai += 1) {
      const [du, dv] = acRows[(ai + Math.floor(s0 * 5)) % acRows.length];
      const ax = b.cx + axisUx * du + axisVx * dv;
      const az = b.cz + axisUz * du + axisVz * dv;
      const aScale = 0.9 + hash01(bi * 11.1 + ai) * 0.22;
      if (tryCommitProp(layout.acUnits, ax, az, alignYaw + Math.PI * 0.5, aScale, 1.35 * aScale)) {
        placedAc += 1;
      }
    }

    // 在核心商圈与江岸醒目高楼的长边顶缘立起重庆楼顶镂空发光大字
    if (
      bestSignEdge &&
      layout.rooftopSigns.length < maxRooftopSigns &&
      approxHeight >= 18 &&
      bestSignEdge.len >= 15.5
    ) {
      const inFocus = signFocusZones.some((z) => {
        const dx = b.cx - z.x;
        const dz = b.cz - z.z;
        return dx * dx + dz * dz <= z.radius * z.radius;
      });
      const spacedOk = placedSigns.every(
        (ps) => Math.hypot(bestSignEdge.mx - ps.x, bestSignEdge.mz - ps.z) >= 44,
      );
      if (inFocus && spacedOk && hash01(bi * 3.71 + 1.9) > 0.28) {
        const signW = Math.min(20.5, Math.max(12.0, bestSignEdge.len * 0.64));
        const signH = signW * 0.235;
        const sx = bestSignEdge.mx + bestSignEdge.inX * 0.92;
        const sz = bestSignEdge.mz + bestSignEdge.inZ * 0.92;
        const leftCheck = sampleRoof(
          sx - bestSignEdge.outZ * signW * 0.42,
          sz + bestSignEdge.outX * signW * 0.42,
        );
        const rightCheck = sampleRoof(
          sx + bestSignEdge.outZ * signW * 0.42,
          sz - bestSignEdge.outX * signW * 0.42,
        );
        if (
          leftCheck &&
          rightCheck &&
          Math.abs(leftCheck.y - roofY) <= 0.35 &&
          Math.abs(rightCheck.y - roofY) <= 0.35
        ) {
          layout.rooftopSigns.push({
            x: sx,
            y: roofY + parapetH + 0.35,
            z: sz,
            yaw: Math.atan2(bestSignEdge.outX, bestSignEdge.outZ),
            width: signW,
            height: signH,
            slotIndex: layout.rooftopSigns.length % 16,
          });
          placedSigns.push({ x: sx, z: sz });
        }
      }
    }
  }

  return layout;
}
