<script setup lang="ts">
import { computed } from 'vue';
import { LocomotionMode } from '@chongqing/protocol';
import type { HudSnapshot } from '@/game/types';
import MinimapRadar from '@/ui/MinimapRadar.vue';

const props = defineProps<{
  snapshot: HudSnapshot;
}>();

const emit = defineEmits<{
  toggleLighting: [];
  toggleHeadlights: [];
  cycleTransit: [];
  jumpLandmark: [index: number];
  routeLandmark: [index: number];
  minimapCanvasReady: [canvas: HTMLCanvasElement | null];
  toggleRadarZoom: [];
  setRadarWaypoint: [payload: { offsetX: number; offsetY: number }];
  clearRadarWaypoint: [];
}>();

const lightingLabel = computed(() =>
  props.snapshot.lightingPreset === 'dusk' ? '鎏金暮色 [L]' : '晴朗日光 [L]',
);

const headlightLabel = computed(() =>
  props.snapshot.headlightsOn ? '远光开启 [H]' : '车灯关闭 [H]',
);

const motionBadgeLabel = computed(() => {
  if (props.snapshot.mode === LocomotionMode.Driving) {
    return '越野四驱 4WD';
  }
  if (props.snapshot.mode === LocomotionMode.Transit) {
    return '轨道观景 RAIL';
  }
  const map: Record<HudSnapshot['characterAnimState'], string> = {
    Idle: '待机 IDLE',
    Walk: '漫步 WALK',
    Run: '冲刺 RUN',
    Jump: '腾跃 JUMP',
  };
  return map[props.snapshot.characterAnimState];
});

const interactHint = computed(() => {
  if (props.snapshot.mode === LocomotionMode.Transit) {
    return `${props.snapshot.transitRideLabel}（按 [T] 换乘下一线 / 按 [F] 下车返回街区）`;
  }
  if (!props.snapshot.canToggleVehicle) {
    return '';
  }
  return props.snapshot.mode === LocomotionMode.Driving
    ? '按 [F] 停车下车漫游'
    : '按 [F] 进入山城越野车驾驶';
});
</script>

<template>
  <div class="hud-layer">
    <header class="hud-topbar">
      <div class="brand-chip">
        <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <path d="M3 20h18M5 20V9l7-5 7 5v11M9 20v-5h6v5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span class="brand-title">CITYWALK · CHONGQING</span>
        <span class="district-tag">{{ snapshot.districtName }}</span>
      </div>

      <div class="telemetry-bar">
        <span class="badge-motion">{{ motionBadgeLabel }}</span>
        <button
          type="button"
          class="hud-action-btn"
          :class="{ 'is-active-headlight': snapshot.headlightsOn }"
          @click.stop="emit('toggleHeadlights')"
        >
          {{ headlightLabel }}
        </button>
        <button
          type="button"
          class="hud-action-btn"
          :class="{ 'is-active-transit': snapshot.mode === LocomotionMode.Transit }"
          @click.stop="emit('cycleTransit')"
        >
          {{ snapshot.mode === LocomotionMode.Transit ? '换乘/下轨 [T]' : '乘轨穿楼 [T]' }}
        </button>
        <button type="button" class="hud-action-btn" @click.stop="emit('toggleLighting')">
          {{ lightingLabel }}
        </button>
        <span class="badge-backend">{{ snapshot.backend }}</span>
        <span class="metric-item">{{ snapshot.fps }} FPS</span>
        <span class="metric-item">区块 {{ snapshot.activeChunks }}</span>
      </div>
    </header>

    <nav v-if="snapshot.landmarks.length > 0" class="landmark-bar">
      <div
        v-for="(lm, idx) in snapshot.landmarks"
        :key="lm.id"
        class="landmark-group"
      >
        <button
          type="button"
          class="landmark-pill"
          title="瞬移至该地标观景点"
          @click.stop="emit('jumpLandmark', idx)"
        >
          <span class="landmark-key">{{ idx + 1 }}</span>
          <span>{{ lm.label }}</span>
        </button>
        <button
          type="button"
          class="landmark-route-btn"
          title="在左下角 3D 雷达中规划前往该地标的导航路线"
          @click.stop="emit('routeLandmark', idx)"
        >
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 2L4.5 20.3l.7.7L12 18l6.8 3 .7-.7z" stroke-linejoin="round" />
          </svg>
        </button>
      </div>
    </nav>

    <div v-if="!snapshot.pointerLocked" class="pointer-banner">
      <div class="pointer-title">点击画面进入重庆 8D 立体街区视角</div>
      <div class="pointer-sub">WASD 移动 / 驾驶 · Shift 冲刺 · Space 跳跃 / 手刹 · F 上下车 · H 远光车灯 · T 乘轻轨 · 1-5 地标 · M 雷达 · L 昼夜</div>
    </div>

    <transition name="fade">
      <div v-if="interactHint" class="interact-prompt">
        {{ interactHint }}
      </div>
    </transition>

    <footer class="hud-bottom">
      <MinimapRadar
        :snapshot="snapshot"
        @canvas-ready="(el) => emit('minimapCanvasReady', el)"
        @toggle-zoom="emit('toggleRadarZoom')"
        @set-canvas-waypoint="(pt) => emit('setRadarWaypoint', pt)"
        @clear-waypoint="emit('clearRadarWaypoint')"
      />

      <div class="speed-card">
        <div class="speed-value">{{ snapshot.speedKmh.toFixed(0) }}</div>
        <div class="speed-unit">KM/H</div>
      </div>
    </footer>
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
  padding: 20px 24px;
  z-index: 10;
}

