import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import { NearSkeletalNpcPool } from '@/engine/pedestrians/NearSkeletalNpcPool';
import {
  enforceHardNonPenetration,
  PED_MAX_DETOUR_LAT_SPEED,
  PED_MAX_RETURN_LAT_SPEED,
  solvePedestrianDetour,
} from '@/engine/pedestrians/PedestrianAvoidanceSolver';
import { PedestrianCrowdRenderer } from '@/engine/pedestrians/PedestrianCrowdRenderer';
import {
  loadFarHumanPedestrianGeometries,
  loadRainUmbrellaGeometry,
} from '@/engine/pedestrians/PedestrianGeometries';
import {
  buildPedestrianWalkGraph,
  type PedestrianObstacleGuard,
  type PedestrianStaticObstacles,
  type VisualGroundSampler,
} from '@/engine/pedestrians/PedestrianGraphBuilder';
import { PedestrianRouteScheduler } from '@/engine/pedestrians/PedestrianRouteScheduler';
import type {
  PedestrianAgent,
  PedestrianUpdateParams,
  StreetPoiAnchor,
} from '@/engine/pedestrians/PedestrianTypes';
import type { TrafficSignalQuery } from '@/engine/traffic/signals/TrafficSignalSystem';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';

/**
 * 重庆山城现代男女行人混合 LOD 仿真与渲染系统
 * - 近中距（< 46m，滞回至 54m，7 男 + 7 女共 14 槽单网格 22 骨池）：真实 Mixamo 动捕步态 + Google Flow 织物 PBR
 * - 远距：同源 Blender 写实人体 6 分体合批（由 PedestrianCrowdRenderer 统一驱动）
 * - 路径调度：由 PedestrianRouteScheduler 维护双向走廊容量与均匀防扎堆分布
 */
export class CityPedestrianSystem {
  private readonly scheduler = new PedestrianRouteScheduler();
  private readonly crowdRenderer = new PedestrianCrowdRenderer();
  private readonly skeletalPool = new NearSkeletalNpcPool();
  private readonly agents: PedestrianAgent[] = [];
  private obstacleGuard: PedestrianObstacleGuard | null = null;
  private visualGroundSampler: VisualGroundSampler | null = null;
  private signalQuery: TrafficSignalQuery | null = null;
  private poiAnchors: StreetPoiAnchor[] = [];
  private umbrellaOpenFactor = 0;

  private readonly nearCandidates: Array<{ id: number; distSq: number; score: number }> = [];
  private readonly nearSelectedSet = new Set<number>();
  private readonly nearDistSqMap = new Map<number, number>();

  private readonly tempPos = new THREE.Vector3();
  private readonly tempFwd = new THREE.Vector3();
  private readonly tempDiff = new THREE.Vector3();
  private readonly prevAgentPos = new THREE.Vector3();
  private readonly prevPlayerPos = new THREE.Vector3();
  private playerPosInitialized = false;

  private static readonly TOTAL_PEDESTRIANS = 240;
  private static readonly NEAR_ENTER_RADIUS = 50;
  private static readonly NEAR_EXIT_RADIUS = 58;
  private static readonly RECYCLE_MAX_RADIUS = 168;

