import * as THREE from 'three';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import { SpatialAudioEngine } from '@/engine/audio/SpatialAudioEngine';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { DrivableVehicleSpec } from '@/engine/entities/vehicle/VehicleCatalog';
import { TimeTrialManager, type TimeTrialCallbacks } from '@/engine/gameplay/race/TimeTrialManager';
import { MinimapRenderer } from '@/engine/minimap/MinimapRenderer';
import { NavMeshManager } from '@/engine/navigation/NavMeshManager';
import { CityPedestrianSystem } from '@/engine/pedestrians/CityPedestrianSystem';
import { GroundSurfaceClassifier } from '@/engine/physics/GroundSurfaceClassifier';
import type { PhysicsWorld, VehiclePhysicsState } from '@/engine/physics/PhysicsWorld';
import { CityTrafficSystem } from '@/engine/traffic/CityTrafficSystem';
import { TrafficSignalSystem } from '@/engine/traffic/signals/TrafficSignalSystem';
import { TransitSystem } from '@/engine/traffic/TransitSystem';
import { ChunkStreamer } from '@/engine/world/ChunkStreamer';
import { GpsBeaconGuide } from '@/engine/world/props/GpsBeaconGuide';
import type { YuzhongWorldScene } from '@/engine/world/YuzhongWorldScene';
import type { LightingPreset } from '@/game/types';

/** 城市动态智能体单帧推进输入 */
export interface CityAgentsStepInput {
  dt: number;
  focusPos: THREE.Vector3;
  cameraForward: THREE.Vector3;
  playerPos: THREE.Vector3;
  vehiclePos: THREE.Vector3;
  vehicleForward: THREE.Vector3;
  vehicleSpeedKmh: number;
  rainIntensity: number;
  hornActive: boolean;
  isOnFoot: boolean;
}

/** 空间音效单帧同步输入 */
export interface SpatialAudioSyncInput {
  dt: number;
  camera: THREE.PerspectiveCamera;
  activePosition: THREE.Vector3;
  activeSpeedKmh: number;
  renderVehPos: THREE.Vector3;
  vehicleState: VehiclePhysicsState;
  activeVehicleSpec: DrivableVehicleSpec;
  distToVehicle: number;
  isDriving: boolean;
  isTransit: boolean;
  hornActive: boolean;
  worldScene: YuzhongWorldScene;
}

/** 立体小地图单帧渲染输入 */
export interface MinimapFrameInput {
  dt: number;
  elapsedSeconds: number;
  activePosition: THREE.Vector3;
  activeYaw: number;
  cameraYaw: number;
  activeSpeedKmh: number;
  isDrivingOrTransit: boolean;
  vehicleState: VehiclePhysicsState;
  worldScene: YuzhongWorldScene;
}

/**
 * 重庆山城城市仿真子系统宿主
 * 统一托管轨道交通、AI 车流、红绿灯绿波、混合 LOD 行人、地形导航、小地图雷达、计时赛与空间音效
 */
export class WorldSimulationHost {
  public readonly groundSurface = new GroundSurfaceClassifier();
  public readonly navMesh = new NavMeshManager();
  public readonly minimap = new MinimapRenderer();
  public readonly transit = new TransitSystem();
  public readonly traffic = new CityTrafficSystem();
  public readonly trafficSignals = new TrafficSignalSystem();
  public readonly pedestrians = new CityPedestrianSystem();
  public readonly chunkStreamer = new ChunkStreamer(256, 1);
  public readonly spatialAudio = new SpatialAudioEngine();
  public readonly timeTrial = new TimeTrialManager();
  public gpsGuide: GpsBeaconGuide | null = null;

  public readonly timeTrialCallbacks: TimeTrialCallbacks = {
    onCountdownBeep: (isGo) => {
      this.spatialAudio.triggerRaceCountdown(isGo);
    },
    onCheckpointPass: (isFinish) => {
      this.spatialAudio.triggerRaceCheckpoint(isFinish);
    },
  };

