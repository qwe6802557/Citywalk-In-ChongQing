<script setup lang="ts">
import { computed } from 'vue';
import { LocomotionMode } from '@chongqing/protocol';
import type { DrivableVehicleId } from '@/engine/entities/vehicle/VehicleCatalog';
import type { PhotoFilterId } from '@/engine/gameplay/photo/PhotoCatalog';
import type { RaceCourseSpec } from '@/engine/gameplay/race/RaceCourseCatalog';
import type { HudSnapshot } from '@/game/types';
import DistrictBanner from '@/ui/DistrictBanner.vue';
import MinimapRadar from '@/ui/MinimapRadar.vue';
import PhotoModeOverlay from '@/ui/PhotoModeOverlay.vue';
import RadioToast from '@/ui/RadioToast.vue';
import TacticalMenu from '@/ui/TacticalMenu.vue';
import TimeTrialHud from '@/ui/TimeTrialHud.vue';

const props = defineProps<{
  snapshot: HudSnapshot;
}>();

const emit = defineEmits<{
  toggleLighting: [];
  toggleHeadlights: [];
  toggleAudioMuted: [];
  toggleTelemetry: [];
  toggleWeather: [];
  selectVehicle: [vehicleId: DrivableVehicleId];
  repairVehicle: [];
  rescueVehicle: [];
  togglePhotoMode: [];
  capturePhoto: [];
  selectPhotoFilter: [id: PhotoFilterId];
  togglePhotoGrid: [];
  togglePhotoStamp: [];
  cycleRadio: [];
  startRace: [courseId: RaceCourseSpec['id']];
  abortRace: [];
  toggleMenu: [];
  closeMenu: [];
  cycleTransit: [];
  jumpLandmark: [index: number];
  routeLandmark: [index: number];
  minimapCanvasReady: [canvas: HTMLCanvasElement | null];
  toggleRadarZoom: [];
  setRadarWaypoint: [payload: { offsetX: number; offsetY: number }];
  clearRadarWaypoint: [];
}>();

const centerInteractHint = computed(() => {
  if (
    props.snapshot.vehicleFlipped &&
    props.snapshot.nearHeroVehicle &&
    props.snapshot.mode !== LocomotionMode.Transit
  ) {
    return '载具侧翻 · 按 [U] 一键扶正并道路救援';
  }
  if (props.snapshot.mode === LocomotionMode.Transit) {
    return `${props.snapshot.transitRideLabel} · [T] 换乘 · [F] 返回`;
  }
  if (props.snapshot.mode === LocomotionMode.OnFoot && props.snapshot.canToggleVehicle) {
    return `[F] 驾驶${props.snapshot.vehicleName} · [G] 换车`;
  }
  return '';
});

const showDamageStrip = computed(
  () =>
    props.snapshot.vehicleIntegrity < 100 &&
    props.snapshot.nearHeroVehicle &&
    props.snapshot.mode !== LocomotionMode.Transit,
);

const integrityBarColor = computed(() => {
  if (props.snapshot.vehicleIntegrity >= 60) {
    return '#10b981';
  }
  if (props.snapshot.vehicleIntegrity >= 30) {
    return '#f59e0b';
  }
  return '#ef4444';
});

const showSpeedometer = computed(
  () =>
    props.snapshot.mode !== LocomotionMode.OnFoot ||
    props.snapshot.speedKmh >= 1.2,
);
</script>

