import type * as THREE from 'three';

/** 车门交互空间音效动作类型 */
export type VehicleDoorSoundAction = 'open' | 'close';

/**
 * 基于 Web Audio API 的超跑车门空间音效合成器
 * 程序化生成拉门金属锁舌解扣声与厚重座舱关门闷响，单次播放结束后自动断连零泄漏
 */
export class VehicleDoorAudioSynth {
  private readonly ctx: AudioContext;
  private readonly noiseBuffer: AudioBuffer;
  private readonly panner: PannerNode;

  constructor(ctx: AudioContext, destination: AudioNode, pinkNoiseBuffer: AudioBuffer) {
    this.ctx = ctx;
    this.noiseBuffer = pinkNoiseBuffer;

    this.panner = ctx.createPanner();
    this.panner.panningModel = 'HRTF';
    this.panner.distanceModel = 'inverse';
    this.panner.refDistance = 4.0;
    this.panner.maxDistance = 55;
    this.panner.rolloffFactor = 1.2;
    this.panner.connect(destination);
  }

  public trigger(action: VehicleDoorSoundAction, worldPos: THREE.Vector3): void {
    const now = this.ctx.currentTime;
    this.panner.positionX.setValueAtTime(worldPos.x, now);
    this.panner.positionY.setValueAtTime(worldPos.y, now);
    this.panner.positionZ.setValueAtTime(worldPos.z, now);

    if (action === 'open') {
      // 拉门把手双脉冲金属锁扣声 + 密封胶条轻启气声
      this.playMetallicClick(now, 1920, 0.02, 0.16);
      this.playMetallicClick(now + 0.026, 2980, 0.024, 0.14);
      this.playNoiseThump(now + 0.015, 1180, 1.8, 0.048, 0.11);
      return;
    }

    // 跑车厚重关门腔体闷响 + 门锁咬合清脆卡嗒
    this.playLowThump(now, 102, 42, 0.125, 0.38);
    this.playNoiseThump(now, 240, 1.2, 0.068, 0.32);
    this.playMetallicClick(now + 0.014, 1520, 0.022, 0.14);
  }

  public dispose(): void {
    this.panner.disconnect();
  }

  private playLowThump(
    startTime: number,
    startHz: number,
    endHz: number,
    durationSec: number,
    peakGain: number,
  ): void {
    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(startHz, startTime);
    osc.frequency.exponentialRampToValueAtTime(endHz, startTime + durationSec);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.006);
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

  private playMetallicClick(
    startTime: number,
    freqHz: number,
    durationSec: number,
    peakGain: number,
  ): void {
    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freqHz, startTime);
    osc.frequency.exponentialRampToValueAtTime(freqHz * 0.62, startTime + durationSec);

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.setValueAtTime(900, startTime);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.panner);
    osc.start(startTime);
    osc.stop(startTime + durationSec + 0.01);
    osc.onended = () => {
      osc.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
  }

  private playNoiseThump(
    startTime: number,
    freqHz: number,
    q: number,
    durationSec: number,
    peakGain: number,
  ): void {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(freqHz, startTime);
    filter.Q.setValueAtTime(q, startTime);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.panner);
    src.start(startTime, Math.random() * 1.5, durationSec + 0.015);
    src.onended = () => {
      src.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
  }
}
