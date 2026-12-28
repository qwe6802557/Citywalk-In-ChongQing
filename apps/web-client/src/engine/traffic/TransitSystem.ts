import * as THREE from 'three';
import type { TransitAudioSource } from '@/engine/audio/TransitAudioSynth';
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

  public async load(scene: THREE.Scene, url = '/chunks/yuzhong_0_0.transit.json'): Promise<void> {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`加载重庆轨道交通样条数据失败: HTTP ${res.status}`);
    }
    const pack = (await res.json()) as TransitPackFile;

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

      const carMeshes: THREE.Group[] = [];
      for (let c = 0; c < spec.carCount; c += 1) {
        const isEndCab = c === 0 || c === spec.carCount - 1;
        const carGroup = this.buildCarriageMesh(spec, isEndCab, c === 0);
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

  /** 按昼夜时段调节轨道列车车窗内透与车头灯自发光，防止暮色过曝刺眼及日间亮黄 */
  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    for (const mat of this.windowGlowMats) {
      mat.color.set(isDusk ? '#f5e1a8' : '#263445');
      mat.emissiveIntensity = isDusk ? 0.92 : 0.04;
    }
    for (const mat of this.headLightMats) {
      mat.emissiveIntensity = isDusk ? 1.9 : 0.45;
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
      // 6 号线采用千厮门大桥西侧高空江面伴飞位，彻底避开桥腹黑顶板并顺览红塔桁架、列车、嘉陵江与洪崖洞夜景
      const westX = -Math.abs(this.rideFwd.z);
      const westZ = this.rideFwd.x * Math.sign(this.rideFwd.z || 1);
      const westLen = Math.hypot(westX, westZ) || 1;
      this.ridePos
        .copy(leadMesh.position)
        .addScaledVector(this.rideFwd, -16.0);
      this.ridePos.x += (westX / westLen) * 28.0;
      this.ridePos.z += (westZ / westLen) * 28.0;
      this.ridePos.y += 10.5;
    } else {
      const noseClearance = tr.spec.carLength * 0.52 + 0.65;
      this.ridePos
        .copy(leadMesh.position)
        .addScaledVector(this.rideFwd, noseClearance);
      this.ridePos.y += 2.15;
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

      this.tempMatrix.lookAt(
        this.tempBogieRear,
        this.tempBogieFront,
        this.upAxis,
      );
      // lookAt 默认令局部 -Z 朝向目标，旋转 180° 使车厢局部 +Z 与轨道正向严格一致
      carObj.quaternion.setFromRotationMatrix(this.tempMatrix);
      carObj.rotateY(Math.PI);
    }
  }

  private buildCarriageMesh(
    spec: TransitLineSpec,
    isEndCab: boolean,
    isTailEnd: boolean,
  ): THREE.Group {
    const group = new THREE.Group();
    const isMonorail = spec.kind === 'monorail';
    const len = spec.carLength;
    const width = isMonorail ? 2.92 : 3.02;
    const bodyH = isMonorail ? 2.65 : 2.95;
    const bodyCenterY = isMonorail ? 1.52 : 1.65;

    const bodyMat = new THREE.MeshStandardMaterial({
      color: isMonorail ? '#e5ecf2' : '#f8fafc',
      roughness: 0.26,
      metalness: 0.38,
    });
    const stripeMat = new THREE.MeshStandardMaterial({
      color: spec.color,
      roughness: 0.32,
      metalness: 0.22,
    });
    const darkSkirtMat = new THREE.MeshStandardMaterial({
      color: '#1e293b',
      roughness: 0.65,
      metalness: 0.35,
    });
    const windowGlowMat = new THREE.MeshStandardMaterial({
      color: '#f5e1a8',
      emissive: '#f5b95b',
      emissiveIntensity: 0.92,
      roughness: 0.22,
      metalness: 0.25,
    });
    const headLightMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: isTailEnd ? '#ef4444' : '#e0f2fe',
      emissiveIntensity: 1.9,
      roughness: 0.15,
    });
    this.windowGlowMats.push(windowGlowMat);
    this.headLightMats.push(headLightMat);

    // 车厢主壳体与流线顶部肩线
    const hull = new THREE.Mesh(new THREE.BoxGeometry(width, bodyH, len), bodyMat);
    hull.position.y = bodyCenterY;
    hull.castShadow = true;
    hull.receiveShadow = true;
    group.add(hull);

    // 线路标志性彩色腰线、车窗深灰铝框与车顶流线空调罩
    const waist = new THREE.Mesh(new THREE.BoxGeometry(width + 0.05, 0.36, len + 0.02), stripeMat);
    waist.position.y = bodyCenterY - 0.42;
    group.add(waist);

    const windowFrame = new THREE.Mesh(
      new THREE.BoxGeometry(width + 0.03, 1.08, len - 1.5),
      darkSkirtMat,
    );
    windowFrame.position.y = bodyCenterY + 0.34;
    group.add(windowFrame);

    const roofPod = new THREE.Mesh(new THREE.BoxGeometry(width * 0.64, 0.24, len * 0.72), stripeMat);
    roofPod.position.y = bodyCenterY + bodyH * 0.5 + 0.12;
    group.add(roofPod);

    // 车厢两侧分格克制暖光乘客车窗阵列
    const winCount = 5;
    const winSpan = (len - 2.4) / winCount;
    for (let w = 0; w < winCount; w += 1) {
      const wz = -((len - 2.4) * 0.5) + (w + 0.5) * winSpan;
      const winBand = new THREE.Mesh(
        new THREE.BoxGeometry(width + 0.07, 0.84, winSpan * 0.68),
        windowGlowMat,
      );
      winBand.position.set(0, bodyCenterY + 0.34, wz);
      group.add(winBand);
    }

    if (isMonorail) {
      for (const side of [-1, 1]) {
        const skirt = new THREE.Mesh(
          new THREE.BoxGeometry(0.46, 1.18, len * 0.94),
          darkSkirtMat,
        );
        skirt.position.set(side * 0.98, -0.22, 0);
        group.add(skirt);
      }
    } else {
      const bogieUnder = new THREE.Mesh(
        new THREE.BoxGeometry(width * 0.82, 0.36, len * 0.88),
        darkSkirtMat,
      );
      bogieUnder.position.y = 0.18;
      group.add(bogieUnder);
    }

    // 首尾流线斜鼻驾驶室、全景风挡与端面车灯
    if (isEndCab) {
      const noseSign = isTailEnd ? -1 : 1;
      const noseTip = new THREE.Mesh(
        new THREE.BoxGeometry(width * 0.92, bodyH * 0.82, 0.78),
        bodyMat,
      );
      noseTip.position.set(0, bodyCenterY - 0.12, noseSign * (len * 0.5 + 0.32));
      group.add(noseTip);

      const noseStripe = new THREE.Mesh(
        new THREE.BoxGeometry(width * 0.94, 0.32, 0.8),
        stripeMat,
      );
      noseStripe.position.set(0, bodyCenterY - 0.44, noseSign * (len * 0.5 + 0.32));
      group.add(noseStripe);

      const windshield = new THREE.Mesh(
        new THREE.BoxGeometry(width * 0.8, 1.02, 0.16),
        darkSkirtMat,
      );
      windshield.position.set(0, bodyCenterY + 0.34, noseSign * (len * 0.5 + 0.68));
      windshield.rotation.x = noseSign * -0.18;
      group.add(windshield);

      for (const lx of [-0.82, 0.82]) {
        const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.18, 0.12), headLightMat);
        lamp.position.set(lx, bodyCenterY - 0.62, noseSign * (len * 0.5 + 0.72));
        group.add(lamp);
      }
    }

    return group;
  }
}
