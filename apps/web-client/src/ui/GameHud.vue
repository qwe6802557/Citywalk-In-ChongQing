<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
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

const transitTopBanner = computed(() => {
  if (props.snapshot.mode !== LocomotionMode.Transit || !props.snapshot.transitRideLabel) {
    return '';
  }
  return `${props.snapshot.transitRideLabel} · [T] 换乘 · [F] 返回`;
});

const lowerInteractHint = computed(() => {
  if (
    props.snapshot.vehicleFlipped &&
    props.snapshot.nearHeroVehicle &&
    props.snapshot.mode !== LocomotionMode.Transit
  ) {
    return '载具侧翻 · 按 [U] 一键扶正并道路救援';
  }
  if (props.snapshot.mode === LocomotionMode.OnFoot && props.snapshot.canToggleVehicle) {
    return `[F] 驾驶${props.snapshot.vehicleName} · [G] 换车`;
  }
  return '';
});

const gearIndicator = computed<'R' | 'N' | 'D'>(() => {
  if (props.snapshot.vehicleForwardSpeedMs < -0.45) {
    return 'R';
  }
  if (props.snapshot.speedKmh < 1.2) {
    return 'N';
  }
  return 'D';
});

const vehicleToastVisible = ref(false);
let vehicleToastTimer = 0;

watch(
  () => props.snapshot.vehicleSwitchToastSeq,
  (nextSeq) => {
    if (nextSeq <= 0) {
      return;
    }
    vehicleToastVisible.value = true;
    window.clearTimeout(vehicleToastTimer);
    vehicleToastTimer = window.setTimeout(() => {
      vehicleToastVisible.value = false;
    }, 2400);
  },
);

