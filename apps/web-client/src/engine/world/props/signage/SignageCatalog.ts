import * as THREE from 'three';

export type SignOrientation = 'horizontal' | 'vertical' | 'billboard';

export interface SignDesignSpec {
  orientation: SignOrientation;
  mainText: string;
  subText: string;
  bgTop: string;
  bgBottom: string;
  borderColor: string;
  textColor: string;
  accentColor: string;
  badgeText?: string;
}

export interface AtlasUvRect {
  uMin: number;
  uMax: number;
  vBot: number;
  vTop: number;
}

const ATLAS_W = 4096;
const ATLAS_H = 2048;

// 左半幅 2048×2048：16 组 1024×256（4:1 黄金宽幅）横排灯箱与轨道规范站牌，彻底消除中文横向拉扁
const HORIZ_COLS = 2;
const HORIZ_CELL_W = 1024;
const HORIZ_CELL_H = 256;

// 右半幅上半 2048×832：8 组 256×832（1:3.25）竖排外挑灯招
const VERT_ORIGIN_X = 2048;
const VERT_CELL_W = 256;
const VERT_CELL_H = 832;

// 右半幅下半 2048×1216：4 组 1024×608（1.68:1）解放碑商圈现代商业大屏灯箱
const BOARD_ORIGIN_X = 2048;
const BOARD_ORIGIN_Y = 832;
const BOARD_CELL_W = 1024;
const BOARD_CELL_H = 608;

