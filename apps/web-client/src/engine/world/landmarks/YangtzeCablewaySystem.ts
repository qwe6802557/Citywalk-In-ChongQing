import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { PhysicsWorld } from '@/engine/physics/PhysicsWorld';
import type { TransitRideView } from '@/engine/traffic/TransitSystem';
import {
  buildYangtzeCablewayColliderSpecs,
  CABLEWAY_END_ANCHOR,
  CABLEWAY_MID_ANCHOR,
  CABLEWAY_NORTH_OCCLUDER_LOCAL_BOXES,
  CABLEWAY_NORTH_WALKABLE_LOCAL_BOXES,
  CABLEWAY_START_ANCHOR,
  CABLEWAY_TERRACE_DEPTH,
  CABLEWAY_TERRACE_EAST_EXT,
  CABLEWAY_TERRACE_ORIGIN,
  CABLEWAY_TERRACE_SPAN,
} from '@/engine/world/landmarks/YangtzeCablewayColliders';
import type { LightingPreset } from '@/game/types';

interface CableCarState {
  group: THREE.Group;
  trackSign: 1 | -1;
  progress: number;
  direction: 1 | -1;
  speedT: number;
  dwellTimer: number;
  position: THREE.Vector3;
  forward: THREE.Vector3;
}

/**
 * 重庆长江索道（空中客车）动态跨江客运系统
 * - 北起新华路临江高地站台，经滨江门式支塔跨越长江宽阔水域直抵南岸江心塔架
 * - 精准按真实悬链线垂度曲线（Catenary Sag）铺设双向承载索与牵引索，驱动 2 台对开红白全景轿厢平滑启停、停站上下客与微风摆动
 * - 支持接入 [T] 键无缝空中观景乘厢视角，并联动 [L] 昼夜灯火切换
 */
export class YangtzeCablewaySystem {
  private readonly root = new THREE.Group();
  private readonly cars: CableCarState[] = [];
  private readonly warmGlowMats: THREE.MeshStandardMaterial[] = [];
  private readonly beaconMats: THREE.MeshStandardMaterial[] = [];
  private terraceGlowMat: THREE.MeshStandardMaterial | null = null;
  private stationSignMat: THREE.MeshStandardMaterial | null = null;
  private stationSignTex: THREE.CanvasTexture | null = null;
  private readonly terraceTextures: THREE.Texture[] = [];
  private readonly walkableSurfaceMeshes: THREE.Mesh[] = [];
  private readonly cameraOccluderMeshes: THREE.Mesh[] = [];

  private readonly startAnchor = CABLEWAY_START_ANCHOR.clone();
  private readonly midAnchor = CABLEWAY_MID_ANCHOR.clone();
  private readonly endAnchor = CABLEWAY_END_ANCHOR.clone();
  private readonly lineAxis = new THREE.Vector3();
  private readonly lineRight = new THREE.Vector3();
  private readonly lineYaw: number;
  private readonly totalSpanMeters: number;

  private readonly tempPos = new THREE.Vector3();
  private readonly tempNextPos = new THREE.Vector3();
  private readonly ridePos = new THREE.Vector3();
  private readonly rideFwd = new THREE.Vector3();

  private elapsedSeconds = 0;

  /** 双向往返承载索横向间距的一半（与 Blender 支塔鞍座 ±3.6m 精确对齐） */
  private static readonly TRACK_HALF_OFFSET = 3.6;
  private static readonly CRUISE_SPEED_MS = 10.5;
  private static readonly DWELL_SECONDS = 4.6;

  constructor() {
    this.root.name = 'Yangtze_Cableway_System';
    this.lineAxis.subVectors(this.endAnchor, this.startAnchor);
    this.totalSpanMeters = this.lineAxis.length();
    const planarDir = new THREE.Vector3(this.lineAxis.x, 0, this.lineAxis.z).normalize();
    // Three.js (Y-Up) 中与前向 (dx, 0, dz) 垂直的右侧水平法向量
    this.lineRight.set(-planarDir.z, 0, planarDir.x).normalize();
    this.lineYaw = Math.atan2(planarDir.x, planarDir.z);
  }

