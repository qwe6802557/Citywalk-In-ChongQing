import * as THREE from 'three';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import type { LightingPreset } from '@/game/types';

/** 单块发光中文招牌的世界空间挂载姿态契约 */
export interface SignPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  width: number;
  height: number;
  depth: number;
  slotIndex: number;
  doubleSided: boolean;
}

interface SignDesignSpec {
  orientation: 'horizontal' | 'vertical';
  mainText: string;
  subText: string;
  bgTop: string;
  bgBottom: string;
  borderColor: string;
  textColor: string;
  accentColor: string;
  badgeText?: string;
}

interface AtlasUvRect {
  uMin: number;
  uMax: number;
  vBot: number;
  vTop: number;
}

interface MeshBuffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

const ATLAS_SIZE = 2048;
const HORIZ_COLS = 4;
const HORIZ_ROWS = 4;
const HORIZ_CELL_W = ATLAS_SIZE / HORIZ_COLS;
const HORIZ_CELL_H = 340;
const VERT_COLS = 8;
const VERT_CELL_W = ATLAS_SIZE / VERT_COLS;
const VERT_TOP_Y = HORIZ_ROWS * HORIZ_CELL_H;
const VERT_CELL_H = ATLAS_SIZE - VERT_TOP_Y;

/** 24 组重庆本土招牌视觉定义（0-15 横幅灯箱与轨道规范站牌，16-23 竖排外挑灯招） */
const SIGN_CATALOG: readonly SignDesignSpec[] = [
  // 0-7: 洪崖洞与巴渝风貌地标招牌（朱红、鎏金、墨青传统色调）
  {
    orientation: 'horizontal',
    mainText: '洪崖洞民俗风貌区',
    subText: 'HONGYADONG · 巴渝十一层吊脚楼',
    bgTop: '#6b1414',
    bgBottom: '#3e0a0a',
    borderColor: '#f6c25b',
    textColor: '#ffe8a8',
    accentColor: '#e04f35',
  },
  {
    orientation: 'horizontal',
    mainText: '巴渝老火锅',
    subText: '传统牛油九宫格 · 鲜毛肚',
    bgTop: '#7d1614',
    bgBottom: '#460b0a',
    borderColor: '#ffb84d',
    textColor: '#fff0c4',
    accentColor: '#f59e0b',
  },
  {
    orientation: 'horizontal',
    mainText: '山城老茶馆',
    subText: '盖碗清茶 · 巴渝川剧变脸',
    bgTop: '#163038',
    bgBottom: '#0d1e24',
    borderColor: '#e6b85c',
    textColor: '#fae5b0',
    accentColor: '#d97706',
  },
  {
    orientation: 'horizontal',
    mainText: '重庆老灶火锅',
    subText: 'CHONGQING HOTPOT · 地道麻辣',
    bgTop: '#8c1d18',
    bgBottom: '#520f0d',
    borderColor: '#ffd27d',
    textColor: '#ffffff',
    accentColor: '#fbbf24',
  },
  {
    orientation: 'horizontal',
    mainText: '两江夜游码头',
    subText: '嘉陵江 · 长江交汇观光渡轮',
    bgTop: '#102944',
    bgBottom: '#0a192c',
    borderColor: '#f5b856',
    textColor: '#f8fafc',
    accentColor: '#38bdf8',
  },
  {
    orientation: 'horizontal',
    mainText: '纸盐河酒肆',
    subText: '地道江湖菜 · 山城老酒',
    bgTop: '#3c2116',
    bgBottom: '#22120b',
    borderColor: '#e8a84a',
    textColor: '#fce4ae',
    accentColor: '#dc3f2d',
  },
  {
    orientation: 'horizontal',
    mainText: '老重庆小面',
    subText: '豌杂面 · 秘制红烧牛肉面',
    bgTop: '#b45309',
    bgBottom: '#78350f',
    borderColor: '#fde68a',
    textColor: '#fffbeb',
    accentColor: '#ef4444',
  },
  {
    orientation: 'horizontal',
    mainText: '吊脚楼民俗集市',
    subText: '重庆手作 · 渝中非遗风物',
    bgTop: '#5c1816',
    bgBottom: '#330d0c',
    borderColor: '#f2b857',
    textColor: '#ffedc2',
    accentColor: '#ea580c',
  },
  // 8-9: 重庆轨道交通 2 号线李子坝穿楼站规范灯箱
  {
    orientation: 'horizontal',
    mainText: '轨道交通2号线 · 李子坝站',
    subText: 'CRT LINE 2 · LIZIBA STATION',
    bgTop: '#0d7a52',
    bgBottom: '#08573a',
    borderColor: '#a7f3d0',
    textColor: '#ffffff',
    accentColor: '#34d399',
    badgeText: '2',
  },
  {
    orientation: 'horizontal',
    mainText: '轻轨穿楼观景平台',
    subText: 'MONORAIL VIEWING DECK · 入口',
    bgTop: '#142438',
    bgBottom: '#0c1624',
    borderColor: '#34d399',
    textColor: '#f1f5f9',
    accentColor: '#f59e0b',
  },
  // 10-15: 解放碑核心商圈与渝中临街现代商招
  {
    orientation: 'horizontal',
    mainText: '解放碑步行街',
    subText: 'JIEFANGBEI CBD · 重庆母城中心',
    bgTop: '#162640',
    bgBottom: '#0c1628',
    borderColor: '#f5b856',
    textColor: '#fff6de',
    accentColor: '#f59e0b',
  },
  {
    orientation: 'horizontal',
    mainText: '八一好吃街',
    subText: '酸辣粉 · 山城小汤圆 · 烤脑花',
    bgTop: '#8f1f18',
    bgBottom: '#57110d',
    borderColor: '#fcd34d',
    textColor: '#fff8e1',
    accentColor: '#f97316',
  },
  {
    orientation: 'horizontal',
    mainText: '渝中老字号火锅',
    subText: '鲜切吊龙 · 现炸酥肉 · 冰汤圆',
    bgTop: '#6e1414',
    bgBottom: '#3c0909',
    borderColor: '#fbbf24',
    textColor: '#fef3c7',
    accentColor: '#ef4444',
  },
  {
    orientation: 'horizontal',
    mainText: '山城冰粉凉虾',
    subText: '手工红糖冰粉 · 传统酸辣粉',
    bgTop: '#134e4a',
    bgBottom: '#0c3330',
    borderColor: '#99f6e4',
    textColor: '#f0fdfa',
    accentColor: '#f59e0b',
  },
  {
    orientation: 'horizontal',
    mainText: '解放碑百货',
    subText: 'CHONGQING TIMES PLAZA',
    bgTop: '#1e293b',
    bgBottom: '#0f172a',
    borderColor: '#f59e0b',
    textColor: '#f8fafc',
    accentColor: '#fbbf24',
  },
  {
    orientation: 'horizontal',
    mainText: '雾都书店 · 茶咖',
    subText: 'MOUNTAIN CITY BOOKS & COFFEE',
    bgTop: '#26221e',
    bgBottom: '#161310',
    borderColor: '#e5b869',
    textColor: '#fef3c7',
    accentColor: '#d97706',
  },
  // 16-23: 竖排外挑灯牌（重庆 8D 街头经典垂直店招）
  {
    orientation: 'vertical',
    mainText: '老火锅',
    subText: '九宫格',
    bgTop: '#851814',
    bgBottom: '#4a0c0a',
    borderColor: '#f8c35c',
    textColor: '#ffefc7',
    accentColor: '#f59e0b',
  },
  {
    orientation: 'vertical',
    mainText: '重庆小面',
    subText: '豌杂',
    bgTop: '#b85c0b',
    bgBottom: '#78350f',
    borderColor: '#fde68a',
    textColor: '#fffbeb',
    accentColor: '#dc2626',
  },
  {
    orientation: 'vertical',
    mainText: '山城茶馆',
    subText: '盖碗茶',
    bgTop: '#16353e',
    bgBottom: '#0c1e24',
    borderColor: '#eab65c',
    textColor: '#fce7b2',
    accentColor: '#d97706',
  },
  {
    orientation: 'vertical',
    mainText: '江湖菜',
    subText: '辣子鸡',
    bgTop: '#7a1c17',
    bgBottom: '#470e0b',
    borderColor: '#fcd34d',
    textColor: '#ffffff',
    accentColor: '#f97316',
  },
  {
    orientation: 'vertical',
    mainText: '洪崖洞',
    subText: '民俗街',
    bgTop: '#6b1212',
    bgBottom: '#390909',
    borderColor: '#f5be58',
    textColor: '#ffe7a6',
    accentColor: '#dc3f2d',
  },
  {
    orientation: 'vertical',
    mainText: '酸辣粉',
    subText: '老味道',
    bgTop: '#144943',
    bgBottom: '#0a2b27',
    borderColor: '#a7f3d0',
    textColor: '#fef9c3',
    accentColor: '#f59e0b',
  },
  {
    orientation: 'vertical',
    mainText: '老灶毛肚',
    subText: '渝味',
    bgTop: '#7c1714',
    bgBottom: '#420a09',
    borderColor: '#fbbf24',
    textColor: '#fff3d1',
    accentColor: '#ef4444',
  },
  {
    orientation: 'vertical',
    mainText: '两江夜宵',
    subText: '烧烤',
    bgTop: '#152740',
    bgBottom: '#0c1829',
    borderColor: '#f59e0b',
    textColor: '#ffedd5',
    accentColor: '#fb923c',
  },
];

