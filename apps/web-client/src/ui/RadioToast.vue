<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';

const props = defineProps<{
  freq: string;
  name: string;
  active: boolean;
  toastSeq: number;
}>();

const visible = ref(false);
let hideTimer = 0;

watch(
  () => props.toastSeq,
  (nextSeq) => {
    if (nextSeq <= 0) {
      return;
    }
    visible.value = true;
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      visible.value = false;
    }, 2900);
  },
);

onBeforeUnmount(() => {
  window.clearTimeout(hideTimer);
});
</script>

<template>
  <transition name="slide-fade">
    <div v-if="visible" class="radio-toast">
      <div class="eq-bars" :class="{ 'is-playing': active }" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <div class="radio-copy">
        <span class="radio-freq">{{ freq }} · [Q] 切台</span>
        <strong class="radio-name">{{ name }}</strong>
      </div>
    </div>
  </transition>
</template>

<style scoped>
.radio-toast {
  position: fixed;
  top: 72px;
  right: 26px;
  display: inline-flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-radius: 10px;
  background: rgba(9, 14, 24, 0.82);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(56, 189, 248, 0.36);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  pointer-events: none;
  z-index: 19;
}

.eq-bars {
  display: flex;
  align-items: flex-end;
  gap: 3px;
  height: 18px;
}

.eq-bars span {
  width: 3px;
  height: 4px;
  border-radius: 2px;
  background: #64748b;
}

.eq-bars.is-playing span {
  background: #38bdf8;
  animation: eqPulse 0.72s ease-in-out infinite alternate;
}

.eq-bars.is-playing span:nth-child(2) {
  animation-delay: 0.18s;
}

.eq-bars.is-playing span:nth-child(3) {
  animation-delay: 0.36s;
}

@keyframes eqPulse {
  from { height: 4px; }
  to { height: 17px; }
}

.radio-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.radio-freq {
  font-family: var(--cq-font-mono);
  font-size: 10.5px;
  letter-spacing: 0.08em;
  color: #7dd3fc;
}

.radio-name {
  font-size: 13px;
  font-weight: 600;
  color: #f8fafc;
}

.slide-fade-enter-active,
.slide-fade-leave-active {
  transition: opacity 220ms ease, transform 220ms ease;
}

.slide-fade-enter-from,
.slide-fade-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}
</style>