  /** 并行初始化物理/导航/雷达/轨道，并串联构建道路标线、烟火道具、信号灯、车流与行人 */
  public async initialize(
    scene: THREE.Scene,
    worldScene: YuzhongWorldScene,
    physics: PhysicsWorld,
    assetLoader: AssetLoader,
    charSpawn: THREE.Vector3,
    vehSpawn: THREE.Vector3,
    spawnYaw: number,
  ): Promise<void> {
    await Promise.all([
      physics.initialize(charSpawn, vehSpawn, spawnYaw),
      this.navMesh.initialize(),
      this.minimap.loadPack(),
      this.transit.load(scene, assetLoader),
    ]);

    const roadSegments = this.minimap.getRoads();
    this.groundSurface.indexRoads(roadSegments);
    const radarPack = this.minimap.getRadarPack();

    await this.traffic.initialize(scene, roadSegments, assetLoader, (x, z, refY) =>
      worldScene.sampleVisualRoadSurface(x, z, refY),
    );
    this.trafficSignals.build(
      scene,
      roadSegments,
      this.traffic.getLaneDescriptors(),
      worldScene.getViewpoints(),
      (x, z) => this.minimap.sampleTerrainHeight(x, z),
      worldScene.getBaseWaterY(),
      worldScene.getLightingPreset(),
      radarPack?.buildings ?? [],
      (x, z, refY) => worldScene.sampleVisualGroundSurface(x, z, refY),
    );
    this.traffic.setSignalQuery(this.trafficSignals);

    const signalPoles = this.trafficSignals.getPolePlacements();
    const streetObstacles = radarPack
      ? worldScene.buildStreetLifeAndSignage(
          scene,
          radarPack,
          (x, z) => this.minimap.sampleTerrainHeight(x, z),
          signalPoles,
        )
      : null;

    // 标线构建置于梯坎与挡墙就绪之后，确保斑马线两侧可精确校验真实人行道与石阶平台落地条件
    worldScene.buildRoadMarkings(
      scene,
      roadSegments,
      this.trafficSignals.getIntersections(),
      radarPack?.buildings ?? [],
    );

    if (radarPack) {
      await this.pedestrians.initialize(
        scene,
        radarPack,
        worldScene.getViewpoints(),
        (x, z) => this.minimap.sampleTerrainHeight(x, z),
        assetLoader,
        streetObstacles
          ? {
              copingSegments: streetObstacles.copingSegments,
              furnitureLayout: streetObstacles.furnitureLayout,
              signalPoles,
              streetPropObstacles: streetObstacles.streetPropObstacles,
              stepDeckChains: streetObstacles.stepDeckChains,
              stepHandrailChains: streetObstacles.stepHandrailChains,
            }
          : undefined,
        (x, z, refY, out) => worldScene.sampleVisualGroundSurface(x, z, refY, out),
        streetObstacles?.streetPoiAnchors ?? [],
      );
    }

    const preset = worldScene.getLightingPreset();
    this.transit.applyLightingPreset(preset);
    this.traffic.applyLightingPreset(preset);
    this.gpsGuide = new GpsBeaconGuide(scene);

    const roadNav = this.minimap.getRoadNavigator();
    if (roadNav) {
      this.timeTrial.initialize(scene, roadNav);
    }

    worldScene.bindPhysics(physics, (handle, meshName) => {
      this.groundSurface.registerColliderMesh(handle, meshName);
    });
    this.navMesh.buildFromWalkableMeshes(worldScene.roadColliderMeshes);

    // 初始默认规划前往洪崖洞 11 层吊脚楼的立体路网导航引导线
    this.minimap.primePlayerPosition(charSpawn.x, charSpawn.y, charSpawn.z);
    const defaultVp = worldScene.getViewpoints()[0];
    if (defaultVp) {
      this.minimap.setWaypoint(defaultVp.x, defaultVp.y, defaultVp.z, defaultVp.label, false);
    }
  }

  /** 将昼夜照明预设广播至轨道、AI 车流与交通信号灯系统 */
  public applyLightingPreset(preset: LightingPreset): void {
    this.transit.applyLightingPreset(preset);
    this.traffic.applyLightingPreset(preset);
    this.trafficSignals.applyLightingPreset(preset);
  }

  /** 单帧推进轨道、信号灯、AI 车流、山城行人并同步玩家周边 65m 车辆物理刚体池 */
  public stepCityAgents(input: CityAgentsStepInput, physics: PhysicsWorld): void {
    this.transit.update(input.dt);
    this.trafficSignals.update(input.dt);

    // 驾驶时主角碰撞体已停用，仅投递载具位置避免原地残留「幽灵障碍」引发 AI 堵车
    const activeTrafficObstacles = input.isOnFoot
      ? [input.playerPos, input.vehiclePos]
      : [input.vehiclePos];
    this.traffic.update(
      input.dt,
      activeTrafficObstacles,
      input.focusPos,
      input.hornActive ? { position: input.vehiclePos, forward: input.vehicleForward } : null,
    );
    this.pedestrians.update({
      dt: input.dt,
      focusPos: input.focusPos,
      cameraForward: input.cameraForward,
      playerPos: input.playerPos,
      vehiclePos: input.vehiclePos,
      vehicleForward: input.vehicleForward,
      vehicleSpeedKmh: input.vehicleSpeedKmh,
      rainIntensity: input.rainIntensity,
      hornOrigin: input.hornActive ? input.vehiclePos : null,
    });
    physics.syncTrafficColliderPool(this.traffic.collectNearbyColliders(input.focusPos, 65, 16));
  }

