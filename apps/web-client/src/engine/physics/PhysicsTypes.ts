import type * as THREE from 'three';

/** 单个车轮同步至渲染层的世界空间姿态参数 */
export interface WheelVisualState {
  connection: THREE.Vector3;
  suspensionLength: number;
  steering: number;
  rotation: number;
  radius: number;
  isInContact: boolean;
  contactPoint: THREE.Vector3;
}

/** 步行角色单步物理推进后的运动与接地状态快照 */
export interface CharacterPhysicsState {
  position: THREE.Vector3;
  yaw: number;
  speedKmh: number;
  isGrounded: boolean;
  isJumpingUp: boolean;
  groundColliderHandle: number | null;
}

/** 四轮射线悬挂载具单步物理推进后的空间姿态与制动遥测快照 */
export interface VehiclePhysicsState {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  yaw: number;
  speedKmh: number;
  forwardSpeedMs: number;
  lateralSlipMs: number;
  steering: number;
  throttleInput: number;
  isBraking: boolean;
  isHandbraking: boolean;
  wheels: WheelVisualState[];
}
