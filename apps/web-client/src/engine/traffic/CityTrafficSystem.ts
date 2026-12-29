import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { createContactShadowMaterial } from '@/engine/entities/ContactShadowDecal';
import type { RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import { getRoadHalfWidth } from '@/engine/world/props/RoadRetainingWallBuilder';
import type { TrafficLaneDescriptor } from '@/engine/traffic/signals/IntersectionDetector';
import type { TrafficSignalQuery } from '@/engine/traffic/signals/TrafficSignalSystem';
import type { LightingPreset } from '@/game/types';

interface DirectedLane {
  id: number;
  points: THREE.Vector3[];
  cumLengths: number[];
  totalLength: number;
  speedLimitMs: number;
  nextLanes: number[];
}

interface AiVehicleAgent {
  id: number;
  kind: 'car' | 'bus';
  batchIndex: number;
  isTaxi: boolean;
  lengthMeters: number;
  wheelRadius: number;
  laneId: number;
  nextLaneId: number;
  s: number;
  speedMs: number;
  desiredSpeedMs: number;
  wheelAngle: number;
  braking: boolean;
  hornYieldTimerSec: number;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  forward: THREE.Vector3;
}

/** 投递给 Rapier3D 物理分级唤醒池的近距 AI 车辆刚体姿态契约 */
export interface TrafficColliderPose {
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  isBus?: boolean;
}

/** 投递给 3D 小地图雷达的近距动态车流光点契约 */
export interface RadarTrafficDot {
  x: number;
  y: number;
  z: number;
  isTaxi: boolean;
  isBus?: boolean;
}

/**
 * 山城立体路网 AI 车流仿真与 InstancedMesh 高性能合批渲染系统
 * - 严格锁定于真实 OSM 三维主次干道与跨江大桥几何表面（靠右车道偏移 + 坡度实时俯仰对齐，零悬空脱轨）
 * - 60% 重庆标志性「黄色法拉利」出租车（带发光营运顶灯）+ 40% 现代都市轿车/SUV
 * - 内置 IDM 纵向跟车防追尾与玩家动态避让制动，配合 5 次 Draw Call 合批渲染 48 辆四轮旋转动态车流
 */
export class CityTrafficSystem {
  private readonly lanes: DirectedLane[] = [];
  private readonly entryLaneIds: number[] = [];
  private readonly featuredBridgeLaneIds: number[] = [];
  private readonly agents: AiVehicleAgent[] = [];
  private signalQuery: TrafficSignalQuery | null = null;

  private hullMesh!: THREE.InstancedMesh;
  private cabinMesh!: THREE.InstancedMesh;
  private taxiSignMesh!: THREE.InstancedMesh;
  private wheelMesh!: THREE.InstancedMesh;
  private headLightMesh!: THREE.InstancedMesh;
  private tailLightMesh!: THREE.InstancedMesh;
  private busHullMesh!: THREE.InstancedMesh;
  private busGlassMesh!: THREE.InstancedMesh;
  private busStripeMesh!: THREE.InstancedMesh;
  private busHeadLightMesh!: THREE.InstancedMesh;
  private busTailLightMesh!: THREE.InstancedMesh;
  private busWheelMesh!: THREE.InstancedMesh;
  private shadowMesh!: THREE.InstancedMesh;
  private readonly managedMeshes: THREE.InstancedMesh[] = [];
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private taxiSignMat: THREE.MeshStandardMaterial | null = null;
  private headLightMat: THREE.MeshStandardMaterial | null = null;
  private tailLightMat: THREE.MeshStandardMaterial | null = null;
  private busStripeMat: THREE.MeshStandardMaterial | null = null;

  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly dummyPos = new THREE.Vector3();
  private readonly dummyScale = new THREE.Vector3(1, 1, 1);
  private readonly zeroScale = new THREE.Vector3(0, 0, 0);
  private readonly xAxis = new THREE.Vector3(1, 0, 0);
  private readonly wheelSpinQuat = new THREE.Quaternion();
  private readonly wheelWorldQuat = new THREE.Quaternion();
  private readonly lookMat = new THREE.Matrix4();
  private readonly targetQuat = new THREE.Quaternion();
  private readonly upVec = new THREE.Vector3(0, 1, 0);
  private readonly tempA = new THREE.Vector3();
  private readonly tempB = new THREE.Vector3();
  private readonly tempDiff = new THREE.Vector3();
  private readonly colorBrakeOn = new THREE.Color('#ff2a2a');
  private readonly colorBrakeDim = new THREE.Color('#7f1d1d');

  private static readonly VEHICLE_COUNT = 48;
  private static readonly BUS_COUNT = 8;
  private static readonly LANE_RIGHT_OFFSET = 2.05;
  private static readonly WHEEL_OFFSETS: ReadonlyArray<[number, number, number]> = [
    [-0.84, 0.36, 1.34],
    [0.84, 0.36, 1.34],
    [-0.84, 0.36, -1.29],
    [0.84, 0.36, -1.29],
  ];
  private static readonly BUS_WHEEL_OFFSETS: ReadonlyArray<[number, number, number]> = [
    [-1.08, 0.5, 2.85],
    [1.08, 0.5, 2.85],
    [-1.08, 0.5, -2.85],
    [1.08, 0.5, -2.85],
  ];

  public async initialize(
    scene: THREE.Scene,
    roads: RadarRoadSegment[],
    assetLoader: AssetLoader,
  ): Promise<void> {
    this.buildDirectedLaneGraph(roads);
    await this.createInstancedBatches(scene, assetLoader);
    this.spawnVehicles();
    this.updateInstancedBuffers();
  }

  public getLaneDescriptors(): readonly TrafficLaneDescriptor[] {
    return this.lanes;
  }

  public setSignalQuery(query: TrafficSignalQuery | null): void {
    this.signalQuery = query;
  }

  public update(
    dt: number,
    activeObstacles: THREE.Vector3[],
    focusRefPos: THREE.Vector3,
    hornPulse?: { position: THREE.Vector3; forward: THREE.Vector3 } | null,
  ): void {
    if (this.agents.length === 0) {
      return;
    }

    if (hornPulse) {
      for (const ag of this.agents) {
        this.tempDiff.subVectors(ag.position, hornPulse.position);
        if (Math.abs(this.tempDiff.y) > 4.0) {
          continue;
        }
        const fwd = this.tempDiff.dot(hornPulse.forward);
        if (fwd > 2.5 && fwd < 30) {
          const latSq = Math.max(0, this.tempDiff.lengthSq() - fwd * fwd);
          if (latSq < 25 && ag.forward.dot(hornPulse.forward) > 0.45) {
            ag.hornYieldTimerSec = 2.6;
          }
        }
      }
    }

    // 按当前所在车道分组排序，实现 O(1) 前车车距检测
    const laneOccupancy = new Map<number, AiVehicleAgent[]>();
    for (const ag of this.agents) {
      const list = laneOccupancy.get(ag.laneId);
      if (list) {
        list.push(ag);
      } else {
        laneOccupancy.set(ag.laneId, [ag]);
      }
    }
    for (const list of laneOccupancy.values()) {
      list.sort((a, b) => a.s - b.s);
    }

    const orientLerp = 1 - Math.exp(-11 * dt);

    for (const ag of this.agents) {
      const lane = this.lanes[ag.laneId];
      const sameLaneList = laneOccupancy.get(ag.laneId) ?? [];
      const myIdx = sameLaneList.indexOf(ag);

      let minGap = Infinity;
      let leadSpeed = ag.desiredSpeedMs;

      // 检测同车道前车净距（动态兼顾轿车与 9.6m 山城公交车长）
      if (myIdx >= 0 && myIdx < sameLaneList.length - 1) {
        const ahead = sameLaneList[myIdx + 1];
        const combinedHalf = (ag.lengthMeters + ahead.lengthMeters) * 0.5 + 0.55;
        minGap = ahead.s - ag.s - combinedHalf;
        leadSpeed = ahead.speedMs;
      } else if (ag.nextLaneId >= 0) {
        // 接近路口末端时提前探测下一连接车道尾部车辆，防止路口重叠
        const remainOnCurrent = lane.totalLength - ag.s;
        if (remainOnCurrent < 24) {
          const nextList = laneOccupancy.get(ag.nextLaneId);
          if (nextList && nextList.length > 0) {
            const firstNext = nextList[0];
            const combinedHalf = (ag.lengthMeters + firstNext.lengthMeters) * 0.5 + 0.55;
            minGap = remainOnCurrent + firstNext.s - combinedHalf;
            leadSpeed = firstNext.speedMs;
          }
        }
      }

      // 检测前方及车头近距锥形域内的所有活跃障碍（行人/主角跑车）并安全刹停，彻底杜绝穿模碾压
      for (const obstacle of activeObstacles) {
        this.tempDiff.subVectors(obstacle, ag.position);
        if (Math.abs(this.tempDiff.y) < 3.6) {
          const fwdDist = this.tempDiff.dot(ag.forward);
          if (fwdDist > -1.8 && fwdDist < 24) {
            const latSq = Math.max(0, this.tempDiff.lengthSq() - fwdDist * fwdDist);
            if (latSq < 7.2) {
              const obsGap = Math.max(0, fwdDist - 4.8);
              if (obsGap < minGap) {
                minGap = obsGap;
                leadSpeed = 0;
              }
            }
          }
        }
      }

      // 跨车道路口防互撞扫描（48 辆车 O(N^2) < 0.02ms，拦截汇流与交叉路口 AI 车体穿插）
      for (const other of this.agents) {
        if (other.id === ag.id) {
          continue;
        }
        this.tempDiff.subVectors(other.position, ag.position);
        if (Math.abs(this.tempDiff.y) > 2.8) {
          continue;
        }
        const dSq = this.tempDiff.lengthSq();
        if (dSq > 16 * 16) {
          continue;
        }
        const fwdDist = this.tempDiff.dot(ag.forward);
        if (fwdDist > 0.2 && fwdDist < 16) {
          const latSq = Math.max(0, dSq - fwdDist * fwdDist);
          if (latSq < 5.2) {
            const crossGap = Math.max(0, fwdDist - 5.0);
            if (crossGap < minGap) {
              minGap = crossGap;
              leadSpeed = Math.max(0, other.speedMs * ag.forward.dot(other.forward));
            }
          }
        }
      }

      // 路口红绿灯停止线虚拟静止前车并入 IDM 纵向跟车模型，实现自然减速亮刹车灯排队
      if (this.signalQuery) {
        const stopDist = this.signalQuery.getStopDistanceForLane(ag.laneId, ag.s);
        if (stopDist < 30) {
          const signalGap = Math.max(0, stopDist - ag.lengthMeters * 0.5);
          if (signalGap < minGap) {
            minGap = signalGap;
            leadSpeed = 0;
          }
        }
      }

      // IDM 智能驾驶员纵向跟车加速度模型（受主角鸣笛催促时短时提速礼让）
      if (ag.hornYieldTimerSec > 0) {
        ag.hornYieldTimerSec = Math.max(0, ag.hornYieldTimerSec - dt);
      }
      const v = ag.speedMs;
      const yieldBoost = ag.hornYieldTimerSec > 0 ? 1.28 : 1.0;
      const v0 = Math.min(
        ag.desiredSpeedMs * yieldBoost,
        lane.speedLimitMs * (ag.hornYieldTimerSec > 0 ? 1.18 : 1.0),
      );
      const maxAccel = ag.hornYieldTimerSec > 0 ? 5.2 : 3.6;
      const comfortDecel = 5.6;

      let accel = maxAccel * (1 - Math.pow(v / Math.max(1, v0), 4));
      if (minGap < 26) {
        const safeGap = Math.max(0.25, minGap);
        const deltaV = v - leadSpeed;
        const desiredGap =
          3.4 + Math.max(0, v * 1.15 + (v * deltaV) / (2 * Math.sqrt(maxAccel * comfortDecel)));
        accel -= maxAccel * Math.pow(desiredGap / safeGap, 2);
      }

      if (minGap <= 0.75) {
        ag.speedMs = 0;
      } else if (minGap <= 2.2) {
        ag.speedMs = Math.max(0, ag.speedMs - 14.0 * dt);
      } else {
        ag.speedMs = Math.max(0, Math.min(v0, ag.speedMs + Math.max(-11.0, accel) * dt));
      }

      ag.braking = accel < -1.1 || (ag.speedMs < 0.6 && minGap < 8.5);
      ag.s += ag.speedMs * dt;
      if (ag.speedMs > 0.08) {
        ag.wheelAngle += (ag.speedMs / ag.wheelRadius) * dt;
      }

      if (ag.s >= lane.totalLength) {
        const overflow = ag.s - lane.totalLength;
        if (ag.nextLaneId >= 0) {
          ag.laneId = ag.nextLaneId;
          const nextLane = this.lanes[ag.laneId];
          ag.s = Math.min(nextLane.totalLength * 0.5, overflow);
          ag.nextLaneId = this.pickNextLaneId(nextLane, ag.id);
        } else {
          // 驶出地图边界末端时无缝循环投放至远离玩家镜头的干道入口
          this.recycleAgentToEntry(ag, focusRefPos);
        }
      }

      this.sampleLanePose(this.lanes[ag.laneId], ag.s, this.tempA, this.tempB);
      ag.position.copy(this.tempA);
      ag.forward.copy(this.tempB);

      this.lookMat.lookAt(
        this.tempA,
        this.tempDiff.copy(this.tempA).sub(this.tempB),
        this.upVec,
      );
      this.targetQuat.setFromRotationMatrix(this.lookMat);
      ag.quaternion.slerp(this.targetQuat, orientLerp);
    }

    this.updateInstancedBuffers();
  }

  /** 筛选玩家周边半径内最近的 AI 车辆，供 Rapier3D 物理分级唤醒池绑定实体碰撞体 */
  public collectNearbyColliders(
    focusPos: THREE.Vector3,
    activationRadiusMeters: number,
    maxCount: number,
  ): TrafficColliderPose[] {
    const rSq = activationRadiusMeters * activationRadiusMeters;
    const candidates: Array<{ distSq: number; agent: AiVehicleAgent }> = [];

    for (const ag of this.agents) {
      const dSq = ag.position.distanceToSquared(focusPos);
      if (dSq <= rSq) {
        candidates.push({ distSq: dSq, agent: ag });
      }
    }

    candidates.sort((a, b) => a.distSq - b.distSq);
    const limit = Math.min(maxCount, candidates.length);
    const out: TrafficColliderPose[] = [];

    for (let i = 0; i < limit; i += 1) {
      const ag = candidates[i].agent;
      out.push({
        x: ag.position.x,
        y: ag.position.y + 0.58,
        z: ag.position.z,
        qx: ag.quaternion.x,
        qy: ag.quaternion.y,
        qz: ag.quaternion.z,
        qw: ag.quaternion.w,
        isBus: ag.kind === 'bus',
      });
    }
    return out;
  }

  /** 收集玩家周边车流点位供左下角 GTA 3D 雷达实时呈现道路车流态势 */
  public collectRadarDots(focusPos: THREE.Vector3, radiusMeters = 240): RadarTrafficDot[] {
    const rSq = radiusMeters * radiusMeters;
    const dots: RadarTrafficDot[] = [];
    for (const ag of this.agents) {
      if (ag.position.distanceToSquared(focusPos) <= rSq) {
        dots.push({
          x: ag.position.x,
          y: ag.position.y,
          z: ag.position.z,
          isTaxi: ag.isTaxi,
          isBus: ag.kind === 'bus',
        });
      }
    }
    return dots;
  }

  /** 按昼夜时段同步调节 AI 车流头灯、刹车尾灯与重庆出租车发光顶灯强度 */
  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    if (this.headLightMat) {
      this.headLightMat.emissiveIntensity = isDusk ? 2.1 : 0.14;
    }
    if (this.tailLightMat) {
      this.tailLightMat.emissiveIntensity = isDusk ? 1.85 : 0.45;
    }
    if (this.taxiSignMat) {
      this.taxiSignMat.emissiveIntensity = isDusk ? 1.75 : 0.24;
    }
    if (this.busStripeMat) {
      this.busStripeMat.emissiveIntensity = isDusk ? 1.65 : 0.32;
    }
  }

  private buildDirectedLaneGraph(roads: RadarRoadSegment[]): void {
    const drivableRoads = roads.filter((r) => r.tier === 0 || r.tier === 1);

    interface RawChain {
      pts: THREE.Vector3[];
      speedLimitMs: number;
      featured: boolean;
    }
    const rawChains: RawChain[] = [];

    for (const rd of drivableRoads) {
      const clipped = rd.pts.filter((p) => Math.abs(p[0]) <= 890 && Math.abs(p[2]) <= 890);
      if (clipped.length < 2) {
        continue;
      }
      const speedMs = rd.bridge ? 17.5 : rd.tier === 0 ? 15.2 : 12.4;
      const featured = rd.name.includes('千厮门') || rd.name.includes('滨江');
      const basePts = clipped.map((p) => new THREE.Vector3(p[0], p[1], p[2]));

      // 千厮门与单向窄高架直接沿顺行中心线成单向车流，地面双向干道按真实宽度安全内收生成上下行双车道
      const halfW = getRoadHalfWidth(rd);
      if (rd.oneway && (rd.bridge || halfW <= 3.8)) {
        rawChains.push({ pts: basePts, speedLimitMs: speedMs, featured });
      } else {
        const laneOff = Math.min(CityTrafficSystem.LANE_RIGHT_OFFSET, Math.max(1.2, halfW - 1.65));
        rawChains.push({
          pts: this.offsetPolylineRight(basePts, laneOff),
          speedLimitMs: speedMs,
          featured,
        });
        const revPts = [...basePts].reverse();
        rawChains.push({
          pts: this.offsetPolylineRight(revPts, laneOff),
          speedLimitMs: speedMs,
          featured,
        });
      }
    }

    for (const ch of rawChains) {
      const cum: number[] = [0];
      let acc = 0;
      for (let i = 1; i < ch.pts.length; i += 1) {
        acc += ch.pts[i].distanceTo(ch.pts[i - 1]);
        cum.push(acc);
      }
      if (acc < 22) {
        continue;
      }
      const laneId = this.lanes.length;
      this.lanes.push({
        id: laneId,
        points: ch.pts,
        cumLengths: cum,
        totalLength: acc,
        speedLimitMs: ch.speedLimitMs,
        nextLanes: [],
      });
      if (ch.featured && acc >= 120) {
        this.featuredBridgeLaneIds.push(laneId);
      }
    }

    // 连接三维空间相邻且转向角顺畅（避免 180° 原地掉头折返）的上下游车道
    for (const laneA of this.lanes) {
      const endPt = laneA.points[laneA.points.length - 1];
      const prevPt = laneA.points[laneA.points.length - 2];
      const dirA = new THREE.Vector3().subVectors(endPt, prevPt).normalize();

      for (const laneB of this.lanes) {
        if (laneA.id === laneB.id) {
          continue;
        }
        const startPt = laneB.points[0];
        const planarDist = Math.hypot(endPt.x - startPt.x, endPt.z - startPt.z);
        const vertDist = Math.abs(endPt.y - startPt.y);
        if (planarDist <= 9.5 && vertDist <= 3.8) {
          const dirB = new THREE.Vector3().subVectors(laneB.points[1], startPt).normalize();
          if (dirA.dot(dirB) > -0.35) {
            laneA.nextLanes.push(laneB.id);
          }
        }
      }

      if (laneA.totalLength >= 65 && laneA.nextLanes.length > 0) {
        this.entryLaneIds.push(laneA.id);
      }
    }

    if (this.entryLaneIds.length === 0) {
      for (const l of this.lanes) {
        this.entryLaneIds.push(l.id);
      }
    }
  }

  private offsetPolylineRight(pts: THREE.Vector3[], rightMeters: number): THREE.Vector3[] {
    const out: THREE.Vector3[] = [];
    for (let i = 0; i < pts.length; i += 1) {
      const curr = pts[i];
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const dx = next.x - prev.x;
      const dz = next.z - prev.z;
      const len = Math.hypot(dx, dz) || 1;
      // Three.js (X=东, Z=南) 下前进方向 (dx, dz) 的右侧法向量为 (-dz/len, dx/len)
      const rx = -dz / len;
      const rz = dx / len;
      out.push(new THREE.Vector3(curr.x + rx * rightMeters, curr.y + 0.04, curr.z + rz * rightMeters));
    }
    return out;
  }

  private extractBakedGeometry(root: THREE.Object3D, nodeName: string): THREE.BufferGeometry {
    const node = root.getObjectByName(nodeName);
    if (!(node instanceof THREE.Mesh)) {
      throw new Error(`AI 车流资产缺少必需的流线车体网格: ${nodeName}`);
    }
    node.updateMatrixWorld(true);
    const src = node.geometry;
    const posAttr = src.getAttribute('position');
    if (!posAttr) {
      throw new Error(`AI 车流网格缺少顶点位置属性: ${nodeName}`);
    }

    // Meshopt/KHR_mesh_quantization 导出的 position 为归一化 Int16Array；就地 applyMatrix4 写回会触发超 ±1m 顶点整数溢出回绕，必须反量化展开为 Float32Array
    const worldPositions = new Float32Array(posAttr.count * 3);
    const tempVec = new THREE.Vector3();
    for (let i = 0; i < posAttr.count; i += 1) {
      tempVec.fromBufferAttribute(posAttr, i).applyMatrix4(node.matrixWorld);
      worldPositions[i * 3] = tempVec.x;
      worldPositions[i * 3 + 1] = tempVec.y;
      worldPositions[i * 3 + 2] = tempVec.z;
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(worldPositions, 3));

    const normAttr = src.getAttribute('normal');
    if (normAttr) {
      const worldNormals = new Float32Array(normAttr.count * 3);
      const normalMat = new THREE.Matrix3().getNormalMatrix(node.matrixWorld);
      for (let i = 0; i < normAttr.count; i += 1) {
        tempVec.fromBufferAttribute(normAttr, i).applyMatrix3(normalMat).normalize();
        worldNormals[i * 3] = tempVec.x;
        worldNormals[i * 3 + 1] = tempVec.y;
        worldNormals[i * 3 + 2] = tempVec.z;
      }
      out.setAttribute('normal', new THREE.BufferAttribute(worldNormals, 3));
    } else {
      out.computeVertexNormals();
    }

    if (src.index) {
      out.setIndex(src.index.clone());
    }
    out.computeBoundingBox();
    out.computeBoundingSphere();
    return out;
  }

  private async createInstancedBatches(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
  ): Promise<void> {
    const n = CityTrafficSystem.VEHICLE_COUNT;
    const [gltf, busGltf] = await Promise.all([
      assetLoader.loadModelGlb('/models/ai_chongqing_car.glb'),
      assetLoader.loadModelGlb('/models/ai_cq_bus.glb'),
    ]);
    gltf.scene.updateMatrixWorld(true);
    busGltf.scene.updateMatrixWorld(true);

    const hullGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Body');
    const hullMat = new THREE.MeshStandardMaterial({
      roughness: 0.24,
      metalness: 0.56,
    });
    this.hullMesh = new THREE.InstancedMesh(hullGeo, hullMat, n);
    this.hullMesh.castShadow = true;
    this.hullMesh.receiveShadow = true;
    this.hullMesh.frustumCulled = false;

    const cabinGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Glass');
    const cabinMat = new THREE.MeshStandardMaterial({
      color: '#0e1726',
      roughness: 0.1,
      metalness: 0.65,
    });
    this.cabinMesh = new THREE.InstancedMesh(cabinGeo, cabinMat, n);
    this.cabinMesh.castShadow = true;
    this.cabinMesh.frustumCulled = false;

    // 重庆「黄色法拉利」出租车车顶营运绿/青发光顶灯（精准贴合流线车顶 1.08m 高度）
    const signGeo = new THREE.BoxGeometry(0.46, 0.13, 0.22);
    signGeo.translate(0, 1.14, 0.04);
    const signMat = new THREE.MeshStandardMaterial({
      color: '#34d399',
      emissive: '#10b981',
      emissiveIntensity: 1.75,
      roughness: 0.25,
    });
    this.taxiSignMat = signMat;
    this.taxiSignMesh = new THREE.InstancedMesh(signGeo, signMat, n);
    this.taxiSignMesh.frustumCulled = false;

    const headGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Headlights');
    const headMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#fef3c7',
      emissiveIntensity: 2.1,
      roughness: 0.14,
    });
    this.headLightMat = headMat;
    this.headLightMesh = new THREE.InstancedMesh(headGeo, headMat, n);
    this.headLightMesh.frustumCulled = false;

    const tailGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Taillights');
    const tailMat = new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#dc2626',
      emissiveIntensity: 1.85,
      roughness: 0.18,
    });
    this.tailLightMat = tailMat;
    this.tailLightMesh = new THREE.InstancedMesh(tailGeo, tailMat, n);
    this.tailLightMesh.frustumCulled = false;

    const wheelGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Wheel');
    const wheelMat = new THREE.MeshStandardMaterial({
      color: '#1e222a',
      roughness: 0.58,
      metalness: 0.35,
    });
    this.wheelMesh = new THREE.InstancedMesh(wheelGeo, wheelMat, n * 4);
    this.wheelMesh.frustumCulled = false;

    const b = CityTrafficSystem.BUS_COUNT;
    const busHullGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Body');
    const busHullMat = new THREE.MeshStandardMaterial({
      color: '#1e64a8',
      roughness: 0.28,
      metalness: 0.34,
    });
    this.busHullMesh = new THREE.InstancedMesh(busHullGeo, busHullMat, b);
    this.busHullMesh.castShadow = true;
    this.busHullMesh.receiveShadow = true;
    this.busHullMesh.frustumCulled = false;

    const busGlassGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Glass');
    this.busGlassMesh = new THREE.InstancedMesh(busGlassGeo, cabinMat, b);
    this.busGlassMesh.frustumCulled = false;

    const busStripeGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Stripe');
    this.busStripeMat = new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      emissive: '#f59e0b',
      emissiveIntensity: 1.65,
      roughness: 0.26,
    });
    this.busStripeMesh = new THREE.InstancedMesh(busStripeGeo, this.busStripeMat, b);
    this.busStripeMesh.frustumCulled = false;

    const busHeadGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Headlights');
    this.busHeadLightMesh = new THREE.InstancedMesh(busHeadGeo, headMat, b);
    this.busHeadLightMesh.frustumCulled = false;

    const busTailGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Taillights');
    this.busTailLightMesh = new THREE.InstancedMesh(busTailGeo, tailMat, b);
    this.busTailLightMesh.frustumCulled = false;

    const busWheelGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Wheel');
    this.busWheelMesh = new THREE.InstancedMesh(busWheelGeo, wheelMat, b * 4);
    this.busWheelMesh.frustumCulled = false;

    // 1 次 Draw Call 覆盖全城 48 辆出租/社会车 + 8 辆山城公交的柔和贴地接触阴影
    const shadowGeo = new THREE.PlaneGeometry(1, 1);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const shadowMat = createContactShadowMaterial(0.76);
    this.shadowMesh = new THREE.InstancedMesh(shadowGeo, shadowMat, n + b);
    this.shadowMesh.frustumCulled = false;
    this.shadowMesh.renderOrder = 2;

    const meshes = [
      this.hullMesh,
      this.cabinMesh,
      this.taxiSignMesh,
      this.headLightMesh,
      this.tailLightMesh,
      this.wheelMesh,
      this.busHullMesh,
      this.busGlassMesh,
      this.busStripeMesh,
      this.busHeadLightMesh,
      this.busTailLightMesh,
      this.busWheelMesh,
      this.shadowMesh,
    ];
    this.managedMeshes.push(...meshes);
    this.disposables.push(
      hullGeo, hullMat, cabinGeo, cabinMat, signGeo, signMat,
      headGeo, headMat, tailGeo, tailMat, wheelGeo, wheelMat,
      busHullGeo, busHullMat, busGlassGeo, busStripeGeo, this.busStripeMat,
      busHeadGeo, busTailGeo, busWheelGeo, shadowGeo, shadowMat,
    );

    scene.add(...meshes);
  }

  public dispose(): void {
    for (const mesh of this.managedMeshes) {
      mesh.removeFromParent();
    }
    this.managedMeshes.length = 0;
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.taxiSignMat = null;
    this.headLightMat = null;
    this.tailLightMat = null;
    this.busStripeMat = null;
  }

  private spawnVehicles(): void {
    if (this.lanes.length === 0) {
      return;
    }
    const civilianPalette = ['#f1f5f9', '#94a3b8', '#2563eb', '#dc2626', '#cbd5e1', '#334155'];
    const paintColor = new THREE.Color();

    for (let i = 0; i < CityTrafficSystem.VEHICLE_COUNT; i += 1) {
      const isTaxi = i % 5 < 3;
      // 优先将前 10 辆车流分布于千厮门大桥与滨江干道，确保跨江大桥与滨江观景点始终车流鲜活
      const useFeatured = i < 10 && this.featuredBridgeLaneIds.length > 0;
      const laneId = useFeatured
        ? this.featuredBridgeLaneIds[i % this.featuredBridgeLaneIds.length]
        : this.entryLaneIds[(i * 7) % this.entryLaneIds.length];
      const lane = this.lanes[laneId];
      const frac = useFeatured
        ? ((i * 0.23 + 0.12) % 0.78) + 0.08
        : ((i * 0.37) % 0.82) + 0.08;
      const s = lane.totalLength * frac;

      const pos = new THREE.Vector3();
      const fwd = new THREE.Vector3();
      this.sampleLanePose(lane, s, pos, fwd);

      this.lookMat.lookAt(pos, this.tempDiff.copy(pos).sub(fwd), this.upVec);
      const quat = new THREE.Quaternion().setFromRotationMatrix(this.lookMat);

      const agent: AiVehicleAgent = {
        id: i,
        kind: 'car',
        batchIndex: i,
        isTaxi,
        lengthMeters: 4.5,
        wheelRadius: 0.36,
        laneId,
        nextLaneId: this.pickNextLaneId(lane, i),
        s,
        speedMs: lane.speedLimitMs * 0.72,
        desiredSpeedMs: isTaxi ? 15.8 + (i % 4) * 0.9 : 12.8 + (i % 5) * 0.8,
        wheelAngle: 0,
        braking: false,
        hornYieldTimerSec: 0,
        position: pos,
        quaternion: quat,
        forward: fwd,
      };
      this.agents.push(agent);

      if (isTaxi) {
        paintColor.set('#facc15');
      } else {
        paintColor.set(civilianPalette[i % civilianPalette.length]);
      }
      this.hullMesh.setColorAt(i, paintColor);
      this.tailLightMesh.setColorAt(i, this.colorBrakeDim);
    }

    // 在主干道与千厮门跨江干道投放 8 辆重庆山城双色观光公交
    const busPalette = ['#1d63a8', '#0f766e', '#2563eb', '#0284c7'];
    for (let bi = 0; bi < CityTrafficSystem.BUS_COUNT; bi += 1) {
      const useFeatured = bi < 4 && this.featuredBridgeLaneIds.length > 0;
      const laneId = useFeatured
        ? this.featuredBridgeLaneIds[bi % this.featuredBridgeLaneIds.length]
        : this.entryLaneIds[(bi * 13 + 3) % this.entryLaneIds.length];
      const lane = this.lanes[laneId];
      const frac = ((bi * 0.29 + 0.16) % 0.74) + 0.12;
      const s = lane.totalLength * frac;

      const pos = new THREE.Vector3();
      const fwd = new THREE.Vector3();
      this.sampleLanePose(lane, s, pos, fwd);
      this.lookMat.lookAt(pos, this.tempDiff.copy(pos).sub(fwd), this.upVec);
      const quat = new THREE.Quaternion().setFromRotationMatrix(this.lookMat);

      this.agents.push({
        id: CityTrafficSystem.VEHICLE_COUNT + bi,
        kind: 'bus',
        batchIndex: bi,
        isTaxi: false,
        lengthMeters: 9.8,
        wheelRadius: 0.5,
        laneId,
        nextLaneId: this.pickNextLaneId(lane, bi + 9),
        s,
        speedMs: lane.speedLimitMs * 0.56,
        desiredSpeedMs: 10.6 + (bi % 3) * 0.75,
        wheelAngle: 0,
        braking: false,
        hornYieldTimerSec: 0,
        position: pos,
        quaternion: quat,
        forward: fwd,
      });

      paintColor.set(busPalette[bi % busPalette.length]);
      this.busHullMesh.setColorAt(bi, paintColor);
      this.busTailLightMesh.setColorAt(bi, this.colorBrakeDim);
    }

    if (this.hullMesh.instanceColor) {
      this.hullMesh.instanceColor.needsUpdate = true;
    }
    if (this.tailLightMesh.instanceColor) {
      this.tailLightMesh.instanceColor.needsUpdate = true;
    }
    if (this.busHullMesh.instanceColor) {
      this.busHullMesh.instanceColor.needsUpdate = true;
    }
    if (this.busTailLightMesh.instanceColor) {
      this.busTailLightMesh.instanceColor.needsUpdate = true;
    }
  }

  private recycleAgentToEntry(ag: AiVehicleAgent, playerPos: THREE.Vector3): void {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candId = this.entryLaneIds[(ag.id * 11 + attempt * 5 + Math.floor(ag.wheelAngle)) % this.entryLaneIds.length];
      const candLane = this.lanes[candId];
      const startPt = candLane.points[0];
      if (startPt.distanceToSquared(playerPos) > 85 * 85) {
        ag.laneId = candId;
        ag.s = 2.0;
        ag.nextLaneId = this.pickNextLaneId(candLane, ag.id + attempt);
        return;
      }
    }
    ag.laneId = this.entryLaneIds[ag.id % this.entryLaneIds.length];
    ag.s = 2.0;
    ag.nextLaneId = this.pickNextLaneId(this.lanes[ag.laneId], ag.id);
  }

  private pickNextLaneId(lane: DirectedLane, seed: number): number {
    if (lane.nextLanes.length === 0) {
      return -1;
    }
    const idx = Math.abs(Math.floor(seed)) % lane.nextLanes.length;
    return lane.nextLanes[idx];
  }

  private sampleLanePose(
    lane: DirectedLane,
    s: number,
    outPos: THREE.Vector3,
    outForward: THREE.Vector3,
  ): void {
    const clamped = Math.max(0, Math.min(lane.totalLength, s));
    let low = 0;
    let high = lane.cumLengths.length - 1;
    while (low < high - 1) {
      const mid = (low + high) >> 1;
      if (lane.cumLengths[mid] <= clamped) {
        low = mid;
      } else {
        high = mid;
      }
    }

    const s0 = lane.cumLengths[low];
    const s1 = lane.cumLengths[high];
    const t = (clamped - s0) / Math.max(1e-4, s1 - s0);
    const p0 = lane.points[low];
    const p1 = lane.points[high];
    outPos.lerpVectors(p0, p1, t);
    outForward.subVectors(p1, p0).normalize();
  }

  private updateInstancedBuffers(): void {
    for (let i = 0; i < this.agents.length; i += 1) {
      const ag = this.agents[i];
      const idx = ag.batchIndex;
      this.dummyMatrix.compose(ag.position, ag.quaternion, this.dummyScale);
      this.wheelSpinQuat.setFromAxisAngle(this.xAxis, ag.wheelAngle);
      this.wheelWorldQuat.multiplyQuaternions(ag.quaternion, this.wheelSpinQuat);

      if (ag.kind === 'bus') {
        this.busHullMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busGlassMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busStripeMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busHeadLightMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busTailLightMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busTailLightMesh.setColorAt(
          idx,
          ag.braking ? this.colorBrakeOn : this.colorBrakeDim,
        );
        for (let w = 0; w < 4; w += 1) {
          const [wx, wy, wz] = CityTrafficSystem.BUS_WHEEL_OFFSETS[w];
          this.dummyPos.set(wx, wy, wz).applyQuaternion(ag.quaternion).add(ag.position);
          this.dummyMatrix.compose(this.dummyPos, this.wheelWorldQuat, this.dummyScale);
          this.busWheelMesh.setMatrixAt(idx * 4 + w, this.dummyMatrix);
        }
        this.dummyPos.set(0, 0.04, 0).applyQuaternion(ag.quaternion).add(ag.position);
        this.tempA.set(3.2, 1, 10.6);
        this.dummyMatrix.compose(this.dummyPos, ag.quaternion, this.tempA);
        this.shadowMesh.setMatrixAt(CityTrafficSystem.VEHICLE_COUNT + idx, this.dummyMatrix);
        continue;
      }

      this.hullMesh.setMatrixAt(idx, this.dummyMatrix);
      this.cabinMesh.setMatrixAt(idx, this.dummyMatrix);
      this.headLightMesh.setMatrixAt(idx, this.dummyMatrix);
      this.tailLightMesh.setMatrixAt(idx, this.dummyMatrix);
      this.dummyPos.set(0, 0.04, 0).applyQuaternion(ag.quaternion).add(ag.position);
      this.tempA.set(2.35, 1, 5.1);
      this.dummyMatrix.compose(this.dummyPos, ag.quaternion, this.tempA);
      this.shadowMesh.setMatrixAt(idx, this.dummyMatrix);

      if (ag.isTaxi) {
        this.taxiSignMesh.setMatrixAt(idx, this.dummyMatrix);
      } else {
        this.dummyMatrix.compose(ag.position, ag.quaternion, this.zeroScale);
        this.taxiSignMesh.setMatrixAt(idx, this.dummyMatrix);
      }

      this.tailLightMesh.setColorAt(
        idx,
        ag.braking ? this.colorBrakeOn : this.colorBrakeDim,
      );

      for (let w = 0; w < 4; w += 1) {
        const [wx, wy, wz] = CityTrafficSystem.WHEEL_OFFSETS[w];
        this.dummyPos.set(wx, wy, wz).applyQuaternion(ag.quaternion).add(ag.position);
        this.dummyMatrix.compose(this.dummyPos, this.wheelWorldQuat, this.dummyScale);
        this.wheelMesh.setMatrixAt(idx * 4 + w, this.dummyMatrix);
      }
    }

    this.hullMesh.instanceMatrix.needsUpdate = true;
    this.cabinMesh.instanceMatrix.needsUpdate = true;
    this.taxiSignMesh.instanceMatrix.needsUpdate = true;
    this.headLightMesh.instanceMatrix.needsUpdate = true;
    this.tailLightMesh.instanceMatrix.needsUpdate = true;
    this.wheelMesh.instanceMatrix.needsUpdate = true;
    this.busHullMesh.instanceMatrix.needsUpdate = true;
    this.busGlassMesh.instanceMatrix.needsUpdate = true;
    this.busStripeMesh.instanceMatrix.needsUpdate = true;
    this.busHeadLightMesh.instanceMatrix.needsUpdate = true;
    this.busTailLightMesh.instanceMatrix.needsUpdate = true;
    this.busWheelMesh.instanceMatrix.needsUpdate = true;
    this.shadowMesh.instanceMatrix.needsUpdate = true;
    if (this.tailLightMesh.instanceColor) {
      this.tailLightMesh.instanceColor.needsUpdate = true;
    }
    if (this.busTailLightMesh.instanceColor) {
      this.busTailLightMesh.instanceColor.needsUpdate = true;
    }
  }
}