  /** 按步态支撑面材质触发步行空间脚步声 */
  public emitFootsteps(
    events: FootstepEventKind[],
    count: number,
    footPos: THREE.Vector3,
    groundColliderHandle: number | null,
    speedKmh: number,
  ): void {
    const surface = this.groundSurface.classify(
      groundColliderHandle,
      footPos.x,
      footPos.y,
      footPos.z,
    );
    for (let i = 0; i < count; i += 1) {
      this.spatialAudio.triggerFootstep({
        kind: events[i],
        surface,
        position: footPos,
        speedKmh,
      });
    }
  }

  /** 更新车载发动机、轨道列车、两江环境声景与车内电台的空间混音状态 */
  public syncSpatialAudio(input: SpatialAudioSyncInput): void {
    const groundY = this.minimap.sampleTerrainHeight(
      input.activePosition.x,
      input.activePosition.z,
    );
    const waterY = input.worldScene.getBaseWaterY();
    const riverProximity = THREE.MathUtils.clamp(1 - (groundY - waterY) / 28, 0, 1);
    const nearestFerry = input.worldScene.getNearestFerryPosition(input.activePosition);

    this.spatialAudio.update({
      dt: input.dt,
      camera: input.camera,
      vehicle: {
        position: input.renderVehPos,
        speedKmh: input.vehicleState.speedKmh,
        lateralSlipMs: input.vehicleState.lateralSlipMs,
        throttleInput: input.vehicleState.throttleInput,
        steering: input.vehicleState.steering,
        isBraking: input.vehicleState.isBraking,
        isHandbraking: input.vehicleState.isHandbraking,
        occupied: input.isDriving,
        enginePitchScale: input.activeVehicleSpec.enginePitchScale,
        hornActive: input.hornActive,
        hornToneProfile: input.activeVehicleSpec.id === 'mountain_bus' ? 'bus' : 'car',
      },
      transitSources: this.transit.getAudioSources(input.camera.position),
      ambient: {
        heightAboveWater: Math.max(0, input.activePosition.y - waterY),
        riverProximity,
        speedKmh: input.activeSpeedKmh,
        lightingPreset: input.worldScene.getLightingPreset(),
        rainIntensity: input.worldScene.getRainIntensity(),
        insideCabin: input.isDriving || input.isTransit,
        nearestFerryPos: nearestFerry,
      },
      radio: {
        vehiclePos: input.renderVehPos,
        insideVehicle: input.isDriving,
        playerDistToVehicle: input.distToVehicle,
      },
    });
  }

  /** 渲染左下角 8D 立体小地图雷达帧 */
  public renderMinimapFrame(input: MinimapFrameInput): void {
    this.minimap.renderFrame({
      dt: input.dt,
      elapsedSeconds: input.elapsedSeconds,
      playerX: input.activePosition.x,
      playerY: input.activePosition.y,
      playerZ: input.activePosition.z,
      playerYaw: input.activeYaw,
      cameraYaw: input.cameraYaw,
      speedKmh: input.activeSpeedKmh,
      isDriving: input.isDrivingOrTransit,
      vehicleX: input.vehicleState.position.x,
      vehicleY: input.vehicleState.position.y,
      vehicleZ: input.vehicleState.position.z,
      vehicleYaw: input.vehicleState.yaw,
      landmarks: input.worldScene.getViewpoints(),
      trains: this.transit.getRadarTrains(),
      trafficDots: this.traffic.collectRadarDots(input.activePosition, 260),
      raceCheckpoints: this.timeTrial.getRadarCheckpoints(),
    });
  }

  /** 统一释放全部城市仿真子系统的 GPU 资源与音频上下文 */
  public dispose(): void {
    this.spatialAudio.dispose();
    this.trafficSignals.dispose();
    this.traffic.dispose();
    this.pedestrians.dispose();
    this.timeTrial.dispose();
    this.gpsGuide?.dispose();
    this.navMesh.dispose();
  }
}
