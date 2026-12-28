import type { PlayerInputCommand } from '@chongqing/protocol';

/**
 * 采集键盘输入与 PointerLock 鼠标视角增量，生成与网络层同构的标准化输入指令
 */
export class InputController {
  private readonly pressedKeys = new Set<string>();
  private interactQueued = false;
  private pointerLocked = false;
  private yaw = -0.55;
  private pitch = 0.24;
  private seq = 0;

  private readonly targetElement: HTMLElement;
  private readonly onKeyDownBound: (event: KeyboardEvent) => void;
  private readonly onKeyUpBound: (event: KeyboardEvent) => void;
  private readonly onMouseMoveBound: (event: MouseEvent) => void;
  private readonly onPointerLockChangeBound: () => void;
  private readonly onClickBound: () => void;

  /** 俯仰角上下限，防止越过天顶翻转并兼顾仰视重庆高架与俯视江面 */
  private static readonly MIN_PITCH = -0.45;
  private static readonly MAX_PITCH = 1.15;
  private static readonly MOUSE_SENSITIVITY = 0.0022;

  constructor(targetElement: HTMLElement) {
    this.targetElement = targetElement;

    this.onKeyDownBound = (event: KeyboardEvent) => {
      if (event.code === 'Space') {
        event.preventDefault();
      }
      if (event.code === 'KeyF' && !event.repeat) {
        this.interactQueued = true;
      }
      this.pressedKeys.add(event.code);
    };

    this.onKeyUpBound = (event: KeyboardEvent) => {
      this.pressedKeys.delete(event.code);
    };

    this.onMouseMoveBound = (event: MouseEvent) => {
      if (!this.pointerLocked) {
        return;
      }
      this.yaw -= event.movementX * InputController.MOUSE_SENSITIVITY;
      const nextPitch = this.pitch + event.movementY * InputController.MOUSE_SENSITIVITY;
      this.pitch = Math.max(
        InputController.MIN_PITCH,
        Math.min(InputController.MAX_PITCH, nextPitch),
      );
    };

    this.onPointerLockChangeBound = () => {
      this.pointerLocked = document.pointerLockElement === this.targetElement;
      if (!this.pointerLocked) {
        this.pressedKeys.clear();
      }
    };

    this.onClickBound = () => {
      if (!this.pointerLocked) {
        void this.targetElement.requestPointerLock();
      }
    };

    window.addEventListener('keydown', this.onKeyDownBound);
    window.addEventListener('keyup', this.onKeyUpBound);
    window.addEventListener('mousemove', this.onMouseMoveBound);
    document.addEventListener('pointerlockchange', this.onPointerLockChangeBound);
    this.targetElement.addEventListener('click', this.onClickBound);
  }

  public setCameraYaw(yaw: number): void {
    this.yaw = yaw;
  }

  public getCameraYaw(): number {
    return this.yaw;
  }

  public getCameraPitch(): number {
    return this.pitch;
  }

  public isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  /** 采样当前帧操作快照并消费一次性边沿触发事件 */
  public sampleCommand(): PlayerInputCommand {
    const forward =
      (this.isDown('KeyW') || this.isDown('ArrowUp') ? 1 : 0) -
      (this.isDown('KeyS') || this.isDown('ArrowDown') ? 1 : 0);

    const right =
      (this.isDown('KeyD') || this.isDown('ArrowRight') ? 1 : 0) -
      (this.isDown('KeyA') || this.isDown('ArrowLeft') ? 1 : 0);

    const interactPressed = this.interactQueued;
    this.interactQueued = false;
    this.seq += 1;

    return {
      seq: this.seq,
      forward,
      right,
      cameraYaw: this.yaw,
      sprint: this.isDown('ShiftLeft') || this.isDown('ShiftRight'),
      jumpOrHandbrake: this.isDown('Space'),
      interactPressed,
    };
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.onKeyDownBound);
    window.removeEventListener('keyup', this.onKeyUpBound);
    window.removeEventListener('mousemove', this.onMouseMoveBound);
    document.removeEventListener('pointerlockchange', this.onPointerLockChangeBound);
    this.targetElement.removeEventListener('click', this.onClickBound);
  }

  private isDown(code: string): boolean {
    return this.pressedKeys.has(code);
  }
}