<template>
  <PhotoModeOverlay
    v-if="snapshot.photoMode.active"
    :photo="snapshot.photoMode"
    @capture="emit('capturePhoto')"
    @exit="emit('togglePhotoMode')"
    @select-filter="(id) => emit('selectPhotoFilter', id)"
    @toggle-grid="emit('togglePhotoGrid')"
    @toggle-stamp="emit('togglePhotoStamp')"
  />

  <div v-show="!snapshot.photoMode.active" class="hud-layer">
    <TimeTrialHud
      :trial="snapshot.timeTrial"
      @restart="(id) => emit('startRace', id)"
      @abort="emit('abortRace')"
    />

    <RadioToast
      :freq="snapshot.radio.freq"
      :name="snapshot.radio.name"
      :active="snapshot.radio.stationId !== 'off'"
      :toast-seq="snapshot.radio.toastSeq"
    />

    <header class="hud-top">
      <div class="top-left-slot">
        <DistrictBanner
          :district-name="snapshot.districtName"
          :elevation-meters="snapshot.elevationMeters"
        />
      </div>

      <div class="top-right-cluster">
        <span v-if="snapshot.showTelemetry" class="quiet-telemetry">
          {{ snapshot.backend }} · {{ snapshot.fps }} FPS
        </span>
        <button
          v-if="!snapshot.pointerLocked && !snapshot.menuOpen"
          type="button"
          class="quiet-menu-trigger"
          @click.stop="emit('toggleMenu')"
        >
          导览 [Tab]
        </button>
      </div>
    </header>

    <div class="hud-center-lower">
      <transition name="fade">
        <div v-if="centerInteractHint && !snapshot.menuOpen" class="interact-chip">
          {{ centerInteractHint }}
        </div>
      </transition>
    </div>

    <footer class="hud-bottom">
      <MinimapRadar
        :snapshot="snapshot"
        @canvas-ready="(el) => emit('minimapCanvasReady', el)"
        @toggle-zoom="emit('toggleRadarZoom')"
        @set-canvas-waypoint="(pt) => emit('setRadarWaypoint', pt)"
        @clear-waypoint="emit('clearRadarWaypoint')"
      />

      <div
        v-if="!snapshot.pointerLocked && !snapshot.menuOpen"
        class="whisper-hint"
      >
        点击画面自由环视 · 按 <kbd>Tab</kbd> 打开地标巡礼与昼夜控制
      </div>

      <div class="speed-cluster" :class="{ 'is-hidden': !showSpeedometer && !showDamageStrip }">
        <div v-if="showDamageStrip" class="integrity-strip">
          <span class="integrity-label">车体 {{ snapshot.vehicleIntegrity }}% · [K] 修复</span>
          <div class="integrity-track">
            <div
              class="integrity-fill"
              :style="{
                width: `${snapshot.vehicleIntegrity}%`,
                backgroundColor: integrityBarColor,
              }"
            />
          </div>
        </div>

        <div class="vehicle-indicators">
          <span
            v-if="snapshot.weatherPreset === 'rain'"
            class="indicator-tag is-rain"
            title="山城细雨中 [R]"
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M12 3.5l4.8 6.8a5.8 5.8 0 1 1-9.6 0L12 3.5z" stroke-linejoin="round" />
            </svg>
          </span>
          <span
            v-if="snapshot.mode === LocomotionMode.Driving && snapshot.radio.stationId !== 'off'"
            class="exit-vehicle-tag"
            title="切换车载电台 [Q]"
          >
            {{ snapshot.radio.freq }}
          </span>
          <span
            v-if="snapshot.mode === LocomotionMode.Driving"
            class="exit-vehicle-tag"
          >
            [E] 鸣笛 · [F] 下车
          </span>
          <span
            v-if="snapshot.mode === LocomotionMode.Driving"
            class="indicator-tag"
            :class="{ 'is-lit': snapshot.headlightsOn }"
            title="远光车灯 [H]"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M13 6c3.5 0 6 2.5 6 6s-2.5 6-6 6h-2V6h2zM3 9h5M3 12h5M3 15h5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
          <span v-if="snapshot.mode === LocomotionMode.Driving" class="drive-tag">
            {{ snapshot.vehicleDrivetrainLabel }}
          </span>
          <span v-else-if="snapshot.mode === LocomotionMode.Transit" class="drive-tag is-rail">VIEW</span>
        </div>

        <div class="speed-readout">
          <span class="speed-num">{{ snapshot.speedKmh.toFixed(0) }}</span>
          <span class="speed-unit">KM/H</span>
        </div>
      </div>
    </footer>

    <transition name="fade">
      <TacticalMenu
        v-if="snapshot.menuOpen"
        :snapshot="snapshot"
        @close="emit('closeMenu')"
        @toggle-lighting="emit('toggleLighting')"
        @toggle-headlights="emit('toggleHeadlights')"
        @toggle-audio-muted="emit('toggleAudioMuted')"
        @toggle-weather="emit('toggleWeather')"
        @select-vehicle="(id) => emit('selectVehicle', id)"
        @repair-vehicle="emit('repairVehicle')"
        @rescue-vehicle="emit('rescueVehicle')"
        @toggle-photo-mode="emit('togglePhotoMode')"
        @cycle-radio="emit('cycleRadio')"
        @start-race="(id) => emit('startRace', id)"
        @abort-race="emit('abortRace')"
        @cycle-transit="emit('cycleTransit')"
        @toggle-radar-zoom="emit('toggleRadarZoom')"
        @toggle-telemetry="emit('toggleTelemetry')"
        @jump-landmark="(idx) => emit('jumpLandmark', idx)"
        @route-landmark="(idx) => emit('routeLandmark', idx)"
      />
    </transition>
  </div>
</template>

<style scoped>
.hud-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 22px 26px;
  z-index: 10;
}

