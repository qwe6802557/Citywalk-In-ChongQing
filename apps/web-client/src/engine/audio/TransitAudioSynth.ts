import type * as THREE from 'three';

/** 轨道系统暴露给 3D 空间声景的最近车厢声源快照 */
export interface TransitAudioSource {
  lineId: string;
  kind: 'monorail' | 'metro';
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  speedMs: number;
  isDwelling: boolean;
}

const SPEED_OF_SOUND_MS = 343.0;
const MIN_DOPPLER_RATIO = 0.82;
const MAX_DOPPLER_RATIO = 1.22;

/**
 * 计算移动声源相对听者的真实声学多普勒频移系数
 * 声源迎面接近听者时返回值 > 1.0，远离听者时 < 1.0，静止或垂直掠过时 = 1.0
 */
export function computeDopplerRatio(
  sourcePos: { x: number; y: number; z: number },
  sourceVel: { x: number; y: number; z: number },
  listenerPos: { x: number; y: number; z: number },
  listenerVel: { x: number; y: number; z: number },
): number {
  const dx = listenerPos.x - sourcePos.x;
  const dy = listenerPos.y - sourcePos.y;
  const dz = listenerPos.z - sourcePos.z;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 0.25) {
    return 1.0;
  }

  const invDist = 1 / dist;
  const relVx = sourceVel.x - listenerVel.x;
  const relVy = sourceVel.y - listenerVel.y;
  const relVz = sourceVel.z - listenerVel.z;
  // 正值代表声源相对听者正在逼近
  const radialApproach = (relVx * dx + relVy * dy + relVz * dz) * invDist;
  const denom = Math.max(60, SPEED_OF_SOUND_MS - radialApproach);
  const raw = SPEED_OF_SOUND_MS / denom;
  return Math.max(MIN_DOPPLER_RATIO, Math.min(MAX_DOPPLER_RATIO, raw));
}

interface TrainAudioChannel {
  panner: PannerNode;
  rumbleSource: AudioBufferSourceNode;
  rumbleFilter: BiquadFilterNode;
  rumbleGain: GainNode;
  motorOsc: OscillatorNode;
  motorGain: GainNode;
  clackLfo: OscillatorNode;
  clackDepth: GainNode;
  kind: 'monorail' | 'metro';
}

/**
 * 重庆轨道交通 2 号线穿楼单轨与 6 号线千厮门跨江地铁的 3D 空间多普勒合成器
 * - 2 号线跨座式单轨：低频橡胶滚轮轰鸣 + 标志性 IGBT 牵引逆变器变频啸叫 + 穿楼隧道声学增压
 * - 6 号线跨江地铁：钢轮滚动频谱 + 速度相关轨缝节奏脉冲 + 钢桁架桥箱低频共鸣
 */
export class TransitAudioSynth {
  private readonly ctx: AudioContext;
  private readonly destination: AudioNode;
  private readonly noiseBuffer: AudioBuffer;
  private readonly channels = new Map<string, TrainAudioChannel>();

  constructor(ctx: AudioContext, destination: AudioNode, noiseBuffer: AudioBuffer) {
    this.ctx = ctx;
    this.destination = destination;
    this.noiseBuffer = noiseBuffer;
  }

