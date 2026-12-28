import * as THREE from 'three';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import type { CharacterAnimState } from '@/engine/entities/character/CharacterTypes';

/**
 * 第三人称主角骨骼动画混合器
 * 负责管理 Idle / Walk / Run / Jump 四条骨骼轨道的权重平滑交叉淡入淡出、步频动态缩放与双脚触地相位事件
 */
export class CharacterAnimator {
  private readonly mixer: THREE.AnimationMixer;
  private readonly actions = new Map<CharacterAnimState, THREE.AnimationAction>();
  private readonly pendingFootsteps: FootstepEventKind[] = [];
  private currentState: CharacterAnimState = 'Idle';
  private airborneTimer = 0;
  private wasGrounded = true;
  private smoothedSpeedKmh = 0;
  private prevGaitPhase = -1;

  /** 重庆梯坎下坡时抑制短暂悬空误触发跳跃动画的去抖阈值（秒） */
  private static readonly AIRBORNE_DEBOUNCE_SEC = 0.15;
  /** 左右脚落地相位节点（归一化至单轮步态循环 [0, 1)） */
  private static readonly FOOT_STRIKE_PHASES: readonly [number, number] = [0.14, 0.64];

  constructor(modelRoot: THREE.Object3D, clips: THREE.AnimationClip[]) {
    this.mixer = new THREE.AnimationMixer(modelRoot);

    const states: CharacterAnimState[] = ['Idle', 'Walk', 'Run', 'Jump'];
    for (const state of states) {
      const clip = THREE.AnimationClip.findByName(clips, state);
      if (!clip) {
        throw new Error(`角色 GLB 缺少必需的骨骼动画轨道: ${state}`);
      }
      const action = this.mixer.clipAction(clip);
      if (state === 'Jump') {
        action.setLoop(THREE.LoopOnce, 1);
        action.clampWhenFinished = true;
      } else {
        action.setLoop(THREE.LoopRepeat, Infinity);
      }
      this.actions.set(state, action);
    }

    const idleAction = this.actions.get('Idle');
    if (idleAction) {
      idleAction.reset().setEffectiveWeight(1).play();
    }
  }

  /** 根据平滑水平移速、冲刺标记与离地状态推进骨骼混合器 */
  public update(
    dt: number,
    speedKmh: number,
    isGrounded: boolean,
    isJumpingUp: boolean,
    sprinting: boolean,
  ): CharacterAnimState {
    if (isGrounded) {
      if (!this.wasGrounded && this.airborneTimer >= 0.18) {
        this.pendingFootsteps.push('land');
      }
      this.airborneTimer = 0;
    } else {
      this.airborneTimer += dt;
    }
    this.wasGrounded = isGrounded;

    // 对移速做低通滤波，避免越过路缘石或地形接缝时的瞬态降速打断步态
    this.smoothedSpeedKmh = THREE.MathUtils.lerp(
      this.smoothedSpeedKmh,
      speedKmh,
      1 - Math.exp(-14 * Math.max(0.001, dt)),
    );

    const nextState = this.resolveTargetState(
      this.smoothedSpeedKmh,
      isGrounded,
      isJumpingUp,
      sprinting,
    );
    if (nextState !== this.currentState) {
      this.transitionTo(nextState);
    }

    const activeAction = this.actions.get(this.currentState);
    if (activeAction) {
      if (this.currentState === 'Walk') {
        activeAction.setEffectiveTimeScale(
          THREE.MathUtils.clamp(this.smoothedSpeedKmh / 10.8, 0.78, 1.38),
        );
      } else if (this.currentState === 'Run') {
        activeAction.setEffectiveTimeScale(
          THREE.MathUtils.clamp(this.smoothedSpeedKmh / 21.5, 0.85, 1.35),
        );
      } else {
        activeAction.setEffectiveTimeScale(1.0);
      }
    }

    this.mixer.update(dt);
    this.sampleGaitFootsteps(isGrounded);
    return this.currentState;
  }

