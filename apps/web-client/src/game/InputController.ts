import type { PlayerInputCommand } from '@chongqing/protocol';

/**
 * 采集键盘输入与 PointerLock 鼠标视角增量，生成与网络层同构的标准化输入指令
 */
export class InputController {
  private readonly pressedKeys = new Set<string>();
  private interactQueued = false;
  private lightingToggleQueued = false;
  private headlightToggleQueued = false;
  private radarZoomToggleQueued = false;
  private transitCycleQueued = false;
  private menuToggleQueued = false;
  private audioMuteToggleQueued = false;
  private telemetryToggleQueued = false;
  private weatherToggleQueued = false;
  private vehicleCycleQueued = false;
  private vehicleRepairQueued = false;
  private vehicleRescueQueued = false;
  private photoModeToggleQueued = false;
  private photoCaptureQueued = false;
  private photoFilterIndexQueued = -1;
  private radioCycleQueued = false;
  private timeTrialToggleQueued = false;
  private landmarkIndexQueued = -1;
  private wheelDeltaAccum = 0;
  private pointerLocked = false;
  private menuOpen = false;
  private photoModeActive = false;
  private yaw = -0.55;
  private pitch = 0.24;
  private seq = 0;

  private readonly targetElement: HTMLElement;
  private readonly onKeyDownBound: (event: KeyboardEvent) => void;
  private readonly onKeyUpBound: (event: KeyboardEvent) => void;
  private readonly onMouseMoveBound: (event: MouseEvent) => void;
  private readonly onWheelBound: (event: WheelEvent) => void;
  private readonly onPointerLockChangeBound: () => void;
  private readonly onClickBound: () => void;

  /** 俯仰角上下限，防止越过天顶翻转并兼顾仰视重庆高架与俯视江面 */
  private static readonly MIN_PITCH = -0.45;
  private static readonly MAX_PITCH = 1.15;
  private static readonly MOUSE_SENSITIVITY = 0.0022;

