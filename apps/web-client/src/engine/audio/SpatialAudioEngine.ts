import * as THREE from 'three';
import {
  AmbientAudioSynth,
  type AmbientAudioFrame,
} from '@/engine/audio/AmbientAudioSynth';
import {
  CarRadioSynth,
  type RadioFrameState,
} from '@/engine/audio/CarRadioSynth';
import {
  FootstepAudioSynth,
  type FootstepAudioEvent,
} from '@/engine/audio/FootstepAudioSynth';
import {
  TransitAudioSynth,
  type TransitAudioSource,
} from '@/engine/audio/TransitAudioSynth';
import {
  VehicleAudioSynth,
  type VehicleAudioFrame,
} from '@/engine/audio/VehicleAudioSynth';
import {
  VehicleDoorAudioSynth,
  type VehicleDoorSoundAction,
} from '@/engine/audio/VehicleDoorAudioSynth';

/** 空间音效引擎每帧更新总载荷 */
export interface SpatialAudioFramePayload {
  dt: number;
  camera: THREE.Camera;
  vehicle: VehicleAudioFrame;
  transitSources: readonly TransitAudioSource[];
  ambient: AmbientAudioFrame;
  radio: RadioFrameState;
}

/** 生成无缝循环的 3 秒粉红噪声缓冲区（用于风声、江水与轨道/排气滤噪） */
function createPinkNoiseBuffer(ctx: AudioContext, durationSec = 3): AudioBuffer {
  const sampleCount = Math.floor(ctx.sampleRate * durationSec);
  const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
  const out = buffer.getChannelData(0);

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;

  for (let i = 0; i < sampleCount; i += 1) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
  }
  return buffer;
}

/**
 * 重庆 3D 空间环境音效主控引擎（基于 Web Audio API + HRTF 空间化）
 * - 严格遵守浏览器 Autoplay 规范：监听首次用户手势静默创建并唤醒 AudioContext
 * - 统一管理 MasterGain -> DynamicsCompressor 防爆音母线与相机 AudioListener 位姿同步
 */
