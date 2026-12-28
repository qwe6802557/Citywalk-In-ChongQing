import * as THREE from 'three';
import {
  createCityTextureLibrary,
  type CityTextureLibrary,
  type FacadeTextureSet,
} from '@/engine/world/materials/ProceduralTextureFactory';
import {
  applyBuildingBoxUvs,
  applyWorldPlanarUvs,
} from '@/engine/world/materials/WorldUvProjector';
import type { LightingPreset } from '@/game/types';

interface EmissiveControlEntry {
  material: THREE.MeshStandardMaterial;
  duskIntensity: number;
  dayIntensity: number;
}

/**
 * 在渝中半岛 GLB 加载完成后批量升级全城材质与 UV：
 * - 为 430+ 建筑群与李子坝穿楼大楼投影真实米制立面贴图与夜间万家灯火
 * - 为柏油路面、青石梯坎、山体地形与两江江面接入 PBR 微细节与流动水波法线
 * - 精准标定李子坝站厅顶棚、洪崖洞、来福士与千厮门在昼夜时段下的自发光强度，根除过曝死白块
 */
export class CityMaterialUpgrader {
  private readonly textures: CityTextureLibrary;
  private readonly emissiveControls: EmissiveControlEntry[] = [];
  private waterMaterial: THREE.MeshStandardMaterial | null = null;

  constructor() {
    this.textures = createCityTextureLibrary();
  }

  /** 遍历视觉场景根节点并完成 UV 投影、PBR 纹理装配与昼夜发光表登记 */
  public upgradeWorldRoot(visualRoot: THREE.Object3D, initialPreset: LightingPreset): void {
    const processedMaterials = new Set<THREE.Material>();

    visualRoot.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }

      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const matNames = mats.map((m) => m?.name ?? '');

      if (node.name.startsWith('Vis_Bldg_GlassTowers') || matNames.includes('Mat_Bldg_GlassTower')) {
        applyBuildingBoxUvs(node, 26, 28);
      } else if (
        node.name.startsWith('Vis_Bldg_ModernMidrise') ||
        matNames.includes('Mat_Bldg_ModernMidrise')
      ) {
        applyBuildingBoxUvs(node, 22, 26);
      } else if (
        node.name.startsWith('Vis_Bldg_HillsideBlocks') ||
        matNames.includes('Mat_Bldg_HillsideBlock') ||
        matNames.includes('Mat_LZB_CreamFacade')
      ) {
        applyBuildingBoxUvs(node, 22, 26);
      } else if (matNames.includes('Mat_HYD_CliffStone')) {
        applyBuildingBoxUvs(node, 10, 10);
      } else if (
        node.name.startsWith('Vis_Roads_Yuzhong') ||
        node.name.startsWith('Vis_Bridges_Yuzhong') ||
        matNames.includes('Mat_Road_Asphalt') ||
        matNames.includes('Mat_Bridge_Deck')
      ) {
        applyWorldPlanarUvs(node, 8);
      } else if (node.name.startsWith('Vis_Steps_Yuzhong') || matNames.includes('Mat_Mountain_Steps')) {
        applyWorldPlanarUvs(node, 6);
      } else if (
        node.name.startsWith('Vis_Terrain_Yuzhong') ||
        matNames.includes('Mat_Terrain_Yuzhong')
      ) {
        applyWorldPlanarUvs(node, 32);
      } else if (
        node.name.startsWith('Vis_Water_TwoRivers') ||
        matNames.includes('Mat_TwoRivers_Water')
      ) {
        applyWorldPlanarUvs(node, 48);
      }