  constructor(targetElement: HTMLElement) {
    this.targetElement = targetElement;

    this.onKeyDownBound = (event: KeyboardEvent) => {
      if (event.code === 'Space' || event.code === 'Tab') {
        event.preventDefault();
      }
      if (event.code === 'Tab' && !event.repeat) {
        this.menuToggleQueued = true;
        return;
      }
      if (this.menuOpen) {
        if (event.code === 'Escape' && !event.repeat) {
          this.menuToggleQueued = true;
        }
        return;
      }
      if (event.code === 'KeyC' && !event.repeat) {
        this.photoModeToggleQueued = true;
        return;
      }
      if (this.photoModeActive) {
        if (event.code === 'Escape' && !event.repeat) {
          this.photoModeToggleQueued = true;
          return;
        }
        if ((event.code === 'Space' || event.code === 'Enter') && !event.repeat) {
          this.photoCaptureQueued = true;
          return;
        }
        if (!event.repeat && event.code.startsWith('Digit')) {
          const idx = Number(event.code.slice(5)) - 1;
          if (idx >= 0 && idx <= 4) {
            this.photoFilterIndexQueued = idx;
          }
          return;
        }
        this.pressedKeys.add(event.code);
        return;
      }
      if (event.code === 'KeyF' && !event.repeat) {
        this.interactQueued = true;
      }
      if (event.code === 'KeyL' && !event.repeat) {
        this.lightingToggleQueued = true;
      }
      if (event.code === 'KeyH' && !event.repeat) {
        this.headlightToggleQueued = true;
      }
      if (event.code === 'KeyM' && !event.repeat) {
        this.radarZoomToggleQueued = true;
      }
      if (event.code === 'KeyT' && !event.repeat) {
        this.transitCycleQueued = true;
      }
      if (event.code === 'KeyV' && !event.repeat) {
        this.audioMuteToggleQueued = true;
      }
      if (event.code === 'KeyP' && !event.repeat) {
        this.telemetryToggleQueued = true;
      }
      if (event.code === 'KeyR' && !event.repeat) {
        this.weatherToggleQueued = true;
      }
      if (event.code === 'KeyG' && !event.repeat) {
        this.vehicleCycleQueued = true;
      }
      if (event.code === 'KeyK' && !event.repeat) {
        this.vehicleRepairQueued = true;
      }
      if (event.code === 'KeyU' && !event.repeat) {
        this.vehicleRescueQueued = true;
      }
      if (event.code === 'KeyQ' && !event.repeat) {
        this.radioCycleQueued = true;
      }
      if (event.code === 'KeyN' && !event.repeat) {
        this.timeTrialToggleQueued = true;
      }
      if (!event.repeat && event.code.startsWith('Digit')) {
        const idx = Number(event.code.slice(5)) - 1;
        if (idx >= 0 && idx <= 5) {
          this.landmarkIndexQueued = idx;
        }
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

    this.onWheelBound = (event: WheelEvent) => {
      if (this.photoModeActive) {
        this.wheelDeltaAccum += event.deltaY;
      }
    };

    this.onPointerLockChangeBound = () => {
      this.pointerLocked = document.pointerLockElement === this.targetElement;
      if (!this.pointerLocked) {
        this.pressedKeys.clear();
      }
    };

    this.onClickBound = () => {
      if (!this.pointerLocked && !this.menuOpen) {
        void this.targetElement.requestPointerLock();
      }
    };

    window.addEventListener('keydown', this.onKeyDownBound);
    window.addEventListener('keyup', this.onKeyUpBound);
    window.addEventListener('mousemove', this.onMouseMoveBound);
    window.addEventListener('wheel', this.onWheelBound, { passive: true });
    document.addEventListener('pointerlockchange', this.onPointerLockChangeBound);
    this.targetElement.addEventListener('click', this.onClickBound);
  }

  public setCameraYaw(yaw: number): void {
    this.yaw = yaw;
  }

  public setCameraPitch(pitch: number): void {
    this.pitch = Math.max(
      InputController.MIN_PITCH,
      Math.min(InputController.MAX_PITCH, pitch),
    );
  }

  /** 设置战术导览菜单开关状态：打开时自动释放鼠标锁定并清空按住键位 */
  public setMenuOpen(open: boolean): void {
    this.menuOpen = open;
    if (open) {
      this.pressedKeys.clear();
      if (document.pointerLockElement === this.targetElement) {
        document.exitPointerLock();
      }
    }
  }

  /** 消费一次性 Tab 键山城战术菜单切换请求 */
  public consumeMenuToggle(): boolean {
    const triggered = this.menuToggleQueued;
    this.menuToggleQueued = false;
    return triggered;
  }

  /** 消费一次性光照时段切换按键请求 */
  public consumeLightingToggle(): boolean {
    const triggered = this.lightingToggleQueued;
    this.lightingToggleQueued = false;
    return triggered;
  }

  /** 消费一次性 H 键山城越野车远光大灯开关请求 */
  public consumeHeadlightToggle(): boolean {
    const triggered = this.headlightToggleQueued;
    this.headlightToggleQueued = false;
    return triggered;
  }

  /** 消费一次性 M 键雷达街区/半岛缩放切换请求 */
  public consumeRadarZoomToggle(): boolean {
    const triggered = this.radarZoomToggleQueued;
    this.radarZoomToggleQueued = false;
    return triggered;
  }

  /** 消费一次性 T 键轨道列车乘车观景切换请求 */
  public consumeTransitCycle(): boolean {
    const triggered = this.transitCycleQueued;
    this.transitCycleQueued = false;
    return triggered;
  }

  /** 消费一次性 V 键 3D 空间环境音效静音切换请求 */
  public consumeAudioMuteToggle(): boolean {
    const triggered = this.audioMuteToggleQueued;
    this.audioMuteToggleQueued = false;
    return triggered;
  }

  /** 消费一次性 P 键性能遥测角标显隐切换请求 */
  public consumeTelemetryToggle(): boolean {
    const triggered = this.telemetryToggleQueued;
    this.telemetryToggleQueued = false;
    return triggered;
  }

  /** 消费一次性 R 键山城动态细雨天气切换请求 */
  public consumeWeatherToggle(): boolean {
    const triggered = this.weatherToggleQueued;
    this.weatherToggleQueued = false;
    return triggered;
  }

  /** 消费一次性 G 键车库多车种循环切换请求 */
  public consumeVehicleCycle(): boolean {
    const triggered = this.vehicleCycleQueued;
    this.vehicleCycleQueued = false;
    return triggered;
  }

  /** 消费一次性 K 键载具一键修复请求 */
  public consumeVehicleRepair(): boolean {
    const triggered = this.vehicleRepairQueued;
    this.vehicleRepairQueued = false;
    return triggered;
  }

  /** 设置自由拍照模式激活状态：激活时数字键 1–5 切滤镜、Space 快门、滚轮调焦 */
  public setPhotoModeActive(active: boolean): void {
    this.photoModeActive = active;
    this.wheelDeltaAccum = 0;
    if (active) {
      this.pressedKeys.clear();
    }
  }

  /** 消费一次性 U 键翻车扶正与道路脱困复位请求 */
  public consumeVehicleRescue(): boolean {
    const triggered = this.vehicleRescueQueued;
    this.vehicleRescueQueued = false;
    return triggered;
  }

  /** 消费一次性 C 键自由拍照打卡模式切换请求 */
  public consumePhotoModeToggle(): boolean {
    const triggered = this.photoModeToggleQueued;
    this.photoModeToggleQueued = false;
    return triggered;
  }

  /** 消费拍照模式下一次性快门拍摄请求 */
  public consumePhotoCapture(): boolean {
    const triggered = this.photoCaptureQueued;
    this.photoCaptureQueued = false;
    return triggered;
  }

  /** 消费拍照模式下 1–5 快捷滤镜切换索引 */
  public consumePhotoFilterIndex(): number {
    const idx = this.photoFilterIndexQueued;
    this.photoFilterIndexQueued = -1;
    return idx;
  }

  /** 消费一次性 Q 键山城车载电台切台请求 */
  public consumeRadioCycle(): boolean {
    const triggered = this.radioCycleQueued;
    this.radioCycleQueued = false;
    return triggered;
  }

  /** 消费一次性 N 键渝中极速限时挑战启停请求 */
  public consumeTimeTrialToggle(): boolean {
    const triggered = this.timeTrialToggleQueued;
    this.timeTrialToggleQueued = false;
    return triggered;
  }

  /** 采样驾驶态持续按住 E 键的汽车鸣笛状态 */
  public isHornDown(): boolean {
    return !this.menuOpen && !this.photoModeActive && this.isDown('KeyE');
  }

  /** 采样拍照模式下 Q/E 自由垂直升降输入与滚轮变焦增量 */
  public samplePhotoAxis(): { up: number; wheelDelta: number } {
    const up = (this.isDown('KeyE') ? 1 : 0) - (this.isDown('KeyQ') ? 1 : 0);
    const wheelDelta = this.wheelDeltaAccum;
    this.wheelDeltaAccum = 0;
    return { up, wheelDelta };
  }

  /** 消费一次性数字键 1–6 地标巡礼瞬移请求 */
  public consumeLandmarkJumpIndex(): number {
    const idx = this.landmarkIndexQueued;
    this.landmarkIndexQueued = -1;
    return idx;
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
    window.removeEventListener('wheel', this.onWheelBound);
    document.removeEventListener('pointerlockchange', this.onPointerLockChangeBound);
    this.targetElement.removeEventListener('click', this.onClickBound);
  }

  private isDown(code: string): boolean {
    return this.pressedKeys.has(code);
  }
}
