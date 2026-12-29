import type { LightingPreset } from '@/game/types';

/** 重庆两江环境声景每帧输入遥测 */
export interface AmbientAudioFrame {
  /** 玩家相对两江水面的高度（米） */
  heightAboveWater: number;
  /** 玩家脚下地形距江面的近距因子（0 远离江岸，1 紧邻滨江水面） */
  riverProximity: number;
  /** 当前移动迎风速率（km/h） */
  speedKmh: number;
  /** 昼夜时段（暮色叠加柔和山城远景烟火低频底噪） */
  lightingPreset: LightingPreset;
  /** 动态降雨强度（0..1，驱动细雨刷声、车顶敲击滤音与远山闷雷） */
  rainIntensity: number;
  /** 是否身处密闭车厢/轿厢内（略微闷滤高频雨丝并保留车顶拍打声） */
  insideCabin: boolean;
  /** 距离玩家最近的两江渡轮实时坐标（驱动汽笛声源随真实船只定位） */
  nearestFerryPos?: { x: number; y: number; z: number } | null;
}

/**
 * 重庆两江空间环境声景合成器：
 * - 山城海拔与跨江桥面动态江风层
 * - 嘉陵江/长江滨江水体低频涌动与山城夜色远景底噪
 * - 两江交汇水域定时悠远渡轮低鸣汽笛
 */
export class AmbientAudioSynth {
  private readonly ctx: AudioContext;
  private readonly destination: AudioNode;

  private readonly windSource: AudioBufferSourceNode;
  private readonly windFilter: BiquadFilterNode;
  private readonly windLfo: OscillatorNode;
  private readonly windGain: GainNode;

  private readonly riverSource: AudioBufferSourceNode;
  private readonly riverFilter: BiquadFilterNode;
  private readonly riverGain: GainNode;

  private readonly rainSource: AudioBufferSourceNode;
  private readonly rainFilter: BiquadFilterNode;
  private readonly rainGain: GainNode;

  private readonly hornPanner: PannerNode;
  private nextHornCountdownSec = 14;
  private nextThunderCountdownSec = 18;

  constructor(ctx: AudioContext, destination: AudioNode, pinkNoiseBuffer: AudioBuffer) {
    this.ctx = ctx;
    this.destination = destination;

    // 山城海拔与桥面流动江风
    this.windSource = ctx.createBufferSource();
    this.windSource.buffer = pinkNoiseBuffer;
    this.windSource.loop = true;

    this.windFilter = ctx.createBiquadFilter();
    this.windFilter.type = 'bandpass';
    this.windFilter.frequency.value = 340;
    this.windFilter.Q.value = 0.72;

    this.windLfo = ctx.createOscillator();
    this.windLfo.type = 'sine';
    this.windLfo.frequency.value = 0.14;
    const windLfoDepth = ctx.createGain();
    windLfoDepth.gain.value = 95;
    this.windLfo.connect(windLfoDepth);
    windLfoDepth.connect(this.windFilter.frequency);

    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0.03;

    this.windSource.connect(this.windFilter);
    this.windFilter.connect(this.windGain);
    this.windGain.connect(destination);

    // 两江近岸低频水波与城市远景暖底噪
    this.riverSource = ctx.createBufferSource();
    this.riverSource.buffer = pinkNoiseBuffer;
    this.riverSource.loop = true;

    this.riverFilter = ctx.createBiquadFilter();
    this.riverFilter.type = 'lowpass';
    this.riverFilter.frequency.value = 210;
    this.riverFilter.Q.value = 0.85;

    this.riverGain = ctx.createGain();
    this.riverGain.gain.value = 0.02;

    this.riverSource.connect(this.riverFilter);
    this.riverFilter.connect(this.riverGain);
    this.riverGain.connect(destination);

    // 山城细雨沙沙雨幕声层（随车内外状态切换滤波频响）
    this.rainSource = ctx.createBufferSource();
    this.rainSource.buffer = pinkNoiseBuffer;
    this.rainSource.loop = true;

    this.rainFilter = ctx.createBiquadFilter();
    this.rainFilter.type = 'bandpass';
    this.rainFilter.frequency.value = 1850;
    this.rainFilter.Q.value = 0.55;

    this.rainGain = ctx.createGain();
    this.rainGain.gain.value = 0.0001;

    this.rainSource.connect(this.rainFilter);
    this.rainFilter.connect(this.rainGain);
    this.rainGain.connect(destination);

    // 嘉陵江/长江交汇水域远距渡轮汽笛空间声源
    this.hornPanner = ctx.createPanner();
    this.hornPanner.panningModel = 'HRTF';
    this.hornPanner.distanceModel = 'inverse';
    this.hornPanner.refDistance = 140;
    this.hornPanner.maxDistance = 1600;
    this.hornPanner.rolloffFactor = 0.65;
    this.hornPanner.positionX.value = 180;
    this.hornPanner.positionY.value = 2;
    this.hornPanner.positionZ.value = -420;
    this.hornPanner.connect(this.destination);

    this.windSource.start();
    this.windLfo.start();
    this.riverSource.start();
    this.rainSource.start();
  }

