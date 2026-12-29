<script setup lang="ts">
import { LocomotionMode } from '@chongqing/protocol';
import type { DrivableVehicleId } from '@/engine/entities/vehicle/VehicleCatalog';
import type { HudSnapshot } from '@/game/types';

defineProps<{
  snapshot: HudSnapshot;
}>();

const emit = defineEmits<{
  close: [];
  toggleLighting: [];
  toggleHeadlights: [];
  toggleAudioMuted: [];
  toggleWeather: [];
  selectVehicle: [vehicleId: DrivableVehicleId];
  repairVehicle: [];
  cycleTransit: [];
  toggleRadarZoom: [];
  toggleTelemetry: [];
  jumpLandmark: [index: number];
  routeLandmark: [index: number];
}>();
</script>

<template>
  <div class="tactical-backdrop" @click.self="emit('close')">
    <section class="tactical-sheet">
      <header class="sheet-header">
        <div>
          <div class="sheet-kicker">CITYWALK · CHONGQING</div>
          <h2 class="sheet-title">渝中半岛立体导览与系统控制</h2>
        </div>
        <button type="button" class="close-btn" @click="emit('close')">
          返回街区 [Tab / Esc]
        </button>
      </header>

      <div class="sheet-grid">
        <div class="sheet-column">
          <div class="section-label">核心地标巡礼 · 按 1–6 键快速瞬移</div>
          <ul class="landmark-list">
            <li
              v-for="(lm, idx) in snapshot.landmarks"
              :key="lm.id"
              class="landmark-row"
            >
              <div class="landmark-info">
                <span class="row-index">0{{ idx + 1 }}</span>
                <span class="row-name">{{ lm.label }}</span>
              </div>
              <div class="row-actions">
                <button
                  type="button"
                  class="row-btn is-primary"
                  @click="emit('jumpLandmark', idx)"
                >
                  前往
                </button>
                <button
                  type="button"
                  class="row-btn"
                  @click="emit('routeLandmark', idx)"
                >
                  GPS 路线
                </button>
              </div>
            </li>
          </ul>
        </div>

        <div class="sheet-column">
          <div class="section-label">山城环境与载具体验</div>
          <div class="control-list">
            <button type="button" class="control-row" @click="emit('toggleLighting')">
              <span class="ctrl-name">昼夜天光与万家灯火</span>
              <span class="ctrl-val">
                {{ snapshot.lightingPreset === 'dusk' ? '鎏金暮色' : '晴朗日光' }} · [L]
              </span>
            </button>

            <button type="button" class="control-row" @click="emit('toggleWeather')">
              <span class="ctrl-name">山城动态天气与湿滑反光路面</span>
              <span class="ctrl-val" :class="{ 'is-on': snapshot.weatherPreset === 'rain' }">
                {{ snapshot.weatherPreset === 'rain' ? '山城细雨' : '晴朗微雾' }} · [R]
              </span>
            </button>

            <button type="button" class="control-row is-action" @click="emit('cycleTransit')">
              <span class="ctrl-name">穿楼轻轨 / 长江索道 / 两江夜游</span>
              <span
                class="ctrl-pill"
                :class="{ 'is-on': snapshot.mode === LocomotionMode.Transit }"
              >
                {{ snapshot.mode === LocomotionMode.Transit ? '观景中 / 切换' : '立即乘行' }} · [T]
              </span>
            </button>

            <div class="garage-box">
              <div class="garage-head">
                <span class="ctrl-name">山城车库 · 可驾驶车种切换 [G]</span>
                <button
                  v-if="snapshot.vehicleIntegrity < 100"
                  type="button"
                  class="repair-chip"
                  @click="emit('repairVehicle')"
                >
                  耐久 {{ snapshot.vehicleIntegrity }}% · 修复 [K]
                </button>
                <span v-else class="ctrl-val is-ok">完好 100%</span>
              </div>
              <div class="vehicle-pills">
                <button
                  v-for="veh in snapshot.availableVehicles"
                  :key="veh.id"
                  type="button"
                  class="veh-pill"
                  :class="{ 'is-active': snapshot.vehicleId === veh.id }"
                  @click="emit('selectVehicle', veh.id)"
                >
                  {{ veh.shortTag }}
                </button>
              </div>
            </div>

            <button type="button" class="control-row" @click="emit('toggleHeadlights')">
              <span class="ctrl-name">载具双聚光远光大灯</span>
              <span class="ctrl-val" :class="{ 'is-on': snapshot.headlightsOn }">
                {{ snapshot.headlightsOn ? '已开启' : '已关闭' }} · [H]
              </span>
            </button>

            <button type="button" class="control-row" @click="emit('toggleAudioMuted')">
              <span class="ctrl-name">3D 空间环境音效（引擎 / 轻轨 / 江风）</span>
              <span
                class="ctrl-val"
                :class="{ 'is-on': !snapshot.audioMuted && snapshot.audioUnlocked }"
              >
                {{
                  snapshot.audioMuted
                    ? '已静音'
                    : snapshot.audioUnlocked
                      ? '运行中'
                      : '点击画面唤醒'
                }} · [V]
              </span>
            </button>

            <button type="button" class="control-row" @click="emit('toggleRadarZoom')">
              <span class="ctrl-name">左下角 3D 立体雷达视野</span>
              <span class="ctrl-val">
                {{ snapshot.radarZoomMode === 'peninsula' ? '半岛全景' : '3D 街区' }} · [M]
              </span>
            </button>

            <button type="button" class="control-row" @click="emit('toggleTelemetry')">
              <span class="ctrl-name">右上角性能遥测（FPS / 渲染后端）</span>
              <span class="ctrl-val" :class="{ 'is-on': snapshot.showTelemetry }">
                {{ snapshot.showTelemetry ? '显示' : '隐藏' }} · [P]
              </span>
            </button>
          </div>
        </div>
      </div>

      <div class="key-legend">
        <span>WASD 移动/驾驶</span>
        <span>Space 跳跃/手刹</span>
        <span>F 上下车</span>
        <span>G 换车</span>
        <span>R 细雨</span>
        <span>K 修车</span>
        <span>T 轨道/索道/渡轮</span>
      </div>
    </section>
  </div>