export class SpatialAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;

  private vehicleSynth: VehicleAudioSynth | null = null;
  private transitSynth: TransitAudioSynth | null = null;
  private ambientSynth: AmbientAudioSynth | null = null;
  private footstepSynth: FootstepAudioSynth | null = null;
  private doorSynth: VehicleDoorAudioSynth | null = null;
  private radioSynth: CarRadioSynth | null = null;
  private pendingRadioStationIndex = 0;

  private muted = false;
  private unlocked = false;
  private disposed = false;

  private readonly listenerPos = new THREE.Vector3();
  private readonly prevListenerPos = new THREE.Vector3();
  private readonly listenerVel = new THREE.Vector3();
  private readonly listenerFwd = new THREE.Vector3();
  private readonly listenerUp = new THREE.Vector3();
  private hasPrevListener = false;

  private readonly onGestureUnlockBound: () => void;

  constructor() {
    this.onGestureUnlockBound = () => this.unlockFromUserGesture();
    window.addEventListener('pointerdown', this.onGestureUnlockBound, { passive: true });
    window.addEventListener('keydown', this.onGestureUnlockBound, { passive: true });
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public isUnlocked(): boolean {
    return this.unlocked;
  }

  /** 切换全局静音状态；若尚未解锁且当前操作为取消静音，顺带唤醒音频管线 */
  public toggleMuted(): boolean {
    this.muted = !this.muted;
    if (!this.muted && !this.unlocked) {
      this.unlockFromUserGesture();
    }
    this.syncMasterGain();
    return this.muted;
  }

  /** 触发一次空间定位的多材质脚步或落地重踏声 */
  public triggerFootstep(event: FootstepAudioEvent): void {
    if (!this.ctx || !this.unlocked || this.muted || this.ctx.state !== 'running') {
      return;
    }
    this.footstepSynth?.trigger(event);
  }

  /** 触发一次空间定位的超跑车门开启解扣或厚重关门闷响 */
  public triggerVehicleDoor(action: VehicleDoorSoundAction, worldPos: THREE.Vector3): void {
    if (!this.ctx || !this.unlocked || this.muted || this.ctx.state !== 'running') {
      return;
    }
    this.doorSynth?.trigger(action, worldPos);
  }

  /** 触发一次空间定位的载具碰撞金属冲击与碎裂声 */
  public triggerVehicleImpact(intensity: number, worldPos: THREE.Vector3): void {
    if (!this.ctx || !this.unlocked || this.muted || this.ctx.state !== 'running') {
      return;
    }
    this.vehicleSynth?.triggerCollisionImpact(intensity, worldPos);
  }

  /** 切换山城车载电台频道索引（即使尚未解锁音频亦暂存，待手势唤醒后立即生效） */
  public setRadioStationIndex(stationIndex: number): void {
    this.pendingRadioStationIndex = stationIndex;
    this.radioSynth?.setStationIndex(stationIndex);
  }

  public triggerPhotoShutter(): void {
    if (!this.ctx || !this.unlocked || this.muted || this.ctx.state !== 'running') {
      return;
    }
    this.radioSynth?.triggerShutter();
  }

  public triggerRaceCheckpoint(isFinish: boolean): void {
    if (!this.ctx || !this.unlocked || this.muted || this.ctx.state !== 'running') {
      return;
    }
    this.radioSynth?.triggerCheckpoint(isFinish);
  }

  public triggerRaceCountdown(isGo: boolean): void {
    if (!this.ctx || !this.unlocked || this.muted || this.ctx.state !== 'running') {
      return;
    }
    this.radioSynth?.triggerCountdownBeep(isGo);
  }

  /** 每帧同步相机三维听觉姿态并驱动载具、轨道列车与两江环境声景 */
  public update(payload: SpatialAudioFramePayload): void {
    if (!this.ctx || !this.unlocked || this.muted || this.ctx.state !== 'running') {
      return;
    }

    const { camera, dt } = payload;
    camera.getWorldPosition(this.listenerPos);
    camera.getWorldDirection(this.listenerFwd);
    this.listenerUp.set(0, 1, 0).applyQuaternion(camera.quaternion).normalize();

    if (this.hasPrevListener && dt > 0.0005) {
      // 地标瞬移会产生单帧数百米位移跳变，超过 20m 时直接清零听者速度防多普勒瞬态畸变
      if (this.listenerPos.distanceToSquared(this.prevListenerPos) > 400) {
        this.listenerVel.set(0, 0, 0);
      } else {
        this.listenerVel
          .subVectors(this.listenerPos, this.prevListenerPos)
          .divideScalar(dt);
      }
    } else {
      this.listenerVel.set(0, 0, 0);
      this.hasPrevListener = true;
    }
    this.prevListenerPos.copy(this.listenerPos);

    const listener = this.ctx.listener;
    const now = this.ctx.currentTime;
    if (listener.positionX) {
      listener.positionX.setTargetAtTime(this.listenerPos.x, now, 0.02);
      listener.positionY.setTargetAtTime(this.listenerPos.y, now, 0.02);
      listener.positionZ.setTargetAtTime(this.listenerPos.z, now, 0.02);
      listener.forwardX.setTargetAtTime(this.listenerFwd.x, now, 0.02);
      listener.forwardY.setTargetAtTime(this.listenerFwd.y, now, 0.02);
      listener.forwardZ.setTargetAtTime(this.listenerFwd.z, now, 0.02);
      listener.upX.setTargetAtTime(this.listenerUp.x, now, 0.02);
      listener.upY.setTargetAtTime(this.listenerUp.y, now, 0.02);
      listener.upZ.setTargetAtTime(this.listenerUp.z, now, 0.02);
    }

    this.vehicleSynth?.update(payload.vehicle, dt);
    this.transitSynth?.update(payload.transitSources, this.listenerPos, this.listenerVel);
    this.ambientSynth?.update(payload.ambient, dt);
    this.radioSynth?.update(payload.radio);
  }

  public dispose(): void {
    this.disposed = true;
    window.removeEventListener('pointerdown', this.onGestureUnlockBound);
    window.removeEventListener('keydown', this.onGestureUnlockBound);

    this.vehicleSynth?.dispose();
    this.transitSynth?.dispose();
    this.ambientSynth?.dispose();
    this.footstepSynth?.dispose();
    this.doorSynth?.dispose();
    this.radioSynth?.dispose();
    this.vehicleSynth = null;
    this.transitSynth = null;
    this.ambientSynth = null;
    this.footstepSynth = null;
    this.doorSynth = null;
    this.radioSynth = null;

    this.masterGain?.disconnect();
    this.compressor?.disconnect();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }

  private unlockFromUserGesture(): void {
    if (this.disposed || typeof AudioContext === 'undefined') {
      return;
    }

    if (!this.ctx) {
      const ctx = new AudioContext();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -14;
      compressor.knee.value = 18;
      compressor.ratio.value = 6;
      compressor.attack.value = 0.008;
      compressor.release.value = 0.16;

      const masterGain = ctx.createGain();
      masterGain.gain.value = this.muted ? 0.0001 : 0.78;
      masterGain.connect(compressor);
      compressor.connect(ctx.destination);

      const pinkNoise = createPinkNoiseBuffer(ctx, 3);
      this.vehicleSynth = new VehicleAudioSynth(ctx, masterGain, pinkNoise);
      this.transitSynth = new TransitAudioSynth(ctx, masterGain, pinkNoise);
      this.ambientSynth = new AmbientAudioSynth(ctx, masterGain, pinkNoise);
      this.footstepSynth = new FootstepAudioSynth(ctx, masterGain, pinkNoise);
      this.doorSynth = new VehicleDoorAudioSynth(ctx, masterGain, pinkNoise);
      this.radioSynth = new CarRadioSynth(ctx, masterGain, pinkNoise);
      this.radioSynth.setStationIndex(this.pendingRadioStationIndex);

      this.ctx = ctx;
      this.masterGain = masterGain;
      this.compressor = compressor;
    }

    const detachListeners = (): void => {
      window.removeEventListener('pointerdown', this.onGestureUnlockBound);
      window.removeEventListener('keydown', this.onGestureUnlockBound);
    };

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().then(() => {
        if (!this.disposed && this.ctx?.state === 'running') {
          this.unlocked = true;
          this.syncMasterGain();
          detachListeners();
        }
      });
    } else if (this.ctx.state === 'running') {
      this.unlocked = true;
      this.syncMasterGain();
      detachListeners();
    }
  }

  private syncMasterGain(): void {
    if (!this.ctx || !this.masterGain) {
      return;
    }
    const now = this.ctx.currentTime;
    this.masterGain.gain.setTargetAtTime(this.muted ? 0.0001 : 0.78, now, 0.06);
  }
}
