<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';

const props = defineProps<{
  districtName: string;
  elevationMeters: number;
}>();

const visible = ref<boolean>(true);
let hideTimer: number | null = null;

function triggerReveal(): void {
  visible.value = true;
  if (hideTimer !== null) {
    window.clearTimeout(hideTimer);
  }
  hideTimer = window.setTimeout(() => {
    visible.value = false;
    hideTimer = null;
  }, 3800);
}

watch(
  () => props.districtName,
  () => {
    triggerReveal();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (hideTimer !== null) {
    window.clearTimeout(hideTimer);
  }
});
</script>

<template>
  <transition name="cinema-fade">
    <div v-if="visible" class="district-cinema-title">
      <div class="kicker">CHONGQING · YUZHONG · {{ elevationMeters.toFixed(0) }}M</div>
      <div class="title-text">{{ districtName }}</div>
      <div class="hairline" />
    </div>
  </transition>
</template>

<style scoped>
.district-cinema-title {
  pointer-events: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 2px 0;
  text-shadow: 0 2px 16px rgba(2, 6, 23, 0.85);
}

.kicker {
  font-family: var(--cq-font-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.22em;
  color: rgba(245, 158, 11, 0.9);
}

.title-text {
  font-size: 20px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: rgba(248, 250, 252, 0.96);
}

.hairline {
  width: 68px;
  height: 1.5px;
  margin-top: 2px;
  background: linear-gradient(90deg, rgba(245, 158, 11, 0.85), rgba(245, 158, 11, 0));
}

.cinema-fade-enter-active {
  transition: opacity 420ms ease, transform 420ms cubic-bezier(0.22, 1, 0.36, 1);
}

.cinema-fade-leave-active {
  transition: opacity 700ms ease, transform 700ms ease;
}

.cinema-fade-enter-from {
  opacity: 0;
  transform: translateY(-6px);
}

.cinema-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>
