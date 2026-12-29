import type * as THREE from 'three';

/** 山城车载电台频道元数据契约 */
export interface RadioStationSpec {
  id: 'off' | 'cyber' | 'lofi' | 'jazz' | 'eurobeat';
  freq: string;
  name: string;
  bpm: number;
}

export const RADIO_STATIONS: readonly RadioStationSpec[] = [
  { id: 'off', freq: 'OFF', name: '电台已关闭', bpm: 0 },
  { id: 'cyber', freq: 'FM 96.8', name: '赛博两江 Synthwave', bpm: 112 },
  { id: 'lofi', freq: 'FM 101.5', name: '山城夜雨 Lo-Fi', bpm: 78 },
  { id: 'jazz', freq: 'FM 88.2', name: '嘉陵江爵士 Lounge', bpm: 92 },
  { id: 'eurobeat', freq: 'FM 106.4', name: '黄色法拉利 Eurobeat', bpm: 132 },
];

export interface RadioFrameState {
  vehiclePos: THREE.Vector3;
  insideVehicle: boolean;
  playerDistToVehicle: number;
}

// 各频道 16 步低音与和弦旋律音高表（MIDI 音符号）
const BASS_PATTERNS: Record<Exclude<RadioStationSpec['id'], 'off'>, readonly number[]> = {
  cyber: [36, 36, 43, 36, 41, 41, 48, 41, 39, 39, 46, 39, 43, 43, 46, 43],
  lofi: [48, 0, 0, 48, 45, 0, 43, 0, 41, 0, 0, 41, 43, 0, 38, 0],
  jazz: [38, 0, 41, 0, 43, 0, 45, 0, 48, 0, 45, 0, 43, 0, 40, 0],
  eurobeat: [40, 52, 40, 52, 43, 55, 43, 55, 45, 57, 45, 57, 47, 59, 47, 59],
};

const LEAD_PATTERNS: Record<Exclude<RadioStationSpec['id'], 'off'>, readonly number[]> = {
  cyber: [60, 0, 67, 63, 0, 67, 70, 0, 65, 0, 63, 60, 0, 67, 72, 0],
  lofi: [64, 0, 67, 0, 71, 0, 69, 0, 67, 0, 64, 0, 62, 0, 67, 0],
  jazz: [62, 65, 0, 69, 0, 72, 69, 0, 67, 0, 64, 67, 0, 71, 69, 0],
  eurobeat: [64, 67, 71, 76, 74, 71, 67, 71, 69, 72, 76, 81, 79, 76, 74, 71],
};

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * 纯 Web Audio 程序化山城车载电台合成器（零外链版权风险）：
 * - 基于严格定时 Lookahead 步进音序器合成 4 风格重庆电台（赛博电音 / 夜雨 Lo-Fi / 爵士 / Eurobeat）
 * - 实现 GTA5 级车内外声学路由：上车时立体声通透播放；下车关门后若未关闭电台，在车身 20m 内通过 620Hz 低通滤波
 *   与 3D HRTF PannerNode 传出真实隔门闷响，走远自动平滑衰减
 * - 兼任玩法即时音效合成器（单反快门、竞速过门/冲线和弦、地标解锁和弦）
 */
export class CarRadioSynth {
  private readonly ctx: AudioContext;
  private readonly noiseBuffer: AudioBuffer;
  private readonly stationBus: GainNode;
  private readonly insideGain: GainNode;
  private readonly outsideFilter: BiquadFilterNode;
  private readonly outsideGain: GainNode;
  private readonly outsidePanner: PannerNode;
  private readonly sfxGain: GainNode;

  private stationIndex = 0;
  private nextNoteTime = 0;
  private stepIndex = 0;
  private disposed = false;