function computeSlotUvRect(slotIndex: number): AtlasUvRect {
  const pad = 3 / ATLAS_SIZE;
  if (slotIndex < 16) {
    const col = slotIndex % HORIZ_COLS;
    const row = Math.floor(slotIndex / HORIZ_COLS);
    const x0 = col * HORIZ_CELL_W;
    const y0 = row * HORIZ_CELL_H;
    return {
      uMin: x0 / ATLAS_SIZE + pad,
      uMax: (x0 + HORIZ_CELL_W) / ATLAS_SIZE - pad,
      vTop: 1 - y0 / ATLAS_SIZE - pad,
      vBot: 1 - (y0 + HORIZ_CELL_H) / ATLAS_SIZE + pad,
    };
  }
  const vIdx = slotIndex - 16;
  const x0 = vIdx * VERT_CELL_W;
  const y0 = VERT_TOP_Y;
  return {
    uMin: x0 / ATLAS_SIZE + pad,
    uMax: (x0 + VERT_CELL_W) / ATLAS_SIZE - pad,
    vTop: 1 - y0 / ATLAS_SIZE - pad,
    vBot: 1 - (y0 + VERT_CELL_H) / ATLAS_SIZE + pad,
  };
}

function deterministicPick(seed: number, length: number): number {
  const n = Math.sin(seed * 91.3458) * 47453.5453;
  const frac = n - Math.floor(n);
  return Math.floor(frac * length) % length;
}