  public async load(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
    initialPreset: LightingPreset,
  ): Promise<void> {
    const gltf = await assetLoader.loadModelGlb('/models/yangtze_cablecar.glb');
    const cabinTpl = gltf.scene.getObjectByName('CableCar_Cabin');
    const pylonTpl = gltf.scene.getObjectByName('Cableway_Pylon');
    const stationTpl = gltf.scene.getObjectByName('Cableway_Station');

    if (!cabinTpl || !pylonTpl || !stationTpl) {
      throw new Error('长江索道 GLB 缺少 CableCar_Cabin / Cableway_Pylon / Cableway_Station 节点');
    }

    // 新华路北岸站房（外包未缩放 Group 承载站房与高清发光招牌，避免 Meshopt 量化节点缩放污染挂件尺寸）
    const northStationWrapper = new THREE.Group();
    northStationWrapper.position.set(this.startAnchor.x, this.startAnchor.y - 7.1, this.startAnchor.z);
    northStationWrapper.rotation.y = this.lineYaw;
    const northStation = this.cloneWithTrackedMaterials(stationTpl);
    northStation.traverse((node) => {
      if (node instanceof THREE.Mesh) {
        node.castShadow = true;
        node.receiveShadow = true;
      }
    });
    northStationWrapper.add(northStation);
    this.mountStationSign(northStationWrapper);
    this.mountNorthStationRayProxies(northStationWrapper);
    this.root.add(northStationWrapper);

    const foundationMat = new THREE.MeshStandardMaterial({
      color: '#6b727d',
      roughness: 0.88,
      metalness: 0.05,
    });
    const northPlinthGeo = new THREE.BoxGeometry(19.5, 9.0, 15.0);
    const northPlinth = new THREE.Mesh(northPlinthGeo, foundationMat);
    northPlinth.name = 'Cableway_NorthPlinth';
    northPlinth.position.set(this.startAnchor.x, this.startAnchor.y - 11.4, this.startAnchor.z);
    northPlinth.rotation.y = this.lineYaw;
    northPlinth.castShadow = true;
    northPlinth.receiveShadow = true;
    this.root.add(northPlinth);
    this.walkableSurfaceMeshes.push(northPlinth);
    this.cameraOccluderMeshes.push(northPlinth);

    // 新华路北站观景露台（X 452, Z 396）临江侧安全护栏与暖金地脚灯带，保护游客视角并精致框定长江全景
    this.buildNorthViewingTerraceRailing();

    // 北岸滨江门式钢混支塔与江心南岸深水支塔（外包未缩放 Group 保护 Meshopt 量化平移，并补全塔顶鞍座横梁与水线潮湿护圈）
    const saddleBeamMat = new THREE.MeshStandardMaterial({
      color: '#2c3645',
      roughness: 0.44,
      metalness: 0.72,
    });
    const wetCollarMat = new THREE.MeshStandardMaterial({
      color: '#262d36',
      roughness: 0.42,
      metalness: 0.08,
    });
    const foamMat = new THREE.MeshBasicMaterial({
      color: '#dbeafe',
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    const saddleGeo = new THREE.BoxGeometry(10.6, 0.72, 1.05);
    const wetCollarGeo = new THREE.BoxGeometry(14.0, 2.6, 6.8);
    const foamRingGeo = new THREE.RingGeometry(7.2, 8.8, 28);
    foamRingGeo.rotateX(-Math.PI / 2);

    for (const anchor of [this.midAnchor, this.endAnchor]) {
      const pylonWrapper = new THREE.Group();
      pylonWrapper.position.set(anchor.x, anchor.y - 34.15, anchor.z);
      pylonWrapper.rotation.y = this.lineYaw;
      const pylon = this.cloneWithTrackedMaterials(pylonTpl);
      pylonWrapper.add(pylon);

      const saddleBeam = new THREE.Mesh(saddleGeo, saddleBeamMat);
      saddleBeam.position.set(0, 34.02, 0);
      saddleBeam.castShadow = true;
      pylonWrapper.add(saddleBeam);
      this.root.add(pylonWrapper);
    }

    // 南岸江心承台水线潮湿混凝土带与江流白沫圈，消除方墩直切水面的生硬感
    const endWetCollar = new THREE.Mesh(wetCollarGeo, wetCollarMat);
    endWetCollar.position.set(this.endAnchor.x, -2.1, this.endAnchor.z);
    endWetCollar.rotation.y = this.lineYaw;
    const endFoamRing = new THREE.Mesh(foamRingGeo, foamMat);
    endFoamRing.position.set(this.endAnchor.x, -2.82, this.endAnchor.z);
    endFoamRing.scale.set(1.05, 1, 0.65);
    endFoamRing.rotation.y = this.lineYaw;
    this.root.add(endWetCollar, endFoamRing);

    // 北岸滨江支塔落地混凝土承台（从塔脚 18.0m 深插至江岸基岩 0.5m，彻底消除 10.69m 悬空）
    const midCaissonGeo = new THREE.BoxGeometry(12.6, 18.0, 5.8);
    const midCaisson = new THREE.Mesh(midCaissonGeo, foundationMat);
    midCaisson.name = 'Cableway_MidCaisson';
    midCaisson.position.set(this.midAnchor.x, this.midAnchor.y - 34.15 - 8.6, this.midAnchor.z);
    midCaisson.rotation.y = this.lineYaw;
    midCaisson.castShadow = true;
    midCaisson.receiveShadow = true;
    this.root.add(midCaisson);
    this.cameraOccluderMeshes.push(midCaisson);

    // 南岸江心支塔深水混凝土承台（延伸至河床 -11m 确保跨江无悬空）
    const caissonGeo = new THREE.BoxGeometry(13.6, 28, 6.4);
    const caisson = new THREE.Mesh(caissonGeo, foundationMat);
    caisson.position.set(this.endAnchor.x, this.endAnchor.y - 34.15 - 15.5, this.endAnchor.z);
    caisson.rotation.y = this.lineYaw;
    caisson.castShadow = true;
    caisson.receiveShadow = true;
    this.root.add(caisson);

    // 双向悬链线承载索与牵引索（使用低面管网格，远距仍清晰可见）
    const cableMat = new THREE.MeshStandardMaterial({
      color: '#1e2630',
      roughness: 0.45,
      metalness: 0.78,
    });
    for (const trackSign of [-1, 1] as const) {
      const pts: THREE.Vector3[] = [];
      const segments = 48;
      for (let i = 0; i <= segments; i += 1) {
        const t = i / segments;
        const pt = new THREE.Vector3();
        this.sampleCablePoint(t, trackSign, pt);
        pts.push(pt);
      }
      const curve = new THREE.CatmullRomCurve3(pts);
      const mainCableGeo = new THREE.TubeGeometry(curve, 52, 0.11, 6, false);
      const mainCable = new THREE.Mesh(mainCableGeo, cableMat);
      this.root.add(mainCable);

      // 紧贴主承载索上方的细牵引索，避免高挑穿切吊架桁架
      const tractionPts = pts.map((p) => new THREE.Vector3(p.x, p.y + 0.24, p.z));
      const tractionGeo = new THREE.TubeGeometry(
        new THREE.CatmullRomCurve3(tractionPts),
        40,
        0.032,
        5,
        false,
      );
      this.root.add(new THREE.Mesh(tractionGeo, cableMat));
    }

    // 两条索道上相向对开的 2 台红白全景轿厢（补齐车顶抱索器滑轮小车与双钢结构吊臂，消除轿厢与钢索间浮空缝隙）
    const hangerMat = new THREE.MeshStandardMaterial({
      color: '#25303d',
      roughness: 0.42,
      metalness: 0.78,
    });
    const bogieGeo = new THREE.BoxGeometry(0.46, 0.36, 3.2);
    const armGeo = new THREE.BoxGeometry(0.16, 2.2, 0.16);
    const crossGeo = new THREE.BoxGeometry(0.22, 0.22, 2.5);

    const initialConfigs: Array<{ trackSign: 1 | -1; progress: number; direction: 1 | -1 }> = [
      { trackSign: 1, progress: 0.18, direction: 1 },
      { trackSign: -1, progress: 0.82, direction: -1 },
    ];
    for (const cfg of initialConfigs) {
      const carGroup = new THREE.Group();
      const cabinMesh = this.cloneWithTrackedMaterials(cabinTpl);
      cabinMesh.traverse((node) => {
        if (node instanceof THREE.Mesh) {
          node.castShadow = true;
          node.receiveShadow = true;
        }
      });
      const bogie = new THREE.Mesh(bogieGeo, hangerMat);
      bogie.position.set(0, 0.12, 0);
      bogie.castShadow = true;
      const armFront = new THREE.Mesh(armGeo, hangerMat);
      armFront.position.set(0, -0.98, 1.05);
      armFront.castShadow = true;
      const armRear = new THREE.Mesh(armGeo, hangerMat);
      armRear.position.set(0, -0.98, -1.05);
      armRear.castShadow = true;
      const crossBar = new THREE.Mesh(crossGeo, hangerMat);
      crossBar.position.set(0, -1.92, 0);
      carGroup.add(cabinMesh, bogie, armFront, armRear, crossBar);
      this.root.add(carGroup);

      const state: CableCarState = {
        group: carGroup,
        trackSign: cfg.trackSign,
        progress: cfg.progress,
        direction: cfg.direction,
        speedT: YangtzeCablewaySystem.CRUISE_SPEED_MS / this.totalSpanMeters,
        dwellTimer: 0,
        position: new THREE.Vector3(),
        forward: new THREE.Vector3(),
      };
      this.cars.push(state);
      this.syncCarTransform(state);
    }

    this.applyLightingPreset(initialPreset);
    scene.add(this.root);
    this.root.updateMatrixWorld(true);
  }

  /** 将长江索道北站、观景露台与跨江支塔的低成本静态盒体碰撞注册至 Rapier3D 物理世界 */
  public bindPhysics(
    physics: PhysicsWorld,
    onColliderRegistered?: (handle: number, meshName: string) => void,
  ): void {
    const specs = buildYangtzeCablewayColliderSpecs(this.lineYaw);
    for (const spec of specs) {
      const col = physics.addStaticBox(spec.halfExtents, spec.position, spec.rotationEuler);
      onColliderRegistered?.(col.handle, spec.name);
    }
  }

  /** 返回索道北站与观景露台的可步行顶面网格，供视觉地表高程与坡度法线查询 */
  public getWalkableSurfaceMeshes(): readonly THREE.Mesh[] {
    return this.walkableSurfaceMeshes;
  }

  /** 返回索道北站实心结构体与露台承重墙网格，供第三人称与拍照相机防穿模遮挡 */
  public getCameraOccluderMeshes(): readonly THREE.Mesh[] {
    return this.cameraOccluderMeshes;
  }

  public update(dt: number): void {
    this.elapsedSeconds += dt;
    const maxSpeedT = YangtzeCablewaySystem.CRUISE_SPEED_MS / this.totalSpanMeters;
    const accelT = 2.4 / this.totalSpanMeters;

    for (const car of this.cars) {
      if (car.dwellTimer > 0) {
        car.dwellTimer = Math.max(0, car.dwellTimer - dt);
        car.speedT = 0;
        this.syncCarTransform(car);
        continue;
      }

      const minT = 0.052;
      const maxT = 0.965;
      const distToEnd = car.direction === 1 ? maxT - car.progress : car.progress - minT;
      const brakeZone = 0.11;
      const targetSpeed =
        distToEnd < brakeZone
          ? maxSpeedT * Math.max(0.14, distToEnd / brakeZone)
          : maxSpeedT;

      if (car.speedT < targetSpeed) {
        car.speedT = Math.min(targetSpeed, car.speedT + accelT * dt);
      } else {
        car.speedT = Math.max(targetSpeed, car.speedT - accelT * 1.4 * dt);
      }

      car.progress += car.direction * car.speedT * dt;
      if (car.direction === 1 && car.progress >= maxT) {
        car.progress = maxT;
        car.direction = -1;
        car.speedT = 0;
        car.dwellTimer = YangtzeCablewaySystem.DWELL_SECONDS;
      } else if (car.direction === -1 && car.progress <= minT) {
        car.progress = minT;
        car.direction = 1;
        car.speedT = 0;
        car.dwellTimer = YangtzeCablewaySystem.DWELL_SECONDS;
      }

      this.syncCarTransform(car);
    }
  }

  /** 按昼夜时段联动调节索道轿厢室内暖灯、北站招牌灯箱与支塔航空红闪障碍灯亮度 */
  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    for (const mat of this.warmGlowMats) {
      // 线性空间克制内舱暖光强度，让外层深色高反光玻璃呈现出天空与江面镜像而非实心奶黄板
      mat.emissive.set('#d97706');
      mat.emissiveIntensity = isDusk ? 0.22 : 0.04;
      mat.color.set(isDusk ? '#4a2a0e' : '#16202e');
    }
    for (const mat of this.beaconMats) {
      mat.emissiveIntensity = isDusk ? 3.2 : 0.7;
    }
    if (this.terraceGlowMat) {
      this.terraceGlowMat.emissiveIntensity = isDusk ? 1.15 : 0.04;
      this.terraceGlowMat.color.set(isDusk ? '#f6c365' : '#3a4350');
    }
    if (this.stationSignMat) {
      this.stationSignMat.emissiveIntensity = isDusk ? 1.25 : 0.14;
    }
  }

  /** 提供 [T] 键无缝切换的长江索道空中客车全景伴飞观景姿态（侧后方构图，轿厢与长江大桥江景同框） */
  public getRideView(): TransitRideView | null {
    const car = this.cars[0];
    if (!car) {
      return null;
    }
    this.rideFwd.copy(car.forward);
    this.ridePos
      .copy(car.position)
      .addScaledVector(this.rideFwd, -12.5)
      .addScaledVector(this.lineRight, 6.2);
    this.ridePos.y -= 1.6;

    let statusText = '长江高空平滑飞渡中';
    if (car.dwellTimer > 0) {
      statusText = car.progress < 0.5 ? '新华路北站停靠上下客中' : '南岸站折返待发中';
    } else if (car.speedT * this.totalSpanMeters < 5.5) {
      statusText = '进出站缓速滑行中';
    }

    return {
      lineId: 'yangtze_cableway',
      lineName: '长江索道 · 空中客车跨江线',
      statusText,
      position: this.ridePos,
      forward: this.rideFwd,
      speedKmh: car.speedT * this.totalSpanMeters * 3.6,
    };
  }

  /** 返回索道北岸观景打卡点供战术菜单与快捷巡礼使用 */
  public getStationViewpoint(): {
    id: string;
    label: string;
    x: number;
    y: number;
    z: number;
    yaw: number;
    vehicleX: number;
    vehicleY: number;
    vehicleZ: number;
  } {
    // 实测 (452, 396) 地表高程 56.64m、(446, 392) 地表高程 58.10m，抬升至地面上方安全落点杜绝穿地坠空
    return {
      id: 'yangtze_cableway',
      label: '长江索道 · 跨江飞渡',
      x: 452,
      y: 58.2,
      z: 396,
      yaw: this.lineYaw + Math.PI,
      vehicleX: 446,
      vehicleY: 59.8,
      vehicleZ: 392,
    };
  }

  public dispose(): void {
    this.stationSignTex?.dispose();
    this.stationSignTex = null;
    this.stationSignMat = null;
    this.terraceGlowMat = null;
    for (const tex of this.terraceTextures) {
      tex.dispose();
    }
    this.terraceTextures.length = 0;
    this.walkableSurfaceMeshes.length = 0;
    this.cameraOccluderMeshes.length = 0;
    this.root.traverse((node) => {
      if (node instanceof THREE.Mesh) {
        node.geometry.dispose();
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for (const m of mats) {
          m.dispose();
        }
      }
    });
    this.root.removeFromParent();
  }

  /** 分段采样两跨悬链线（北站 -> 滨江支塔 -> 南岸支塔），真实还原跨江钢索垂度 */
  private sampleCablePoint(t: number, trackSign: 1 | -1, out: THREE.Vector3): void {
    const splitT = 0.31;
    if (t <= splitT) {
      const u = THREE.MathUtils.clamp(t / splitT, 0, 1);
      out.lerpVectors(this.startAnchor, this.midAnchor, u);
      const sag = 4 * u * (1 - u) * 2.2;
      out.y -= sag;
    } else {
      const u = THREE.MathUtils.clamp((t - splitT) / (1 - splitT), 0, 1);
      out.lerpVectors(this.midAnchor, this.endAnchor, u);
      const sag = 4 * u * (1 - u) * 7.8;
      out.y -= sag;
    }
    out.addScaledVector(this.lineRight, trackSign * YangtzeCablewaySystem.TRACK_HALF_OFFSET);
  }

  private syncCarTransform(car: CableCarState): void {
    this.sampleCablePoint(car.progress, car.trackSign, this.tempPos);
    const step = 0.004 * car.direction;
    this.sampleCablePoint(
      THREE.MathUtils.clamp(car.progress + step, 0, 1),
      car.trackSign,
      this.tempNextPos,
    );
    car.position.copy(this.tempPos);
    car.forward.subVectors(this.tempNextPos, this.tempPos);
    if (car.forward.lengthSq() < 1e-6) {
      car.forward.copy(this.lineAxis).multiplyScalar(car.direction);
    }
    car.forward.normalize();

    car.group.position.copy(this.tempPos);
    // 重力自然下垂 + 江风轻柔横向微摆，轿厢始终保持水平悬垂（仅绕 Y 对齐索道航向）
    const windSwayRoll =
      Math.sin(this.elapsedSeconds * 1.15 + car.trackSign * 1.4) * 0.026;
    const accelPitch =
      Math.cos(this.elapsedSeconds * 0.85 + car.trackSign) * 0.012;
    car.group.rotation.set(accelPitch, this.lineYaw, windSwayRoll, 'YXZ');
  }

  /** 在新华路索道北站观景露台临崖边修建实心悬挑观景平台、混凝土承重墩与紧贴台缘的安全护栏 */
  private buildNorthViewingTerraceRailing(): void {
    const railGroup = new THREE.Group();
    railGroup.name = 'Cableway_NorthTerrace_Railing';
    // 紧贴青石广场临江边缘落位并微向东北错开站房正立面，杜绝护栏横穿站房底层玻璃或凌空悬置
    railGroup.position.copy(CABLEWAY_TERRACE_ORIGIN);
    railGroup.rotation.y = this.lineYaw;

    const texLoader = new THREE.TextureLoader();
    const loadTerraceTex = (url: string, isColor: boolean): THREE.Texture => {
      const tex = texLoader.load(url);
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(3.2, 1.4);
      tex.anisotropy = 8;
      if (isColor) {
        tex.colorSpace = THREE.SRGBColorSpace;
      }
      this.terraceTextures.push(tex);
      return tex;
    };

    const stoneMat = new THREE.MeshStandardMaterial({
      color: '#cfd5dc',
      map: loadTerraceTex('/textures/cq_terrain_plaza_albedo.jpg', true),
      normalMap: loadTerraceTex('/textures/cq_terrain_plaza_normal.jpg', false),
      normalScale: new THREE.Vector2(0.75, 0.75),
      roughnessMap: loadTerraceTex('/textures/cq_terrain_plaza_roughness.jpg', false),
      roughness: 0.78,
      metalness: 0.05,
    });
    const pierMat = new THREE.MeshStandardMaterial({
      color: '#636c78',
      roughness: 0.88,
      metalness: 0.05,
    });
    const steelMat = new THREE.MeshStandardMaterial({
      color: '#2e3744',
      roughness: 0.42,
      metalness: 0.74,
    });
    const glowMat = new THREE.MeshStandardMaterial({
      color: '#f6c365',
      emissive: '#f59e0b',
      emissiveIntensity: 1.15,
      roughness: 0.3,
      metalness: 0.25,
    });
    this.terraceGlowMat = glowMat;

    const span = CABLEWAY_TERRACE_SPAN;
    const deckDepth = CABLEWAY_TERRACE_DEPTH;
    // 悬挑花岗岩观景露台板向内（-Z 朝向站前广场）衔接原生坡地，下挂混凝土围梁与三根落地支撑柱直插崖岩
    const deckSlab = new THREE.Mesh(new THREE.BoxGeometry(span + 0.6, 0.48, deckDepth), stoneMat);
    deckSlab.name = 'Cableway_TerraceDeck_Main';
    deckSlab.position.set(0, -0.22, -deckDepth * 0.5 + 0.25);
    deckSlab.receiveShadow = true;
    deckSlab.castShadow = true;
    const edgeApron = new THREE.Mesh(new THREE.BoxGeometry(span + 0.6, 1.45, 0.42), pierMat);
    edgeApron.name = 'Cableway_TerraceApron';
    edgeApron.position.set(0, -0.78, 0.04);
    railGroup.add(deckSlab, edgeApron);
    this.walkableSurfaceMeshes.push(deckSlab);
    this.cameraOccluderMeshes.push(deckSlab, edgeApron);

    const pierGeo = new THREE.BoxGeometry(0.9, 10.5, 0.9);
    for (const px of [-span * 0.42, 0, span * 0.42]) {
      const pier = new THREE.Mesh(pierGeo, pierMat);
      pier.position.set(px, -5.5, -0.35);
      railGroup.add(pier);
    }

    const topBar = new THREE.Mesh(new THREE.BoxGeometry(span, 0.08, 0.1), steelMat);
    topBar.position.set(0, 1.06, 0);
    topBar.castShadow = true;
    const midBar = new THREE.Mesh(new THREE.BoxGeometry(span, 0.06, 0.08), steelMat);
    midBar.position.set(0, 0.62, 0);
    midBar.castShadow = true;
    const curbStrip = new THREE.Mesh(new THREE.BoxGeometry(span, 0.12, 0.2), glowMat);
    curbStrip.position.set(0, 0.08, 0);
    curbStrip.castShadow = true;
    curbStrip.receiveShadow = true;
    railGroup.add(topBar, midBar, curbStrip);

    const postGeo = new THREE.BoxGeometry(0.1, 1.12, 0.1);
    for (let x = -span * 0.5; x <= span * 0.5 + 0.01; x += 2.26) {
      const post = new THREE.Mesh(postGeo, steelMat);
      post.position.set(x, 0.56, 0);
      post.castShadow = true;
      railGroup.add(post);
    }

    // 右侧 (-X) 回折安全栏杆向站房坡地自然收口，左侧 (+X) 畅通衔接延伸观景露台直至外侧封口护栏
    const sideLen = deckDepth - 0.55;
    const sideTopGeo = new THREE.BoxGeometry(0.1, 0.08, sideLen);
    const sideMidGeo = new THREE.BoxGeometry(0.08, 0.06, sideLen);
    const sideCurbGeo = new THREE.BoxGeometry(0.2, 0.12, sideLen);
    for (const sx of [-span * 0.5]) {
      const sTop = new THREE.Mesh(sideTopGeo, steelMat);
      sTop.position.set(sx, 1.06, -sideLen * 0.5);
      sTop.castShadow = true;
      const sMid = new THREE.Mesh(sideMidGeo, steelMat);
      sMid.position.set(sx, 0.62, -sideLen * 0.5);
      sMid.castShadow = true;
      const sCurb = new THREE.Mesh(sideCurbGeo, glowMat);
      sCurb.position.set(sx, 0.08, -sideLen * 0.5);
      sCurb.castShadow = true;
      sCurb.receiveShadow = true;
      railGroup.add(sTop, sMid, sCurb);
      for (const sz of [-sideLen * 0.5, -sideLen]) {
        const sPost = new THREE.Mesh(postGeo, steelMat);
        sPost.position.set(sx, 0.56, sz);
        sPost.castShadow = true;
        railGroup.add(sPost);
      }
    }

    // 沿露台右侧 (-X) 与左侧 (+X，索道站前宽幅广场临崖一侧) 完整延伸护栏、压顶石墩与深扎坡体的混凝土护崖裙墙
    const addRimSegment = (
      x0: number,
      z0: number,
      x1: number,
      z1: number,
      addCliffWall: boolean,
    ): void => {
      const segLen = Math.hypot(x1 - x0, z1 - z0);
      if (segLen < 0.2) {
        return;
      }
      const mx = (x0 + x1) * 0.5;
      const mz = (z0 + z1) * 0.5;
      const yaw = Math.atan2(x1 - x0, z1 - z0);

      const tBar = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.08, segLen + 0.08), steelMat);
      tBar.position.set(mx, 1.06, mz);
      tBar.rotation.y = yaw;
      tBar.castShadow = true;
      const mBar = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.06, segLen + 0.08), steelMat);
      mBar.position.set(mx, 0.62, mz);
      mBar.rotation.y = yaw;
      mBar.castShadow = true;
      const cBar = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.14, segLen + 0.1), glowMat);
      cBar.position.set(mx, 0.08, mz);
      cBar.rotation.y = yaw;
      cBar.castShadow = true;
      cBar.receiveShadow = true;
      railGroup.add(tBar, mBar, cBar);

      if (addCliffWall) {
        const wall = new THREE.Mesh(new THREE.BoxGeometry(0.46, 4.6, segLen + 0.14), pierMat);
        wall.name = 'Cableway_TerraceCliffWall';
        wall.position.set(mx, -2.28, mz);
        wall.rotation.y = yaw;
        wall.castShadow = true;
        wall.receiveShadow = true;
        railGroup.add(wall);
        this.cameraOccluderMeshes.push(wall);
      }

      const steps = Math.max(1, Math.round(segLen / 2.3));
      for (let k = 1; k <= steps; k += 1) {
        const frac = k / steps;
        const p = new THREE.Mesh(postGeo, steelMat);
        p.position.set(x0 + (x1 - x0) * frac, 0.56, z0 + (z1 - z0) * frac);
        p.rotation.y = yaw;
        p.castShadow = true;
        railGroup.add(p);
      }
    };

    // 屏幕左侧 (+X) 临崖直坠边：沿临江崖缘延展 19m 并顺沿台板深度 (-sideLen) 回折收口至站前广场自然接坡处，杜绝栏杆插埋斜坡混凝土
    const eastEndX = span * 0.5 + CABLEWAY_TERRACE_EAST_EXT;
    addRimSegment(span * 0.5, 0, eastEndX, 0, true);
    addRimSegment(eastEndX, 0, eastEndX, -sideLen, true);
    // 同步加宽左侧 (+X) 站前观景石板与外缘混凝土承重梁，确保游客步入左侧延伸带时脚下实心平齐
    const eastDeck = new THREE.Mesh(new THREE.BoxGeometry(CABLEWAY_TERRACE_EAST_EXT, 0.48, deckDepth), stoneMat);
    eastDeck.name = 'Cableway_TerraceDeck_East';
    eastDeck.position.set(span * 0.5 + CABLEWAY_TERRACE_EAST_EXT * 0.5, -0.22, -deckDepth * 0.5 + 0.25);
    eastDeck.receiveShadow = true;
    eastDeck.castShadow = true;
    railGroup.add(eastDeck);
    this.walkableSurfaceMeshes.push(eastDeck);
    this.cameraOccluderMeshes.push(eastDeck);
    for (const px of [span * 0.5 + 6.0, span * 0.5 + 12.5, eastEndX - 0.6]) {
      const pier = new THREE.Mesh(pierGeo, pierMat);
      pier.position.set(px, -5.5, -0.35);
      railGroup.add(pier);
    }

    // 在主观景露台背侧增设 2 张实木钢构观景长椅，增添打卡露台烟火与停留氛围
    const benchWoodMat = new THREE.MeshStandardMaterial({
      color: '#6e4c32',
      roughness: 0.72,
      metalness: 0.06,
    });
    const benchSeatGeo = new THREE.BoxGeometry(2.2, 0.09, 0.52);
    const benchLegGeo = new THREE.BoxGeometry(0.14, 0.42, 0.46);
    for (const bx of [-3.2, 3.2, 11.2]) {
      const seat = new THREE.Mesh(benchSeatGeo, benchWoodMat);
      seat.position.set(bx, 0.46, -4.4);
      seat.castShadow = true;
      seat.receiveShadow = true;
      const legL = new THREE.Mesh(benchLegGeo, steelMat);
      legL.position.set(bx - 0.85, 0.21, -4.4);
      legL.castShadow = true;
      const legR = new THREE.Mesh(benchLegGeo, steelMat);
      legR.position.set(bx + 0.85, 0.21, -4.4);
      legR.castShadow = true;
      railGroup.add(seat, legL, legR);
    }

    this.root.add(railGroup);
  }

  /** 为北站台帽、悬挑站台与实心候车厅构建轻量不可见盒体射线代理，供视觉地表与相机遮挡精确查询 */
  private mountNorthStationRayProxies(stationRoot: THREE.Object3D): void {
    const proxyMat = new THREE.MeshBasicMaterial();
    for (const spec of CABLEWAY_NORTH_WALKABLE_LOCAL_BOXES) {
      const geo = new THREE.BoxGeometry(spec.size[0], spec.size[1], spec.size[2]);
      const mesh = new THREE.Mesh(geo, proxyMat);
      mesh.name = spec.name;
      mesh.position.set(spec.center[0], spec.center[1], spec.center[2]);
      mesh.visible = false;
      stationRoot.add(mesh);
      this.walkableSurfaceMeshes.push(mesh);
      if (spec.name === 'Cableway_PlatformDeck_WalkProxy') {
        this.cameraOccluderMeshes.push(mesh);
      }
    }
    for (const spec of CABLEWAY_NORTH_OCCLUDER_LOCAL_BOXES) {
      const geo = new THREE.BoxGeometry(spec.size[0], spec.size[1], spec.size[2]);
      const mesh = new THREE.Mesh(geo, proxyMat);
      mesh.name = spec.name;
      mesh.position.set(spec.center[0], spec.center[1], spec.center[2]);
      mesh.visible = false;
      stationRoot.add(mesh);
      this.cameraOccluderMeshes.push(mesh);
    }
  }

  /** 在索道北站临街正门牌匾背架挂载高清「长江索道 · 新华路北站」发光招牌 */
  private mountStationSign(stationRoot: THREE.Object3D): void {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 192;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
    grad.addColorStop(0, '#851814');
    grad.addColorStop(1, '#4a0b09');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = '#f2c15a';
    ctx.lineWidth = 8;
    ctx.strokeRect(10, 10, canvas.width - 20, canvas.height - 20);
    ctx.strokeStyle = 'rgba(242, 193, 90, 0.45)';
    ctx.lineWidth = 2;
    ctx.strokeRect(20, 20, canvas.width - 40, canvas.height - 40);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff3cf';
    ctx.font = '700 76px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillText('长江索道 · 新华路北站', canvas.width * 0.5, 86);

    ctx.fillStyle = '#f6cc76';
    ctx.font = '600 24px "Segoe UI", "Helvetica Neue", sans-serif';
    ctx.fillText('YANGTZE RIVER CABLEWAY · CHONGQING AERIAL BUS', canvas.width * 0.5, 148);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    this.stationSignTex = tex;

    const signMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: tex,
      emissive: '#ffffff',
      emissiveMap: tex,
      emissiveIntensity: 1.25,
      roughness: 0.34,
      metalness: 0.08,
    });
    this.stationSignMat = signMat;

    const signMesh = new THREE.Mesh(new THREE.PlaneGeometry(10.8, 1.96), signMat);
    // 精准贴合 Cableway_Station 临街门楣牌匾背架外立面（Blender +Y 11.15 -> Three.js -Z 11.38）
    signMesh.position.set(0, 8.7, -11.39);
    signMesh.rotation.y = Math.PI;
    stationRoot.add(signMesh);
  }

  private cloneWithTrackedMaterials(template: THREE.Object3D): THREE.Object3D {
    const clone = template.clone(true);
    clone.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      const rawMats = Array.isArray(node.material) ? node.material : [node.material];
      let hasTranslucent = false;
      const clonedMats = rawMats.map((m) => {
        if (!(m instanceof THREE.MeshStandardMaterial)) {
          return m;
        }
        const copy = m.clone();
        if (copy.transparent || copy.opacity < 0.99) {
          hasTranslucent = true;
          copy.transparent = true;
          copy.depthWrite = false;
          copy.side = THREE.DoubleSide;
          if (copy.name.includes('Glass')) {
            copy.color.set('#0c1c2e');
            copy.roughness = 0.05;
            copy.metalness = 0.85;
            copy.envMapIntensity = 2.4;
            copy.opacity = 0.84;
          }
        }
        if (copy.name.includes('WarmGlow')) {
          this.warmGlowMats.push(copy);
        } else if (copy.name.includes('Beacon')) {
          this.beaconMats.push(copy);
        }
        return copy;
      });
      node.castShadow = !hasTranslucent;
      node.receiveShadow = true;
      node.material = Array.isArray(node.material) ? clonedMats : clonedMats[0];
    });
    return clone;
  }
}
