import * as THREE from 'three';
import type { VehicleDoorSoundAction } from '@/engine/audio/VehicleDoorAudioSynth';
import type { VehicleDoorSide } from '@/engine/entities/vehicle/VehicleDoorRig';

export type BoardingPhase =
  | 'idle'
  | 'entering_approach'
  | 'entering_seat'
  | 'exiting_open'
  | 'exiting_close';

/** 上下车状态机每帧向主引擎输出的角色视觉覆写、车门开度与相机过渡载荷 */
export interface BoardingFrameOutput {
  phase: BoardingPhase;
  /** 正在锁控角色走位（entering_* / exiting_open 期间接管主角位置与朝向） */
  overrideCharacter: boolean;
  charPos: THREE.Vector3;
  charYaw: number;
  charSpeedKmh: number;
  charVisible: boolean;
  doorLeftTarget: number;
  doorRightTarget: number;
  /** 相机焦点平滑目标（消除上下车瞬间焦点从主角跳到车体的硬切） */
  cameraFocusPos: THREE.Vector3;
  /** 相机弹簧臂驾驶混合系数 [0=步行, 1=驾驶] */
  cameraDriveBlend: number;
}

/** 状态机事件回调集合（由 EngineApp 挂载物理切换、音效与车身微沉脉冲） */
export interface BoardingCallbacks {
  onDoorSound: (action: VehicleDoorSoundAction, side: VehicleDoorSide) => void;
  onSuspensionDip: (side: VehicleDoorSide, strength: number) => void;
  onEnterPhysicsCommit: () => void;
  onExitPhysicsCommit: (exitSideSign: 1 | -1, worldPos: THREE.Vector3, yaw: number) => void;
}

/**
 * GTA 风格上下车平滑状态机
 * 统筹贴门走位、车门 A 柱铰链开合、拉门/关门空间音效、靠墙自动切副驾门及相机焦点无缝插值
 */
export class BoardingController {
  private phase: BoardingPhase = 'idle';
  private side: VehicleDoorSide = 'L';
  private timer = 0;
  private closeSfxPlayed = false;

  private readonly startCharPos = new THREE.Vector3();
  private startCharYaw = 0;

  private readonly localEntryPos = new THREE.Vector3();
  private readonly localSeatPos = new THREE.Vector3();
  private readonly localExitPos = new THREE.Vector3();
  private readonly worldEntryPos = new THREE.Vector3();
  private readonly worldSeatPos = new THREE.Vector3();
  private readonly worldExitPos = new THREE.Vector3();
  private readonly invQuat = new THREE.Quaternion();
  private readonly tempLocal = new THREE.Vector3();

  private readonly output: BoardingFrameOutput = {
    phase: 'idle',
    overrideCharacter: false,
    charPos: new THREE.Vector3(),
    charYaw: 0,
    charSpeedKmh: 0,
    charVisible: true,
    doorLeftTarget: 0,
    doorRightTarget: 0,
    cameraFocusPos: new THREE.Vector3(),
    cameraDriveBlend: 0,
  };

  private static readonly APPROACH_SEC = 0.44;
  private static readonly SEAT_SEC = 0.56;
  private static readonly EXIT_OPEN_SEC = 0.30;
  private static readonly EXIT_CLOSE_SEC = 0.42;

  public isBlockingInput(): boolean {
    return (
      this.phase === 'entering_approach' ||
      this.phase === 'entering_seat' ||
      this.phase === 'exiting_open'
    );
  }

  public isActive(): boolean {
    return this.phase !== 'idle';
  }

  public cancelImmediate(): void {
    this.phase = 'idle';
    this.timer = 0;
    this.closeSfxPlayed = false;
  }