  public update(
    sources: readonly TransitAudioSource[],
    listenerPos: THREE.Vector3,
    listenerVel: THREE.Vector3,
  ): void {
    const now = this.ctx.currentTime;

    for (const src of sources) {
      let ch = this.channels.get(src.lineId);
      if (!ch) {
        ch = this.createChannel(src.kind);
        this.channels.set(src.lineId, ch);
      }

      ch.panner.positionX.setTargetAtTime(src.position.x, now, 0.035);
      ch.panner.positionY.setTargetAtTime(src.position.y + 1.5, now, 0.035);
      ch.panner.positionZ.setTargetAtTime(src.position.z, now, 0.035);

      const doppler = computeDopplerRatio(src.position, src.velocity, listenerPos, listenerVel);
      const speedNorm = Math.max(0, Math.min(1, src.speedMs / 18.0));

      // 检测 2 号线是否正穿越李子坝 6F-8F 穿楼站厅半封闭拱洞，增强中低频轰鸣共鸣
      const inPierceTunnel =
        src.kind === 'monorail' &&
        Math.abs(src.position.x + 328) < 34 &&
        Math.abs(src.position.z + 136.5) < 24;
      const tunnelBoost = inPierceTunnel ? 1.38 : 1.0;

      if (src.kind === 'monorail') {
        const rumbleCutoff = (135 + speedNorm * 420) * doppler;
        const rumbleVol = src.isDwelling
          ? 0.025
          : (0.04 + speedNorm * 0.42) * tunnelBoost;
        ch.rumbleFilter.frequency.setTargetAtTime(rumbleCutoff, now, 0.06);
        ch.rumbleGain.gain.setTargetAtTime(rumbleVol, now, 0.07);

        const motorHz = (165 + speedNorm * 365) * doppler;
        const motorVol = src.isDwelling ? 0.008 : (0.015 + speedNorm * 0.055) * tunnelBoost;
        ch.motorOsc.frequency.setTargetAtTime(motorHz, now, 0.06);
        ch.motorGain.gain.setTargetAtTime(motorVol, now, 0.08);
        ch.clackDepth.gain.setTargetAtTime(0.0001, now, 0.08);
      } else {
        const railCenter = (340 + speedNorm * 680) * doppler;
        const railVol = src.isDwelling ? 0.02 : 0.05 + speedNorm * 0.36;
        ch.rumbleFilter.frequency.setTargetAtTime(railCenter, now, 0.06);
        ch.rumbleGain.gain.setTargetAtTime(railVol, now, 0.07);

        const clackRate = Math.max(0.5, (src.speedMs / 12.5) * doppler);
        ch.clackLfo.frequency.setTargetAtTime(clackRate, now, 0.08);
        ch.clackDepth.gain.setTargetAtTime(speedNorm * 0.09, now, 0.08);

        const trussHumHz = (98 + speedNorm * 72) * doppler;
        ch.motorOsc.frequency.setTargetAtTime(trussHumHz, now, 0.06);
        ch.motorGain.gain.setTargetAtTime(src.isDwelling ? 0.005 : 0.03 + speedNorm * 0.05, now, 0.08);
      }
    }
  }

  public dispose(): void {
    for (const ch of this.channels.values()) {
      ch.rumbleSource.stop();
      ch.motorOsc.stop();
      ch.clackLfo.stop();
      ch.panner.disconnect();
    }
    this.channels.clear();
  }

  private createChannel(kind: 'monorail' | 'metro'): TrainAudioChannel {
    const panner = this.ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = 16;
    panner.maxDistance = 320;
    panner.rolloffFactor = 1.25;
    panner.connect(this.destination);

    const rumbleSource = this.ctx.createBufferSource();
    rumbleSource.buffer = this.noiseBuffer;
    rumbleSource.loop = true;

    const rumbleFilter = this.ctx.createBiquadFilter();
    rumbleFilter.type = kind === 'monorail' ? 'lowpass' : 'bandpass';
    rumbleFilter.frequency.value = kind === 'monorail' ? 240 : 520;
    rumbleFilter.Q.value = kind === 'monorail' ? 1.4 : 1.1;

    const rumbleGain = this.ctx.createGain();
    rumbleGain.gain.value = 0.0001;

    rumbleSource.connect(rumbleFilter);
    rumbleFilter.connect(rumbleGain);
    rumbleGain.connect(panner);

    const motorOsc = this.ctx.createOscillator();
    motorOsc.type = kind === 'monorail' ? 'triangle' : 'sine';
    motorOsc.frequency.value = kind === 'monorail' ? 220 : 110;
    const motorGain = this.ctx.createGain();
    motorGain.gain.value = 0.0001;
    motorOsc.connect(motorGain);
    motorGain.connect(panner);

    // 钢轨轨缝节奏调制器
    const clackLfo = this.ctx.createOscillator();
    clackLfo.type = 'sine';
    clackLfo.frequency.value = 1.2;
    const clackDepth = this.ctx.createGain();
    clackDepth.gain.value = 0.0001;
    clackLfo.connect(clackDepth);
    clackDepth.connect(rumbleGain.gain);

    rumbleSource.start();
    motorOsc.start();
    clackLfo.start();

    return {
      panner,
      rumbleSource,
      rumbleFilter,
      rumbleGain,
      motorOsc,
      motorGain,
      clackLfo,
      clackDepth,
      kind,
    };
  }
}
