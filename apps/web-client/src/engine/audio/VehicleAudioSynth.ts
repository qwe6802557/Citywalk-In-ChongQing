import type * as THREE from 'three';

/** 载具音频合成每帧消费的物理状态快照 */
export interface VehicleAudioFrame {
  position: THREE.Vector3;
  speedKmh: number;
  lateralSlipMs: number;
  throttleInput: number;
  steering: number;
  isBraking: boolean;
  isHandbraking: boolean;
  occupied: boolean;
  /** 不同车种的发动机声学基频倍率（超跑 1.0 / 越野 0.76 / 公交柴油 0.54） */
  enginePitchScale?: number;
  /** 玩家是否正按住鸣笛键（触发双音涡牛喇叭或公交低沉气笛） */
  hornActive?: boolean;
  /** 喇叭音色配置：轿车/越野清脆双音或山城公交低沉气笛 */
  hornToneProfile?: 'car' | 'bus';
}

const GEAR_THRESHOLDS_KMH = [32, 58, 86, 118, 154, 220];

/**
 * 根据车速与油门负载解算 6 挡模拟发动机转速（RPM）
 * 纯数值计算函数，便于音频实时调制与离线单测验证
 */
export function computeVehicleEngineRpm(speedKmh: number, throttleInput: number): number {
  const absSpeed = Math.max(0, speedKmh);
  const clampedThrottle = Math.max(0, Math.min(1, throttleInput));

  let gearIdx = 0;
  let gearMin = 0;
  let gearMax = GEAR_THRESHOLDS_KMH[0];
  for (let i = 0; i < GEAR_THRESHOLDS_KMH.length; i += 1) {
    if (absSpeed <= GEAR_THRESHOLDS_KMH[i] || i === GEAR_THRESHOLDS_KMH.length - 1) {
      gearIdx = i;
      gearMin = i === 0 ? 0 : GEAR_THRESHOLDS_KMH[i - 1] * 0.78;
      gearMax = GEAR_THRESHOLDS_KMH[i];
      break;
    }
  }

  const ratio = Math.max(0, Math.min(1, (absSpeed - gearMin) / Math.max(1, gearMax - gearMin)));
  const baseRpm = gearIdx === 0 ? 780 + ratio * 4650 : 2150 + ratio * 4050;
  const loadBoost = clampedThrottle * (absSpeed < 3 ? 980 : 620);
  return Math.max(760, Math.min(6850, baseRpm + loadBoost));
}

/**
 * 面向主角山城超跑的 Web Audio 3D 空间动力与胎噪合成器
 * 融合双谐波发动机声源、进排气低通滤噪与双峰带通刹车/手刹橡胶摩擦尖啸
 */
export class VehicleAudioSynth {
  private readonly ctx: AudioContext;
  private readonly destination: AudioNode;
  private readonly noiseBuffer: AudioBuffer;
  private readonly panner: PannerNode;
  private readonly busGain: GainNode;

  private readonly oscPrimary: OscillatorNode;
  private readonly oscSub: OscillatorNode;
  private readonly oscHarmonic: OscillatorNode;
  private readonly engineFilter: BiquadFilterNode;
  private readonly engineGain: GainNode;

  private readonly exhaustSource: AudioBufferSourceNode;
  private readonly exhaustFilter: BiquadFilterNode;
  private readonly exhaustGain: GainNode;

  private readonly tireSource: AudioBufferSourceNode;
  private readonly tireBandLow: BiquadFilterNode;
  private readonly tireBandHigh: BiquadFilterNode;
  private readonly tireGain: GainNode;

  private readonly hornOscLow: OscillatorNode;
  private readonly hornOscHigh: OscillatorNode;
  private readonly hornFilter: BiquadFilterNode;
  private readonly hornGain: GainNode;

  private smoothedRpm = 780;

