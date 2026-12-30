import type { RadarPackData } from '@/engine/minimap/RadarTypes';

/** 解码雷达数据包中的 Base64 量化高程网格为世界高度（米）数组 */
export function decodeHeightGrid(data: RadarPackData): Float32Array {
  const binary = atob(data.heightB64);
  const len = binary.length;
  const out = new Float32Array(len);
  const span = data.maxY - data.minY;
  for (let i = 0; i < len; i += 1) {
    out[i] = data.minY + (binary.charCodeAt(i) / 255) * span;
  }
  return out;
}

/** 按世界坐标双线性采样渝中半岛地形高程（米） */
export function sampleHeightGrid(
  pack: RadarPackData | null,
  heightGrid: Float32Array | null,
  worldX: number,
  worldZ: number,
): number {
  if (!pack || !heightGrid) {
    return 0;
  }
  const n = pack.gridN;
  const half = pack.halfExtent;
  const step = (2 * half) / (n - 1);
  const fx = Math.max(0, Math.min(n - 1.001, (worldX + half) / step));
  const fz = Math.max(0, Math.min(n - 1.001, (worldZ + half) / step));
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const tx = fx - ix;
  const tz = fz - iz;
  const v00 = heightGrid[iz * n + ix];
  const v10 = heightGrid[iz * n + ix + 1];
  const v01 = heightGrid[(iz + 1) * n + ix];
  const v11 = heightGrid[(iz + 1) * n + ix + 1];
  return (v00 * (1 - tx) + v10 * tx) * (1 - tz) + (v01 * (1 - tx) + v11 * tx) * tz;
}

/** 离线烘焙 720×720 两江岸线、西北向山体浮雕阴影与 12m 等高线战术地形底图 */
export function bakeTopographicReliefCanvas(
  data: RadarPackData,
  grid: Float32Array,
  size = 720,
): HTMLCanvasElement {
  const offscreen = document.createElement('canvas');
  offscreen.width = size;
  offscreen.height = size;
  const octx = offscreen.getContext('2d');
  if (!octx) {
    return offscreen;
  }

  const img = octx.createImageData(size, size);
  const pixels = img.data;
  const n = data.gridN;
  const waterThreshold = data.waterY + 0.85;

  const sampleAt = (uNorm: number, vNorm: number): number => {
    const fx = Math.max(0, Math.min(n - 1.001, uNorm * (n - 1)));
    const fz = Math.max(0, Math.min(n - 1.001, vNorm * (n - 1)));
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const v00 = grid[iz * n + ix];
    const v10 = grid[iz * n + ix + 1];
    const v01 = grid[(iz + 1) * n + ix];
    const v11 = grid[(iz + 1) * n + ix + 1];
    return (v00 * (1 - tx) + v10 * tx) * (1 - tz) + (v01 * (1 - tx) + v11 * tx) * tz;
  };

  const eps = 1 / size;
  for (let py = 0; py < size; py += 1) {
    const vNorm = py / (size - 1);
    for (let px = 0; px < size; px += 1) {
      const uNorm = px / (size - 1);
      const h = sampleAt(uNorm, vNorm);
      const pIdx = (py * size + px) * 4;

      if (h <= waterThreshold) {
        const depthRatio = Math.max(0, Math.min(1, (waterThreshold - h) / 6.5));
        const hRight = sampleAt(Math.min(1, uNorm + eps * 2), vNorm);
        const hDown = sampleAt(uNorm, Math.min(1, vNorm + eps * 2));
        const isShoreline = hRight > waterThreshold || hDown > waterThreshold;

        if (isShoreline) {
          pixels[pIdx] = 48;
          pixels[pIdx + 1] = 104;
          pixels[pIdx + 2] = 138;
        } else {
          pixels[pIdx] = Math.round(14 - depthRatio * 6);
          pixels[pIdx + 1] = Math.round(44 - depthRatio * 15);
          pixels[pIdx + 2] = Math.round(64 - depthRatio * 18);
        }
        pixels[pIdx + 3] = 255;
        continue;
      }

      const hx = sampleAt(Math.min(1, uNorm + eps), vNorm) - h;
      const hz = sampleAt(uNorm, Math.min(1, vNorm + eps)) - h;
      const shade = Math.max(-0.22, Math.min(0.24, (-hx * 0.7 - hz * 0.7) * 0.28));
      const elevNorm = Math.max(0, Math.min(1, (h - waterThreshold) / 82));

      // 每 12m 海拔绘制一条精密山城地形等高线
      const contourPhase = ((h + data.elevationDatum) % 12 + 12) % 12;
      const gradMag = Math.hypot(hx, hz);
      const isContour = gradMag > 0.08 && contourPhase < Math.min(0.95, gradMag * 1.45);

      let r = 22 + elevNorm * 16 + shade * 36;
      let g = 34 + elevNorm * 20 + shade * 42;
      let b = 50 + elevNorm * 22 + shade * 48;

      if (isContour) {
        r += 16;
        g += 24;
        b += 32;
      }

      pixels[pIdx] = Math.max(12, Math.min(96, Math.round(r)));
      pixels[pIdx + 1] = Math.max(20, Math.min(118, Math.round(g)));
      pixels[pIdx + 2] = Math.max(32, Math.min(142, Math.round(b)));
      pixels[pIdx + 3] = 255;
    }
  }

  octx.putImageData(img, 0, 0);
  return offscreen;
}
