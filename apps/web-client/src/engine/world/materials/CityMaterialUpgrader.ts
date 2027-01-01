import * as THREE from 'three';
import {
  createHongyadongGlowMaterials,
  type HongyadongGlowController,
} from '@/engine/world/materials/HongyadongGlowMaterial';
import { createJiefangbeiClockPlaqueTexture } from '@/engine/world/materials/JiefangbeiPlaqueTexture';
import {
  createCityTextureLibrary,
  type CityTextureLibrary,
  type FacadeTextureSet,
} from '@/engine/world/materials/ProceduralTextureFactory';
import {
  createChongqingTerrainMaterial,
  type TerrainSurfaceController,
} from '@/engine/world/materials/TerrainMaterialBuilder';
import {
  createAntiMoireWaterMaterial,
  type WaterSurfaceController,
} from '@/engine/world/materials/WaterMaterialBuilder';
import {
  applyBuildingBoxUvs,
  applyWorldBoxUvs,
  applyWorldPlanarUvs,
} from '@/engine/world/materials/WorldUvProjector';
import {
  createRafflesLightShow,
  type CurtainWallPbrPack,
  type RafflesLightShowController,
} from '@/engine/world/skyline/RafflesLightShowMaterial';
import type { TheatreDiagridPbrPack } from '@/engine/world/skyline/JiangbeizuiSkylineSystem';
import {
  createWfcSkylineMaterials,
  type WfcSkylineController,
} from '@/engine/world/skyline/WfcSkylineMaterial';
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
  private readonly flowTextureLoader = new THREE.TextureLoader();
  private readonly flowTextureCache = new Map<string, THREE.Texture>();
  private readonly flowTextures: THREE.Texture[] = [];
  private waterSurface: WaterSurfaceController | null = null;
  private wetRoadSurface: WetRoadSurfaceController | null = null;
  private terrainSurface: TerrainSurfaceController | null = null;
  private rafflesLightShow: RafflesLightShowController | null = null;
  private wfcSkyline: WfcSkylineController | null = null;
  private hongyadongGlow: HongyadongGlowController | null = null;
  private sharedCurtainPack: CurtainWallPbrPack | null = null;
  private sharedTheatrePack: TheatreDiagridPbrPack | null = null;

  constructor() {
    this.textures = createCityTextureLibrary();
  }

  /** 提供由 Google Flow 烘焙的幕墙玻璃与重庆大剧院斜交菱形 PBR 贴图组（全城天际线系统共享复用） */
  public getSkylineTexturePacks(): {
    curtainPack: CurtainWallPbrPack;
    theatrePack: TheatreDiagridPbrPack;
  } {
    if (!this.sharedCurtainPack) {
      this.sharedCurtainPack = {
        albedo: this.loadFlowTexture('/textures/cq_curtainwall_glass_albedo.jpg', true),
        normal: this.loadFlowTexture('/textures/cq_curtainwall_glass_normal.jpg', false),
        roughness: this.loadFlowTexture('/textures/cq_curtainwall_glass_roughness.jpg', false),
        facadeWindows: this.textures.glassTower,
      };
    }
    if (!this.sharedTheatrePack) {
      this.sharedTheatrePack = {
        albedo: this.loadFlowTexture('/textures/cq_theatre_diagrid_albedo.jpg', true),
        normal: this.loadFlowTexture('/textures/cq_theatre_diagrid_normal.jpg', false),
        roughness: this.loadFlowTexture('/textures/cq_theatre_diagrid_roughness.jpg', false),
        shoreStoneAlbedo: this.loadFlowTexture('/textures/cq_bluestone_albedo.jpg', true),
        shoreStoneNormal: this.loadFlowTexture('/textures/cq_bluestone_normal.jpg', false),
      };
    }
    return {
      curtainPack: this.sharedCurtainPack,
      theatrePack: this.sharedTheatrePack,
    };
  }

  private ensureRafflesLightShow(initialPreset: LightingPreset): RafflesLightShowController {
    if (!this.rafflesLightShow) {
      const { curtainPack } = this.getSkylineTexturePacks();
      this.rafflesLightShow = createRafflesLightShow(curtainPack, initialPreset);
    }
    return this.rafflesLightShow;
  }

  private ensureWfcSkyline(initialPreset: LightingPreset): WfcSkylineController {
    if (!this.wfcSkyline) {
      const { curtainPack } = this.getSkylineTexturePacks();
      this.wfcSkyline = createWfcSkylineMaterials(curtainPack, initialPreset);
    }
    return this.wfcSkyline;
  }

  private ensureHongyadongGlow(initialPreset: LightingPreset): HongyadongGlowController {
    if (!this.hongyadongGlow) {
      this.hongyadongGlow = createHongyadongGlowMaterials(
        {
          timberAlbedo: this.loadFlowTexture('/textures/cq_hyd_timber_albedo.jpg', true),
          timberNormal: this.loadFlowTexture('/textures/cq_hyd_timber_normal.jpg', false),
          timberRoughness: this.loadFlowTexture('/textures/cq_hyd_timber_roughness.jpg', false),
          tileAlbedo: this.loadFlowTexture('/textures/cq_roof_tile_albedo.jpg', true),
          tileNormal: this.loadFlowTexture('/textures/cq_roof_tile_normal.jpg', false),
          tileRoughness: this.loadFlowTexture('/textures/cq_roof_tile_roughness.jpg', false),
          cliffAlbedo: this.loadFlowTexture('/textures/cq_bluestone_albedo.jpg', true),
          cliffNormal: this.loadFlowTexture('/textures/cq_bluestone_normal.jpg', false),
        },
        initialPreset,
      );
    }
    return this.hongyadongGlow;
  }

  private loadFlowTexture(url: string, isColor: boolean): THREE.Texture {
    const cacheKey = `${isColor ? 'srgb' : 'linear'}:${url}`;
    const cached = this.flowTextureCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const tex = this.flowTextureLoader.load(url);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 16;
    tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    this.flowTextureCache.set(cacheKey, tex);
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
      } else if (matNames.includes('Mat_HYD_DarkTimber')) {
        applyWorldBoxUvs(node, 6, 6);
        node.material = this.ensureHongyadongGlow(initialPreset).timberMaterial;
        return;
      } else if (matNames.includes('Mat_HYD_GrayTileRoof')) {
        applyWorldBoxUvs(node, 6, 6);
        node.material = this.ensureHongyadongGlow(initialPreset).roofMaterial;
        return;
      } else if (matNames.includes('Mat_HYD_CliffStone')) {
        applyWorldBoxUvs(node, 6, 6);
        node.material = this.ensureHongyadongGlow(initialPreset).cliffMaterial;
        return;
      } else if (matNames.includes('Mat_HYD_WarmWindowGlow')) {
        applyWorldBoxUvs(node, 4, 4);
        node.material = this.ensureHongyadongGlow(initialPreset).windowMaterial;
        return;
      } else if (
        matNames.includes('Mat_Bridge_PierConcrete') ||
        node.name.startsWith('Vis_Bridge_Piers')
      ) {
        // 桥墩与路口混凝土路缘挡墙采用细密石砌/预制块尺度，避免低机位出现粗大拼接感
        applyWorldBoxUvs(node, 3.6, 2.8);
      } else if (
        matNames.includes('Mat_Tunnel_DarkVoid') ||
        node.name.startsWith('Vis_Tunnel_Portals')
      ) {
        applyWorldBoxUvs(node, 6, 6);
      } else if (
        matNames.includes('Mat_JFB_MonumentStone') ||
        matNames.includes('Mat_JFB_MarblePlinth')
      ) {
        applyWorldBoxUvs(node, 5.5, 5.5);
      } else if (matNames.includes('Mat_RFC_SailCurtainGlass')) {
        applyWorldBoxUvs(node, 16, 20);
        node.material = this.ensureRafflesLightShow(initialPreset).sailMaterial;
        return;
      } else if (matNames.includes('Mat_RFC_CrystalSkyGlass')) {
        applyWorldBoxUvs(node, 12, 12);
        node.material = this.ensureRafflesLightShow(initialPreset).crystalMaterial;
        return;
      } else if (matNames.includes('Mat_RFC_SkyGardenGlow')) {
        node.material = this.ensureRafflesLightShow(initialPreset).skyGardenMaterial;
        return;
      } else if (matNames.includes('Mat_RFC_WhiteExoskeleton')) {
        node.material = this.ensureRafflesLightShow(initialPreset).exoskeletonMaterial;
        return;
      } else if (matNames.includes('Mat_WFC_SapphireGlass')) {
        applyBuildingBoxUvs(node, 26, 28);
        node.material = this.ensureWfcSkyline(initialPreset).sapphireMaterial;
        return;
      } else if (matNames.includes('Mat_Skyline_AmberGlow')) {
        node.material = this.ensureWfcSkyline(initialPreset).amberCrownMaterial;
        return;
      } else if (matNames.includes('Mat_LZB_MonorailGirder')) {
        // 多材质 GLTF 拆分后的李子坝单轨梁与立柱独立子网格必须单独补齐三轴 UV，防止混凝土贴图采样全黑及 WebGPU uv 告警
        applyWorldBoxUvs(node, 8, 8);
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
        applyWorldPlanarUvs(node, 16);
        if (!this.terrainSurface) {
          this.terrainSurface = createChongqingTerrainMaterial(
            {
              grassAlbedo: this.loadFlowTexture('/textures/cq_terrain_grass_albedo.jpg', true),
              grassNormal: this.loadFlowTexture('/textures/cq_terrain_grass_normal.jpg', false),
              grassRoughness: this.loadFlowTexture('/textures/cq_terrain_grass_roughness.jpg', false),
              cliffAlbedo: this.loadFlowTexture('/textures/cq_terrain_cliff_albedo.jpg', true),
              cliffNormal: this.loadFlowTexture('/textures/cq_terrain_cliff_normal.jpg', false),
              cliffRoughness: this.loadFlowTexture('/textures/cq_terrain_cliff_roughness.jpg', false),
              plazaAlbedo: this.loadFlowTexture('/textures/cq_terrain_plaza_albedo.jpg', true),
              plazaNormal: this.loadFlowTexture('/textures/cq_terrain_plaza_normal.jpg', false),
              plazaRoughness: this.loadFlowTexture('/textures/cq_terrain_plaza_roughness.jpg', false),
            },
            initialPreset,
          );
        }
        node.material = this.terrainSurface.material;
        return;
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
    this.terrainSurface?.applyLightingPreset(preset);
    this.rafflesLightShow?.applyLightingPreset(preset);
    this.wfcSkyline?.applyLightingPreset(preset);
    this.hongyadongGlow?.applyLightingPreset(preset);
  }

  /** 根据山城细雨状态实时更新道路 TSL 积水反光、两江雨滴涟漪、三层地形湿润反光、地标幕墙与建筑立面湿润光泽 */
  public setWeatherState(wetness: number, rainIntensity: number): void {
    this.wetRoadSurface?.setWeatherState(wetness, rainIntensity);
    this.waterSurface?.setWeatherState(wetness, rainIntensity);
    this.terrainSurface?.setWeatherState(wetness, rainIntensity);
    this.rafflesLightShow?.setWeatherState(wetness);
    this.wfcSkyline?.setWeatherState(wetness);
    this.hongyadongGlow?.setWeatherState(wetness);
    for (const item of this.wetMaterials) {
      item.material.roughness = THREE.MathUtils.lerp(
        item.dryRoughness,
        item.wetRoughness,
        wetness,
      );
      item.material.envMapIntensity = THREE.MathUtils.lerp(item.dryEnv, item.wetEnv, wetness);
    }
  }

  /** 驱动两江水面波纹、雨天积水涟漪以及来福士八塔/水晶连廊/WFC 动态夜景灯光秀 */
  public update(elapsedSeconds: number): void {
    this.waterSurface?.update(elapsedSeconds);
    this.wetRoadSurface?.update(elapsedSeconds);
    this.rafflesLightShow?.update(elapsedSeconds);
    this.wfcSkyline?.update(elapsedSeconds);
  }

  public dispose(): void {
    this.waterSurface?.dispose();
    this.waterSurface = null;
    this.wetRoadSurface?.dispose();
    this.wetRoadSurface = null;
    this.terrainSurface?.dispose();
    this.terrainSurface = null;
    this.rafflesLightShow?.dispose();
    this.rafflesLightShow = null;
    this.wfcSkyline?.dispose();
    this.wfcSkyline = null;
    this.hongyadongGlow?.dispose();
    this.hongyadongGlow = null;
    this.sharedCurtainPack = null;
    this.sharedTheatrePack = null;
    this.emissiveControls.length = 0;
    this.wetMaterials.length = 0;
    this.flowTextureCache.clear();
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
      case 'Mat_HYD_DarkTimber': {
        const timberAlbedo = this.loadFlowTexture('/textures/cq_hyd_timber_albedo.jpg', true);
        const timberNormal = this.loadFlowTexture('/textures/cq_hyd_timber_normal.jpg', false);
        const timberRough = this.loadFlowTexture('/textures/cq_hyd_timber_roughness.jpg', false);
        mat.color.set('#a88362');
        mat.map = timberAlbedo;
        mat.normalMap = timberNormal;
        mat.normalScale = new THREE.Vector2(0.85, 0.85);
        mat.roughnessMap = timberRough;
        mat.roughness = 0.78;
        mat.metalness = 0.06;
        mat.envMapIntensity = 0.72;
        mat.needsUpdate = true;
        this.wetMaterials.push({
          material: mat,
          dryRoughness: 0.78,
          wetRoughness: 0.32,
          dryEnv: 0.72,
          wetEnv: 1.55,
        });
        break;
      }
      case 'Mat_HYD_GrayTileRoof': {
        const tileAlbedo = this.loadFlowTexture('/textures/cq_roof_tile_albedo.jpg', true);
        const tileNormal = this.loadFlowTexture('/textures/cq_roof_tile_normal.jpg', false);
        const tileRough = this.loadFlowTexture('/textures/cq_roof_tile_roughness.jpg', false);
        mat.color.set('#5e6b7c');
        mat.map = tileAlbedo;
        mat.normalMap = tileNormal;
        mat.normalScale = new THREE.Vector2(1.05, 1.05);
        mat.roughnessMap = tileRough;
        mat.roughness = 0.64;
        mat.metalness = 0.12;
        mat.envMapIntensity = 0.92;
        mat.needsUpdate = true;
        this.wetMaterials.push({
          material: mat,
          dryRoughness: 0.64,
          wetRoughness: 0.22,
          dryEnv: 0.92,
          wetEnv: 1.85,
        });
        break;
      }
      case 'Mat_JFB_MonumentStone': {
        const stoneAlbedo = this.loadFlowTexture('/textures/cq_jfb_limestone_albedo.jpg', true);
        const stoneNormal = this.loadFlowTexture('/textures/cq_jfb_limestone_normal.jpg', false);
        const stoneRough = this.loadFlowTexture('/textures/cq_jfb_limestone_roughness.jpg', false);
        mat.color.set('#dfd8ca');
        mat.map = stoneAlbedo;
        mat.normalMap = stoneNormal;
        mat.normalScale = new THREE.Vector2(0.88, 0.88);
        mat.roughnessMap = stoneRough;
        mat.roughness = 0.74;
        mat.metalness = 0.04;
        mat.envMapIntensity = 0.64;
        mat.needsUpdate = true;
        this.wetMaterials.push({
          material: mat,
          dryRoughness: 0.74,
          wetRoughness: 0.3,
          dryEnv: 0.64,
          wetEnv: 1.4,
        });
        break;
      }
      case 'Mat_JFB_MarblePlinth': {
        const plinthNormal = this.loadFlowTexture('/textures/cq_jfb_limestone_normal.jpg', false);
        const plinthRough = this.loadFlowTexture('/textures/cq_jfb_limestone_roughness.jpg', false);
        mat.color.set('#b8c2ce');
        mat.normalMap = plinthNormal;
        mat.normalScale = new THREE.Vector2(0.56, 0.56);
        mat.roughnessMap = plinthRough;
        mat.roughness = 0.64;
        mat.metalness = 0.06;
        mat.envMapIntensity = 0.62;
        mat.needsUpdate = true;
        this.wetMaterials.push({
          material: mat,
          dryRoughness: 0.64,
          wetRoughness: 0.22,
          dryEnv: 0.62,
          wetEnv: 1.45,
        });
        break;
      }
      case 'Mat_JFB_DarkBronze': {
        // 提亮解放碑碑座铭文浮雕青铜质感，消除暮色下缩成死黑方块的观感
        mat.color.set('#5a4a3a');
        mat.roughness = 0.44;
        mat.metalness = 0.58;
        mat.envMapIntensity = 1.35;
        mat.emissive.set('#382b1e');
        mat.needsUpdate = true;
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 0.16,
          dayIntensity: 0.0,
          duskColor: '#66533f',
          dayColor: '#5a4a3a',
        });
        break;
      }
      case 'Mat_Bridge_PierConcrete': {
        // 复用无窗细密灰石/预制混凝土贴图组，避免楼房立面窗格贴图出现在桥墩与道路路缘挡墙上
        const pierAlbedo = this.loadFlowTexture('/textures/cq_terrain_plaza_albedo.jpg', true);
        const pierNormal = this.loadFlowTexture('/textures/cq_terrain_plaza_normal.jpg', false);
        const pierRough = this.loadFlowTexture('/textures/cq_terrain_plaza_roughness.jpg', false);
        mat.color.set('#9ea6b0');
        mat.map = pierAlbedo;
        mat.normalMap = pierNormal;
        mat.normalScale = new THREE.Vector2(0.55, 0.55);
        mat.roughnessMap = pierRough;
        mat.roughness = 0.88;
        mat.metalness = 0.04;
        mat.envMapIntensity = 0.78;
        mat.emissive.set('#303c4d');
        mat.needsUpdate = true;
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 0.14,
          dayIntensity: 0.0,
          duskColor: '#a9b2bc',
          dayColor: '#99a1ab',
        });
        this.wetMaterials.push({
          material: mat,
          dryRoughness: 0.88,
          wetRoughness: 0.38,
          dryEnv: 0.78,
          wetEnv: 1.45,
        });
        break;
      }
      case 'Mat_LZB_MonorailGirder': {
        const concAlbedo = this.loadFlowTexture('/textures/cq_concrete_facade_albedo.jpg', true);
        const concNormal = this.loadFlowTexture('/textures/cq_concrete_facade_normal.jpg', false);
        mat.color.set('#cbd3dc');
        mat.map = concAlbedo;
        mat.normalMap = concNormal;
        mat.normalScale = new THREE.Vector2(0.65, 0.65);
        mat.roughness = 0.80;
        mat.metalness = 0.06;
        mat.envMapIntensity = 0.96;
        mat.emissive.set('#38465a');
        mat.needsUpdate = true;
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 0.16,
          dayIntensity: 0.0,
          duskColor: '#cbd3dc',
          dayColor: '#c4ccd6',
        });
        this.wetMaterials.push({
          material: mat,
          dryRoughness: 0.80,
          wetRoughness: 0.36,
          dryEnv: 0.96,
          wetEnv: 1.55,
        });
        break;
      }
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
      case 'Mat_JFB_ClockGlow': {
        const plaqueClockTex = createJiefangbeiClockPlaqueTexture();
        this.flowTextures.push(plaqueClockTex);
        mat.map = plaqueClockTex;
        mat.emissive.set('#ffe7a8');
        mat.emissiveMap = plaqueClockTex;
        mat.roughness = 0.26;
        mat.needsUpdate = true;
        this.emissiveControls.push({
          material: mat,
          duskIntensity: 1.12,
          dayIntensity: 0.14,
          duskColor: '#fff4d4',
          dayColor: '#ebe6da',
        });
        break;
      }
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
    mat.normalScale = new THREE.Vector2(
      mat.name === 'Mat_Bldg_GlassTower' ? 0.12 : 0.2,
      mat.name === 'Mat_Bldg_GlassTower' ? 0.12 : 0.2,
    );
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
