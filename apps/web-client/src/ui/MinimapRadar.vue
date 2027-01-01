<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { LocomotionMode } from '@chongqing/protocol';
import type { HudSnapshot } from '@/game/types';

const props = defineProps<{
  snapshot: HudSnapshot;
}>();

const emit = defineEmits<{
  canvasReady: [canvas: HTMLCanvasElement | null];
  toggleZoom: [];
  setCanvasWaypoint: [payload: { offsetX: number; offsetY: number }];
  clearWaypoint: [];
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);

const modeLabel = computed(() => {
  if (props.snapshot.mode === LocomotionMode.Transit) {
    if (props.snapshot.transitKind === 'cableway') {
      return '空中索道';
    }
    if (props.snapshot.transitKind === 'ferry') {
      return props.snapshot.lightingPreset === 'day' ? '江面游船' : '江面夜游';
    }
    return '轨道乘行';
  }
  return props.snapshot.mode === LocomotionMode.Driving ? '载具驾驶' : '街头漫游';
});

/** 根据重庆渝中半岛真实测绘海拔划分当前所处的立体空间层级 */
const stratumLabel = computed(() => {
  const alt = props.snapshot.elevationMeters;
  if (alt < 190) {
    return '滨江层';
  }
  if (alt < 228) {
    return '半山层';
  }
  return '山脊平街层';
});

const deltaElevText = computed(() => {
  const dh = props.snapshot.radarNav.deltaElevationMeters;
  if (Math.abs(dh) <= 2) {
    return '同层';
  }
  return dh > 0 ? `上坡 +${dh}m` : `下坡 ${dh}m`;
});

function handleCanvasClick(event: MouseEvent): void {
  emit('setCanvasWaypoint', {
    offsetX: event.offsetX,
    offsetY: event.offsetY,
  });
}

onMounted(() => {
  emit('canvasReady', canvasRef.value);
});

onBeforeUnmount(() => {
  emit('canvasReady', null);
});
</script>

<template>
  <section
    class="gta-radar-shell"
    :class="{ 'is-peninsula': snapshot.radarZoomMode === 'peninsula' }"
  >
    <header class="radar-topbar">
      <div class="radar-status-left">
        <span
          class="mode-pill"
          :class="{
            'is-driving': snapshot.mode === LocomotionMode.Driving,
            'is-transit': snapshot.mode === LocomotionMode.Transit,
          }"
        >
          {{ modeLabel }}
        </span>
        <span class="stratum-tag">{{ stratumLabel }}</span>
        <span class="alt-readout">{{ snapshot.elevationMeters.toFixed(1) }}m</span>
      </div>

      <button
        type="button"
        class="zoom-toggle-btn"
        title="切换雷达视野范围 (快捷键 M)"
        @click.stop="emit('toggleZoom')"
      >
        {{ snapshot.radarZoomMode === 'peninsula' ? '半岛全景 [M]' : '3D街区 [M]' }}
      </button>
    </header>

    <div class="layer-legend-bar">
      <span class="legend-item"><span class="legend-dot is-upper" />高架/跨江桥</span>
      <span class="legend-item"><span class="legend-dot is-grade" />同层</span>
      <span class="legend-item"><span class="legend-dot is-steps" />梯坎</span>
    </div>

    <div class="radar-viewport">
      <canvas
        ref="canvasRef"
        class="radar-canvas"
        @click.stop="handleCanvasClick"
        @contextmenu.prevent="emit('clearWaypoint')"
      />
    </div>

    <footer class="radar-footer">
      <div class="tactical-bars">
        <span
          class="bar-seg is-primary"
          :class="{ 'is-driving': snapshot.mode === LocomotionMode.Driving }"
        />
        <span class="bar-seg is-secondary" />
      </div>

      <div v-if="snapshot.radarNav.active" class="gps-strip">
        <svg
          class="gps-icon"
          :class="{ 'is-unreachable': !snapshot.radarNav.reachable }"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <path d="M12 2L4.5 20.3l.7.7L12 18l6.8 3 .7-.7z" stroke-linejoin="round" />
        </svg>
        <span class="gps-target">{{ snapshot.radarNav.targetLabel }}</span>
        <template v-if="snapshot.radarNav.reachable && snapshot.radarNav.distanceMeters !== null">
          <span class="gps-dist">{{ snapshot.radarNav.distanceMeters }}m</span>
          <span class="gps-elev">{{ deltaElevText }}</span>
        </template>
        <span v-else class="gps-unreachable">不可达</span>
        <button
          type="button"
          class="gps-clear-btn"
          title="清除导航路线"
          @click.stop="emit('clearWaypoint')"
        >
          <svg viewBox="0 0 16 16" width="11" height="11" stroke="currentColor" stroke-width="2">
            <path d="M4 4l8 8M12 4l-8 8" stroke-linecap="round" />
          </svg>
        </button>
      </div>

      <div v-else class="coord-strip">
        <span>X {{ snapshot.posX.toFixed(0) }} · Z {{ snapshot.posZ.toFixed(0) }}</span>
        <span class="coord-hint">点击雷达画面规划 3D 导航</span>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.gta-radar-shell {
  pointer-events: auto;
  width: 296px;
  display: flex;
  flex-direction: column;
  background: rgba(11, 18, 32, 0.84);
  backdrop-filter: blur(14px);
  border: 1px solid rgba(248, 250, 252, 0.16);
  border-radius: 10px;
  overflow: hidden;
  box-shadow: 0 12px 32px rgba(2, 6, 23, 0.55);
  transition: width 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.gta-radar-shell.is-peninsula {
  width: 376px;
}

.radar-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  background: rgba(15, 23, 42, 0.92);
  border-bottom: 1px solid rgba(248, 250, 252, 0.1);
}

