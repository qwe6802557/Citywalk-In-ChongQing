import * as THREE from 'three';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import {
  computeRooftopEcologyLayout,
  type BuildingRoofStyle,
  type ParapetSegment,
  type RooftopEcologyLayout,
  type RooftopPropPlacement,
  type RooftopSignPlacement,
} from '@/engine/world/props/rooftop/RooftopLayout';
import type { LightingPreset } from '@/game/types';

/** Blender 5.1 雕刻并反量化解包后的屋顶天台工业套件几何包 */
export interface RooftopPropGeometries {
  waterTankGeo: THREE.BufferGeometry;
  acUnitGeo: THREE.BufferGeometry;
  penthouseGeo: THREE.BufferGeometry;
  beaconMastGeo: THREE.BufferGeometry;
  beaconBulbGeo: THREE.BufferGeometry;
}

interface ColoredBuffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  indices: number[];
}

interface SignBuffers {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

interface RooftopSignSpec {
  text: string;
  fillTop: string;
  fillBot: string;
  stroke: string;
  glow: string;
}

const ROOFTOP_SIGN_CATALOG: readonly RooftopSignSpec[] = [
  { text: '重庆国际金融中心', fillTop: '#fff3c4', fillBot: '#f5b841', stroke: '#7c4a03', glow: '#fbbf24' },
  { text: '解放碑时代广场', fillTop: '#fff8e1', fillBot: '#fcd34d', stroke: '#78350f', glow: '#f59e0b' },
  { text: '山城大酒店', fillTop: '#ff9a8b', fillBot: '#ef4444', stroke: '#7f1d1d', glow: '#f87171' },
  { text: '渝中商贸大厦', fillTop: '#e0f2fe', fillBot: '#38bdf8', stroke: '#0c4a6e', glow: '#38bdf8' },
  { text: '嘉陵江景中心', fillTop: '#fef3c7', fillBot: '#f59e0b', stroke: '#713f12', glow: '#fbbf24' },
  { text: '两江国际广场', fillTop: '#f8fafc', fillBot: '#cbd5e1', stroke: '#1e293b', glow: '#93c5fd' },
  { text: '重庆百货大楼', fillTop: '#fecaca', fillBot: '#dc2626', stroke: '#7f1d1d', glow: '#ef4444' },
  { text: '巴渝文化中心', fillTop: '#fde68a', fillBot: '#d97706', stroke: '#78350f', glow: '#f59e0b' },
  { text: '朝天门国际商都', fillTop: '#fffbeb', fillBot: '#fbbf24', stroke: '#713f12', glow: '#fcd34d' },
  { text: '渝都大饭店', fillTop: '#fda4af', fillBot: '#e11d48', stroke: '#881337', glow: '#fb7185' },
  { text: '雾都国际中心', fillTop: '#cffafe', fillBot: '#22d3ee', stroke: '#164e63', glow: '#67e8f9' },
  { text: '重庆金融港', fillTop: '#fef9c3', fillBot: '#eab308', stroke: '#713f12', glow: '#facc15' },
  { text: '渝中置地广场', fillTop: '#ffedd5', fillBot: '#f97316', stroke: '#7c2d12', glow: '#fb923c' },
  { text: '江山国际中心', fillTop: '#f1f5f9', fillBot: '#94a3b8', stroke: '#1e293b', glow: '#e2e8f0' },
  { text: '山城印象广场', fillTop: '#fecdd3', fillBot: '#f43f5e', stroke: '#881337', glow: '#fb7185' },
  { text: '长江国际大厦', fillTop: '#e0f2fe', fillBot: '#60a5fa', stroke: '#1e3a8a', glow: '#93c5fd' },
];

const SIGN_ATLAS_COLS = 2;
const SIGN_ATLAS_ROWS = 8;

function pushColoredQuad(
  buf: ColoredBuffers,
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
  nx: number,
  ny: number,
  nz: number,
  uLen: number,
  vLen: number,
  rgb: [number, number, number],
): void {
  const base = buf.positions.length / 3;
  buf.positions.push(
    p0[0], p0[1], p0[2],
    p1[0], p1[1], p1[2],
    p2[0], p2[1], p2[2],
    p3[0], p3[1], p3[2],
  );
  for (let k = 0; k < 4; k += 1) {
    buf.normals.push(nx, ny, nz);
    buf.colors.push(rgb[0], rgb[1], rgb[2]);
  }
  buf.uvs.push(0, 0, uLen, 0, uLen, vLen, 0, vLen);
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

function appendBoxBar(
  buf: ColoredBuffers,
  cx: number,
  cy: number,
  cz: number,
  wx: number,
  wy: number,
  wz: number,
  yaw: number,
  rgb: [number, number, number],
): void {
  const hx = wx * 0.5;
  const hy = wy * 0.5;
  const hz = wz * 0.5;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const toWorld = (lx: number, ly: number, lz: number): [number, number, number] => [
    cx + lx * cosY + lz * sinY,
    cy + ly,
    cz - lx * sinY + lz * cosY,
  ];
  const nWorld = (nx: number, ny: number, nz: number): [number, number, number] => [
    nx * cosY + nz * sinY,
    ny,
    -nx * sinY + nz * cosY,
  ];

  const faces: Array<{
    c: Array<[number, number, number]>;
    n: [number, number, number];
    u: number;
    v: number;
  }> = [
    { c: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]], n: [0, 0, 1], u: wx, v: wy },
    { c: [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]], n: [0, 0, -1], u: wx, v: wy },
    { c: [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]], n: [1, 0, 0], u: wz, v: wy },
    { c: [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]], n: [-1, 0, 0], u: wz, v: wy },
    { c: [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]], n: [0, 1, 0], u: wx, v: wz },
  ];
  for (const f of faces) {
    const [wnx, wny, wnz] = nWorld(f.n[0], f.n[1], f.n[2]);
    pushColoredQuad(
      buf,
      toWorld(f.c[0][0], f.c[0][1], f.c[0][2]),
      toWorld(f.c[1][0], f.c[1][1], f.c[1][2]),
      toWorld(f.c[2][0], f.c[2][1], f.c[2][2]),
      toWorld(f.c[3][0], f.c[3][1], f.c[3][2]),
      wnx,
      wny,
      wnz,
      f.u * 0.35,
      f.v * 0.35,
      rgb,
    );
  }
}

