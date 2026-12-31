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
import type {
  RadarBuildingFootprint,
  RadarPackData,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';
import type { StreetPoiAnchor } from '@/engine/pedestrians/PedestrianTypes';
import type { SignalIntersection } from '@/engine/traffic/signals/IntersectionDetector';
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
import type {
  StepDeckChain,
  StepHandrailChain,
  StreetPropObstacle,
} from '@/engine/world/props/streetlife/ChongqingStreetLifeLayout';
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
  private waterNodeBaseY = -3.0;
  private terrainMesh: THREE.Mesh | null = null;
  private readonly groundSurfaceEntries: Array<{ mesh: THREE.Mesh; normalMatrix: THREE.Matrix3 }> =
    [];
  private readonly roadSurfaceEntries: Array<{ mesh: THREE.Mesh; normalMatrix: THREE.Matrix3 }> =
    [];
  private readonly buildingMeshes: THREE.Mesh[] = [];
  private readonly tempGroundNormal = new THREE.Vector3();
  private readonly groundRaycaster = new THREE.Raycaster();
  private readonly groundRayOrigin = new THREE.Vector3();
  private readonly groundRayDir = new THREE.Vector3(0, -1, 0);
  // 41° 南偏东开阔日光（与来福士 24° 露台栏杆形成 49° 交角、与解放碑机位形成 31° 侧向夹角，确保全城受光行人、主角、长椅与护栏均投射醒目侧向方向影）
  private readonly sunLightOffset = new THREE.Vector3(115, 348, 385);
  private readonly sunLightDir = new THREE.Vector3(115, 348, 385).normalize();
  private readonly sunLightRight = new THREE.Vector3();
  private readonly sunLightUp = new THREE.Vector3();
  private lanternHangerMesh: THREE.InstancedMesh | null = null;
  private lanternHangerMat: THREE.MeshStandardMaterial | null = null;
  private lanternHangerDisposables: Array<{ dispose: () => void }> = [];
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
    this.groundSurfaceEntries.length = 0;
    this.roadSurfaceEntries.length = 0;
    for (const mesh of parsed.cameraOccluders) {
      if (mesh.name === 'Vis_Water_TwoRivers') {
        this.waterNode = mesh;
        this.waterNodeBaseY = mesh.position.y;
        continue;
      }
      if (mesh.name === 'Vis_Steps_Yuzhong') {
        // 隐藏 Blender 导出的无裙边薄片石阶带，全城真实山城梯坎统一由实心深裙墙 Vis_StepDecks_Yuzhong 承接，平缓广场保留原生花岗岩铺装
        mesh.visible = false;
        continue;
      }
      if (mesh.name === 'Vis_Terrain_Yuzhong') {
        this.terrainMesh = mesh;
        this.groundSurfaceEntries.push({
          mesh,
          normalMatrix: new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld),
        });
      } else if (
        mesh.name === 'Vis_Roads_Yuzhong' ||
        mesh.name === 'Vis_Bridges_Yuzhong'
      ) {
        const entry = {
          mesh,
          normalMatrix: new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld),
        };
        this.groundSurfaceEntries.push(entry);
        this.roadSurfaceEntries.push(entry);
      } else if (mesh.name.startsWith('Vis_Bldg_')) {
        this.buildingMeshes.push(mesh);
      }
      this.occluders.push(mesh);
    }

    const rafflesDeck = this.jiangbeizuiSkyline.getRafflesDeckMesh();
    if (rafflesDeck) {
      rafflesDeck.updateMatrixWorld(true);
      this.groundSurfaceEntries.push({
        mesh: rafflesDeck,
        normalMatrix: new THREE.Matrix3().getNormalMatrix(rafflesDeck.matrixWorld),
      });
      this.occluders.push(rafflesDeck);
    }

    this.buildHongyadongLanternHangers(parsed.visualRoot, scene);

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
    const rafflesDeck = this.jiangbeizuiSkyline.getRafflesDeckMesh();
    if (rafflesDeck) {
      const deckCol = physics.addStaticTrimeshFromMesh(rafflesDeck);
      onColliderRegistered?.(deckCol.handle, rafflesDeck.name);
    }
    const stepDeckMesh = this.streetLife.getStepDeckMesh();
    if (stepDeckMesh) {
      const stepCol = physics.addStaticTrimeshFromMesh(stepDeckMesh);
      onColliderRegistered?.(stepCol.handle, stepDeckMesh.name);
    }
  }

  /** 联合采样地形、沥青路面、跨江桥面与石阶梯坎的真实视觉顶面高程、坡度法线及沥青车行道标识 */
  public sampleVisualGroundSurface(
    worldX: number,
    worldZ: number,
    refY?: number,
  ): { y: number; normalX: number; normalY: number; normalZ: number; isRoadAsphalt: boolean } | null {
    if (this.groundSurfaceEntries.length === 0) {
      return null;
    }
    const rayTopY = refY !== undefined ? refY + 2.4 : 320;
    this.groundRayOrigin.set(worldX, rayTopY, worldZ);
    this.groundRaycaster.set(this.groundRayOrigin, this.groundRayDir);
    this.groundRaycaster.far = refY !== undefined ? 18 : 480;

    let bestY = -Infinity;
    let bestNx = 0;
    let bestNy = 1;
    let bestNz = 0;
    let bestIsRoadAsphalt = false;
    let found = false;

    for (let i = 0; i < this.groundSurfaceEntries.length; i += 1) {
      const entry = this.groundSurfaceEntries[i];
      const hits = this.groundRaycaster.intersectObject(entry.mesh, false);
      if (hits.length === 0) {
        continue;
      }
      const hit = hits[0];
      if (hit.point.y > bestY) {
        bestY = hit.point.y;
        bestIsRoadAsphalt =
          entry.mesh.name === 'Vis_Roads_Yuzhong' || entry.mesh.name === 'Vis_Bridges_Yuzhong';
        found = true;
        if (hit.face) {
          this.tempGroundNormal
            .copy(hit.face.normal)
            .applyMatrix3(entry.normalMatrix)
            .normalize();
          if (this.tempGroundNormal.y < 0) {
            this.tempGroundNormal.negate();
          }
          bestNx = this.tempGroundNormal.x;
          bestNy = this.tempGroundNormal.y;
          bestNz = this.tempGroundNormal.z;
        } else {
          bestNx = 0;
          bestNy = 1;
          bestNz = 0;
        }
      }
    }

    if (!found) {
      return null;
    }
    return {
      y: bestY,
      normalX: bestNx,
      normalY: bestNy,
      normalZ: bestNz,
      isRoadAsphalt: bestIsRoadAsphalt,
    };
  }

  /** 采样高精度视觉地形网格（Vis_Terrain_Yuzhong）精确高程，供挡土墙与护坡底部扎地校验 */
  public sampleVisualTerrainY(worldX: number, worldZ: number): number | null {
    if (!this.terrainMesh) {
      return null;
    }
    this.groundRayOrigin.set(worldX, 320, worldZ);
    this.groundRaycaster.set(this.groundRayOrigin, this.groundRayDir);
    this.groundRaycaster.far = 520;
    const hits = this.groundRaycaster.intersectObject(this.terrainMesh, false);
    return hits.length > 0 ? hits[0].point.y : null;
  }

  /** 按参考样条高程多层采样真实路面/桥面（Vis_Roads_Yuzhong / Vis_Bridges_Yuzhong），供标线三维贴合与防浮沉校验 */
  public sampleVisualRoadSurface(
    worldX: number,
    worldZ: number,
    refY: number,
  ): {
    y: number;
    normalX: number;
    normalY: number;
    normalZ: number;
    isBridge: boolean;
    blockedByTerrain: boolean;
  } | null {
    if (this.roadSurfaceEntries.length === 0) {
      return null;
    }
    // 关闭 firstHitOnly 以采集立体立交多层路面交点，再按与参考样条最近原则锁定本层路面
    const prevFirstHitOnly = this.groundRaycaster.firstHitOnly;
    this.groundRaycaster.firstHitOnly = false;
    this.groundRayOrigin.set(worldX, refY + 2.4, worldZ);
    this.groundRaycaster.set(this.groundRayOrigin, this.groundRayDir);
    this.groundRaycaster.far = 4.8;

    const layerHits: Array<{ y: number; nx: number; ny: number; nz: number; isBridge: boolean; diff: number }> = [];
    let bestDiff = Infinity;

    for (let i = 0; i < this.roadSurfaceEntries.length; i += 1) {
      const entry = this.roadSurfaceEntries[i];
      const hits = this.groundRaycaster.intersectObject(entry.mesh, false);
      for (let h = 0; h < hits.length; h += 1) {
        const hit = hits[h];
        const diff = Math.abs(hit.point.y - refY);
        if (diff > 1.8) {
          continue;
        }
        let nx = 0;
        let ny = 1;
        let nz = 0;
        if (hit.face) {
          this.tempGroundNormal
            .copy(hit.face.normal)
            .applyMatrix3(entry.normalMatrix)
            .normalize();
          if (this.tempGroundNormal.y < 0) {
            this.tempGroundNormal.negate();
          }
          nx = this.tempGroundNormal.x;
          ny = this.tempGroundNormal.y;
          nz = this.tempGroundNormal.z;
        }
        layerHits.push({
          y: hit.point.y,
          nx,
          ny,
          nz,
          isBridge: entry.mesh.name === 'Vis_Bridges_Yuzhong',
          diff,
        });
        if (diff < bestDiff) {
          bestDiff = diff;
        }
      }
    }

    let bestY = -Infinity;
    let bestNx = 0;
    let bestNy = 1;
    let bestNz = 0;
    let bestIsBridge = false;
    let found = false;

    if (layerHits.length > 0) {
      let anchorY = 0;
      for (let i = 0; i < layerHits.length; i += 1) {
        if (layerHits[i].diff === bestDiff) {
          anchorY = layerHits[i].y;
          break;
        }
      }
      // 同层相交/重铺的双层沥青丝带（高差 <= 0.35m）统一吸附至最顶层可见表面，避免标线被上覆路面掩埋 5cm
      for (let i = 0; i < layerHits.length; i += 1) {
        const cand = layerHits[i];
        if (Math.abs(cand.y - anchorY) <= 0.35 && cand.y > bestY) {
          bestY = cand.y;
          bestNx = cand.nx;
          bestNy = cand.ny;
          bestNz = cand.nz;
          bestIsBridge = cand.isBridge;
          found = true;
        }
      }
    }

    let blockedByTerrain = false;
    if (found && this.terrainMesh) {
      this.groundRayOrigin.set(worldX, bestY + 2.0, worldZ);
      this.groundRaycaster.set(this.groundRayOrigin, this.groundRayDir);
      this.groundRaycaster.far = 3.0;
      const terrHits = this.groundRaycaster.intersectObject(this.terrainMesh, false);
      for (let t = 0; t < terrHits.length; t += 1) {
        if (terrHits[t].point.y > bestY + 0.03) {
          blockedByTerrain = true;
          break;
        }
      }
    }
    this.groundRaycaster.firstHitOnly = prevFirstHitOnly;

    if (!found) {
      return null;
    }
    return {
      y: bestY,
      normalX: bestNx,
      normalY: bestNy,
      normalZ: bestNz,
      isBridge: bestIsBridge,
      blockedByTerrain,
    };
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

  /** 基于真实 OSM 三维路网样条、视觉路面采样与信号灯路口真源合批构建全城道路标线、斑马线、停止线与导向箭头 */
  public buildRoadMarkings(
    scene: THREE.Scene,
    roads: RadarRoadSegment[],
    intersections: readonly SignalIntersection[] = [],
    buildings: readonly RadarBuildingFootprint[] = [],
  ): void {
    this.roadMarkings.build(
      scene,
      roads,
      intersections,
      (x, z, refY) => this.sampleVisualRoadSurface(x, z, refY),
      (x, z, refY) => this.sampleVisualGroundSurface(x, z, refY),
      buildings,
    );
  }

  /** 基于全城路网、地形高程与建筑轮廓批量构建山城堡坎挡土墙、路灯、护栏、黄桷树、屋顶生态、梯坎扶手、滨江灯带、街头烟火道具与重庆招牌 */
  public buildStreetLifeAndSignage(
    scene: THREE.Scene,
    pack: RadarPackData,
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    signalPoles: ReadonlyArray<{ x: number; y: number; z: number }> = [],
  ): {
    copingSegments: CopingSegment[];
    furnitureLayout: StreetFurnitureLayout;
    streetPropObstacles: StreetPropObstacle[];
    stepDeckChains: StepDeckChain[];
    stepHandrailChains: StepHandrailChain[];
    streetPoiAnchors: StreetPoiAnchor[];
  } {
    const wallResult = this.retainingWalls.build(
      scene,
      pack,
      sampleTerrainY,
      (x, z) => this.sampleVisualTerrainY(x, z),
    );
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
      signalPoles,
      (x, z, refY) => this.sampleVisualGroundSurface(x, z, refY),
      wallResult.copingSegments,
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
      signalPoles,
    );
    // 将全城实心青石梯坎踏步注册为可步行视觉地表，确保主角与行人踏上梯坎及转角平台时零下沉穿模
    const stepDeckMesh = this.streetLife.getStepDeckMesh();
    if (stepDeckMesh) {
      stepDeckMesh.updateMatrixWorld(true);
      this.groundSurfaceEntries.push({
        mesh: stepDeckMesh,
        normalMatrix: new THREE.Matrix3().getNormalMatrix(stepDeckMesh.matrixWorld),
      });
      this.occluders.push(stepDeckMesh);
    }
    this.rooftopEcology.build(
      scene,
      pack,
      this.buildingMeshes,
      this.rooftopGeometries,
      this.currentPreset,
    );
    this.chongqingSignage.build(scene, pack, this.currentPreset, sampleTerrainY);
    this.jiefangbeiScreen.build(scene, this.currentPreset);
    const streetPoiAnchors: StreetPoiAnchor[] = [
      ...streetLifeLayout.hotpotTables.map((p) => ({
        x: p.x,
        y: p.y,
        z: p.z,
        kind: 'hotpot' as const,
      })),
      ...streetLifeLayout.kiosks.map((p) => ({
        x: p.x,
        y: p.y,
        z: p.z,
        kind: 'kiosk' as const,
      })),
    ];
    return {
      copingSegments: wallResult.copingSegments,
      furnitureLayout,
      streetPropObstacles: streetLifeLayout.pedestrianObstacles,
      stepDeckChains: streetLifeLayout.stepDeckChains,
      stepHandrailChains: streetLifeLayout.stepHandrailChains,
      streetPoiAnchors,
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
    if (this.lanternHangerMesh) {
      this.lanternHangerMesh.removeFromParent();
      this.lanternHangerMesh = null;
    }
    this.lanternHangerMat = null;
    for (const item of this.lanternHangerDisposables) {
      item.dispose();
    }
    this.lanternHangerDisposables.length = 0;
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
      // 保留 GLB 节点自带的 waterY(-3.0) 基准高程再叠加微浪起伏，防止水面抬升 3m 淹没渡轮船体与开尔文尾迹
      this.waterNode.position.y = this.waterNodeBaseY + Math.sin(elapsedTime * 0.85) * 0.07;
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
      const baseDensity = isDusk ? 0.00066 : 0.00032;
      const rainDensity = isDusk ? 0.00102 : 0.00084;
      scene.fog.density = THREE.MathUtils.lerp(baseDensity, rainDensity, rainIntensity);
    }
    const baseSun = isDusk ? 1.48 : 3.35;
    this.sunLight.intensity = THREE.MathUtils.lerp(baseSun, baseSun * 0.62, rainIntensity);

    // 在太阳光源正交空间内按精确 16 纹素步长锁定三轴（含坡道垂直高程 Y），彻底根除移动时的建筑阴影闪影与 8m 跳变
    const extent = 118;
    const texelStep = ((extent * 2) / 4096) * 16;
    const u = Math.round(focusPos.dot(this.sunLightRight) / texelStep) * texelStep;
    const v = Math.round(focusPos.dot(this.sunLightUp) / texelStep) * texelStep;
    const w = Math.round(focusPos.dot(this.sunLightDir) / texelStep) * texelStep;
    const sx =
      this.sunLightRight.x * u + this.sunLightUp.x * v + this.sunLightDir.x * w;
    const sy =
      this.sunLightRight.y * u + this.sunLightUp.y * v + this.sunLightDir.y * w;
    const sz =
      this.sunLightRight.z * u + this.sunLightUp.z * v + this.sunLightDir.z * w;
    this.sunTarget.position.set(sx, sy, sz);
    this.sunLight.position.set(
      sx + this.sunLightOffset.x,
      sy + this.sunLightOffset.y,
      sz + this.sunLightOffset.z,
    );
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
      scene.environmentIntensity = preset === 'dusk' ? 0.72 : 0.54;
    }

    this.materialUpgrader.applyLightingPreset(preset);
    this.heroCharacter.applyLightingPreset(preset);
    this.streetFurniture.applyLightingPreset(preset);
    this.streetLife.applyLightingPreset(preset);
    this.rooftopEcology.applyLightingPreset(preset);
    this.chongqingSignage.applyLightingPreset(preset);
    this.jiefangbeiScreen.applyLightingPreset(preset);
    this.cableway.applyLightingPreset(preset);
    this.ferries.applyLightingPreset(preset);
    this.jiangbeizuiSkyline.applyLightingPreset(preset);
    this.weather?.applyLightingPreset(preset);
    if (this.lanternHangerMat) {
      this.lanternHangerMat.emissiveIntensity = preset === 'dusk' ? 0.36 : 0.0;
    }

    if (preset === 'dusk') {
      scene.fog = new THREE.FogExp2('#1b2640', 0.00068);
      this.hemiLight.color.set('#5e7db0');
      this.hemiLight.groundColor.set('#3a2d28');
      this.hemiLight.intensity = 0.76;
      this.sunLight.color.set('#ffa966');
      this.sunLight.intensity = 1.48;
    } else {
      scene.fog = new THREE.FogExp2('#c3d8e8', 0.00032);
      this.hemiLight.color.set('#dcecff');
      this.hemiLight.groundColor.set('#4c5a68');
      this.hemiLight.intensity = 0.50;
      this.sunLight.color.set('#fff3db');
      this.sunLight.intensity = 3.35;
    }
  }

  private setupLighting(scene: THREE.Scene): void {
    this.hemiLight = new THREE.HemisphereLight('#eaf4ff', '#536271', 1.22);
    this.hemiLight.position.set(0, 320, 0);
    scene.add(this.hemiLight);

    this.sunTarget = new THREE.Object3D();
    scene.add(this.sunTarget);

    // 预计算太阳光正交基底，并保持 534m 光距与 855m 深度跨度以越过 WFC(394m) 与来福士(373m) 塔顶
    const worldUp = new THREE.Vector3(0, 1, 0);
    this.sunLightRight.crossVectors(worldUp, this.sunLightDir).normalize();
    this.sunLightUp.crossVectors(this.sunLightDir, this.sunLightRight).normalize();

    this.sunLight = new THREE.DirectionalLight('#fff3db', 3.35);
    this.sunLight.position.copy(this.sunLightOffset);
    this.sunLight.target = this.sunTarget;
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(4096, 4096);
    // 按 5 点 Vogel 盘 PCF 步长精确标定 bias/normalBias，杜绝水平地台自阴影淹没与 8–10cm 护栏杆件消影
    this.sunLight.shadow.camera.near = 25;
    this.sunLight.shadow.camera.far = 880;
    const extent = 118;
    this.sunLight.shadow.camera.left = -extent;
    this.sunLight.shadow.camera.right = extent;
    this.sunLight.shadow.camera.top = extent;
    this.sunLight.shadow.camera.bottom = -extent;
    this.sunLight.shadow.camera.updateProjectionMatrix();
    this.sunLight.shadow.bias = -0.00012;
    this.sunLight.shadow.normalBias = 0.036;
    this.sunLight.shadow.radius = 1.1;
    scene.add(this.sunLight);
  }

  /** 为洪崖洞全部檐下红灯笼按顶点聚类自动补齐铁艺竖向吊杆，彻底消除飞檐下灯笼悬空脱节感（单次合批 Draw Call） */
  private buildHongyadongLanternHangers(visualRoot: THREE.Object3D, scene: THREE.Scene): void {
    const clusters: Array<{
      sx: number;
      sy: number;
      sz: number;
      maxY: number;
      count: number;
      cx: number;
      cy: number;
      cz: number;
    }> = [];
    const tmp = new THREE.Vector3();

    visualRoot.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const hasLantern = mats.some((m) => m?.name === 'Mat_HYD_CrimsonLantern');
      if (!hasLantern) {
        return;
      }
      const posAttr = node.geometry.getAttribute('position');
      if (!posAttr) {
        return;
      }
      const groups = node.geometry.groups;
      const indexAttr = node.geometry.getIndex();
      const visitVertex = (vi: number): void => {
        tmp.fromBufferAttribute(posAttr, vi).applyMatrix4(node.matrixWorld);
        let found: (typeof clusters)[number] | undefined;
        for (let k = 0; k < clusters.length; k += 1) {
          const c = clusters[k];
          const dx = c.cx - tmp.x;
          const dy = c.cy - tmp.y;
          const dz = c.cz - tmp.z;
          if (dx * dx + dy * dy + dz * dz < 0.95 * 0.95) {
            found = c;
            break;
          }
        }
        if (!found) {
          clusters.push({
            sx: tmp.x,
            sy: tmp.y,
            sz: tmp.z,
            maxY: tmp.y,
            count: 1,
            cx: tmp.x,
            cy: tmp.y,
            cz: tmp.z,
          });
        } else {
          found.sx += tmp.x;
          found.sy += tmp.y;
          found.sz += tmp.z;
          found.count += 1;
          if (tmp.y > found.maxY) {
            found.maxY = tmp.y;
          }
          found.cx = found.sx / found.count;
          found.cy = found.sy / found.count;
          found.cz = found.sz / found.count;
        }
      };

      if (groups.length > 0 && indexAttr) {
        for (const g of groups) {
          const mat = mats[g.materialIndex ?? 0];
          if (mat?.name !== 'Mat_HYD_CrimsonLantern') {
            continue;
          }
          const end = g.start + g.count;
          for (let i = g.start; i < end; i += 1) {
            visitVertex(indexAttr.getX(i));
          }
        }
      } else if (mats.length === 1) {
        for (let i = 0; i < posAttr.count; i += 1) {
          visitVertex(i);
        }
      }
    });

    if (clusters.length === 0) {
      return;
    }
    // 向上发射射线实测每盏灯笼正上方飞檐底面精确净距，按实测高度独立缩放吊杆，彻底杜绝穿破屋瓦露头
    const upRay = new THREE.Raycaster();
    upRay.firstHitOnly = true;
    const upDir = new THREE.Vector3(0, 1, 0);
    const upOrig = new THREE.Vector3();
    const validRods: Array<{ cx: number; baseY: number; height: number; cz: number }> = [];
    for (let i = 0; i < clusters.length; i += 1) {
      const c = clusters[i];
      upOrig.set(c.cx, c.maxY + 0.06, c.cz);
      upRay.set(upOrig, upDir);
      upRay.near = 0.02;
      upRay.far = 1.85;
      const hits = upRay.intersectObjects(this.occluders, false);
      if (hits.length === 0) {
        continue;
      }
      const rodH = Math.min(1.45, Math.max(0.18, hits[0].distance + 0.08));
      validRods.push({ cx: c.cx, baseY: c.maxY - 0.02, height: rodH, cz: c.cz });
    }
    if (validRods.length === 0) {
      return;
    }

    const rodGeo = new THREE.CylinderGeometry(0.052, 0.062, 1.0, 6);
    const rodMat = new THREE.MeshStandardMaterial({
      color: '#5a3a26',
      emissive: '#9a4a18',
      emissiveIntensity: this.currentPreset === 'dusk' ? 0.36 : 0.0,
      roughness: 0.52,
      metalness: 0.52,
    });
    const inst = new THREE.InstancedMesh(rodGeo, rodMat, validRods.length);
    inst.name = 'HYD_Lantern_Hangers';
    inst.frustumCulled = false;
    const mtx = new THREE.Matrix4();
    const posV = new THREE.Vector3();
    const quatV = new THREE.Quaternion();
    const sclV = new THREE.Vector3();
    for (let i = 0; i < validRods.length; i += 1) {
      const r = validRods[i];
      posV.set(r.cx, r.baseY + r.height * 0.5, r.cz);
      sclV.set(1, r.height, 1);
      mtx.compose(posV, quatV, sclV);
      inst.setMatrixAt(i, mtx);
    }
    inst.instanceMatrix.needsUpdate = true;
    scene.add(inst);
    this.lanternHangerMesh = inst;
    this.lanternHangerMat = rodMat;
    this.lanternHangerDisposables.push(rodGeo, rodMat);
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