  constructor(ctx: AudioContext, destination: AudioNode, noiseBuffer: AudioBuffer) {
    this.ctx = ctx;
    this.destination = destination;
    this.noiseBuffer = noiseBuffer;

    this.panner = ctx.createPanner();
    this.panner.panningModel = 'HRTF';
    this.panner.distanceModel = 'inverse';
    this.panner.refDistance = 5.5;
    this.panner.maxDistance = 120;
    this.panner.rolloffFactor = 1.15;

    this.busGain = ctx.createGain();
    this.busGain.gain.value = 0.0001;
    this.busGain.connect(this.panner);
    this.panner.connect(destination);

    // 发动机谐波主链路（主锯齿 + 次低音三角 + 五度泛音）
    this.engineFilter = ctx.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.frequency.value = 210;
    this.engineFilter.Q.value = 2.4;

    this.engineGain = ctx.createGain();
    this.engineGain.gain.value = 0.24;
    this.engineFilter.connect(this.engineGain);
    this.engineGain.connect(this.busGain);

    this.oscPrimary = ctx.createOscillator();
    this.oscPrimary.type = 'sawtooth';
    this.oscPrimary.frequency.value = 52;
    const primaryGain = ctx.createGain();
    primaryGain.gain.value = 0.42;
    this.oscPrimary.connect(primaryGain);
    primaryGain.connect(this.engineFilter);

    this.oscSub = ctx.createOscillator();
    this.oscSub.type = 'triangle';
    this.oscSub.frequency.value = 26;
    const subGain = ctx.createGain();
    subGain.gain.value = 0.56;
    this.oscSub.connect(subGain);
    subGain.connect(this.engineFilter);

    this.oscHarmonic = ctx.createOscillator();
    this.oscHarmonic.type = 'sawtooth';
    this.oscHarmonic.frequency.value = 78;
    const harmGain = ctx.createGain();
    harmGain.gain.value = 0.16;
    this.oscHarmonic.connect(harmGain);
    harmGain.connect(this.engineFilter);

    // 进排气低频气流噪声
    this.exhaustSource = ctx.createBufferSource();
    this.exhaustSource.buffer = noiseBuffer;
    this.exhaustSource.loop = true;
    this.exhaustFilter = ctx.createBiquadFilter();
    this.exhaustFilter.type = 'bandpass';
    this.exhaustFilter.frequency.value = 180;
    this.exhaustFilter.Q.value = 0.9;
    this.exhaustGain = ctx.createGain();
    this.exhaustGain.gain.value = 0.06;
    this.exhaustSource.connect(this.exhaustFilter);
    this.exhaustFilter.connect(this.exhaustGain);
    this.exhaustGain.connect(this.busGain);

    // 刹车与手刹甩尾双峰橡胶胎噪
    this.tireSource = ctx.createBufferSource();
    this.tireSource.buffer = noiseBuffer;
    this.tireSource.loop = true;

    this.tireBandLow = ctx.createBiquadFilter();
    this.tireBandLow.type = 'bandpass';
    this.tireBandLow.frequency.value = 1150;
    this.tireBandLow.Q.value = 7.5;

    this.tireBandHigh = ctx.createBiquadFilter();
    this.tireBandHigh.type = 'bandpass';
    this.tireBandHigh.frequency.value = 2320;
    this.tireBandHigh.Q.value = 6.2;

    this.tireGain = ctx.createGain();
    this.tireGain.gain.value = 0.0001;
    this.tireSource.connect(this.tireBandLow);
    this.tireSource.connect(this.tireBandHigh);
    this.tireBandLow.connect(this.tireGain);
    this.tireBandHigh.connect(this.tireGain);
    this.tireGain.connect(this.busGain);

    // 汽车双音涡牛喇叭与公交气笛合成链路
    this.hornFilter = ctx.createBiquadFilter();
    this.hornFilter.type = 'bandpass';
    this.hornFilter.frequency.value = 920;
    this.hornFilter.Q.value = 1.65;

    this.hornGain = ctx.createGain();
    this.hornGain.gain.value = 0.0001;
    this.hornFilter.connect(this.hornGain);
    this.hornGain.connect(this.panner);

    this.hornOscLow = ctx.createOscillator();
    this.hornOscLow.type = 'sawtooth';
    this.hornOscLow.frequency.value = 410;
    this.hornOscLow.connect(this.hornFilter);

    this.hornOscHigh = ctx.createOscillator();
    this.hornOscHigh.type = 'sawtooth';
    this.hornOscHigh.frequency.value = 515;
    this.hornOscHigh.connect(this.hornFilter);

    this.oscPrimary.start();
    this.oscSub.start();
    this.oscHarmonic.start();
    this.exhaustSource.start();
    this.tireSource.start();
    this.hornOscLow.start();
    this.hornOscHigh.start();
  }

