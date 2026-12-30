import * as THREE from 'three';
import type { TransitAudioSource } from '@/engine/audio/TransitAudioSynth';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { createContactShadowDecal } from '@/engine/entities/ContactShadowDecal';
import type { LightingPreset } from '@/game/types';

export interface TransitLineSpec {
  id: string;
  name: string;
  kind: 'monorail' | 'metro';
  color: string;
  carCount: number;
  carLength: number;
  carSpacing: number;
  cruiseSpeedMs: number;
  stationStopCoord: [number, number, number] | null;
  dwellSeconds: number;
  pts: Array<[number, number, number]>;
}

interface TransitPackFile {
  lines: TransitLineSpec[];
}

/** 供 3D 小地图雷达实时绘制列车编组动向的紧凑快照 */
export interface RadarTrainSnapshot {
  id: string;
  color: string;
  carriages: Array<{ x: number; y: number; z: number; yaw: number }>;
}

/** 供 [T] 键轨道观景跟拍相机消费的列车姿态快照 */
export interface TransitRideView {
  lineId: string;
  lineName: string;
  statusText: string;
  position: THREE.Vector3;
  forward: THREE.Vector3;
  speedKmh: number;
}

/**
 * 等弧长参数化三维折线/样条轨迹，确保多节铰接车厢在山城坡道与弯道上间距恒定、零脱轨漂移
 */
class ArcLengthTrack3D {
  public readonly totalLength: number;
  private readonly points: THREE.Vector3[] = [];
  private readonly cumLengths: number[] = [0];

  constructor(rawPts: Array<[number, number, number]>) {
    const curvePts = rawPts.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
    const curve = new THREE.CatmullRomCurve3(curvePts, false, 'catmullrom', 0.25);
    const sampleCount = Math.max(64, rawPts.length * 4);
    const sampled = curve.getPoints(sampleCount);

    let acc = 0;
    for (let i = 0; i < sampled.length; i += 1) {
      this.points.push(sampled[i]);
      if (i > 0) {
        acc += sampled[i].distanceTo(sampled[i - 1]);
        this.cumLengths.push(acc);
      }
    }
    this.totalLength = acc;
  }

  /** 查找空间点在轨道上的最近弧长位置 s */
  public projectCoordToArcLength(coord: [number, number, number]): number {
    const target = new THREE.Vector3(coord[0], coord[1], coord[2]);
    let bestS = this.totalLength * 0.5;
    let bestDist = Infinity;
    for (let i = 0; i < this.points.length; i += 1) {
      const d = this.points[i].distanceToSquared(target);
      if (d < bestDist) {
        bestDist = d;
        bestS = this.cumLengths[i];
      }
    }
    return bestS;
  }

  /** 按精确弧长 s 采样三维轨道点坐标与切向单位向量 */
  public sampleAt(s: number, outPos: THREE.Vector3, outTangent: THREE.Vector3): void {
    const clampedS = Math.max(0, Math.min(this.totalLength, s));
    let low = 0;
    let high = this.cumLengths.length - 1;
    while (low < high - 1) {
      const mid = (low + high) >> 1;
      if (this.cumLengths[mid] <= clampedS) {
        low = mid;
      } else {
        high = mid;
      }
    }

    const s0 = this.cumLengths[low];
    const s1 = this.cumLengths[high];
    const segLen = Math.max(1e-5, s1 - s0);
    const t = (clampedS - s0) / segLen;

    const p0 = this.points[low];
    const p1 = this.points[high];
    outPos.lerpVectors(p0, p1, t);
    outTangent.subVectors(p1, p0).normalize();
  }
}

interface ActiveTrainInstance {
  spec: TransitLineSpec;
  track: ArcLengthTrack3D;
  carMeshes: THREE.Group[];
  headEndLamps: THREE.MeshStandardMaterial[];
  tailEndLamps: THREE.MeshStandardMaterial[];
  centerS: number;
  direction: 1 | -1;
  currentSpeedMs: number;
  dwellTimer: number;
  stationArcS: number | null;
  hasStoppedThisPass: boolean;
  minCenterS: number;
  maxCenterS: number;
}

