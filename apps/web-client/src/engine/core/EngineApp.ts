import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { encodeTransformPacket, LocomotionMode } from '@chongqing/protocol';
import { RADIO_STATIONS } from '@/engine/audio/CarRadioSynth';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import { SpatialAudioEngine } from '@/engine/audio/SpatialAudioEngine';
import { ThirdPersonCamera } from '@/engine/camera/ThirdPersonCamera';
import { AssetLoader } from '@/engine/core/AssetLoader';
import {
  createGameEcsRegistry,
  MotionComponent,
  TransformComponent,
  type GameEcsRegistry,
} from '@/engine/ecs/WorldEcs';
import {
  BoardingController,
  type BoardingCallbacks,
} from '@/engine/entities/boarding/BoardingController';
import {
  DRIVABLE_VEHICLES,
  getNextVehicleSpec,
  getVehicleSpec,
  type DrivableVehicleId,
} from '@/engine/entities/vehicle/VehicleCatalog';
import type { VehicleImpactEvent } from '@/engine/entities/vehicle/VehicleDamageSystem';
import type { PhotoFilterId } from '@/engine/gameplay/photo/PhotoCatalog';
import { PhotoModeController } from '@/engine/gameplay/photo/PhotoModeController';
import type { RaceCourseSpec } from '@/engine/gameplay/race/RaceCourseCatalog';
import { TimeTrialManager, type TimeTrialCallbacks } from '@/engine/gameplay/race/TimeTrialManager';
import { MinimapRenderer } from '@/engine/minimap/MinimapRenderer';
import { NavMeshManager } from '@/engine/navigation/NavMeshManager';
import { CityPedestrianSystem } from '@/engine/pedestrians/CityPedestrianSystem';
import { GroundSurfaceClassifier } from '@/engine/physics/GroundSurfaceClassifier';
import { PhysicsWorld } from '@/engine/physics/PhysicsWorld';
import { CityTrafficSystem } from '@/engine/traffic/CityTrafficSystem';
import { TrafficSignalSystem } from '@/engine/traffic/signals/TrafficSignalSystem';
import { TransitSystem } from '@/engine/traffic/TransitSystem';
import { PostProcessPipeline } from '@/engine/world/atmosphere/PostProcessPipeline';
import { ChunkStreamer } from '@/engine/world/ChunkStreamer';
import { GpsBeaconGuide } from '@/engine/world/props/GpsBeaconGuide';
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
  private readonly groundSurface = new GroundSurfaceClassifier();
  private readonly navMesh = new NavMeshManager();
  private readonly minimap = new MinimapRenderer();
  private readonly transit = new TransitSystem();
  private readonly traffic = new CityTrafficSystem();
  private readonly trafficSignals = new TrafficSignalSystem();
  private readonly pedestrians = new CityPedestrianSystem();
  private readonly chunkStreamer = new ChunkStreamer(256, 1);
  private readonly worldScene = new YuzhongWorldScene();
  private readonly spatialAudio = new SpatialAudioEngine();
  private readonly boarding = new BoardingController();
  private readonly photoMode = new PhotoModeController();
  private readonly timeTrial = new TimeTrialManager();
  private readonly ecs: GameEcsRegistry = createGameEcsRegistry();

  private cameraController!: ThirdPersonCamera;
  private postProcess!: PostProcessPipeline;
  private gpsGuide: GpsBeaconGuide | null = null;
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

  // 固定物理帧（60Hz）与高刷渲染帧（90/120/144Hz）间的双缓冲插值状态，消除高刷屏步行与相机微卡顿
  private readonly prevCharPos = new THREE.Vector3();
  private readonly currCharPos = new THREE.Vector3();
  private prevCharYaw = 0;
  private currCharYaw = 0;
  private readonly renderCharPos = new THREE.Vector3();

  private readonly prevVehPos = new THREE.Vector3();
  private readonly currVehPos = new THREE.Vector3();
  private readonly prevVehQuat = new THREE.Quaternion();
  private readonly currVehQuat = new THREE.Quaternion();
  private readonly renderVehPos = new THREE.Vector3();
  private readonly renderVehQuat = new THREE.Quaternion();
  private readonly vehicleForwardVec = new THREE.Vector3(0, 0, 1);
  private readonly cameraForwardScratch = new THREE.Vector3(0, 0, 1);
  private readonly footWorldPos = new THREE.Vector3();
  private readonly doorSfxPos = new THREE.Vector3();
  private readonly footstepEventBuffer: FootstepEventKind[] = [];
  private readonly impactEventBuffer: VehicleImpactEvent[] = [];
  private readonly rescueTargetPos = new THREE.Vector3();
  private switchingVehicle = false;
  private interpolationPrimed = false;
  private radioStationIndex = 0;
  private radioToastSeq = 0;
  private vehicleFlippedSeconds = 0;
  private pendingPhotoCapture = false;
  private lastDistrictName = '重庆 · 渝中半岛风貌区';
  private lastElevationMeters = 242;
  private readonly timeTrialCallbacks: TimeTrialCallbacks = {
    onCountdownBeep: (isGo) => {
      this.spatialAudio.triggerRaceCountdown(isGo);
    },
    onCheckpointPass: (isFinish) => {
      this.spatialAudio.triggerRaceCheckpoint(isFinish);
    },
  };
  private readonly boardingCallbacks: BoardingCallbacks = {
    onDoorSound: (action, side) => {
      this.worldScene.getVehicleDoorWorldPosition(side, this.doorSfxPos);
      this.spatialAudio.triggerVehicleDoor(action, this.doorSfxPos);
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
      // 下车交接当帧同步双缓冲坐标，彻底消除 1 帧闪回旧停车位导致的镜头与角色跳变
      this.prevCharPos.copy(committedPos);
      this.currCharPos.copy(committedPos);
      this.renderCharPos.copy(committedPos);
      this.prevCharYaw = yaw;
      this.currCharYaw = yaw;
    },
  };

  /** 物理仿真固定步长（60Hz），确保上下坡悬挂与跨步计算在不同刷新率屏幕下表现一致 */
  private static readonly FIXED_PHYSICS_DT = 1 / 60;
  /** 允许按 F 键触发开关车门的最大交互距离（米） */
  private static readonly VEHICLE_INTERACT_RADIUS = 5.5;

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

    await Promise.all([
      this.physics.initialize(charSpawn, vehSpawn, meta.spawn.yaw),
      this.navMesh.initialize(),
      this.minimap.loadPack(),
      this.transit.load(this.scene, this.assetLoader),
    ]);

    const roadSegments = this.minimap.getRoads();
    this.groundSurface.indexRoads(roadSegments);
    this.worldScene.buildRoadMarkings(this.scene, roadSegments);
    const radarPack = this.minimap.getRadarPack();
    const streetObstacles = radarPack
      ? this.worldScene.buildStreetLifeAndSignage(this.scene, radarPack, (x, z) =>
          this.minimap.sampleTerrainHeight(x, z),
        )
      : null;
    await this.traffic.initialize(this.scene, roadSegments, this.assetLoader);
    this.trafficSignals.build(
      this.scene,
      roadSegments,
      this.traffic.getLaneDescriptors(),
      this.worldScene.getViewpoints(),
      (x, z) => this.minimap.sampleTerrainHeight(x, z),
      this.worldScene.getBaseWaterY(),
      this.worldScene.getLightingPreset(),
      radarPack?.buildings ?? [],
    );
    this.traffic.setSignalQuery(this.trafficSignals);
    if (radarPack) {
      await this.pedestrians.initialize(
        this.scene,
        radarPack,
        this.worldScene.getViewpoints(),
        (x, z) => this.minimap.sampleTerrainHeight(x, z),
        this.assetLoader,
        this.trafficSignals,
        streetObstacles
          ? {
              copingSegments: streetObstacles.copingSegments,
              furnitureLayout: streetObstacles.furnitureLayout,
              signalPoles: this.trafficSignals.getPolePlacements(),
              streetPropObstacles: streetObstacles.streetPropObstacles,
            }
          : undefined,
        (x, z) => this.worldScene.sampleVisualGroundSurface(x, z),
      );
    }
    this.transit.applyLightingPreset(this.worldScene.getLightingPreset());
    this.traffic.applyLightingPreset(this.worldScene.getLightingPreset());
    this.gpsGuide = new GpsBeaconGuide(this.scene);
    const roadNav = this.minimap.getRoadNavigator();
    if (roadNav) {
      this.timeTrial.initialize(this.scene, roadNav);
    }
    this.worldScene.bindPhysics(this.physics, (handle, meshName) => {
      this.groundSurface.registerColliderMesh(handle, meshName);
    });
    this.navMesh.buildFromWalkableMeshes(this.worldScene.roadColliderMeshes);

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
      this.worldScene.getLightingPreset() === 'dusk' ? 1.06 : 1.04;
    this.input = new InputController(this.renderer.domElement);
    this.input.setCameraYaw(meta.spawn.yaw + Math.PI);

    // 初始默认规划前往洪崖洞 11 层吊脚楼的立体路网导航引导线
    this.minimap.primePlayerPosition(charSpawn.x, charSpawn.y, charSpawn.z);
    const defaultVp = this.worldScene.getViewpoints()[0];
    if (defaultVp) {
      this.minimap.setWaypoint(defaultVp.x, defaultVp.y, defaultVp.z, defaultVp.label, false);
    }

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
    this.transit.applyLightingPreset(next);
    this.traffic.applyLightingPreset(next);
    this.trafficSignals.applyLightingPreset(next);
    this.renderer.toneMappingExposure = next === 'dusk' ? 1.06 : 1.04;
    this.headlightsOn = next === 'dusk';
  }

  /** 独立开关主角山城超跑双聚光远光大灯 */
  public toggleHeadlights(): void {
    this.headlightsOn = !this.headlightsOn;
  }

  /** 一键静音或恢复 Web Audio 3D 空间环境音效 */
  public toggleAudioMuted(): void {
    this.spatialAudio.toggleMuted();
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

  /** 一键扶正侧翻载具并脱困复位至最近平坦可行驶车道中心（严格对齐车道前进方向） */
  public rescueHeroVehicle(): void {
    if (this.mode === LocomotionMode.Transit) {
      return;
    }
    this.boarding.cancelImmediate();
    const isDriving = this.mode === LocomotionMode.Driving;
    const roadNav = this.minimap.getRoadNavigator();
    const snapped = roadNav?.findNearestRoadPose(
      this.currVehPos.x,
      this.currVehPos.y,
      this.currVehPos.z,
      true,
    );
    if (snapped) {
      this.rescueTargetPos.set(snapped.x, snapped.y, snapped.z);
      this.physics.rescueVehicleToPose(this.rescueTargetPos, snapped.yaw, isDriving);
    } else {
      this.rescueTargetPos.copy(this.currVehPos);
      const yaw = Math.atan2(this.vehicleForwardVec.x, this.vehicleForwardVec.z);
      this.physics.rescueVehicleToPose(this.rescueTargetPos, yaw, isDriving);
    }
    this.worldScene.resetVehicleEffects();
    this.vehicleFlippedSeconds = 0;
    this.interpolationPrimed = false;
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
        this.mode === LocomotionMode.Driving ? this.renderVehPos : this.renderCharPos;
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
    this.spatialAudio.setRadioStationIndex(this.radioStationIndex);
  }

  /** 启动指定渝中极速限时挑战赛道：自动将载具精准摆正于起点机动车道并切入驾驶态倒计时 */
  public startRaceCourse(courseId: RaceCourseSpec['id']): void {
    const pose = this.timeTrial.startCourse(courseId);
    if (!pose) {
      return;
    }
    this.placeVehicleForRaceStart(pose);
  }

  public abortRaceCourse(): void {
    this.timeTrial.abort();
  }

  private placeVehicleForRaceStart(pose: { x: number; y: number; z: number; yaw: number }): void {
    if (this.photoMode.isActive()) {
      this.togglePhotoMode();
    }
    this.setTacticalMenuOpen(false);
    this.boarding.cancelImmediate();
    this.activeTransitLineIndex = -1;
    this.mode = LocomotionMode.Driving;

    const ground = this.worldScene.sampleVisualGroundSurface(pose.x, pose.z);
    const safeY = ground ? Math.max(pose.y + 0.5, ground.y + 1.15) : pose.y + 1.1;
    const startVec = new THREE.Vector3(pose.x, safeY, pose.z);
    this.physics.teleportEntities(startVec, startVec, pose.yaw, true, pose.yaw);
    this.worldScene.resetVehicleEffects();
    this.vehicleFlippedSeconds = 0;
    this.interpolationPrimed = false;
    this.input.setCameraYaw(pose.yaw + Math.PI);
    this.input.setCameraPitch(0.14);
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
      this.interpolationPrimed = false;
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
    // vp.yaw 为相机偏航角，相机看向 (-sin(yaw), -cos(yaw))，故实体朝向取 vp.yaw + PI 即可面朝核心地标
    const facingLandmarkYaw = vp.yaw + Math.PI;
    // 长轴距车型（如 9.6m 山城公交）按半车长差值顺沿车位向量外推，防止车尾覆盖主角与相机臂
    const activeSpec = this.worldScene.getActiveVehicleSpec();
    const extraHalfLen = Math.max(0, activeSpec.colliderHalfExtents[2] - 2.24);
    let vx = vp.vehicleX;
    let vz = vp.vehicleZ;
    if (extraHalfLen > 0.1) {
      const dx = vp.vehicleX - vp.x;
      const dz = vp.vehicleZ - vp.z;
      const len = Math.hypot(dx, dz) || 1;
      const push = extraHalfLen + 1.4;
      vx += (dx / len) * push;
      vz += (dz / len) * push;
    }
    // 洪崖洞单幅滨江高架桥面较窄，载具按道路切向顺向停放避免起步擦碰两侧护栏
    const vehicleYaw =
      vp.id === 'hongyadong'
        ? Math.atan2(vp.vehicleX - vp.x, vp.vehicleZ - vp.z)
        : facingLandmarkYaw;
    // 坡道地标及长轴距外推车位按实时视觉地形抬升净空，防止载具或主角生成于地表下方
    const charGround = this.worldScene.sampleVisualGroundSurface(vp.x, vp.z);
    const vehGround = this.worldScene.sampleVisualGroundSurface(vx, vz);
    const safeCharY = charGround ? Math.max(vp.y, charGround.y + 1.15) : vp.y;
    const baseVehY = vp.vehicleY + (extraHalfLen > 0.5 ? 0.35 : 0);
    const safeVehY = vehGround ? Math.max(baseVehY, vehGround.y + 1.25) : baseVehY;
    this.physics.teleportEntities(
      new THREE.Vector3(vp.x, safeCharY, vp.z),
      new THREE.Vector3(vx, safeVehY, vz),
      facingLandmarkYaw,
      false,
      vehicleYaw,
    );
    this.worldScene.resetVehicleEffects();
    this.interpolationPrimed = false;
    this.input.setCameraYaw(vp.yaw);
    const pitchByLandmark: Record<string, number> = {
      hongyadong: -0.16,
      jiefangbei: -0.25,
      raffles: -0.12,
      qiansimen: -0.1,
      liziba_pierce: -0.26,
      yangtze_cableway: -0.06,
    };
    this.input.setCameraPitch(pitchByLandmark[vp.id] ?? 0.04);
  }

  /** 循环切换重庆立体公共交通观景模式（漫游 -> 2号线穿楼单轨 -> 6号线千厮门 -> 长江索道飞渡 -> 两江夜游渡轮 -> 漫游） */
  public cycleTransitRide(): void {
    const totalRides = this.transit.getLineCount() + 2;
    if (totalRides === 0) {
      return;
    }
    if (this.mode !== LocomotionMode.Transit) {
      this.boarding.cancelImmediate();
      if (this.mode === LocomotionMode.Driving) {
        this.physics.setDrivingMode(false);
      }
      this.activeTransitLineIndex = 0;
      this.mode = LocomotionMode.Transit;
    } else if (this.activeTransitLineIndex + 1 < totalRides) {
      this.activeTransitLineIndex += 1;
    } else {
      this.activeTransitLineIndex = -1;
      this.mode = LocomotionMode.OnFoot;
      return;
    }

    const view = this.resolveActiveTransitRideView();
    if (view) {
      const baseYaw = Math.atan2(-view.forward.x, -view.forward.z);
      const isLine6 = view.lineId === 'line6_qiansimen';
      const isCableway = view.lineId === 'yangtze_cableway';
      const isFerry = view.lineId.startsWith('ferry_');
      const inwardOffset = view.forward.z < 0 ? -0.36 : 0.36;
      const yawOffset = isLine6
        ? inwardOffset
        : isCableway
          ? 0.34
          : isFerry
            ? -0.36
            : 0;
      this.input.setCameraYaw(baseYaw + yawOffset);
      this.input.setCameraPitch(isLine6 ? 0.14 : isCableway ? 0.1 : isFerry ? 0.16 : 0.04);
    }
  }

  private resolveActiveTransitRideView() {
    const railCount = this.transit.getLineCount();
    if (this.activeTransitLineIndex < 0) {
      return null;
    }
    if (this.activeTransitLineIndex < railCount) {
      return this.transit.getRideView(this.activeTransitLineIndex);
    }
    if (this.activeTransitLineIndex === railCount) {
      return this.worldScene.getCablewayRideView();
    }
    return this.worldScene.getFerryRideView();
  }

  /** 绑定或解绑左下角 GTA 立体小地图 Canvas 元素，由渲染主循环 60/120 FPS 直接驱动 */
  public attachMinimapCanvas(canvas: HTMLCanvasElement | null): void {
    this.minimap.attachCanvas(canvas);
  }

  /** 切换左下角 3D 雷达近距街区与渝中半岛全景模式 */
  public toggleRadarZoom(): void {
    this.minimap.toggleZoomMode();
  }

  /** 将指定核心地标设为立体路网 GPS 导航终点并关闭战术菜单，方便玩家即刻驾车/漫游出发 */
  public routeToLandmark(index: number): void {
    const viewpoints = this.worldScene.getViewpoints();
    if (index < 0 || index >= viewpoints.length) {
      return;
    }
    const vp = viewpoints[index];
    this.minimap.setWaypoint(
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
    this.minimap.setWaypointFromCanvasClick(
      offsetX,
      offsetY,
      this.mode === LocomotionMode.Driving,
    );
  }

  public clearRadarWaypoint(): void {
    this.minimap.clearWaypoint();
  }

  public dispose(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.onResizeBound);
    this.input.dispose();
    this.spatialAudio.dispose();
    this.trafficSignals.dispose();
    this.traffic.dispose();
    this.pedestrians.dispose();
    this.timeTrial.dispose();
    this.gpsGuide?.dispose();
    this.postProcess?.dispose();
    this.worldScene.dispose();
    this.assetLoader.dispose();
    this.navMesh.dispose();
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
    if (this.input.consumeMenuToggle()) {
      this.toggleTacticalMenu();
    }
    if (this.input.consumeLightingToggle()) {
      this.toggleLightingPreset();
    }
    if (this.input.consumeHeadlightToggle()) {
      this.toggleHeadlights();
    }
    if (this.input.consumeRadarZoomToggle()) {
      this.toggleRadarZoom();
    }
    if (this.input.consumeTransitCycle()) {
      this.cycleTransitRide();
    }
    if (this.input.consumeAudioMuteToggle()) {
      this.toggleAudioMuted();
    }
    if (this.input.consumeTelemetryToggle()) {
      this.toggleTelemetry();
    }
    if (this.input.consumeWeatherToggle()) {
      this.toggleWeatherPreset();
    }
    if (this.input.consumeVehicleCycle()) {
      this.cycleHeroVehicle();
    }
    if (this.input.consumeVehicleRepair()) {
      this.repairHeroVehicle();
    }
    if (this.input.consumeVehicleRescue()) {
      this.rescueHeroVehicle();
    }
    if (this.input.consumePhotoModeToggle()) {
      this.togglePhotoMode();
    }
    if (this.input.consumePhotoCapture()) {
      this.capturePhoto();
    }
    const photoFltIdx = this.input.consumePhotoFilterIndex();
    if (photoFltIdx >= 0 && this.photoMode.isActive()) {
      const applied = this.photoMode.setFilterByIndex(photoFltIdx);
      this.postProcess.applyPhotoFilter(applied);
    }
    if (this.input.consumeRadioCycle()) {
      this.cycleRadioStation();
    }
    if (this.input.consumeTimeTrialToggle()) {
      const toggled = this.timeTrial.toggleDefaultCourse();
      if (toggled.started && toggled.startPose) {
        this.placeVehicleForRaceStart(toggled.startPose);
      }
    }
    const jumpIdx = this.input.consumeLandmarkJumpIndex();
    if (jumpIdx >= 0) {
      this.jumpToLandmark(jumpIdx);
    }

    // 推进双线轨道列车、红绿灯绿波相位、山城行人混合 LOD 与 AI 车流，并唤醒玩家周围 65m 内 AI 车辆物理刚体
    this.transit.update(frameDt);
    this.trafficSignals.update(frameDt);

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

    if (!this.interpolationPrimed) {
      this.prevCharPos.copy(characterState.position);
      this.currCharPos.copy(characterState.position);
      this.prevCharYaw = characterState.yaw;
      this.currCharYaw = characterState.yaw;
      this.prevVehPos.copy(vehicleState.position);
      this.currVehPos.copy(vehicleState.position);
      this.prevVehQuat.copy(vehicleState.quaternion);
      this.currVehQuat.copy(vehicleState.quaternion);
      this.interpolationPrimed = true;
    }

    const focusForLod =
      this.mode === LocomotionMode.Driving ? vehicleState.position : characterState.position;
    const hornActive =
      this.mode === LocomotionMode.Driving &&
      !this.photoMode.isActive() &&
      !this.boarding.isActive() &&
      this.input.isHornDown();
    // 驾驶时主角碰撞体已停用，仅投递载具位置避免原地残留「幽灵障碍」引发 AI 堵车
    const activeTrafficObstacles =
      this.mode === LocomotionMode.OnFoot
        ? [characterState.position, vehicleState.position]
        : [vehicleState.position];
    this.vehicleForwardVec.set(0, 0, 1).applyQuaternion(this.currVehQuat);
    this.traffic.update(
      frameDt,
      activeTrafficObstacles,
      focusForLod,
      hornActive ? { position: this.currVehPos, forward: this.vehicleForwardVec } : null,
    );
    const cameraForwardVec = this.cameraController.camera.getWorldDirection(
      this.cameraForwardScratch,
    );
    this.pedestrians.update({
      dt: frameDt,
      focusPos: focusForLod,
      cameraForward: cameraForwardVec,
      playerPos: this.currCharPos,
      vehiclePos: this.currVehPos,
      vehicleForward: this.vehicleForwardVec,
      vehicleSpeedKmh: vehicleState.speedKmh,
      rainIntensity: this.worldScene.getRainIntensity(),
      hornOrigin: hornActive ? this.currVehPos : null,
    });
    this.physics.syncTrafficColliderPool(
      this.traffic.collectNearbyColliders(focusForLod, 65, 16),
    );

    const activeVehicleSpec = this.worldScene.getActiveVehicleSpec();
    const interactRadius = Math.max(
      EngineApp.VEHICLE_INTERACT_RADIUS,
      activeVehicleSpec.colliderHalfExtents[2] + 3.8,
    );
    const distToVehicle = characterState.position.distanceTo(vehicleState.position);
    const canToggleVehicle =
      this.mode === LocomotionMode.Driving ||
      (this.mode === LocomotionMode.OnFoot && distToVehicle <= interactRadius);

    if (cmd.interactPressed) {
      if (this.mode === LocomotionMode.Transit) {
        this.activeTransitLineIndex = -1;
        this.mode = LocomotionMode.OnFoot;
        this.interpolationPrimed = false;
      } else if (canToggleVehicle && !this.boarding.isActive()) {
        if (this.mode === LocomotionMode.OnFoot) {
          this.boarding.startEnter(
            this.renderCharPos,
            this.currCharYaw,
            this.renderVehPos,
            this.renderVehQuat,
            this.boardingCallbacks,
          );
        } else if (vehicleState.speedKmh < 24) {
          const leftBlocked = this.physics.isVehicleSideBlocked(1);
          this.boarding.startExit(
            this.renderVehPos,
            leftBlocked,
            this.boardingCallbacks,
          );
        }
      }
    }

    const boardingLocked =
      this.boarding.isBlockingInput() ||
      this.photoMode.isActive() ||
      this.timeTrial.isInputLocked();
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
      this.prevCharPos.copy(this.currCharPos);
      this.prevCharYaw = this.currCharYaw;
      this.prevVehPos.copy(this.currVehPos);
      this.prevVehQuat.copy(this.currVehQuat);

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

      this.currCharPos.copy(characterState.position);
      this.currCharYaw = characterState.yaw;
      this.currVehPos.copy(vehicleState.position);
      this.currVehQuat.copy(vehicleState.quaternion);
      this.physicsAccumulator -= EngineApp.FIXED_PHYSICS_DT;
    }

    const impactCount = this.physics.drainVehicleImpacts(this.impactEventBuffer);
    for (let i = 0; i < impactCount; i += 1) {
      const ev = this.impactEventBuffer[i];
      this.worldScene.applyVehicleImpact(ev);
      this.cameraController.addImpactShake(ev.intensity);
      this.spatialAudio.triggerVehicleImpact(ev.intensity, ev.worldPoint);
    }

    if (!this.interpolationPrimed) {
      this.prevCharPos.copy(characterState.position);
      this.currCharPos.copy(characterState.position);
      this.prevCharYaw = characterState.yaw;
      this.currCharYaw = characterState.yaw;
      this.prevVehPos.copy(vehicleState.position);
      this.currVehPos.copy(vehicleState.position);
      this.prevVehQuat.copy(vehicleState.quaternion);
      this.currVehQuat.copy(vehicleState.quaternion);
      this.interpolationPrimed = true;
    }

    const alpha = THREE.MathUtils.clamp(
      this.physicsAccumulator / EngineApp.FIXED_PHYSICS_DT,
      0,
      1,
    );
    this.renderCharPos.lerpVectors(this.prevCharPos, this.currCharPos, alpha);
    const charYawDelta = Math.atan2(
      Math.sin(this.currCharYaw - this.prevCharYaw),
      Math.cos(this.currCharYaw - this.prevCharYaw),
    );
    const renderCharYaw = this.prevCharYaw + charYawDelta * alpha;

    this.renderVehPos.lerpVectors(this.prevVehPos, this.currVehPos, alpha);
    this.renderVehQuat.slerpQuaternions(this.prevVehQuat, this.currVehQuat, alpha);

    const isDriving = this.mode === LocomotionMode.Driving;
    const isTransit = this.mode === LocomotionMode.Transit;
    const rideView = isTransit ? this.resolveActiveTransitRideView() : null;

    const boardingOut = this.boarding.update(
      frameDt,
      isDriving,
      this.renderCharPos,
      renderCharYaw,
      this.renderVehPos,
      this.renderVehQuat,
      vehicleState.yaw,
      activeVehicleSpec.exitSideOffsetMeters,
      this.boardingCallbacks,
    );

    const activePosition = rideView
      ? rideView.position
      : boardingOut.phase !== 'idle'
        ? boardingOut.cameraFocusPos
        : isDriving
          ? this.renderVehPos
          : this.renderCharPos;
    const activeYaw = rideView
      ? Math.atan2(rideView.forward.x, rideView.forward.z)
      : isDriving
        ? vehicleState.yaw
        : boardingOut.overrideCharacter
          ? boardingOut.charYaw
          : renderCharYaw;
    const activeSpeedKmh = rideView
      ? rideView.speedKmh
      : isDriving
        ? vehicleState.speedKmh
        : characterState.speedKmh;

    this.recordEcsAndProtocol(
      this.renderCharPos,
      renderCharYaw,
      characterState.speedKmh,
      this.renderVehPos,
      vehicleState.yaw,
      vehicleState.speedKmh,
      activePosition,
      activeYaw,
      activeSpeedKmh,
    );

    this.chunkStreamer.updateFocusPosition(activePosition.x, activePosition.z);

    this.worldScene.syncCharacter({
      dt: frameDt,
      position: boardingOut.overrideCharacter ? boardingOut.charPos : this.renderCharPos,
      yaw: boardingOut.overrideCharacter ? boardingOut.charYaw : renderCharYaw,
      speedKmh: boardingOut.overrideCharacter ? boardingOut.charSpeedKmh : characterState.speedKmh,
      isGrounded: boardingOut.overrideCharacter ? true : characterState.isGrounded,
      isJumpingUp: boardingOut.overrideCharacter ? false : characterState.isJumpingUp,
      sprinting: boardingOut.overrideCharacter ? false : cmd.sprint,
      visible: isTransit ? false : boardingOut.charVisible,
    });
    if (this.mode === LocomotionMode.OnFoot && !boardingOut.overrideCharacter) {
      const stepCount = this.worldScene.drainCharacterFootsteps(this.footstepEventBuffer);
      if (stepCount > 0) {
        this.footWorldPos.set(
          this.renderCharPos.x,
          this.renderCharPos.y - 0.9,
          this.renderCharPos.z,
        );
        const surface = this.groundSurface.classify(
          characterState.groundColliderHandle,
          this.footWorldPos.x,
          this.footWorldPos.y,
          this.footWorldPos.z,
        );
        for (let i = 0; i < stepCount; i += 1) {
          this.spatialAudio.triggerFootstep({
            kind: this.footstepEventBuffer[i],
            surface,
            position: this.footWorldPos,
            speedKmh: characterState.speedKmh,
          });
        }
      }
    }
    this.worldScene.syncVehicle({
      dt: frameDt,
      position: this.renderVehPos,
      quaternion: this.renderVehQuat,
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
      (x, z) => this.minimap.sampleTerrainHeight(x, z),
      isTransit,
    );
    const upY = this.physics.getVehicleUpY();
    if (upY < 0.48 && vehicleState.speedKmh < 8) {
      this.vehicleFlippedSeconds = Math.min(5, this.vehicleFlippedSeconds + frameDt);
    } else {
      this.vehicleFlippedSeconds = 0;
    }

    this.timeTrial.update(
      frameDt,
      this.elapsedSeconds,
      this.renderVehPos,
      vehicleState.speedKmh,
      this.timeTrialCallbacks,
    );

    const navRoute = this.minimap.getNavRouteSnapshot();
    this.gpsGuide?.update(
      this.elapsedSeconds,
      this.timeTrial.isActive() ? null : navRoute.target,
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
          return hit ? hit.y : this.minimap.sampleTerrainHeight(x, z);
        },
      );
    } else {
      this.photoMode.update(
        frameDt,
        this.cameraController.camera,
        { forward: 0, right: 0, up: 0, sprint: false, yaw: 0, pitch: 0, wheelDelta: 0 },
        (x, z) => this.minimap.sampleTerrainHeight(x, z),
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

    const groundY = this.minimap.sampleTerrainHeight(activePosition.x, activePosition.z);
    const waterY = this.worldScene.getBaseWaterY();
    const riverProximity = THREE.MathUtils.clamp(1 - (groundY - waterY) / 28, 0, 1);
    const nearestFerry = this.worldScene.getNearestFerryPosition(activePosition);
    this.spatialAudio.update({
      dt: frameDt,
      camera: this.cameraController.camera,
      vehicle: {
        position: this.renderVehPos,
        speedKmh: vehicleState.speedKmh,
        lateralSlipMs: vehicleState.lateralSlipMs,
        throttleInput: vehicleState.throttleInput,
        steering: vehicleState.steering,
        isBraking: vehicleState.isBraking,
        isHandbraking: vehicleState.isHandbraking,
        occupied: isDriving,
        enginePitchScale: activeVehicleSpec.enginePitchScale,
        hornActive,
        hornToneProfile: activeVehicleSpec.id === 'mountain_bus' ? 'bus' : 'car',
      },
      transitSources: this.transit.getAudioSources(this.cameraController.camera.position),
      ambient: {
        heightAboveWater: Math.max(0, activePosition.y - waterY),
        riverProximity,
        speedKmh: activeSpeedKmh,
        lightingPreset: this.worldScene.getLightingPreset(),
        rainIntensity: this.worldScene.getRainIntensity(),
        insideCabin: isDriving || isTransit,
        nearestFerryPos: nearestFerry,
      },
      radio: {
        vehiclePos: this.renderVehPos,
        insideVehicle: isDriving,
        playerDistToVehicle: distToVehicle,
      },
    });

    this.postProcess.render();

    if (this.pendingPhotoCapture) {
      this.pendingPhotoCapture = false;
      this.spatialAudio.triggerPhotoShutter();
      const { newlyUnlocked } = this.photoMode.capturePhoto(
        this.renderer.domElement,
        this.lastElevationMeters,
        this.lastDistrictName,
      );
      if (newlyUnlocked) {
        this.spatialAudio.triggerRaceCheckpoint(true);
      }
    }

    this.minimap.renderFrame({
      dt: frameDt,
      elapsedSeconds: this.elapsedSeconds,
      playerX: activePosition.x,
      playerY: activePosition.y,
      playerZ: activePosition.z,
      playerYaw: activeYaw,
      cameraYaw: this.input.getCameraYaw(),
      speedKmh: activeSpeedKmh,
      isDriving: isDriving || isTransit,
      vehicleX: vehicleState.position.x,
      vehicleY: vehicleState.position.y,
      vehicleZ: vehicleState.position.z,
      vehicleYaw: vehicleState.yaw,
      landmarks: this.worldScene.getViewpoints(),
      trains: this.transit.getRadarTrains(),
      trafficDots: this.traffic.collectRadarDots(activePosition, 260),
      raceCheckpoints: this.timeTrial.getRadarCheckpoints(),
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
      const activeStation = RADIO_STATIONS[this.radioStationIndex];

      const distToHeroVehicle = characterState.position.distanceTo(vehicleState.position);
      const nearHeroVehicle = this.mode === LocomotionMode.Driving || distToHeroVehicle <= 15.0;

      this.onHudUpdate({
        backend: this.backendType,
        fps: Math.round(this.smoothedFps),
        mode: this.mode,
        lightingPreset: this.worldScene.getLightingPreset(),
        elevationMeters: this.lastElevationMeters,
        posX: activePosition.x,
        posZ: activePosition.z,
        speedKmh: activeSpeedKmh,
        canToggleVehicle:
          !this.boarding.isActive() &&
          (this.mode === LocomotionMode.Driving || distToHeroVehicle <= interactRadius),
        pointerLocked: this.input.isPointerLocked(),
        districtName,
        activeChunks: this.chunkStreamer.getActiveChunkCount(),
        landmarks: this.worldScene.getViewpoints().map((vp) => ({
          id: vp.id,
          label: vp.label,
        })),
        radarZoomMode: this.minimap.getZoomMode(),
        radarNav: this.minimap.getNavSummary(),
        transitRideLabel: rideView ? `${rideView.lineName} · ${rideView.statusText}` : '',
        characterAnimState: this.worldScene.getCharacterAnimState(),
        headlightsOn: this.headlightsOn,
        menuOpen: this.menuOpen,
        audioMuted: this.spatialAudio.isMuted(),
        audioUnlocked: this.spatialAudio.isUnlocked(),
        showTelemetry: this.showTelemetry,
        weatherPreset: this.worldScene.getWeatherPreset(),
        vehicleId: activeVehicleSpec.id,
        vehicleName: activeVehicleSpec.name,
        vehicleDrivetrainLabel: activeVehicleSpec.drivetrainLabel,
        vehicleIntegrity: this.worldScene.getVehicleIntegrity(),
        nearHeroVehicle,
        availableVehicles: DRIVABLE_VEHICLES.map((v) => ({
          id: v.id,
          name: v.name,
          shortTag: v.shortTag,
        })),
        vehicleFlipped: this.vehicleFlippedSeconds >= 1.0,
        hornActive,
        photoMode: this.photoMode.getSnapshot(),
        timeTrial: this.timeTrial.getSnapshot(),
        radio: {
          stationId: activeStation.id,
          freq: activeStation.freq,
          name: activeStation.name,
          toastSeq: this.radioToastSeq,
        },
      });
    }
  }

  private recordEcsAndProtocol(
    charPos: THREE.Vector3,
    charYaw: number,
    charSpeed: number,
    vehPos: THREE.Vector3,
    vehYaw: number,
    vehSpeed: number,
    activePos: THREE.Vector3,
    activeYaw: number,
    activeSpeed: number,
  ): void {
    const { playerEntity, primaryVehicleEntity } = this.ecs;

    TransformComponent.px[playerEntity] = charPos.x;
    TransformComponent.py[playerEntity] = charPos.y;
    TransformComponent.pz[playerEntity] = charPos.z;
    TransformComponent.yaw[playerEntity] = charYaw;
    MotionComponent.speedKmh[playerEntity] = charSpeed;
    MotionComponent.mode[playerEntity] = this.mode;

    TransformComponent.px[primaryVehicleEntity] = vehPos.x;
    TransformComponent.py[primaryVehicleEntity] = vehPos.y;
    TransformComponent.pz[primaryVehicleEntity] = vehPos.z;
    TransformComponent.yaw[primaryVehicleEntity] = vehYaw;
    MotionComponent.speedKmh[primaryVehicleEntity] = vehSpeed;

    this.latestOutboundPacket = encodeTransformPacket({
      entityId: playerEntity,
      mode: this.mode,
      px: activePos.x,
      py: activePos.y,
      pz: activePos.z,
      yaw: activeYaw,
      speedKmh: activeSpeed,
    });
  }
}