      for (const rawMat of mats) {
        if (!(rawMat instanceof THREE.MeshStandardMaterial) || processedMaterials.has(rawMat)) {
          continue;
        }
        processedMaterials.add(rawMat);
        this.upgradeMaterial(rawMat);
      }
    });

    this.applyLightingPreset(initialPreset);
  }

  /** 按昼夜时段同步切换建筑万家灯火、地标灯带与江面反射色温 */
  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';

    for (const entry of this.emissiveControls) {
      entry.material.emissiveIntensity = isDusk ? entry.duskIntensity : entry.dayIntensity;
    }

    if (this.waterMaterial) {
      this.waterMaterial.color.set(isDusk ? '#102236' : '#2a5a78');
      this.waterMaterial.envMapIntensity = isDusk ? 1.85 : 1.35;
    }
  }

  /** 驱动嘉陵江与长江交汇水面微浪法线平滑流动 */
  public update(elapsedSeconds: number): void {
    const waterNormal = this.textures.waterNormalMap;
    waterNormal.offset.set(elapsedSeconds * 0.022, elapsedSeconds * 0.014);
  }

  public dispose(): void {
    this.textures.dispose();
  }

  private upgradeMaterial(mat: THREE.MeshStandardMaterial): void {
    switch (mat.name) {
      case 'Mat_Bldg_GlassTower':
        this.applyFacadePbr(mat, this.textures.glassTower, 0.35, 1.35, 1.35);
        break;
      case 'Mat_Bldg_ModernMidrise':
        this.applyFacadePbr(mat, this.textures.modernMidrise, 0.14, 0.95, 1.25);
        break;
      case 'Mat_Bldg_HillsideBlock':
        this.applyFacadePbr(mat, this.textures.hillsideBlock, 0.06, 0.72, 1.15);
        break;
      case 'Mat_LZB_CreamFacade':
        // 为李子坝 15 层穿楼商住大楼赋予真实重庆居民楼窗格与暖光立面，告别纯暗灰方块
        this.applyFacadePbr(mat, this.textures.hillsideBlock, 0.08, 0.78, 1.15);
        break;
      case 'Mat_Road_Asphalt':
      case 'Mat_Bridge_Deck':
        mat.color.set('#ffffff');
        mat.map = this.textures.asphaltMap;
        mat.roughnessMap = this.textures.asphaltRoughness;
        mat.bumpMap = this.textures.asphaltBump;
        mat.bumpScale = 0.05;
        mat.roughness = 0.88;
        mat.metalness = 0.06;
        mat.envMapIntensity = 0.75;
        mat.needsUpdate = true;
        break;
      case 'Mat_Mountain_Steps':
        mat.color.set('#d5dce2');
        mat.map = this.textures.bluestoneMap;
        mat.roughness = 0.84;
        mat.metalness = 0.04;
        mat.needsUpdate = true;
        break;
      case 'Mat_Terrain_Yuzhong':
        mat.color.set('#e2ddd3');
        mat.map = this.textures.terrainDetailMap;
        mat.bumpMap = this.textures.terrainDetailMap;
        mat.bumpScale = 0.08;
        mat.roughness = 0.94;
        mat.metalness = 0.02;
        mat.envMapIntensity = 0.55;
        mat.needsUpdate = true;
        break;
      case 'Mat_HYD_CliffStone':
        mat.color.set('#7a7268');
        mat.map = this.textures.bluestoneMap;
        mat.bumpMap = this.textures.bluestoneMap;
        mat.bumpScale = 0.09;
        mat.roughness = 0.9;
        mat.needsUpdate = true;
        break;
      case 'Mat_TwoRivers_Water':
        mat.color.set('#102236');
        mat.normalMap = this.textures.waterNormalMap;
        mat.normalScale.set(0.38, 0.38);
        mat.roughness = 0.11;
        mat.metalness = 0.34;
        mat.envMapIntensity = 1.85;
        mat.needsUpdate = true;
        this.waterMaterial = mat;
        break;
      case 'Mat_RFC_SailCurtainGlass':
      case 'Mat_WFC_SapphireGlass':
        mat.roughness = 0.14;
        mat.metalness = 0.72;
        mat.envMapIntensity = 1.65;
        mat.needsUpdate = true;
        break;
      case 'Mat_LZB_StationWarmGlow':
        // 压低穿楼站厅大面积顶棚过曝强度，保留暖色站台深邃内透氛围而不再刺眼泛黄
        mat.color.set('#8c5a34');
        mat.emissive.set('#d68438');
        this.emissiveControls.push({ material: mat, duskIntensity: 0.46, dayIntensity: 0.1 });
        break;
      case 'Mat_HYD_WarmWindowGlow':
        this.emissiveControls.push({ material: mat, duskIntensity: 1.85, dayIntensity: 0.18 });
        break;
      case 'Mat_HYD_CrimsonLantern':
        this.emissiveControls.push({ material: mat, duskIntensity: 1.65, dayIntensity: 0.25 });
        break;
      case 'Mat_RFC_SkyGardenGlow':
        // 日间压低来福士发光条避免像黄胶带，暮色与 Bloom 协同呈现水晶连廊内透
        this.emissiveControls.push({ material: mat, duskIntensity: 1.45, dayIntensity: 0.14 });
        break;
      case 'Mat_Skyline_AmberGlow':
        // 压抑千厮门大桥与天际线过曝白条，暮色呈克制暖琥珀勾边
        mat.emissive.set('#e68a2e');
        this.emissiveControls.push({ material: mat, duskIntensity: 1.05, dayIntensity: 0.12 });
        break;
      case 'Mat_JFB_ClockGlow':
        this.emissiveControls.push({ material: mat, duskIntensity: 1.4, dayIntensity: 0.28 });
        break;
      default:
        break;
    }
  }

  private applyFacadePbr(
    mat: THREE.MeshStandardMaterial,
    set: FacadeTextureSet,
    metalness: number,
    envMapIntensity: number,
    duskEmissive: number,
  ): void {
    mat.color.set('#ffffff');
    mat.map = set.map;
    mat.roughnessMap = set.roughnessMap;
    mat.emissive.set('#ffffff');
    mat.emissiveMap = set.emissiveMap;
    mat.roughness = 0.9;
    mat.metalness = metalness;
    mat.envMapIntensity = envMapIntensity;
    mat.needsUpdate = true;
    this.emissiveControls.push({
      material: mat,
      duskIntensity: duskEmissive,
      dayIntensity: 0.0,
    });
  }
}