/** 28 组重庆本土招牌视觉定义（0-15 横幅灯箱，16-23 竖排外挑灯招，24-27 解放碑现代商业大屏） */
export const SIGN_CATALOG: readonly SignDesignSpec[] = [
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
    textColor: '#fff8e6',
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
    bgTop: '#9a4708',
    bgBottom: '#652d0a',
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
  {
    orientation: 'horizontal',
    mainText: '轨道交通2号线 · 李子坝站',
    subText: 'CRT LINE 2 · LIZIBA STATION',
    bgTop: '#0d7a52',
    bgBottom: '#08573a',
    borderColor: '#a7f3d0',
    textColor: '#f8fafc',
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
    bgTop: '#9c4c09',
    bgBottom: '#652d0a',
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
    textColor: '#fff7e6',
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
  {
    orientation: 'billboard',
    mainText: '重庆百货大楼',
    subText: 'CHONGQING DEPARTMENT STORE · 解放碑旗舰中心',
    bgTop: '#10203a',
    bgBottom: '#081120',
    borderColor: '#f5b856',
    textColor: '#f8fafc',
    accentColor: '#f59e0b',
  },
  {
    orientation: 'billboard',
    mainText: '国泰艺术广场',
    subText: 'GUOTAI PLAZA · 山城先锋艺文商业地标',
    bgTop: '#5c1414',
    bgBottom: '#2b0909',
    borderColor: '#f8c35c',
    textColor: '#fff4d6',
    accentColor: '#e04f35',
  },
  {
    orientation: 'billboard',
    mainText: '渝中母城 · 8D 魔幻重庆',
    subText: 'CITYWALK IN CHONGQING · 两江交汇城市客厅',
    bgTop: '#0e2c3c',
    bgBottom: '#071722',
    borderColor: '#38bdf8',
    textColor: '#f0f9ff',
    accentColor: '#f59e0b',
  },
  {
    orientation: 'billboard',
    mainText: '重百新世纪 · 时代广场',
    subText: 'TIMES SQUARE JIEFANGBEI · 国际名品与渝味食集',
    bgTop: '#1c2434',
    bgBottom: '#0d121c',
    borderColor: '#fbbf24',
    textColor: '#fefce8',
    accentColor: '#d97706',
  },
];

export function computeSlotUvRect(slotIndex: number): AtlasUvRect {
  const padU = 4 / ATLAS_W;
  const padV = 4 / ATLAS_H;
  if (slotIndex < 16) {
    const col = slotIndex % HORIZ_COLS;
    const row = Math.floor(slotIndex / HORIZ_COLS);
    const x0 = col * HORIZ_CELL_W;
    const y0 = row * HORIZ_CELL_H;
    return {
      uMin: x0 / ATLAS_W + padU,
      uMax: (x0 + HORIZ_CELL_W) / ATLAS_W - padU,
      vTop: 1 - y0 / ATLAS_H - padV,
      vBot: 1 - (y0 + HORIZ_CELL_H) / ATLAS_H + padV,
    };
  }
  if (slotIndex < 24) {
    const vIdx = slotIndex - 16;
    const x0 = VERT_ORIGIN_X + vIdx * VERT_CELL_W;
    return {
      uMin: x0 / ATLAS_W + padU,
      uMax: (x0 + VERT_CELL_W) / ATLAS_W - padU,
      vTop: 1 - padV,
      vBot: 1 - VERT_CELL_H / ATLAS_H + padV,
    };
  }
  const bIdx = slotIndex - 24;
  const col = bIdx % 2;
  const row = Math.floor(bIdx / 2);
  const x0 = BOARD_ORIGIN_X + col * BOARD_CELL_W;
  const y0 = BOARD_ORIGIN_Y + row * BOARD_CELL_H;
  return {
    uMin: x0 / ATLAS_W + padU,
    uMax: (x0 + BOARD_CELL_W) / ATLAS_W - padU,
    vTop: 1 - y0 / ATLAS_H - padV,
    vBot: 1 - (y0 + BOARD_CELL_H) / ATLAS_H + padV,
  };
}

function paintHorizontalCell(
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

  const grad = ctx.createLinearGradient(rx, ry, rx, ry + rh);
  grad.addColorStop(0, spec.bgTop);
  grad.addColorStop(1, spec.bgBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(rx, ry, rw, rh);

  ctx.strokeStyle = spec.borderColor;
  ctx.lineWidth = 6;
  ctx.strokeRect(rx + 6, ry + 6, rw - 12, rh - 12);

  ctx.strokeStyle = spec.accentColor;
  ctx.lineWidth = 2;
  ctx.strokeRect(rx + 16, ry + 16, rw - 32, rh - 32);

  let textCenterX = rx + rw * 0.5;
  if (spec.badgeText) {
    const bx = rx + 92;
    const by = ry + rh * 0.48;
    ctx.beginPath();
    ctx.arc(bx, by, 44, 0, Math.PI * 2);
    ctx.fillStyle = '#f8fafc';
    ctx.fill();
    ctx.fillStyle = '#08573a';
    ctx.font = '800 54px "Plus Jakarta Sans", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(spec.badgeText, bx, by + 2);
    textCenterX = rx + rw * 0.54;
  }

  const charCount = spec.mainText.length;
  const mainFontSize = charCount >= 11 ? 66 : charCount >= 8 ? 76 : 86;
  ctx.font = `800 ${mainFontSize}px "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 6;
  ctx.fillStyle = spec.textColor;
  ctx.fillText(spec.mainText, textCenterX, ry + rh * 0.4, rw - (spec.badgeText ? 210 : 76));
  ctx.restore();

  ctx.fillStyle = spec.borderColor;
  ctx.globalAlpha = 0.5;
  ctx.fillRect(rx + 84, ry + rh * 0.67, rw - 168, 2);
  ctx.globalAlpha = 1.0;

  ctx.font = '600 32px "Plus Jakarta Sans", "Noto Sans SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = spec.borderColor;
  ctx.fillText(spec.subText, textCenterX, ry + rh * 0.82, rw - 96);
}

function paintVerticalCell(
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

  const grad = ctx.createLinearGradient(rx, ry, rx, ry + rh);
  grad.addColorStop(0, spec.bgTop);
  grad.addColorStop(1, spec.bgBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(rx, ry, rw, rh);

  ctx.strokeStyle = spec.borderColor;
  ctx.lineWidth = 6;
  ctx.strokeRect(rx + 6, ry + 6, rw - 12, rh - 12);

  ctx.strokeStyle = spec.accentColor;
  ctx.lineWidth = 2;
  ctx.strokeRect(rx + 16, ry + 16, rw - 32, rh - 32);

  const chars = Array.from(spec.mainText);
  const topSpace = ry + 64;
  const usableH = rh - 190;
  const stepY = usableH / Math.max(1, chars.length);
  const fontSize = chars.length >= 4 ? 92 : 110;

  ctx.font = `800 ${fontSize}px "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
  ctx.shadowBlur = 6;
  ctx.fillStyle = spec.textColor;
  for (let i = 0; i < chars.length; i += 1) {
    ctx.fillText(chars[i], rx + rw * 0.5, topSpace + (i + 0.5) * stepY);
  }
  ctx.restore();

  const badgeW = rw - 48;
  const badgeH = 56;
  const badgeX = rx + 24;
  const badgeY = ry + rh - 96;
  ctx.fillStyle = spec.accentColor;
  ctx.fillRect(badgeX, badgeY, badgeW, badgeH);
  ctx.font = '700 32px "Noto Sans SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = '#fffbeb';
  ctx.fillText(spec.subText, rx + rw * 0.5, badgeY + badgeH * 0.5 + 1);
}

function paintBillboardCell(
  ctx: CanvasRenderingContext2D,
  spec: SignDesignSpec,
  x0: number,
  y0: number,
  w: number,
  h: number,
): void {
  const pad = 16;
  const rx = x0 + pad;
  const ry = y0 + pad;
  const rw = w - pad * 2;
  const rh = h - pad * 2;

  const grad = ctx.createLinearGradient(rx, ry, rx + rw, ry + rh);
  grad.addColorStop(0, spec.bgTop);
  grad.addColorStop(1, spec.bgBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(rx, ry, rw, rh);

  // 现代都市商业巨幕几何装饰边栏
  ctx.fillStyle = spec.accentColor;
  ctx.fillRect(rx, ry, rw, 14);
  ctx.fillRect(rx, ry + rh - 14, rw, 14);

  ctx.strokeStyle = spec.borderColor;
  ctx.lineWidth = 4;
  ctx.strokeRect(rx + 24, ry + 34, rw - 48, rh - 68);

  ctx.font = '600 28px "Plus Jakarta Sans", Consolas, monospace';
  ctx.fillStyle = spec.borderColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('JIEFANGBEI · CHONGQING CBD', rx + rw * 0.5, ry + rh * 0.24);

  ctx.font = '800 84px "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif';
  ctx.fillStyle = spec.textColor;
  ctx.fillText(spec.mainText, rx + rw * 0.5, ry + rh * 0.5, rw - 110);

  ctx.fillStyle = spec.borderColor;
  ctx.globalAlpha = 0.45;
  ctx.fillRect(rx + 140, ry + rh * 0.67, rw - 280, 2);
  ctx.globalAlpha = 1.0;

  ctx.font = '600 32px "Plus Jakarta Sans", "Noto Sans SC", "Microsoft YaHei", sans-serif';
  ctx.fillStyle = spec.borderColor;
  ctx.fillText(spec.subText, rx + rw * 0.5, ry + rh * 0.79, rw - 110);
}

/** 生成 4096×2048 比例严格对齐的重庆中英文招牌纹理图集 */
export function buildSignageAtlasTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = ATLAS_W;
  canvas.height = ATLAS_H;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#11161f';
  ctx.fillRect(0, 0, ATLAS_W, ATLAS_H);

  for (let i = 0; i < SIGN_CATALOG.length; i += 1) {
    const spec = SIGN_CATALOG[i];
    if (i < 16) {
      const col = i % HORIZ_COLS;
      const row = Math.floor(i / HORIZ_COLS);
      paintHorizontalCell(
        ctx,
        spec,
        col * HORIZ_CELL_W,
        row * HORIZ_CELL_H,
        HORIZ_CELL_W,
        HORIZ_CELL_H,
      );
    } else if (i < 24) {
      const vIdx = i - 16;
      paintVerticalCell(
        ctx,
        spec,
        VERT_ORIGIN_X + vIdx * VERT_CELL_W,
        0,
        VERT_CELL_W,
        VERT_CELL_H,
      );
    } else {
      const bIdx = i - 24;
      const col = bIdx % 2;
      const row = Math.floor(bIdx / 2);
      paintBillboardCell(
        ctx,
        spec,
        BOARD_ORIGIN_X + col * BOARD_CELL_W,
        BOARD_ORIGIN_Y + row * BOARD_CELL_H,
        BOARD_CELL_W,
        BOARD_CELL_H,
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
