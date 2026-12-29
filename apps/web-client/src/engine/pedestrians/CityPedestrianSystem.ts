import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { createContactShadowMaterial } from '@/engine/entities/ContactShadowDecal';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import { NearSkeletalNpcPool } from '@/engine/pedestrians/NearSkeletalNpcPool';
import {
  FAR_ARM_PIVOT,
  FAR_LEG_PIVOT,
  getJacketPalette,
  loadFarHumanPedestrianGeometries,
  loadRainUmbrellaGeometry,
  NPC_FAR_HEAD_TINT_PALETTE,
  NPC_HAIR_PALETTE,
  NPC_INNER_SHIRT_PALETTE,
  NPC_PANTS_PALETTE,
  RAIN_UMBRELLA_PALETTE,
  type ArticulatedPedestrianGeometries,
  type PedestrianGender,
  type PedestrianIdleStyle,
  type PedestrianWalkStyle,
} from '@/engine/pedestrians/PedestrianGeometries';
import {
  enforceHardNonPenetration,
  PED_MAX_DETOUR_LAT_SPEED,
  PED_MAX_RETURN_LAT_SPEED,
  solvePedestrianDetour,
} from '@/engine/pedestrians/PedestrianAvoidanceSolver';
import {
  buildPedestrianWalkGraph,
  type PedestrianObstacleGuard,
  type PedestrianPath,
  type PedestrianStaticObstacles,
  type VisualGroundSampler,
} from '@/engine/pedestrians/PedestrianGraphBuilder';
import type { TrafficSignalQuery } from '@/engine/traffic/signals/TrafficSignalSystem';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';

interface PedestrianAgent {
  id: number;
  gender: PedestrianGender;
  walkStyle: PedestrianWalkStyle;
  idleStyle: PedestrianIdleStyle;
  pathId: number;
  s: number;
  speedMs: number;
  baseWalkSpeedMs: number;
  pauseTimerSec: number;
  gaitPhase: number;
  heightScale: number;
  jacketColorIndex: number;
  innerColorIndex: number;
  pantsColorIndex: number;
  hairColorIndex: number;
  lateralOffset: number;
  detourSide: -1 | 0 | 1;
  detourHoldSec: number;
  stuckTimerSec: number;
  yieldTurnCooldownSec: number;
  recycleCooldownSec: number;
  startleTimerSec: number;
  carriesUmbrella: boolean;
  position: THREE.Vector3;
  forward: THREE.Vector3;
  yaw: number;
}

/**
 * 重庆山城现代男女行人混合 LOD 仿真与渲染系统
 * - 近中距（< 46m，滞回至 54m，7 男 + 7 女共 14 槽单网格 22 骨池）：真实 Mixamo 动捕步态 + Google Flow 织物 PBR
 * - 远距（其余 ~96 人）：同源 Blender 写实人体 6 分体合批（带肤色/发型顶点色，彻底淘汰火柴人胶囊），固定 6 次 Draw Call
 * - 防扎堆人群调度：按路径长度加权均匀布点 + 最小初始间距约束 + 运行期行人社交间距礼让/错身避让 + 低密度路口分流
 */
export class CityPedestrianSystem {
  private paths: PedestrianPath[] = [];
  private pathOccupancy: Int32Array = new Int32Array(0);
  private obstacleGuard: PedestrianObstacleGuard | null = null;
  private visualGroundSampler: VisualGroundSampler | null = null;
  private readonly agents: PedestrianAgent[] = [];
  private readonly skeletalPool = new NearSkeletalNpcPool();
  private signalQuery: TrafficSignalQuery | null = null;

  private torsoMesh: THREE.InstancedMesh | null = null;
  private headMesh: THREE.InstancedMesh | null = null;
  private armLeftMesh: THREE.InstancedMesh | null = null;
  private armRightMesh: THREE.InstancedMesh | null = null;
  private legLeftMesh: THREE.InstancedMesh | null = null;
  private legRightMesh: THREE.InstancedMesh | null = null;
  private umbrellaMesh: THREE.InstancedMesh | null = null;
  private shadowMesh: THREE.InstancedMesh | null = null;
  private umbrellaOpenFactor = 0;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private readonly nearCandidates: Array<{ id: number; distSq: number; score: number }> = [];
  private readonly nearSelectedSet = new Set<number>();
  private readonly nearDistSqMap = new Map<number, number>();

