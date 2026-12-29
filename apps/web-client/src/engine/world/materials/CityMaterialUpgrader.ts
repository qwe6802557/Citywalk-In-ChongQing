import * as THREE from 'three';
import {
  createCityTextureLibrary,
  type CityTextureLibrary,
  type FacadeTextureSet,
} from '@/engine/world/materials/ProceduralTextureFactory';
import {
  createAntiMoireWaterMaterial,
  type WaterSurfaceController,
} from '@/engine/world/materials/WaterMaterialBuilder';
import {
  applyBuildingBoxUvs,
  applyWorldPlanarUvs,
} from '@/engine/world/materials/WorldUvProjector';
import {
  createWetAsphaltRoadMaterial,
  type WetRoadSurfaceController,
} from '@/engine/world/weather/WetRoadMaterialBuilder';
import type { LightingPreset } from '@/game/types';

interface EmissiveControlEntry {
  material: THREE.MeshStandardMaterial;
  duskIntensity: number;
  dayIntensity: number;
  duskColor?: string;
  dayColor?: string;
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
  private readonly wetMaterials: Array<{
    material: THREE.MeshStandardMaterial;
    dryRoughness: number;
    wetRoughness: number;
    dryEnv: number;
    wetEnv: number;
  }> = [];
  private readonly flowTextures: THREE.Texture[] = [];
  private waterSurface: WaterSurfaceController | null = null;
  private wetRoadSurface: WetRoadSurfaceController | null = null;

  constructor() {
    this.textures = createCityTextureLibrary();
  }

  private loadFlowTexture(url: string, isColor: boolean): THREE.Texture {
    const loader = new THREE.TextureLoader();
    const tex = loader.load(url);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 16;
    tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    this.flowTextures.push(tex);
    return tex;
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
        if (!this.wetRoadSurface) {
          const asphaltAlbedo = this.loadFlowTexture('/textures/cq_asphalt_albedo.jpg', true);
          const asphaltNormal = this.loadFlowTexture('/textures/cq_asphalt_normal.jpg', false);
          const asphaltRough = this.loadFlowTexture('/textures/cq_asphalt_roughness.jpg', false);
          this.wetRoadSurface = createWetAsphaltRoadMaterial(
            asphaltAlbedo,
            asphaltNormal,
            asphaltRough,
            initialPreset,
          );
        }
        node.material = this.wetRoadSurface.material;
        return;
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
        if (!this.waterSurface) {
          this.waterSurface = createAntiMoireWaterMaterial(
            this.textures.waterNormalMap,
            initialPreset,
          );
        }
        node.material = this.waterSurface.material;
        return;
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
      if (entry.duskColor && entry.dayColor) {
        entry.material.color.set(isDusk ? entry.duskColor : entry.dayColor);
      }
    }