/**
 * 重庆立体轨道交通动态列车仿真与渲染系统
 * 同时驱动：
 * - 轨道交通 2 号线（4 节跨座式单轨列车：沿嘉陵江高架梁行驶并在 15 层大楼 6F-8F 穿楼站厅内减速停站上下客）
 * - 轨道交通 6 号线（6 节跨江地铁列车：穿行于千厮门嘉陵江大桥下层 Warren 钢桁架箱梁内部）
 */
export class TransitSystem {
  private readonly trains: ActiveTrainInstance[] = [];
  private readonly tempPos = new THREE.Vector3();
  private readonly tempTan = new THREE.Vector3();
  private readonly tempBogieFront = new THREE.Vector3();
  private readonly tempBogieRear = new THREE.Vector3();
  private readonly tempChord = new THREE.Vector3();
  private readonly tempMatrix = new THREE.Matrix4();
  private readonly upAxis = new THREE.Vector3(0, 1, 0);
  private readonly audioFwd = new THREE.Vector3();
  private readonly ridePos = new THREE.Vector3();
  private readonly rideFwd = new THREE.Vector3();
  private readonly audioSourcePool: TransitAudioSource[] = [];
  private readonly windowGlowMats: THREE.MeshStandardMaterial[] = [];
  private readonly headLightMats: THREE.MeshStandardMaterial[] = [];
  private readonly tailLightMats: THREE.MeshStandardMaterial[] = [];
  private readonly ledSignMats: THREE.MeshStandardMaterial[] = [];

  public async load(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
    url = '/chunks/yuzhong_0_0.transit.json',
  ): Promise<void> {
    const [res, trainGltf] = await Promise.all([
      fetch(url),
      assetLoader.loadModelGlb('/models/cq_transit_trains.glb'),
    ]);
    if (!res.ok) {
      throw new Error(`加载重庆轨道交通样条数据失败: HTTP ${res.status}`);
    }
    const pack = (await res.json()) as TransitPackFile;

    const templates = {
      monorailHead: trainGltf.scene.getObjectByName('Monorail2_Head'),
      monorailMid: trainGltf.scene.getObjectByName('Monorail2_Mid'),
      metroHead: trainGltf.scene.getObjectByName('Metro6_Head'),
      metroMid: trainGltf.scene.getObjectByName('Metro6_Mid'),
    };
    if (
      !templates.monorailHead ||
      !templates.monorailMid ||
      !templates.metroHead ||
      !templates.metroMid
    ) {
      throw new Error('cq_transit_trains.glb 缺少必需的 Monorail2/Metro6 车厢节点');
    }

    for (const spec of pack.lines) {
      if (spec.pts.length < 2) {
        continue;
      }
      const track = new ArcLengthTrack3D(spec.pts);
      const halfTrainSpan = ((spec.carCount - 1) * spec.carSpacing) * 0.5 + spec.carLength * 0.5 + 2.0;
      const minCenterS = Math.min(track.totalLength * 0.45, halfTrainSpan);
      const maxCenterS = Math.max(minCenterS + 10, track.totalLength - halfTrainSpan);

      const stationArcS = spec.stationStopCoord
        ? track.projectCoordToArcLength(spec.stationStopCoord)
        : null;

      const headTpl = spec.kind === 'monorail' ? templates.monorailHead : templates.metroHead;
      const midTpl = spec.kind === 'monorail' ? templates.monorailMid : templates.metroMid;

      const carMeshes: THREE.Group[] = [];
      const headEndLamps: THREE.MeshStandardMaterial[] = [];
      const tailEndLamps: THREE.MeshStandardMaterial[] = [];
      const isMetro = spec.kind === 'metro';
      if (isMetro) {
        this.buildMetroTrackBed(scene, track);
      }
      for (let c = 0; c < spec.carCount; c += 1) {
        const isEndCab = c === 0 || c === spec.carCount - 1;
        const isZeroEnd = c === 0;
        const lampBucket = isEndCab ? (isZeroEnd ? tailEndLamps : headEndLamps) : null;
        const carGroup = this.instantiateCarriage(
          isEndCab ? headTpl : midTpl,
          isEndCab && isZeroEnd,
          lampBucket,
          isMetro,
        );
        scene.add(carGroup);
        carMeshes.push(carGroup);
      }

      // 2 号线初始从西侧崖壁向穿楼站厅驶近，以便玩家开局前往观景台即可目睹穿楼进站全过程
      const initialS =
        stationArcS !== null
          ? Math.max(minCenterS + 15, stationArcS - 135)
          : (minCenterS + maxCenterS) * 0.5;

      const instance: ActiveTrainInstance = {
        spec,
        track,
        carMeshes,
        headEndLamps,
        tailEndLamps,
        centerS: initialS,
        direction: 1,
        currentSpeedMs: spec.cruiseSpeedMs * 0.85,
        dwellTimer: 0,
        stationArcS,
        hasStoppedThisPass: false,
        minCenterS,
        maxCenterS,
      };

      this.trains.push(instance);
      this.syncTrainCarriageTransforms(instance);
    }
  }