  public update(frame: AmbientAudioFrame, dt: number): void {
    const now = this.ctx.currentTime;
    const altFactor = Math.max(0, Math.min(1, frame.heightAboveWater / 95));
    const speedWind = Math.max(0, Math.min(1, frame.speedKmh / 110));

    const targetWindCutoff = 260 + altFactor * 260 + speedWind * 520;
    const targetWindGain = 0.028 + altFactor * 0.048 + speedWind * 0.072;
    this.windFilter.frequency.setTargetAtTime(targetWindCutoff, now, 0.16);
    this.windGain.gain.setTargetAtTime(targetWindGain, now, 0.16);

    const duskHumBoost = frame.lightingPreset === 'dusk' ? 0.018 : 0.008;
    const targetRiverGain = duskHumBoost + frame.riverProximity * 0.075;
    this.riverFilter.frequency.setTargetAtTime(165 + frame.riverProximity * 145, now, 0.2);
    this.riverGain.gain.setTargetAtTime(targetRiverGain, now, 0.2);

    const rain = Math.max(0, Math.min(1, frame.rainIntensity));
    const targetRainCutoff = frame.insideCabin ? 780 : 2150;
    const targetRainGain = rain > 0.01 ? (frame.insideCabin ? 0.085 : 0.135) * rain : 0.0001;
    this.rainFilter.frequency.setTargetAtTime(targetRainCutoff, now, 0.2);
    this.rainGain.gain.setTargetAtTime(targetRainGain, now, 0.25);

    if (rain > 0.55) {
      this.nextThunderCountdownSec -= dt;
      if (this.nextThunderCountdownSec <= 0) {
        this.triggerDistantThunder();
        this.nextThunderCountdownSec = 26 + Math.random() * 24;
      }
    }

    if (frame.nearestFerryPos) {
      this.hornPanner.positionX.setTargetAtTime(frame.nearestFerryPos.x, now, 0.1);
      this.hornPanner.positionY.setTargetAtTime(frame.nearestFerryPos.y + 4, now, 0.1);
      this.hornPanner.positionZ.setTargetAtTime(frame.nearestFerryPos.z, now, 0.1);
    }

    this.nextHornCountdownSec -= dt;
    if (this.nextHornCountdownSec <= 0) {
      this.triggerFerryHorn();
      this.nextHornCountdownSec = 30 + Math.random() * 26;
    }
  }

  public dispose(): void {
    this.windSource.stop();
    this.windLfo.stop();
    this.riverSource.stop();
    this.rainSource.stop();
    this.windGain.disconnect();
    this.riverGain.disconnect();
    this.rainGain.disconnect();
    this.hornPanner.disconnect();
  }

  /** 触发一次低沉绵长的山城远山闷雷（仅在细雨持续时偶发） */
  private triggerDistantThunder(): void {
    const now = this.ctx.currentTime;
    const noise = this.ctx.createBufferSource();
    noise.buffer = this.rainSource.buffer;
    noise.loop = true;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(145, now);
    filter.frequency.exponentialRampToValueAtTime(48, now + 3.8);

    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.18, now + 0.35);
    env.gain.exponentialRampToValueAtTime(0.07, now + 1.4);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 4.1);

    noise.connect(filter);
    filter.connect(env);
    env.connect(this.destination);

    noise.start(now);
    noise.stop(now + 4.2);
    noise.onended = () => {
      noise.disconnect();
      filter.disconnect();
      env.disconnect();
    };
  }

  /** 触发一次悠远克制的重庆两江渡轮双音低鸣汽笛（自动按包络销毁节点，零泄漏） */
  private triggerFerryHorn(): void {
    const now = this.ctx.currentTime;
    const oscA = this.ctx.createOscillator();
    const oscB = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const env = this.ctx.createGain();

    oscA.type = 'sawtooth';
    oscB.type = 'triangle';
    oscA.frequency.setValueAtTime(132, now);
    oscB.frequency.setValueAtTime(197.5, now);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(390, now);
    filter.Q.setValueAtTime(1.6, now);

    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.11, now + 0.85);
    env.gain.setValueAtTime(0.105, now + 2.35);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 4.8);

    oscA.connect(filter);
    oscB.connect(filter);
    filter.connect(env);
    env.connect(this.hornPanner);

    oscA.start(now);
    oscB.start(now);
    oscA.stop(now + 4.9);
    oscB.stop(now + 4.9);
    oscA.onended = () => {
      oscA.disconnect();
      oscB.disconnect();
      filter.disconnect();
      env.disconnect();
    };
  }
}