    this.waterSurface?.applyLightingPreset(preset);
    this.wetRoadSurface?.applyLightingPreset(preset);
  }

  /** 根据山城细雨状态实时更新道路 TSL 积水反光、青石梯坎与建筑立面湿润光泽 */
  public setWeatherState(wetness: number, rainIntensity: number): void {
    this.wetRoadSurface?.setWeatherState(wetness, rainIntensity);
    for (const item of this.wetMaterials) {
      item.material.roughness = THREE.MathUtils.lerp(
        item.dryRoughness,
        item.wetRoughness,
        wetness,
      );
      item.material.envMapIntensity = THREE.MathUtils.lerp(item.dryEnv, item.wetEnv, wetness);
    }
  }

  /** 驱动嘉陵江与长江交汇水面双尺度波纹与雨天积水涟漪平滑流动 */
  public update(elapsedSeconds: number): void {
    this.waterSurface?.update(elapsedSeconds);
    this.wetRoadSurface?.update(elapsedSeconds);
  }

  public dispose(): void {
    this.waterSurface?.dispose();
    this.waterSurface = null;
    this.wetRoadSurface?.dispose();
    this.wetRoadSurface = null;
    for (const tex of this.flowTextures) {
      tex.dispose();
    }
    this.flowTextures.length = 0;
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
      case 'Mat_Mountain_Steps': {
        const stoneAlbedo = this.loadFlowTexture('/textures/cq_bluestone_albedo.jpg', true);
        const stoneNormal = this.loadFlowTexture('/textures/cq_bluestone_normal.jpg', false);
        mat.color.set('#d5dce2');
        mat.map = stoneAlbedo;
        mat.normalMap = stoneNormal;
        mat.normalScale = new THREE.Vector2(0.75, 0.75);
        mat.roughness = 0.84;
        mat.metalness = 0.04;
        mat.needsUpdate = true;
        this.wetMaterials.push({
          material: mat,
          dryRoughness: 0.84,
          wetRoughness: 0.28,
          dryEnv: 0.75,
          wetEnv: 1.85,
        });
        break;
      }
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
      case 'Mat_HYD_CliffStone': {
        const cliffAlbedo = this.loadFlowTexture('/textures/cq_bluestone_albedo.jpg', true);
        const cliffNormal = this.loadFlowTexture('/textures/cq_bluestone_normal.jpg', false);
        mat.color.set('#847b70');
        mat.map = cliffAlbedo;
        mat.normalMap = cliffNormal;
        mat.normalScale = new THREE.Vector2(0.9, 0.9);
        mat.roughness = 0.9;
        mat.needsUpdate = true;
        this.wetMaterials.push({
          material: mat,
          dryRoughness: 0.9,
          wetRoughness: 0.36,
          dryEnv: 0.65,
          wetEnv: 1.55,
        });
        break;
      }
      case 'Mat_RFC_SailCurtainGlass':
      case 'Mat_WFC_SapphireGlass':
        mat.roughness = 0.14;
        mat.metalness = 0.72;
        mat.envMapIntensity = 1.65;
        mat.needsUpdate = true;
        break;
      case 'Mat_LZB_StationWarmGlow':
        // 压低穿楼拱洞顶板照明为克制暗暖混凝土质感，避免形成突兀纯橙大色块
        mat.emissive.set('#c47c38');
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 0.24,
          dayIntensity: 0.02,
          duskColor: '#5c4a3a',
          dayColor: '#48505a',
        });
        break;
      case 'Mat_HYD_WarmWindowGlow':
        // 日间切回深褐木窗玻璃基色并压低自发光，彻底消除日光下窗户平涂亮黄感
        mat.roughness = 0.24;
        mat.metalness = 0.22;
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 1.52,
          dayIntensity: 0.04,
          duskColor: '#f5b254',
          dayColor: '#3a3129',
        });
        break;
      case 'Mat_HYD_CrimsonLantern':
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 1.38,
          dayIntensity: 0.08,
          duskColor: '#dc3826',
          dayColor: '#9c241b',
        });
        break;
      case 'Mat_RFC_SkyGardenGlow':
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 1.32,
          dayIntensity: 0.08,
          duskColor: '#ffd282',
          dayColor: '#7a8a99',
        });
        break;
      case 'Mat_Skyline_AmberGlow':
        mat.emissive.set('#e68a2e');
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 1.05,
          dayIntensity: 0.06,
          duskColor: '#f5ba5c',
          dayColor: '#7c766c',
        });
        break;
      case 'Mat_JFB_ClockGlow':
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 1.25,
          dayIntensity: 0.16,
          duskColor: '#fff4d4',
          dayColor: '#e5e2d9',
        });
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
    const facadeDetailNormal = this.loadFlowTexture('/textures/cq_concrete_facade_normal.jpg', false);
    mat.color.set('#ffffff');
    mat.map = set.map;
    mat.roughnessMap = set.roughnessMap;
    mat.normalMap = facadeDetailNormal;
    mat.normalScale = new THREE.Vector2(0.45, 0.45);
    mat.emissive.set('#ffffff');
    mat.emissiveMap = set.emissiveMap;
    mat.roughness = 0.9;
    mat.metalness = metalness;
    mat.envMapIntensity = envMapIntensity;
    mat.needsUpdate = true;
    this.wetMaterials.push({
      material: mat,
      dryRoughness: 0.9,
      wetRoughness: 0.52,
      dryEnv: envMapIntensity,
      wetEnv: envMapIntensity * 1.45,
    });
    this.emissiveControls.push({
      material: mat,
      duskIntensity: duskEmissive,
      dayIntensity: 0.0,
    });
  }
}