/** 构造精准对齐洪崖洞、李子坝穿楼站与解放碑核心商圈的地标及临街招牌点位（纯数据计算） */
export function computeChongqingSignageLayout(pack: RadarPackData): SignPlacement[] {
  const signs: SignPlacement[] = [];

  // 洪崖洞 11 层吊脚楼临江面精准招牌（严格对齐 sculpt_yuzhong_landmarks.py 坐标系）
  const hydOriginX = -168.0;
  const hydOriginZ = -173.0;
  const hydAng = (20 * Math.PI) / 180;
  const hydUx = Math.cos(hydAng);
  const hydUz = -Math.sin(hydAng);
  const hydVx = -Math.sin(hydAng);
  const hydVz = -Math.cos(hydAng);
  const hydFrontYaw = Math.atan2(hydVx, hydVz);
  const hydBladeYaw = Math.atan2(hydUx, hydUz);

  const pushHydSign = (
    u: number,
    v: number,
    y: number,
    width: number,
    height: number,
    slotIndex: number,
    blade = false,
  ): void => {
    signs.push({
      x: hydOriginX + u * hydUx + v * hydVx,
      y,
      z: hydOriginZ + u * hydUz + v * hydVz,
      yaw: blade ? hydBladeYaw : hydFrontYaw,
      width,
      height,
      depth: blade ? 0.28 : 0.34,
      slotIndex,
      doubleSided: blade,
    });
  };

  // 洪崖洞 5F-8F 临江悬挑吊脚楼精装招牌（严格对齐 sculpt_yuzhong_landmarks.py 5F/8F 悬挑护栏外缘，避开滨江路 18m 挡墙遮挡）
  pushHydSign(0, 29.35, 22.0, 15.0, 3.4, 0);
  pushHydSign(-35.5, 26.15, 21.6, 9.2, 2.5, 1);
  pushHydSign(36.0, 25.95, 21.6, 9.2, 2.5, 2);
  pushHydSign(-68.0, 23.95, 21.6, 8.6, 2.4, 4);
  pushHydSign(69.0, 27.55, 21.6, 8.6, 2.4, 5);

  pushHydSign(0, 22.55, 30.8, 10.6, 2.7, 3);
  pushHydSign(-35.5, 19.35, 30.5, 8.2, 2.2, 6);
  pushHydSign(36.0, 19.15, 30.5, 8.2, 2.2, 7);

  // 洪崖洞 5F-6F 组团两侧双面外挑竖排酒招
  pushHydSign(-18.5, 29.8, 24.8, 2.0, 5.4, 20, true);
  pushHydSign(18.5, 29.8, 24.8, 2.0, 5.4, 16, true);
  pushHydSign(-50.5, 26.5, 24.2, 1.9, 5.0, 18, true);
  pushHydSign(51.5, 26.5, 24.2, 1.9, 5.0, 19, true);

  // 李子坝轻轨穿楼大楼站厅与观景台规范灯箱（对齐 stationCenter = [-328, 35, -136.5]）
  const lzbOriginX = -328.0;
  const lzbOriginZ = -136.5;
  const lzbAng = (1.12 * Math.PI) / 180;
  const lzbUx = Math.cos(lzbAng);
  const lzbUz = -Math.sin(lzbAng);
  const lzbVx = -Math.sin(lzbAng);
  const lzbVz = -Math.cos(lzbAng);
  const lzbFrontYaw = Math.atan2(lzbVx, lzbVz);
  const lzbBladeYaw = Math.atan2(lzbUx, lzbUz);

  const pushLzbSign = (
    u: number,
    v: number,
    y: number,
    width: number,
    height: number,
    slotIndex: number,
    blade = false,
  ): void => {
    signs.push({
      x: lzbOriginX + u * lzbUx + v * lzbVx,
      y,
      z: lzbOriginZ + u * lzbUz + v * lzbVz,
      yaw: blade ? lzbBladeYaw : lzbFrontYaw,
      width,
      height,
      depth: blade ? 0.28 : 0.36,
      slotIndex,
      doubleSided: blade,
    });
  };

  pushLzbSign(0, 10.75, 31.8, 14.8, 2.8, 8);
  pushLzbSign(0, 10.72, 22.4, 10.4, 2.4, 9);
  pushLzbSign(18, 10.7, 22.4, 7.6, 2.1, 6);
  pushLzbSign(-18, 10.7, 22.4, 7.6, 2.1, 2);
  pushLzbSign(-25, 11.4, 25.2, 1.8, 4.8, 17, true);
  pushLzbSign(25, 11.4, 25.2, 1.8, 4.8, 21, true);

  // 构建临街道路快查表，供解放碑及渝中商圈建筑自动匹配临街立面
  const streetPts: Array<{ x: number; y: number; z: number; tier: number }> = [];
  for (const road of pack.roads) {
    if (road.bridge || road.tier === 3) {
      continue;
    }
    for (const p of road.pts) {
      streetPts.push({ x: p[0], y: p[1], z: p[2], tier: road.tier });
    }
  }

  const commercialHubs: Array<{ x: number; z: number; radius: number }> = [
    { x: -353, z: 377, radius: 245 }, // 解放碑步行街核心商圈
    { x: -310, z: 120, radius: 210 }, // 国泰艺术中心与 WFC 商圈
    { x: -168, z: -173, radius: 195 }, // 沧白路与洪崖洞周边老街
    { x: 54, z: -25, radius: 170 }, // 初始出生街区与棉花街沿线
  ];

  const horizPool = [10, 11, 12, 13, 14, 15, 1, 2, 3, 6];
  const vertPool = [16, 17, 18, 19, 21, 22, 23];
  const placedCells = new Set<string>();
  const spacingCell = 15;
  const maxTotalSigns = 128;

  for (let bi = 0; bi < pack.buildings.length && signs.length < maxTotalSigns; bi += 1) {
    const b = pack.buildings[bi];
    if (b.hero || b.pts.length < 3) {
      continue;
    }

    let inCommercialArea = false;
    for (const hub of commercialHubs) {
      const dx = b.cx - hub.x;
      const dz = b.cz - hub.z;
      if (dx * dx + dz * dz <= hub.radius * hub.radius) {
        inCommercialArea = true;
        break;
      }
    }
    if (!inCommercialArea) {
      continue;
    }

    // 寻找面对临街道路且长度适中的最优外墙边
    let bestEdge: {
      mx: number;
      mz: number;
      nx: number;
      nz: number;
      tx: number;
      tz: number;
      edgeLen: number;
      roadY: number;
      score: number;
    } | null = null;

    for (let i = 0; i < b.pts.length; i += 1) {
      const p0 = b.pts[i];
      const p1 = b.pts[(i + 1) % b.pts.length];
      const ex = p1[0] - p0[0];
      const ez = p1[1] - p0[1];
      const edgeLen = Math.hypot(ex, ez);
      if (edgeLen < 7.5 || edgeLen > 52) {
        continue;
      }
      const tx = ex / edgeLen;
      const tz = ez / edgeLen;
      const mx = (p0[0] + p1[0]) * 0.5;
      const mz = (p0[1] + p1[1]) * 0.5;

      // 保证法线严格指向建筑质心外侧
      let nx = -tz;
      let nz = tx;
      if (nx * (mx - b.cx) + nz * (mz - b.cz) < 0) {
        nx = -nx;
        nz = -nz;
      }

      const probeX = mx + nx * 9.5;
      const probeZ = mz + nz * 9.5;
      let nearestDistSq = 18 * 18;
      let nearestRoadY = 0;
      let found = false;

      for (let si = 0; si < streetPts.length; si += 1) {
        const sp = streetPts[si];
        const dx = sp.x - probeX;
        const dz = sp.z - probeZ;
        const dSq = dx * dx + dz * dz;
        if (dSq < nearestDistSq) {
          nearestDistSq = dSq;
          nearestRoadY = sp.y;
          found = true;
        }
      }

      if (!found) {
        continue;
      }

      // b.y 在预处理数据中代表建筑基底高程 + 5.0m，校验建筑与邻近道路处于同一街道高差层级
      const bldgBaseY = b.y - 5.0;
      if (Math.abs(bldgBaseY - nearestRoadY) > 12.0) {
        continue;
      }

      const score = edgeLen - Math.sqrt(nearestDistSq) * 0.8;
      if (!bestEdge || score > bestEdge.score) {
        bestEdge = {
          mx,
          mz,
          nx,
          nz,
          tx,
          tz,
          edgeLen,
          roadY: Math.max(nearestRoadY, bldgBaseY),
          score,
        };
      }
    }

    if (!bestEdge) {
      continue;
    }

    const cellKey = `${Math.floor(bestEdge.mx / spacingCell)},${Math.floor(bestEdge.mz / spacingCell)}`;
    if (placedCells.has(cellKey)) {
      continue;
    }
    placedCells.add(cellKey);

    const isVerticalBlade = deterministicPick(bi * 1.37 + bestEdge.mx, 10) < 4;

    if (isVerticalBlade) {
      const signH = 4.6 + deterministicPick(bi * 5.7, 5) * 0.28;
      const signW = signH * 0.36;
      const mountY = bestEdge.roadY + 8.2;
      const slotIndex = vertPool[deterministicPick(bi * 3.11 + bestEdge.mz, vertPool.length)];
      signs.push({
        x: bestEdge.mx + bestEdge.nx * (signW * 0.5 + 0.55),
        y: mountY,
        z: bestEdge.mz + bestEdge.nz * (signW * 0.5 + 0.55),
        yaw: Math.atan2(bestEdge.tx, bestEdge.tz),
        width: signW,
        height: signH,
        depth: 0.26,
        slotIndex,
        doubleSided: true,
      });
    } else {
      const signW = Math.min(9.5, Math.max(5.2, bestEdge.edgeLen * 0.48));
      const signH = signW * 0.3;
      const mountY = bestEdge.roadY + 4.9;
      const slotIndex = horizPool[deterministicPick(bi * 2.19 + bestEdge.mx, horizPool.length)];
      signs.push({
        x: bestEdge.mx + bestEdge.nx * 0.42,
        y: mountY,
        z: bestEdge.mz + bestEdge.nz * 0.42,
        yaw: Math.atan2(bestEdge.nx, bestEdge.nz),
        width: signW,
        height: signH,
        depth: 0.32,
        slotIndex,
        doubleSided: false,
      });
    }
  }

  return signs;
}

