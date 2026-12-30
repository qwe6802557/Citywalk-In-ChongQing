import * as THREE from 'three';
import type {
  CharacterPhysicsState,
  VehiclePhysicsState,
} from '@/engine/physics/PhysicsWorld';

/**
 * 固定物理步长（60Hz）与高刷渲染帧（90/120/144Hz）间的零 GC 双缓冲插值器
 * 消除高刷新率屏幕下步行移动与车辆行驶的微卡顿，并在瞬移/下车交接时支持单帧强制对齐
 */
export class FrameInterpolationBuffer {
  public readonly prevCharPos = new THREE.Vector3();
  public readonly currCharPos = new THREE.Vector3();
  public readonly renderCharPos = new THREE.Vector3();
  public prevCharYaw = 0;
  public currCharYaw = 0;
  public renderCharYaw = 0;

  public readonly prevVehPos = new THREE.Vector3();
  public readonly currVehPos = new THREE.Vector3();
  public readonly renderVehPos = new THREE.Vector3();
  public readonly prevVehQuat = new THREE.Quaternion();
  public readonly currVehQuat = new THREE.Quaternion();
  public readonly renderVehQuat = new THREE.Quaternion();

  private primed = false;

  /** 标记下一帧物理同步前需重新采样起止位姿（用于瞬移、换车或救援复位） */
  public invalidate(): void {
    this.primed = false;
  }

  /** 若尚未初始化或刚发生瞬移，则将前后两帧缓存同步至当前物理快照 */
  public primeIfNeeded(
    characterState: CharacterPhysicsState,
    vehicleState: VehiclePhysicsState,
  ): void {
    if (this.primed) {
      return;
    }
    this.prevCharPos.copy(characterState.position);
    this.currCharPos.copy(characterState.position);
    this.prevCharYaw = characterState.yaw;
    this.currCharYaw = characterState.yaw;
    this.prevVehPos.copy(vehicleState.position);
    this.currVehPos.copy(vehicleState.position);
    this.prevVehQuat.copy(vehicleState.quaternion);
    this.currVehQuat.copy(vehicleState.quaternion);
    this.primed = true;
  }

  /** 下车交接当帧强制对齐角色双缓冲位姿，避免 1 帧闪回旧停车位导致镜头跳变 */
  public snapCharacter(position: THREE.Vector3, yaw: number): void {
    this.prevCharPos.copy(position);
    this.currCharPos.copy(position);
    this.renderCharPos.copy(position);
    this.prevCharYaw = yaw;
    this.currCharYaw = yaw;
    this.renderCharYaw = yaw;
  }

  /** 物理步进前滚动当前快照为上一帧基准 */
  public capturePreStep(): void {
    this.prevCharPos.copy(this.currCharPos);
    this.prevCharYaw = this.currCharYaw;
    this.prevVehPos.copy(this.currVehPos);
    this.prevVehQuat.copy(this.currVehQuat);
  }

  /** 物理步进后记录最新状态为本帧插值终点 */
  public capturePostStep(
    characterState: CharacterPhysicsState,
    vehicleState: VehiclePhysicsState,
  ): void {
    this.currCharPos.copy(characterState.position);
    this.currCharYaw = characterState.yaw;
    this.currVehPos.copy(vehicleState.position);
    this.currVehQuat.copy(vehicleState.quaternion);
  }

  /** 按物理时间余量比例计算渲染帧平滑位姿 */
  public interpolate(alpha: number): void {
    const t = THREE.MathUtils.clamp(alpha, 0, 1);
    this.renderCharPos.lerpVectors(this.prevCharPos, this.currCharPos, t);
    const charYawDelta = Math.atan2(
      Math.sin(this.currCharYaw - this.prevCharYaw),
      Math.cos(this.currCharYaw - this.prevCharYaw),
    );
    this.renderCharYaw = this.prevCharYaw + charYawDelta * t;
    this.renderVehPos.lerpVectors(this.prevVehPos, this.currVehPos, t);
    this.renderVehQuat.slerpQuaternions(this.prevVehQuat, this.currVehQuat, t);
  }
}