  /** 发起平滑上车流程：自动判定从主驾左门或副驾右门登车并立刻拉开车门 */
  public startEnter(
    charPos: THREE.Vector3,
    charYaw: number,
    vehPos: THREE.Vector3,
    vehQuat: THREE.Quaternion,
    callbacks: BoardingCallbacks,
  ): boolean {
    if (this.phase !== 'idle') {
      return false;
    }

    this.invQuat.copy(vehQuat).invert();
    this.tempLocal.subVectors(charPos, vehPos).applyQuaternion(this.invQuat);
    this.side = this.tempLocal.x < -0.55 ? 'R' : 'L';
    this.startCharPos.copy(charPos);
    this.startCharYaw = charYaw;
    this.phase = 'entering_approach';
    this.timer = 0;
    this.closeSfxPlayed = false;

    callbacks.onDoorSound('open', this.side);
    return true;
  }

  /** 发起平滑下车流程：若主驾左侧贴墙受阻则自动改由副驾右侧安全门下车 */
  public startExit(
    vehPos: THREE.Vector3,
    leftSideBlocked: boolean,
    callbacks: BoardingCallbacks,
  ): boolean {
    if (this.phase !== 'idle') {
      return false;
    }

    this.side = leftSideBlocked ? 'R' : 'L';
    this.startCharPos.copy(vehPos);
    this.phase = 'exiting_open';
    this.timer = 0;
    this.closeSfxPlayed = false;

    callbacks.onDoorSound('open', this.side);
    callbacks.onSuspensionDip(this.side, 0.85);
    return true;
  }

