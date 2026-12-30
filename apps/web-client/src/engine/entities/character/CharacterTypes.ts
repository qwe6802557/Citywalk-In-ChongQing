import type * as THREE from 'three';

/** 第三人称骨骼主角的四态动画名称（与 Blender NLA 导出轨道严格同名） */
export type CharacterAnimState = 'Idle' | 'Walk' | 'Run' | 'Jump';

/** 每帧驱动第三人称主角位置、朝向与骨骼动画状态机的同步参数 */
export interface CharacterSyncPayload {
  dt: number;
  position: THREE.Vector3;
  yaw: number;
  speedKmh: number;
  isGrounded: boolean;
  isJumpingUp: boolean;
  sprinting: boolean;
  visible: boolean;
  groundNormal?: { x: number; y: number; z: number };
}