</template>

<style scoped>
.tactical-backdrop {
  position: fixed;
  inset: 0;
  pointer-events: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(6, 10, 19, 0.62);
  backdrop-filter: blur(12px);
  z-index: 40;
}

.tactical-sheet {
  width: min(820px, calc(100vw - 48px));
  background: rgba(11, 17, 30, 0.92);
  border: 1px solid rgba(248, 250, 252, 0.14);
  border-radius: 12px;
  padding: 26px 28px;
  box-shadow: 0 28px 64px rgba(0, 0, 0, 0.65);
}

.sheet-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  padding-bottom: 18px;
  border-bottom: 1px solid rgba(248, 250, 252, 0.1);
}

.sheet-kicker {
  font-family: var(--cq-font-mono);
  font-size: 11px;
  letter-spacing: 0.2em;
  color: var(--cq-accent-amber);
  margin-bottom: 4px;
}

.sheet-title {
  font-size: 19px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--cq-hud-text-primary);
}

.close-btn {
  cursor: pointer;
  font-family: var(--cq-font-mono);
  font-size: 12px;
  color: var(--cq-hud-text-secondary);
  background: rgba(248, 250, 252, 0.06);
  border: 1px solid rgba(248, 250, 252, 0.14);
  border-radius: 6px;
  padding: 6px 12px;
  transition: border-color 140ms ease, color 140ms ease;
}

.close-btn:hover {
  color: var(--cq-hud-text-primary);
  border-color: rgba(245, 158, 11, 0.55);
}

.sheet-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 28px;
  margin-top: 20px;
}

.section-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.1em;
  color: var(--cq-hud-text-muted);
  margin-bottom: 12px;
}