function paintHorizontalSignCell(
  ctx: CanvasRenderingContext2D,
  spec: SignDesignSpec,
  x0: number,
  y0: number,
  w: number,
  h: number,
): void {
  const pad = 12;
  const rx = x0 + pad;
  const ry = y0 + pad;
  const rw = w - pad * 2;
  const rh = h - pad * 2;

  const grad = ctx.createLinearGradient(rx, ry, rx, ry + rh);
  grad.addColorStop(0, spec.bgTop);
  grad.addColorStop(1, spec.bgBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(rx, ry, rw, rh);

  // 外层发光细边框与内层精装双线框
  ctx.strokeStyle = spec.borderColor;
  ctx.lineWidth = 7;
  ctx.strokeRect(rx + 6, ry + 6, rw - 12, rh - 12);

  ctx.strokeStyle = spec.accentColor;
  ctx.lineWidth = 2.5;
  ctx.strokeRect(rx + 18, ry + 18, rw - 36, rh - 36);

  // CRT 轨道 2 号线规范圆形线路标识徽章
  let textCenterX = rx + rw * 0.5;
  if (spec.badgeText) {
    const bx = rx + 62;
    const by = ry + rh * 0.45;
    ctx.beginPath();
    ctx.arc(bx, by, 32, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.fillStyle = '#08573a';
    ctx.font = '800 42px "Plus Jakarta Sans", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(spec.badgeText, bx, by + 2);
    textCenterX = rx + rw * 0.55;
  }

  const charCount = spec.mainText.length;
  const mainFontSize = charCount >= 11 ? 42 : charCount >= 8 ? 50 : 62;
  ctx.font = `800 ${mainFontSize}px "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  ctx.save();
  ctx.shadowColor = spec.borderColor;
  ctx.shadowBlur = 14;
  ctx.fillStyle = spec.textColor;
  ctx.fillText(spec.mainText, textCenterX, ry + rh * 0.43, rw - (spec.badgeText ? 128 : 54));
  ctx.restore();

  // 底部分隔线与副标题说明
  ctx.fillStyle = spec.borderColor;
  ctx.globalAlpha = 0.55;
  ctx.fillRect(rx + 48, ry + rh * 0.68, rw - 96, 2);
  ctx.globalAlpha = 1.0;

  ctx.font = '600 22px "Plus Jakarta Sans", "Noto Sans SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = spec.borderColor;
  ctx.fillText(spec.subText, textCenterX, ry + rh * 0.81, rw - 64);
}

function paintVerticalSignCell(
  ctx: CanvasRenderingContext2D,
  spec: SignDesignSpec,
  x0: number,
  y0: number,
  w: number,
  h: number,
): void {
  const pad = 10;
  const rx = x0 + pad;
  const ry = y0 + pad;
  const rw = w - pad * 2;
  const rh = h - pad * 2;

  const grad = ctx.createLinearGradient(rx, ry, rx + rw, ry + rh);
  grad.addColorStop(0, spec.bgTop);
  grad.addColorStop(1, spec.bgBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(rx, ry, rw, rh);

  ctx.strokeStyle = spec.borderColor;
  ctx.lineWidth = 7;
  ctx.strokeRect(rx + 6, ry + 6, rw - 12, rh - 12);

  ctx.strokeStyle = spec.accentColor;
  ctx.lineWidth = 2.5;
  ctx.strokeRect(rx + 18, ry + 18, rw - 36, rh - 36);

  // 竖排大字逐字居中排布
  const chars = Array.from(spec.mainText);
  const topSpace = ry + 68;
  const usableH = rh - 185;
  const stepY = usableH / Math.max(1, chars.length);
  const fontSize = chars.length >= 4 ? 86 : 104;

  ctx.font = `800 ${fontSize}px "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  ctx.save();
  ctx.shadowColor = spec.borderColor;
  ctx.shadowBlur = 16;
  ctx.fillStyle = spec.textColor;
  for (let i = 0; i < chars.length; i += 1) {
    ctx.fillText(chars[i], rx + rw * 0.5, topSpace + (i + 0.5) * stepY);
  }
  ctx.restore();

  // 底部印章/小标牌装饰
  const badgeW = rw - 54;
  const badgeH = 54;
  const badgeX = rx + 27;
  const badgeY = ry + rh - 96;
  ctx.fillStyle = spec.accentColor;
  ctx.fillRect(badgeX, badgeY, badgeW, badgeH);
  ctx.font = '700 30px "Noto Sans SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = '#fffbeb';
  ctx.fillText(spec.subText, rx + rw * 0.5, badgeY + badgeH * 0.5 + 1);
}

function buildSignageAtlasTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = ATLAS_SIZE;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#11161f';
  ctx.fillRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);

  for (let i = 0; i < SIGN_CATALOG.length; i += 1) {
    const spec = SIGN_CATALOG[i];
    if (i < 16) {
      const col = i % HORIZ_COLS;
      const row = Math.floor(i / HORIZ_COLS);
      paintHorizontalSignCell(
        ctx,
        spec,
        col * HORIZ_CELL_W,
        row * HORIZ_CELL_H,
        HORIZ_CELL_W,
        HORIZ_CELL_H,
      );
    } else {
      const vIdx = i - 16;
      paintVerticalSignCell(
        ctx,
        spec,
        vIdx * VERT_CELL_W,
        VERT_TOP_Y,
        VERT_CELL_W,
        VERT_CELL_H,
      );
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function appendTransformedQuad(
  buf: MeshBuffers,
  cornersLocal: Array<[number, number, number]>,
  normalLocal: [number, number, number],
  uvs: Array<[number, number]>,
  sign: SignPlacement,
): void {
  const cosY = Math.cos(sign.yaw);
  const sinY = Math.sin(sign.yaw);
  const baseIdx = buf.positions.length / 3;

  const wnx = normalLocal[0] * cosY + normalLocal[2] * sinY;
  const wny = normalLocal[1];
  const wnz = -normalLocal[0] * sinY + normalLocal[2] * cosY;

  for (let i = 0; i < 4; i += 1) {
    const [lx, ly, lz] = cornersLocal[i];
    const wx = sign.x + lx * cosY + lz * sinY;
    const wy = sign.y + ly;
    const wz = sign.z - lx * sinY + lz * cosY;
    buf.positions.push(wx, wy, wz);
    buf.normals.push(wnx, wny, wnz);
    buf.uvs.push(uvs[i][0], uvs[i][1]);
  }
  buf.indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
}

function appendBoxFrame(buf: MeshBuffers, sign: SignPlacement): void {
  const hw = sign.width * 0.5 + 0.08;
  const hh = sign.height * 0.5 + 0.08;
  const hd = sign.depth * 0.5;
  const unitUvs: Array<[number, number]> = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];

  // 顶、底、左、右与背面金属箱体围板
  appendTransformedQuad(
    buf,
    [
      [-hw, hh, hd],
      [hw, hh, hd],
      [hw, hh, -hd],
      [-hw, hh, -hd],
    ],
    [0, 1, 0],
    unitUvs,
    sign,
  );
  appendTransformedQuad(
    buf,
    [
      [-hw, -hh, -hd],
      [hw, -hh, -hd],
      [hw, -hh, hd],
      [-hw, -hh, hd],
    ],
    [0, -1, 0],
    unitUvs,
    sign,
  );
  appendTransformedQuad(
    buf,
    [
      [hw, -hh, hd],
      [hw, -hh, -hd],
      [hw, hh, -hd],
      [hw, hh, hd],
    ],
    [1, 0, 0],
    unitUvs,
    sign,
  );
  appendTransformedQuad(
    buf,
    [
      [-hw, -hh, -hd],
      [-hw, -hh, hd],
      [-hw, hh, hd],
      [-hw, hh, -hd],
    ],
    [-1, 0, 0],
    unitUvs,
    sign,
  );

  if (!sign.doubleSided) {
    appendTransformedQuad(
      buf,
      [
        [hw, -hh, -hd],
        [-hw, -hh, -hd],
        [-hw, hh, -hd],
        [hw, hh, -hd],
      ],
      [0, 0, -1],
      unitUvs,
      sign,
    );
  }
}

function createGeometryFromBuffers(buf: MeshBuffers): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(buf.positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(buf.normals, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uvs, 2));
  geom.setIndex(buf.indices);
  return geom;
}

/**
 * 重庆夜色发光中文招牌合批构建器
 * 使用单张 2048×2048 高清中文招牌图集 + 2 次 Draw Call（钢制箱框 + 发光亚克力面板）点亮洪崖洞、李子坝与解放碑商圈
 */
export class ChongqingSignageBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private faceMaterial: THREE.MeshStandardMaterial | null = null;

  public build(
    scene: THREE.Scene,
    pack: RadarPackData,
    initialPreset: LightingPreset,
  ): void {
    const placements = computeChongqingSignageLayout(pack);
    if (placements.length === 0) {
      return;
    }

    const frameBuf: MeshBuffers = { positions: [], normals: [], uvs: [], indices: [] };
    const faceBuf: MeshBuffers = { positions: [], normals: [], uvs: [], indices: [] };

    for (const sign of placements) {
      appendBoxFrame(frameBuf, sign);

      const hw = sign.width * 0.5;
      const hh = sign.height * 0.5;
      const hd = sign.depth * 0.5 + 0.015;
      const uv = computeSlotUvRect(sign.slotIndex);

      // 正面发光灯箱面板（+Z 朝外，汉字自左向右正常可读）
      appendTransformedQuad(
        faceBuf,
        [
          [-hw, -hh, hd],
          [hw, -hh, hd],
          [hw, hh, hd],
          [-hw, hh, hd],
        ],
        [0, 0, 1],
        [
          [uv.uMin, uv.vBot],
          [uv.uMax, uv.vBot],
          [uv.uMax, uv.vTop],
          [uv.uMin, uv.vTop],
        ],
        sign,
      );

      // 垂直外挑竖牌背面同样正向排布汉字，确保双向来车与行人均可清晰阅读
      if (sign.doubleSided) {
        appendTransformedQuad(
          faceBuf,
          [
            [hw, -hh, -hd],
            [-hw, -hh, -hd],
            [-hw, hh, -hd],
            [hw, hh, -hd],
          ],
          [0, 0, -1],
          [
            [uv.uMin, uv.vBot],
            [uv.uMax, uv.vBot],
            [uv.uMax, uv.vTop],
            [uv.uMin, uv.vTop],
          ],
          sign,
        );
      }
    }

    const atlasTex = buildSignageAtlasTexture();

    const frameGeom = createGeometryFromBuffers(frameBuf);
    const frameMat = new THREE.MeshStandardMaterial({
      color: '#1f2937',
      roughness: 0.48,
      metalness: 0.68,
    });
    const frameMesh = new THREE.Mesh(frameGeom, frameMat);
    frameMesh.castShadow = false;
    frameMesh.receiveShadow = true;

    const faceGeom = createGeometryFromBuffers(faceBuf);
    const faceMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: atlasTex,
      emissive: '#ffffff',
      emissiveMap: atlasTex,
      emissiveIntensity: 1.95,
      roughness: 0.34,
      metalness: 0.08,
    });
    this.faceMaterial = faceMat;

    const faceMesh = new THREE.Mesh(faceGeom, faceMat);
    faceMesh.castShadow = false;
    faceMesh.receiveShadow = false;

    this.root.add(frameMesh, faceMesh);
    scene.add(this.root);
    this.disposables.push(atlasTex, frameGeom, frameMat, faceGeom, faceMat);
    this.applyLightingPreset(initialPreset);
  }

  /** 按昼夜时段调节发光中文招牌自发光强度，暮色联动 TSL Bloom 呈现温润灯箱晕散 */
  public applyLightingPreset(preset: LightingPreset): void {
    if (!this.faceMaterial) {
      return;
    }
    this.faceMaterial.emissiveIntensity = preset === 'dusk' ? 1.95 : 0.14;
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.faceMaterial = null;
  }
}
