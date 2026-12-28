import * as THREE from 'three';
import type { AssetLoader, ParsedChunkAsset } from '@/engine/core/AssetLoader';
import type { PhysicsWorld, WheelVisualState } from '@/engine/physics/PhysicsWorld';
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

  public readonly characterRoot = new THREE.Group();
  public readonly vehicleRoot = new THREE.Group();

  private readonly wheelPivots: THREE.Group[] = [];
  private readonly wheelSpinMeshes: THREE.Mesh[] = [];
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

    const parsed = await assetLoader.loadChunkGlb('/chunks/yuzhong_0_0.glb');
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

    this.buildCharacterVisual(scene);
    this.buildVehicleVisual(scene);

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

  public syncCharacter(position: THREE.Vector3, yaw: number, visible: boolean): void {
    this.characterRoot.visible = visible;
    this.characterRoot.position.copy(position);
    this.characterRoot.rotation.y = yaw;
  }

  public syncVehicle(
    position: THREE.Vector3,
    quaternion: THREE.Quaternion,
    wheels: WheelVisualState[],
  ): void {
    this.vehicleRoot.position.copy(position);
    this.vehicleRoot.quaternion.copy(quaternion);

    for (let i = 0; i < wheels.length && i < this.wheelPivots.length; i += 1) {
      const w = wheels[i];
      const pivot = this.wheelPivots[i];
      pivot.position.set(
        w.connection.x,
        w.connection.y - w.suspensionLength,
        w.connection.z,
      );
      pivot.rotation.y = w.steering;
      this.wheelSpinMeshes[i].rotation.x = w.rotation;
    }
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

  private buildCharacterVisual(scene: THREE.Scene): void {
    const jacketMat = new THREE.MeshStandardMaterial({ color: '#d97706', roughness: 0.55 });
    const darkMat = new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.75 });
    const skinMat = new THREE.MeshStandardMaterial({ color: '#f1c29b', roughness: 0.65 });

    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 0.65, 8, 16), jacketMat);
    torso.position.y = 0.05;
    torso.castShadow = true;

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 16), skinMat);
    head.position.y = 0.72;
    head.castShadow = true;

    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.08, 0.12), darkMat);
    visor.position.set(0, 0.74, 0.18);

    this.characterRoot.add(torso, head, visor);
    scene.add(this.characterRoot);
  }

  private buildVehicleVisual(scene: THREE.Scene): void {
    const bodyPaintMat = new THREE.MeshStandardMaterial({
      color: '#e2e8f0',
      roughness: 0.28,
      metalness: 0.55,
    });
    const cabinGlassMat = new THREE.MeshStandardMaterial({
      color: '#0f172a',
      roughness: 0.15,
      metalness: 0.8,
    });
    const accentTrimMat = new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      roughness: 0.4,
    });
    const tireMat = new THREE.MeshStandardMaterial({
      color: '#18181b',
      roughness: 0.88,
    });
    const rimMat = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.3,
      metalness: 0.75,
    });

    const lowerHull = new THREE.Mesh(new THREE.BoxGeometry(1.94, 0.62, 4.28), bodyPaintMat);
    lowerHull.position.y = 0.24;
    lowerHull.castShadow = true;
    lowerHull.receiveShadow = true;

    const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.64, 0.54, 2.1), cabinGlassMat);
    cabin.position.set(0, 0.76, -0.18);
    cabin.castShadow = true;

    const tailBar = new THREE.Mesh(new THREE.BoxGeometry(1.76, 0.1, 0.08), accentTrimMat);
    tailBar.position.set(0, 0.42, -2.14);

    this.vehicleRoot.add(lowerHull, cabin, tailBar);

    const wheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.3, 20);
    wheelGeo.rotateZ(Math.PI / 2);
    const rimGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.31, 12);
    rimGeo.rotateZ(Math.PI / 2);

    for (let i = 0; i < 4; i += 1) {
      const pivot = new THREE.Group();
      const tireMesh = new THREE.Mesh(wheelGeo, tireMat);
      tireMesh.castShadow = true;
      const rimMesh = new THREE.Mesh(rimGeo, rimMat);
      tireMesh.add(rimMesh);

      pivot.add(tireMesh);
      this.vehicleRoot.add(pivot);
      this.wheelPivots.push(pivot);
      this.wheelSpinMeshes.push(tireMesh);
    }

    scene.add(this.vehicleRoot);
  }
}
