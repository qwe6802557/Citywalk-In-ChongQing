import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { TransitRideView } from '@/engine/traffic/TransitSystem';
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

  private readonly startAnchor = new THREE.Vector3(465, 58.1, 420);
  private readonly midAnchor = new THREE.Vector3(585, 52.15, 485);
  private readonly endAnchor = new THREE.Vector3(845, 50.15, 650);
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
    northStationWrapper.add(northStation);
    this.mountStationSign(northStationWrapper);
    this.root.add(northStationWrapper);

    const foundationMat = new THREE.MeshStandardMaterial({
      color: '#6b727d',
      roughness: 0.88,
      metalness: 0.05,
    });
    const northPlinthGeo = new THREE.BoxGeometry(19.5, 9.0, 15.0);
    const northPlinth = new THREE.Mesh(northPlinthGeo, foundationMat);
    northPlinth.position.set(this.startAnchor.x, this.startAnchor.y - 11.4, this.startAnchor.z);
    northPlinth.rotation.y = this.lineYaw;
    northPlinth.castShadow = true;
    northPlinth.receiveShadow = true;
    this.root.add(northPlinth);

    // 新华路北站观景露台（X 452, Z 396）临江侧安全护栏与暖金地脚灯带，保护游客视角并精致框定长江全景
    this.buildNorthViewingTerraceRailing();

    // 北岸滨江门式钢混支塔与江心南岸深水支塔（鞍座顶高 34.15m 对齐索道锚高）
    for (const anchor of [this.midAnchor, this.endAnchor]) {
      const pylon = this.cloneWithTrackedMaterials(pylonTpl);
      pylon.position.set(anchor.x, anchor.y - 34.15, anchor.z);
      pylon.rotation.y = this.lineYaw;
      this.root.add(pylon);
    }

    // 北岸滨江支塔落地混凝土承台（从塔脚 18.0m 深插至江岸基岩 0.5m，彻底消除 10.69m 悬空）
    const midCaissonGeo = new THREE.BoxGeometry(12.6, 18.0, 5.8);
    const midCaisson = new THREE.Mesh(midCaissonGeo, foundationMat);
    midCaisson.position.set(this.midAnchor.x, this.midAnchor.y - 34.15 - 8.6, this.midAnchor.z);
    midCaisson.rotation.y = this.lineYaw;
    midCaisson.castShadow = true;
    midCaisson.receiveShadow = true;
    this.root.add(midCaisson);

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

      // 略高于主承载索的牵引索细线
      const tractionPts = pts.map((p) => new THREE.Vector3(p.x, p.y + 0.42, p.z));
      const tractionGeo = new THREE.TubeGeometry(
        new THREE.CatmullRomCurve3(tractionPts),
        40,
        0.05,
        5,
        false,
      );
      this.root.add(new THREE.Mesh(tractionGeo, cableMat));
    }

    // 两条索道上相向对开的 2 台红白全景轿厢
    const initialConfigs: Array<{ trackSign: 1 | -1; progress: number; direction: 1 | -1 }> = [
      { trackSign: 1, progress: 0.18, direction: 1 },
      { trackSign: -1, progress: 0.82, direction: -1 },
    ];
    for (const cfg of initialConfigs) {
      const carGroup = new THREE.Group();
      const cabinMesh = this.cloneWithTrackedMaterials(cabinTpl);
      carGroup.add(cabinMesh);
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

      const minT = 0.035;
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
      mat.emissiveIntensity = isDusk ? 1.35 : 0.08;
      mat.color.set(isDusk ? '#f5c774' : '#2a3442');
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

  /** 在新华路索道北站观景露台临崖边（X 452, Z 396 前方）修建深钢双横梁安全护栏与暖金地脚灯带 */
  private buildNorthViewingTerraceRailing(): void {
    const railGroup = new THREE.Group();
    railGroup.name = 'Cableway_NorthTerrace_Railing';
    // 沿露台临长江东南边缘横向布置 18m 连续安全护栏，距观景打卡点 (452, 56.6, 396) 约 6.8m
    railGroup.position.set(457.8, 56.65, 399.8);
    railGroup.rotation.y = this.lineYaw;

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

    const span = 18.0;
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(span, 0.08, 0.10), steelMat);
    topBar.position.set(0, 1.06, 0);
    const midBar = new THREE.Mesh(new THREE.BoxGeometry(span, 0.06, 0.08), steelMat);
    midBar.position.set(0, 0.62, 0);
    const curbStrip = new THREE.Mesh(new THREE.BoxGeometry(span, 0.14, 0.22), glowMat);
    curbStrip.position.set(0, 0.09, 0);
    railGroup.add(topBar, midBar, curbStrip);

    const postGeo = new THREE.BoxGeometry(0.10, 1.12, 0.10);
    for (let x = -span * 0.5; x <= span * 0.5 + 0.01; x += 2.25) {
      const post = new THREE.Mesh(postGeo, steelMat);
      post.position.set(x, 0.56, 0);
      railGroup.add(post);
    }
    this.root.add(railGroup);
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
