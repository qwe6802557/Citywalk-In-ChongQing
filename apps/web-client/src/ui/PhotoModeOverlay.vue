<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  PHOTO_FILTERS,
  type PhotoFilterId,
} from '@/engine/gameplay/photo/PhotoCatalog';
import type { PhotoModeSnapshot } from '@/engine/gameplay/photo/PhotoModeController';

const props = defineProps<{
  photo: PhotoModeSnapshot;
}>();

const emit = defineEmits<{
  capture: [];
  exit: [];
  selectFilter: [id: PhotoFilterId];
  toggleGrid: [];
  toggleStamp: [];
}>();

const flashing = ref(false);
let flashTimer = 0;

/** 将相机垂直 FOV 换算为全画幅 35mm 等效焦距（24mm 传感高对应 12mm 半高） */
const focalLengthMm = computed(() => {
  const rad = (Math.max(15, Math.min(110, props.photo.fov)) * Math.PI) / 360;
  return Math.round(12 / Math.tan(rad));
});

watch(
  () => props.photo.shutterFlashSeq,
  (nextSeq, prevSeq) => {
    if (nextSeq > 0 && nextSeq !== prevSeq) {
      flashing.value = true;
      window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(() => {
        flashing.value = false;
      }, 170);
    }
  },
);

onBeforeUnmount(() => {
  window.clearTimeout(flashTimer);
});
</script>

<template>
  <div class="photo-layer">
    <div v-if="photo.showGrid" class="rule-of-thirds" aria-hidden="true">
      <span class="grid-v v1" />
      <span class="grid-v v2" />
      <span class="grid-h h1" />
      <span class="grid-h h2" />
    </div>

    <div v-if="photo.includeStamp" class="cinema-stamp-preview" aria-hidden="true">
      <div class="letterbox-bar is-top" />
      <div class="letterbox-bar is-bottom">
        <span>CITYWALK IN CHONGQING · 8D CYBER MOUNTAIN CITY</span>
        <span>{{ focalLengthMm }}MM · {{ photo.filterLabel }}</span>
      </div>
    </div>

    <div class="shutter-flash" :class="{ 'is-flash': flashing }" aria-hidden="true" />

    <header class="photo-top">
      <div class="photo-badge">
        <span class="badge-dot" />
        <span>山城摄影机 · {{ focalLengthMm }}MM (FOV {{ photo.fov }}°)</span>
        <span class="album-counter">图鉴 {{ photo.unlockedIds.length }}/{{ photo.totalLandmarks }}</span>
      </div>

      <div v-if="photo.framedLandmarkName" class="landmark-lock">
        <span class="lock-prefix">{{ photo.framedLandmarkUnlocked ? '已打卡' : '可解锁名片' }}</span>
        <span class="lock-name">{{ photo.framedLandmarkName }}</span>
      </div>

      <button type="button" class="photo-exit-btn" @click="emit('exit')">
        退出拍照 [C / Esc]
      </button>
    </header>

    <transition name="fade">
      <div v-if="photo.lastCaptureBanner" class="capture-toast">
        {{ photo.lastCaptureBanner }}
      </div>
    </transition>

    <footer class="photo-dock">
      <div class="filter-strip">
        <button
          v-for="(flt, idx) in PHOTO_FILTERS"
          :key="flt.id"
          type="button"
          class="filter-pill"
          :class="{ 'is-active': photo.filterId === flt.id }"
          @click="emit('selectFilter', flt.id)"
        >
          <span class="pill-key">{{ idx + 1 }}</span>
          <span>{{ flt.label }}</span>
        </button>
      </div>

      <div class="photo-actions">
        <button
          type="button"
          class="tool-chip"
          :class="{ 'is-on': photo.showGrid }"
          @click="emit('toggleGrid')"
        >
          三分线
        </button>
        <button
          type="button"
          class="tool-chip"
          :class="{ 'is-on': photo.includeStamp }"
          @click="emit('toggleStamp')"
        >
          电影底签
        </button>
        <button type="button" class="shutter-btn" @click="emit('capture')">
          快门保存 [Space]
        </button>
      </div>

      <div class="photo-hint">
        WASD 飞翔 · Q/E 升降 · 滚轮变焦 · 1–5 切滤镜 · 点击画面锁定视角
      </div>
    </footer>
  </div>
</template>

<style scoped>
.photo-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 22px 26px;
  z-index: 22;
}

.rule-of-thirds {
  position: fixed;
  inset: 0;
  pointer-events: none;
}