.radar-status-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mode-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 4px;
  background: rgba(248, 250, 252, 0.1);
  color: var(--cq-hud-text-primary);
  white-space: nowrap;
}

.mode-pill.is-driving {
  background: var(--cq-accent-amber-soft);
  color: var(--cq-accent-amber);
}

.mode-pill.is-transit {
  background: var(--cq-accent-emerald-soft);
  color: var(--cq-accent-emerald);
}

.stratum-tag {
  font-size: 11px;
  color: var(--cq-hud-text-secondary);
  white-space: nowrap;
}

.alt-readout {
  font-family: var(--cq-font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--cq-accent-emerald);
  white-space: nowrap;
}

.zoom-toggle-btn {
  cursor: pointer;
  font-family: var(--cq-font-mono);
  font-size: 11px;
  color: var(--cq-hud-text-secondary);
  background: rgba(248, 250, 252, 0.06);
  border: 1px solid rgba(248, 250, 252, 0.14);
  border-radius: 4px;
  padding: 2px 7px;
  white-space: nowrap;
  transition: all 140ms ease;
}

.zoom-toggle-btn:hover {
  color: var(--cq-accent-amber);
  border-color: rgba(245, 158, 11, 0.5);
  background: var(--cq-accent-amber-soft);
}

.radar-viewport {
  position: relative;
  width: 100%;
  height: 186px;
  overflow: hidden;
  background: #081b28;
  transition: height 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.gta-radar-shell.is-peninsula .radar-viewport {
  height: 242px;
}

.radar-canvas {
  display: block;
  width: 100%;
  height: 100%;
  cursor: crosshair;
}

.layer-legend-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 10px;
  background: rgba(10, 18, 32, 0.9);
  border-bottom: 1px solid rgba(248, 250, 252, 0.08);
  font-size: 10px;
  color: rgba(203, 213, 225, 0.78);
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.legend-dot {
  display: inline-block;
  width: 8px;
  height: 3px;
  border-radius: 1px;
}

.legend-dot.is-upper {
  background: #fbbf24;
}

.legend-dot.is-grade {
  background: #cbd5e1;
}

.legend-dot.is-steps {
  background: #f59e0b;
}

.radar-footer {
  display: flex;
  flex-direction: column;
  background: rgba(15, 23, 42, 0.94);
  border-top: 1px solid rgba(248, 250, 252, 0.1);
}

.tactical-bars {
  display: grid;
  grid-template-columns: 1.4fr 1fr;
  gap: 3px;
  padding: 3px 6px 0;
}

.bar-seg {
  height: 3px;
  border-radius: 1.5px;
}

.bar-seg.is-primary {
  background: #10b981;
}

.bar-seg.is-primary.is-driving {
  background: #f59e0b;
}

.bar-seg.is-secondary {
  background: #38bdf8;
}

.gps-strip,
.coord-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 10px 7px;
  font-size: 11px;
}

.gps-icon {
  width: 13px;
  height: 13px;
  color: #38bdf8;
  flex-shrink: 0;
}

.gps-icon.is-unreachable {
  color: #f87171;
}

.gps-unreachable {
  font-family: var(--cq-font-mono);
  font-size: 10.5px;
  font-weight: 600;
  color: #fca5a5;
  white-space: nowrap;
}

.gps-target {
  color: var(--cq-hud-text-primary);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.gps-dist {
  font-family: var(--cq-font-mono);
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  color: #38bdf8;
  white-space: nowrap;
}

.gps-elev {
  font-family: var(--cq-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 10.5px;
  color: var(--cq-accent-amber);
  white-space: nowrap;
}

.gps-clear-btn {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 4px;
  border: 1px solid rgba(248, 250, 252, 0.14);
  background: rgba(248, 250, 252, 0.06);
  color: var(--cq-hud-text-muted);
  flex-shrink: 0;
}

.gps-clear-btn:hover {
  color: #f8fafc;
  border-color: rgba(239, 68, 68, 0.55);
  background: rgba(239, 68, 68, 0.2);
}

.coord-strip {
  font-family: var(--cq-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--cq-hud-text-muted);
}

.coord-hint {
  font-family: var(--cq-font-sans);
  font-size: 10.5px;
  color: rgba(148, 163, 184, 0.78);
}

@media (max-height: 780px) {
  .gta-radar-shell {
    width: 246px;
  }

  .gta-radar-shell.is-peninsula {
    width: 298px;
  }

  .radar-viewport {
    height: 120px;
  }

  .gta-radar-shell.is-peninsula .radar-viewport {
    height: 158px;
  }

  .radar-topbar {
    padding: 5px 7px;
    gap: 4px;
  }

  .radar-status-left {
    gap: 4px;
    overflow: hidden;
  }

  .mode-pill {
    font-size: 10px;
    padding: 1px 5px;
  }

  .stratum-tag {
    display: none;
  }

  .alt-readout {
    font-size: 10.5px;
  }

  .zoom-toggle-btn {
    flex-shrink: 0;
    font-size: 10px;
    padding: 2px 5px;
  }

  .coord-hint {
    display: none;
  }
}
</style>
