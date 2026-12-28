<script setup lang="ts">
import { computed } from 'vue';
import { LocomotionMode } from '@chongqing/protocol';
import type { HudSnapshot } from '@/game/types';

const props = defineProps<{
  snapshot: HudSnapshot;
}>();

const emit = defineEmits<{
  toggleLighting: [];
  jumpLandmark: [index: number];
}>();

const modeLabel = computed(() =>
  props.snapshot.mode === LocomotionMode.Driving ? '载具驾驶' : '街头漫游',
);

const lightingLabel = computed(() =>
  props.snapshot.lightingPreset === 'dusk' ? '鎏金暮色 [L]' : '晴朗日光 [L]',
);

const interactHint = computed(() => {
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
        <button type="button" class="hud-action-btn" @click.stop="emit('toggleLighting')">
          {{ lightingLabel }}
        </button>
        <span class="badge-backend">{{ snapshot.backend }}</span>
        <span class="metric-item">{{ snapshot.fps }} FPS</span>
        <span class="metric-item">区块 {{ snapshot.activeChunks }}</span>
      </div>
    </header>

    <nav v-if="snapshot.landmarks.length > 0" class="landmark-bar">
      <button
        v-for="(lm, idx) in snapshot.landmarks"
        :key="lm.id"
        type="button"
        class="landmark-pill"
        @click.stop="emit('jumpLandmark', idx)"
      >
        <span class="landmark-key">{{ idx + 1 }}</span>
        <span>{{ lm.label }}</span>
      </button>
    </nav>

    <div v-if="!snapshot.pointerLocked" class="pointer-banner">
      <div class="pointer-title">点击画面进入重庆 8D 立体街区视角</div>
      <div class="pointer-sub">WASD 移动 / 驾驶 · F 上下车 · 1-4 地标巡礼 · L 昼夜暮色切换 · ESC 释放鼠标</div>
    </div>

    <transition name="fade">
      <div v-if="interactHint" class="interact-prompt">
        {{ interactHint }}
      </div>
    </transition>

    <footer class="hud-bottom">
      <div class="radar-card">
        <div class="radar-header">
          <span class="mode-pill" :class="{ 'is-driving': snapshot.mode === LocomotionMode.Driving }">
            {{ modeLabel }}
          </span>
          <span class="elevation-readout">海拔 {{ snapshot.elevationMeters.toFixed(1) }} m</span>
        </div>
        <div class="coord-readout">
          X {{ snapshot.posX.toFixed(0) }} · Z {{ snapshot.posZ.toFixed(0) }}
        </div>
      </div>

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
.radar-card,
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

.landmark-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  margin-bottom: auto;
}

.landmark-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--cq-hud-bg);
  backdrop-filter: blur(12px);
  padding: 6px 12px;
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

.radar-card {
  min-width: 220px;
  padding: 12px 16px;
  border-radius: 10px;
}

.radar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}

.mode-pill {
  font-size: 12px;
  font-weight: 600;
  padding: 3px 9px;
  border-radius: 4px;
  background: rgba(248, 250, 252, 0.1);
  color: var(--cq-hud-text-primary);
}

.mode-pill.is-driving {
  background: var(--cq-accent-amber-soft);
  color: var(--cq-accent-amber);
}

.elevation-readout,
.coord-readout {
  font-family: var(--cq-font-mono);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--cq-hud-text-secondary);
}

.coord-readout {
  color: var(--cq-hud-text-muted);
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
