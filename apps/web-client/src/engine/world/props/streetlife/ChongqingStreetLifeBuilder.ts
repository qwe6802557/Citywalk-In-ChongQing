import * as THREE from 'three';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import type { CopingSegment } from '@/engine/world/props/RoadRetainingWallBuilder';
import type { StreetFurnitureLayout } from '@/engine/world/props/furniture/StreetFurnitureLayout';
import {
  computeChongqingStreetLifeLayout,
  type BinjiangRibbonChain,
  type ChongqingStreetLifeLayout,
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
  private stepGlowMat: THREE.MeshStandardMaterial | null = null;
  private binjiangGlowMat: THREE.MeshStandardMaterial | null = null;
  private busShelterGlowMat: THREE.MeshStandardMaterial | null = null;
  private hotpotGlowMat: THREE.MeshStandardMaterial | null = null;
  private kioskGlowMat: THREE.MeshStandardMaterial | null = null;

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
  ): ChongqingStreetLifeLayout {
    const layout = computeChongqingStreetLifeLayout(
      pack,
      viewpoints,
      furniture,
      copingSegments,
      sampleTerrainY,
      sampleVisualGround,
    );
    this.root.name = 'Chongqing_Street_Life';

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
      this.kioskGlowMat.emissiveIntensity = isDusk ? 1.38 : 0.14;
    }
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.stepGlowMat = null;
    this.binjiangGlowMat = null;
    this.busShelterGlowMat = null;
    this.hotpotGlowMat = null;
    this.kioskGlowMat = null;
    this.root.removeFromParent();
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
        if (i === pts.length - 2 && distAcc > 0.7) {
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
      true,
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
      true,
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
      true,
    );
    const kioskGlowMat = new THREE.MeshStandardMaterial({
      color: '#fff0c2',
      vertexColors: true,
      emissive: '#ffc15e',
      emissiveIntensity: 1.65,
      roughness: 0.25,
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
  }
}