.hud-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.top-left-slot {
  min-width: 1px;
  min-height: 1px;
}

.top-right-cluster {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 12px;
}

.quiet-telemetry {
  font-family: var(--cq-font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.06em;
  color: rgba(241, 245, 249, 0.88);
  background: rgba(10, 15, 28, 0.56);
  backdrop-filter: blur(8px);
  border: 1px solid rgba(248, 250, 252, 0.14);
  border-radius: 5px;
  padding: 5px 10px;
}

.quiet-menu-trigger {
  pointer-events: auto;
  cursor: pointer;
  font-family: var(--cq-font-mono);
  font-size: 11px;
  letter-spacing: 0.06em;
  color: rgba(241, 245, 249, 0.78);
  background: rgba(10, 15, 28, 0.42);
  backdrop-filter: blur(8px);
  border: 1px solid rgba(248, 250, 252, 0.14);
  border-radius: 5px;
  padding: 5px 10px;
  transition: color 140ms ease, border-color 140ms ease, background-color 140ms ease;
}

.quiet-menu-trigger:hover {
  color: var(--cq-accent-amber);
  border-color: rgba(245, 158, 11, 0.5);
  background: rgba(10, 15, 28, 0.72);
}

.hud-center-lower {
  margin-top: auto;
  margin-bottom: 14px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.interact-chip {
  padding: 7px 16px;
  border-radius: 6px;
  background: rgba(9, 14, 24, 0.72);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(245, 158, 11, 0.36);
  color: rgba(254, 243, 199, 0.96);
  font-size: 12.5px;
  font-weight: 500;
  letter-spacing: 0.04em;
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.6);
}

.hud-bottom {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
}

.whisper-hint {
  margin-bottom: 4px;
  padding: 5px 12px;
  border-radius: 6px;
  background: rgba(9, 14, 24, 0.62);
  backdrop-filter: blur(8px);
  border: 1px solid rgba(248, 250, 252, 0.12);
  font-size: 11.5px;
  letter-spacing: 0.04em;
  color: rgba(241, 245, 249, 0.86);
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.7);
}

.whisper-hint kbd {
  font-family: var(--cq-font-mono);
  font-size: 11px;
  padding: 1px 5px;
  margin: 0 2px;
  border-radius: 3px;
  background: rgba(15, 23, 42, 0.78);
  border: 1px solid rgba(248, 250, 252, 0.22);
  color: var(--cq-accent-amber);
}

.speed-cluster {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  margin-right: 36px;
  padding: 8px 14px;
  border-radius: 8px;
  background: rgba(9, 14, 24, 0.56);
  backdrop-filter: blur(8px);
  border: 1px solid rgba(248, 250, 252, 0.12);
  transition: opacity 220ms ease;
  text-shadow: 0 2px 12px rgba(2, 6, 23, 0.85);
}

.speed-cluster.is-hidden {
  opacity: 0;
}

.exit-vehicle-tag {
  font-family: var(--cq-font-mono);
  font-size: 10.5px;
  color: rgba(241, 245, 249, 0.82);
  background: rgba(9, 14, 24, 0.6);
  border: 1px solid rgba(248, 250, 252, 0.14);
  border-radius: 4px;
  padding: 1px 6px;
}

.vehicle-indicators {
  display: flex;
  align-items: center;
  gap: 8px;
}

.indicator-tag {
  display: inline-flex;
  align-items: center;
  color: rgba(148, 163, 184, 0.55);
}

.indicator-tag.is-lit {
  color: var(--cq-accent-amber);
  filter: drop-shadow(0 0 6px rgba(245, 158, 11, 0.55));
}

.indicator-tag.is-rain {
  color: #7dd3fc;
}

.integrity-strip {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  width: 100%;
  margin-bottom: 2px;
}

.integrity-label {
  font-family: var(--cq-font-mono);
  font-size: 10px;
  letter-spacing: 0.06em;
  color: rgba(241, 245, 249, 0.85);
}

.integrity-track {
  width: 122px;
  height: 4px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.26);
  overflow: hidden;
}

.integrity-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 160ms ease, background-color 180ms ease;
}

.drive-tag {
  font-family: var(--cq-font-mono);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: rgba(245, 158, 11, 0.9);
}

.drive-tag.is-rail {
  color: var(--cq-accent-emerald);
}

.speed-readout {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-family: var(--cq-font-mono);
  font-variant-numeric: tabular-nums;
}

.speed-num {
  font-size: 40px;
  font-weight: 600;
  line-height: 0.95;
  color: rgba(248, 250, 252, 0.96);
}

.speed-unit {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.1em;
  color: rgba(245, 158, 11, 0.88);
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 180ms ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
