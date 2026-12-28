import type * as THREE from 'three';
import type { WheelVisualState } from '@/engine/physics/PhysicsWorld';

/** 每帧同步主角超跑空间姿态、四轮悬挂、车体惯性俯仰与前后车灯光影的遥测载荷 */
export interface VehicleSyncPayload {
  dt: number;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  wheels: WheelVisualState[];
  speedKmh: number;
  forwardSpeedMs: number;
  lateralSlipMs: number;
  steering: number;
  isBraking: boolean;
  isHandbraking: boolean;
  isDusk: boolean;
  headlightsOn: boolean;
  occupied: boolean;
  doorLeftTarget: number;
  doorRightTarget: number;
  cameraQuaternion: THREE.Quaternion;
}
