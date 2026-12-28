import * as THREE from 'three';

/** 车门侧别：L 为驾驶员左侧（+X），R 为副驾右侧（-X） */
export type VehicleDoorSide = 'L' | 'R';

/**
 * 山城超跑双侧真实铰链车门控制器
 * 通过精确 A 柱铰链枢轴包裹 Meshopt 量化后的车门节点，确保旋转严格绕前柱轴心展开且闭合零缝隙
 */
export class VehicleDoorRig {
  private readonly leftPivot = new THREE.Group();
  private readonly rightPivot = new THREE.Group();

  private leftOpen = 0;
  private rightOpen = 0;
  private smoothedDipRoll = 0;
  private dipRollVelocity = 0;

  /** Blender 导出的精确前端 A 柱铰链世界坐标（Three.js Y-Up: x=x, y=z, z=-y） */
  private static readonly HINGE_LEFT = new THREE.Vector3(0.915, -0.18, 0.885);
  private static readonly HINGE_RIGHT = new THREE.Vector3(-0.915, -0.18, 0.885);
  /** 跑车车门最大外展角（56°） */
  private static readonly MAX_OPEN_RAD = THREE.MathUtils.degToRad(56);

  constructor(
    chassisTiltGroup: THREE.Group,
    doorLeftNode: THREE.Object3D,
    doorRightNode: THREE.Object3D,
  ) {
    this.leftPivot.name = 'Door_Hinge_L';
    this.leftPivot.position.copy(VehicleDoorRig.HINGE_LEFT);
    doorLeftNode.position.sub(VehicleDoorRig.HINGE_LEFT);
    this.leftPivot.add(doorLeftNode);
    chassisTiltGroup.add(this.leftPivot);

    this.rightPivot.name = 'Door_Hinge_R';
    this.rightPivot.position.copy(VehicleDoorRig.HINGE_RIGHT);
    doorRightNode.position.sub(VehicleDoorRig.HINGE_RIGHT);
    this.rightPivot.add(doorRightNode);
    chassisTiltGroup.add(this.rightPivot);
  }

  /** 上下车瞬间向车身注入轻量侧倾脉冲，模拟驾乘人员落座/离座的悬架微沉重量感 */
  public pulseSuspensionRoll(side: VehicleDoorSide, strength = 1): void {
    const dir = side === 'L' ? 1 : -1;
    this.dipRollVelocity += dir * 0.24 * strength;
  }

  /** 按目标开度 [0, 1] 平滑驱动左右车门铰链旋转并解算悬架阻尼回正角 */
  public update(dt: number, targetLeftOpen: number, targetRightOpen: number): number {
    const safeDt = Math.max(0.001, Math.min(0.05, dt));
    const clampL = THREE.MathUtils.clamp(targetLeftOpen, 0, 1);
    const clampR = THREE.MathUtils.clamp(targetRightOpen, 0, 1);

    const rateL = clampL > this.leftOpen ? 10.5 : 13.5;
    const rateR = clampR > this.rightOpen ? 10.5 : 13.5;
    this.leftOpen = THREE.MathUtils.lerp(this.leftOpen, clampL, 1 - Math.exp(-rateL * safeDt));
    this.rightOpen = THREE.MathUtils.lerp(this.rightOpen, clampR, 1 - Math.exp(-rateR * safeDt));

    if (Math.abs(this.leftOpen - clampL) < 0.002) {
      this.leftOpen = clampL;
    }
    if (Math.abs(this.rightOpen - clampR) < 0.002) {
      this.rightOpen = clampR;
    }

    // 右手系下车头沿 +Z，左门 (+X) 向外展开绕 +Y 旋转负角，右门 (-X) 旋转正角
    this.leftPivot.rotation.y = -this.leftOpen * VehicleDoorRig.MAX_OPEN_RAD;
    this.rightPivot.rotation.y = this.rightOpen * VehicleDoorRig.MAX_OPEN_RAD;

    const springK = 52;
    const damping = 9.5;
    const accel = -springK * this.smoothedDipRoll - damping * this.dipRollVelocity;
    this.dipRollVelocity += accel * safeDt;
    this.smoothedDipRoll = THREE.MathUtils.clamp(
      this.smoothedDipRoll + this.dipRollVelocity * safeDt,
      -0.028,
      0.028,
    );
    return this.smoothedDipRoll;
  }

  /** 获取指定车门铰链的世界坐标，供门锁/关门 HRTF 空间音效定位 */
  public getDoorWorldPosition(side: VehicleDoorSide, out: THREE.Vector3): THREE.Vector3 {
    const pivot = side === 'L' ? this.leftPivot : this.rightPivot;
    return pivot.getWorldPosition(out);
  }
}