.grid-v,
.grid-h {
  position: absolute;
  background: rgba(248, 250, 252, 0.14);
}

.grid-v {
  top: 0;
  bottom: 0;
  width: 1px;
}

.grid-v.v1 { left: 33.333%; }
.grid-v.v2 { left: 66.666%; }

.grid-h {
  left: 0;
  right: 0;
  height: 1px;
}

.grid-h.h1 { top: 33.333%; }
.grid-h.h2 { top: 66.666%; }

.shutter-flash {
  position: fixed;
  inset: 0;
  background: #ffffff;
  opacity: 0;
  pointer-events: none;
  transition: opacity 150ms ease;
}

.shutter-flash.is-flash {
  opacity: 0.72;
}

.photo-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}

.photo-badge {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 7px 14px;
  border-radius: 6px;
  background: rgba(9, 14, 24, 0.72);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(248, 250, 252, 0.16);
  font-family: var(--cq-font-mono);
  font-size: 11.5px;
  color: #f8fafc;
}

.badge-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #f59e0b;
  box-shadow: 0 0 8px rgba(245, 158, 11, 0.85);
}

.album-counter {
  color: #fbbf24;
  padding-left: 8px;
  border-left: 1px solid rgba(248, 250, 252, 0.16);
}

.landmark-lock {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 16px;
  border-radius: 999px;
  background: rgba(9, 14, 24, 0.76);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(245, 158, 11, 0.55);
  box-shadow: 0 0 24px rgba(245, 158, 11, 0.22);
}

.lock-prefix {
  font-family: var(--cq-font-mono);
  font-size: 10.5px;
  color: #fbbf24;
  letter-spacing: 0.08em;
}

.lock-name {
  font-size: 13px;
  font-weight: 600;
  color: #fef3c7;
}

.photo-exit-btn {
  pointer-events: auto;
  cursor: pointer;
  padding: 7px 14px;
  border-radius: 6px;
  background: rgba(9, 14, 24, 0.72);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(248, 250, 252, 0.18);
  color: #e2e8f0;
  font-family: var(--cq-font-mono);
  font-size: 11.5px;
}

.photo-exit-btn:hover {
  border-color: rgba(245, 158, 11, 0.6);
  color: #fbbf24;
}

.capture-toast {
  align-self: center;
  padding: 9px 20px;
  border-radius: 8px;
  background: rgba(11, 17, 30, 0.88);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(52, 211, 153, 0.55);
  color: #d1fae5;
  font-size: 13px;
  font-weight: 500;
  letter-spacing: 0.04em;
}

.photo-dock {
  align-self: center;
  margin-bottom: 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  border-radius: 12px;
  background: rgba(9, 14, 24, 0.74);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(248, 250, 252, 0.15);
  pointer-events: auto;
}

.filter-strip,
.photo-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: center;
}

.filter-pill,
.tool-chip {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 6px;
  background: rgba(248, 250, 252, 0.06);
  border: 1px solid rgba(248, 250, 252, 0.14);
  color: #cbd5e1;
  font-size: 12px;
  transition: all 140ms ease;
}

.filter-pill.is-active,
.tool-chip.is-on {
  color: #fef3c7;
  background: rgba(245, 158, 11, 0.22);
  border-color: rgba(245, 158, 11, 0.58);
}

.pill-key {
  font-family: var(--cq-font-mono);
  font-size: 10.5px;
  color: #f59e0b;
}

.shutter-btn {
  cursor: pointer;
  padding: 6px 16px;
  border-radius: 6px;
  background: linear-gradient(135deg, #f59e0b, #ea580c);
  border: 1px solid rgba(254, 243, 199, 0.45);
  color: #090e18;
  font-size: 12.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.shutter-btn:hover {
  filter: brightness(1.08);
}

.photo-hint {
  font-family: var(--cq-font-mono);
  font-size: 11px;
  color: rgba(203, 213, 225, 0.78);
}

.cinema-stamp-preview {
  position: fixed;
  inset: 0;
  pointer-events: none;
}

.letterbox-bar {
  position: absolute;
  left: 0;
  right: 0;
  background: rgba(6, 9, 15, 0.62);
}

.letterbox-bar.is-top {
  top: 0;
  height: 12px;
}

.letterbox-bar.is-bottom {
  bottom: 0;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 26px;
  font-family: var(--cq-font-mono);
  font-size: 9.5px;
  letter-spacing: 0.14em;
  color: rgba(248, 250, 252, 0.64);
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
