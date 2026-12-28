<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { LocomotionMode } from '@chongqing/protocol';
import { EngineApp } from '@/engine/core/EngineApp';
import type { HudSnapshot } from '@/game/types';
import GameHud from '@/ui/GameHud.vue';

const viewportRef = ref<HTMLDivElement | null>(null);
const bootError = ref<string>('');

const hudSnapshot = shallowRef<HudSnapshot>({
  backend: 'WebGPU',
  fps: 60,
  mode: LocomotionMode.OnFoot,
  elevationMeters: 180.0,
  posX: 0,
  posZ: 0,
  speedKmh: 0,
  canToggleVehicle: false,
  pointerLocked: false,
  districtName: '渝中区 · 嘉陵江滨江路示范段',
  activeChunks: 9,
});

// 引擎实例与 Vue 响应式代理保持严格物理隔离
let engineInstance: EngineApp | null = null;

onMounted(async () => {
  if (!viewportRef.value) {
    return;
  }
  engineInstance = new EngineApp(viewportRef.value, (nextSnapshot) => {
    hudSnapshot.value = nextSnapshot;
  });
  try {
    await engineInstance.start();
  } catch (err) {
    bootError.value = err instanceof Error ? err.message : String(err);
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
    <GameHud :snapshot="hudSnapshot" />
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