.landmark-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.landmark-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(248, 250, 252, 0.035);
  border: 1px solid rgba(248, 250, 252, 0.07);
}

.landmark-info {
  display: flex;
  align-items: center;
  gap: 10px;
}

.row-index {
  font-family: var(--cq-font-mono);
  font-size: 11px;
  color: var(--cq-accent-amber);
}

.row-name {
  font-size: 13.5px;
  color: var(--cq-hud-text-primary);
}

.row-actions {
  display: flex;
  gap: 6px;
}

.row-btn {
  cursor: pointer;
  font-family: var(--cq-font-sans);
  font-size: 11.5px;
  color: var(--cq-hud-text-secondary);
  background: rgba(248, 250, 252, 0.05);
  border: 1px solid rgba(248, 250, 252, 0.12);
  border-radius: 5px;
  padding: 4px 10px;
  transition: all 130ms ease;
}

.row-btn:hover {
  color: var(--cq-hud-text-primary);
  border-color: rgba(248, 250, 252, 0.35);
}

.row-btn.is-primary {
  background: rgba(245, 158, 11, 0.14);
  border-color: rgba(245, 158, 11, 0.42);
  color: var(--cq-accent-amber);
}

.row-btn.is-primary:hover {
  background: rgba(245, 158, 11, 0.25);
}

.control-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.control-row {
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(248, 250, 252, 0.035);
  border: 1px solid rgba(248, 250, 252, 0.07);
  color: var(--cq-hud-text-primary);
  font-family: var(--cq-font-sans);
  text-align: left;
  transition: border-color 140ms ease, background-color 140ms ease;
}

.control-row:hover {
  background: rgba(248, 250, 252, 0.07);
  border-color: rgba(248, 250, 252, 0.2);
}

.ctrl-name {
  font-size: 13px;
  color: var(--cq-hud-text-secondary);
}

.control-row.is-action {
  border-color: rgba(16, 185, 129, 0.28);
  background: rgba(16, 185, 129, 0.06);
}

.ctrl-pill {
  font-family: var(--cq-font-mono);
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 4px;
  color: #a7f3d0;
  background: rgba(16, 185, 129, 0.22);
  border: 1px solid rgba(52, 211, 153, 0.45);
}

.ctrl-pill.is-on {
  color: #fde68a;
  background: rgba(245, 158, 11, 0.22);
  border-color: rgba(245, 158, 11, 0.5);
}

.ctrl-val {
  font-family: var(--cq-font-mono);
  font-size: 12px;
  color: rgba(226, 232, 240, 0.9);
}

.ctrl-val.is-on {
  color: var(--cq-accent-amber);
}

.ctrl-val.is-ok {
  color: var(--cq-accent-emerald);
}

.garage-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(248, 250, 252, 0.035);
  border: 1px solid rgba(248, 250, 252, 0.08);
}

.garage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.repair-chip {
  cursor: pointer;
  font-family: var(--cq-font-mono);
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 4px;
  color: #fecaca;
  background: rgba(239, 68, 68, 0.22);
  border: 1px solid rgba(239, 68, 68, 0.5);
}

.vehicle-pills {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}

.veh-pill {
  cursor: pointer;
  font-family: var(--cq-font-sans);
  font-size: 11.5px;
  padding: 5px 6px;
  border-radius: 5px;
  color: var(--cq-hud-text-secondary);
  background: rgba(248, 250, 252, 0.05);
  border: 1px solid rgba(248, 250, 252, 0.12);
  transition: all 130ms ease;
}

.veh-pill:hover {
  color: var(--cq-hud-text-primary);
  border-color: rgba(248, 250, 252, 0.35);
}

.veh-pill.is-active {
  color: var(--cq-accent-amber);
  background: rgba(245, 158, 11, 0.16);
  border-color: rgba(245, 158, 11, 0.52);
}

.key-legend {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px 20px;
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid rgba(248, 250, 252, 0.1);
  font-family: var(--cq-font-mono);
  font-size: 11.5px;
  color: rgba(226, 232, 240, 0.86);
}
</style>
