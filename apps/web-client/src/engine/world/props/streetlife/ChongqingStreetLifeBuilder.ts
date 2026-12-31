import * as THREE from 'three';
import { createContactShadowMaterial } from '@/engine/entities/ContactShadowDecal';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import {
  computeMiterOffsets,
  type CopingSegment,
} from '@/engine/world/props/RoadRetainingWallBuilder';
import type { StreetFurnitureLayout } from '@/engine/world/props/furniture/StreetFurnitureLayout';
import {
  computeChongqingStreetLifeLayout,
  type BinjiangRibbonChain,
  type ChongqingStreetLifeLayout,
  type StepDeckChain,
  type StepHandrailChain,
  type StreetPropPlacement,
  type VisualGroundSample,
} from '@/engine/world/props/streetlife/ChongqingStreetLifeLayout';
import type { LightingPreset } from '@/game/types';

/** Blender 5.1 雕刻并反量化解包后的山城街头烟火道具几何包 */
export interface StreetLifePropGeometries {
  busShelterGeo: THREE.BufferGeometry;
  busShelterGlowGeo: THREE.BufferGeometry;
  hotpotTableGeo: THREE.BufferGeometry;
  hotpotGlowGeo: THREE.BufferGeometry;
  kioskGeo: THREE.BufferGeometry;
  kioskGlowGeo: THREE.BufferGeometry;
  trashBinGeo: THREE.BufferGeometry;
  bollardGeo: THREE.BufferGeometry;
}

interface MeshBuf {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  indices: number[];
}

function createEmptyBuf(): MeshBuf {
  return { positions: [], normals: [], uvs: [], colors: [], indices: [] };
}

function finalizeColoredGeometry(buf: MeshBuf): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(buf.positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(buf.normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uvs, 2));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(buf.colors, 3));
  geo.setIndex(buf.indices);
  geo.computeBoundingSphere();
  return geo;
}