onBeforeUnmount(() => {
  window.clearTimeout(vehicleToastTimer);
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

    <transition name="fade">
      <div
        v-if="transitTopBanner && !snapshot.menuOpen && snapshot.timeTrial.state === 'idle'"
        class="transit-top-pill"
      >
        {{ transitTopBanner }}
      </div>
    </transition>

    <transition name="fade">
      <div v-if="vehicleToastVisible && !snapshot.menuOpen" class="vehicle-switch-toast">
        <span class="toast-kicker">山城车库 · [G]</span>
        <strong class="toast-name">{{ snapshot.vehicleName }}</strong>
      </div>
    </transition>

    <div class="hud-lower-dock">
      <transition name="fade">
        <div v-if="lowerInteractHint && !snapshot.menuOpen" class="interact-chip">
          {{ lowerInteractHint }}
        </div>
      </transition>

      <div
        v-if="!snapshot.pointerLocked && !snapshot.menuOpen"
        class="whisper-hint"
      >
        <template v-if="snapshot.mode === LocomotionMode.Driving">
          <kbd>WASD</kbd> 驾驶 · <kbd>Space</kbd> 手刹漂移 · <kbd>Q</kbd> 电台 · <kbd>H</kbd> 车灯 · <kbd>U</kbd> 救援
        </template>
        <template v-else-if="snapshot.mode === LocomotionMode.Transit">
          点击画面自由环视 · 按 <kbd>T</kbd> 切换观光路线 · <kbd>F</kbd> 返回街区
        </template>
        <template v-else>
          点击画面自由环视 · 按 <kbd>Tab</kbd> 打开地标巡礼与昼夜控制
        </template>
      </div>
    </div>

    <footer class="hud-bottom">
      <MinimapRadar
        :snapshot="snapshot"
        @canvas-ready="(el) => emit('minimapCanvasReady', el)"
        @toggle-zoom="emit('toggleRadarZoom')"
        @set-canvas-waypoint="(pt) => emit('setRadarWaypoint', pt)"
        @clear-waypoint="emit('clearRadarWaypoint')"
      />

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
            class="indicator-tag is-beam-pill"
            :class="{ 'is-lit': snapshot.headlightsOn }"
            title="远光车灯 [H]"
          >
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.9">
              <path d="M13 6c3.5 0 6 2.5 6 6s-2.5 6-6 6h-2V6h2zM3 9h5M3 12h5M3 15h5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>远光</span>
          </span>
          <span v-if="snapshot.mode === LocomotionMode.Driving" class="drive-tag">
            {{ snapshot.vehicleDrivetrainLabel }}
          </span>
          <span v-else-if="snapshot.mode === LocomotionMode.Transit" class="drive-tag is-rail">VIEW</span>
        </div>

        <div class="speed-readout">
          <span
            v-if="snapshot.mode === LocomotionMode.Driving"
            class="gear-badge"
            :class="`is-${gearIndicator.toLowerCase()}`"
          >
            {{ gearIndicator }}
          </span>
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

.transit-top-pill {
  position: fixed;
  top: 22px;
  left: 50%;
  transform: translateX(-50%);
  padding: 7px 16px;
  border-radius: 999px;
  background: rgba(9, 14, 24, 0.78);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(52, 211, 153, 0.44);
  color: rgba(236, 253, 245, 0.96);
  font-size: 12.5px;
  font-weight: 500;
  letter-spacing: 0.04em;
  white-space: nowrap;
  box-shadow: 0 8px 24px rgba(2, 6, 23, 0.45);
  z-index: 16;
}

.vehicle-switch-toast {
  position: fixed;
  top: 72px;
  right: 26px;
  display: inline-flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 15px;
  border-radius: 9px;
  background: rgba(9, 14, 24, 0.82);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(245, 158, 11, 0.44);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  z-index: 17;
}

.toast-kicker {
  font-family: var(--cq-font-mono);
  font-size: 10px;
  letter-spacing: 0.08em;
  color: var(--cq-accent-amber);
}

.toast-name {
  font-size: 13px;
  font-weight: 600;
  color: #f8fafc;
}

.hud-lower-dock {
  position: fixed;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-width: calc(100vw - 560px);
  z-index: 12;
}

.interact-chip {
  padding: 4px 12px;
  border-radius: 999px;
  background: rgba(9, 14, 24, 0.78);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(245, 158, 11, 0.42);
  color: rgba(254, 243, 199, 0.96);
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.04em;
  white-space: nowrap;
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.6);
}

.hud-bottom {
  margin-top: auto;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
}

.whisper-hint {
  padding: 5px 12px;
  border-radius: 6px;
  background: rgba(9, 14, 24, 0.68);
  backdrop-filter: blur(8px);
  border: 1px solid rgba(248, 250, 252, 0.14);
  font-size: 11.5px;
  letter-spacing: 0.04em;
  white-space: nowrap;
  color: rgba(241, 245, 249, 0.9);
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
  padding: 8px 14px;
  border-radius: 8px;
  background: rgba(9, 14, 24, 0.62);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(248, 250, 252, 0.14);
  transition: opacity 220ms ease;
  text-shadow: 0 2px 12px rgba(2, 6, 23, 0.85);
}

.gear-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 5px;
  font-size: 13px;
  font-weight: 700;
  align-self: center;
  background: rgba(245, 158, 11, 0.2);
  border: 1px solid rgba(245, 158, 11, 0.5);
  color: #fde68a;
}

.gear-badge.is-n {
  background: rgba(148, 163, 184, 0.18);
  border-color: rgba(148, 163, 184, 0.42);
  color: #cbd5e1;
}

.gear-badge.is-r {
  background: rgba(239, 68, 68, 0.22);
  border-color: rgba(239, 68, 68, 0.55);
  color: #fecaca;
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
  gap: 4px;
  color: rgba(148, 163, 184, 0.65);
}

.indicator-tag.is-beam-pill {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(9, 14, 24, 0.56);
  border: 1px solid rgba(148, 163, 184, 0.24);
}

.indicator-tag.is-lit {
  color: var(--cq-accent-amber);
  border-color: rgba(245, 158, 11, 0.48);
  background: rgba(245, 158, 11, 0.14);
  filter: drop-shadow(0 0 6px rgba(245, 158, 11, 0.45));
}

.indicator-tag.is-rain {
  color: #7dd3fc;
}

.integrity-strip {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
  padding: 5px 9px;
  border-radius: 8px;
  background: rgba(9, 13, 22, 0.68);
  border: 1px solid rgba(248, 250, 252, 0.16);
  margin-bottom: 3px;
}

.integrity-label {
  font-family: var(--cq-font-mono);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: rgba(248, 250, 252, 0.94);
}

.integrity-track {
  width: 128px;
  height: 6px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.88);
  border: 1px solid rgba(248, 250, 252, 0.22);
  overflow: hidden;
}

.integrity-fill {
  height: 100%;
  border-radius: 999px;
  box-shadow: 0 0 8px rgba(245, 158, 11, 0.45);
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
