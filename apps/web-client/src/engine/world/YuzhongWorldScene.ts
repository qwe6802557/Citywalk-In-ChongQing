import * as THREE from 'three';
import type { AssetLoader, ParsedChunkAsset } from '@/engine/core/AssetLoader';
import type {
  CharacterAnimState,
  CharacterSyncPayload,
} from '@/engine/entities/character/CharacterTypes';
import { HeroCharacterActor } from '@/engine/entities/character/HeroCharacterActor';
import { HeroVehicleActor } from '@/engine/entities/vehicle/HeroVehicleActor';
import type { VehicleSyncPayload } from '@/engine/entities/vehicle/VehicleTypes';
import type { PhysicsWorld } from '@/engine/physics/PhysicsWorld';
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
  private hemiLight!: THREE.HemisphereLight;
  private sunLight!: THREE.DirectionalLight;
  private sunTarget!: THREE.Object3D;
  private waterNode: THREE.Object3D | null = null;
  private baseWaterY = -3.0;
  private chunkAsset: ParsedChunkAsset | null = null;
  private meta!: YuzhongChunkMeta;
  private currentPreset: LightingPreset = 'dusk';

  /** 加载渝中半岛区块元数据与 Meshopt 压缩后的 GLB 场景图 */
  public async load(scene: THREE.Scene, assetLoader: AssetLoader): Promise<YuzhongChunkMeta> {
    const metaRes = await fetch('/chunks/yuzhong_0_0.meta.json');
    if (!metaRes.ok) {
      throw new Error(`加载渝中半岛区块元数据失败: HTTP ${metaRes.status}`);
    }
    this.meta = (await metaRes.json()) as YuzhongChunkMeta;
    this.baseWaterY = this.meta.waterY;

    this.setupLighting(scene);
    this.applyLightingPreset(scene, this.currentPreset);

    const [parsed] = await Promise.all([
      assetLoader.loadChunkGlb('/chunks/yuzhong_0_0.glb'),
      this.heroCharacter.load(scene, assetLoader),
      this.heroVehicle.load(scene, assetLoader),
    ]);
    this.chunkAsset = parsed;
    scene.add(parsed.visualRoot);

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

  /** 将区块内的 Col_* 独立低面碰撞体批量注册至 Rapier3D 物理引擎 */
  public bindPhysics(physics: PhysicsWorld): void {
    if (!this.chunkAsset) {
      throw new Error('区块资产尚未加载，无法绑定物理碰撞网格');
    }
    for (const colMesh of this.chunkAsset.colliderMeshes) {
      physics.addStaticTrimeshFromMesh(colMesh);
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

  public dispose(): void {
    this.heroCharacter.dispose();
  }

  /** 更新两江微浪起伏，并令高分辨率太阳阴影视锥跟随主角移动以保障大地图近景阴影锐利 */
  public updateAtmosphereAndShadowFocus(elapsedTime: number, focusPos: THREE.Vector3): void {
    if (this.waterNode) {
      this.waterNode.position.y = Math.sin(elapsedTime * 0.85) * 0.09;
    }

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

  /** 在「山城晴朗日光」与「渝中鎏金暮色」间切换天空、江雾与主光色温，凸显洪崖洞暖光窗格与水晶连廊内透 */
  public applyLightingPreset(scene: THREE.Scene, preset: LightingPreset): void {
    this.currentPreset = preset;
    if (preset === 'dusk') {
      scene.background = new THREE.Color('#1a2b46');
      scene.fog = new THREE.FogExp2('#203352', 0.00078);
      this.hemiLight.color.set('#5879a8');
      this.hemiLight.groundColor.set('#272228');
      this.hemiLight.intensity = 0.88;
      this.sunLight.color.set('#ffb870');
      this.sunLight.intensity = 1.65;
    } else {
      scene.background = new THREE.Color('#b6d2e8');
      scene.fog = new THREE.FogExp2('#c4dae9', 0.00072);
      this.hemiLight.color.set('#eaf4ff');
      this.hemiLight.groundColor.set('#536271');
      this.hemiLight.intensity = 1.22;
      this.sunLight.color.set('#fff5e4');
      this.sunLight.intensity = 2.45;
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
    scene.add(this.sunLight);
  }
}
