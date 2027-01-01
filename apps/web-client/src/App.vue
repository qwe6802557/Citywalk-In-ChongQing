<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { LocomotionMode } from '@chongqing/protocol';
import { EngineApp } from '@/engine/core/EngineApp';
import {
  DRIVABLE_VEHICLES,
  type DrivableVehicleId,
} from '@/engine/entities/vehicle/VehicleCatalog';
import {
  PHOTO_ALBUM_LANDMARKS,
  type PhotoFilterId,
} from '@/engine/gameplay/photo/PhotoCatalog';
import {
  RACE_COURSES,
  type RaceCourseSpec,
} from '@/engine/gameplay/race/RaceCourseCatalog';
import type { HudSnapshot } from '@/game/types';
import GameHud from '@/ui/GameHud.vue';

const viewportRef = ref<HTMLDivElement | null>(null);
const bootError = ref<string>('');
const isBooting = ref<boolean>(true);

const hudSnapshot = shallowRef<HudSnapshot>({
  backend: 'WebGPU',
  fps: 60,
  mode: LocomotionMode.OnFoot,
  lightingPreset: 'dusk',
  elevationMeters: 242.6,
  posX: 54,
  posZ: -25,
  speedKmh: 0,
  vehicleForwardSpeedMs: 0,
  canToggleVehicle: true,
  pointerLocked: false,
  districtName: '渝中区 · 沧白路山脊街区',
  activeChunks: 9,
  landmarks: [],
  radarZoomMode: 'street',
  radarNav: {
    active: false,
    reachable: false,
    targetLabel: '',
    distanceMeters: null,
    deltaElevationMeters: 0,
  },
  transitRideLabel: '',
  transitKind: '',
  characterAnimState: 'Idle',
  headlightsOn: true,
  menuOpen: false,
  audioMuted: false,
  audioUnlocked: false,
  showTelemetry: false,
  weatherPreset: 'clear',
  vehicleId: DRIVABLE_VEHICLES[0].id,
  vehicleName: DRIVABLE_VEHICLES[0].name,
  vehicleSwitchToastSeq: 0,
  vehicleDrivetrainLabel: DRIVABLE_VEHICLES[0].drivetrainLabel,
  vehicleIntegrity: 100,
  nearHeroVehicle: true,
  availableVehicles: DRIVABLE_VEHICLES.map((v) => ({
    id: v.id,
    name: v.name,
    shortTag: v.shortTag,
  })),
  vehicleFlipped: false,
  hornActive: false,
  photoMode: {
    active: false,
    filterId: 'natural',
    filterLabel: '原色写实',
    fov: 56,
    showGrid: true,
    includeStamp: true,
    framedLandmarkId: '',
    framedLandmarkName: '',
    framedLandmarkUnlocked: false,
    unlockedIds: [],
    totalLandmarks: PHOTO_ALBUM_LANDMARKS.length,
    lastCaptureBanner: '',
    shutterFlashSeq: 0,
  },
  timeTrial: {
    state: 'idle',
    courseId: RACE_COURSES[0].id,
    courseName: RACE_COURSES[0].name,
    countdownDigit: 0,
    elapsedSeconds: 0,
    passedCount: 0,
    totalCheckpoints: 0,
    peakSpeedKmh: 0,
    medal: 'none',
    isNewBest: false,
    bestTimes: {},
    courses: [],
  },
  radio: {
    stationId: 'off',
    freq: 'OFF',
    name: '电台已关闭',
    toastSeq: 0,
  },
});

// 引擎实例与 Vue 响应式代理保持严格物理隔离
let engineInstance: EngineApp | null = null;
let pendingMinimapCanvas: HTMLCanvasElement | null = null;

function handleToggleLighting(): void {
  engineInstance?.toggleLightingPreset();
}

function handleToggleHeadlights(): void {
  engineInstance?.toggleHeadlights();
}

function handleToggleAudioMuted(): void {
  engineInstance?.toggleAudioMuted();
}

function handleToggleTelemetry(): void {
  engineInstance?.toggleTelemetry();
}

function handleToggleWeather(): void {
  engineInstance?.toggleWeatherPreset();
}

function handleSelectVehicle(vehicleId: DrivableVehicleId): void {
  void engineInstance?.selectHeroVehicle(vehicleId);
}

function handleRepairVehicle(): void {
  engineInstance?.repairHeroVehicle();
}

function handleRescueVehicle(): void {
  engineInstance?.rescueHeroVehicle();
}

function handleTogglePhotoMode(): void {
  engineInstance?.togglePhotoMode();
}

function handleCapturePhoto(): void {
  engineInstance?.capturePhoto();
}

function handleSelectPhotoFilter(id: PhotoFilterId): void {
  engineInstance?.setPhotoFilter(id);
}

function handleTogglePhotoGrid(): void {
  engineInstance?.togglePhotoGrid();
}

function handleTogglePhotoStamp(): void {
  engineInstance?.togglePhotoStamp();
}