  private readonly tempPos = new THREE.Vector3();
  private readonly tempFwd = new THREE.Vector3();
  private readonly tempDiff = new THREE.Vector3();
  private readonly prevAgentPos = new THREE.Vector3();
  private readonly prevPlayerPos = new THREE.Vector3();
  private playerPosInitialized = false;
  private readonly tempPartPos = new THREE.Vector3();
  private readonly tempScale = new THREE.Vector3();
  private readonly baseQuat = new THREE.Quaternion();
  private readonly swingQuat = new THREE.Quaternion();
  private readonly partQuat = new THREE.Quaternion();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);
  private readonly xAxis = new THREE.Vector3(1, 0, 0);
  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  private static readonly TOTAL_PEDESTRIANS = 150;
  private static readonly NEAR_ENTER_RADIUS = 46;
  private static readonly NEAR_EXIT_RADIUS = 54;
  private static readonly RECYCLE_MAX_RADIUS = 175;

  public async initialize(
    scene: THREE.Scene,
    pack: RadarPackData,
    viewpoints: LandmarkViewpoint[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    assetLoader: AssetLoader,
    signalQuery: TrafficSignalQuery | null,
    obstacles?: PedestrianStaticObstacles,
    visualGroundSampler?: VisualGroundSampler,
  ): Promise<void> {
    this.signalQuery = signalQuery;
    this.visualGroundSampler = visualGroundSampler ?? null;
    const built = buildPedestrianWalkGraph(
      pack,
      viewpoints,
      sampleTerrainY,
      obstacles,
      this.visualGroundSampler,
    );
    this.paths = built.paths;
    this.pathOccupancy = new Int32Array(this.paths.length);
    this.obstacleGuard = built.obstacleGuard;
    if (this.paths.length === 0) {
      return;
    }

    const [, farGeos, umbrellaGeo] = await Promise.all([
      this.skeletalPool.load(scene, assetLoader),
      loadFarHumanPedestrianGeometries(assetLoader),
      loadRainUmbrellaGeometry(assetLoader),
    ]);
    this.createInstancedCrowdBatches(scene, farGeos, umbrellaGeo);
    this.spawnPedestriansUniformly();
    this.updateInstancedMatrices();
  }

  public update(params: {
    dt: number;
    focusPos: THREE.Vector3;
    cameraForward: THREE.Vector3;
    playerPos: THREE.Vector3;
    vehiclePos: THREE.Vector3;
    vehicleForward: THREE.Vector3;
    vehicleSpeedKmh: number;
    rainIntensity?: number;
    hornOrigin?: THREE.Vector3 | null;
  }): void {
    if (this.agents.length === 0) {
      return;
    }

    const {
      dt,
      focusPos,
      cameraForward,
      playerPos,
      vehiclePos,
      vehicleForward,
      vehicleSpeedKmh,
      rainIntensity = 0,
      hornOrigin = null,
    } = params;
    const safeDt = Math.min(0.05, Math.max(0.001, dt));
    const targetOpen = THREE.MathUtils.smoothstep(rainIntensity, 0.08, 0.45);
    this.umbrellaOpenFactor = THREE.MathUtils.lerp(
      this.umbrellaOpenFactor,
      targetOpen,
      1 - Math.exp(-3.2 * safeDt),
    );

    // 估算主角实时水平速度（瞬移跳变超过 6m 时归零防止误触发远距闪避）
    let playerVelX = 0;
    let playerVelZ = 0;
    if (this.playerPosInitialized) {
      const pdx = playerPos.x - this.prevPlayerPos.x;
      const pdz = playerPos.z - this.prevPlayerPos.z;
      if (pdx * pdx + pdz * pdz < 36) {
        playerVelX = pdx / safeDt;
        playerVelZ = pdz / safeDt;
      }
    } else {
      this.playerPosInitialized = true;
    }
    this.prevPlayerPos.copy(playerPos);

    const camFwdLen = Math.hypot(cameraForward.x, cameraForward.z);
    const camFx = camFwdLen > 1e-4 ? cameraForward.x / camFwdLen : 0;
    const camFz = camFwdLen > 1e-4 ? cameraForward.z / camFwdLen : 1;

    const maxRadiusSq =
      CityPedestrianSystem.RECYCLE_MAX_RADIUS * CityPedestrianSystem.RECYCLE_MAX_RADIUS;
    const enterR2 = CityPedestrianSystem.NEAR_ENTER_RADIUS * CityPedestrianSystem.NEAR_ENTER_RADIUS;
    const exitR2 = CityPedestrianSystem.NEAR_EXIT_RADIUS * CityPedestrianSystem.NEAR_EXIT_RADIUS;

    this.nearCandidates.length = 0;
    this.nearDistSqMap.clear();

    for (let i = 0; i < this.agents.length; i += 1) {
      const ag = this.agents[i];
      const path = this.paths[ag.pathId];

      // 超过回收半径的行人按冷却节流均匀回流至玩家周边低密度人行道，满载时退避避免每帧空转
      if (ag.recycleCooldownSec > 0) {
        ag.recycleCooldownSec = Math.max(0, ag.recycleCooldownSec - safeDt);
      } else if (ag.position.distanceToSquared(focusPos) > maxRadiusSq) {
        const relocated = this.relocateNearFocus(ag, focusPos);
        if (!relocated) {
          ag.recycleCooldownSec = 2.8 + (ag.id % 5) * 0.45;
        }
      }

      const prevPath = this.paths[ag.pathId];
      this.prevAgentPos.copy(ag.position);
      this.samplePathPose(prevPath, ag.s, this.tempPos, this.tempFwd);

      let desiredSpeed = ag.baseWalkSpeedMs;
      let waitingForSignal = false;
      if (ag.yieldTurnCooldownSec > 0) {
        ag.yieldTurnCooldownSec = Math.max(0, ag.yieldTurnCooldownSec - safeDt);
      }

      if (ag.pauseTimerSec > 0) {
        const pdx = ag.position.x - playerPos.x;
        const pdz = ag.position.z - playerPos.z;
        if (Math.abs(ag.position.y - playerPos.y) < 2.2 && pdx * pdx + pdz * pdz < 1.65 * 1.65) {
          // 主角贴近看手机驻足行人时自动收起手机让路，避免原地僵直横滑
          ag.pauseTimerSec = 0;
        } else {
          ag.pauseTimerSec -= safeDt;
          desiredSpeed = 0;
          ag.idleStyle = 'phone';
        }
      }

      if (
        desiredSpeed > 0 &&
        this.signalQuery?.shouldPedestrianWait(
          ag.position.x,
          ag.position.y,
          ag.position.z,
          ag.forward.x,
          ag.forward.z,
        )
      ) {
        desiredSpeed = 0;
        waitingForSignal = true;
        ag.idleStyle = 'wait';
      }

      // 窄道对向僵持超时（> 2.2s）时仅对 NPC 之间临时收束侧身错身净距，严保主角安全净空不缩水
      const npcClearanceScale = ag.stuckTimerSec > 2.2 ? 0.62 : 1.0;

      // 预测性 CPA 弧线绕行求解（统一提前绕开迎面行人、慢速前人与主角，严禁跨下马路）
      const avoid = solvePedestrianDetour({
        agent: ag,
        agents: this.agents,
        basePos: this.tempPos,
        fwdX: this.tempFwd.x,
        fwdZ: this.tempFwd.z,
        playerPos,
        playerVelX,
        playerVelZ,
        baseDesiredSpeed: desiredSpeed,
        dt: safeDt,
        isElevatedWalkway: prevPath.isElevatedWalkway,
        npcClearanceScale,
        guard: this.obstacleGuard,
      });

      let targetLateral = avoid.targetLateral;
      desiredSpeed = Math.min(desiredSpeed, avoid.speedCapMs);
      ag.detourSide = avoid.detourSide;
      ag.detourHoldSec = avoid.detourHoldSec;
      if (avoid.mustWait) {
        ag.idleStyle = 'wait';
      }

      // 鸣笛惊避反应：周边 16m 内行人听见汽车喇叭后短时加速撤离靠墙避让
      if (hornOrigin) {
        this.tempDiff.subVectors(ag.position, hornOrigin);
        if (
          Math.abs(this.tempDiff.y) < 3.6 &&
          this.tempDiff.x * this.tempDiff.x + this.tempDiff.z * this.tempDiff.z < 16 * 16
        ) {
          ag.startleTimerSec = 1.65;
          ag.pauseTimerSec = 0;
        }
      }
      if (ag.startleTimerSec > 0) {
        ag.startleTimerSec = Math.max(0, ag.startleTimerSec - safeDt);
        const rightX = -this.tempFwd.z;
        const rightZ = this.tempFwd.x;
        const srcPos = hornOrigin ?? vehiclePos;
        const awayX = ag.position.x - srcPos.x;
        const awayZ = ag.position.z - srcPos.z;
        const escapeSign = awayX * rightX + awayZ * rightZ >= 0 ? 1 : -1;
        targetLateral = THREE.MathUtils.clamp(
          escapeSign * 0.85,
          avoid.maxNegLat,
          avoid.maxPosLat,
        );
        desiredSpeed = Math.max(desiredSpeed, 2.05);
      }

      // 玩家驾驶载具驶近时在安全路肩净空内敏捷闪避
      this.tempDiff.subVectors(ag.position, vehiclePos);
      const vehDistSq = this.tempDiff.x * this.tempDiff.x + this.tempDiff.z * this.tempDiff.z;
      if (Math.abs(this.tempDiff.y) < 3.2 && vehDistSq < 10.5 * 10.5 && vehicleSpeedKmh > 6) {
        const aheadDot = this.tempDiff.x * vehicleForward.x + this.tempDiff.z * vehicleForward.z;
        if (aheadDot > -1.2) {
          const rightX = -this.tempFwd.z;
          const rightZ = this.tempFwd.x;
          const escapeSign = this.tempDiff.x * rightX + this.tempDiff.z * rightZ >= 0 ? 1 : -1;
          targetLateral = THREE.MathUtils.clamp(
            escapeSign * 0.95,
            avoid.maxNegLat,
            avoid.maxPosLat,
          );
          desiredSpeed = Math.max(desiredSpeed, 2.15);
          ag.pauseTimerSec = 0;
        }
      }

      const speedLerp = 1 - Math.exp(-7.5 * safeDt);
      ag.speedMs = THREE.MathUtils.lerp(ag.speedMs, desiredSpeed, speedLerp);

      const prevS = ag.s;
      const candS = prevS + ag.speedMs * safeDt;
      // 严格限制横向绕行物理速率（<= 1.05 m/s），走自然平滑 S 形弧线，彻底杜绝瞬移闪现
      const isDetouring = Math.abs(targetLateral) > 0.04;
      const latMaxStep =
        (isDetouring ? PED_MAX_DETOUR_LAT_SPEED : PED_MAX_RETURN_LAT_SPEED) * safeDt;
      const rawLatDelta =
        (targetLateral - ag.lateralOffset) * (1 - Math.exp(-(isDetouring ? 4.8 : 2.6) * safeDt));
      ag.lateralOffset += THREE.MathUtils.clamp(rawLatDelta, -latMaxStep, latMaxStep);

      let pathSwitched = false;
      if (candS >= path.totalLength) {
        this.advanceToNextPath(ag, focusPos);
        pathSwitched = true;
      } else {
        ag.s = candS;
      }

      const activePath = this.paths[ag.pathId];
      this.samplePathPose(activePath, ag.s, this.tempPos, this.tempFwd);

      // 速度限幅硬防穿模守护：绝不侵入双肩半径、绝不跨上马路且单帧侧步严格限速零闪现
      const projected = enforceHardNonPenetration({
        agent: ag,
        agents: this.agents,
        prevS: pathSwitched ? ag.s : prevS,
        candS: ag.s,
        basePos: this.tempPos,
        fwdX: this.tempFwd.x,
        fwdZ: this.tempFwd.z,
        maxPosLat: avoid.maxPosLat,
        maxNegLat: avoid.maxNegLat,
        playerPos,
        dt: safeDt,
        isElevatedWalkway: activePath.isElevatedWalkway,
        npcClearanceScale,
        guard: this.obstacleGuard,
      });

      if (Math.abs(projected.finalS - ag.s) > 1e-4) {
        ag.s = THREE.MathUtils.clamp(projected.finalS, 0.02, Math.max(0.05, activePath.totalLength - 0.05));
        this.samplePathPose(activePath, ag.s, this.tempPos, this.tempFwd);
      }
      ag.lateralOffset = projected.finalLat;

      if (projected.blockedForward) {
        ag.speedMs = THREE.MathUtils.lerp(ag.speedMs, 0, 1 - Math.exp(-14 * safeDt));
        ag.idleStyle = 'wait';
      }

      // 窄道 NPC 互相卡死自动解套：排除红灯/主角主动挡路后，超时 > 1.3s 由让行方顺滑调头退出瓶颈
      const npcJammed =
        (avoid.mustWait || projected.blockedForward) &&
        !avoid.blockedByPlayer &&
        !projected.blockedByPlayer &&
        !waitingForSignal &&
        ag.pauseTimerSec <= 0;
      if (npcJammed) {
        ag.stuckTimerSec += safeDt;
        if (ag.stuckTimerSec > 1.3 && ag.yieldTurnCooldownSec <= 0) {
          const revCand = ag.pathId % 2 === 0 ? ag.pathId + 1 : ag.pathId - 1;
          if (revCand >= 0 && revCand < this.paths.length && (ag.id % 2 === 0 || ag.stuckTimerSec > 2.0)) {
            const revPath = this.paths[revCand];
            const mirroredS = THREE.MathUtils.clamp(
              revPath.totalLength - ag.s,
              0.3,
              Math.max(0.4, revPath.totalLength - 0.3),
            );
            this.setAgentPath(ag, revCand, mirroredS);
            ag.lateralOffset = -ag.lateralOffset;
            ag.detourSide = 0;
            ag.detourHoldSec = 0;
            ag.yieldTurnCooldownSec = 4.5;
            ag.stuckTimerSec = 0.4;
            this.samplePathPose(revPath, ag.s, this.tempPos, this.tempFwd);
            pathSwitched = true;
          }
        }
      } else if (ag.speedMs > 0.48) {
        ag.stuckTimerSec = Math.max(0, ag.stuckTimerSec - safeDt * 2.5);
      }

      if (ag.speedMs > 0.22 && !projected.blockedForward) {
        const strideLen = ag.walkStyle === 'primary' ? 1.52 : 1.22;
        ag.gaitPhase =
          (ag.gaitPhase + (ag.speedMs / (strideLen * ag.heightScale)) * Math.PI * 2 * safeDt) %
          (Math.PI * 2);
      }

      const curRightX = -this.tempFwd.z;
      const curRightZ = this.tempFwd.x;

      const finalX = this.tempPos.x + curRightX * ag.lateralOffset;
      const finalZ = this.tempPos.z + curRightZ * ag.lateralOffset;
      let finalY = this.tempPos.y;

      // 近中景路边行人及横向绕弧时实时贴合 Vis_Terrain_Yuzhong 视觉地面，确保鞋底零浮空零入地
      const camDx = finalX - focusPos.x;
      const camDz = finalZ - focusPos.z;
      const needPreciseGround =
        camDx * camDx + camDz * camDz <= 85 * 85 || Math.abs(ag.lateralOffset) > 0.08;
      if (!activePath.isElevatedWalkway && this.visualGroundSampler && needPreciseGround) {
        const hit = this.visualGroundSampler(finalX, finalZ);
        if (hit && hit.normalY >= 0.7 && Math.abs(hit.y - this.tempPos.y) <= 1.35) {
          finalY = hit.y;
        }
      }

      ag.position.set(finalX, finalY, finalZ);
      ag.forward.copy(this.tempFwd);

      // 仅在真正顺畅前进时按实际绕弧位移偏转朝向，驻足/受阻时稳定朝向前向彻底杜绝原地甩头抽搐
      const moveX = ag.position.x - this.prevAgentPos.x;
      const moveZ = ag.position.z - this.prevAgentPos.z;
      const moveDist = Math.hypot(moveX, moveZ);
      const baseYaw = Math.atan2(this.tempFwd.x, this.tempFwd.z);
      let targetYaw = baseYaw;
      if (
        ag.speedMs > 0.42 &&
        !projected.blockedForward &&
        !avoid.mustWait &&
        moveDist > 0.35 * safeDt &&
        !pathSwitched
      ) {
        const travelYaw = Math.atan2(moveX, moveZ);
        const relAngle = Math.atan2(Math.sin(travelYaw - baseYaw), Math.cos(travelYaw - baseYaw));
        targetYaw = baseYaw + THREE.MathUtils.clamp(relAngle, -0.78, 0.78);
      }
      const yawRate = ag.speedMs > 0.42 && !projected.blockedForward ? 8.5 : 5.5;
      const yawDiff = Math.atan2(Math.sin(targetYaw - ag.yaw), Math.cos(targetYaw - ag.yaw));
      ag.yaw += yawDiff * (1 - Math.exp(-yawRate * safeDt));

      const updatedDistSq = ag.position.distanceToSquared(focusPos);
      const alreadyNear = this.skeletalPool.isAgentBound(ag.id);
      if (updatedDistSq <= (alreadyNear ? exitR2 : enterR2)) {
        const dx = ag.position.x - focusPos.x;
        const dz = ag.position.z - focusPos.z;
        const dHoriz = Math.hypot(dx, dz);
        const viewDot = dHoriz > 0.2 ? (dx * camFx + dz * camFz) / dHoriz : 1;
        const viewWeight = viewDot >= 0.12 ? 0.30 : viewDot >= -0.25 ? 1.0 : 3.6;
        this.nearCandidates.push({
          id: ag.id,
          distSq: updatedDistSq,
          score: updatedDistSq * viewWeight,
        });
        this.nearDistSqMap.set(ag.id, updatedDistSq);
      }
    }

    // 优先将视野前方 46m 内至多 14 名（7 男 + 7 女）行人交由真实动捕骨骼池渲染
    this.nearCandidates.sort((a, b) => a.score - b.score);
    this.nearSelectedSet.clear();
    const perGenderCap = this.skeletalPool.getCapacityPerGender();
    let maleCount = 0;
    let femaleCount = 0;

    for (let k = 0; k < this.nearCandidates.length; k += 1) {
      const ag = this.agents[this.nearCandidates[k].id];
      if (ag.gender === 'male') {
        if (maleCount >= perGenderCap) {
          continue;
        }
        maleCount += 1;
      } else {
        if (femaleCount >= perGenderCap) {
          continue;
        }
        femaleCount += 1;
      }
      this.nearSelectedSet.add(ag.id);
      if (maleCount >= perGenderCap && femaleCount >= perGenderCap) {
        break;
      }
    }

    this.skeletalPool.releaseUnselected(this.nearSelectedSet);
    this.skeletalPool.beginFrame();
    for (const agentId of this.nearSelectedSet) {
      const ag = this.agents[agentId];
      const bound = this.skeletalPool.syncNearAgent({
        agentId: ag.id,
        gender: ag.gender,
        walkStyle: ag.walkStyle,
        idleStyle: ag.idleStyle,
        dt: safeDt,
        distSq: this.nearDistSqMap.get(agentId) ?? 0,
        position: ag.position,
        yaw: ag.yaw,
        heightScale: ag.heightScale,
        jacketColorIndex: ag.jacketColorIndex,
        innerColorIndex: ag.innerColorIndex,
        pantsColorIndex: ag.pantsColorIndex,
        hairColorIndex: ag.hairColorIndex,
        speedMs: ag.speedMs,
        gaitPhase: ag.gaitPhase,
      });
      if (!bound) {
        this.nearSelectedSet.delete(agentId);
      }
    }
    this.skeletalPool.endFrame();

    this.updateInstancedMatrices();
  }

  public getPedestrianCount(): number {
    return this.agents.length;
  }

  public getNearSkeletalActiveCount(): number {
    return this.nearSelectedSet.size;
  }

  public dispose(): void {
    this.skeletalPool.dispose();
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  private createInstancedCrowdBatches(
    scene: THREE.Scene,
    geos: ArticulatedPedestrianGeometries,
    umbrellaGeo: THREE.BufferGeometry,
  ): void {
    const n = CityPedestrianSystem.TOTAL_PEDESTRIANS;

    // 启用 vertexColors 保留 Blender 烘焙的肤色面部、深色发冠、白内搭与深色皮鞋分区
    const jacketMat = new THREE.MeshStandardMaterial({
      roughness: 0.84,
      metalness: 0.02,
      vertexColors: true,
    });
    const headMat = new THREE.MeshStandardMaterial({
      roughness: 0.72,
      metalness: 0.01,
      vertexColors: true,
    });
    const pantsMat = new THREE.MeshStandardMaterial({
      roughness: 0.87,
      metalness: 0.02,
      vertexColors: true,
    });
    const umbrellaMat = new THREE.MeshStandardMaterial({
      roughness: 0.34,
      metalness: 0.08,
      vertexColors: true,
    });

    this.torsoMesh = new THREE.InstancedMesh(geos.torso, jacketMat, n);
    this.headMesh = new THREE.InstancedMesh(geos.head, headMat, n);
    this.armLeftMesh = new THREE.InstancedMesh(geos.armLeft, jacketMat, n);
    this.armRightMesh = new THREE.InstancedMesh(geos.armRight, jacketMat, n);
    this.legLeftMesh = new THREE.InstancedMesh(geos.legLeft, pantsMat, n);
    this.legRightMesh = new THREE.InstancedMesh(geos.legRight, pantsMat, n);
    this.umbrellaMesh = new THREE.InstancedMesh(umbrellaGeo, umbrellaMat, n);
    this.umbrellaMesh.visible = false;

    const shadowGeo = new THREE.PlaneGeometry(1.15, 1.15);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const shadowMat = createContactShadowMaterial(0.62);
    this.shadowMesh = new THREE.InstancedMesh(shadowGeo, shadowMat, n);
    this.shadowMesh.renderOrder = 2;

    const all = [
      this.torsoMesh,
      this.headMesh,
      this.armLeftMesh,
      this.armRightMesh,
      this.legLeftMesh,
      this.legRightMesh,
      this.umbrellaMesh,
      this.shadowMesh,
    ];
    for (const mesh of all) {
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
    }

    scene.add(...all);
    this.disposables.push(
      geos.torso,
      geos.head,
      geos.armLeft,
      geos.armRight,
      geos.legLeft,
      geos.legRight,
      umbrellaGeo,
      shadowGeo,
      jacketMat,
      headMat,
      pantsMat,
      umbrellaMat,
      shadowMat,
    );
  }

  /**
   * 按人行道长度加权并强制最小空间间距（>= 5.2m）均匀投放全城行人，
   * 彻底杜绝过往将 70% 行人硬塞入少数地标短片段造成的成团扎堆
   */
  private spawnPedestriansUniformly(): void {
    const color = new THREE.Color();
    const pathCaps = this.paths.map((p) => Math.max(1, Math.floor(p.totalLength / 18)));
    const assignedPerPath = new Int32Array(this.paths.length);
    const totalWeight = this.paths.reduce(
      (acc, p) => acc + p.totalLength * (p.isHotspot ? 2.35 : 1.0),
      0,
    );

    const pickSpreadPath = (seed: number): number => {
      for (let attempt = 0; attempt < 24; attempt += 1) {
        const u = ((seed * 0.6180339887 + attempt * 0.2718281828) % 1) * totalWeight;
        let acc = 0;
        for (let pid = 0; pid < this.paths.length; pid += 1) {
          acc += this.paths[pid].totalLength * (this.paths[pid].isHotspot ? 2.35 : 1.0);
          if (acc >= u) {
            if (assignedPerPath[pid] < pathCaps[pid]) {
              return pid;
            }
            break;
          }
        }
      }
      // 确定性选择当前每米密度最低的合法路径，保持全城人群空间均衡
      let bestId = 0;
      let bestDensity = Infinity;
      for (let pid = 0; pid < this.paths.length; pid += 1) {
        const density = assignedPerPath[pid] / Math.max(12, this.paths[pid].totalLength);
        if (density < bestDensity) {
          bestDensity = density;
          bestId = pid;
        }
      }
      return bestId;
    };

    const minSpawnDistSq = 5.2 * 5.2;

    for (let i = 0; i < CityPedestrianSystem.TOTAL_PEDESTRIANS; i += 1) {
      const gender: PedestrianGender = i % 2 === 0 ? 'male' : 'female';
      const walkStyle: PedestrianWalkStyle = (i * 5) % 9 < 5 ? 'primary' : 'relaxed';

      let chosenPathId = pickSpreadPath(i + 1);
      let chosenS = 0;
      const pos = new THREE.Vector3();
      const fwd = new THREE.Vector3();

      // 最多尝试 12 次布点，确保任意两名初始行人三维间距 >= 5.2m
      for (let retry = 0; retry < 12; retry += 1) {
        if (retry > 0) {
          chosenPathId = pickSpreadPath(i + 1 + retry * 37);
        }
        const path = this.paths[chosenPathId];
        const slotIndex = assignedPerPath[chosenPathId];
        const cap = Math.max(1, pathCaps[chosenPathId]);
        const frac = THREE.MathUtils.clamp(
          (slotIndex + 0.5 + (((i * 13 + retry * 7) % 10) - 5) * 0.04) / cap,
          0.08,
          0.92,
        );
        chosenS = path.totalLength * frac;
        this.samplePathPose(path, chosenS, pos, fwd);

        let tooClose = false;
        for (let k = 0; k < this.agents.length; k += 1) {
          const other = this.agents[k];
          if (Math.abs(other.position.y - pos.y) < 2.4) {
            const dx = other.position.x - pos.x;
            const dz = other.position.z - pos.z;
            if (dx * dx + dz * dz < minSpawnDistSq) {
              tooClose = true;
              break;
            }
          }
        }
        if (!tooClose) {
          break;
        }
      }

      assignedPerPath[chosenPathId] += 1;
      this.pathOccupancy[chosenPathId] += 1;

      const jacketPalette = getJacketPalette(gender);
      const jacketIdx = Math.floor(i / 2) % jacketPalette.length;
      const innerIdx = (i * 3) % NPC_INNER_SHIRT_PALETTE.length;
      const pantsIdx = (i * 3) % NPC_PANTS_PALETTE.length;
      const hairIdx = i % NPC_HAIR_PALETTE.length;

      // 步速与真实 Mixamo 动捕步长对齐（男快步 ~1.38m/s、女漫步 ~1.18m/s）
      const jitter = ((i * 19) % 7) * 0.025;
      const baseWalk =
        gender === 'male'
          ? walkStyle === 'primary'
            ? 1.32 + jitter
            : 1.02 + jitter * 0.8
          : walkStyle === 'primary'
            ? 1.24 + jitter * 0.85
            : 0.96 + jitter * 0.8;

      const heightScale = 0.96 + ((i * 17) % 9) * 0.01;

      this.agents.push({
        id: i,
        gender,
        walkStyle,
        idleStyle: 'wait',
        pathId: chosenPathId,
        s: chosenS,
        speedMs: baseWalk,
        baseWalkSpeedMs: baseWalk,
        pauseTimerSec: 0,
        gaitPhase: (i * 1.17) % (Math.PI * 2),
        heightScale,
        jacketColorIndex: jacketIdx,
        innerColorIndex: innerIdx,
        pantsColorIndex: pantsIdx,
        hairColorIndex: hairIdx,
        lateralOffset: 0,
        detourSide: 0,
        detourHoldSec: 0,
        stuckTimerSec: 0,
        yieldTurnCooldownSec: 0,
        recycleCooldownSec: 0,
        startleTimerSec: 0,
        carriesUmbrella: i % 4 !== 0,
        position: pos,
        forward: fwd,
        yaw: Math.atan2(fwd.x, fwd.z),
      });

      color.set(jacketPalette[jacketIdx]);
      this.torsoMesh?.setColorAt(i, color);
      this.armLeftMesh?.setColorAt(i, color);
      this.armRightMesh?.setColorAt(i, color);

      color.set(NPC_PANTS_PALETTE[pantsIdx]);
      this.legLeftMesh?.setColorAt(i, color);
      this.legRightMesh?.setColorAt(i, color);

      color.set(NPC_FAR_HEAD_TINT_PALETTE[i % NPC_FAR_HEAD_TINT_PALETTE.length]);
      this.headMesh?.setColorAt(i, color);

      color.set(RAIN_UMBRELLA_PALETTE[i % RAIN_UMBRELLA_PALETTE.length]);
      this.umbrellaMesh?.setColorAt(i, color);
    }

    for (const mesh of [
      this.torsoMesh,
      this.headMesh,
      this.armLeftMesh,
      this.armRightMesh,
      this.legLeftMesh,
      this.legRightMesh,
      this.umbrellaMesh,
    ]) {
      if (mesh?.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
      mesh?.computeBoundingSphere();
    }
  }

  private setAgentPath(ag: PedestrianAgent, nextPathId: number, nextS: number): void {
    if (ag.pathId >= 0 && ag.pathId < this.pathOccupancy.length) {
      this.pathOccupancy[ag.pathId] = Math.max(0, this.pathOccupancy[ag.pathId] - 1);
    }
    ag.pathId = nextPathId;
    ag.s = nextS;
    if (nextPathId >= 0 && nextPathId < this.pathOccupancy.length) {
      this.pathOccupancy[nextPathId] += 1;
    }
  }

  private hasNearbyPausedAgent(pos: THREE.Vector3, minDist: number): boolean {
    const r2 = minDist * minDist;
    for (let i = 0; i < this.agents.length; i += 1) {
      const other = this.agents[i];
      if (other.pauseTimerSec <= 0) {
        continue;
      }
      if (Math.abs(other.position.y - pos.y) > 2.5) {
        continue;
      }
      const dx = other.position.x - pos.x;
      const dz = other.position.z - pos.z;
      if (dx * dx + dz * dz < r2) {
        return true;
      }
    }
    return false;
  }

  /** 统计同一双向人行道走廊（正反两向配对）当前承载总人数与安全容量上限 */
  private getCorridorOccupancy(pathId: number): number {
    const evenId = pathId & ~1;
    const oddId = evenId + 1;
    const a = evenId < this.pathOccupancy.length ? this.pathOccupancy[evenId] : 0;
    const b = oddId < this.pathOccupancy.length ? this.pathOccupancy[oddId] : 0;
    return a + b;
  }

  private getCorridorCapacity(pathId: number): number {
    const p = this.paths[pathId];
    return Math.max(1, Math.floor(p.totalLength / 22));
  }

  private advanceToNextPath(ag: PedestrianAgent, focusPos: THREE.Vector3): void {
    const prevPath = this.paths[ag.pathId];
    if (
      prevPath.isHotspot &&
      Math.random() < 0.16 &&
      !this.hasNearbyPausedAgent(ag.position, 10.0)
    ) {
      ag.pauseTimerSec = 3.0 + Math.random() * 3.0;
      ag.idleStyle = 'phone';
    }

    // 路口优先分流至当前双向走廊密度最低的续行路段，避免多条路线汇聚成团
    if (prevPath.nextPaths.length > 0) {
      let bestId = prevPath.nextPaths[0];
      let bestScore = Infinity;
      for (const candId of prevPath.nextPaths) {
        const p = this.paths[candId];
        const density =
          (this.getCorridorOccupancy(candId) + Math.random() * 0.6) / Math.max(12, p.totalLength);
        if (density < bestScore) {
          bestScore = density;
          bestId = candId;
        }
      }
      this.setAgentPath(ag, bestId, 0.4);
      ag.lateralOffset = 0;
      return;
    }

    // 处于视野中远距且在过饱和断头短桩处折返时直接回流至周边低密度人行道，杜绝断头扎堆
    if (
      ag.position.distanceToSquared(focusPos) > 34 * 34 &&
      this.getCorridorOccupancy(ag.pathId) > this.getCorridorCapacity(ag.pathId)
    ) {
      this.relocateNearFocus(ag, focusPos);
      return;
    }

    const revCand = ag.pathId % 2 === 0 ? ag.pathId + 1 : ag.pathId - 1;
    if (revCand >= 0 && revCand < this.paths.length) {
      this.setAgentPath(ag, revCand, 0.35);
      // 反向折返时保持同一物理世界侧位置（局部 lateralOffset 取反），避免单帧跳回中线撞脸
      ag.lateralOffset = -ag.lateralOffset;
    } else {
      ag.s = 0.35;
    }
  }

  private relocateNearFocus(ag: PedestrianAgent, focusPos: THREE.Vector3): boolean {
    const minR2 = 34 * 34;
    const maxR2 = 165 * 165;
    const coarseMaxR2 = 220 * 220;
    const clearDistSq = 8.5 * 8.5;
    const startOffset = (ag.id * 17 + Math.floor(ag.gaitPhase * 10)) % this.paths.length;

    let bestPathId = -1;
    let bestS = 0;
    let bestScore = Infinity;
    const candPos = new THREE.Vector3();
    const candFwd = new THREE.Vector3();

    // 全表扫描周边 34~165m 内尚未满载的人行道，先用路径中点 O(1) 粗筛再校验间距，杜绝向少数短桩倾倒扎堆
    for (let step = 0; step < this.paths.length; step += 1) {
      const candId = (startOffset + step) % this.paths.length;
      const p = this.paths[candId];
      if (this.getCorridorOccupancy(candId) >= this.getCorridorCapacity(candId)) {
        continue;
      }

      const mid = p.points[p.points.length >> 1];
      const mdx = mid.x - focusPos.x;
      const mdz = mid.z - focusPos.z;
      if (mdx * mdx + mdz * mdz > coarseMaxR2) {
        continue;
      }

      const frac = 0.18 + ((ag.id * 0.37 + step * 0.19) % 0.64);
      const s = p.totalLength * frac;
      this.samplePathPose(p, s, candPos, candFwd);
      const d2 = candPos.distanceToSquared(focusPos);
      if (d2 < minR2 || d2 > maxR2) {
        continue;
      }

      let crowded = false;
      for (let j = 0; j < this.agents.length; j += 1) {
        if (j === ag.id) {
          continue;
        }
        const other = this.agents[j];
        if (Math.abs(other.position.y - candPos.y) < 2.5) {
          const dx = other.position.x - candPos.x;
          const dz = other.position.z - candPos.z;
          if (dx * dx + dz * dz < clearDistSq) {
            crowded = true;
            break;
          }
        }
      }
      if (crowded) {
        continue;
      }

      const density = this.getCorridorOccupancy(candId) / Math.max(12, p.totalLength);
      const deadEndPenalty = p.nextPaths.length === 0 ? 0.04 : 0;
      const shortPenalty = p.totalLength < 24 ? 0.05 : 0;
      const score = density + deadEndPenalty + shortPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestPathId = candId;
        bestS = s;
        if (score === 0) {
          break;
        }
      }
    }

    if (bestPathId >= 0) {
      this.setAgentPath(ag, bestPathId, bestS);
      ag.lateralOffset = 0;
      ag.detourSide = 0;
      ag.detourHoldSec = 0;
      ag.stuckTimerSec = 0;
      this.samplePathPose(this.paths[bestPathId], bestS, ag.position, ag.forward);
      ag.yaw = Math.atan2(ag.forward.x, ag.forward.z);
      return true;
    }
    return false;
  }

  private samplePathPose(
    path: PedestrianPath,
    s: number,
    outPos: THREE.Vector3,
    outFwd: THREE.Vector3,
  ): void {
    const clamped = Math.max(0, Math.min(path.totalLength, s));
    let low = 0;
    let high = path.cumLengths.length - 1;
    while (low < high - 1) {
      const mid = (low + high) >> 1;
      if (path.cumLengths[mid] <= clamped) {
        low = mid;
      } else {
        high = mid;
      }
    }
    const s0 = path.cumLengths[low];
    const s1 = path.cumLengths[high];
    const t = (clamped - s0) / Math.max(1e-4, s1 - s0);
    const p0 = path.points[low];
    const p1 = path.points[high];
    outPos.lerpVectors(p0, p1, t);
    outFwd.subVectors(p1, p0);
    outFwd.y = 0;
    if (outFwd.lengthSq() > 1e-5) {
      outFwd.normalize();
    } else {
      outFwd.set(0, 0, 1);
    }
  }

  private updateInstancedMatrices(): void {
    if (
      !this.torsoMesh ||
      !this.headMesh ||
      !this.armLeftMesh ||
      !this.armRightMesh ||
      !this.legLeftMesh ||
      !this.legRightMesh
    ) {
      return;
    }

    const showUmbrellas = this.umbrellaMesh !== null && this.umbrellaOpenFactor > 0.03;
    if (this.umbrellaMesh) {
      this.umbrellaMesh.visible = showUmbrellas;
    }

    for (let i = 0; i < this.agents.length; i += 1) {
      const ag = this.agents[i];
      const isFemale = ag.gender === 'female';
      const h = ag.heightScale * (isFemale ? 0.965 : 1.035);
      const moveRatio = THREE.MathUtils.clamp(ag.speedMs / 1.35, 0, 1.2);
      const bobY = Math.abs(Math.sin(ag.gaitPhase)) * 0.022 * moveRatio * h;

      if (showUmbrellas && this.umbrellaMesh) {
        if (ag.carriesUmbrella) {
          this.baseQuat.setFromAxisAngle(this.yAxis, ag.yaw);
          const swayPitch = -0.10 + Math.sin(ag.gaitPhase) * 0.04 * moveRatio;
          this.swingQuat.setFromAxisAngle(this.xAxis, swayPitch);
          this.partQuat.multiplyQuaternions(this.baseQuat, this.swingQuat);
          // 锚定于行人右肩上方 1.44m 处，使伞冠稳居头顶上方 0.28m 防穿头穿肩
          this.tempPartPos
            .set(0.14 * h, 1.44 * h + bobY, 0.04 * h)
            .applyQuaternion(this.baseQuat)
            .add(ag.position);
          const uScale = this.umbrellaOpenFactor * h;
          this.tempScale.set(uScale, uScale, uScale);
          this.dummyMatrix.compose(this.tempPartPos, this.partQuat, this.tempScale);
          this.umbrellaMesh.setMatrixAt(i, this.dummyMatrix);
        } else {
          this.umbrellaMesh.setMatrixAt(i, this.zeroMatrix);
        }
      }

      if (this.shadowMesh) {
        this.tempPartPos.set(ag.position.x, ag.position.y + 0.035, ag.position.z);
        this.tempScale.set(h, 1, h);
        this.dummyMatrix.compose(this.tempPartPos, this.baseQuat.identity(), this.tempScale);
        this.shadowMesh.setMatrixAt(i, this.dummyMatrix);
      }

      if (this.nearSelectedSet.has(ag.id)) {
        this.torsoMesh.setMatrixAt(i, this.zeroMatrix);
        this.headMesh.setMatrixAt(i, this.zeroMatrix);
        this.armLeftMesh.setMatrixAt(i, this.zeroMatrix);
        this.armRightMesh.setMatrixAt(i, this.zeroMatrix);
        this.legLeftMesh.setMatrixAt(i, this.zeroMatrix);
        this.legRightMesh.setMatrixAt(i, this.zeroMatrix);
        continue;
      }

      const shoulderW = isFemale ? 0.90 : 1.02;
      const swingAmp = isFemale ? 0.36 : 0.42;
      const swing = Math.sin(ag.gaitPhase) * swingAmp * moveRatio;

      this.baseQuat.setFromAxisAngle(this.yAxis, ag.yaw);
      this.tempPartPos.set(ag.position.x, ag.position.y + bobY, ag.position.z);

      this.tempScale.set(h * shoulderW, h, h * (isFemale ? 0.95 : 1.0));
      this.dummyMatrix.compose(this.tempPartPos, this.baseQuat, this.tempScale);
      this.torsoMesh.setMatrixAt(i, this.dummyMatrix);

      this.tempScale.set(h * (isFemale ? 0.96 : 1.0), h, h * (isFemale ? 0.96 : 1.0));
      this.dummyMatrix.compose(this.tempPartPos, this.baseQuat, this.tempScale);
      this.headMesh.setMatrixAt(i, this.dummyMatrix);

      const armX = FAR_ARM_PIVOT.x * h * shoulderW;
      const armY = FAR_ARM_PIVOT.y * h + bobY;
      const armZ = FAR_ARM_PIVOT.z * h;
      const hipX = FAR_LEG_PIVOT.x * h * (isFemale ? 0.93 : 1.0);
      const hipY = FAR_LEG_PIVOT.y * h + bobY;
      const hipZ = FAR_LEG_PIVOT.z * h;
      const limbThick = isFemale ? 0.90 : 1.0;

      this.composeLimb(ag, armX, armY, armZ, -swing * 0.72, h, limbThick, this.armLeftMesh, i);
      this.composeLimb(ag, -armX, armY, armZ, swing * 0.72, h, limbThick, this.armRightMesh, i);
      this.composeLimb(ag, hipX, hipY, hipZ, swing, h, limbThick, this.legLeftMesh, i);
      this.composeLimb(ag, -hipX, hipY, hipZ, -swing, h, limbThick, this.legRightMesh, i);
    }

    this.torsoMesh.instanceMatrix.needsUpdate = true;
    this.headMesh.instanceMatrix.needsUpdate = true;
    this.armLeftMesh.instanceMatrix.needsUpdate = true;
    this.armRightMesh.instanceMatrix.needsUpdate = true;
    this.legLeftMesh.instanceMatrix.needsUpdate = true;
    this.legRightMesh.instanceMatrix.needsUpdate = true;
    if (showUmbrellas && this.umbrellaMesh) {
      this.umbrellaMesh.instanceMatrix.needsUpdate = true;
    }
    if (this.shadowMesh) {
      this.shadowMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private composeLimb(
    ag: PedestrianAgent,
    localX: number,
    localY: number,
    localZ: number,
    pitchRad: number,
    scaleY: number,
    scaleXZ: number,
    mesh: THREE.InstancedMesh,
    index: number,
  ): void {
    this.tempPartPos.set(localX, localY, localZ).applyQuaternion(this.baseQuat).add(ag.position);
    this.swingQuat.setFromAxisAngle(this.xAxis, pitchRad);
    this.partQuat.multiplyQuaternions(this.baseQuat, this.swingQuat);
    this.tempScale.set(scaleY * scaleXZ, scaleY, scaleY * scaleXZ);
    this.dummyMatrix.compose(this.tempPartPos, this.partQuat, this.tempScale);
    mesh.setMatrixAt(index, this.dummyMatrix);
  }
}