  public update(frame: VehicleAudioFrame, dt: number): void {
    const now = this.ctx.currentTime;
    const smooth = 0.05;

    this.panner.positionX.setTargetAtTime(frame.position.x, now, 0.03);
    this.panner.positionY.setTargetAtTime(frame.position.y + 0.8, now, 0.03);
    this.panner.positionZ.setTargetAtTime(frame.position.z, now, 0.03);

    const targetRpm = frame.occupied
      ? computeVehicleEngineRpm(frame.speedKmh, frame.throttleInput)
      : 760;
    const lerpRate = 1 - Math.exp(-9.5 * Math.max(0.001, dt));
    this.smoothedRpm += (targetRpm - this.smoothedRpm) * lerpRate;

    // 依据车种声学基频倍率映射发动机音色（超跑高转咆哮 / 公交低沉柴油轰鸣）
    const pitchScale = frame.enginePitchScale ?? 1.0;
    const baseHz = Math.max(24, (this.smoothedRpm / 16.5) * pitchScale);
    this.oscPrimary.frequency.setTargetAtTime(baseHz, now, smooth);
    this.oscSub.frequency.setTargetAtTime(baseHz * 0.5, now, smooth);
    this.oscHarmonic.frequency.setTargetAtTime(baseHz * 1.498, now, smooth);

    const rpmNorm = Math.max(0, Math.min(1, (this.smoothedRpm - 760) / 5800));
    const cutoffHz = 175 + rpmNorm * 1450 + frame.throttleInput * 480;
    this.engineFilter.frequency.setTargetAtTime(cutoffHz, now, smooth);

    const targetBus = frame.occupied ? 0.56 : 0.09;
    this.busGain.gain.setTargetAtTime(targetBus, now, 0.09);

    const targetEngineGain = frame.occupied
      ? 0.16 + rpmNorm * 0.2 + frame.throttleInput * 0.12
      : 0.07;
    this.engineGain.gain.setTargetAtTime(targetEngineGain, now, smooth);

    this.exhaustFilter.frequency.setTargetAtTime(140 + rpmNorm * 680, now, smooth);
    this.exhaustGain.gain.setTargetAtTime(
      frame.occupied ? 0.04 + rpmNorm * 0.14 + frame.throttleInput * 0.08 : 0.015,
      now,
      smooth,
    );

    // 仅在高速手刹漂移、急刹或高侧向滑移时拉起橡胶胎噪
    const speedFactor = Math.max(0, Math.min(1, (frame.speedKmh - 10) / 48));
    let skidIntensity = 0;
    if (frame.occupied && speedFactor > 0.02) {
      if (frame.isHandbraking) {
        skidIntensity = 0.34 * speedFactor * (0.65 + Math.min(0.65, Math.abs(frame.steering) * 1.4));
      } else if (frame.lateralSlipMs > 2.8) {
        skidIntensity = Math.min(0.28, (frame.lateralSlipMs - 2.6) * 0.048) * speedFactor;
      } else if (frame.isBraking && frame.speedKmh > 28) {
        skidIntensity = 0.16 * speedFactor;
      } else if (frame.speedKmh > 46 && Math.abs(frame.steering) > 0.22) {
        skidIntensity = 0.12 * speedFactor * Math.abs(frame.steering);
      }
    }

    this.tireBandLow.frequency.setTargetAtTime(1060 + speedFactor * 260, now, 0.06);
    this.tireBandHigh.frequency.setTargetAtTime(2180 + speedFactor * 420, now, 0.06);
    this.tireGain.gain.setTargetAtTime(Math.max(0.0001, skidIntensity), now, 0.045);

    const hornOn = Boolean(frame.occupied && frame.hornActive);
    const isBusHorn = frame.hornToneProfile === 'bus';
    this.hornOscLow.frequency.setTargetAtTime(isBusHorn ? 185 : 412, now, 0.015);
    this.hornOscHigh.frequency.setTargetAtTime(isBusHorn ? 233 : 518, now, 0.015);
    this.hornFilter.frequency.setTargetAtTime(isBusHorn ? 440 : 960, now, 0.02);
    this.hornGain.gain.setTargetAtTime(hornOn ? (isBusHorn ? 0.30 : 0.24) : 0.0001, now, hornOn ? 0.012 : 0.032);
  }

