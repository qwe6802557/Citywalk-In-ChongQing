import * as THREE from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import type { AssetLoader, ParsedChunkAsset } from '@/engine/core/AssetLoader';
import { disposeSharedContactShadowTexture } from '@/engine/entities/ContactShadowDecal';
import type {
  CharacterAnimState,
  CharacterSyncPayload,
} from '@/engine/entities/character/CharacterTypes';
import { HeroCharacterActor } from '@/engine/entities/character/HeroCharacterActor';
import { HeroVehicleActor } from '@/engine/entities/vehicle/HeroVehicleActor';
import type { DrivableVehicleSpec } from '@/engine/entities/vehicle/VehicleCatalog';
import type { VehicleImpactEvent } from '@/engine/entities/vehicle/VehicleDamageSystem';
import type { VehicleDoorSide } from '@/engine/entities/vehicle/VehicleDoorRig';
import type { VehicleSyncPayload } from '@/engine/entities/vehicle/VehicleTypes';
import type { RadarPackData, RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import type { PhysicsWorld } from '@/engine/physics/PhysicsWorld';
import { RiverFerrySystem } from '@/engine/traffic/RiverFerrySystem';
import type { TransitRideView } from '@/engine/traffic/TransitSystem';
import { ChongqingSkyBuilder } from '@/engine/world/atmosphere/ChongqingSkyBuilder';
import { YangtzeCablewaySystem } from '@/engine/world/landmarks/YangtzeCablewaySystem';
import { CityMaterialUpgrader } from '@/engine/world/materials/CityMaterialUpgrader';
import { RoadMarkingsBuilder } from '@/engine/world/materials/RoadMarkingsBuilder';
import {
  RoadRetainingWallBuilder,
  type CopingSegment,
} from '@/engine/world/props/RoadRetainingWallBuilder';
import {
  StreetFurnitureBuilder,
  type SculptedFoliageGeometries,
} from '@/engine/world/props/furniture/StreetFurnitureBuilder';
import type { StreetFurnitureLayout } from '@/engine/world/props/furniture/StreetFurnitureLayout';
import {
  RooftopEcologyBuilder,
  type RooftopPropGeometries,
} from '@/engine/world/props/rooftop/RooftopEcologyBuilder';
import { ChongqingSignageBuilder } from '@/engine/world/props/signage/ChongqingSignageBuilder';
import { JiefangbeiScreenBuilder } from '@/engine/world/props/signage/JiefangbeiScreenBuilder';
import {
  ChongqingStreetLifeBuilder,
  type StreetLifePropGeometries,
} from '@/engine/world/props/streetlife/ChongqingStreetLifeBuilder';
import type { StreetPropObstacle } from '@/engine/world/props/streetlife/ChongqingStreetLifeLayout';
import { JiangbeizuiSkylineSystem } from '@/engine/world/skyline/JiangbeizuiSkylineSystem';
import { RainWeatherSystem } from '@/engine/world/weather/RainWeatherSystem';
import type { LightingPreset, WeatherPreset } from '@/game/types';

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
  private readonly streetLife = new ChongqingStreetLifeBuilder();
  private readonly rooftopEcology = new RooftopEcologyBuilder();
  private readonly chongqingSignage = new ChongqingSignageBuilder();
  private readonly jiefangbeiScreen = new JiefangbeiScreenBuilder();
  private readonly cableway = new YangtzeCablewaySystem();
  private readonly ferries = new RiverFerrySystem();
  private readonly jiangbeizuiSkyline = new JiangbeizuiSkylineSystem();
  private weather: RainWeatherSystem | null = null;
  private retainingWallColliderMesh: THREE.Mesh | null = null;
  private skyBuilder: ChongqingSkyBuilder | null = null;
  private hemiLight!: THREE.HemisphereLight;
  private sunLight!: THREE.DirectionalLight;
  private sunTarget!: THREE.Object3D;
  private waterNode: THREE.Object3D | null = null;
  private terrainMesh: THREE.Mesh | null = null;
  private readonly buildingMeshes: THREE.Mesh[] = [];
  private readonly terrainNormalMatrix = new THREE.Matrix3();
  private readonly tempGroundNormal = new THREE.Vector3();
  private readonly groundRaycaster = new THREE.Raycaster();
  private readonly groundRayOrigin = new THREE.Vector3();
  private readonly groundRayDir = new THREE.Vector3(0, -1, 0);
  private baseWaterY = -3.0;
  private chunkAsset: ParsedChunkAsset | null = null;
  private foliageGeometries: SculptedFoliageGeometries | null = null;
  private rooftopGeometries: RooftopPropGeometries | null = null;
  private streetLifeGeometries: StreetLifePropGeometries | null = null;
  private meta!: YuzhongChunkMeta;
  private cachedViewpoints: LandmarkViewpoint[] = [];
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
    this.weather = new RainWeatherSystem(scene);

    const { curtainPack, theatrePack } = this.materialUpgrader.getSkylineTexturePacks();
    const [parsed, foliageGltf, rooftopGltf, streetLifeGltf] = await Promise.all([
      assetLoader.loadChunkGlb('/chunks/yuzhong_0_0.glb'),
      assetLoader.loadModelGlb('/models/huangjue_tree.glb'),
      assetLoader.loadModelGlb('/models/rooftop_props.glb'),
      assetLoader.loadModelGlb('/models/street_life_props.glb'),
      this.heroCharacter.load(scene, assetLoader),
      this.heroVehicle.load(scene, assetLoader),
      this.cableway.load(scene, assetLoader, this.currentPreset),
      this.ferries.load(scene, assetLoader, this.baseWaterY, this.currentPreset),
      this.jiangbeizuiSkyline.load(scene, assetLoader, curtainPack, theatrePack, this.currentPreset),
    ]);
    this.foliageGeometries = this.extractFoliageGeometries(foliageGltf.scene);
    this.rooftopGeometries = this.extractRooftopGeometries(rooftopGltf.scene);
    this.streetLifeGeometries = this.extractStreetLifeGeometries(streetLifeGltf.scene);
    this.cachedViewpoints = [...this.meta.viewpoints, this.cableway.getStationViewpoint()];
    this.chunkAsset = parsed;
    this.materialUpgrader.upgradeWorldRoot(parsed.visualRoot, this.currentPreset);
    scene.add(parsed.visualRoot);
    parsed.visualRoot.updateMatrixWorld(true);

    this.applyLightingPreset(scene, this.currentPreset);

    this.groundRaycaster.firstHitOnly = true;
    this.buildingMeshes.length = 0;
    for (const mesh of parsed.cameraOccluders) {
      if (mesh.name === 'Vis_Water_TwoRivers') {
        this.waterNode = mesh;
        continue;
      }
      if (mesh.name === 'Vis_Terrain_Yuzhong') {
        this.terrainMesh = mesh;
        this.terrainNormalMatrix.getNormalMatrix(mesh.matrixWorld);
      } else if (mesh.name.startsWith('Vis_Bldg_')) {
        this.buildingMeshes.push(mesh);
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

  /** 将区块内的静态碰撞网格注册至 Rapier3D 物理引擎；地形直接复用高精度 Vis_Terrain_Yuzhong 消除降采样高差导致的车/人沉地 */
  public bindPhysics(
    physics: PhysicsWorld,
    onColliderRegistered?: (handle: number, meshName: string) => void,
  ): void {
    if (!this.chunkAsset) {
      throw new Error('区块资产尚未加载，无法绑定物理碰撞网格');
    }
    if (!this.terrainMesh) {
      throw new Error('区块缺少 Vis_Terrain_Yuzhong，无法绑定高精度地形碰撞网格');
    }
    for (const colMesh of this.chunkAsset.colliderMeshes) {
      const isTerrain = colMesh.name === 'Col_Terrain_Yuzhong';
      const physicsMesh = isTerrain ? this.terrainMesh : colMesh;
      const collider = physics.addStaticTrimeshFromMesh(physicsMesh, isTerrain);
      onColliderRegistered?.(collider.handle, colMesh.name);
    }
    if (this.retainingWallColliderMesh) {
      const wallCol = physics.addStaticTrimeshFromMesh(this.retainingWallColliderMesh);
      onColliderRegistered?.(wallCol.handle, this.retainingWallColliderMesh.name);
    }
  }

  /** 利用 Vis_Terrain_Yuzhong 预建 BVH 射线毫米级采样路边人行道真实视觉地面高程与坡度法线 */
  public sampleVisualGroundSurface(
    worldX: number,
    worldZ: number,
  ): { y: number; normalY: number } | null {
    if (!this.terrainMesh) {
      return null;
    }
    this.groundRayOrigin.set(worldX, 320, worldZ);
    this.groundRaycaster.set(this.groundRayOrigin, this.groundRayDir);
    this.groundRaycaster.far = 480;
    const hits = this.groundRaycaster.intersectObject(this.terrainMesh, false);
    if (hits.length === 0) {
      return null;
    }
    const hit = hits[0];
    let normalY = 1;
    if (hit.face) {
      this.tempGroundNormal
        .copy(hit.face.normal)
        .applyMatrix3(this.terrainNormalMatrix)
        .normalize();
      normalY = Math.abs(this.tempGroundNormal.y);
    }
    return { y: hit.point.y, normalY };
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

  /** 基于全城路网、地形高程与建筑轮廓批量构建山城堡坎挡土墙、路灯、护栏、黄桷树、屋顶生态、梯坎扶手、滨江灯带、街头烟火道具与重庆招牌 */
  public buildStreetLifeAndSignage(
    scene: THREE.Scene,
    pack: RadarPackData,
    sampleTerrainY: (worldX: number, worldZ: number) => number,
  ): {
    copingSegments: CopingSegment[];
    furnitureLayout: StreetFurnitureLayout;
    streetPropObstacles: StreetPropObstacle[];
  } {
    const wallResult = this.retainingWalls.build(scene, pack, sampleTerrainY);
    this.retainingWallColliderMesh = wallResult.colliderMesh;
    if (wallResult.occluderMesh) {
      this.occluders.push(wallResult.occluderMesh);
    }
    if (!this.foliageGeometries || !this.rooftopGeometries || !this.streetLifeGeometries) {
      throw new Error('高精黄桷树、屋顶套件或街头烟火道具几何资产尚未加载完成');
    }
    const furnitureLayout = this.streetFurniture.build(
      scene,
      pack,
      this.meta.viewpoints,
      sampleTerrainY,
      this.currentPreset,
      this.foliageGeometries,
    );
    const streetLifeLayout = this.streetLife.build(
      scene,
      pack,
      this.meta.viewpoints,
      furnitureLayout,
      wallResult.copingSegments,
      sampleTerrainY,
      (x, z) => this.sampleVisualGroundSurface(x, z),
      this.streetLifeGeometries,
      this.currentPreset,
    );
    this.rooftopEcology.build(
      scene,
      pack,
      this.buildingMeshes,
      this.rooftopGeometries,
      this.currentPreset,
    );
    this.chongqingSignage.build(scene, pack, this.currentPreset, sampleTerrainY);
    this.jiefangbeiScreen.build(scene, this.currentPreset);
    return {
      copingSegments: wallResult.copingSegments,
      furnitureLayout,
      streetPropObstacles: streetLifeLayout.pedestrianObstacles,
    };
  }

  public resetVehicleEffects(): void {
    this.heroVehicle.resetEffects();
  }

  public async switchHeroVehicle(
    spec: DrivableVehicleSpec,
    assetLoader: AssetLoader,
  ): Promise<void> {
    await this.heroVehicle.switchVehicle(spec, assetLoader);
  }

  public getActiveVehicleSpec(): DrivableVehicleSpec {
    return this.heroVehicle.getActiveSpec();
  }

  public applyVehicleImpact(event: VehicleImpactEvent): void {
    this.heroVehicle.applyImpact(event);
  }

  public repairHeroVehicle(): void {
    this.heroVehicle.repairVehicle();
  }

  public getVehicleIntegrity(): number {
    return this.heroVehicle.getIntegrity();
  }

  public getVehiclePowerMultiplier(): number {
    return this.heroVehicle.getEnginePowerMultiplier();
  }

  public toggleWeatherPreset(): WeatherPreset {
    return this.weather ? this.weather.togglePreset() : 'clear';
  }

  public getWeatherPreset(): WeatherPreset {
    return this.weather ? this.weather.getPreset() : 'clear';
  }

  public getRainIntensity(): number {
    return this.weather ? this.weather.getRainIntensity() : 0;
  }

  public getWetness(): number {
    return this.weather ? this.weather.getWetness() : 0;
  }

  public getCablewayRideView(): TransitRideView | null {
    return this.cableway.getRideView();
  }

  public getFerryRideView(): TransitRideView | null {
    return this.ferries.getRideView();
  }

  public getNearestFerryPosition(focusPos: THREE.Vector3): THREE.Vector3 | null {
    return this.ferries.getNearestFerryPosition(focusPos);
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
    this.cableway.dispose();
    this.ferries.dispose();
    this.jiangbeizuiSkyline.dispose();
    this.weather?.dispose();
    this.materialUpgrader.dispose();
    this.roadMarkings.dispose();
    this.retainingWalls.dispose();
    this.streetFurniture.dispose();
    this.streetLife.dispose();
    this.rooftopEcology.dispose();
    this.chongqingSignage.dispose();
    this.jiefangbeiScreen.dispose();
    this.skyBuilder?.dispose();
    disposeSharedContactShadowTexture();
  }

  /** 更新两江微浪、细雨积水反光、长江索道、两江渡轮，并令阴影视锥与近景实光跟随主角 */
  public updateAtmosphereAndShadowFocus(
    scene: THREE.Scene,
    elapsedTime: number,
    dt: number,
    cameraPos: THREE.Vector3,
    focusPos: THREE.Vector3,
    sampleTerrainY: (x: number, z: number) => number,
    isTransit = false,
  ): void {
    if (this.waterNode) {
      this.waterNode.position.y = Math.sin(elapsedTime * 0.85) * 0.07;
    }
    this.weather?.update(dt, cameraPos, focusPos, sampleTerrainY, isTransit);
    const wetness = this.getWetness();
    const rainIntensity = this.getRainIntensity();
    this.heroCharacter.setRainState(rainIntensity, dt);
    this.materialUpgrader.setWeatherState(wetness, rainIntensity);
    this.materialUpgrader.update(elapsedTime);
    this.jiangbeizuiSkyline.setWeatherState(wetness);
    this.jiangbeizuiSkyline.update(elapsedTime);
    this.jiefangbeiScreen.update(elapsedTime);
    this.streetFurniture.update(focusPos);
    this.cableway.update(dt);
    this.ferries.update(dt);

    // 细雨天气柔和加重山城江雾纵深并轻压直射日光，凸显湿滑路面霓虹反光
    const isDusk = this.currentPreset === 'dusk';
    if (scene.fog instanceof THREE.FogExp2) {
      const baseDensity = isDusk ? 0.00068 : 0.00056;
      const rainDensity = isDusk ? 0.00105 : 0.00112;
      scene.fog.density = THREE.MathUtils.lerp(baseDensity, rainDensity, rainIntensity);
    }
    const baseSun = isDusk ? 1.48 : 2.35;
    this.sunLight.intensity = THREE.MathUtils.lerp(baseSun, baseSun * 0.62, rainIntensity);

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
    return this.cachedViewpoints.length > 0 ? this.cachedViewpoints : this.meta.viewpoints;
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
    this.streetLife.applyLightingPreset(preset);
    this.rooftopEcology.applyLightingPreset(preset);
    this.chongqingSignage.applyLightingPreset(preset);
    this.jiefangbeiScreen.applyLightingPreset(preset);
    this.cableway.applyLightingPreset(preset);
    this.ferries.applyLightingPreset(preset);
    this.jiangbeizuiSkyline.applyLightingPreset(preset);
    this.weather?.applyLightingPreset(preset);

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

  /** 将 Meshopt/KHR_mesh_quantization 量化后的单网格节点全属性反量化展开为 Float32Array 并烘焙世界矩阵 */
  private extractDequantizedNode(root: THREE.Object3D, name: string): THREE.BufferGeometry {
    const target = root.getObjectByName(name);
    if (!(target instanceof THREE.Mesh)) {
      throw new Error(`GLB 资产缺少必需网格节点: ${name}`);
    }
    target.updateMatrixWorld(true);
    const src = target.geometry;
    const posAttr = src.getAttribute('position');
    if (!posAttr) {
      throw new Error(`GLB 网格缺少顶点位置属性: ${name}`);
    }

    const tempVec = new THREE.Vector3();
    const tempUv = new THREE.Vector2();
    const normalMat = new THREE.Matrix3();

    const positions = new Float32Array(posAttr.count * 3);
    for (let i = 0; i < posAttr.count; i += 1) {
      tempVec.fromBufferAttribute(posAttr, i).applyMatrix4(target.matrixWorld);
      positions[i * 3] = tempVec.x;
      positions[i * 3 + 1] = tempVec.y;
      positions[i * 3 + 2] = tempVec.z;
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const normAttr = src.getAttribute('normal');
    if (normAttr) {
      normalMat.getNormalMatrix(target.matrixWorld);
      const normals = new Float32Array(normAttr.count * 3);
      for (let i = 0; i < normAttr.count; i += 1) {
        tempVec.fromBufferAttribute(normAttr, i).applyMatrix3(normalMat).normalize();
        normals[i * 3] = tempVec.x;
        normals[i * 3 + 1] = tempVec.y;
        normals[i * 3 + 2] = tempVec.z;
      }
      out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    } else {
      out.computeVertexNormals();
    }

    const uvAttr = src.getAttribute('uv');
    if (uvAttr) {
      const uvs = new Float32Array(uvAttr.count * 2);
      for (let i = 0; i < uvAttr.count; i += 1) {
        tempUv.fromBufferAttribute(uvAttr, i);
        uvs[i * 2] = tempUv.x;
        uvs[i * 2 + 1] = tempUv.y;
      }
      out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    }

    const colorAttr = src.getAttribute('color');
    if (colorAttr) {
      const colors = new Float32Array(colorAttr.count * 3);
      for (let i = 0; i < colorAttr.count; i += 1) {
        colors[i * 3] = colorAttr.getX(i);
        colors[i * 3 + 1] = colorAttr.getY(i);
        colors[i * 3 + 2] = colorAttr.getZ(i);
      }
      out.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }

    if (src.index) {
      out.setIndex(src.index.clone());
    }
    out.computeBoundingBox();
    out.computeBoundingSphere();
    return out;
  }

  private extractFoliageGeometries(root: THREE.Object3D): SculptedFoliageGeometries {
    root.updateMatrixWorld(true);
    return {
      trunkGeo: this.extractDequantizedNode(root, 'Huangjue_Trunk'),
      canopyGeo: this.extractDequantizedNode(root, 'Huangjue_Canopy'),
      shrubGeo: this.extractDequantizedNode(root, 'Huangjue_Shrub'),
    };
  }

  private extractRooftopGeometries(root: THREE.Object3D): RooftopPropGeometries {
    root.updateMatrixWorld(true);
    return {
      waterTankGeo: this.extractDequantizedNode(root, 'Roof_WaterTank'),
      acUnitGeo: this.extractDequantizedNode(root, 'Roof_AcUnit'),
      penthouseGeo: this.extractDequantizedNode(root, 'Roof_Penthouse'),
      beaconMastGeo: this.extractDequantizedNode(root, 'Roof_BeaconMast'),
      beaconBulbGeo: this.extractDequantizedNode(root, 'Roof_BeaconBulb'),
    };
  }

  private extractStreetLifeGeometries(root: THREE.Object3D): StreetLifePropGeometries {
    root.updateMatrixWorld(true);
    return {
      busShelterGeo: this.extractDequantizedNode(root, 'Street_BusShelter'),
      busShelterGlowGeo: this.extractDequantizedNode(root, 'Street_BusShelterGlow'),
      hotpotTableGeo: this.extractDequantizedNode(root, 'Street_HotpotTable'),
      hotpotGlowGeo: this.extractDequantizedNode(root, 'Street_HotpotGlow'),
      kioskGeo: this.extractDequantizedNode(root, 'Street_Kiosk'),
      kioskGlowGeo: this.extractDequantizedNode(root, 'Street_KioskGlow'),
      trashBinGeo: this.extractDequantizedNode(root, 'Street_TrashBin'),
      bollardGeo: this.extractDequantizedNode(root, 'Street_Bollard'),
    };
  }
}