function handleCycleRadio(): void {
  engineInstance?.cycleRadioStation();
}

function handleStartRace(courseId: RaceCourseSpec['id']): void {
  engineInstance?.startRaceCourse(courseId);
}

function handleAbortRace(): void {
  engineInstance?.abortRaceCourse();
}

function handleToggleMenu(): void {
  engineInstance?.toggleTacticalMenu();
}

function handleCloseMenu(): void {
  engineInstance?.setTacticalMenuOpen(false);
}

function handleCycleTransit(): void {
  engineInstance?.cycleTransitRide();
}

function handleJumpLandmark(index: number): void {
  engineInstance?.jumpToLandmark(index);
}

function handleRouteLandmark(index: number): void {
  engineInstance?.routeToLandmark(index);
}

function handleMinimapCanvasReady(canvas: HTMLCanvasElement | null): void {
  pendingMinimapCanvas = canvas;
  engineInstance?.attachMinimapCanvas(canvas);
}

function handleToggleRadarZoom(): void {
  engineInstance?.toggleRadarZoom();
}

function handleSetRadarWaypoint(payload: { offsetX: number; offsetY: number }): void {
  engineInstance?.setWaypointFromRadarClick(payload.offsetX, payload.offsetY);
}

function handleClearRadarWaypoint(): void {
  engineInstance?.clearRadarWaypoint();
}

onMounted(async () => {
  if (!viewportRef.value) {
    return;
  }
  engineInstance = new EngineApp(viewportRef.value, (nextSnapshot) => {
    hudSnapshot.value = nextSnapshot;
  });
  try {
    await engineInstance.start();
    if (pendingMinimapCanvas) {
      engineInstance.attachMinimapCanvas(pendingMinimapCanvas);
    }
  } catch (err) {
    console.error('[Citywalk] 引擎初始化异常:', err);
    bootError.value = err instanceof Error ? err.message : String(err);
  } finally {
    isBooting.value = false;
  }
});

onBeforeUnmount(() => {
  if (engineInstance) {
    engineInstance.dispose();
    engineInstance = null;
  }
});
</script>

<template>
  <main class="game-shell">
    <div ref="viewportRef" class="viewport-canvas" />
    <div v-if="isBooting" class="boot-loading-mask">
      <div class="boot-loading-title">正在流式载入重庆渝中半岛真实高差三维底图...</div>
      <div class="boot-loading-sub">Meshopt 几何解码 · Rapier3D 立体路网碰撞构建 · WebGPU 管线预热</div>
    </div>
    <GameHud
      v-else
      :snapshot="hudSnapshot"
      @toggle-lighting="handleToggleLighting"
      @toggle-headlights="handleToggleHeadlights"
      @toggle-audio-muted="handleToggleAudioMuted"
      @toggle-telemetry="handleToggleTelemetry"
      @toggle-weather="handleToggleWeather"
      @select-vehicle="handleSelectVehicle"
      @repair-vehicle="handleRepairVehicle"
      @rescue-vehicle="handleRescueVehicle"
      @toggle-photo-mode="handleTogglePhotoMode"
      @capture-photo="handleCapturePhoto"
      @select-photo-filter="handleSelectPhotoFilter"
      @toggle-photo-grid="handleTogglePhotoGrid"
      @toggle-photo-stamp="handleTogglePhotoStamp"
      @cycle-radio="handleCycleRadio"
      @start-race="handleStartRace"
      @abort-race="handleAbortRace"
      @toggle-menu="handleToggleMenu"
      @close-menu="handleCloseMenu"
      @cycle-transit="handleCycleTransit"
      @jump-landmark="handleJumpLandmark"
      @route-landmark="handleRouteLandmark"
      @minimap-canvas-ready="handleMinimapCanvasReady"
      @toggle-radar-zoom="handleToggleRadarZoom"
      @set-radar-waypoint="handleSetRadarWaypoint"
      @clear-radar-waypoint="handleClearRadarWaypoint"
    />
    <div v-if="bootError" class="boot-error-banner">
      引擎初始化异常：{{ bootError }}
    </div>
  </main>
</template>

<style scoped>
.game-shell,
.viewport-canvas {
  width: 100%;
  height: 100%;
  position: relative;
  overflow: hidden;
}

.boot-loading-mask {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background: rgba(15, 23, 42, 0.92);
  z-index: 25;
}

.boot-loading-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--cq-hud-text-primary);
  letter-spacing: 0.04em;
}

.boot-loading-sub {
  font-size: 12px;
  color: var(--cq-hud-text-muted);
}

.boot-error-banner {
  position: fixed;
  top: 72px;
  left: 50%;
  transform: translateX(-50%);
  padding: 12px 20px;
  border-radius: 8px;
  background: rgba(127, 29, 29, 0.92);
  border: 1px solid rgba(239, 68, 68, 0.6);
  color: #fef2f2;
  font-size: 13px;
  z-index: 30;
}
</style>
