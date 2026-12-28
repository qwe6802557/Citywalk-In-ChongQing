import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { encodeTransformPacket, LocomotionMode } from '@chongqing/protocol';
import { ThirdPersonCamera } from '@/engine/camera/ThirdPersonCamera';
import { AssetLoader } from '@/engine/core/AssetLoader';
import {
  createGameEcsRegistry,
  MotionComponent,
  TransformComponent,
  type GameEcsRegistry,
} from '@/engine/ecs/WorldEcs';
import { NavMeshManager } from '@/engine/navigation/NavMeshManager';
import { PhysicsWorld } from '@/engine/physics/PhysicsWorld';
import { ChongqingPreviewScene } from '@/engine/world/ChongqingPreviewScene';
import { ChunkStreamer } from '@/engine/world/ChunkStreamer';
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
  private readonly navMesh = new NavMeshManager();
  private readonly chunkStreamer = new ChunkStreamer(256, 1);
  private readonly previewScene = new ChongqingPreviewScene();
  private readonly ecs: GameEcsRegistry = createGameEcsRegistry();

  private cameraController!: ThirdPersonCamera;
  private input!: InputController;
  private assetLoader!: AssetLoader;

  private mode: LocomotionMode = LocomotionMode.OnFoot;
  private running = false;
  private rafId = 0;

  private lastFrameTimeMs = 0;
  private physicsAccumulator = 0;
  private elapsedSeconds = 0;
  private hudEmitAccumulator = 0;
  private smoothedFps = 60;
  private latestOutboundPacket: Uint8Array = new Uint8Array(0);

  /** 物理仿真固定步长（60Hz），确保上下坡悬挂与跨步计算在不同刷新率屏幕下表现一致 */
  private static readonly FIXED_PHYSICS_DT = 1 / 60;
  /** 渝中滨江路基准海拔（米），用于计算山城真实高程读数 */
  private static readonly CHONGQING_BASE_ELEVATION = 180;
  /** 允许按 F 键触发开关车门的最大交互距离（米） */
  private static readonly VEHICLE_INTERACT_RADIUS = 4.5;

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

    await Promise.all([
      this.physics.initialize(),
      this.navMesh.initialize(),
    ]);

    this.assetLoader = new AssetLoader(this.renderer);
    this.cameraController = new ThirdPersonCamera(
      this.container.clientWidth / Math.max(1, this.container.clientHeight),
    );
    this.input = new InputController(this.renderer.domElement);

    this.previewScene.build(this.scene, this.physics);
    this.navMesh.buildFromWalkableMeshes(this.previewScene.walkableMeshes);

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

  public dispose(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.onResizeBound);
    this.input.dispose();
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

    const distToVehicle = characterState.position.distanceTo(vehicleState.position);
    const canToggleVehicle =
      this.mode === LocomotionMode.Driving ||
      distToVehicle <= EngineApp.VEHICLE_INTERACT_RADIUS;

    if (cmd.interactPressed && canToggleVehicle) {
      const entering = this.mode === LocomotionMode.OnFoot;
      this.mode = entering ? LocomotionMode.Driving : LocomotionMode.OnFoot;
      this.physics.setDrivingMode(entering);
    }

    while (this.physicsAccumulator >= EngineApp.FIXED_PHYSICS_DT) {
      characterState = this.physics.updateCharacter(
        EngineApp.FIXED_PHYSICS_DT,
        cmd,
        this.mode === LocomotionMode.OnFoot,
      );
      vehicleState = this.physics.updateVehicle(
        EngineApp.FIXED_PHYSICS_DT,
        cmd,
        this.mode === LocomotionMode.Driving,
      );
      this.physics.step(EngineApp.FIXED_PHYSICS_DT);
      this.physicsAccumulator -= EngineApp.FIXED_PHYSICS_DT;
    }

    const isDriving = this.mode === LocomotionMode.Driving;
    const activePosition = isDriving ? vehicleState.position : characterState.position;
    const activeYaw = isDriving ? vehicleState.yaw : characterState.yaw;
    const activeSpeedKmh = isDriving ? vehicleState.speedKmh : characterState.speedKmh;

    this.recordEcsAndProtocol(
      characterState.position,
      characterState.yaw,
      characterState.speedKmh,
      vehicleState.position,
      vehicleState.yaw,
      vehicleState.speedKmh,
      activePosition,
      activeYaw,
      activeSpeedKmh,
    );

    this.chunkStreamer.updateFocusPosition(activePosition.x, activePosition.z);

    this.previewScene.syncCharacter(characterState.position, characterState.yaw, !isDriving);
    this.previewScene.syncVehicle(
      vehicleState.position,
      vehicleState.quaternion,
      vehicleState.wheels,
    );
    this.previewScene.updateAtmosphere(this.elapsedSeconds);

    this.cameraController.update({
      dt: frameDt,
      targetPosition: activePosition,
      yaw: this.input.getCameraYaw(),
      pitch: this.input.getCameraPitch(),
      isDriving,
      speedKmh: activeSpeedKmh,
      occluders: this.previewScene.occluders,
    });

    this.renderer.render(this.scene, this.cameraController.camera);

    this.hudEmitAccumulator += frameDt;
    if (this.hudEmitAccumulator >= 1 / 12) {
      this.hudEmitAccumulator = 0;
      const districtName =
        activePosition.z < -30
          ? '渝中区 · 千厮门跨江大桥'
          : activePosition.y > 6
            ? '渝中区 · 魁星上层观景平街'
            : '渝中区 · 嘉陵江滨江路示范段';

      this.onHudUpdate({
        backend: this.backendType,
        fps: Math.round(this.smoothedFps),
        mode: this.mode,
        elevationMeters: EngineApp.CHONGQING_BASE_ELEVATION + activePosition.y,
        posX: activePosition.x,
        posZ: activePosition.z,
        speedKmh: activeSpeedKmh,
        canToggleVehicle:
          this.mode === LocomotionMode.Driving ||
          characterState.position.distanceTo(vehicleState.position) <=
            EngineApp.VEHICLE_INTERACT_RADIUS,
        pointerLocked: this.input.isPointerLocked(),
        districtName,
        activeChunks: this.chunkStreamer.getActiveChunkCount(),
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