  /** 排空本帧累积的骨骼步态触地事件（复用外部数组避免每帧分配） */
  public drainFootstepEvents(out: FootstepEventKind[]): number {
    out.length = 0;
    for (let i = 0; i < this.pendingFootsteps.length; i += 1) {
      out.push(this.pendingFootsteps[i]);
    }
    this.pendingFootsteps.length = 0;
    return out.length;
  }

  public getState(): CharacterAnimState {
    return this.currentState;
  }

  public dispose(): void {
    this.mixer.stopAllAction();
  }

  private resolveTargetState(
    speedKmh: number,
    isGrounded: boolean,
    isJumpingUp: boolean,
    sprinting: boolean,
  ): CharacterAnimState {
    if (
      !isGrounded &&
      (isJumpingUp || this.airborneTimer >= CharacterAnimator.AIRBORNE_DEBOUNCE_SEC)
    ) {
      return 'Jump';
    }

    // 施密特滞回区间：防止起步、停步或切换冲刺临界速度附近产生状态震荡
    if (this.currentState === 'Idle') {
      if (speedKmh < 1.15) {
        return 'Idle';
      }
      return sprinting && speedKmh > 7.5 ? 'Run' : 'Walk';
    }

    if (speedKmh < 0.45) {
      return 'Idle';
    }

    if (this.currentState === 'Run') {
      return !sprinting && speedKmh < 14.0 ? 'Walk' : 'Run';
    }

    if (speedKmh > 16.8 || (sprinting && speedKmh > 7.5)) {
      return 'Run';
    }
    return 'Walk';
  }

  private transitionTo(nextState: CharacterAnimState): void {
    const prevAction = this.actions.get(this.currentState);
    const nextAction = this.actions.get(nextState);
    if (!nextAction) {
      return;
    }

    const isWalkRunSwap =
      (this.currentState === 'Walk' && nextState === 'Run') ||
      (this.currentState === 'Run' && nextState === 'Walk');
    const fadeDuration = nextState === 'Jump' ? 0.12 : isWalkRunSwap ? 0.24 : 0.2;

    nextAction.enabled = true;
    nextAction.setEffectiveTimeScale(1.0);
    nextAction.setEffectiveWeight(1.0);

    if (!isWalkRunSwap) {
      nextAction.reset();
    }

    if (prevAction && prevAction !== nextAction) {
      // Walk 与 Run 互切开启相位时间拉伸对齐（warp=true），避免切换冲刺时双腿相位瞬移打架
      nextAction.crossFadeFrom(prevAction, fadeDuration, isWalkRunSwap);
    }
    nextAction.play();
    this.currentState = nextState;
    if (!isWalkRunSwap) {
      this.prevGaitPhase = -1;
    }
  }

  private sampleGaitFootsteps(isGrounded: boolean): void {
    if (!isGrounded || (this.currentState !== 'Walk' && this.currentState !== 'Run')) {
      this.prevGaitPhase = -1;
      return;
    }
    if (this.smoothedSpeedKmh < 1.2) {
      return;
    }

    const action = this.actions.get(this.currentState);
    if (!action) {
      return;
    }
    const duration = action.getClip().duration;
    if (duration <= 0.05) {
      return;
    }

    const phase = ((action.time % duration) + duration) % duration / duration;
    if (this.prevGaitPhase < 0) {
      this.prevGaitPhase = phase;
      return;
    }

    const prev = this.prevGaitPhase;
    const kind: FootstepEventKind = this.currentState === 'Run' ? 'run' : 'walk';
    for (const strike of CharacterAnimator.FOOT_STRIKE_PHASES) {
      const crossed =
        phase >= prev
          ? prev < strike && phase >= strike
          : prev < strike || phase >= strike;
      if (crossed) {
        this.pendingFootsteps.push(kind);
      }
    }
    this.prevGaitPhase = phase;
  }
}
