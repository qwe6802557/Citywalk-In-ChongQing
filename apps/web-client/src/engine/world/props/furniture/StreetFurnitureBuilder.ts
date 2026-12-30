import * as THREE from 'three';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import {
  buildContinuousRailBeamGeometry,
  buildLampBulbGeometry,
  buildLampHaloGeometry,
  buildLampHaloTexture,
  buildLampPoleGeometry,
  buildVerticalRailPostGeometry,
} from '@/engine/world/props/furniture/StreetFurnitureGeometries';
import {
  computeStreetFurnitureLayout,
  type GuardrailChain,
  type HillsideShrubPlacement,
  type HuangjueTreePlacement,
  type StreetFurnitureLayout,
  type StreetLampPlacement,
} from '@/engine/world/props/furniture/StreetFurnitureLayout';
import type { LightingPreset } from '@/game/types';

/** Blender 5.1 导出的高精黄桷树与山城灌木合批几何包 */
export interface SculptedFoliageGeometries {
  trunkGeo: THREE.BufferGeometry;
  canopyGeo: THREE.BufferGeometry;
  shrubGeo: THREE.BufferGeometry;
}

/**
 * 重庆全城街头烟火气 InstancedMesh 道具系统：
 * - 主次干道与跨江大桥弧臂路灯（带暮色暖光晕与 4 盏动态近景实光池）
 * - 跨江大桥双横梁金属防撞护栏与山城临崖段镀锌波形防撞护栏
 * - 重庆市树黄桷树伞状行道绿荫
 * 所有全城合批 InstancedMesh 均禁用原点小包围球视锥误裁剪并重算实例包围球，确保任意地标视角完整可见
 */