function parapetColorsForStyle(style: BuildingRoofStyle): {
  wall: [number, number, number];
  cap: [number, number, number];
} {
  if (style === 'glass_tower') {
    return { wall: [0.16, 0.21, 0.28], cap: [0.44, 0.50, 0.58] };
  }
  if (style === 'modern_midrise') {
    return { wall: [0.46, 0.48, 0.52], cap: [0.68, 0.70, 0.74] };
  }
  return { wall: [0.42, 0.41, 0.39], cap: [0.62, 0.61, 0.58] };
}

function buildParapetGeometry(segments: ParapetSegment[]): THREE.BufferGeometry {
  const buf: ColoredBuffers = { positions: [], normals: [], uvs: [], colors: [], indices: [] };

  for (const seg of segments) {
    const dx = seg.x1 - seg.x0;
    const dz = seg.z1 - seg.z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.8) {
      continue;
    }
    const yaw = Math.atan2(dx, dz);
    const { wall, cap } = parapetColorsForStyle(seg.style);
    const thickness = 0.36;
    const insetCenter = 0.20;
    const mx = (seg.x0 + seg.x1) * 0.5 + seg.inX * insetCenter;
    const mz = (seg.z0 + seg.z1) * 0.5 + seg.inZ * insetCenter;

    // 墙体微嵌屋顶板 -0.14m 防高差微缝，顶部配宽压顶檐条
    const wallH = seg.height + 0.14;
    const wallCy = seg.roofY - 0.14 + wallH * 0.5;
    appendBoxBar(buf, mx, wallCy, mz, thickness, wallH, len + 0.08, yaw, wall);
    appendBoxBar(buf, mx, seg.roofY + seg.height + 0.05, mz, thickness + 0.10, 0.10, len + 0.12, yaw, cap);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(buf.positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(buf.normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uvs, 2));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(buf.colors, 3));
  geo.setIndex(buf.indices);
  geo.computeBoundingSphere();
  return geo;
}

