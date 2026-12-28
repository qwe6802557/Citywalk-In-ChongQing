import * as THREE from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import type { AssetLoader, ParsedChunkAsset } from '@/engine/core/AssetLoader';
import type {
  CharacterAnimState,
  CharacterSyncPayload,
} from '@/engine/entities/character/CharacterTypes';
import { HeroCharacterActor } from '@/engine/entities/character/HeroCharacterActor';
import { HeroVehicleActor } from '@/engine/entities/vehicle/HeroVehicleActor';
import type { VehicleDoorSide } from '@/engine/entities/vehicle/VehicleDoorRig';
import type { VehicleSyncPayload } from '@/engine/entities/vehicle/VehicleTypes';
import type { RadarPackData, RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import type { PhysicsWorld } from '@/engine/physics/PhysicsWorld';
import { ChongqingSkyBuilder } from '@/engine/world/atmosphere/ChongqingSkyBuilder';
import { CityMaterialUpgrader } from '@/engine/world/materials/CityMaterialUpgrader';
import { RoadMarkingsBuilder } from '@/engine/world/materials/RoadMarkingsBuilder';
import { RoadRetainingWallBuilder } from '@/engine/world/props/RoadRetainingWallBuilder';
import { StreetFurnitureBuilder } from '@/engine/world/props/furniture/StreetFurnitureBuilder';
import { ChongqingSignageBuilder } from '@/engine/world/props/signage/ChongqingSignageBuilder';
import type { LightingPreset } from '@/game/types';

/** 地标巡礼观景点空间姿态契约 */
export interface LandmarkViewpoint {
  id: string;
  label: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  vehicleX: number;
  vehicleY: number;
  vehicleZ: number;
}

/** Blender 导出的渝中半岛区块地理基准与出生点元数据契约 */
export interface YuzhongChunkMeta {
  chunkId: string;
  originLat: number;
  originLon: number;
  elevationDatum: number;
  waterY: number;
  halfExtent: number;
  spawn: {
    x: number;
    y: number;
    z: number;
    yaw: number;
    vehicleX: number;
    vehicleY: number;
    vehicleZ: number;
  };
  districts: Array<{
    name: string;
    x: number;
    z: number;
    radius: number;
  }>;
  viewpoints: LandmarkViewpoint[];
}

/**
 * 承载 Blender 5.1 导出的重庆渝中半岛真实高差底图、跨江大桥、430+ 建筑群及主角/载具实体渲染
 */
export class YuzhongWorldScene {
  public readonly occluders: THREE.Object3D[] = [];
  public readonly roadColliderMeshes: THREE.Mesh[] = [];

  private readonly heroCharacter = new HeroCharacterActor();
  private readonly heroVehicle = new HeroVehicleActor();
  private readonly materialUpgrader = new CityMaterialUpgrader();
  private readonly roadMarkings = new RoadMarkingsBuilder();
  private readonly retainingWalls = new RoadRetainingWallBuilder();
  private readonly streetFurniture = new StreetFurnitureBuilder();
  private readonly chongqingSignage = new ChongqingSignageBuilder();
  private retainingWallColliderMesh: THREE.Mesh | null = null;
  private skyBuilder: ChongqingSkyBuilder | null = null;
  private hemiLight!: THREE.HemisphereLight;
  private sunLight!: THREE.DirectionalLight;
  private sunTarget!: THREE.Object3D;
  private waterNode: THREE.Object3D | null = null;
  private baseWaterY = -3.0;
  private chunkAsset: ParsedChunkAsset | null = null;
  private meta!: YuzhongChunkMeta;
  private currentPreset: LightingPreset = 'dusk';

  /** 加载渝中半岛区块元数据、PMREM 光学环境天空、Meshopt 区块 GLB 及程序化全城材质升级 */
  public async load(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
    renderer: WebGPURenderer,
  ): Promise<YuzhongChunkMeta> {
    const metaRes = await fetch('/chunks/yuzhong_0_0.meta.json');
    if (!metaRes.ok) {
      throw new Error(`加载渝中半岛区块元数据失败: HTTP ${metaRes.status}`);
    }
    this.meta = (await metaRes.json()) as YuzhongChunkMeta;
    this.baseWaterY = this.meta.waterY;

    this.skyBuilder = new ChongqingSkyBuilder(renderer);
    this.setupLighting(scene);

    const [parsed] = await Promise.all([
      assetLoader.loadChunkGlb('/chunks/yuzhong_0_0.glb'),
      this.heroCharacter.load(scene, assetLoader),
      this.heroVehicle.load(scene, assetLoader),
    ]);
    this.chunkAsset = parsed;
    this.materialUpgrader.upgradeWorldRoot(parsed.visualRoot, this.currentPreset);
    scene.add(parsed.visualRoot);

    this.applyLightingPreset(scene, this.currentPreset);

    for (const mesh of parsed.cameraOccluders) {
      if (mesh.name === 'Vis_Water_TwoRivers') {
        this.waterNode = mesh;
        continue;
      }
      this.occluders.push(mesh);
    }

    for (const colMesh of parsed.colliderMeshes) {
      if (colMesh.name === 'Col_Roads_Bridges') {
        this.roadColliderMeshes.push(colMesh);
      }
    }

    return this.meta;
  }

  /** 将区块内的 Col_* 独立低面碰撞体批量注册至 Rapier3D 物理引擎并回传语义句柄 */
  public bindPhysics(
    physics: PhysicsWorld,
    onColliderRegistered?: (handle: number, meshName: string) => void,
  ): void {
    if (!this.chunkAsset) {
      throw new Error('区块资产尚未加载，无法绑定物理碰撞网格');
    }
    for (const colMesh of this.chunkAsset.colliderMeshes) {
      const collider = physics.addStaticTrimeshFromMesh(colMesh);
      onColliderRegistered?.(collider.handle, colMesh.name);
    }
    if (this.retainingWallColliderMesh) {
      const wallCol = physics.addStaticTrimeshFromMesh(this.retainingWallColliderMesh);
      onColliderRegistered?.(wallCol.handle, this.retainingWallColliderMesh.name);
    }
  }

  /** 根据玩家平面坐标匹配当前所处的重庆真实地标片区 */
  public resolveDistrictName(worldX: number, worldZ: number): string {
    let bestName = '重庆 · 渝中半岛风貌区';
    let bestRatio = 1.0;

    for (const d of this.meta.districts) {
      const dist = Math.hypot(worldX - d.x, worldZ - d.z);
      const ratio = dist / d.radius;
      if (ratio < bestRatio) {
        bestRatio = ratio;
        bestName = d.name;
      }
    }
    return bestName;
  }

  public syncCharacter(payload: CharacterSyncPayload): void {
    this.heroCharacter.update(payload);
  }

  public syncVehicle(payload: VehicleSyncPayload): void {
    this.heroVehicle.update(payload);
  }

  public getCharacterAnimState(): CharacterAnimState {
    return this.heroCharacter.getAnimState();
  }

  public drainCharacterFootsteps(out: FootstepEventKind[]): number {
    return this.heroCharacter.drainFootstepEvents(out);
  }

  /** 基于真实 OSM 三维路网样条合批构建全城双黄中线与白色虚线车道标线 */
  public buildRoadMarkings(scene: THREE.Scene, roads: RadarRoadSegment[]): void {
    this.roadMarkings.build(scene, roads);
  }

  /** 基于全城路网、地形高程与建筑轮廓批量构建山城堡坎挡土墙、路灯、齐整护栏、黄桷树与重庆招牌 */
  public buildStreetLifeAndSignage(
    scene: THREE.Scene,
    pack: RadarPackData,
    sampleTerrainY: (worldX: number, worldZ: number) => number,
  ): void {
    const wallResult = this.retainingWalls.build(scene, pack, sampleTerrainY);
    this.retainingWallColliderMesh = wallResult.colliderMesh;
    if (wallResult.occluderMesh) {
      this.occluders.push(wallResult.occluderMesh);
    }
    this.streetFurniture.build(
      scene,
      pack,
      this.meta.viewpoints,
      sampleTerrainY,
      this.currentPreset,
    );
    this.chongqingSignage.build(scene, pack, this.currentPreset);
  }

  public resetVehicleEffects(): void {
    this.heroVehicle.resetEffects();
  }

  public pulseVehicleBoardingDip(side: VehicleDoorSide, strength = 1): void {
    this.heroVehicle.pulseBoardingDip(side, strength);
  }

  public getVehicleDoorWorldPosition(side: VehicleDoorSide, out: THREE.Vector3): THREE.Vector3 {
    return this.heroVehicle.getDoorWorldPosition(side, out);
  }

  public dispose(): void {
    this.heroCharacter.dispose();
    this.heroVehicle.dispose();
    this.materialUpgrader.dispose();
    this.roadMarkings.dispose();
    this.retainingWalls.dispose();
    this.streetFurniture.dispose();
    this.chongqingSignage.dispose();
    this.skyBuilder?.dispose();
  }

  /** 更新两江微浪起伏与波纹法线滚动，并令太阳阴影视锥与近景路灯实光跟随主角 */
  public updateAtmosphereAndShadowFocus(elapsedTime: number, focusPos: THREE.Vector3): void {
    if (this.waterNode) {
      this.waterNode.position.y = Math.sin(elapsedTime * 0.85) * 0.07;
    }
    this.materialUpgrader.update(elapsedTime);
    this.streetFurniture.update(focusPos);

    const snap = 8;
    const sx = Math.round(focusPos.x / snap) * snap;
    const sz = Math.round(focusPos.z / snap) * snap;
    this.sunTarget.position.set(sx, focusPos.y, sz);
    this.sunLight.position.set(sx + 140, focusPos.y + 220, sz + 110);
  }

  public getBaseWaterY(): number {
    return this.baseWaterY;
  }

  public getLightingPreset(): LightingPreset {
    return this.currentPreset;
  }

  public getViewpoints(): LandmarkViewpoint[] {
    return this.meta.viewpoints;
  }

  /** 在「山城晴朗日光」与「渝中鎏金暮色」间联动切换全景天空穹顶、PMREM 反射、江雾与万家灯火 */
  public applyLightingPreset(scene: THREE.Scene, preset: LightingPreset): void {
    this.currentPreset = preset;

    if (this.skyBuilder) {
      const pair = this.skyBuilder.getPresetTextures(preset);
      scene.background = pair.background;
      scene.environment = pair.environment;
      scene.environmentIntensity = preset === 'dusk' ? 0.72 : 0.92;
    }

    this.materialUpgrader.applyLightingPreset(preset);
    this.streetFurniture.applyLightingPreset(preset);
    this.chongqingSignage.applyLightingPreset(preset);

    if (preset === 'dusk') {
      scene.fog = new THREE.FogExp2('#1b2640', 0.00068);
      this.hemiLight.color.set('#5e7db0');
      this.hemiLight.groundColor.set('#3a2d28');
      this.hemiLight.intensity = 0.76;
      this.sunLight.color.set('#ffa966');
      this.sunLight.intensity = 1.48;
    } else {
      scene.fog = new THREE.FogExp2('#c3d8e8', 0.00056);
      this.hemiLight.color.set('#e2f0ff');
      this.hemiLight.groundColor.set('#5a6774');
      this.hemiLight.intensity = 0.85;
      this.sunLight.color.set('#fff4df');
      this.sunLight.intensity = 2.35;
    }
  }

  private setupLighting(scene: THREE.Scene): void {
    this.hemiLight = new THREE.HemisphereLight('#eaf4ff', '#536271', 1.22);
    this.hemiLight.position.set(0, 320, 0);
    scene.add(this.hemiLight);

    this.sunTarget = new THREE.Object3D();
    scene.add(this.sunTarget);

    this.sunLight = new THREE.DirectionalLight('#fff5e4', 2.45);
    this.sunLight.position.set(140, 280, 110);
    this.sunLight.target = this.sunTarget;
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 20;
    this.sunLight.shadow.camera.far = 560;
    const extent = 165;
    this.sunLight.shadow.camera.left = -extent;
    this.sunLight.shadow.camera.right = extent;
    this.sunLight.shadow.camera.top = extent;
    this.sunLight.shadow.camera.bottom = -extent;
    this.sunLight.shadow.bias = -0.0004;
    this.sunLight.shadow.normalBias = 0.06;
    scene.add(this.sunLight);
  }
}
