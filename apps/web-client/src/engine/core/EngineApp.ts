import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { LocomotionMode } from '@chongqing/protocol';
import { RADIO_STATIONS } from '@/engine/audio/CarRadioSynth';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import { ThirdPersonCamera } from '@/engine/camera/ThirdPersonCamera';
import { AssetLoader } from '@/engine/core/AssetLoader';
import {
  computeLandmarkTeleportPlan,
  computeRaceStartPlan,
  computeTransitCameraAngles,
  dispatchFrameHotkeys,
  type FrameHotkeyHandlers,
} from '@/engine/core/EngineSpatialActions';
import {
  buildHudSnapshot,
  recordEcsAndEncodePacket,
} from '@/engine/core/EngineTelemetryBridge';
import { FrameInterpolationBuffer } from '@/engine/core/FrameInterpolationBuffer';
import { WorldSimulationHost } from '@/engine/core/WorldSimulationHost';
import {
  createGameEcsRegistry,
  type GameEcsRegistry,
} from '@/engine/ecs/WorldEcs';
import {
  BoardingController,
  type BoardingCallbacks,
} from '@/engine/entities/boarding/BoardingController';
import {
  getNextVehicleSpec,
  getVehicleSpec,
  type DrivableVehicleId,
} from '@/engine/entities/vehicle/VehicleCatalog';
import type { VehicleImpactEvent } from '@/engine/entities/vehicle/VehicleDamageSystem';
import type { PhotoFilterId } from '@/engine/gameplay/photo/PhotoCatalog';
import { PhotoModeController } from '@/engine/gameplay/photo/PhotoModeController';
import type { RaceCourseSpec } from '@/engine/gameplay/race/RaceCourseCatalog';
import { PhysicsWorld } from '@/engine/physics/PhysicsWorld';
import { PostProcessPipeline } from '@/engine/world/atmosphere/PostProcessPipeline';
import { YuzhongWorldScene } from '@/engine/world/YuzhongWorldScene';
import { InputController } from '@/game/InputController';
import type { GraphicsBackend, HudSnapshot } from '@/game/types';

export type HudUpdateCallback = (snapshot: HudSnapshot) => void;

/**
 * 纯 TypeScript 3D 游戏引擎主控内核
 * 统筹 WebGPURenderer、固定时间步长 Rapier3D 物理仿真、ECS 状态表与 HUD 定频快照投递
 */
export class EngineApp {
  private readonly container: HTMLElement;
  private readonly onHudUpdate: HudUpdateCallback;

  private renderer!: WebGPURenderer;
  private backendType: GraphicsBackend = 'WebGPU';
  private readonly scene = new THREE.Scene();

  private readonly physics = new PhysicsWorld();
  private readonly worldSim = new WorldSimulationHost();
  private readonly worldScene = new YuzhongWorldScene();
  private readonly boarding = new BoardingController();
  private readonly photoMode = new PhotoModeController();
  private readonly ecs: GameEcsRegistry = createGameEcsRegistry();

  private cameraController!: ThirdPersonCamera;
  private postProcess!: PostProcessPipeline;
  private input!: InputController;
  private assetLoader!: AssetLoader;

  private mode: LocomotionMode = LocomotionMode.OnFoot;
  private activeTransitLineIndex = -1;
  private headlightsOn = true;
  private menuOpen = false;
  private showTelemetry = false;
  private elevationDatum = 168.0;
  private running = false;
  private rafId = 0;

  private lastFrameTimeMs = 0;
  private physicsAccumulator = 0;
  private elapsedSeconds = 0;
  private hudEmitAccumulator = 0;
  private smoothedFps = 60;
  private latestOutboundPacket: Uint8Array = new Uint8Array(0);

  private readonly interp = new FrameInterpolationBuffer();
  private readonly vehicleForwardVec = new THREE.Vector3(0, 0, 1);
  private readonly cameraForwardScratch = new THREE.Vector3(0, 0, 1);
  private readonly footWorldPos = new THREE.Vector3();
  private readonly doorSfxPos = new THREE.Vector3();
  private readonly footstepEventBuffer: FootstepEventKind[] = [];
  private readonly impactEventBuffer: VehicleImpactEvent[] = [];
  private readonly rescueTargetPos = new THREE.Vector3();
  private readonly lastTransitFwd = new THREE.Vector3();
  private lastTransitLineId = '';
  private switchingVehicle = false;
  private vehicleSwitchToastSeq = 0;
  private radioStationIndex = 0;
  private radioToastSeq = 0;
  private vehicleFlippedSeconds = 0;
  private pendingPhotoCapture = false;
  private lastDistrictName = '重庆 · 渝中半岛风貌区';
  private lastElevationMeters = 242;
  private readonly hotkeyHandlers: FrameHotkeyHandlers = {
    onMenuToggle: () => this.toggleTacticalMenu(),
    onLightingToggle: () => this.toggleLightingPreset(),
    onHeadlightToggle: () => this.toggleHeadlights(),
    onRadarZoomToggle: () => this.toggleRadarZoom(),
    onTransitCycle: () => this.cycleTransitRide(),
    onAudioMuteToggle: () => this.toggleAudioMuted(),
    onTelemetryToggle: () => this.toggleTelemetry(),
    onWeatherToggle: () => this.toggleWeatherPreset(),
    onVehicleCycle: () => this.cycleHeroVehicle(),
    onVehicleRepair: () => this.repairHeroVehicle(),
    onVehicleRescue: () => this.rescueHeroVehicle(),
    onPhotoModeToggle: () => this.togglePhotoMode(),
    onPhotoCapture: () => this.capturePhoto(),
    onPhotoFilterIndex: (idx) => {
      if (this.photoMode.isActive()) {
        const applied = this.photoMode.setFilterByIndex(idx);
        this.postProcess.applyPhotoFilter(applied);
      }
    },
    onRadioCycle: () => this.cycleRadioStation(),
    onTimeTrialToggle: () => {
      const toggled = this.worldSim.timeTrial.toggleDefaultCourse();
      if (toggled.started && toggled.startPose) {
        this.placeVehicleForRaceStart(toggled.startPose);
      }
    },
    onLandmarkJumpIndex: (idx) => this.jumpToLandmark(idx),
  };
  private readonly boardingCallbacks: BoardingCallbacks = {
    onDoorSound: (action, side) => {
      this.worldScene.getVehicleDoorWorldPosition(side, this.doorSfxPos);
      this.worldSim.spatialAudio.triggerVehicleDoor(action, this.doorSfxPos);
    },
    onSuspensionDip: (side, strength) => {
      this.worldScene.pulseVehicleBoardingDip(side, strength);
    },
    onEnterPhysicsCommit: () => {
      this.mode = LocomotionMode.Driving;
      this.physics.setDrivingMode(true);
    },
    onExitPhysicsCommit: (exitSideSign, worldPos, yaw) => {
      this.mode = LocomotionMode.OnFoot;
      const committedPos = this.physics.setDrivingMode(false, exitSideSign, yaw) ?? worldPos;
      this.interp.snapCharacter(committedPos, yaw);
    },
  };

