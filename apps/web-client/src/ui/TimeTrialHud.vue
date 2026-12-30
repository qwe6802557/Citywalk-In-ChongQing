<script setup lang="ts">
import { computed } from 'vue';
import type { RaceCourseSpec } from '@/engine/gameplay/race/RaceCourseCatalog';
import type { TimeTrialSnapshot } from '@/engine/gameplay/race/TimeTrialManager';

const props = defineProps<{
  trial: TimeTrialSnapshot;
}>();

const emit = defineEmits<{
  restart: [courseId: RaceCourseSpec['id']];
  abort: [];
}>();

function formatClock(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const whole = Math.floor(rem);
  const centis = Math.floor((rem - whole) * 100);
  return `${String(mins).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

const medalLabel = computed(() => {
  switch (props.trial.medal) {
    case 'gold':
      return '金牌车神';
    case 'silver':
      return '银牌速通';
    case 'bronze':
      return '铜牌完赛';
    default:
      return '完成挑战';
  }
});
</script>

<template>
  <div v-if="trial.state !== 'idle'" class="trial-layer">
    <div v-if="trial.state === 'countdown'" class="countdown-banner">
      <div class="countdown-title">{{ trial.courseName }}</div>
      <div class="countdown-digit">{{ trial.countdownDigit }}</div>
      <div class="countdown-sub">引擎就绪 · 准备全油门发车</div>
    </div>

    <div v-if="trial.state === 'countdown' || trial.state === 'racing'" class="race-top-strip">
      <div class="race-name">{{ trial.courseName }}</div>
      <div class="race-timer">{{ formatClock(trial.elapsedSeconds) }}</div>
      <div class="race-progress">
        检查点 {{ trial.passedCount }} / {{ trial.totalCheckpoints }}
      </div>
      <button type="button" class="race-abort-btn" @click="emit('abort')">
        中止 [N]
      </button>
    </div>

    <div v-if="trial.state === 'finished'" class="finish-card">
      <div class="finish-kicker">TIME TRIAL COMPLETE</div>
      <h3 class="finish-title">{{ trial.courseName }}</h3>
      <div class="finish-medal" :class="`medal-${trial.medal}`">
        {{ medalLabel }}
        <span v-if="trial.isNewBest" class="new-best-tag">NEW BEST</span>
      </div>
      <div class="finish-stats">
        <div>
          <span class="stat-label">完赛用时</span>
          <strong class="stat-val">{{ formatClock(trial.elapsedSeconds) }}</strong>
        </div>
        <div>
          <span class="stat-label">最高极速</span>
          <strong class="stat-val">{{ trial.peakSpeedKmh }} KM/H</strong>
        </div>
      </div>
      <div class="finish-actions">
        <button type="button" class="btn-retry" @click="emit('restart', trial.courseId)">
          再次挑战
        </button>
        <button type="button" class="btn-close" @click="emit('abort')">
          返回自由漫游
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.trial-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  z-index: 18;
}

.race-top-strip {
  margin-top: 20px;
  display: inline-flex;
  align-items: center;
  gap: 16px;
  padding: 8px 18px;
  border-radius: 999px;
  background: rgba(9, 14, 24, 0.76);
  backdrop-filter: blur(10px);
  border: 1px solid rgba(245, 158, 11, 0.45);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  pointer-events: auto;
}

.race-name {
  font-size: 12.5px;
  font-weight: 600;
  color: #fde68a;
}

.race-timer {
  font-family: var(--cq-font-mono);
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: #f8fafc;
}

.race-progress {
  font-family: var(--cq-font-mono);
  font-size: 12px;
  color: #7dd3fc;
}

.race-abort-btn {
  cursor: pointer;
  padding: 3px 10px;
  border-radius: 999px;
  background: rgba(239, 68, 68, 0.16);
  border: 1px solid rgba(239, 68, 68, 0.42);
  color: #fecaca;
  font-family: var(--cq-font-mono);
  font-size: 11px;
}

.countdown-banner {
  position: fixed;
  top: 32%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 18px 34px 20px;
  border-radius: 14px;
  background: rgba(8, 13, 24, 0.9);
  backdrop-filter: blur(14px);
  border: 1px solid rgba(245, 158, 11, 0.42);
  box-shadow: 0 18px 46px rgba(0, 0, 0, 0.62);
  text-shadow: 0 6px 22px rgba(0, 0, 0, 0.85);
}

.countdown-title {
  font-size: 15px;
  font-weight: 600;
  color: #fde68a;
  letter-spacing: 0.12em;
}

.countdown-digit {
  font-family: var(--cq-font-mono);
  font-size: 92px;
  font-weight: 800;
  line-height: 1;
  color: #fbbf24;
}

.countdown-sub {
  font-size: 12.5px;
  color: rgba(241, 245, 249, 0.9);
}

.finish-card {
  margin-top: 16vh;
  pointer-events: auto;
  width: min(390px, calc(100vw - 40px));
  padding: 24px 26px;
  border-radius: 14px;
  background: rgba(11, 17, 30, 0.92);
  backdrop-filter: blur(14px);
  border: 1px solid rgba(245, 158, 11, 0.52);
  box-shadow: 0 28px 64px rgba(0, 0, 0, 0.65);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.finish-kicker {
  font-family: var(--cq-font-mono);
  font-size: 10.5px;
  letter-spacing: 0.2em;
  color: #f59e0b;
}

.finish-title {
  font-size: 18px;
  font-weight: 600;
  color: #f8fafc;
}

.finish-medal {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 14px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 700;
}

.medal-gold { background: rgba(245, 158, 11, 0.22); color: #fde68a; border: 1px solid rgba(245, 158, 11, 0.55); }
.medal-silver { background: rgba(148, 163, 184, 0.2); color: #e2e8f0; border: 1px solid rgba(203, 213, 225, 0.5); }
.medal-bronze { background: rgba(234, 88, 12, 0.2); color: #fed7aa; border: 1px solid rgba(251, 146, 60, 0.5); }
.medal-none { background: rgba(56, 189, 248, 0.16); color: #bae6fd; border: 1px solid rgba(56, 189, 248, 0.45); }

.new-best-tag {
  font-family: var(--cq-font-mono);
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 4px;
  background: #10b981;
  color: #042f2e;
}

.finish-stats {
  width: 100%;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  padding: 12px 0;
  border-top: 1px solid rgba(248, 250, 252, 0.1);
  border-bottom: 1px solid rgba(248, 250, 252, 0.1);
  text-align: center;
}

.stat-label {
  display: block;
  font-size: 11px;
  color: #94a3b8;
  margin-bottom: 4px;
}

.stat-val {
  font-family: var(--cq-font-mono);
  font-size: 17px;
  color: #f8fafc;
}

.finish-actions {
  display: flex;
  gap: 10px;
  width: 100%;
}

.btn-retry,
.btn-close {
  flex: 1;
  cursor: pointer;
  padding: 8px 12px;
  border-radius: 7px;
  font-size: 12.5px;
  font-weight: 600;
}

.btn-retry {
  background: linear-gradient(135deg, #f59e0b, #ea580c);
  border: none;
  color: #090e18;
}

.btn-close {
  background: rgba(248, 250, 252, 0.08);
  border: 1px solid rgba(248, 250, 252, 0.18);
  color: #e2e8f0;
}
</style>