.hud-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.brand-chip,
.telemetry-bar,
.speed-card,
.pointer-banner,
.interact-prompt {
  background: var(--cq-hud-bg);
  backdrop-filter: blur(12px);
  border: 1px solid var(--cq-hud-border);
}

.brand-chip {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-radius: 8px;
}

.icon-svg {
  width: 18px;
  height: 18px;
  color: var(--cq-accent-amber);
}

.brand-title {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.08em;
}

.district-tag {
  font-size: 12px;
  color: var(--cq-hud-text-secondary);
  padding-left: 10px;
  border-left: 1px solid var(--cq-hud-border);
}

.telemetry-bar {
  display: inline-flex;
  align-items: center;
  gap: 14px;
  padding: 8px 14px;
  border-radius: 8px;
  font-family: var(--cq-font-mono);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.badge-backend {
  padding: 2px 8px;
  border-radius: 4px;
  background: var(--cq-accent-emerald-soft);
  color: var(--cq-accent-emerald);
  font-weight: 600;
}

.badge-motion {
  padding: 2px 8px;
  border-radius: 4px;
  background: rgba(248, 250, 252, 0.09);
  color: var(--cq-hud-text-primary);
  font-weight: 600;
  letter-spacing: 0.03em;
}

.hud-action-btn,
.landmark-pill {
  pointer-events: auto;
  cursor: pointer;
  font-family: var(--cq-font-sans);
  font-size: 12px;
  color: var(--cq-hud-text-primary);
  background: rgba(248, 250, 252, 0.08);
  border: 1px solid var(--cq-hud-border);
  border-radius: 5px;
  padding: 3px 10px;
  transition: background-color 140ms ease, border-color 140ms ease;
}

.hud-action-btn:hover,
.landmark-pill:hover {
  background: var(--cq-accent-amber-soft);
  border-color: rgba(245, 158, 11, 0.5);
  color: var(--cq-accent-amber);
}

.hud-action-btn.is-active-transit {
  background: var(--cq-accent-emerald-soft);
  border-color: rgba(16, 185, 129, 0.55);
  color: var(--cq-accent-emerald);
}

.hud-action-btn.is-active-headlight {
  background: var(--cq-accent-amber-soft);
  border-color: rgba(245, 158, 11, 0.55);
  color: var(--cq-accent-amber);
}

.landmark-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
  margin-bottom: auto;
}

.landmark-group {
  display: inline-flex;
  align-items: stretch;
}

.landmark-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--cq-hud-bg);
  backdrop-filter: blur(12px);
  padding: 6px 11px;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.landmark-route-btn {
  pointer-events: auto;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 8px;
  background: var(--cq-hud-bg);
  backdrop-filter: blur(12px);
  border: 1px solid var(--cq-hud-border);
  border-left: none;
  border-radius: 0 5px 5px 0;
  color: #38bdf8;
  transition: background-color 140ms ease, color 140ms ease;
}

.landmark-route-btn:hover {
  background: rgba(56, 189, 248, 0.18);
  color: #7dd3fc;
}

.landmark-key {
  font-family: var(--cq-font-mono);
  font-size: 11px;
  font-weight: 700;
  color: var(--cq-accent-amber);
}

.metric-item {
  color: var(--cq-hud-text-secondary);
}

.pointer-banner {
  align-self: center;
  padding: 16px 28px;
  border-radius: 10px;
  background: var(--cq-hud-bg-strong);
  text-align: center;
}

.pointer-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--cq-hud-text-primary);
  margin-bottom: 6px;
}

.pointer-sub {
  font-size: 12px;
  color: var(--cq-hud-text-muted);
}

.interact-prompt {
  align-self: center;
  margin-top: auto;
  margin-bottom: 18px;
  padding: 10px 20px;
  border-radius: 8px;
  border-color: rgba(245, 158, 11, 0.45);
  background: var(--cq-hud-bg-strong);
  color: var(--cq-accent-amber);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.03em;
}

.hud-bottom {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
}

.speed-card {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 12px 20px;
  border-radius: 10px;
  font-family: var(--cq-font-mono);
  font-variant-numeric: tabular-nums;
}

.speed-value {
  font-size: 34px;
  font-weight: 700;
  line-height: 1;
  color: var(--cq-hud-text-primary);
}

.speed-unit {
  font-size: 12px;
  font-weight: 600;
  color: var(--cq-accent-amber);
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 160ms ease, transform 160ms ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
  transform: translateY(6px);
}
</style>
