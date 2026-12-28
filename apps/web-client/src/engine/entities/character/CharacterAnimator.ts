import * as THREE from 'three';
import type { CharacterAnimState } from '@/engine/entities/character/CharacterTypes';

/**
 * 第三人称主角骨骼动画混合器
 * 负责管理 Idle / Walk / Run / Jump 四条骨骼轨道的权重平滑交叉淡入淡出与步频动态缩放
 */
export class CharacterAnimator {
  private readonly mixer: THREE.AnimationMixer;
  private readonly actions = new Map<CharacterAnimState, THREE.AnimationAction>();
  private currentState: CharacterAnimState = 'Idle';
  private airborneTimer = 0;

  /** 下楼梯坎时抑制单帧悬空误触发跳跃动画的去抖阈值（秒） */
  private static readonly AIRBORNE_DEBOUNCE_SEC = 0.085;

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

  /** 根据水平移速、冲刺标记与离地状态推进骨骼混合器 */
  public update(
    dt: number,
    speedKmh: number,
    isGrounded: boolean,
    isJumpingUp: boolean,
    sprinting: boolean,
  ): CharacterAnimState {
    if (isGrounded) {
      this.airborneTimer = 0;
    } else {
      this.airborneTimer += dt;
    }

    const nextState = this.resolveTargetState(
      speedKmh,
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
          THREE.MathUtils.clamp(speedKmh / 16.5, 0.72, 1.32),
        );
      } else if (this.currentState === 'Run') {
        activeAction.setEffectiveTimeScale(
          THREE.MathUtils.clamp(speedKmh / 28.5, 0.85, 1.28),
        );
      } else {
        activeAction.setEffectiveTimeScale(1.0);
      }
    }

    this.mixer.update(dt);
    return this.currentState;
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
    if (speedKmh < 1.1) {
      return 'Idle';
    }
    if (speedKmh > 21.0 || (sprinting && speedKmh > 9.0)) {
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

    const fadeDuration = nextState === 'Jump' ? 0.12 : 0.2;
    nextAction.reset();
    nextAction.enabled = true;
    nextAction.setEffectiveTimeScale(1.0);
    nextAction.setEffectiveWeight(1.0);

    if (prevAction && prevAction !== nextAction) {
      nextAction.crossFadeFrom(prevAction, fadeDuration, false);
    }
    nextAction.play();
    this.currentState = nextState;
  }
}
