import * as THREE from 'three';

/** 单类建筑的程序化 PBR 贴图组（反照率 + 粗糙度 + 夜间错落万家灯火自发光） */
export interface FacadeTextureSet {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
}

/** 地表与水体程序化 PBR 贴图合集 */
export interface CityTextureLibrary {
  glassTower: FacadeTextureSet;
  modernMidrise: FacadeTextureSet;
  hillsideBlock: FacadeTextureSet;
  asphaltMap: THREE.CanvasTexture;
  asphaltRoughness: THREE.CanvasTexture;
  asphaltBump: THREE.CanvasTexture;
  bluestoneMap: THREE.CanvasTexture;
  terrainDetailMap: THREE.CanvasTexture;
  waterNormalMap: THREE.CanvasTexture;
  dispose: () => void;
}

function makeSeededRand(seedInit: number): () => number {
  let s = seedInit % 2147483647;
  if (s <= 0) {
    s += 2147483646;
  }
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function configureTexture(
  canvas: HTMLCanvasElement,
  isColor: boolean,
  anisotropy = 16,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = anisotropy;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 合成高密度无缝平铺的重庆建筑立面 PBR 贴图（全幅 512×512 窗格网格，左下角 6px 保持非发光暗混凝土以供屋顶采样）
 */
function buildFacadeSet(options: {
  seed: number;
  wallColor: string;
  roofColor: string;
  ledgeColor: string;
  mullionColor: string;
  glassDarkColor: string;
  glassTintColor: string;
  warmLightRatio: number;
  litProbability: number;
  wallRoughnessHex: string;
  glassRoughnessHex: string;
  cols: number;
  rows: number;
}): FacadeTextureSet {
  const size = 512;
  const rand = makeSeededRand(options.seed);

  const albedoCanvas = document.createElement('canvas');
  const roughCanvas = document.createElement('canvas');
  const emissiveCanvas = document.createElement('canvas');
  albedoCanvas.width = roughCanvas.width = emissiveCanvas.width = size;
  albedoCanvas.height = roughCanvas.height = emissiveCanvas.height = size;

  const aCtx = albedoCanvas.getContext('2d')!;
  const rCtx = roughCanvas.getContext('2d')!;
  const eCtx = emissiveCanvas.getContext('2d')!;

  aCtx.fillStyle = options.wallColor;
  aCtx.fillRect(0, 0, size, size);
  rCtx.fillStyle = options.wallRoughnessHex;
  rCtx.fillRect(0, 0, size, size);
  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, size, size);

  // 轻微混凝土表面颗粒噪声，消除平板塑料感
  for (let i = 0; i < 750; i += 1) {
    const nx = rand() * size;
    const ny = rand() * size;
    const nw = 3 + rand() * 14;
    const nh = 2 + rand() * 8;
    aCtx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.048)';
    aCtx.fillRect(nx, ny, nw, nh);
  }

  const cellW = size / options.cols;
  const cellH = size / options.rows;
  const padX = Math.max(4, cellW * 0.14);
  const padTop = Math.max(6, cellH * 0.18);
  const padBot = Math.max(7, cellH * 0.24);

  for (let r = 0; r < options.rows; r += 1) {
    const rowY = r * cellH;
    // 柔和楼层腰线与微弱窗檐阴影（避免 2px 纯黑细线在远景斜视下激发强烈水平扫描线摩尔纹）
    aCtx.fillStyle = options.ledgeColor;
    aCtx.fillRect(0, rowY, size, Math.max(5, cellH * 0.13));
    aCtx.fillStyle = 'rgba(0,0,0,0.08)';
    aCtx.fillRect(0, rowY + Math.max(5, cellH * 0.13), size, 2);

    const floorLitBias = rand() < 0.32 ? 0.16 : -0.06;

    for (let c = 0; c < options.cols; c += 1) {
      const wx = c * cellW + padX;
      const wy = rowY + padTop;
      const ww = cellW - padX * 2;
      const wh = cellH - padTop - padBot;

      aCtx.fillStyle = options.mullionColor;
      aCtx.fillRect(wx - 2, wy - 2, ww + 4, wh + 4);

      const gGrad = aCtx.createLinearGradient(wx, wy, wx, wy + wh);
      gGrad.addColorStop(0, options.glassTintColor);
      gGrad.addColorStop(1, options.glassDarkColor);
      aCtx.fillStyle = gGrad;
      aCtx.fillRect(wx, wy, ww, wh);

      rCtx.fillStyle = options.glassRoughnessHex;
      rCtx.fillRect(wx, wy, ww, wh);

      // 细密窗梃与水平横档
      aCtx.fillStyle = options.mullionColor;
      aCtx.fillRect(wx + ww * 0.48, wy, Math.max(1.5, ww * 0.05), wh);
      aCtx.fillRect(wx, wy + wh * 0.56, ww, Math.max(1.2, wh * 0.04));

      // 克制柔和的真实室内万家灯火（柔暖米黄 / 居家柔白 / 写字楼浅蓝白）
      const litChance = Math.max(0.06, Math.min(0.68, options.litProbability + floorLitBias));
      if (rand() < litChance) {
        const isWarm = rand() < options.warmLightRatio;
        const lum = 0.38 + rand() * 0.52;
        let emColor: string;
        if (isWarm) {
          const g = Math.round((168 + rand() * 44) * lum);
          const b = Math.round((92 + rand() * 44) * lum);
          emColor = `rgb(${Math.round(248 * lum)}, ${g}, ${b})`;
        } else {
          const rCol = Math.round((176 + rand() * 42) * lum);
          const gCol = Math.round((204 + rand() * 32) * lum);
          emColor = `rgb(${rCol}, ${gCol}, ${Math.round(240 * lum)})`;
        }

        const curtainCut = rand() < 0.38 ? 0.58 : 1.0;
        eCtx.fillStyle = emColor;
        eCtx.fillRect(wx + 1, wy + 1, ww - 2, (wh - 2) * curtainCut);
        eCtx.fillStyle = '#000000';
        eCtx.fillRect(wx + ww * 0.48, wy, Math.max(1.5, ww * 0.05), wh);
        eCtx.fillRect(wx, wy + wh * 0.56, ww, Math.max(1.2, wh * 0.04));
      }
    }
  }

  // UV (0, 0) 对应 Canvas 左下角 (0, size)，确保屋顶采样点 (0.004, 0.004) 严格落在无发光暗混凝土上
  aCtx.fillStyle = options.roofColor;
  aCtx.fillRect(0, size - 8, 8, 8);
  rCtx.fillStyle = '#dcdcdc';
  rCtx.fillRect(0, size - 8, 8, 8);
  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, size - 8, 8, 8);

  return {
    map: configureTexture(albedoCanvas, true),
    roughnessMap: configureTexture(roughCanvas, false),
    emissiveMap: configureTexture(emissiveCanvas, true),
  };
}