  constructor(ctx: AudioContext, destination: AudioNode, noiseBuffer: AudioBuffer) {
    this.ctx = ctx;
    this.noiseBuffer = noiseBuffer;

    this.stationBus = ctx.createGain();
    this.stationBus.gain.value = 0.28;

    // 车内通透立体声直通通路
    this.insideGain = ctx.createGain();
    this.insideGain.gain.value = 0.0001;
    this.stationBus.connect(this.insideGain);
    this.insideGain.connect(destination);

    // 车外隔门低通 + 3D 空间透传通路
    this.outsideFilter = ctx.createBiquadFilter();
    this.outsideFilter.type = 'lowpass';
    this.outsideFilter.frequency.value = 620;
    this.outsideFilter.Q.value = 1.2;

    this.outsideGain = ctx.createGain();
    this.outsideGain.gain.value = 0.0001;

    this.outsidePanner = ctx.createPanner();
    this.outsidePanner.panningModel = 'HRTF';
    this.outsidePanner.distanceModel = 'inverse';
    this.outsidePanner.refDistance = 3.2;
    this.outsidePanner.maxDistance = 24;
    this.outsidePanner.rolloffFactor = 1.8;

    this.stationBus.connect(this.outsideFilter);
    this.outsideFilter.connect(this.outsideGain);
    this.outsideGain.connect(this.outsidePanner);
    this.outsidePanner.connect(destination);

    // 玩法界面即时音效直通母线（快门/过门/解锁）
    this.sfxGain = ctx.createGain();
    this.sfxGain.gain.value = 0.42;
    this.sfxGain.connect(destination);
  }

  public setStationIndex(index: number): void {
    const safe = ((index % RADIO_STATIONS.length) + RADIO_STATIONS.length) % RADIO_STATIONS.length;
    if (safe !== this.stationIndex) {
      this.stationIndex = safe;
      this.stepIndex = 0;
      this.nextNoteTime = this.ctx.currentTime + 0.04;
    }
  }

  public update(frame: RadioFrameState): void {
    if (this.disposed) {
      return;
    }
    const now = this.ctx.currentTime;
    const station = RADIO_STATIONS[this.stationIndex];

    this.outsidePanner.positionX.setTargetAtTime(frame.vehiclePos.x, now, 0.04);
    this.outsidePanner.positionY.setTargetAtTime(frame.vehiclePos.y + 1.0, now, 0.04);
    this.outsidePanner.positionZ.setTargetAtTime(frame.vehiclePos.z, now, 0.04);

    if (station.id === 'off') {
      this.insideGain.gain.setTargetAtTime(0.0001, now, 0.06);
      this.outsideGain.gain.setTargetAtTime(0.0001, now, 0.06);
      return;
    }

    const nearCar = frame.playerDistToVehicle < 22;
    const targetInside = frame.insideVehicle ? 0.85 : 0.0001;
    const targetOutside = !frame.insideVehicle && nearCar ? 0.48 : 0.0001;
    this.insideGain.gain.setTargetAtTime(targetInside, now, 0.08);
    this.outsideGain.gain.setTargetAtTime(targetOutside, now, 0.12);

    if (!frame.insideVehicle && !nearCar) {
      this.nextNoteTime = now + 0.1;
      return;
    }

    const stepSec = 60 / station.bpm / 4;
    if (this.nextNoteTime < now - 0.15) {
      this.nextNoteTime = now + 0.02;
    }

    while (this.nextNoteTime < now + 0.14) {
      this.scheduleStep(station.id, this.stepIndex, this.nextNoteTime, stepSec);
      this.nextNoteTime += stepSec;
      this.stepIndex = (this.stepIndex + 1) % 16;
    }
  }

