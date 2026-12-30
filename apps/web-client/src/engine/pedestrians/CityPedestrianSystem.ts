import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import { NearSkeletalNpcPool } from '@/engine/pedestrians/NearSkeletalNpcPool';
import {
  enforceHardNonPenetration,
  PED_COMPANION_CLEARANCE,
  PED_HARD_CLEARANCE,
  PED_MAX_DETOUR_LAT_SPEED,
  PED_MAX_RETURN_LAT_SPEED,
  probeLateralCorridor,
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
  private poiAnchors: StreetPoiAnchor[] = [];
  private umbrellaOpenFactor = 0;
  private clumpDispersalTick = 0;
  private readonly sepCellMap = new Map<string, number[]>();

  private readonly nearCandidates: Array<{ id: number; distSq: number; score: number }> = [];
  private readonly nearSelectedSet = new Set<number>();
  private readonly nearDistSqMap = new Map<number, number>();

  private readonly tempPos = new THREE.Vector3();
  private readonly tempFwd = new THREE.Vector3();
  private readonly tempDiff = new THREE.Vector3();
  private readonly prevAgentPos = new THREE.Vector3();
  private readonly prevPlayerPos = new THREE.Vector3();
  private playerPosInitialized = false;

  private static readonly TOTAL_PEDESTRIANS = 210;
  private static readonly NEAR_ENTER_RADIUS = 50;
  private static readonly NEAR_EXIT_RADIUS = 58;
  private static readonly RECYCLE_MAX_RADIUS = 235;

  public async initialize(
    scene: THREE.Scene,
    pack: RadarPackData,
    viewpoints: LandmarkViewpoint[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    assetLoader: AssetLoader,
    obstacles?: PedestrianStaticObstacles,
    visualGroundSampler?: VisualGroundSampler,
    streetPoiAnchors: readonly StreetPoiAnchor[] = [],
  ): Promise<void> {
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
    this.crowdRenderer.updateMatrices(
      this.agents,
      this.nearSelectedSet,
      this.umbrellaOpenFactor,
      this.prevPlayerPos,
    );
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

      // 保持全天候完整成人双肩安全净距，绝不因等待而收缩防穿模半径
      const npcClearanceScale = 1.0;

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

      let activeMaxPosLat = avoid.maxPosLat;
      let activeMaxNegLat = avoid.maxNegLat;
      if (pathSwitched) {
        const rightX = -this.tempFwd.z;
        const rightZ = this.tempFwd.x;
        const activeCorridor = probeLateralCorridor(
          this.tempPos.x,
          this.tempPos.y,
          this.tempPos.z,
          rightX,
          rightZ,
          activePath.isElevatedWalkway,
          this.obstacleGuard,
          activePath.isStairs ? 0.45 : 1.35,
        );
        activeMaxPosLat = activeCorridor.maxPosLat;
        activeMaxNegLat = activeCorridor.maxNegLat;
        ag.lateralOffset = THREE.MathUtils.clamp(ag.lateralOffset, activeMaxNegLat, activeMaxPosLat);
      }

      const projected = enforceHardNonPenetration({
        agent: ag,
        agents: this.agents,
        prevS: pathSwitched ? ag.s : prevS,
        candS: ag.s,
        basePos: this.tempPos,
        fwdX: this.tempFwd.x,
        fwdZ: this.tempFwd.z,
        maxPosLat: activeMaxPosLat,
        maxNegLat: activeMaxNegLat,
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

      // 窄道 NPC 互相卡死自动解套：排除主角主动挡路后，超时 > 1.3s 仅在反向落点完全空旷时顺滑调头退出瓶颈
      const npcJammed =
        (avoid.mustWait || projected.blockedForward) &&
        !avoid.blockedByPlayer &&
        !projected.blockedByPlayer &&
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
            this.scheduler.samplePose(revPath, mirroredS, this.tempPos, this.tempFwd);
            const revClear =
              this.scheduler.countLocalNeighbors(
                this.agents,
                ag.id,
                this.tempPos.x,
                this.tempPos.y,
                this.tempPos.z,
                1.65,
              ) === 0;
            if (revClear) {
              this.scheduler.setAgentPath(ag, revCand, mirroredS);
              ag.lateralOffset = -ag.lateralOffset;
              ag.detourSide = 0;
              ag.detourHoldSec = 0;
              ag.yieldTurnCooldownSec = 4.5;
              ag.stuckTimerSec = 0.4;
              pathSwitched = true;
            } else {
              this.scheduler.samplePose(activePath, ag.s, this.tempPos, this.tempFwd);
            }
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

      // 运行时二次禁入沥青路面校验：仅回退越界分量，避免整段弹回中线撞入同走廊其他行人
      if (
        !activePath.isElevatedWalkway &&
        Math.abs(ag.lateralOffset) > 1e-3 &&
        (this.obstacleGuard?.isInsideAnyRoadAsphalt(finalX, finalY, finalZ) ||
          this.obstacleGuard?.isInsideStepDeck(finalX, finalY, finalZ))
      ) {
        let safeLat = 0;
        for (let step = 3; step >= 1; step -= 1) {
          const candLat = ag.lateralOffset * (step / 4);
          const cx = this.tempPos.x + curRightX * candLat;
          const cz = this.tempPos.z + curRightZ * candLat;
          if (
            !this.obstacleGuard?.isInsideAnyRoadAsphalt(cx, finalY, cz) &&
            !this.obstacleGuard?.isInsideStepDeck(cx, finalY, cz)
          ) {
            safeLat = candLat;
            break;
          }
        }
        ag.lateralOffset = safeLat;
        finalX = this.tempPos.x + curRightX * safeLat;
        finalZ = this.tempPos.z + curRightZ * safeLat;
      }

      // 近中景路边与梯坎行人实时贴合视觉路面/石阶/地形并采集三维坡度法线，若横向偏移触及真实视觉沥青则立即回拉中轴
      const camDx = finalX - focusPos.x;
      const camDz = finalZ - focusPos.z;
      const needPreciseGround =
        camDx * camDx + camDz * camDz <= 115 * 115 || Math.abs(ag.lateralOffset) > 0.08;
      if ((!activePath.isElevatedWalkway || activePath.isStairs) && this.visualGroundSampler && needPreciseGround) {
        let hit = this.visualGroundSampler(finalX, finalZ, this.tempPos.y);
        if (hit && hit.isRoadAsphalt && Math.abs(hit.y - this.tempPos.y) <= 2.4 && Math.abs(ag.lateralOffset) > 1e-3) {
          ag.lateralOffset = 0;
          finalX = this.tempPos.x;
          finalZ = this.tempPos.z;
          hit = this.visualGroundSampler(finalX, finalZ, this.tempPos.y);
        }
        if (hit && !hit.isRoadAsphalt && hit.normalY >= 0.7 && Math.abs(hit.y - this.tempPos.y) <= 1.65) {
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
    }

    // 帧末全员双轮空间栅格硬分离 + 局部过密疏散，消除顺序迭代残余重影与多路径汇聚扎堆
    this.resolveGlobalPairwiseSeparation(focusPos);
    this.disperseOvercrowdedClusters(focusPos);

    for (let i = 0; i < this.agents.length; i += 1) {
      const ag = this.agents[i];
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
    this.crowdRenderer.updateMatrices(
      this.agents,
      this.nearSelectedSet,
      this.umbrellaOpenFactor,
      focusPos,
    );
  }

  /** 按 3m 空间栅格执行双轮 O(N) 全体行人硬分离，沿各自合法路径切向/安全横向精准推开任意残余重叠 */
  private resolveGlobalPairwiseSeparation(focusPos: THREE.Vector3): void {
    const cellSize = 3.0;
    const syncAgentWorldPos = (ag: PedestrianAgent): void => {
      const p = this.scheduler.getPath(ag.pathId);
      this.scheduler.samplePose(p, ag.s, this.tempPos, this.tempFwd);
      const rx = -this.tempFwd.z;
      const rz = this.tempFwd.x;
      let fx = this.tempPos.x + rx * ag.lateralOffset;
      let fz = this.tempPos.z + rz * ag.lateralOffset;
      let fy = this.tempPos.y;
      if (
        !p.isElevatedWalkway &&
        Math.abs(ag.lateralOffset) > 1e-3 &&
        (this.obstacleGuard?.isStaticBlocked(fx, fy, fz) ||
          this.obstacleGuard?.isInsideAnyRoadAsphalt(fx, fy, fz) ||
          this.obstacleGuard?.isInsideStepDeck(fx, fy, fz))
      ) {
        ag.lateralOffset = 0;
        fx = this.tempPos.x;
        fz = this.tempPos.z;
      }
      if (p.isElevatedWalkway && Math.abs(ag.lateralOffset) > 1e-3 && this.obstacleGuard?.isStaticBlocked(fx, fy, fz)) {
        ag.lateralOffset = 0;
        fx = this.tempPos.x;
        fz = this.tempPos.z;
      }
      const dx = fx - focusPos.x;
      const dz = fz - focusPos.z;
      if ((!p.isElevatedWalkway || p.isStairs) && this.visualGroundSampler && dx * dx + dz * dz <= 115 * 115) {
        let hit = this.visualGroundSampler(fx, fz, fy);
        if (hit && hit.isRoadAsphalt && Math.abs(hit.y - fy) <= 2.4 && Math.abs(ag.lateralOffset) > 1e-3) {
          ag.lateralOffset = 0;
          fx = this.tempPos.x;
          fz = this.tempPos.z;
          hit = this.visualGroundSampler(fx, fz, fy);
        }
        if (hit && !hit.isRoadAsphalt && hit.normalY >= 0.7 && Math.abs(hit.y - fy) <= 1.65) {
          fy = hit.y;
        }
      }
      ag.position.set(fx, fy, fz);
      ag.forward.copy(this.tempFwd);
    };

    for (let pass = 0; pass < 2; pass += 1) {
      this.sepCellMap.clear();
      for (let i = 0; i < this.agents.length; i += 1) {
        const pos = this.agents[i].position;
        const key = `${Math.floor(pos.x / cellSize)}_${Math.floor(pos.z / cellSize)}`;
        let bucket = this.sepCellMap.get(key);
        if (!bucket) {
          bucket = [];
          this.sepCellMap.set(key, bucket);
        }
        bucket.push(i);
      }

      let anyMoved = false;
      for (let i = 0; i < this.agents.length; i += 1) {
        const a = this.agents[i];
        const cx = Math.floor(a.position.x / cellSize);
        const cz = Math.floor(a.position.z / cellSize);

        for (let ox = -1; ox <= 1; ox += 1) {
          for (let oz = -1; oz <= 1; oz += 1) {
            const list = this.sepCellMap.get(`${cx + ox}_${cz + oz}`);
            if (!list) continue;
            for (let k = 0; k < list.length; k += 1) {
              const j = list[k];
              if (j <= i) continue;
              const b = this.agents[j];
              if (Math.abs(a.position.y - b.position.y) > 2.2) continue;

              const dx = b.position.x - a.position.x;
              const dz = b.position.z - a.position.z;
              const isComp = a.companionId === b.id;
              const minReq = isComp ? PED_COMPANION_CLEARANCE : PED_HARD_CLEARANCE;
              const distSq = dx * dx + dz * dz;
              if (distSq >= minReq * minReq) continue;

              const dist = Math.sqrt(distSq);
              const deficit = minReq - dist + 0.03;
              const nx = dist > 1e-4 ? dx / dist : a.id < b.id ? a.forward.x : -a.forward.x;
              const nz = dist > 1e-4 ? dz / dist : a.id < b.id ? a.forward.z : -a.forward.z;

              // 优先沿各自合法路径切线 s 方向反向分离（保证 100% 留在人行道/石阶内，绝不推入车行道或墙体）
              const pushEach = deficit * 0.55;
              const pathA = this.scheduler.getPath(a.pathId);
              const pathB = this.scheduler.getPath(b.pathId);
              const projA = -(nx * a.forward.x + nz * a.forward.z);
              const projB = nx * b.forward.x + nz * b.forward.z;

              const dirA = Math.abs(projA) > 0.18 ? Math.sign(projA) : a.id < b.id ? -1 : 1;
              const dirB = Math.abs(projB) > 0.18 ? Math.sign(projB) : b.id > a.id ? 1 : -1;

              a.s = THREE.MathUtils.clamp(a.s + dirA * pushEach, 0.05, Math.max(0.08, pathA.totalLength - 0.05));
              b.s = THREE.MathUtils.clamp(b.s + dirB * pushEach, 0.05, Math.max(0.08, pathB.totalLength - 0.05));
              syncAgentWorldPos(a);
              syncAgentWorldPos(b);

              // 若因路径垂直或贴近端头导致切向分离后仍未脱出硬间距，再尝试安全横向让位或中远距疏散
              const remDist = Math.hypot(b.position.x - a.position.x, b.position.z - a.position.z);
              if (remDist < minReq) {
                const latNeed = (minReq - remDist + 0.03) * 0.6;
                const tryShiftLat = (ag: PedestrianAgent, pathObj: typeof pathA, sign: number): void => {
                  const rx = -ag.forward.z;
                  const rz = ag.forward.x;
                  const maxL = pathObj.isStairs ? 0.45 : 1.25;
                  const candLat = THREE.MathUtils.clamp(ag.lateralOffset + sign * latNeed, -maxL, maxL);
                  this.scheduler.samplePose(pathObj, ag.s, this.tempPos, this.tempFwd);
                  const tx = this.tempPos.x + rx * candLat;
                  const tz = this.tempPos.z + rz * candLat;
                  if (
                    !this.obstacleGuard ||
                    !this.obstacleGuard.isDetourBlocked(tx, this.tempPos.y, tz, pathObj.isElevatedWalkway)
                  ) {
                    ag.lateralOffset = candLat;
                    syncAgentWorldPos(ag);
                  }
                };
                tryShiftLat(a, pathA, a.id < b.id ? -1 : 1);
                tryShiftLat(b, pathB, a.id < b.id ? 1 : -1);
              }
              anyMoved = true;
            }
          }
        }
      }
      if (!anyMoved) break;
    }
  }

  /** 周期性疏散局部 3.5m 内超过 3 人的汇聚扎堆节点，保证全城人流自然舒展而不堆积成团 */
  private disperseOvercrowdedClusters(focusPos: THREE.Vector3): void {
    this.clumpDispersalTick = (this.clumpDispersalTick + 1) % 2;
    if (this.clumpDispersalTick !== 0) {
      return;
    }
    const minVisibleRelocateR2 = 15 * 15;
    for (let i = 0; i < this.agents.length; i += 1) {
      const ag = this.agents[i];
      const n35 = this.scheduler.countLocalNeighbors(
        this.agents,
        ag.id,
        ag.position.x,
        ag.position.y,
        ag.position.z,
        3.65,
      );
      const n60 = this.scheduler.countLocalNeighbors(
        this.agents,
        ag.id,
        ag.position.x,
        ag.position.y,
        ag.position.z,
        6.0,
      );
      if (n35 < 3 && n60 < 5) {
        continue;
      }
      if (ag.position.distanceToSquared(focusPos) >= minVisibleRelocateR2) {
        if (!this.scheduler.relocateNearFocus(ag, this.agents, focusPos)) {
          this.scheduler.relocateAnywhereQuiet(ag, this.agents, focusPos);
        }
      } else {
        // 玩家近景偶发多路汇流时令外围行人解除驻足并加速向前分流，避免静态滞留成团
        ag.pauseTimerSec = 0;
        ag.pauseTargetYaw = null;
      }
    }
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
