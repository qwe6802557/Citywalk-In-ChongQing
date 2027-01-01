<script setup lang="ts">
import { LocomotionMode } from '@chongqing/protocol';
import type { DrivableVehicleId } from '@/engine/entities/vehicle/VehicleCatalog';
import { PHOTO_ALBUM_LANDMARKS } from '@/engine/gameplay/photo/PhotoCatalog';
import type { RaceCourseSpec } from '@/engine/gameplay/race/RaceCourseCatalog';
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
  rescueVehicle: [];
  togglePhotoMode: [];
  cycleRadio: [];
  startRace: [courseId: RaceCourseSpec['id']];
  abortRace: [];
  cycleTransit: [];
  toggleRadarZoom: [];
  toggleTelemetry: [];
  jumpLandmark: [index: number];
  routeLandmark: [index: number];
}>();

const VIEWPOINT_ONLY_IDS = new Set(['raffles', 'yangtze_cableway']);

function formatBestTime(sec: number | null): string {
  if (sec === null) {
    return '未挑战';
  }
  const m = Math.floor(sec / 60);
  const s = (sec - m * 60).toFixed(2).padStart(5, '0');
  return `${String(m).padStart(2, '0')}:${s}`;
}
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
                <span v-if="VIEWPOINT_ONLY_IDS.has(lm.id)" class="row-tag">观景点</span>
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

          <div class="section-label section-gap">
            山城七大名片打卡图鉴 · {{ snapshot.photoMode.unlockedIds.length }}/{{ snapshot.photoMode.totalLandmarks }}
          </div>
          <div class="album-grid">
            <span
              v-for="item in PHOTO_ALBUM_LANDMARKS"
              :key="item.id"
              class="album-chip"
              :class="{ 'is-unlocked': snapshot.photoMode.unlockedIds.includes(item.id) }"
              :title="item.subtitle"
            >
              {{ item.name }}
            </span>
          </div>

          <div class="section-label section-gap">渝中极速限时挑战 · [N] 启停</div>
          <div class="race-list">
            <div
              v-for="course in snapshot.timeTrial.courses"
              :key="course.id"
              class="race-card"
            >
              <div class="race-card-info">
                <strong class="race-card-name">{{ course.name }}</strong>
                <span class="race-card-meta">
                  {{ (course.lengthMeters / 1000).toFixed(2) }} km · 最佳 {{ formatBestTime(course.bestSeconds) }}
                </span>
              </div>
              <button
                type="button"
                class="row-btn is-primary"
                @click="emit('startRace', course.id)"
              >
                发车
              </button>
            </div>
          </div>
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

            <button type="button" class="control-row" @click="emit('togglePhotoMode')">
              <span class="ctrl-name">自由拍照打卡与 5 款重庆电影滤镜</span>
              <span class="ctrl-val is-on">立即取景 · [C]</span>
            </button>

            <button type="button" class="control-row" @click="emit('cycleRadio')">
              <span class="ctrl-name">山城车载电台（车内外 3D 透传）</span>
              <span
                class="ctrl-val"
                :class="{ 'is-on': snapshot.radio.stationId !== 'off' }"
              >
                {{ snapshot.radio.freq }} · [Q]
              </span>
            </button>

            <button type="button" class="control-row" @click="emit('rescueVehicle')">
              <span class="ctrl-name">翻车扶正与最近平坦车道脱困救援</span>
              <span class="ctrl-val">立即复位 · [U]</span>
            </button>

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
        <span>1–6 地标</span>
        <span>WASD 移动/驾驶</span>
        <span>Space 跳跃/手刹</span>
        <span>F 上下车</span>
        <span>G 换车</span>
        <span>E 鸣笛</span>
        <span>U 脱困救援</span>
        <span>K 修车</span>
        <span>H 车灯</span>
        <span>L 昼夜</span>
        <span>R 细雨</span>
        <span>T 立体交通</span>
        <span>C 拍照</span>
        <span>Q 电台</span>
        <span>N 计时赛</span>
        <span>M 雷达</span>
        <span>V 静音</span>
        <span>P 遥测</span>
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
  width: min(880px, calc(100vw - 48px));
  max-height: calc(100vh - 36px);
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(148, 163, 184, 0.36) rgba(15, 23, 42, 0.4);
  background: rgba(11, 17, 30, 0.94);
  border: 1px solid rgba(248, 250, 252, 0.14);
  border-radius: 12px;
  padding: 22px 26px;
  box-shadow: 0 28px 64px rgba(0, 0, 0, 0.65);
}

.tactical-sheet::-webkit-scrollbar {
  width: 7px;
}

.tactical-sheet::-webkit-scrollbar-track {
  background: rgba(15, 23, 42, 0.42);
  border-radius: 999px;
}

.tactical-sheet::-webkit-scrollbar-thumb {
  background: rgba(148, 163, 184, 0.36);
  border-radius: 999px;
}

.tactical-sheet::-webkit-scrollbar-thumb:hover {
  background: rgba(245, 158, 11, 0.55);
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

.row-tag {
  font-family: var(--cq-font-mono);
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  color: #cbd5e1;
  background: rgba(148, 163, 184, 0.14);
  border: 1px solid rgba(148, 163, 184, 0.3);
  white-space: nowrap;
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

.section-gap {
  margin-top: 16px;
}

.album-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.album-chip {
  font-size: 11px;
  padding: 4px 9px;
  border-radius: 999px;
  background: rgba(248, 250, 252, 0.04);
  border: 1px solid rgba(248, 250, 252, 0.1);
  color: rgba(148, 163, 184, 0.72);
}

.album-chip.is-unlocked {
  background: rgba(245, 158, 11, 0.18);
  border-color: rgba(245, 158, 11, 0.55);
  color: #fde68a;
}

.race-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.race-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 8px;
  background: rgba(248, 250, 252, 0.035);
  border: 1px solid rgba(248, 250, 252, 0.08);
}

.race-card-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.race-card-name {
  font-size: 12.5px;
  color: var(--cq-hud-text-primary);
}

.race-card-meta {
  font-family: var(--cq-font-mono);
  font-size: 11px;
  color: var(--cq-hud-text-muted);
}

.key-legend {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px 14px;
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid rgba(248, 250, 252, 0.1);
  font-family: var(--cq-font-mono);
  font-size: 11px;
  color: rgba(226, 232, 240, 0.86);
}

@media (max-height: 780px) {
  .tactical-sheet {
    padding: 15px 20px;
  }

  .sheet-header {
    padding-bottom: 10px;
  }

  .sheet-title {
    font-size: 17px;
  }

  .sheet-grid {
    gap: 18px;
    margin-top: 12px;
  }

  .section-label {
    margin-bottom: 7px;
  }

  .section-gap {
    margin-top: 10px;
  }

  .landmark-list,
  .control-list,
  .race-list {
    gap: 5px;
  }

  .landmark-row,
  .control-row,
  .race-card,
  .garage-box {
    padding: 6px 10px;
  }

  .ctrl-name,
  .row-name {
    font-size: 12.5px;
  }

  .key-legend {
    margin-top: 10px;
    padding-top: 9px;
    font-size: 10.5px;
    gap: 4px 12px;
  }
}
</style>