export class StreetFurnitureBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private readonly lampHeads: THREE.Vector3[] = [];
  private readonly nearbyLights: THREE.PointLight[] = [];
  private readonly lastLightFocus = new THREE.Vector3(1e9, 1e9, 1e9);

  private lampBulbMat: THREE.MeshStandardMaterial | null = null;
  private lampHaloMesh: THREE.InstancedMesh | null = null;
  private isDusk = true;

  public build(
    scene: THREE.Scene,
    pack: RadarPackData,
    viewpoints: LandmarkViewpoint[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    initialPreset: LightingPreset,
    foliage: SculptedFoliageGeometries,
    signalPoles: ReadonlyArray<{ x: number; y: number; z: number }> = [],
  ): StreetFurnitureLayout {
    const layout = computeStreetFurnitureLayout(pack, viewpoints, sampleTerrainY, signalPoles);
    this.buildLamps(layout.lamps);
    this.buildGuardrailChains(layout.bridgeRailChains, true);
    this.buildGuardrailChains(layout.cliffRailChains, false);
    this.buildTreesAndShrubs(layout.trees, layout.shrubs, foliage);
    this.setupDynamicLampLightPool();

    scene.add(this.root);
    this.applyLightingPreset(initialPreset);
    return layout;
  }

  /** 按昼夜时段联动路灯灯罩自发光、柔和暖黄光晕显隐与近景实光池强度 */
  public applyLightingPreset(preset: LightingPreset): void {
    this.isDusk = preset === 'dusk';
    if (this.lampBulbMat) {
      this.lampBulbMat.emissiveIntensity = this.isDusk ? 2.6 : 0.04;
    }
    if (this.lampHaloMesh) {
      this.lampHaloMesh.visible = this.isDusk;
    }
    for (const light of this.nearbyLights) {
      if (!this.isDusk) {
        light.intensity = 0;
      }
    }
    this.lastLightFocus.set(1e9, 1e9, 1e9);
  }

  /** 将 4 盏无阴影暖琥珀 PointLight 平滑吸附至玩家周围最近的路灯灯头下方 */
  public update(focusPos: THREE.Vector3): void {
    if (!this.isDusk || this.lampHeads.length === 0 || this.nearbyLights.length === 0) {
      return;
    }
    if (focusPos.distanceToSquared(this.lastLightFocus) < 16) {
      return;
    }
    this.lastLightFocus.copy(focusPos);

    const maxRangeSq = 55 * 55;
    const pickedIndices: number[] = [];
    const pickedDists: number[] = [];
    const poolCount = this.nearbyLights.length;

    for (let i = 0; i < this.lampHeads.length; i += 1) {
      const dSq = this.lampHeads[i].distanceToSquared(focusPos);
      if (dSq > maxRangeSq) {
        continue;
      }
      if (pickedIndices.length < poolCount) {
        pickedIndices.push(i);
        pickedDists.push(dSq);
      } else {
        let worstIdx = 0;
        for (let k = 1; k < poolCount; k += 1) {
          if (pickedDists[k] > pickedDists[worstIdx]) {
            worstIdx = k;
          }
        }
        if (dSq < pickedDists[worstIdx]) {
          pickedIndices[worstIdx] = i;
          pickedDists[worstIdx] = dSq;
        }
      }
    }

    for (let k = 0; k < poolCount; k += 1) {
      const light = this.nearbyLights[k];
      if (k < pickedIndices.length) {
        const hp = this.lampHeads[pickedIndices[k]];
        light.position.set(hp.x, hp.y - 0.5, hp.z);
        light.intensity = 18;
      } else {
        light.intensity = 0;
      }
    }
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.lampHeads.length = 0;
    this.nearbyLights.length = 0;
  }

  private buildLamps(lamps: StreetLampPlacement[]): void {
    if (lamps.length === 0) {
      return;
    }

    const poleGeom = buildLampPoleGeometry();
    const poleMat = new THREE.MeshStandardMaterial({
      color: '#343d49',
      roughness: 0.44,
      metalness: 0.72,
    });
    const poleInst = new THREE.InstancedMesh(poleGeom, poleMat, lamps.length);
    poleInst.castShadow = true;
    poleInst.receiveShadow = true;
    poleInst.frustumCulled = false;

    const bulbGeom = buildLampBulbGeometry();
    const bulbMat = new THREE.MeshStandardMaterial({
      color: '#fff4d6',
      emissive: '#ffb854',
      emissiveIntensity: 2.6,
      roughness: 0.22,
    });
    const bulbInst = new THREE.InstancedMesh(bulbGeom, bulbMat, lamps.length);
    bulbInst.frustumCulled = false;
    this.lampBulbMat = bulbMat;

    const haloGeom = buildLampHaloGeometry();
    const haloTex = buildLampHaloTexture();
    const haloMat = new THREE.MeshBasicMaterial({
      map: haloTex,
      transparent: true,
      opacity: 0.68,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const haloInst = new THREE.InstancedMesh(haloGeom, haloMat, lamps.length);
    haloInst.frustumCulled = false;
    this.lampHaloMesh = haloInst;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < lamps.length; i += 1) {
      const lp = lamps[i];
      dummy.position.set(lp.x, lp.y, lp.z);
      dummy.rotation.set(0, lp.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();

      poleInst.setMatrixAt(i, dummy.matrix);
      bulbInst.setMatrixAt(i, dummy.matrix);
      haloInst.setMatrixAt(i, dummy.matrix);
      this.lampHeads.push(new THREE.Vector3(lp.headX, lp.headY, lp.headZ));
    }

    poleInst.instanceMatrix.needsUpdate = true;
    bulbInst.instanceMatrix.needsUpdate = true;
    haloInst.instanceMatrix.needsUpdate = true;
    poleInst.computeBoundingSphere();
    bulbInst.computeBoundingSphere();
    haloInst.computeBoundingSphere();

    this.root.add(poleInst, bulbInst, haloInst);
    this.disposables.push(poleGeom, poleMat, bulbGeom, bulbMat, haloGeom, haloTex, haloMat);
  }

  /** 构建连续顺滑斜接横梁 + 严格竖直等距立柱护栏（消除立柱歪倒、拉宽与断牙） */
  private buildGuardrailChains(chains: GuardrailChain[], isBridge: boolean): void {
    if (chains.length === 0) {
      return;
    }

    const bars = isBridge
      ? [
          { yCenter: 0.56, height: 0.08, width: 0.1 },
          { yCenter: 0.28, height: 0.06, width: 0.08 },
        ]
      : [
          { yCenter: 0.64, height: 0.26, width: 0.1 },
          { yCenter: 0.34, height: 0.07, width: 0.07 },
        ];

    const beamGeom = buildContinuousRailBeamGeometry(chains, bars);
    const beamMat = new THREE.MeshStandardMaterial({
      color: isBridge ? '#98a6b5' : '#cbd5e1',
      roughness: isBridge ? 0.36 : 0.42,
      metalness: isBridge ? 0.68 : 0.58,
    });
    const beamMesh = new THREE.Mesh(beamGeom, beamMat);
    beamMesh.receiveShadow = true;
    beamMesh.castShadow = false;
    beamMesh.frustumCulled = false;
    this.root.add(beamMesh);

    const postSpacing = isBridge ? 2.8 : 3.0;
    const postPositions: Array<{ x: number; y: number; z: number; yaw: number }> = [];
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
        const yaw = Math.atan2(dx, dz);
        if (i === 0) {
          postPositions.push({ x: a[0], y: a[1], z: a[2], yaw });
        }
        let cursor = postSpacing - distAcc;
        while (cursor <= horiz) {
          const t = cursor / horiz;
          postPositions.push({
            x: a[0] + dx * t,
            y: a[1] + dy * t,
            z: a[2] + dz * t,
            yaw,
          });
          cursor += postSpacing;
        }
        distAcc = (distAcc + horiz) % postSpacing;
        if (i === pts.length - 2) {
          const prev = postPositions[postPositions.length - 1];
          const endDist = prev ? Math.hypot(b[0] - prev.x, b[2] - prev.z) : Infinity;
          if (endDist > 0.25) {
            postPositions.push({ x: b[0], y: b[1], z: b[2], yaw });
          }
        }
      }
    }

    const postGeom = buildVerticalRailPostGeometry(isBridge);
    const postMat = new THREE.MeshStandardMaterial({
      color: isBridge ? '#64748b' : '#7b8794',
      roughness: 0.48,
      metalness: 0.64,
    });
    const postInst = new THREE.InstancedMesh(postGeom, postMat, Math.max(1, postPositions.length));
    postInst.receiveShadow = true;
    postInst.castShadow = true;
    postInst.frustumCulled = false;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < postPositions.length; i += 1) {
      const p = postPositions[i];
      dummy.position.set(p.x, p.y, p.z);
      // 严格仅绕 Y 轴朝向路线切线，保证全城山坡上所有立柱 100% 垂直于重力方向
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      postInst.setMatrixAt(i, dummy.matrix);
    }
    postInst.instanceMatrix.needsUpdate = true;
    postInst.computeBoundingSphere();

    this.root.add(postInst);
    this.disposables.push(beamGeom, beamMat, postGeom, postMat);
  }

  private loadPbrTexture(url: string, isColor: boolean): THREE.Texture {
    const tex = new THREE.TextureLoader().load(url);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 8;
    tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    this.disposables.push(tex);
    return tex;
  }

  /** 使用 Blender 5.1 雕刻的高精黄桷树（板根/气生根/多簇伞冠）与山坡灌木丛 3 次 Draw Call 合批渲染 */
  private buildTreesAndShrubs(
    trees: HuangjueTreePlacement[],
    shrubs: HillsideShrubPlacement[],
    foliage: SculptedFoliageGeometries,
  ): void {
    const leafMicroNormal = this.loadPbrTexture('/textures/cq_terrain_grass_normal.jpg', false);

    if (trees.length > 0) {
      const barkAlbedo = this.loadPbrTexture('/textures/cq_tree_bark_albedo.jpg', true);
      const barkNormal = this.loadPbrTexture('/textures/cq_tree_bark_normal.jpg', false);
      const barkRough = this.loadPbrTexture('/textures/cq_tree_bark_roughness.jpg', false);

      const trunkMat = new THREE.MeshStandardMaterial({
        color: '#b8aa99',
        map: barkAlbedo,
        normalMap: barkNormal,
        normalScale: new THREE.Vector2(0.85, 0.85),
        roughnessMap: barkRough,
        roughness: 0.92,
        metalness: 0.02,
      });
      const trunkInst = new THREE.InstancedMesh(foliage.trunkGeo, trunkMat, trees.length);
      trunkInst.castShadow = true;
      trunkInst.receiveShadow = true;
      trunkInst.frustumCulled = false;

      const canopyMat = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        normalMap: leafMicroNormal,
        normalScale: new THREE.Vector2(0.42, 0.42),
        roughness: 0.84,
        metalness: 0.02,
        envMapIntensity: 0.72,
      });
      const canopyInst = new THREE.InstancedMesh(foliage.canopyGeo, canopyMat, trees.length);
      canopyInst.castShadow = true;
      canopyInst.receiveShadow = true;
      canopyInst.frustumCulled = false;

      const tints = [
        new THREE.Color('#ffffff'),
        new THREE.Color('#eef6df'),
        new THREE.Color('#dff2e6'),
        new THREE.Color('#f7efd6'),
      ];
      const dummy = new THREE.Object3D();

      for (let i = 0; i < trees.length; i += 1) {
        const tr = trees[i];
        dummy.position.set(tr.x, tr.y, tr.z);
        dummy.rotation.set(0, tr.yaw, 0);
        dummy.scale.set(tr.scaleXZ, tr.scaleY, tr.scaleXZ);
        dummy.updateMatrix();

        trunkInst.setMatrixAt(i, dummy.matrix);
        canopyInst.setMatrixAt(i, dummy.matrix);
        canopyInst.setColorAt(i, tints[tr.tintIndex % tints.length]);
      }

      trunkInst.instanceMatrix.needsUpdate = true;
      canopyInst.instanceMatrix.needsUpdate = true;
      if (canopyInst.instanceColor) {
        canopyInst.instanceColor.needsUpdate = true;
      }
      trunkInst.computeBoundingSphere();
      canopyInst.computeBoundingSphere();

      this.root.add(trunkInst, canopyInst);
      this.disposables.push(foliage.trunkGeo, trunkMat, foliage.canopyGeo, canopyMat);
    }

    if (shrubs.length > 0) {
      const shrubMat = new THREE.MeshStandardMaterial({
        color: '#ffffff',
        vertexColors: true,
        normalMap: leafMicroNormal,
        normalScale: new THREE.Vector2(0.48, 0.48),
        roughness: 0.88,
        metalness: 0.02,
        envMapIntensity: 0.65,
      });
      const shrubInst = new THREE.InstancedMesh(foliage.shrubGeo, shrubMat, shrubs.length);
      shrubInst.castShadow = false;
      shrubInst.receiveShadow = true;
      shrubInst.frustumCulled = false;

      const shrubTints = [
        new THREE.Color('#f0f8e4'),
        new THREE.Color('#dcf0df'),
        new THREE.Color('#eaf4d4'),
        new THREE.Color('#d2ead8'),
      ];
      const dummy = new THREE.Object3D();
      for (let i = 0; i < shrubs.length; i += 1) {
        const sh = shrubs[i];
        dummy.position.set(sh.x, sh.y, sh.z);
        dummy.rotation.set(0, sh.yaw, 0);
        dummy.scale.set(sh.scaleXZ, sh.scaleY, sh.scaleXZ);
        dummy.updateMatrix();

        shrubInst.setMatrixAt(i, dummy.matrix);
        shrubInst.setColorAt(i, shrubTints[sh.tintIndex % shrubTints.length]);
      }
      shrubInst.instanceMatrix.needsUpdate = true;
      if (shrubInst.instanceColor) {
        shrubInst.instanceColor.needsUpdate = true;
      }
      shrubInst.computeBoundingSphere();

      this.root.add(shrubInst);
      this.disposables.push(foliage.shrubGeo, shrubMat);
    }
  }

  private setupDynamicLampLightPool(): void {
    for (let i = 0; i < 4; i += 1) {
      const light = new THREE.PointLight('#ffba66', 0, 28, 1.7);
      light.castShadow = false;
      this.root.add(light);
      this.nearbyLights.push(light);
    }
  }
}