  /** 触发一次空间定位的载具碰撞金属闷响与碎玻璃高频冲击声 */
  public triggerCollisionImpact(intensity: number, worldPos: THREE.Vector3): void {
    const now = this.ctx.currentTime;
    const clamped = Math.max(0.15, Math.min(1, intensity));

    const panner = this.ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.refDistance = 6;
    panner.maxDistance = 120;
    panner.positionX.value = worldPos.x;
    panner.positionY.value = worldPos.y;
    panner.positionZ.value = worldPos.z;
    panner.connect(this.destination);

    // 低频车身钣金沉重撞击闷响
    const thudOsc = this.ctx.createOscillator();
    thudOsc.type = 'triangle';
    thudOsc.frequency.setValueAtTime(115 + clamped * 45, now);
    thudOsc.frequency.exponentialRampToValueAtTime(34, now + 0.24);
    const thudGain = this.ctx.createGain();
    thudGain.gain.setValueAtTime(0.001, now);
    thudGain.gain.linearRampToValueAtTime(0.45 * clamped, now + 0.012);
    thudGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
    thudOsc.connect(thudGain);
    thudGain.connect(panner);

    // 高频金属刮擦与碎玻璃爆裂噪声
    const crunchSrc = this.ctx.createBufferSource();
    crunchSrc.buffer = this.noiseBuffer;
    const crunchFilter = this.ctx.createBiquadFilter();
    crunchFilter.type = 'bandpass';
    crunchFilter.frequency.setValueAtTime(1450 + clamped * 1200, now);
    crunchFilter.Q.setValueAtTime(1.4, now);
    const crunchGain = this.ctx.createGain();
    crunchGain.gain.setValueAtTime(0.001, now);
    crunchGain.gain.linearRampToValueAtTime(0.38 * clamped, now + 0.01);
    crunchGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22 + clamped * 0.2);
    crunchSrc.connect(crunchFilter);
    crunchFilter.connect(crunchGain);
    crunchGain.connect(panner);

    thudOsc.start(now);
    thudOsc.stop(now + 0.36);
    crunchSrc.start(now);
    crunchSrc.stop(now + 0.45);
    crunchSrc.onended = () => {
      thudOsc.disconnect();
      thudGain.disconnect();
      crunchSrc.disconnect();
      crunchFilter.disconnect();
      crunchGain.disconnect();
      panner.disconnect();
    };
  }

  public dispose(): void {
    this.oscPrimary.stop();
    this.oscSub.stop();
    this.oscHarmonic.stop();
    this.exhaustSource.stop();
    this.tireSource.stop();
    this.hornOscLow.stop();
    this.hornOscHigh.stop();
    this.busGain.disconnect();
    this.hornGain.disconnect();
    this.panner.disconnect();
  }
}