  /** 物理仿真固定步长（60Hz），确保上下坡悬挂与跨步计算在不同刷新率屏幕下表现一致 */
  private static readonly FIXED_PHYSICS_DT = 1 / 60;
  /** 允许按 F 键触发开关车门的最大交互距离（米） */
  private static readonly VEHICLE_INTERACT_RADIUS = 7.2;

  private readonly onResizeBound: () => void;

  constructor(container: HTMLElement, onHudUpdate: HudUpdateCallback) {
    this.container = container;
    this.onHudUpdate = onHudUpdate;
    this.onResizeBound = () => this.handleResize();
  }

  public async start(): Promise<void> {
    this.renderer = new WebGPURenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(this.container.clientWidth, this.container.clientHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.shadowMap.enabled = true;

    await this.renderer.init();

    const backendFlag = this.renderer.backend as { isWebGPUBackend?: boolean };
    this.backendType = backendFlag.isWebGPUBackend ? 'WebGPU' : 'WebGL2';

    this.container.appendChild(this.renderer.domElement);

    this.assetLoader = new AssetLoader(this.renderer);
    const meta = await this.worldScene.load(this.scene, this.assetLoader, this.renderer);
    this.elevationDatum = meta.elevationDatum;

    const spawnCharGround = this.worldScene.sampleVisualGroundSurface(meta.spawn.x, meta.spawn.z);
    const spawnVehGround = this.worldScene.sampleVisualGroundSurface(
      meta.spawn.vehicleX,
      meta.spawn.vehicleZ,
    );
    const charSpawn = new THREE.Vector3(
      meta.spawn.x,
      spawnCharGround ? Math.max(meta.spawn.y, spawnCharGround.y + 1.15) : meta.spawn.y,
      meta.spawn.z,
    );
    const vehSpawn = new THREE.Vector3(
      meta.spawn.vehicleX,
      spawnVehGround
        ? Math.max(meta.spawn.vehicleY, spawnVehGround.y + 1.25)
        : meta.spawn.vehicleY,
      meta.spawn.vehicleZ,
    );

    await this.worldSim.initialize(
      this.scene,
      this.worldScene,
      this.physics,
      this.assetLoader,
      charSpawn,
      vehSpawn,
      meta.spawn.yaw,
    );

    this.cameraController = new ThirdPersonCamera(
      this.container.clientWidth / Math.max(1, this.container.clientHeight),
    );
    this.postProcess = new PostProcessPipeline(
      this.renderer,
      this.scene,
      this.cameraController.camera,
    );
    this.postProcess.applyLightingPreset(this.worldScene.getLightingPreset());
    this.renderer.toneMappingExposure =
      this.worldScene.getLightingPreset() === 'dusk' ? 1.06 : 1.0;
    this.input = new InputController(this.renderer.domElement);
    this.input.setCameraYaw(meta.spawn.yaw + Math.PI);

    window.addEventListener('resize', this.onResizeBound);

    this.running = true;
    this.lastFrameTimeMs = performance.now();
    this.loop(this.lastFrameTimeMs);
  }

  public getLatestOutboundPacket(): Uint8Array {
    return this.latestOutboundPacket;
  }

  public getAssetLoader(): AssetLoader {
    return this.assetLoader;
  }

  /** 切换山城晴朗日光与渝中鎏金暮色时段，并联动光学 Bloom、轨道窗光、AI 车流灯效与车头远光 */
  public toggleLightingPreset(): void {
    const next = this.worldScene.getLightingPreset() === 'dusk' ? 'day' : 'dusk';
    this.worldScene.applyLightingPreset(this.scene, next);
    this.postProcess.applyLightingPreset(next);
    this.worldSim.applyLightingPreset(next);
    this.renderer.toneMappingExposure = next === 'dusk' ? 1.06 : 1.0;
    this.headlightsOn = next === 'dusk';
  }

  /** 独立开关主角山城超跑双聚光远光大灯 */
  public toggleHeadlights(): void {
    this.headlightsOn = !this.headlightsOn;
  }

  /** 一键静音或恢复 Web Audio 3D 空间环境音效 */
  public toggleAudioMuted(): void {
    this.worldSim.spatialAudio.toggleMuted();
  }

  /** 切换右上角 WebGPU / FPS 性能遥测角标显隐 */
  public toggleTelemetry(): void {
    this.showTelemetry = !this.showTelemetry;
  }

  /** 切换山城晴朗微雾与动态细雨湿滑反光天气 */
  public toggleWeatherPreset(): void {
    this.worldScene.toggleWeatherPreset();
  }

  /** 一键满血修复主角当前载具的所有钣金凹陷与车灯损伤 */
  public repairHeroVehicle(): void {
    this.worldScene.repairHeroVehicle();
  }

  /** 一键扶正侧翻载具并脱困复位至最近平坦可行驶车道中心（严格对齐车道前进方向并脱离贴墙死角） */
  public rescueHeroVehicle(): void {
    if (this.mode === LocomotionMode.Transit) {
      return;
    }
    this.boarding.cancelImmediate();
    const isDriving = this.mode === LocomotionMode.Driving;
    const roadNav = this.worldSim.minimap.getRoadNavigator();
    const snapped = roadNav?.findNearestRoadPose(
      this.interp.currVehPos.x,
      this.interp.currVehPos.y,
      this.interp.currVehPos.z,
      true,
      4.5,
    );
    if (snapped) {
      let targetX = snapped.x;
      let targetZ = snapped.z;
      let safeGroundY = snapped.y;
      // 主干道、次干道及高架跨江桥梁均按右侧通行偏移至右行车道，避免救援复位后横跨白色虚线中线
      if (snapped.tier <= 1) {
        const rightX = -Math.cos(snapped.yaw);
        const rightZ = Math.sin(snapped.yaw);
        const laneX = snapped.x + rightX * 1.85;
        const laneZ = snapped.z + rightZ * 1.85;
        const laneGround = this.worldScene.sampleVisualGroundSurface(laneX, laneZ);
        const isLevelRoad = laneGround !== null && Math.abs(laneGround.y - snapped.y) <= 0.95;
        const isElevatedBridge = laneGround === null || snapped.y - laneGround.y > 3.5;
        if (isLevelRoad || isElevatedBridge) {
          targetX = laneX;
          targetZ = laneZ;
          safeGroundY = isLevelRoad && laneGround ? Math.max(snapped.y, laneGround.y) : snapped.y;
        }
      }
      const centerGround = this.worldScene.sampleVisualGroundSurface(targetX, targetZ);
      if (centerGround && Math.abs(centerGround.y - snapped.y) <= 0.95) {
        safeGroundY = Math.max(safeGroundY, centerGround.y);
      }
      this.rescueTargetPos.set(targetX, safeGroundY, targetZ);
      this.physics.rescueVehicleToPose(this.rescueTargetPos, snapped.yaw, isDriving);
    } else {
      this.rescueTargetPos.copy(this.interp.currVehPos);
      const yaw = Math.atan2(this.vehicleForwardVec.x, this.vehicleForwardVec.z);
      this.physics.rescueVehicleToPose(this.rescueTargetPos, yaw, isDriving);
    }
    this.worldScene.resetVehicleEffects();
    this.vehicleFlippedSeconds = 0;
    this.interp.invalidate();
  }

  /** 进入或退出自由拍照打卡模式，并同步切换 WebGPU TSL 实时电影滤镜 */
  public togglePhotoMode(): void {
    if (this.photoMode.isActive()) {
      this.photoMode.exit(this.cameraController.camera);
      this.input.setPhotoModeActive(false);
      this.postProcess.applyPhotoFilter('natural');
    } else {
      this.setTacticalMenuOpen(false);
      const focus =
        this.mode === LocomotionMode.Driving
          ? this.interp.renderVehPos
          : this.interp.renderCharPos;
      this.photoMode.enter(this.cameraController.camera, focus);
      this.input.setPhotoModeActive(true);
      this.postProcess.applyPhotoFilter(this.photoMode.getFilterId());
    }
  }

  /** 触发拍照模式快门（排队至当帧 WebGPU render 完毕后同步截取，保证 100% 带 TSL 滤镜且绝不黑屏） */
  public capturePhoto(): void {
    if (!this.photoMode.isActive()) {
      return;
    }
    this.pendingPhotoCapture = true;
  }

  public setPhotoFilter(filterId: PhotoFilterId): void {
    const applied = this.photoMode.setFilterById(filterId);
    if (this.photoMode.isActive()) {
      this.postProcess.applyPhotoFilter(applied);
    }
  }

  public togglePhotoGrid(): void {
    this.photoMode.toggleGrid();
  }

  public togglePhotoStamp(): void {
    this.photoMode.toggleStamp();
  }

  /** 循环切换山城车载电台频道并弹出切台浮条 */
  public cycleRadioStation(): void {
    this.radioStationIndex = (this.radioStationIndex + 1) % RADIO_STATIONS.length;
    this.radioToastSeq += 1;
    this.worldSim.spatialAudio.setRadioStationIndex(this.radioStationIndex);
  }

  /** 启动指定渝中极速限时挑战赛道：自动将载具精准摆正于起点机动车道并切入驾驶态倒计时 */
  public startRaceCourse(courseId: RaceCourseSpec['id']): void {
    const pose = this.worldSim.timeTrial.startCourse(courseId);
    if (!pose) {
      return;
    }
    this.placeVehicleForRaceStart(pose);
  }

  public abortRaceCourse(): void {
    this.worldSim.timeTrial.abort();
  }

  private placeVehicleForRaceStart(pose: { x: number; y: number; z: number; yaw: number }): void {
    if (this.photoMode.isActive()) {
      this.togglePhotoMode();
    }
    this.setTacticalMenuOpen(false);
    this.boarding.cancelImmediate();
    this.activeTransitLineIndex = -1;
    this.mode = LocomotionMode.Driving;

    const plan = computeRaceStartPlan(pose, (x, z) =>
      this.worldScene.sampleVisualGroundSurface(x, z),
    );
    this.physics.teleportEntities(
      plan.startPosition,
      plan.startPosition,
      plan.yaw,
      true,
      plan.yaw,
    );
    this.worldScene.repairHeroVehicle();
    this.worldScene.resetVehicleEffects();
    this.vehicleFlippedSeconds = 0;
    this.interp.invalidate();
    this.input.setCameraYaw(plan.cameraYaw);
    this.input.setCameraPitch(plan.cameraPitch);
    this.cameraController.snapNextUpdate();
  }

  /** 车库循环切换下一款重庆可驾驶特色载具 */
  public cycleHeroVehicle(): void {
    const nextSpec = getNextVehicleSpec(this.worldScene.getActiveVehicleSpec().id);
    void this.selectHeroVehicle(nextSpec.id);
  }

  /** 热切换至指定型号的可驾驶载具，原地重构物理底盘与外观并平滑续接视角 */
  public async selectHeroVehicle(vehicleId: DrivableVehicleId): Promise<void> {
    if (this.switchingVehicle) {
      return;
    }
    const current = this.worldScene.getActiveVehicleSpec();
    if (current.id === vehicleId) {
      return;
    }
    this.switchingVehicle = true;
    try {
      const nextSpec = getVehicleSpec(vehicleId);
      this.boarding.cancelImmediate();
      await this.worldScene.switchHeroVehicle(nextSpec, this.assetLoader);
      this.physics.reconfigureVehicle(nextSpec);
      if (this.mode === LocomotionMode.OnFoot) {
        const charPos = this.interp.currCharPos;
        const vehPos = this.interp.currVehPos;
        const camPos = this.cameraController.camera.position;
        const halfLen = nextSpec.colliderHalfExtents[2];
        const minCharDist = halfLen + (halfLen > 3.5 ? 3.2 : 2.6);
        const minCamDist = halfLen + 2.5;
        const charDx = vehPos.x - charPos.x;
        const charDz = vehPos.z - charPos.z;
        const distToChar = Math.hypot(charDx, charDz);
        const distToCam = Math.hypot(vehPos.x - camPos.x, vehPos.z - camPos.z);

        const camYaw = this.input.getCameraYaw();
        const camFwdX = -Math.sin(camYaw);
        const camFwdZ = -Math.cos(camYaw);
        const camRightX = Math.cos(camYaw);
        const camRightZ = -Math.sin(camYaw);

        const needsRelocate =
          distToChar < minCharDist ||
          distToCam < minCamDist ||
          halfLen > 3.5 ||
          (distToChar > 6.8 && distToChar < 14.0);

        // 换车时以主角当前坐标就近吸附同侧车道中线（minEscapeDist=0 防跨隔离带跳到对向桥面），并沿镜头前方定距放置确保直接 [F] 上车
        if (needsRelocate) {
          let dirX = distToChar > 0.25 ? charDx / distToChar : camFwdX;
          let dirZ = distToChar > 0.25 ? charDz / distToChar : camFwdZ;
          if (dirX * camFwdX + dirZ * camFwdZ < 0.2) {
            dirX = camFwdX * 0.94 + camRightX * 0.34;
            dirZ = camFwdZ * 0.94 + camRightZ * 0.34;
            const norm = Math.hypot(dirX, dirZ) || 1;
            dirX /= norm;
            dirZ /= norm;
          }

          let targetX = charPos.x + dirX * minCharDist;
          let targetZ = charPos.z + dirZ * minCharDist;
          let targetYaw = Math.atan2(this.vehicleForwardVec.x, this.vehicleForwardVec.z);

          const roadNav = this.worldSim.minimap.getRoadNavigator();
          const snapped = roadNav?.findNearestRoadPose(charPos.x, charPos.y, charPos.z, true, 0);
          if (snapped && Math.hypot(snapped.x - charPos.x, snapped.z - charPos.z) <= 6.8) {
            const laneSin = Math.sin(snapped.yaw);
            const laneCos = Math.cos(snapped.yaw);
            // 单行道强制保持合法通行朝向，仅双向道路跟随镜头前后对齐
            const alignSign =
              snapped.onewayDir !== 0
                ? 1
                : laneSin * camFwdX + laneCos * camFwdZ >= 0
                  ? 1
                  : -1;
            const fwdLaneX = laneSin * alignSign;
            const fwdLaneZ = laneCos * alignSign;
            targetYaw = alignSign >= 0 ? snapped.yaw : snapped.yaw + Math.PI;

            const latX = charPos.x - snapped.x;
            const latZ = charPos.z - snapped.z;
            const charAlong = latX * fwdLaneX + latZ * fwdLaneZ;
            targetX = snapped.x + fwdLaneX * (charAlong + minCharDist);
            targetZ = snapped.z + fwdLaneZ * (charAlong + minCharDist);
          }

          const ground = this.worldScene.sampleVisualGroundSurface(targetX, targetZ);
          const safeY = ground ? Math.max(charPos.y - 0.85, ground.y) : vehPos.y;
          this.rescueTargetPos.set(targetX, safeY, targetZ);
          this.physics.rescueVehicleToPose(this.rescueTargetPos, targetYaw, false);
        }
      }
      this.vehicleSwitchToastSeq += 1;
      this.interp.invalidate();
      this.cameraController.snapNextUpdate();
    } finally {
      this.switchingVehicle = false;
    }
  }

  /** 开关 [Tab] 山城战术导览与系统菜单 */
  public setTacticalMenuOpen(open: boolean): void {
    this.menuOpen = open;
    this.input.setMenuOpen(open);
  }

  public toggleTacticalMenu(): void {
    this.setTacticalMenuOpen(!this.menuOpen);
  }

  /** 按索引瞬移主角与载具至精雕核心地标巡礼机位（主角面朝地标，相机位于背后顺向构图） */
  public jumpToLandmark(index: number): void {
    const viewpoints = this.worldScene.getViewpoints();
    if (index < 0 || index >= viewpoints.length) {
      return;
    }
    const vp = viewpoints[index];
    this.boarding.cancelImmediate();
    this.activeTransitLineIndex = -1;
    this.mode = LocomotionMode.OnFoot;
    this.setTacticalMenuOpen(false);
    const plan = computeLandmarkTeleportPlan(
      vp,
      this.worldScene.getActiveVehicleSpec(),
      (x, z) => this.worldScene.sampleVisualGroundSurface(x, z),
    );
    this.physics.teleportEntities(
      plan.charPosition,
      plan.vehiclePosition,
      plan.charYaw,
      false,
      plan.vehicleYaw,
    );
    this.worldScene.resetVehicleEffects();
    this.interp.invalidate();
    this.input.setCameraYaw(plan.cameraYaw);
    this.input.setCameraPitch(plan.cameraPitch);
    this.cameraController.snapNextUpdate();
  }

  /** 循环切换重庆立体公共交通观景模式（漫游 -> 2号线穿楼单轨 -> 6号线千厮门 -> 长江索道飞渡 -> 两江夜游渡轮 -> 漫游） */
  public cycleTransitRide(): void {
    const totalRides = this.worldSim.transit.getLineCount() + 2;
    if (totalRides === 0) {
      return;
    }
    if (this.mode !== LocomotionMode.Transit) {
      this.boarding.cancelImmediate();
      if (this.mode === LocomotionMode.Driving) {
        const leftBlocked = this.physics.isVehicleSideBlocked(1);
        const rightBlocked = this.physics.isVehicleSideBlocked(-1);
        const exitSide: 1 | -1 | 0 = leftBlocked ? (rightBlocked ? 0 : -1) : 1;
        this.physics.setDrivingMode(false, exitSide);
      }
      this.activeTransitLineIndex = 0;
      this.mode = LocomotionMode.Transit;
    } else if (this.activeTransitLineIndex + 1 < totalRides) {
      this.activeTransitLineIndex += 1;
    } else {
      this.activeTransitLineIndex = -1;
      this.mode = LocomotionMode.OnFoot;
      this.interp.invalidate();
      this.cameraController.snapNextUpdate();
      return;
    }

    const view = this.resolveActiveTransitRideView();
    if (view) {
      const angles = computeTransitCameraAngles(view.lineId, view.forward);
      this.input.setCameraYaw(angles.yaw);
      this.input.setCameraPitch(angles.pitch);
    }
  }

  private resolveActiveTransitRideView() {
    const railCount = this.worldSim.transit.getLineCount();
    if (this.activeTransitLineIndex < 0) {
      return null;
    }
    if (this.activeTransitLineIndex < railCount) {
      return this.worldSim.transit.getRideView(this.activeTransitLineIndex);
    }
    if (this.activeTransitLineIndex === railCount) {
      return this.worldScene.getCablewayRideView();
    }
    return this.worldScene.getFerryRideView();
  }

  /** 绑定或解绑左下角 GTA 立体小地图 Canvas 元素，由渲染主循环 60/120 FPS 直接驱动 */
  public attachMinimapCanvas(canvas: HTMLCanvasElement | null): void {
    this.worldSim.minimap.attachCanvas(canvas);
  }

  /** 切换左下角 3D 雷达近距街区与渝中半岛全景模式 */
  public toggleRadarZoom(): void {
    this.worldSim.minimap.toggleZoomMode();
  }

  /** 将指定核心地标设为立体路网 GPS 导航终点并关闭战术菜单，方便玩家即刻驾车/漫游出发 */
  public routeToLandmark(index: number): void {
    const viewpoints = this.worldScene.getViewpoints();
    if (index < 0 || index >= viewpoints.length) {
      return;
    }
    const vp = viewpoints[index];
    this.worldSim.minimap.setWaypoint(
      vp.x,
      vp.y,
      vp.z,
      vp.label,
      this.mode === LocomotionMode.Driving,
    );
    this.setTacticalMenuOpen(false);
  }

  /** 根据小地图画布点击像素位置建立三维路网 GPS 导航 */
  public setWaypointFromRadarClick(offsetX: number, offsetY: number): void {
    this.worldSim.minimap.setWaypointFromCanvasClick(
      offsetX,
      offsetY,
      this.mode === LocomotionMode.Driving,
    );
  }

  public clearRadarWaypoint(): void {
    this.worldSim.minimap.clearWaypoint();
  }

  public dispose(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.onResizeBound);
    this.input.dispose();
    this.worldSim.dispose();
    this.postProcess?.dispose();
    this.worldScene.dispose();
    this.assetLoader.dispose();
    this.physics.dispose();
    this.renderer.dispose();
  }