  /** 每帧推进状态机并计算角色视觉插值、车门目标开度与相机过渡焦点 */
  public update(
    dt: number,
    isDrivingMode: boolean,
    charPos: THREE.Vector3,
    charYaw: number,
    vehPos: THREE.Vector3,
    vehQuat: THREE.Quaternion,
    vehYaw: number,
    exitSideOffsetMeters: number,
    callbacks: BoardingCallbacks,
  ): BoardingFrameOutput {
    const out = this.output;
    if (this.phase === 'idle') {
      out.phase = 'idle';
      out.overrideCharacter = false;
      out.charPos.copy(charPos);
      out.charYaw = charYaw;
      out.charSpeedKmh = 0;
      out.charVisible = !isDrivingMode;
      out.doorLeftTarget = 0;
      out.doorRightTarget = 0;
      out.cameraFocusPos.copy(isDrivingMode ? vehPos : charPos);
      out.cameraDriveBlend = isDrivingMode ? 1 : 0;
      return out;
    }

    const sideSign: 1 | -1 = this.side === 'L' ? 1 : -1;
    const entrySide = Math.max(1.52, exitSideOffsetMeters - 0.55);
    this.localEntryPos.set(sideSign * entrySide, 0.28, -0.06);
    this.localSeatPos.set(sideSign * 0.36, 0.24, -0.14);
    this.localExitPos.set(sideSign * exitSideOffsetMeters, 0.36, -0.08);

    this.worldEntryPos.copy(this.localEntryPos).applyQuaternion(vehQuat).add(vehPos);
    this.worldSeatPos.copy(this.localSeatPos).applyQuaternion(vehQuat).add(vehPos);
    this.worldExitPos.copy(this.localExitPos).applyQuaternion(vehQuat).add(vehPos);

    this.timer += dt;

    if (this.phase === 'entering_approach') {
      const t = THREE.MathUtils.clamp(this.timer / BoardingController.APPROACH_SEC, 0, 1);
      const ease = t * t * (3 - 2 * t);
      out.phase = 'entering_approach';
      out.overrideCharacter = true;
      out.charPos.lerpVectors(this.startCharPos, this.worldEntryPos, ease);
      const targetYaw = Math.atan2(
        this.worldSeatPos.x - this.worldEntryPos.x,
        this.worldSeatPos.z - this.worldEntryPos.z,
      );
      out.charYaw = this.lerpAngle(this.startCharYaw, targetYaw, ease);
      out.charSpeedKmh = 9.5;
      out.charVisible = true;
      out.doorLeftTarget = this.side === 'L' ? 1 : 0;
      out.doorRightTarget = this.side === 'R' ? 1 : 0;
      out.cameraFocusPos.lerpVectors(out.charPos, vehPos, ease * 0.45);
      out.cameraDriveBlend = ease * 0.35;

      if (t >= 1) {
        this.phase = 'entering_seat';
        this.timer = 0;
        this.closeSfxPlayed = false;
        callbacks.onSuspensionDip(this.side, 1.0);
      }
      return out;
    }

    if (this.phase === 'entering_seat') {
      const t = THREE.MathUtils.clamp(this.timer / BoardingController.SEAT_SEC, 0, 1);
      const ease = t * t * (3 - 2 * t);
      out.phase = 'entering_seat';
      out.overrideCharacter = true;
      const seatT = THREE.MathUtils.clamp(t / 0.72, 0, 1);
      const seatEase = seatT * seatT * (3 - 2 * seatT);
      out.charPos.lerpVectors(this.worldEntryPos, this.worldSeatPos, seatEase);
      out.charYaw = vehYaw;
      out.charSpeedKmh = t < 0.65 ? 6.0 : 0;
      // 保持主角在整个开门入座窗口内全程可见，直至车门开始收合后才切换为座舱隐身态，杜绝空门无人的割裂帧
      out.charVisible = t < 0.76;
      const doorOpen = t < 0.68 ? 1 : 0;
      out.doorLeftTarget = this.side === 'L' ? doorOpen : 0;
      out.doorRightTarget = this.side === 'R' ? doorOpen : 0;
      if (!this.closeSfxPlayed && t >= 0.72) {
        this.closeSfxPlayed = true;
        callbacks.onDoorSound('close', this.side);
      }
      out.cameraFocusPos.lerpVectors(this.worldEntryPos, vehPos, 0.45 + ease * 0.55);
      out.cameraDriveBlend = 0.35 + ease * 0.65;

      if (t >= 1) {
        this.phase = 'idle';
        this.timer = 0;
        callbacks.onEnterPhysicsCommit();
      }
      return out;
    }

    if (this.phase === 'exiting_open') {
      const t = THREE.MathUtils.clamp(this.timer / BoardingController.EXIT_OPEN_SEC, 0, 1);
      const ease = t * t * (3 - 2 * t);
      out.phase = 'exiting_open';
      out.overrideCharacter = true;
      out.charPos.lerpVectors(this.worldSeatPos, this.worldExitPos, ease);
      out.charYaw = Math.atan2(
        this.worldExitPos.x - this.worldSeatPos.x,
        this.worldExitPos.z - this.worldSeatPos.z,
      );
      out.charSpeedKmh = 8.5;
      out.charVisible = t > 0.22;
      out.doorLeftTarget = this.side === 'L' ? 1 : 0;
      out.doorRightTarget = this.side === 'R' ? 1 : 0;
      out.cameraFocusPos.lerpVectors(vehPos, this.worldExitPos, ease * 0.65);
      out.cameraDriveBlend = 1 - ease * 0.65;

      if (t >= 1) {
        this.phase = 'exiting_close';
        this.timer = 0;
        this.closeSfxPlayed = false;
        callbacks.onExitPhysicsCommit(sideSign, this.worldExitPos, out.charYaw);
      }
      return out;
    }

    // exiting_close：主角此时已可自由移动，车门自动在身后顺滑关严并播放关门闷响
    const t = THREE.MathUtils.clamp(this.timer / BoardingController.EXIT_CLOSE_SEC, 0, 1);
    out.phase = 'exiting_close';
    out.overrideCharacter = false;
    out.charPos.copy(charPos);
    out.charYaw = charYaw;
    out.charSpeedKmh = 0;
    out.charVisible = true;
    out.doorLeftTarget = 0;
    out.doorRightTarget = 0;
    if (!this.closeSfxPlayed && t >= 0.42) {
      this.closeSfxPlayed = true;
      callbacks.onDoorSound('close', this.side);
    }
    out.cameraFocusPos.copy(charPos);
    out.cameraDriveBlend = Math.max(0, 0.35 * (1 - t));

    if (t >= 1) {
      this.phase = 'idle';
      this.timer = 0;
    }
    return out;
  }

  private lerpAngle(a: number, b: number, t: number): number {
    const diff = Math.atan2(Math.sin(b - a), Math.cos(b - a));
    return a + diff * t;
  }
}
