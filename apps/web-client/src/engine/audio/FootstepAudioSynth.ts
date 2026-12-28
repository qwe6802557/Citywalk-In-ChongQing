import type * as THREE from 'three';
import type { GroundSurfaceType } from '@/engine/physics/GroundSurfaceClassifier';

/** 角色步态与起跳着地触发的脚步事件类型 */
export type FootstepEventKind = 'walk' | 'run' | 'land';

/** 单次空间脚步声合成参数载荷 */
export interface FootstepAudioEvent {
  kind: FootstepEventKind;
  surface: GroundSurfaceType;
  position: THREE.Vector3;
  speedKmh: number;
}

/**
 * 基于 Web Audio API 的重庆多材质程序化脚步声合成器
 * 针对青石阶/石板、柏油路面、跨江钢混桥面与山城土石坡地分别定制滤噪与腔体共振包络，单次触发后自动断连回收零泄漏
 */
export class FootstepAudioSynth {
  private readonly ctx: AudioContext;
  private readonly noiseBuffer: AudioBuffer;
  private readonly panner: PannerNode;
  private stepParity = 0;

  constructor(ctx: AudioContext, destination: AudioNode, pinkNoiseBuffer: AudioBuffer) {
    this.ctx = ctx;
    this.noiseBuffer = pinkNoiseBuffer;

    this.panner = ctx.createPanner();
    this.panner.panningModel = 'HRTF';
    this.panner.distanceModel = 'inverse';
    this.panner.refDistance = 3.2;
    this.panner.maxDistance = 42;
    this.panner.rolloffFactor = 1.25;
    this.panner.connect(destination);
  }

  public trigger(event: FootstepAudioEvent): void {
    const now = this.ctx.currentTime;
    this.panner.positionX.setValueAtTime(event.position.x, now);
    this.panner.positionY.setValueAtTime(event.position.y, now);
    this.panner.positionZ.setValueAtTime(event.position.z, now);

    this.stepParity = 1 - this.stepParity;
    const parityTilt = this.stepParity === 0 ? 1.04 : 0.96;
    const jitter = (0.93 + Math.random() * 0.14) * parityTilt;
    const intensity =
      event.kind === 'land' ? 1.55 : event.kind === 'run' ? 1.24 : 0.88;
    const speedBoost = 1 + Math.min(0.28, event.speedKmh * 0.012);

    if (event.surface === 'stone') {
      this.playNoiseBurst(now, 1950 * jitter * speedBoost, 2.8, 'bandpass', 0.036, 0.24 * intensity);
      this.playNoiseBurst(now, 640 * jitter, 1.4, 'bandpass', 0.048, 0.15 * intensity);
      this.playToneImpact(now, 880 * jitter, 510 * jitter, 'sine', 0.024, 0.075 * intensity);
    } else if (event.surface === 'bridge') {
      this.playNoiseBurst(now, 520 * jitter, 1.5, 'bandpass', 0.052, 0.22 * intensity);
      this.playNoiseBurst(now, 1380 * jitter, 2.0, 'bandpass', 0.038, 0.11 * intensity);
      this.playToneImpact(now, 184 * jitter, 136 * jitter, 'triangle', 0.088, 0.11 * intensity);
    } else if (event.surface === 'earth') {
      this.playNoiseBurst(now, 340 * jitter, 0.9, 'lowpass', 0.068, 0.22 * intensity);
      this.playNoiseBurst(now, 860 * jitter, 1.5, 'bandpass', 0.046, 0.12 * intensity);
    } else {
      this.playNoiseBurst(now, 430 * jitter, 1.35, 'bandpass', 0.052, 0.23 * intensity);
      this.playNoiseBurst(now, 1240 * jitter * speedBoost, 1.8, 'bandpass', 0.038, 0.12 * intensity);
    }

    if (event.kind === 'land') {
      this.playToneImpact(now, 118 * jitter, 52, 'sine', 0.095, 0.18);
    }
  }

  public dispose(): void {
    this.panner.disconnect();
  }

  private playNoiseBurst(
    startTime: number,
    frequency: number,
    q: number,
    filterType: BiquadFilterType,
    durationSec: number,
    peakGain: number,
  ): void {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(frequency, startTime);
    filter.Q.setValueAtTime(q, startTime);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.panner);

    const maxOffset = Math.max(0.05, this.noiseBuffer.duration - durationSec - 0.05);
    const offset = Math.random() * maxOffset;
    src.start(startTime, offset, durationSec + 0.015);
    src.onended = () => {
      src.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
  }

  private playToneImpact(
    startTime: number,
    startHz: number,
    endHz: number,
    wave: OscillatorType,
    durationSec: number,
    peakGain: number,
  ): void {
    const osc = this.ctx.createOscillator();
    osc.type = wave;
    osc.frequency.setValueAtTime(startHz, startTime);
    osc.frequency.exponentialRampToValueAtTime(Math.max(24, endHz), startTime + durationSec);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    osc.connect(gain);
    gain.connect(this.panner);

    osc.start(startTime);
    osc.stop(startTime + durationSec + 0.01);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
  }
}