function buildRooftopSignAtlas(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 2048;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法创建楼顶发光字离屏画布上下文');
  }
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const cellW = canvas.width / SIGN_ATLAS_COLS;
  const cellH = canvas.height / SIGN_ATLAS_ROWS;

  for (let i = 0; i < ROOFTOP_SIGN_CATALOG.length; i += 1) {
    const spec = ROOFTOP_SIGN_CATALOG[i];
    const col = i % SIGN_ATLAS_COLS;
    const row = Math.floor(i / SIGN_ATLAS_COLS);
    const x0 = col * cellW;
    const y0 = row * cellH;
    const cx = x0 + cellW * 0.5;
    const cy = y0 + cellH * 0.54;

    const charCount = spec.text.length;
    const fontSize = Math.min(138, Math.floor((cellW - 96) / Math.max(4, charCount)));

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${fontSize}px "Microsoft YaHei", "PingFang SC", "SimHei", sans-serif`;

    // 柔和霓虹外晕 + 立体深色金属字边 + 渐变亮面字心，实现真实重庆镂空楼顶大字质感
    ctx.shadowColor = spec.glow;
    ctx.shadowBlur = 18;
    ctx.lineJoin = 'round';
    ctx.lineWidth = 14;
    ctx.strokeStyle = spec.stroke;
    ctx.strokeText(spec.text, cx, cy);

    const grad = ctx.createLinearGradient(0, cy - fontSize * 0.52, 0, cy + fontSize * 0.52);
    grad.addColorStop(0, spec.fillTop);
    grad.addColorStop(1, spec.fillBot);
    ctx.fillStyle = grad;
    ctx.fillText(spec.text, cx, cy);
    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 414 栋重庆建筑屋顶天台生态全城合批渲染器：
 * - 女儿墙与压顶（1 次静态合批 Draw Call）
 * - 不锈钢储水箱 / 商用空调外机 / 电梯机房 / 航空障碍天线桅杆与红闪灯球（5 次 InstancedMesh）
 * - 核心商圈与滨江高楼镂空楼顶发光大字 + 背撑钢桁架（2 次合批 Draw Call）
 */
export class RooftopEcologyBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private readonly cullableInstancedMeshes: THREE.InstancedMesh[] = [];
  private beaconBulbMat: THREE.MeshStandardMaterial | null = null;
  private signFaceMat: THREE.MeshStandardMaterial | null = null;

  public build(
    scene: THREE.Scene,
    pack: RadarPackData,
    buildingMeshes: THREE.Mesh[],
    props: RooftopPropGeometries,
    initialPreset: LightingPreset,
  ): RooftopEcologyLayout {
    const layout = computeRooftopEcologyLayout(pack, buildingMeshes);
    this.root.name = 'Chongqing_Rooftop_Ecology';
    this.cullableInstancedMeshes.length = 0;

    if (layout.parapets.length > 0) {
      const parapetGeo = buildParapetGeometry(layout.parapets);
      const parapetMat = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.78,
        metalness: 0.14,
      });
      const parapetMesh = new THREE.Mesh(parapetGeo, parapetMat);
      parapetMesh.castShadow = false;
      parapetMesh.receiveShadow = true;
      parapetMesh.frustumCulled = false;
      this.root.add(parapetMesh);
      this.disposables.push(parapetGeo, parapetMat);
    }

    this.addInstancedProps(
      props.waterTankGeo,
      layout.waterTanks,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.30,
        metalness: 0.76,
      }),
    );

    this.addInstancedProps(
      props.acUnitGeo,
      layout.acUnits,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.56,
        metalness: 0.42,
      }),
    );

    this.addInstancedProps(
      props.penthouseGeo,
      layout.penthouses,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.82,
        metalness: 0.08,
      }),
    );

    if (layout.beaconMasts.length > 0) {
      this.addInstancedProps(
        props.beaconMastGeo,
        layout.beaconMasts,
        new THREE.MeshStandardMaterial({
          color: '#ffffff',
          vertexColors: true,
          roughness: 0.42,
          metalness: 0.72,
        }),
      );
      const bulbMat = new THREE.MeshStandardMaterial({
        color: '#ff4d4d',
        emissive: '#ff2222',
        emissiveIntensity: 3.0,
        roughness: 0.2,
      });
      this.beaconBulbMat = bulbMat;
      this.addInstancedProps(props.beaconBulbGeo, layout.beaconMasts, bulbMat);
    }

    if (layout.rooftopSigns.length > 0) {
      this.buildRooftopSigns(layout.rooftopSigns);
    }

    scene.add(this.root);
    this.applyLightingPreset(initialPreset);
    return layout;
  }

  /** 按昼夜时段联动摩天航空红闪灯球与楼顶霓虹大字发光强度 */
  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    if (this.beaconBulbMat) {
      this.beaconBulbMat.emissiveIntensity = isDusk ? 3.2 : 0.65;
    }
    if (this.signFaceMat) {
      this.signFaceMat.emissiveIntensity = isDusk ? 1.55 : 0.14;
    }
  }

  /** 返回不投射阴影的屋顶静态套件 InstancedMesh，供实例级视锥剔除复用 */
  public getCullableInstancedMeshes(): readonly THREE.InstancedMesh[] {
    return this.cullableInstancedMeshes;
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.cullableInstancedMeshes.length = 0;
    this.beaconBulbMat = null;
    this.signFaceMat = null;
    this.root.removeFromParent();
  }

  private addInstancedProps(
    geometry: THREE.BufferGeometry,
    placements: RooftopPropPlacement[],
    material: THREE.MeshStandardMaterial,
  ): void {
    if (placements.length === 0) {
      geometry.dispose();
      material.dispose();
      return;
    }
    const inst = new THREE.InstancedMesh(geometry, material, placements.length);
    inst.castShadow = false;
    inst.receiveShadow = true;
    inst.frustumCulled = false;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < placements.length; i += 1) {
      const p = placements[i];
      dummy.position.set(p.x, p.y, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(p.scale, p.scale, p.scale);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();

    this.root.add(inst);
    this.cullableInstancedMeshes.push(inst);
    this.disposables.push(geometry, material);
  }

  /** 构建楼顶镂空立体发光大字与背后纤细钢桁架支撑结构 */
  private buildRooftopSigns(signs: RooftopSignPlacement[]): void {
    const trussBuf: ColoredBuffers = { positions: [], normals: [], uvs: [], colors: [], indices: [] };
    const faceBuf: SignBuffers = { positions: [], normals: [], uvs: [], indices: [] };
    const steelRgb: [number, number, number] = [0.16, 0.19, 0.24];

    for (const sign of signs) {
      const hw = sign.width * 0.5;
      const hh = sign.height * 0.5;
      const cosY = Math.cos(sign.yaw);
      const sinY = Math.sin(sign.yaw);
      const toW = (lx: number, ly: number, lz: number): [number, number, number] => [
        sign.x + lx * cosY + lz * sinY,
        sign.y + ly,
        sign.z - lx * sinY + lz * cosY,
      ];

      // 背后水平横桁条与落地立柱（直接扎根屋顶板防悬空）
      for (const railY of [sign.y + hh * 0.35, sign.y + sign.height - hh * 0.32]) {
        const [rx, ry, rz] = toW(0, railY - sign.y, -0.24);
        appendBoxBar(trussBuf, rx, ry, rz, sign.width * 0.94, 0.11, 0.11, sign.yaw, steelRgb);
      }
      const postCount = sign.width >= 16 ? 4 : 3;
      const postH = sign.height + 1.35;
      for (let pi = 0; pi < postCount; pi += 1) {
        const t = postCount > 1 ? pi / (postCount - 1) - 0.5 : 0;
        const lx = t * sign.width * 0.86;
        const [px, py, pz] = toW(lx, postH * 0.5 - 1.35, -0.28);
        appendBoxBar(trussBuf, px, py, pz, 0.13, postH, 0.13, sign.yaw, steelRgb);
        // 后向防风脚撑钢梁
        const [bx, by, bz] = toW(lx, -0.72, -0.78);
        appendBoxBar(trussBuf, bx, by, bz, 0.11, 0.12, 1.05, sign.yaw, steelRgb);
      }

      // 透明镂空大字双面贴片（正面朝向街区/江面，背面辅助剪影无黑箱）
      const col = sign.slotIndex % SIGN_ATLAS_COLS;
      const row = Math.floor(sign.slotIndex / SIGN_ATLAS_COLS);
      const uMin = col / SIGN_ATLAS_COLS;
      const uMax = (col + 1) / SIGN_ATLAS_COLS;
      const vTop = 1 - row / SIGN_ATLAS_ROWS;
      const vBot = 1 - (row + 1) / SIGN_ATLAS_ROWS;

      const pushFace = (zOff: number, flip: boolean): void => {
        const base = faceBuf.positions.length / 3;
        const c0 = toW(flip ? hw : -hw, 0, zOff);
        const c1 = toW(flip ? -hw : hw, 0, zOff);
        const c2 = toW(flip ? -hw : hw, sign.height, zOff);
        const c3 = toW(flip ? hw : -hw, sign.height, zOff);
        const nx = flip ? -sinY : sinY;
        const nz = flip ? -cosY : cosY;
        faceBuf.positions.push(
          c0[0], c0[1], c0[2],
          c1[0], c1[1], c1[2],
          c2[0], c2[1], c2[2],
          c3[0], c3[1], c3[2],
        );
        for (let k = 0; k < 4; k += 1) {
          faceBuf.normals.push(nx, 0, nz);
        }
        faceBuf.uvs.push(uMin, vBot, uMax, vBot, uMax, vTop, uMin, vTop);
        faceBuf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      };

      pushFace(0.02, false);
      pushFace(-0.04, true);
    }

    const trussGeo = new THREE.BufferGeometry();
    trussGeo.setAttribute('position', new THREE.Float32BufferAttribute(trussBuf.positions, 3));
    trussGeo.setAttribute('normal', new THREE.Float32BufferAttribute(trussBuf.normals, 3));
    trussGeo.setAttribute('uv', new THREE.Float32BufferAttribute(trussBuf.uvs, 2));
    trussGeo.setAttribute('color', new THREE.Float32BufferAttribute(trussBuf.colors, 3));
    trussGeo.setIndex(trussBuf.indices);
    trussGeo.computeBoundingSphere();

    const trussMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      roughness: 0.52,
      metalness: 0.72,
    });
    const trussMesh = new THREE.Mesh(trussGeo, trussMat);
    trussMesh.frustumCulled = false;

    const atlasTex = buildRooftopSignAtlas();
    const faceGeo = new THREE.BufferGeometry();
    faceGeo.setAttribute('position', new THREE.Float32BufferAttribute(faceBuf.positions, 3));
    faceGeo.setAttribute('normal', new THREE.Float32BufferAttribute(faceBuf.normals, 3));
    faceGeo.setAttribute('uv', new THREE.Float32BufferAttribute(faceBuf.uvs, 2));
    faceGeo.setIndex(faceBuf.indices);
    faceGeo.computeBoundingSphere();

    const faceMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: atlasTex,
      emissive: '#ffffff',
      emissiveMap: atlasTex,
      emissiveIntensity: 1.55,
      alphaTest: 0.36,
      roughness: 0.28,
      metalness: 0.16,
    });
    this.signFaceMat = faceMat;

    const faceMesh = new THREE.Mesh(faceGeo, faceMat);
    faceMesh.frustumCulled = false;

    this.root.add(trussMesh, faceMesh);
    this.disposables.push(trussGeo, trussMat, atlasTex, faceGeo, faceMat);
  }
}