function pushQuad(
  buf: MeshBuf,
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
  // 按期望外法向自动校验绕序，从数学上杜绝任意程序化踏步、裙边或栏杆背面剔除
  const ux = p1[0] - p0[0];
  const uy = p1[1] - p0[1];
  const uz = p1[2] - p0[2];
  const vx = p3[0] - p0[0];
  const vy = p3[1] - p0[1];
  const vz = p3[2] - p0[2];
  const fnx = uy * vz - uz * vy;
  const fny = uz * vx - ux * vz;
  const fnz = ux * vy - uy * vx;
  const flip = fnx * nx + fny * ny + fnz * nz < 0;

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
  if (flip) {
    buf.indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  } else {
    buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

/** 沿任意三维斜坡两点 (a -> b) 生成棱柱栏杆/灯带条，严格支持山城陡坡梯坎与坡道无缝贴合 */
function appendSlopedBeam(
  buf: MeshBuf,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  halfW: number,
  halfH: number,
  rgb: [number, number, number],
): void {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const horiz = Math.hypot(dx, dz);
  if (horiz < 0.05) {
    return;
  }
  const segLen = Math.hypot(dx, dy, dz);
  const rx = -dz / horiz;
  const rz = dx / horiz;

  // 4 个截面角点（右上、右下、左下、左上）
  const a0: [number, number, number] = [ax + rx * halfW, ay + halfH, az + rz * halfW];
  const a1: [number, number, number] = [ax + rx * halfW, ay - halfH, az + rz * halfW];
  const a2: [number, number, number] = [ax - rx * halfW, ay - halfH, az - rz * halfW];
  const a3: [number, number, number] = [ax - rx * halfW, ay + halfH, az - rz * halfW];

  const b0: [number, number, number] = [bx + rx * halfW, by + halfH, bz + rz * halfW];
  const b1: [number, number, number] = [bx + rx * halfW, by - halfH, bz + rz * halfW];
  const b2: [number, number, number] = [bx - rx * halfW, by - halfH, bz - rz * halfW];
  const b3: [number, number, number] = [bx - rx * halfW, by + halfH, bz - rz * halfW];

  pushQuad(buf, a3, b3, b0, a0, 0, 1, 0, segLen, halfW * 2, rgb);
  pushQuad(buf, a1, b1, b2, a2, 0, -1, 0, segLen, halfW * 2, rgb);
  pushQuad(buf, a0, b0, b1, a1, rx, 0, rz, segLen, halfH * 2, rgb);
  pushQuad(buf, a2, b2, b3, a3, -rx, 0, -rz, segLen, halfH * 2, rgb);
}

/** 生成严格竖直立柱/灯帽小方块（保证在陡峭梯坎上 100% 垂直于重力方向） */
function appendVerticalPost(
  buf: MeshBuf,
  x: number,
  yBot: number,
  yTop: number,
  z: number,
  halfS: number,
  rgb: [number, number, number],
): void {
  const h = yTop - yBot;
  if (h <= 0.01) {
    return;
  }
  const x0 = x - halfS;
  const x1 = x + halfS;
  const z0 = z - halfS;
  const z1 = z + halfS;
  pushQuad(buf, [x0, yBot, z1], [x1, yBot, z1], [x1, yTop, z1], [x0, yTop, z1], 0, 0, 1, halfS * 2, h, rgb);
  pushQuad(buf, [x1, yBot, z0], [x0, yBot, z0], [x0, yTop, z0], [x1, yTop, z0], 0, 0, -1, halfS * 2, h, rgb);
  pushQuad(buf, [x1, yBot, z1], [x1, yBot, z0], [x1, yTop, z0], [x1, yTop, z1], 1, 0, 0, halfS * 2, h, rgb);
  pushQuad(buf, [x0, yBot, z0], [x0, yBot, z1], [x0, yTop, z1], [x0, yTop, z0], -1, 0, 0, halfS * 2, h, rgb);
  pushQuad(buf, [x0, yTop, z1], [x1, yTop, z1], [x1, yTop, z0], [x0, yTop, z0], 0, 1, 0, halfS * 2, halfS * 2, rgb);
}

/**
 * 第三枪全城合批渲染构建器（总计仅 12 次 Draw Call 覆盖渝中半岛）：
 * - 山城 120 条梯坎不锈钢双道扶手 + 夜间暖琥珀踏步微光地灯（2 Draw Calls）
 * - 两江 8 km 滨江亲水栏杆 + 双层暖金建筑景观灯带与灯帽（2 Draw Calls）
 * - 5 大类山城街头烟火气高精道具与独立夜间发光层（8 InstancedMesh Draw Calls）
 */
export class ChongqingStreetLifeBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private stepDeckMesh: THREE.Mesh | null = null;
  private stepGlowMat: THREE.MeshStandardMaterial | null = null;
  private binjiangGlowMat: THREE.MeshStandardMaterial | null = null;
  private busShelterGlowMat: THREE.MeshStandardMaterial | null = null;
  private hotpotGlowMat: THREE.MeshStandardMaterial | null = null;
  private kioskGlowMat: THREE.MeshStandardMaterial | null = null;

  public getStepDeckMesh(): THREE.Mesh | null {
    return this.stepDeckMesh;
  }

  public build(
    scene: THREE.Scene,
    pack: RadarPackData,
    viewpoints: LandmarkViewpoint[],
    furniture: StreetFurnitureLayout,
    copingSegments: CopingSegment[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    sampleVisualGround: (worldX: number, worldZ: number) => VisualGroundSample | null,
    props: StreetLifePropGeometries,
    initialPreset: LightingPreset,
    signalPoles: ReadonlyArray<{ x: number; y: number; z: number }> = [],
  ): ChongqingStreetLifeLayout {
    const layout = computeChongqingStreetLifeLayout(
      pack,
      viewpoints,
      furniture,
      copingSegments,
      sampleTerrainY,
      sampleVisualGround,
      signalPoles,
    );
    this.root.name = 'Chongqing_Street_Life';
    this.stepDeckMesh = null;

    this.buildStepDecks(layout.stepDeckChains, sampleTerrainY);
    this.buildStepHandrails(layout.stepHandrailChains);
    this.buildBinjiangRibbons(layout.binjiangRibbonChains);
    this.buildInstancedStreetProps(layout, props);

    scene.add(this.root);
    this.applyLightingPreset(initialPreset);
    return layout;
  }

  /** 按昼夜时段联动滨江双层暖金灯带、梯坎踏步灯、公交灯箱、报刊亭与露天火锅串灯亮度 */
  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    if (this.stepGlowMat) {
      this.stepGlowMat.emissiveIntensity = isDusk ? 1.45 : 0.1;
      this.stepGlowMat.color.set(isDusk ? '#f0be6a' : '#7b8490');
    }
    if (this.binjiangGlowMat) {
      this.binjiangGlowMat.emissiveIntensity = isDusk ? 1.05 : 0.06;
      this.binjiangGlowMat.color.set(isDusk ? '#d49b4b' : '#736858');
    }
    if (this.busShelterGlowMat) {
      this.busShelterGlowMat.emissiveIntensity = isDusk ? 1.35 : 0.16;
    }
    if (this.hotpotGlowMat) {
      this.hotpotGlowMat.emissiveIntensity = isDusk ? 1.85 : 0.12;
    }
    if (this.kioskGlowMat) {
      this.kioskGlowMat.emissiveIntensity = isDusk ? 0.92 : 0.16;
    }
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.stepDeckMesh = null;
    this.stepGlowMat = null;
    this.binjiangGlowMat = null;
    this.busShelterGlowMat = null;
    this.hotpotGlowMat = null;
    this.kioskGlowMat = null;
    this.root.removeFromParent();
  }

  /** 生成重庆街头便民报刊亭货架、窗框格栅与饮品冷饮陈列纹理，替代纯白过曝色块 */
  private buildKioskStorefrontTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext('2d')!;

    // 暖调室内货架背景
    const bg = ctx.createLinearGradient(0, 0, 0, 256);
    bg.addColorStop(0, '#4e3c2c');
    bg.addColorStop(0.55, '#7a5c3c');
    bg.addColorStop(1, '#3b2c20');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 256, 256);

    // 上下三层陈列架与红/蓝/翠绿瓶装冷饮与书报色块
    const bottlePalette = ['#d9462f', '#2563eb', '#10b981', '#f59e0b', '#e2e8f0', '#ea580c'];
    for (let row = 0; row < 3; row += 1) {
      const shelfY = 66 + row * 68;
      ctx.fillStyle = '#2d231b';
      ctx.fillRect(0, shelfY, 256, 9);
      for (let col = 0; col < 10; col += 1) {
        const bx = 10 + col * 24;
        const bh = 28 + ((row * 7 + col * 5) % 16);
        ctx.fillStyle = bottlePalette[(row * 5 + col) % bottlePalette.length];
        ctx.fillRect(bx, shelfY - bh, 15, bh);
        ctx.fillStyle = 'rgba(255, 245, 220, 0.35)';
        ctx.fillRect(bx + 2, shelfY - bh + 3, 4, bh - 8);
      }
    }

    // 顶部暖光灯箱字样横带与深铝窗格竖棂
    ctx.fillStyle = 'rgba(255, 232, 172, 0.24)';
    ctx.fillRect(0, 0, 256, 22);
    ctx.fillStyle = '#1f2937';
    ctx.fillRect(0, 0, 8, 256);
    ctx.fillRect(248, 0, 8, 256);
    ctx.fillRect(124, 0, 8, 256);
    ctx.fillRect(0, 0, 256, 8);
    ctx.fillRect(0, 248, 256, 8);

    // 柔和室内暖光灯管晕染
    const lamp = ctx.createLinearGradient(0, 8, 0, 88);
    lamp.addColorStop(0, 'rgba(255, 234, 176, 0.55)');
    lamp.addColorStop(1, 'rgba(255, 214, 140, 0)');
    ctx.fillStyle = lamp;
    ctx.fillRect(8, 8, 240, 80);

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    this.disposables.push(tex);
    return tex;
  }

  /** 合批构建全城梯坎实心青石条石踏步面、两侧护肩与深扎坡体的混凝土挡墙基础，彻底根除草坡掩埋台阶与裙边悬空 */
  private buildStepDecks(
    chains: StepDeckChain[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
  ): void {
    if (chains.length === 0) {
      return;
    }
    const buf = createEmptyBuf();
    const stoneLightRgb: [number, number, number] = [0.64, 0.67, 0.71];
    const stoneDarkRgb: [number, number, number] = [0.54, 0.57, 0.61];
    const curbRgb: [number, number, number] = [0.46, 0.49, 0.53];
    const skirtRgb: [number, number, number] = [0.36, 0.39, 0.43];
    const minSkirtDepth = 3.45;
    const curbW = 0.2;
    const curbH = 0.08;

    const resolveSkirtBotY = (x: number, topY: number, z: number): number =>
      Math.min(topY - minSkirtDepth, sampleTerrainY(x, z) - 1.8);

    const appendLandingPad = (cx: number, cy: number, cz: number, padR: number): void => {
      const yTop = cy + 0.015;
      const c0: [number, number, number] = [cx - padR, yTop, cz - padR];
      const c1: [number, number, number] = [cx - padR, yTop, cz + padR];
      const c2: [number, number, number] = [cx + padR, yTop, cz + padR];
      const c3: [number, number, number] = [cx + padR, yTop, cz - padR];
      const yBot = Math.min(
        resolveSkirtBotY(c0[0], cy, c0[2]),
        resolveSkirtBotY(c1[0], cy, c1[2]),
        resolveSkirtBotY(c2[0], cy, c2[2]),
        resolveSkirtBotY(c3[0], cy, c3[2]),
      );
      const padSkirtH = Math.max(minSkirtDepth, yTop - yBot);
      pushQuad(buf, c0, c1, c2, c3, 0, 1, 0, padR * 2, padR * 2, stoneLightRgb);
      const sides: Array<[[number, number, number], [number, number, number], number, number]> = [
        [c0, c1, -1, 0],
        [c1, c2, 0, 1],
        [c2, c3, 1, 0],
        [c3, c0, 0, -1],
      ];
      for (const [p0, p1, nx, nz] of sides) {
        const b0: [number, number, number] = [p0[0], yBot, p0[2]];
        const b1: [number, number, number] = [p1[0], yBot, p1[2]];
        pushQuad(buf, p0, p1, b1, b0, nx, 0, nz, padR * 2, padSkirtH, skirtRgb);
      }
    };

    for (const chain of chains) {
      const pts = chain.points;
      const hw = chain.halfWidth;
      let stepCounter = 0;

      // 仅在急弯折返拐角补全实心石阶休息平台；起终点改为与踏步同宽的定向封端裙墙，消除凸出于人行道的巨型方桌
      for (let i = 1; i < pts.length - 1; i += 1) {
        const prev = pts[i - 1];
        const curr = pts[i];
        const next = pts[i + 1];
        const dx0 = curr[0] - prev[0];
        const dz0 = curr[2] - prev[2];
        const dx1 = next[0] - curr[0];
        const dz1 = next[2] - curr[2];
        const l0 = Math.hypot(dx0, dz0);
        const l1 = Math.hypot(dx1, dz1);
        if (l0 > 0.2 && l1 > 0.2 && (dx0 * dx1 + dz0 * dz1) / (l0 * l1) < 0.85) {
          appendLandingPad(curr[0], curr[1], curr[2], hw + 0.08);
        }
      }

      // 起终点与踏步同宽的定向垂直封口立面，令台阶首尾实心入土不留空洞
      if (pts.length >= 2) {
        const capEnds: Array<[[number, number, number], [number, number, number]]> = [
          [pts[0], pts[1]],
          [pts[pts.length - 1], pts[pts.length - 2]],
        ];
        for (const [endPt, adjPt] of capEnds) {
          const edx = adjPt[0] - endPt[0];
          const edz = adjPt[2] - endPt[2];
          const eh = Math.hypot(edx, edz);
          if (eh < 0.1) continue;
          const fnx = -edx / eh;
          const fnz = -edz / eh;
          const erx = -edz / eh;
          const erz = edx / eh;
          const topL: [number, number, number] = [endPt[0] - erx * hw, endPt[1], endPt[2] - erz * hw];
          const topR: [number, number, number] = [endPt[0] + erx * hw, endPt[1], endPt[2] + erz * hw];
          const botYL = resolveSkirtBotY(topL[0], endPt[1], topL[2]);
          const botYR = resolveSkirtBotY(topR[0], endPt[1], topR[2]);
          const botR: [number, number, number] = [topR[0], botYR, topR[2]];
          const botL: [number, number, number] = [topL[0], botYL, topL[2]];
          const capH = Math.max(minSkirtDepth, endPt[1] - Math.min(botYL, botYR));
          pushQuad(buf, topL, topR, botR, botL, fnx, 0, fnz, hw * 2, capH, skirtRgb);
        }
      }

      const leftOutPts = computeMiterOffsets(pts, -1, hw);
      const rightOutPts = computeMiterOffsets(pts, 1, hw);
      const leftInPts = computeMiterOffsets(pts, -1, hw - curbW);
      const rightInPts = computeMiterOffsets(pts, 1, hw - curbW);

      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i];
        const b = pts[i + 1];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        const horiz = Math.hypot(dx, dz);
        if (horiz < 0.25) {
          continue;
        }
        const rx = -dz / horiz;
        const rz = dx / horiz;
        const subCount = Math.max(1, Math.round(horiz / 0.48));
        const lInA = leftInPts[i];
        const lInB = leftInPts[i + 1];
        const rInA = rightInPts[i];
        const rInB = rightInPts[i + 1];

        for (let s = 0; s < subCount; s += 1) {
          const t0 = s / subCount;
          const t1 = (s + 1) / subCount;
          const ay = a[1] + dy * t0;
          const by = a[1] + dy * t1;
          const rgb = stepCounter % 2 === 0 ? stoneLightRgb : stoneDarkRgb;
          stepCounter += 1;

          const pL0: [number, number, number] = [
            lInA[0] + (lInB[0] - lInA[0]) * t0,
            ay,
            lInA[2] + (lInB[2] - lInA[2]) * t0,
          ];
          const pR0: [number, number, number] = [
            rInA[0] + (rInB[0] - rInA[0]) * t0,
            ay,
            rInA[2] + (rInB[2] - rInA[2]) * t0,
          ];
          const pR1: [number, number, number] = [
            rInA[0] + (rInB[0] - rInA[0]) * t1,
            by,
            rInA[2] + (rInB[2] - rInA[2]) * t1,
          ];
          const pL1: [number, number, number] = [
            lInA[0] + (lInB[0] - lInA[0]) * t1,
            by,
            lInA[2] + (lInB[2] - lInA[2]) * t1,
          ];
          pushQuad(buf, pL0, pL1, pR1, pR0, 0, 1, 0, horiz / subCount, (hw - curbW) * 2, rgb);
        }

        // 左右两侧采用连续斜接顶点无缝焊接混凝土护肩与动态扎地基础挡墙裙边，彻底杜绝梯坎弯折处竖向裂隙
        for (const side of [-1, 1] as const) {
          const inPts = side > 0 ? rightInPts : leftInPts;
          const outPts = side > 0 ? rightOutPts : leftOutPts;
          const aIn: [number, number, number] = [inPts[i][0], a[1] + curbH, inPts[i][2]];
          const aOut: [number, number, number] = [outPts[i][0], a[1] + curbH, outPts[i][2]];
          const bOut: [number, number, number] = [outPts[i + 1][0], b[1] + curbH, outPts[i + 1][2]];
          const bIn: [number, number, number] = [inPts[i + 1][0], b[1] + curbH, inPts[i + 1][2]];
          if (side > 0) {
            pushQuad(buf, aIn, bIn, bOut, aOut, 0, 1, 0, horiz, curbW, curbRgb);
          } else {
            pushQuad(buf, aOut, bOut, bIn, aIn, 0, 1, 0, horiz, curbW, curbRgb);
          }

          const aBotY = resolveSkirtBotY(aOut[0], a[1], aOut[2]);
          const bBotY = resolveSkirtBotY(bOut[0], b[1], bOut[2]);
          const segSkirtH = Math.max(minSkirtDepth, Math.max(a[1] - aBotY, b[1] - bBotY));
          const aBot: [number, number, number] = [aOut[0], aBotY, aOut[2]];
          const bBot: [number, number, number] = [bOut[0], bBotY, bOut[2]];
          if (side > 0) {
            pushQuad(buf, aOut, bOut, bBot, aBot, rx, 0, rz, horiz, segSkirtH, skirtRgb);
          } else {
            pushQuad(buf, bOut, aOut, aBot, bBot, -rx, 0, -rz, horiz, segSkirtH, skirtRgb);
          }
        }
      }
    }

    if (buf.indices.length > 0) {
      const geo = finalizeColoredGeometry(buf);
      geo.computeBoundsTree();
      const mat = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.88,
        metalness: 0.04,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = 'Vis_StepDecks_Yuzhong';
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.stepDeckMesh = mesh;
      this.root.add(mesh);
      this.disposables.push(geo, mat);
    }
  }

  /** 合批生成全城 120 条梯坎的不锈钢双道扶手、严格竖直立柱与踏步微光地灯 */
  private buildStepHandrails(chains: StepHandrailChain[]): void {
    if (chains.length === 0) {
      return;
    }
    const steelBuf = createEmptyBuf();
    const glowBuf = createEmptyBuf();
    const steelRgb: [number, number, number] = [0.76, 0.80, 0.84];
    const postRgb: [number, number, number] = [0.56, 0.61, 0.66];
    const warmStepRgb: [number, number, number] = [1.0, 0.78, 0.36];

    const postSpacing = 2.6;
    let lightIdx = 0;

    for (const chain of chains) {
      const pts = chain.points;
      let distAcc = 0;

      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i];
        const b = pts[i + 1];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        const horiz = Math.hypot(dx, dz);
        if (horiz < 0.2) {
          continue;
        }

        // 上扶手圆管与中腰防护杆
        appendSlopedBeam(steelBuf, a[0], a[1] + 0.96, a[2], b[0], b[1] + 0.96, b[2], 0.036, 0.036, steelRgb);
        appendSlopedBeam(steelBuf, a[0], a[1] + 0.48, a[2], b[0], b[1] + 0.48, b[2], 0.024, 0.024, postRgb);

        if (i === 0) {
          appendVerticalPost(steelBuf, a[0], a[1] - 0.25, a[1] + 0.98, a[2], 0.034, postRgb);
        }

        let cursor = postSpacing - distAcc;
        while (cursor <= horiz) {
          const t = cursor / horiz;
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const pz = a[2] + dz * t;
          appendVerticalPost(steelBuf, px, py - 0.25, py + 0.98, pz, 0.034, postRgb);
          // 隔柱内置嵌入式暖琥珀踏步夜灯
          if (lightIdx % 2 === 0) {
            appendVerticalPost(glowBuf, px, py + 0.14, py + 0.34, pz, 0.052, warmStepRgb);
          }
          lightIdx += 1;
          cursor += postSpacing;
        }
        distAcc = (distAcc + horiz) % postSpacing;
        if (i === pts.length - 2 && distAcc > 0.25) {
          appendVerticalPost(steelBuf, b[0], b[1] - 0.25, b[1] + 0.98, b[2], 0.034, postRgb);
        }
      }
    }

    if (steelBuf.indices.length > 0) {
      const geo = finalizeColoredGeometry(steelBuf);
      const mat = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.32,
        metalness: 0.78,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.root.add(mesh);
      this.disposables.push(geo, mat);
    }

    if (glowBuf.indices.length > 0) {
      const glowGeo = finalizeColoredGeometry(glowBuf);
      const glowMat = new THREE.MeshStandardMaterial({
        color: '#ffd580',
        emissive: '#ffb347',
        emissiveIntensity: 2.15,
        roughness: 0.24,
      });
      this.stepGlowMat = glowMat;
      const glowMesh = new THREE.Mesh(glowGeo, glowMat);
      glowMesh.frustumCulled = false;
      this.root.add(glowMesh);
      this.disposables.push(glowGeo, glowMat);
    }
  }

  /** 合批生成嘉陵江与长江滨江临水侧亲水栏杆立柱与双层连续暖金景观灯带 */
  private buildBinjiangRibbons(chains: BinjiangRibbonChain[]): void {
    if (chains.length === 0) {
      return;
    }
    const frameBuf = createEmptyBuf();
    const glowBuf = createEmptyBuf();
    const bronzeRgb: [number, number, number] = [0.22, 0.25, 0.30];
    const jialingGold: [number, number, number] = [1.0, 0.76, 0.32];
    const yangtzeAmber: [number, number, number] = [1.0, 0.84, 0.48];
    const postSpacing = 4.2;

    for (const chain of chains) {
      const pts = chain.points;
      const normals = chain.outwardNormals;
      const lightRgb = chain.isYangtze ? yangtzeAmber : jialingGold;
      let distAcc = 0;

      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i];
        const b = pts[i + 1];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        const horiz = Math.hypot(dx, dz);
        if (horiz < 0.2) {
          continue;
        }
        const [ox, oz] = normals[Math.min(i, normals.length - 1)];

        // 深色亲水栏杆主扶手梁
        appendSlopedBeam(frameBuf, a[0], a[1] + 0.88, a[2], b[0], b[1] + 0.88, b[2], 0.052, 0.042, bronzeRgb);

        // 上层：藏于亲水扶手下沿的纤细暗藏暖金 LED 灯槽（克制精致不糊白）
        appendSlopedBeam(
          glowBuf,
          a[0] + ox * 0.03,
          a[1] + 0.82,
          a[2] + oz * 0.03,
          b[0] + ox * 0.03,
          b[1] + 0.82,
          b[2] + oz * 0.03,
          0.025,
          0.02,
          lightRgb,
        );

        // 下层：滨江防洪堤石沿临水暖金轮廓线（远眺形成两江典雅金带倒影）
        appendSlopedBeam(
          glowBuf,
          a[0] + ox * 0.14,
          a[1] - 0.22,
          a[2] + oz * 0.14,
          b[0] + ox * 0.14,
          b[1] - 0.22,
          b[2] + oz * 0.14,
          0.042,
          0.052,
          lightRgb,
        );

        if (i === 0) {
          appendVerticalPost(frameBuf, a[0], a[1] - 0.24, a[1] + 0.92, a[2], 0.048, bronzeRgb);
          appendVerticalPost(glowBuf, a[0], a[1] + 0.92, a[1] + 0.99, a[2], 0.036, lightRgb);
        }
        let cursor = postSpacing - distAcc;
        while (cursor <= horiz) {
          const t = cursor / horiz;
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const pz = a[2] + dz * t;
          appendVerticalPost(frameBuf, px, py - 0.24, py + 0.92, pz, 0.048, bronzeRgb);
          appendVerticalPost(glowBuf, px, py + 0.92, py + 0.99, pz, 0.036, lightRgb);
          cursor += postSpacing;
        }
        distAcc = (distAcc + horiz) % postSpacing;
        if (i === pts.length - 2 && distAcc > 0.35) {
          appendVerticalPost(frameBuf, b[0], b[1] - 0.24, b[1] + 0.92, b[2], 0.048, bronzeRgb);
          appendVerticalPost(glowBuf, b[0], b[1] + 0.92, b[1] + 0.99, b[2], 0.036, lightRgb);
        }
      }
    }

    if (frameBuf.indices.length > 0) {
      const geo = finalizeColoredGeometry(frameBuf);
      const mat = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.42,
        metalness: 0.68,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.root.add(mesh);
      this.disposables.push(geo, mat);
    }

    if (glowBuf.indices.length > 0) {
      const glowGeo = finalizeColoredGeometry(glowBuf);
      const glowMat = new THREE.MeshStandardMaterial({
        color: '#d49b4b',
        vertexColors: true,
        emissive: '#e5942c',
        emissiveIntensity: 1.05,
        roughness: 0.28,
      });
      this.binjiangGlowMat = glowMat;
      const glowMesh = new THREE.Mesh(glowGeo, glowMat);
      glowMesh.frustumCulled = false;
      this.root.add(glowMesh);
      this.disposables.push(glowGeo, glowMat);
    }
  }

  /** 合批实例化 5 大类山城街头烟火道具及其独立夜间发光灯箱/暖灯层 */
  private buildInstancedStreetProps(
    layout: ChongqingStreetLifeLayout,
    props: StreetLifePropGeometries,
  ): void {
    const addBatch = (
      geo: THREE.BufferGeometry,
      placements: StreetPropPlacement[],
      mat: THREE.MeshStandardMaterial,
      castShadow: boolean,
    ): void => {
      if (placements.length === 0) {
        geo.dispose();
        mat.dispose();
        return;
      }
      const inst = new THREE.InstancedMesh(geo, mat, placements.length);
      inst.castShadow = castShadow;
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
      this.disposables.push(geo, mat);
    };

    // 重庆现代公交候车亭 + 发光线路灯箱
    addBatch(
      props.busShelterGeo,
      layout.busShelters,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.42,
        metalness: 0.56,
      }),
      false,
    );
    const busGlowMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      emissive: '#ccecff',
      emissiveIntensity: 1.55,
      roughness: 0.24,
    });
    this.busShelterGlowMat = busGlowMat;
    addBatch(props.busShelterGlowGeo, layout.busShelters, busGlowMat, false);

    // 山城红伞露天火锅/茶摊桌椅 + 伞下暖黄串灯
    addBatch(
      props.hotpotTableGeo,
      layout.hotpotTables,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.72,
        metalness: 0.14,
      }),
      false,
    );
    const hotpotGlowMat = new THREE.MeshStandardMaterial({
      color: '#ffe5a3',
      vertexColors: true,
      emissive: '#ffb84d',
      emissiveIntensity: 2.4,
      roughness: 0.22,
    });
    this.hotpotGlowMat = hotpotGlowMat;
    addBatch(props.hotpotGlowGeo, layout.hotpotTables, hotpotGlowMat, false);

    // 为露天火锅伞桌与四凳补齐单批次贴地柔和接触 AO 贴片，即使在摩天大楼阴影区内亦呈现扎实接地感
    if (layout.hotpotTables.length > 0) {
      const aoGeo = new THREE.PlaneGeometry(3.2, 3.2);
      aoGeo.rotateX(-Math.PI * 0.5);
      const aoMat = createContactShadowMaterial(0.56);
      const aoInst = new THREE.InstancedMesh(aoGeo, aoMat, layout.hotpotTables.length);
      aoInst.renderOrder = 2;
      aoInst.frustumCulled = false;
      const aoDummy = new THREE.Object3D();
      for (let i = 0; i < layout.hotpotTables.length; i += 1) {
        const p = layout.hotpotTables[i];
        aoDummy.position.set(p.x, p.y + 0.025, p.z);
        aoDummy.rotation.set(0, 0, 0);
        aoDummy.scale.set(p.scale, 1, p.scale);
        aoDummy.updateMatrix();
        aoInst.setMatrixAt(i, aoDummy.matrix);
      }
      aoInst.instanceMatrix.needsUpdate = true;
      aoInst.computeBoundingSphere();
      this.root.add(aoInst);
      this.disposables.push(aoGeo, aoMat);
    }

    // 重庆老城便民报刊/冷饮亭 + 售货窗暖光
    addBatch(
      props.kioskGeo,
      layout.kiosks,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.58,
        metalness: 0.30,
      }),
      false,
    );
    const kioskWindowTex = this.buildKioskStorefrontTexture();
    const kioskGlowMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: kioskWindowTex,
      emissive: '#ffdca0',
      emissiveMap: kioskWindowTex,
      emissiveIntensity: 0.92,
      roughness: 0.34,
      metalness: 0.12,
    });
    this.kioskGlowMat = kioskGlowMat;
    addBatch(props.kioskGlowGeo, layout.kiosks, kioskGlowMat, false);

    // 蓝绿双分类市政果皮箱
    addBatch(
      props.trashBinGeo,
      layout.trashBins,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.46,
        metalness: 0.52,
      }),
      false,
    );

    // 花岗岩步行街石材防撞球
    addBatch(
      props.bollardGeo,
      layout.bollards,
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        roughness: 0.54,
        metalness: 0.18,
      }),
      false,
    );

    this.buildStreetPropShadowProxy(layout);
  }

  /** 将全城红伞火锅桌、便民报刊亭与公交候车亭烘焙为单次 Draw Call 仅阴影网格，修复 WebGPU InstancedMesh 缺影 */
  private buildStreetPropShadowProxy(layout: ChongqingStreetLifeLayout): void {
    const hotpots = layout.hotpotTables;
    const kiosks = layout.kiosks;
    const shelters = layout.busShelters;
    if (hotpots.length === 0 && kiosks.length === 0 && shelters.length === 0) {
      return;
    }

    const umbrellaTop = new THREE.ConeGeometry(1.48, 0.46, 8);
    umbrellaTop.translate(0, 2.34, 0);
    const umbrellaPole = new THREE.CylinderGeometry(0.055, 0.055, 2.2, 5);
    umbrellaPole.translate(0, 1.1, 0);
    const tableBox = new THREE.BoxGeometry(0.95, 0.72, 0.95);
    tableBox.translate(0, 0.36, 0);

    const kioskBox = new THREE.BoxGeometry(2.7, 2.55, 1.9);
    kioskBox.translate(0, 1.28, 0);

    const shelterRoof = new THREE.BoxGeometry(4.3, 0.18, 1.6);
    shelterRoof.translate(0, 2.56, 0);
    const shelterBack = new THREE.BoxGeometry(3.8, 2.45, 0.14);
    shelterBack.translate(0, 1.25, -0.65);

    const hotpotTpls = [umbrellaTop, umbrellaPole, tableBox];
    const kioskTpls = [kioskBox];
    const shelterTpls = [shelterRoof, shelterBack];

    const countParts = (tpls: THREE.BufferGeometry[], n: number): [number, number] => {
      let vc = 0;
      let ic = 0;
      for (const g of tpls) {
        vc += g.getAttribute('position').count * n;
        ic += (g.index ? g.index.count : g.getAttribute('position').count) * n;
      }
      return [vc, ic];
    };
    const [hv, hi] = countParts(hotpotTpls, hotpots.length);
    const [kv, ki] = countParts(kioskTpls, kiosks.length);
    const [sv, si] = countParts(shelterTpls, shelters.length);

    const positions = new Float32Array((hv + kv + sv) * 3);
    const indices = new Uint32Array(hi + ki + si);
    let vCursor = 0;
    let iCursor = 0;

    const bakeList = (tpls: THREE.BufferGeometry[], list: StreetPropPlacement[]): void => {
      for (let idx = 0; idx < list.length; idx += 1) {
        const p = list[idx];
        const c = Math.cos(p.yaw);
        const s = Math.sin(p.yaw);
        const sc = p.scale;
        for (let k = 0; k < tpls.length; k += 1) {
          const tpl = tpls[k];
          const srcPos = tpl.getAttribute('position');
          const baseV = vCursor;
          for (let v = 0; v < srcPos.count; v += 1) {
            const lx = srcPos.getX(v) * sc;
            const ly = srcPos.getY(v) * sc;
            const lz = srcPos.getZ(v) * sc;
            positions[vCursor * 3] = p.x + lx * c + lz * s;
            positions[vCursor * 3 + 1] = p.y + ly;
            positions[vCursor * 3 + 2] = p.z - lx * s + lz * c;
            vCursor += 1;
          }
          if (tpl.index) {
            for (let ii = 0; ii < tpl.index.count; ii += 1) {
              indices[iCursor] = baseV + tpl.index.getX(ii);
              iCursor += 1;
            }
          } else {
            for (let ii = 0; ii < srcPos.count; ii += 1) {
              indices[iCursor] = baseV + ii;
              iCursor += 1;
            }
          }
        }
      }
    };

    bakeList(hotpotTpls, hotpots);
    bakeList(kioskTpls, kiosks);
    bakeList(shelterTpls, shelters);
    for (const g of [...hotpotTpls, ...kioskTpls, ...shelterTpls]) {
      g.dispose();
    }

    const totalShadowVerts = hv + kv + sv;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(totalShadowVerts * 2), 2));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    const mat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      shadowSide: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'Street_Life_ShadowProxy';
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    this.root.add(mesh);
    this.disposables.push(geo, mat);
  }
}