  /** 触发清脆的机械单反快门音 */
  public triggerShutter(): void {
    const now = this.ctx.currentTime;
    for (const delay of [0, 0.055]) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(delay === 0 ? 2900 : 2100, now + delay);
      bp.Q.value = 1.6;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.001, now + delay);
      g.gain.linearRampToValueAtTime(0.65, now + delay + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, now + delay + 0.042);
      src.connect(bp);
      bp.connect(g);
      g.connect(this.sfxGain);
      src.start(now + delay);
      src.stop(now + delay + 0.05);
    }
  }

  /** 触发竞速检查点过门音或冲线胜利和弦 */
  public triggerCheckpoint(isFinish: boolean): void {
    const now = this.ctx.currentTime;
    const notes = isFinish ? [523.25, 659.25, 783.99, 1046.5] : [659.25, 880.0];
    notes.forEach((hz, idx) => {
      const t = now + idx * (isFinish ? 0.075 : 0.055);
      const osc = this.ctx.createOscillator();
      osc.type = isFinish ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(hz, t);
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.001, t);
      g.gain.linearRampToValueAtTime(0.32, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + (isFinish ? 0.42 : 0.22));
      osc.connect(g);
      g.connect(this.sfxGain);
      osc.start(t);
      osc.stop(t + 0.45);
    });
  }

  /** 触发地标打卡图鉴解锁或 3-2-1 倒计时滴音 */
  public triggerCountdownBeep(isGo: boolean): void {
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(isGo ? 880 : 440, now);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.34, now + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, now + (isGo ? 0.34 : 0.16));
    osc.connect(g);
    g.connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.38);
  }

  public dispose(): void {
    this.disposed = true;
    this.stationBus.disconnect();
    this.insideGain.disconnect();
    this.outsideFilter.disconnect();
    this.outsideGain.disconnect();
    this.outsidePanner.disconnect();
    this.sfxGain.disconnect();
  }

  private scheduleStep(
    style: Exclude<RadioStationSpec['id'], 'off'>,
    step: number,
    time: number,
    stepSec: number,
  ): void {
    // 打击乐鼓组（底鼓、军鼓与高频踩镲）
    const isKick =
      style === 'cyber' || style === 'eurobeat'
        ? step % 4 === 0
        : style === 'lofi'
          ? step === 0 || step === 7 || step === 10
          : step === 0 || step === 8;
    const isSnare = style === 'jazz' ? step === 4 || step === 12 : step === 4 || step === 12;
    const isHat =
      style === 'eurobeat'
        ? step % 2 === 1
        : style === 'jazz'
          ? step % 4 === 0 || step % 4 === 3
          : step % 2 === 0;

    if (isKick) {
      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(style === 'lofi' ? 98 : 132, time);
      osc.frequency.exponentialRampToValueAtTime(38, time + 0.12);
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.42, time);
      g.gain.exponentialRampToValueAtTime(0.0001, time + 0.16);
      osc.connect(g);
      g.connect(this.stationBus);
      osc.start(time);
      osc.stop(time + 0.18);
    }

    if (isSnare) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const filt = this.ctx.createBiquadFilter();
      filt.type = 'bandpass';
      filt.frequency.setValueAtTime(style === 'lofi' ? 1400 : 2200, time);
      filt.Q.value = 0.9;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(style === 'jazz' ? 0.12 : 0.22, time);
      g.gain.exponentialRampToValueAtTime(0.0001, time + 0.11);
      src.connect(filt);
      filt.connect(g);
      g.connect(this.stationBus);
      src.start(time);
      src.stop(time + 0.12);
    }

    if (isHat) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const hp = this.ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(6800, time);
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(style === 'eurobeat' ? 0.10 : 0.06, time);
      g.gain.exponentialRampToValueAtTime(0.0001, time + 0.04);
      src.connect(hp);
      hp.connect(g);
      g.connect(this.stationBus);
      src.start(time);
      src.stop(time + 0.05);
    }

    // 低音贝斯律动线
    const bassMidi = BASS_PATTERNS[style][step];
    if (bassMidi > 0) {
      const osc = this.ctx.createOscillator();
      osc.type = style === 'cyber' || style === 'eurobeat' ? 'sawtooth' : 'triangle';
      osc.frequency.setValueAtTime(midiToHz(bassMidi), time);
      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(style === 'cyber' ? 540 : style === 'eurobeat' ? 760 : 380, time);
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.001, time);
      g.gain.linearRampToValueAtTime(0.24, time + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, time + stepSec * 1.45);
      osc.connect(lp);
      lp.connect(g);
      g.connect(this.stationBus);
      osc.start(time);
      osc.stop(time + stepSec * 1.5);
    }

    // 主旋律电琴与合成器琶音
    const leadMidi = LEAD_PATTERNS[style][step];
    if (leadMidi > 0) {
      const osc = this.ctx.createOscillator();
      osc.type = style === 'eurobeat' ? 'sawtooth' : style === 'cyber' ? 'square' : 'sine';
      osc.frequency.setValueAtTime(midiToHz(leadMidi), time);
      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(style === 'lofi' ? 1150 : 2100, time);
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.001, time);
      g.gain.linearRampToValueAtTime(style === 'lofi' ? 0.14 : 0.11, time + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, time + stepSec * 1.85);
      osc.connect(lp);
      lp.connect(g);
      g.connect(this.stationBus);
      osc.start(time);
      osc.stop(time + stepSec * 1.9);
    }
  }
}
