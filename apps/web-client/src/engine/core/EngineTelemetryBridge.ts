import type * as THREE from 'three';
import { encodeTransformPacket, LocomotionMode } from '@chongqing/protocol';
import { RADIO_STATIONS } from '@/engine/audio/CarRadioSynth';
import {
  MotionComponent,
  TransformComponent,
  type GameEcsRegistry,
} from '@/engine/ecs/WorldEcs';
import {
  DRIVABLE_VEHICLES,
  type DrivableVehicleSpec,
} from '@/engine/entities/vehicle/VehicleCatalog';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import type { GraphicsBackend, HudSnapshot } from '@/game/types';

/** 同步 ECS 实体变换表并编码 32 字节二进制联机姿态包 */
export function recordEcsAndEncodePacket(
  ecs: GameEcsRegistry,
  mode: LocomotionMode,
  charPos: THREE.Vector3,
  charYaw: number,
  charSpeed: number,
  vehPos: THREE.Vector3,
  vehYaw: number,
  vehSpeed: number,
  activePos: THREE.Vector3,
  activeYaw: number,
  activeSpeed: number,
): Uint8Array {
  const { playerEntity, primaryVehicleEntity } = ecs;

  TransformComponent.px[playerEntity] = charPos.x;
  TransformComponent.py[playerEntity] = charPos.y;
  TransformComponent.pz[playerEntity] = charPos.z;
  TransformComponent.yaw[playerEntity] = charYaw;
  MotionComponent.speedKmh[playerEntity] = charSpeed;
  MotionComponent.mode[playerEntity] = mode;

  TransformComponent.px[primaryVehicleEntity] = vehPos.x;
  TransformComponent.py[primaryVehicleEntity] = vehPos.y;
  TransformComponent.pz[primaryVehicleEntity] = vehPos.z;
  TransformComponent.yaw[primaryVehicleEntity] = vehYaw;
  MotionComponent.speedKmh[primaryVehicleEntity] = vehSpeed;

  return encodeTransformPacket({
    entityId: playerEntity,
    mode,
    px: activePos.x,
    py: activePos.y,
    pz: activePos.z,
    yaw: activeYaw,
    speedKmh: activeSpeed,
  });
}

/** 构造 HUD 快照所需的引擎瞬时状态输入 */
export interface HudSnapshotBuildInput {
  backend: GraphicsBackend;
  smoothedFps: number;
  mode: LocomotionMode;
  lightingPreset: HudSnapshot['lightingPreset'];
  elevationMeters: number;
  activePosition: THREE.Vector3;
  activeSpeedKmh: number;
  vehicleForwardSpeedMs: number;
  boardingActive: boolean;
  distToHeroVehicle: number;
  interactRadius: number;
  pointerLocked: boolean;
  districtName: string;
  activeChunks: number;
  viewpoints: LandmarkViewpoint[];
  radarZoomMode: HudSnapshot['radarZoomMode'];
  radarNav: HudSnapshot['radarNav'];
  transitRideLabel: string;
  transitKind: HudSnapshot['transitKind'];
  characterAnimState: HudSnapshot['characterAnimState'];
  headlightsOn: boolean;
  menuOpen: boolean;
  audioMuted: boolean;
  audioUnlocked: boolean;
  showTelemetry: boolean;
  weatherPreset: HudSnapshot['weatherPreset'];
  activeVehicleSpec: DrivableVehicleSpec;
  vehicleSwitchToastSeq: number;
  vehicleIntegrity: number;
  vehicleFlipped: boolean;
  hornActive: boolean;
  photoMode: HudSnapshot['photoMode'];
  timeTrial: HudSnapshot['timeTrial'];
  radioStationIndex: number;
  radioToastSeq: number;
}

/** 组装推送至 Vue UI 层的纯数据快照，严格隔离 Three.js / Rapier 对象引用 */
export function buildHudSnapshot(input: HudSnapshotBuildInput): HudSnapshot {
  const activeStation = RADIO_STATIONS[input.radioStationIndex];
  const nearHeroVehicle =
    input.mode === LocomotionMode.Driving || input.distToHeroVehicle <= 15.0;

  return {
    backend: input.backend,
    fps: Math.round(input.smoothedFps),
    mode: input.mode,
    lightingPreset: input.lightingPreset,
    elevationMeters: input.elevationMeters,
    posX: input.activePosition.x,
    posZ: input.activePosition.z,
    speedKmh: input.activeSpeedKmh,
    vehicleForwardSpeedMs: input.vehicleForwardSpeedMs,
    canToggleVehicle:
      !input.boardingActive &&
      (input.mode === LocomotionMode.Driving ||
        input.distToHeroVehicle <= input.interactRadius),
    pointerLocked: input.pointerLocked,
    districtName: input.districtName,
    activeChunks: input.activeChunks,
    landmarks: input.viewpoints.map((vp) => ({
      id: vp.id,
      label: vp.label,
    })),
    radarZoomMode: input.radarZoomMode,
    radarNav: input.radarNav,
    transitRideLabel: input.transitRideLabel,
    transitKind: input.transitKind,
    characterAnimState: input.characterAnimState,
    headlightsOn: input.headlightsOn,
    menuOpen: input.menuOpen,
    audioMuted: input.audioMuted,
    audioUnlocked: input.audioUnlocked,
    showTelemetry: input.showTelemetry,
    weatherPreset: input.weatherPreset,
    vehicleId: input.activeVehicleSpec.id,
    vehicleName: input.activeVehicleSpec.name,
    vehicleSwitchToastSeq: input.vehicleSwitchToastSeq,
    vehicleDrivetrainLabel: input.activeVehicleSpec.drivetrainLabel,
    vehicleIntegrity: input.vehicleIntegrity,
    nearHeroVehicle,
    availableVehicles: DRIVABLE_VEHICLES.map((v) => ({
      id: v.id,
      name: v.name,
      shortTag: v.shortTag,
    })),
    vehicleFlipped: input.vehicleFlipped,
    hornActive: input.hornActive,
    photoMode: input.photoMode,
    timeTrial: input.timeTrial,
    radio: {
      stationId: activeStation.id,
      freq: activeStation.freq,
      name: activeStation.name,
      toastSeq: input.radioToastSeq,
    },
  };
}