  public update(dt: number): void {
    for (const tr of this.trains) {
      if (tr.dwellTimer > 0) {
        tr.dwellTimer = Math.max(0, tr.dwellTimer - dt);
        tr.currentSpeedMs = 0;
        continue;
      }

      const vmax = tr.spec.cruiseSpeedMs;
      const accel = 3.2;
      const decel = 3.6;

      const distToEnd =
        tr.direction === 1
          ? tr.maxCenterS - tr.centerS
          : tr.centerS - tr.minCenterS;

      let targetSpeed = vmax;

      // 接近两端山体隧道终点时平顺减速折返
      const endBrakeLimit = Math.sqrt(Math.max(0, 2 * decel * Math.max(0, distToEnd)));
      targetSpeed = Math.min(targetSpeed, endBrakeLimit);

      // 2 号线接近 6F-8F 穿楼站厅中心时精准制动停靠站台
      if (tr.stationArcS !== null && !tr.hasStoppedThisPass) {
        const signedDistToStation = (tr.stationArcS - tr.centerS) * tr.direction;
        if (signedDistToStation > -1.5 && signedDistToStation < 95) {
          if (signedDistToStation <= 0.65) {
            tr.centerS = tr.stationArcS;
            tr.currentSpeedMs = 0;
            tr.dwellTimer = tr.spec.dwellSeconds;
            tr.hasStoppedThisPass = true;
            this.syncTrainCarriageTransforms(tr);
            continue;
          }
          const stationBrakeLimit = Math.max(1.4, Math.sqrt(2 * decel * signedDistToStation));
          targetSpeed = Math.min(targetSpeed, stationBrakeLimit);
        }
      }

      if (tr.currentSpeedMs < targetSpeed) {
        tr.currentSpeedMs = Math.min(targetSpeed, tr.currentSpeedMs + accel * dt);
      } else {
        tr.currentSpeedMs = Math.max(targetSpeed, tr.currentSpeedMs - decel * dt);
      }

      tr.centerS += tr.direction * tr.currentSpeedMs * dt;

      if (tr.direction === 1 && tr.centerS >= tr.maxCenterS - 0.3) {
        tr.centerS = tr.maxCenterS;
        tr.direction = -1;
        tr.currentSpeedMs = 0;
        tr.dwellTimer = 1.8;
        tr.hasStoppedThisPass = false;
      } else if (tr.direction === -1 && tr.centerS <= tr.minCenterS + 0.3) {
        tr.centerS = tr.minCenterS;
        tr.direction = 1;
        tr.currentSpeedMs = 0;
        tr.dwellTimer = 1.8;
        tr.hasStoppedThisPass = false;
      }

      this.syncTrainCarriageTransforms(tr);
    }
  }

  public getLineCount(): number {
    return this.trains.length;
  }