/** 合成 512×512 细腻矿料沥青路面贴图（微颗粒反照率 + 柔和纵向车辙磨耗 + 细密凹凸，彻底消除大圆斑伪影） */
function buildAsphaltTextures(): {
  map: THREE.CanvasTexture;
  roughness: THREE.CanvasTexture;
  bump: THREE.CanvasTexture;
} {
  const size = 512;
  const rand = makeSeededRand(9012);

  const aCanvas = document.createElement('canvas');
  const rCanvas = document.createElement('canvas');
  const bCanvas = document.createElement('canvas');
  aCanvas.width = rCanvas.width = bCanvas.width = size;
  aCanvas.height = rCanvas.height = bCanvas.height = size;

  const aCtx = aCanvas.getContext('2d')!;
  const rCtx = rCanvas.getContext('2d')!;
  const bCtx = bCanvas.getContext('2d')!;

  const aImg = aCtx.createImageData(size, size);
  const rImg = rCtx.createImageData(size, size);
  const bImg = bCtx.createImageData(size, size);
  const ad = aImg.data;
  const rd = rImg.data;
  const bd = bImg.data;

  const twoPi = Math.PI * 2;
  for (let y = 0; y < size; y += 1) {
    const v = (y / size) * twoPi;
    for (let x = 0; x < size; x += 1) {
      const u = (x / size) * twoPi;
      // 低频无缝周期宏观沥青色差，避免局部圆斑与接缝
      const macro =
        Math.sin(u + 0.6) * Math.cos(v * 2 - 0.4) * 3.2 +
        Math.sin(u * 2 - v) * 2.1;
      const grain = (rand() - 0.5) * 14 + (rand() < 0.08 ? 10 : 0);
      const base = Math.max(24, Math.min(68, Math.round(39 + macro + grain)));
      const idx = (y * size + x) * 4;

      ad[idx] = base;
      ad[idx + 1] = base + 2;
      ad[idx + 2] = base + 5;
      ad[idx + 3] = 255;

      const rough = Math.max(155, Math.min(242, Math.round(206 - macro * 3.5 + (rand() - 0.5) * 18)));
      rd[idx] = rough;
      rd[idx + 1] = rough;
      rd[idx + 2] = rough;
      rd[idx + 3] = 255;

      const bump = Math.max(85, Math.min(175, Math.round(128 + grain * 2.2)));
      bd[idx] = bump;
      bd[idx + 1] = bump;
      bd[idx + 2] = bump;
      bd[idx + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);
  bCtx.putImageData(bImg, 0, 0);

  return {
    map: configureTexture(aCanvas, true, 16),
    roughness: configureTexture(rCanvas, false, 16),
    bump: configureTexture(bCanvas, false, 16),
  };
}

/** 合成重庆山城青石梯坎条石纹理 */
function buildBluestoneTexture(): THREE.CanvasTexture {
  const size = 256;
  const rand = makeSeededRand(5511);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#5c646d';
  ctx.fillRect(0, 0, size, size);

  const rows = 8;
  const rowH = size / rows;
  for (let r = 0; r < rows; r += 1) {
    const cols = 4;
    const colW = size / cols;
    const offset = (r % 2) * (colW * 0.5);
    for (let c = -1; c <= cols; c += 1) {
      const shade = 82 + Math.floor(rand() * 24);
      ctx.fillStyle = `rgb(${shade}, ${shade + 4}, ${shade + 8})`;
      ctx.fillRect(c * colW + offset + 2, r * rowH + 2, colW - 4, rowH - 4);
    }
  }

  return configureTexture(canvas, true);
}

/** 合成乘算于山体顶点色之上的微细节有机岩土/植被颗粒纹理（均值接近纯白，不压暗原有高程色带） */
function buildTerrainDetailTexture(): THREE.CanvasTexture {
  const size = 256;
  const rand = makeSeededRand(7331);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#ececec';
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < 65; i += 1) {
    const cx = rand() * size;
    const cy = rand() * size;
    const rad = 14 + rand() * 34;
    const g = ctx.createRadialGradient(cx, cy, 2, cx, cy, rad);
    g.addColorStop(0, rand() > 0.5 ? 'rgba(255,255,255,0.22)' : 'rgba(182,188,180,0.22)');
    g.addColorStop(1, 'rgba(236,236,236,0)');
    ctx.fillStyle = g;
    ctx.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
  }

  for (let i = 0; i < 3200; i += 1) {
    const x = Math.floor(rand() * size);
    const y = Math.floor(rand() * size);
    const v = 212 + Math.floor(rand() * 42);
    ctx.fillStyle = `rgb(${v}, ${v}, ${v - 4})`;
    ctx.fillRect(x, y, 2, 2);
  }

  return configureTexture(canvas, true);
}

/** 合成四边严格周期无缝拼接的各向同性柔和波纹法线贴图，规避远景低角度斜向高频摩尔纹 */
function buildSeamlessWaterNormalMap(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const data = img.data;

  const twoPi = Math.PI * 2;
  // 选用多方向低中频谐波组合，移除易在掠射角引发斜向拍频条纹的高频对角项
  const waveTerms: Array<[number, number, number, number]> = [
    [1, 2, 0.44, 0.3],
    [2, -1, 0.38, 1.5],
    [-2, 3, 0.3, 2.6],
    [3, 2, 0.24, 0.9],
    [-4, -1, 0.16, 4.1],
    [1, -5, 0.12, 2.2],
  ];

  for (let y = 0; y < size; y += 1) {
    const v = (y / size) * twoPi;
    for (let x = 0; x < size; x += 1) {
      const u = (x / size) * twoPi;
      let dhdu = 0;
      let dhdv = 0;
      for (const [fx, fy, amp, phase] of waveTerms) {
        const ang = fx * u + fy * v + phase;
        const d = Math.cos(ang) * amp;
        dhdu += d * fx;
        dhdv += d * fy;
      }

      const nx = -dhdu * 0.085;
      const ny = -dhdv * 0.085;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);

      const idx = (y * size + x) * 4;
      data[idx] = Math.round(((nx * invLen) * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round(((ny * invLen) * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round(((nz * invLen) * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  return configureTexture(canvas, false, 16);
}

/** 一次性生成全城所有程序化 PBR 材质贴图库并支持统一释放 */
export function createCityTextureLibrary(): CityTextureLibrary {
  const glassTower = buildFacadeSet({
    seed: 101,
    wallColor: '#37485c',
    roofColor: '#2a3442',
    ledgeColor: '#44576d',
    mullionColor: '#283646',
    glassDarkColor: '#223346',
    glassTintColor: '#385470',
    warmLightRatio: 0.46,
    litProbability: 0.3,
    wallRoughnessHex: '#848484',
    glassRoughnessHex: '#505050',
    cols: 8,
    rows: 6,
  });

  const modernMidrise = buildFacadeSet({
    seed: 202,
    wallColor: '#69727d',
    roofColor: '#3d444d',
    ledgeColor: '#88929e',
    mullionColor: '#2c333c',
    glassDarkColor: '#202b38',
    glassTintColor: '#3b4f66',
    warmLightRatio: 0.72,
    litProbability: 0.32,
    wallRoughnessHex: '#c8c8c8',
    glassRoughnessHex: '#333333',
    cols: 8,
    rows: 8,
  });

  const hillsideBlock = buildFacadeSet({
    seed: 303,
    wallColor: '#8d857b',
    roofColor: '#4c4945',
    ledgeColor: '#aba296',
    mullionColor: '#36322e',
    glassDarkColor: '#252322',
    glassTintColor: '#46413b',
    warmLightRatio: 0.85,
    litProbability: 0.34,
    wallRoughnessHex: '#dadada',
    glassRoughnessHex: '#424242',
    cols: 8,
    rows: 8,
  });

  const asphalt = buildAsphaltTextures();
  const bluestoneMap = buildBluestoneTexture();
  const terrainDetailMap = buildTerrainDetailTexture();
  const waterNormalMap = buildSeamlessWaterNormalMap();

  const allTextures: THREE.Texture[] = [
    glassTower.map,
    glassTower.roughnessMap,
    glassTower.emissiveMap,
    modernMidrise.map,
    modernMidrise.roughnessMap,
    modernMidrise.emissiveMap,
    hillsideBlock.map,
    hillsideBlock.roughnessMap,
    hillsideBlock.emissiveMap,
    asphalt.map,
    asphalt.roughness,
    asphalt.bump,
    bluestoneMap,
    terrainDetailMap,
    waterNormalMap,
  ];

  return {
    glassTower,
    modernMidrise,
    hillsideBlock,
    asphaltMap: asphalt.map,
    asphaltRoughness: asphalt.roughness,
    asphaltBump: asphalt.bump,
    bluestoneMap,
    terrainDetailMap,
    waterNormalMap,
    dispose: () => {
      for (const tex of allTextures) {
        tex.dispose();
      }
    },
  };
}