  public async initialize(
    scene: THREE.Scene,
    pack: RadarPackData,
    viewpoints: LandmarkViewpoint[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    assetLoader: AssetLoader,
    signalQuery: TrafficSignalQuery | null,
    obstacles?: PedestrianStaticObstacles,
    visualGroundSampler?: VisualGroundSampler,
    streetPoiAnchors: readonly StreetPoiAnchor[] = [],
  ): Promise<void> {
    this.signalQuery = signalQuery;
    this.visualGroundSampler = visualGroundSampler ?? null;
    this.poiAnchors = [
      // 核心地标观景朝向锚点（供游客驻足拍照/观赏时精准转身面向地标）
      { x: -352.67, y: 79.0, z: 376.78, kind: 'landmark' },
      { x: 180.0, y: 60.0, z: -320.0, kind: 'landmark' },
      { x: 465.0, y: 58.0, z: 420.0, kind: 'landmark' },
      { x: -210.0, y: 24.0, z: -185.0, kind: 'landmark' },
      { x: -505.0, y: 38.0, z: -125.0, kind: 'landmark' },
      ...streetPoiAnchors,
    ];
    const built = buildPedestrianWalkGraph(
      pack,
      viewpoints,
      sampleTerrainY,
      obstacles,
      this.visualGroundSampler,
    );
    this.scheduler.setPaths(built.paths);
    this.obstacleGuard = built.obstacleGuard;
    if (this.scheduler.getPathCount() === 0) {
      return;
    }

    const [, farGeos, umbrellaGeo] = await Promise.all([
      this.skeletalPool.load(scene, assetLoader),
      loadFarHumanPedestrianGeometries(assetLoader),
      loadRainUmbrellaGeometry(assetLoader),
    ]);
    this.crowdRenderer.createBatches(
      scene,
      farGeos,
      umbrellaGeo,
      CityPedestrianSystem.TOTAL_PEDESTRIANS,
    );
    this.scheduler.spawnUniformly(
      CityPedestrianSystem.TOTAL_PEDESTRIANS,
      this.agents,
      this.obstacleGuard,
    );
    // 为初始驻足观景行人对齐最近地标/摊点或同伴朝向，令首帧即呈现自然生活感
    for (const ag of this.agents) {
      if (ag.pauseTimerSec > 0) {
        ag.pauseTargetYaw = this.findNearestPoiYaw(ag);
        if (ag.pauseTargetYaw !== null) {
          ag.yaw = ag.pauseTargetYaw;
        }
      }
    }
    this.crowdRenderer.applyAgentColors(this.agents);
    this.crowdRenderer.updateMatrices(this.agents, this.nearSelectedSet, this.umbrellaOpenFactor);
  }

  public update(params: PedestrianUpdateParams): void {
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
    const targetOpen = THREE.MathUtils.smoothstep(rainIntensity, 0.05, 0.32);
    this.umbrellaOpenFactor = THREE.MathUtils.lerp(
      this.umbrellaOpenFactor,
      targetOpen,
      1 - Math.exp(-5.5 * safeDt),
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
    const enterR2 =
      CityPedestrianSystem.NEAR_ENTER_RADIUS * CityPedestrianSystem.NEAR_ENTER_RADIUS;
    const exitR2 = CityPedestrianSystem.NEAR_EXIT_RADIUS * CityPedestrianSystem.NEAR_EXIT_RADIUS;

    this.nearCandidates.length = 0;
    this.nearDistSqMap.clear();

    for (let i = 0; i < this.agents.length; i += 1) {
      const ag = this.agents[i];
      const path = this.scheduler.getPath(ag.pathId);

      // 超过回收半径的行人按冷却节流回流至玩家周边低密度人行道，满载时退避避免每帧空转
      if (ag.recycleCooldownSec > 0) {
        ag.recycleCooldownSec = Math.max(0, ag.recycleCooldownSec - safeDt);
      } else if (ag.position.distanceToSquared(focusPos) > maxRadiusSq) {
        const relocated = this.scheduler.relocateNearFocus(ag, this.agents, focusPos);
        if (!relocated) {
          ag.recycleCooldownSec = 2.8 + (ag.id % 5) * 0.45;
        }
      }

      const prevPath = this.scheduler.getPath(ag.pathId);
      this.prevAgentPos.copy(ag.position);
      this.scheduler.samplePose(prevPath, ag.s, this.tempPos, this.tempFwd);

      let desiredSpeed = ag.baseWalkSpeedMs * ag.speedDriftFactor;
      let waitingForSignal = false;
      if (ag.yieldTurnCooldownSec > 0) {
        ag.yieldTurnCooldownSec = Math.max(0, ag.yieldTurnCooldownSec - safeDt);
      }

      // 结伴同行同步步速（分离超过 8m 时自动解绑避免机械拉扯）
      const comp =
        ag.companionId >= 0 && ag.companionId < this.agents.length
          ? this.agents[ag.companionId]
          : null;
      const companionActive =
        comp !== null &&
        comp.pathId === ag.pathId &&
        Math.abs(comp.position.y - ag.position.y) < 2.2 &&
        comp.position.distanceToSquared(ag.position) < 6.5 * 6.5;
      if (companionActive && comp) {
        if (comp.pauseTimerSec > 0 && ag.pauseTimerSec <= 0) {
          ag.pauseTimerSec = comp.pauseTimerSec;
          ag.idleStyle = comp.idleStyle === 'phone' ? 'wait' : 'phone';
          ag.pauseTargetYaw = Math.atan2(
            comp.position.x - ag.position.x,
            comp.position.z - ag.position.z,
          );
        } else {
          const sGap = comp.s - ag.s;
          desiredSpeed = THREE.MathUtils.clamp(
            comp.baseWalkSpeedMs * comp.speedDriftFactor + sGap * 0.25,
            0.78,
            1.48,
          );
        }
      }

      // 随机人性化行为定时器：有机步速微调、地标/摊点驻足观景拍照或双人面对面驻足交谈
      if (ag.pauseTimerSec <= 0) {
        ag.nextBehaviorSec -= safeDt;
        if (ag.nextBehaviorSec <= 0) {
          ag.nextBehaviorSec = 8.0 + Math.random() * 12.0;
          ag.speedDriftFactor = 0.88 + Math.random() * 0.26;

          const poiYaw = this.findNearestPoiYaw(ag);
          const pauseProb = prevPath.isHotspot ? (poiYaw !== null ? 0.42 : 0.16) : 0.05;
          if (
            Math.random() < pauseProb &&
            this.countNearbyPaused(ag) < (prevPath.isHotspot ? 3 : 1)
          ) {
            const dur = 4.5 + Math.random() * 6.5;
            ag.pauseTimerSec = dur;
            ag.idleStyle = Math.random() < 0.62 ? 'phone' : 'wait';
            if (companionActive && comp && Math.random() < 0.55) {
              // 双人同伴面对面交谈
              ag.pauseTargetYaw = Math.atan2(
                comp.position.x - ag.position.x,
                comp.position.z - ag.position.z,
              );
              comp.pauseTimerSec = dur;
              comp.idleStyle = ag.idleStyle === 'phone' ? 'wait' : 'phone';
              comp.pauseTargetYaw = Math.atan2(
                ag.position.x - comp.position.x,
                ag.position.z - comp.position.z,
              );
            } else {
              ag.pauseTargetYaw = poiYaw;
              if (companionActive && comp) {
                comp.pauseTimerSec = dur;
                comp.idleStyle = Math.random() < 0.5 ? 'phone' : 'wait';
                comp.pauseTargetYaw = poiYaw;
              }
            }
          }
        }
      }

      if (ag.pauseTimerSec > 0) {
        const pdx = ag.position.x - playerPos.x;
        const pdz = ag.position.z - playerPos.z;
        if (Math.abs(ag.position.y - playerPos.y) < 2.2 && pdx * pdx + pdz * pdz < 1.65 * 1.65) {
          // 主角贴近驻足行人时自动收起手机让路，避免原地僵直横滑
          ag.pauseTimerSec = 0;
          ag.pauseTargetYaw = null;
        } else {
          ag.pauseTimerSec = Math.max(0, ag.pauseTimerSec - safeDt);
          desiredSpeed = 0;
          if (ag.pauseTimerSec === 0) {
            ag.pauseTargetYaw = null;
          }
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
        isStairs: prevPath.isStairs,
        npcClearanceScale,
        guard: this.obstacleGuard,
      });

      let targetLateral = avoid.targetLateral;
      if (Math.abs(targetLateral) < 0.04 && companionActive && ag.companionSide !== 0) {
        targetLateral = THREE.MathUtils.clamp(
          ag.companionSide * 0.42,
          avoid.maxNegLat,
          avoid.maxPosLat,
        );
      }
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
      const isDetouring = Math.abs(targetLateral) > 0.04;
      const latMaxStep =
        (isDetouring ? PED_MAX_DETOUR_LAT_SPEED : PED_MAX_RETURN_LAT_SPEED) * safeDt;
      const rawLatDelta =
        (targetLateral - ag.lateralOffset) * (1 - Math.exp(-(isDetouring ? 4.8 : 2.6) * safeDt));
      ag.lateralOffset += THREE.MathUtils.clamp(rawLatDelta, -latMaxStep, latMaxStep);

      let pathSwitched = false;
      if (candS >= path.totalLength) {
        this.scheduler.advanceToNextPath(ag, this.agents, focusPos);
        pathSwitched = true;
      } else {
        ag.s = candS;
      }

      const activePath = this.scheduler.getPath(ag.pathId);
      this.scheduler.samplePose(activePath, ag.s, this.tempPos, this.tempFwd);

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
        ag.s = THREE.MathUtils.clamp(
          projected.finalS,
          0.02,
          Math.max(0.05, activePath.totalLength - 0.05),
        );
        this.scheduler.samplePose(activePath, ag.s, this.tempPos, this.tempFwd);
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
          if (
            revCand >= 0 &&
            revCand < this.scheduler.getPathCount() &&
            (ag.id % 2 === 0 || ag.stuckTimerSec > 2.0)
          ) {
            const revPath = this.scheduler.getPath(revCand);
            const mirroredS = THREE.MathUtils.clamp(
              revPath.totalLength - ag.s,
              0.3,
              Math.max(0.4, revPath.totalLength - 0.3),
            );
            this.scheduler.setAgentPath(ag, revCand, mirroredS);
            ag.lateralOffset = -ag.lateralOffset;
            ag.detourSide = 0;
            ag.detourHoldSec = 0;
            ag.yieldTurnCooldownSec = 4.5;
            ag.stuckTimerSec = 0.4;
            this.scheduler.samplePose(revPath, ag.s, this.tempPos, this.tempFwd);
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
      let finalX = this.tempPos.x + curRightX * ag.lateralOffset;
      let finalZ = this.tempPos.z + curRightZ * ag.lateralOffset;
      let finalY = this.tempPos.y;

      // 运行时二次禁入沥青路面校验，杜绝结伴横向错位、惊避或绕让把行人推入机动车道
      if (
        !activePath.isElevatedWalkway &&
        Math.abs(ag.lateralOffset) > 1e-3 &&
        this.obstacleGuard?.isInsideAnyRoadAsphalt(finalX, finalY, finalZ)
      ) {
        ag.lateralOffset = 0;
        finalX = this.tempPos.x;
        finalZ = this.tempPos.z;
      }

      // 近中景路边行人及横向绕弧时实时贴合视觉路面/石阶/地形并采集三维坡度法线，彻底消除鞋底入地与坡道影子浮空
      const camDx = finalX - focusPos.x;
      const camDz = finalZ - focusPos.z;
      const needPreciseGround =
        camDx * camDx + camDz * camDz <= 115 * 115 || Math.abs(ag.lateralOffset) > 0.08;
      if (!activePath.isElevatedWalkway && this.visualGroundSampler && needPreciseGround) {
        const hit = this.visualGroundSampler(finalX, finalZ, this.tempPos.y);
        if (hit && !hit.isRoadAsphalt && hit.normalY >= 0.7 && Math.abs(hit.y - this.tempPos.y) <= 1.45) {
          finalY = hit.y;
          ag.groundNormal
            .set(hit.normalX ?? 0, hit.normalY, hit.normalZ ?? 0)
            .normalize();
        }
      } else {
        ag.groundNormal.set(0, 1, 0);
      }

      ag.position.set(finalX, finalY, finalZ);
      ag.forward.copy(this.tempFwd);

      const moveX = ag.position.x - this.prevAgentPos.x;
      const moveZ = ag.position.z - this.prevAgentPos.z;
      const moveDist = Math.hypot(moveX, moveZ);
      const baseYaw = Math.atan2(this.tempFwd.x, this.tempFwd.z);
      let targetYaw =
        ag.pauseTimerSec > 0 && ag.pauseTargetYaw !== null ? ag.pauseTargetYaw : baseYaw;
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

    this.syncNearSkeletalSelection(safeDt);
    this.crowdRenderer.updateMatrices(this.agents, this.nearSelectedSet, this.umbrellaOpenFactor);
  }

  public getPedestrianCount(): number {
    return this.agents.length;
  }

  public getNearSkeletalActiveCount(): number {
    return this.nearSelectedSet.size;
  }

  public dispose(): void {
    this.skeletalPool.dispose();
    this.crowdRenderer.dispose();
  }

  /** 为驻足行人匹配周边最近的地标、报刊亭或火锅摊位并计算自然观景朝向角 */
  private findNearestPoiYaw(ag: PedestrianAgent): number | null {
    let bestDistSq = Infinity;
    let bestYaw: number | null = null;
    for (let i = 0; i < this.poiAnchors.length; i += 1) {
      const poi = this.poiAnchors[i];
      const maxR = poi.kind === 'landmark' ? 52 : 6.2;
      if (Math.abs(poi.y - ag.position.y) > (poi.kind === 'landmark' ? 45 : 3.2)) {
        continue;
      }
      const dx = poi.x - ag.position.x;
      const dz = poi.z - ag.position.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > 1.2 * 1.2 && d2 < maxR * maxR && d2 < bestDistSq) {
        bestDistSq = d2;
        bestYaw = Math.atan2(dx, dz);
      }
    }
    return bestYaw;
  }

  private countNearbyPaused(ag: PedestrianAgent): number {
    let count = 0;
    const r2 = 8.5 * 8.5;
    for (let i = 0; i < this.agents.length; i += 1) {
      const other = this.agents[i];
      if (other.id === ag.id || other.pauseTimerSec <= 0) {
        continue;
      }
      if (Math.abs(other.position.y - ag.position.y) > 2.5) {
        continue;
      }
      const dx = other.position.x - ag.position.x;
      const dz = other.position.z - ag.position.z;
      if (dx * dx + dz * dz < r2) {
        count += 1;
      }
    }
    return count;
  }

  private syncNearSkeletalSelection(safeDt: number): void {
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
  }
}