  /** 按昼夜时段调节轨道列车车窗内透、额头 LED 路牌与车头/车尾灯自发光 */
  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    for (const mat of this.windowGlowMats) {
      mat.color.set(isDusk ? '#f5e1a8' : '#263445');
      mat.emissiveIntensity = isDusk ? 0.96 : 0.05;
    }
    for (const mat of this.headLightMats) {
      mat.emissiveIntensity = isDusk ? 2.1 : 0.55;
    }
    for (const mat of this.tailLightMats) {
      mat.emissiveIntensity = isDusk ? 2.0 : 0.45;
    }
    for (const mat of this.ledSignMats) {
      mat.emissiveIntensity = isDusk ? 1.85 : 0.72;
    }
  }

  /** 获取指定轨道列车的实时无遮挡全景观景锚点（2号线车头穿楼视角 / 6号线江面侧上方伴飞跨江全景） */
  public getRideView(lineIndex: number): TransitRideView | null {
    if (lineIndex < 0 || lineIndex >= this.trains.length) {
      return null;
    }
    const tr = this.trains[lineIndex];
    const leadIndex = tr.direction === 1 ? tr.carMeshes.length - 1 : 0;
    const leadMesh = tr.carMeshes[leadIndex];

    this.rideFwd.set(0, 0, tr.direction).applyQuaternion(leadMesh.quaternion).normalize();
    if (tr.spec.kind === 'metro') {
      // 6 号线置身桥腹双线轨道走廊内侧前方 19.5m 逆向迎拍，彻底避开外侧黑桁架斜杆遮挡并让列车居于画面中右区域
      const screenLeftX = -this.rideFwd.z;
      const screenLeftZ = this.rideFwd.x;
      const sideLen = Math.hypot(screenLeftX, screenLeftZ) || 1;
      this.ridePos
        .copy(leadMesh.position)
        .addScaledVector(this.rideFwd, 19.5);
      this.ridePos.x += (screenLeftX / sideLen) * 2.7;
      this.ridePos.z += (screenLeftZ / sideLen) * 2.7;
      this.ridePos.y += 2.35;
    } else {
      // 2 号线在嘉陵江北侧（-Z 临江开阔空域）后 3/4 外部伴飞，远离沿岸站台立柱防止画面右缘穿帮
      const northSign = this.rideFwd.x >= 0 ? 1 : -1;
      const northX = this.rideFwd.z * northSign;
      const northZ = -this.rideFwd.x * northSign;
      const northLen = Math.hypot(northX, northZ) || 1;
      this.ridePos
        .copy(leadMesh.position)
        .addScaledVector(this.rideFwd, -13.5);
      this.ridePos.x += (northX / northLen) * 19.5;
      this.ridePos.z += (northZ / northLen) * 19.5;
      this.ridePos.y += 5.2;
    }

    let statusText = '区间巡航运行中';
    if (tr.dwellTimer > 0 && tr.stationArcS !== null && Math.abs(tr.centerS - tr.stationArcS) < 2) {
      statusText = '穿楼站厅停靠上下客中';
    } else if (tr.dwellTimer > 0) {
      statusText = '隧道折返待发中';
    } else if (tr.currentSpeedMs < tr.spec.cruiseSpeedMs * 0.45) {
      statusText = '进出站缓行中';
    } else if (tr.currentSpeedMs < tr.spec.cruiseSpeedMs * 0.85) {
      statusText = '区间加速运行中';
    }

    return {
      lineId: tr.spec.id,
      lineName: tr.spec.name,
      statusText,
      position: this.ridePos,
      forward: this.rideFwd,
      speedKmh: tr.currentSpeedMs * 3.6,
    };
  }

  /** 导出各条轨道线距听者最近车厢的三维声源坐标与速度向量，供 3D 空间多普勒合成器消费 */
  public getAudioSources(listenerPos: THREE.Vector3): readonly TransitAudioSource[] {
    while (this.audioSourcePool.length < this.trains.length) {
      this.audioSourcePool.push({
        lineId: '',
        kind: 'monorail',
        position: new THREE.Vector3(),
        velocity: new THREE.Vector3(),
        speedMs: 0,
        isDwelling: false,
      });
    }

    for (let i = 0; i < this.trains.length; i += 1) {
      const tr = this.trains[i];
      let nearestCar = tr.carMeshes[0];
      let bestDistSq = Infinity;
      for (const car of tr.carMeshes) {
        const dSq = car.position.distanceToSquared(listenerPos);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          nearestCar = car;
        }
      }

      this.audioFwd.set(0, 0, tr.direction).applyQuaternion(nearestCar.quaternion).normalize();
      const slot = this.audioSourcePool[i];
      slot.lineId = tr.spec.id;
      slot.kind = tr.spec.kind;
      slot.position.copy(nearestCar.position);
      slot.velocity.copy(this.audioFwd).multiplyScalar(tr.currentSpeedMs);
      slot.speedMs = tr.currentSpeedMs;
      slot.isDwelling = tr.dwellTimer > 0;
    }

    this.audioSourcePool.length = this.trains.length;
    return this.audioSourcePool;
  }

  /** 导出所有在线列车各节车厢位置供左下角 GTA 3D 雷达实时绘制编组光标 */
  public getRadarTrains(): RadarTrainSnapshot[] {
    return this.trains.map((tr) => ({
      id: tr.spec.id,
      color: tr.spec.color,
      carriages: tr.carMeshes.map((m) => {
        const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(m.quaternion);
        return {
          x: m.position.x,
          y: m.position.y,
          z: m.position.z,
          yaw: Math.atan2(fwd.x, fwd.z),
        };
      }),
    }));
  }

  /** 利用前后转向架跨距双点采样精确解算每节车厢在三维弯道与坡道上的六自由度姿态 */
  private syncTrainCarriageTransforms(tr: ActiveTrainInstance): void {
    const count = tr.carMeshes.length;
    const spacing = tr.spec.carSpacing;
    const bogieHalfBase = tr.spec.carLength * 0.34;
    const halfSpan = ((count - 1) * spacing) * 0.5;

    for (let i = 0; i < count; i += 1) {
      const carS = tr.centerS - halfSpan + i * spacing;
      tr.track.sampleAt(carS - bogieHalfBase, this.tempBogieRear, this.tempTan);
      tr.track.sampleAt(carS + bogieHalfBase, this.tempBogieFront, this.tempTan);

      this.tempPos.addVectors(this.tempBogieRear, this.tempBogieFront).multiplyScalar(0.5);
      this.tempChord.subVectors(this.tempBogieFront, this.tempBogieRear).normalize();

      const carObj = tr.carMeshes[i];
      carObj.position.copy(this.tempPos);
      // 跨座式单轨车体微抬 0.24m，确保裙板与李子坝穿楼门洞红色门槛留足真实建筑净空不穿模
      if (tr.spec.kind === 'monorail') {
        carObj.position.y += 0.24;
      }

      this.tempMatrix.lookAt(
        this.tempBogieRear,
        this.tempBogieFront,
        this.upAxis,
      );
      // lookAt 默认令局部 -Z 朝向目标，旋转 180° 使车厢局部 +Z 与轨道正向严格一致
      carObj.quaternion.setFromRotationMatrix(this.tempMatrix);
      carObj.rotateY(Math.PI);
    }

    // 随双向折返动态切换领航车头纯白大灯与尾车红尾灯，消除反向行驶时车头显粉红的错位
    const leadMats = tr.direction === 1 ? tr.headEndLamps : tr.tailEndLamps;
    const trailMats = tr.direction === 1 ? tr.tailEndLamps : tr.headEndLamps;
    for (const m of leadMats) {
      m.color.set('#f8fafc');
      m.emissive.set('#fff8e6');
      m.emissiveIntensity = 2.6;
    }
    for (const m of trailMats) {
      m.color.set('#fca5a5');
      m.emissive.set('#ef4444');
      m.emissiveIntensity = 1.9;
    }
  }

  /** 为千厮门大桥下层轨道 6 号线程序化铺设标准 1435mm 钢轨与合批混凝土轨枕，彻底消除裸板悬空感 */
  private buildMetroTrackBed(scene: THREE.Scene, track: ArcLengthTrack3D): void {
    const sleeperSpacing = 1.35;
    const sleeperCount = Math.floor(track.totalLength / sleeperSpacing);
    const sleeperGeo = new THREE.BoxGeometry(2.35, 0.14, 0.24);
    const sleeperMat = new THREE.MeshStandardMaterial({
      color: '#4b5563',
      roughness: 0.9,
      metalness: 0.08,
    });
    const sleepers = new THREE.InstancedMesh(sleeperGeo, sleeperMat, sleeperCount);
    sleepers.receiveShadow = true;

    const p = new THREE.Vector3();
    const fwd = new THREE.Vector3();
    const right = new THREE.Vector3();
    const lookTarget = new THREE.Vector3();
    const mtx = new THREE.Matrix4();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3(1, 1, 1);

    const railLeftPts: THREE.Vector3[] = [];
    const railRightPts: THREE.Vector3[] = [];
    const gaugeHalf = 0.72;

    for (let i = 0; i < sleeperCount; i += 1) {
      const s = (i + 0.5) * sleeperSpacing;
      track.sampleAt(s, p, fwd);
      right.crossVectors(fwd, this.upAxis).normalize();

      this.tempMatrix.lookAt(p, lookTarget.copy(p).add(fwd), this.upAxis);
      quat.setFromRotationMatrix(this.tempMatrix);
      this.tempPos.set(p.x, p.y + 0.05, p.z);
      mtx.compose(this.tempPos, quat, scale);
      sleepers.setMatrixAt(i, mtx);

      if (i % 4 === 0 || i === sleeperCount - 1) {
        railLeftPts.push(
          new THREE.Vector3(p.x - right.x * gaugeHalf, p.y + 0.15, p.z - right.z * gaugeHalf),
        );
        railRightPts.push(
          new THREE.Vector3(p.x + right.x * gaugeHalf, p.y + 0.15, p.z + right.z * gaugeHalf),
        );
      }
    }
    sleepers.instanceMatrix.needsUpdate = true;

    const railMat = new THREE.MeshStandardMaterial({
      color: '#9ca3af',
      roughness: 0.34,
      metalness: 0.82,
    });
    const railL = new THREE.Mesh(
      new THREE.TubeGeometry(
        new THREE.CatmullRomCurve3(railLeftPts),
        Math.min(220, railLeftPts.length * 2),
        0.055,
        5,
        false,
      ),
      railMat,
    );
    const railR = new THREE.Mesh(
      new THREE.TubeGeometry(
        new THREE.CatmullRomCurve3(railRightPts),
        Math.min(220, railRightPts.length * 2),
        0.055,
        5,
        false,
      ),
      railMat,
    );

    const trackGroup = new THREE.Group();
    trackGroup.name = 'Metro6_SteelRails_Sleepers';
    trackGroup.add(sleepers, railL, railR);
    scene.add(trackGroup);
  }

  private instantiateCarriage(
    template: THREE.Object3D,
    isTailEnd: boolean,
    lampBucket: THREE.MeshStandardMaterial[] | null,
    addContactShadow: boolean,
  ): THREE.Group {
    const group = new THREE.Group();
    const clone = template.clone(true);
    if (isTailEnd) {
      clone.rotation.y = Math.PI;
    }

    clone.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      node.castShadow = true;
      node.receiveShadow = true;
      const rawMats = Array.isArray(node.material) ? node.material : [node.material];
      const clonedMats = rawMats.map((m) => {
        if (!(m instanceof THREE.MeshStandardMaterial)) {
          return m;
        }
        const copy = m.clone();
        if (copy.name.includes('WindowGlow')) {
          this.windowGlowMats.push(copy);
        } else if (copy.name.includes('Headlight')) {
          if (lampBucket) {
            lampBucket.push(copy);
          }
          this.headLightMats.push(copy);
        } else if (copy.name.includes('Taillight')) {
          this.tailLightMats.push(copy);
        } else if (copy.name.includes('LedSign')) {
          this.ledSignMats.push(copy);
        }
        return copy;
      });
      node.material = Array.isArray(node.material) ? clonedMats : clonedMats[0];
    });

    if (addContactShadow) {
      const shadow = createContactShadowDecal(3.2, 14.4, 0.78);
      shadow.position.y = 0.14;
      group.add(shadow);
    }

    group.add(clone);
    return group;
  }
}