  private handleResize(): void {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.cameraController.resize(width / height);
    this.renderer.setSize(width, height);
  }

  private loop(nowMs: number): void {
    if (!this.running) {
      return;
    }
    this.rafId = requestAnimationFrame((nextMs) => this.loop(nextMs));

    const rawDt = (nowMs - this.lastFrameTimeMs) / 1000;
    this.lastFrameTimeMs = nowMs;
    const frameDt = Math.min(0.1, Math.max(0.0005, rawDt));

    const instantFps = 1 / frameDt;
    this.smoothedFps = THREE.MathUtils.lerp(this.smoothedFps, instantFps, 0.08);
    this.elapsedSeconds += frameDt;

    const cmd = this.input.sampleCommand();
    dispatchFrameHotkeys(this.input, this.hotkeyHandlers);

    this.physicsAccumulator += frameDt;
    let characterState = this.physics.updateCharacter(
      0,
      cmd,
      this.mode === LocomotionMode.OnFoot,
    );
    let vehicleState = this.physics.updateVehicle(
      0,
      cmd,
      this.mode === LocomotionMode.Driving,
    );

    this.interp.primeIfNeeded(characterState, vehicleState);

    const focusForLod =
      this.mode === LocomotionMode.Driving ? vehicleState.position : characterState.position;
    const hornActive =
      this.mode === LocomotionMode.Driving &&
      !this.photoMode.isActive() &&
      !this.boarding.isActive() &&
      this.input.isHornDown();
    this.vehicleForwardVec.set(0, 0, 1).applyQuaternion(this.interp.currVehQuat);
    const cameraForwardVec = this.cameraController.camera.getWorldDirection(
      this.cameraForwardScratch,
    );
    this.worldSim.stepCityAgents(
      {
        dt: frameDt,
        focusPos: focusForLod,
        cameraForward: cameraForwardVec,
        playerPos: this.interp.currCharPos,
        vehiclePos: this.interp.currVehPos,
        vehicleForward: this.vehicleForwardVec,
        vehicleSpeedKmh: vehicleState.speedKmh,
        rainIntensity: this.worldScene.getRainIntensity(),
        hornActive,
        isOnFoot: this.mode === LocomotionMode.OnFoot,
      },
      this.physics,
    );

    const activeVehicleSpec = this.worldScene.getActiveVehicleSpec();
    const interactRadius = Math.max(
      EngineApp.VEHICLE_INTERACT_RADIUS,
      activeVehicleSpec.colliderHalfExtents[2] + 4.8,
    );
    const distToVehicle = characterState.position.distanceTo(vehicleState.position);
    const canToggleVehicle =
      this.mode === LocomotionMode.Driving ||
      (this.mode === LocomotionMode.OnFoot && distToVehicle <= interactRadius);

    if (cmd.interactPressed) {
      if (this.mode === LocomotionMode.Transit) {
        this.activeTransitLineIndex = -1;
        this.mode = LocomotionMode.OnFoot;
        this.interp.invalidate();
        this.cameraController.snapNextUpdate();
      } else if (canToggleVehicle && !this.boarding.isActive()) {
        if (this.mode === LocomotionMode.OnFoot) {
          this.boarding.startEnter(
            this.interp.renderCharPos,
            this.interp.currCharYaw,
            this.interp.renderVehPos,
            this.interp.renderVehQuat,
            this.boardingCallbacks,
          );
        } else if (vehicleState.speedKmh < 30 || this.physics.getVehicleUpY() < 0.65) {
          const leftBlocked = this.physics.isVehicleSideBlocked(1);
          const rightBlocked = this.physics.isVehicleSideBlocked(-1);
          if (leftBlocked && rightBlocked) {
            // 双侧均贴靠护栏或墙体时直接安全顶出至车顶后方，杜绝被困车内无法下车
            this.mode = LocomotionMode.OnFoot;
            const safeExit =
              this.physics.setDrivingMode(false, 0, vehicleState.yaw) ??
              this.interp.renderVehPos.clone().add(new THREE.Vector3(0, 2.35, 0));
            this.interp.snapCharacter(safeExit, vehicleState.yaw);
          } else {
            this.boarding.startExit(
              this.interp.renderVehPos,
              leftBlocked,
              this.boardingCallbacks,
            );
          }
        }
      }
    }

    const boardingLocked =
      this.boarding.isBlockingInput() ||
      this.photoMode.isActive() ||
      this.worldSim.timeTrial.isInputLocked();
    const effectiveCmd = boardingLocked
      ? {
          ...cmd,
          forward: 0,
          right: 0,
          sprint: false,
          jumpOrHandbrake: this.mode === LocomotionMode.Driving,
          interactPressed: false,
        }
      : cmd;

    this.physics.setRoadWetness(this.worldScene.getWetness());
    this.physics.setVehiclePowerMultiplier(this.worldScene.getVehiclePowerMultiplier());

    while (this.physicsAccumulator >= EngineApp.FIXED_PHYSICS_DT) {
      this.interp.capturePreStep();

      characterState = this.physics.updateCharacter(
        EngineApp.FIXED_PHYSICS_DT,
        effectiveCmd,
        this.mode === LocomotionMode.OnFoot && !boardingLocked,
      );
      vehicleState = this.physics.updateVehicle(
        EngineApp.FIXED_PHYSICS_DT,
        effectiveCmd,
        this.mode === LocomotionMode.Driving && !boardingLocked,
      );
      this.physics.step(EngineApp.FIXED_PHYSICS_DT);

      this.interp.capturePostStep(characterState, vehicleState);
      this.physicsAccumulator -= EngineApp.FIXED_PHYSICS_DT;
    }

    const impactCount = this.physics.drainVehicleImpacts(this.impactEventBuffer);
    for (let i = 0; i < impactCount; i += 1) {
      const ev = this.impactEventBuffer[i];
      this.worldScene.applyVehicleImpact(ev);
      this.cameraController.addImpactShake(ev.intensity);
      this.worldSim.spatialAudio.triggerVehicleImpact(ev.intensity, ev.worldPoint);
    }

    this.interp.primeIfNeeded(characterState, vehicleState);
    this.interp.interpolate(this.physicsAccumulator / EngineApp.FIXED_PHYSICS_DT);

    const isDriving = this.mode === LocomotionMode.Driving;
    const isTransit = this.mode === LocomotionMode.Transit;
    const rideView = isTransit ? this.resolveActiveTransitRideView() : null;
    if (rideView) {
      // 轨道列车/索道/渡轮在端点 180° 折返时自动顺转相机偏航角，始终锁定领航车头不拍空轨
      if (
        this.lastTransitLineId === rideView.lineId &&
        this.lastTransitFwd.dot(rideView.forward) < -0.5
      ) {
        const flippedAngles = computeTransitCameraAngles(rideView.lineId, rideView.forward);
        this.input.setCameraYaw(flippedAngles.yaw);
        this.input.setCameraPitch(flippedAngles.pitch);
        this.cameraController.snapNextUpdate();
      }
      this.lastTransitLineId = rideView.lineId;
      this.lastTransitFwd.copy(rideView.forward);
    } else {
      this.lastTransitLineId = '';
    }

    const boardingOut = this.boarding.update(
      frameDt,
      isDriving,
      this.interp.renderCharPos,
      this.interp.renderCharYaw,
      this.interp.renderVehPos,
      this.interp.renderVehQuat,
      vehicleState.yaw,
      activeVehicleSpec.exitSideOffsetMeters,
      this.boardingCallbacks,
    );

    const activePosition = rideView
      ? rideView.position
      : boardingOut.phase !== 'idle'
        ? boardingOut.cameraFocusPos
        : isDriving
          ? this.interp.renderVehPos
          : this.interp.renderCharPos;
    const activeYaw = rideView
      ? Math.atan2(rideView.forward.x, rideView.forward.z)
      : isDriving
        ? vehicleState.yaw
        : boardingOut.overrideCharacter
          ? boardingOut.charYaw
          : this.interp.renderCharYaw;
    const activeSpeedKmh = rideView
      ? rideView.speedKmh
      : isDriving
        ? vehicleState.speedKmh
        : characterState.speedKmh;

    this.latestOutboundPacket = recordEcsAndEncodePacket(
      this.ecs,
      this.mode,
      this.interp.renderCharPos,
      this.interp.renderCharYaw,
      characterState.speedKmh,
      this.interp.renderVehPos,
      vehicleState.yaw,
      vehicleState.speedKmh,
      activePosition,
      activeYaw,
      activeSpeedKmh,
    );

    this.worldSim.chunkStreamer.updateFocusPosition(activePosition.x, activePosition.z);

    const charVisPos = boardingOut.overrideCharacter
      ? boardingOut.charPos
      : this.interp.renderCharPos;
    const charGround =
      !isTransit && boardingOut.charVisible
        ? this.worldScene.sampleVisualGroundSurface(charVisPos.x, charVisPos.z, charVisPos.y)
        : null;

    this.worldScene.syncCharacter({
      dt: frameDt,
      position: charVisPos,
      yaw: boardingOut.overrideCharacter ? boardingOut.charYaw : this.interp.renderCharYaw,
      speedKmh: boardingOut.overrideCharacter ? boardingOut.charSpeedKmh : characterState.speedKmh,
      isGrounded: boardingOut.overrideCharacter ? true : characterState.isGrounded,
      isJumpingUp: boardingOut.overrideCharacter ? false : characterState.isJumpingUp,
      sprinting: boardingOut.overrideCharacter ? false : cmd.sprint,
      visible: isTransit ? false : boardingOut.charVisible,
      groundNormal: charGround
        ? { x: charGround.normalX, y: charGround.normalY, z: charGround.normalZ }
        : undefined,
    });
    if (this.mode === LocomotionMode.OnFoot && !boardingOut.overrideCharacter) {
      const stepCount = this.worldScene.drainCharacterFootsteps(this.footstepEventBuffer);
      if (stepCount > 0) {
        this.footWorldPos.set(
          this.interp.renderCharPos.x,
          this.interp.renderCharPos.y - 0.9,
          this.interp.renderCharPos.z,
        );
        this.worldSim.emitFootsteps(
          this.footstepEventBuffer,
          stepCount,
          this.footWorldPos,
          characterState.groundColliderHandle,
          characterState.speedKmh,
        );
      }
    }
    this.worldScene.syncVehicle({
      dt: frameDt,
      position: this.interp.renderVehPos,
      quaternion: this.interp.renderVehQuat,
      wheels: vehicleState.wheels,
      speedKmh: vehicleState.speedKmh,
      forwardSpeedMs: vehicleState.forwardSpeedMs,
      lateralSlipMs: vehicleState.lateralSlipMs,
      steering: vehicleState.steering,
      isBraking: vehicleState.isBraking,
      isHandbraking: vehicleState.isHandbraking,
      isDusk: this.worldScene.getLightingPreset() === 'dusk',
      headlightsOn: this.headlightsOn,
      occupied: isDriving || boardingOut.phase === 'entering_seat',
      doorLeftTarget: boardingOut.doorLeftTarget,
      doorRightTarget: boardingOut.doorRightTarget,
      cameraQuaternion: this.cameraController.camera.quaternion,
    });
    this.worldScene.updateAtmosphereAndShadowFocus(
      this.scene,
      this.elapsedSeconds,
      frameDt,
      this.cameraController.camera.position,
      activePosition,
      (x, z) => this.worldSim.minimap.sampleTerrainHeight(x, z),
      isTransit,
    );
    const upY = this.physics.getVehicleUpY();
    if (upY < 0.48 && vehicleState.speedKmh < 8) {
      this.vehicleFlippedSeconds = Math.min(5, this.vehicleFlippedSeconds + frameDt);
    } else {
      this.vehicleFlippedSeconds = 0;
    }

    this.worldSim.timeTrial.update(
      frameDt,
      this.elapsedSeconds,
      this.interp.renderVehPos,
      vehicleState.speedKmh,
      this.worldSim.timeTrialCallbacks,
    );

    const navRoute = this.worldSim.minimap.getNavRouteSnapshot();
    this.worldSim.gpsGuide?.update(
      this.elapsedSeconds,
      this.worldSim.timeTrial.isActive() || this.photoMode.isActive() || !navRoute.reachable
        ? null
        : navRoute.target,
    );

    if (this.photoMode.isActive()) {
      const photoAxis = this.input.samplePhotoAxis();
      this.photoMode.update(
        frameDt,
        this.cameraController.camera,
        {
          forward: cmd.forward,
          right: cmd.right,
          up: photoAxis.up,
          sprint: cmd.sprint,
          yaw: this.input.getCameraYaw(),
          pitch: this.input.getCameraPitch(),
          wheelDelta: photoAxis.wheelDelta,
        },
        (x, z) => {
          const hit = this.worldScene.sampleVisualGroundSurface(x, z);
          return hit ? hit.y : this.worldSim.minimap.sampleTerrainHeight(x, z);
        },
        this.worldScene.occluders,
      );
    } else {
      this.photoMode.update(
        frameDt,
        this.cameraController.camera,
        { forward: 0, right: 0, up: 0, sprint: false, yaw: 0, pitch: 0, wheelDelta: 0 },
        (x, z) => this.worldSim.minimap.sampleTerrainHeight(x, z),
      );
      this.cameraController.update({
        dt: frameDt,
        targetPosition: activePosition,
        yaw: this.input.getCameraYaw(),
        pitch: this.input.getCameraPitch(),
        isDriving,
        driveBlend: boardingOut.cameraDriveBlend,
        isTransit,
        speedKmh: activeSpeedKmh,
        vehicleArmExtra: activeVehicleSpec.cameraArmExtra,
        vehicleHeightOffset: activeVehicleSpec.cameraHeightOffset,
        occluders: isTransit ? [] : this.worldScene.occluders,
      });
    }

    this.worldSim.syncSpatialAudio({
      dt: frameDt,
      camera: this.cameraController.camera,
      activePosition,
      activeSpeedKmh,
      renderVehPos: this.interp.renderVehPos,
      vehicleState,
      activeVehicleSpec,
      distToVehicle,
      isDriving,
      isTransit,
      hornActive,
      worldScene: this.worldScene,
    });

    const renderCamera = this.cameraController.camera;
    if (renderCamera.coordinateSystem !== this.renderer.coordinateSystem) {
      renderCamera.coordinateSystem = this.renderer.coordinateSystem;
      renderCamera.updateProjectionMatrix();
    }
    renderCamera.updateMatrixWorld();
    this.worldScene.updateStaticInstanceCulling(renderCamera);

    this.postProcess.render();

    if (this.pendingPhotoCapture) {
      this.pendingPhotoCapture = false;
      this.worldSim.spatialAudio.triggerPhotoShutter();
      const { newlyUnlocked } = this.photoMode.capturePhoto(
        this.renderer.domElement,
        this.lastElevationMeters,
        this.lastDistrictName,
      );
      if (newlyUnlocked) {
        this.worldSim.spatialAudio.triggerRaceCheckpoint(true);
      }
    }

    this.worldSim.renderMinimapFrame({
      dt: frameDt,
      elapsedSeconds: this.elapsedSeconds,
      activePosition,
      activeYaw,
      cameraYaw: this.input.getCameraYaw(),
      activeSpeedKmh,
      isDrivingOrTransit: isDriving || isTransit,
      vehicleState,
      worldScene: this.worldScene,
    });

    this.hudEmitAccumulator += frameDt;
    if (this.hudEmitAccumulator >= 1 / 12) {
      this.hudEmitAccumulator = 0;
      const districtName = this.worldScene.resolveDistrictName(
        activePosition.x,
        activePosition.z,
      );
      this.lastDistrictName = districtName;
      this.lastElevationMeters = this.elevationDatum + activePosition.y;
      const distToHeroVehicle = characterState.position.distanceTo(vehicleState.position);

      const transitKind = !rideView
        ? ''
        : rideView.lineId === 'yangtze_cableway'
          ? 'cableway'
          : rideView.lineId.startsWith('ferry_')
            ? 'ferry'
            : 'rail';

      this.onHudUpdate(
        buildHudSnapshot({
          backend: this.backendType,
          smoothedFps: this.smoothedFps,
          mode: this.mode,
          lightingPreset: this.worldScene.getLightingPreset(),
          elevationMeters: this.lastElevationMeters,
          activePosition,
          activeSpeedKmh,
          vehicleForwardSpeedMs: vehicleState.forwardSpeedMs,
          boardingActive: this.boarding.isActive(),
          distToHeroVehicle,
          interactRadius,
          pointerLocked: this.input.isPointerLocked(),
          districtName,
          activeChunks: this.worldSim.chunkStreamer.getActiveChunkCount(),
          viewpoints: this.worldScene.getViewpoints(),
          radarZoomMode: this.worldSim.minimap.getZoomMode(),
          radarNav: this.worldSim.minimap.getNavSummary(),
          transitRideLabel: rideView ? `${rideView.lineName} · ${rideView.statusText}` : '',
          transitKind,
          characterAnimState: this.worldScene.getCharacterAnimState(),
          headlightsOn: this.headlightsOn,
          menuOpen: this.menuOpen,
          audioMuted: this.worldSim.spatialAudio.isMuted(),
          audioUnlocked: this.worldSim.spatialAudio.isUnlocked(),
          showTelemetry: this.showTelemetry,
          weatherPreset: this.worldScene.getWeatherPreset(),
          activeVehicleSpec,
          vehicleSwitchToastSeq: this.vehicleSwitchToastSeq,
          vehicleIntegrity: this.worldScene.getVehicleIntegrity(),
          vehicleFlipped: this.vehicleFlippedSeconds >= 1.0,
          hornActive,
          photoMode: this.photoMode.getSnapshot(),
          timeTrial: this.worldSim.timeTrial.getSnapshot(),
          radioStationIndex: this.radioStationIndex,
          radioToastSeq: this.radioToastSeq,
        }),
      );
    }
  }
}
