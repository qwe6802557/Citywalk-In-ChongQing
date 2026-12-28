import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { VehicleLightingRig } from '@/engine/entities/vehicle/VehicleLightingRig';
import type { VehicleSyncPayload } from '@/engine/entities/vehicle/VehicleTypes';

/**
 * 承载 Blender 5.1 导出的主角专属山城越野 SUV 实体
 * 集成四轮独立转向/悬挂旋转、加减速与过弯车体俯仰侧倾惯性，以及真实双车头聚光灯和动态刹车尾灯
 */
export class HeroVehicleActor {
  public readonly root = new THREE.Group();
  private readonly chassisTiltGroup = new THREE.Group();
  private readonly wheelPivots: THREE.Group[] = [];
  private readonly wheelSpinNodes: THREE.Object3D[] = [];
  private lightingRig: VehicleLightingRig | null = null;

  private prevForwardSpeedMs = 0;
  private smoothedPitch = 0;
  private smoothedRoll = 0;

  public async load(scene: THREE.Scene, assetLoader: AssetLoader): Promise<void> {
    const gltf = await assetLoader.loadModelGlb('/models/mountain_suv.glb');

    let chassisMesh: THREE.Mesh | null = null;
    let headlightMesh: THREE.Mesh | null = null;
    let brakelightMesh: THREE.Mesh | null = null;
    let wheelTemplateL: THREE.Mesh | null = null;
    let wheelTemplateR: THREE.Mesh | null = null;

    gltf.scene.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      node.castShadow = true;
      node.receiveShadow = true;

      if (node.name === 'Chassis_Body') {
        chassisMesh = node;
      } else if (node.name === 'Lamp_Headlights') {
        headlightMesh = node;
      } else if (node.name === 'Lamp_Brakelights') {
        brakelightMesh = node;
      } else if (node.name === 'Wheel_Unit_L') {
        wheelTemplateL = node;
      } else if (node.name === 'Wheel_Unit_R') {
        wheelTemplateR = node;
      }
    });

    if (
      !chassisMesh ||
      !headlightMesh ||
      !brakelightMesh ||
      !wheelTemplateL ||
      !wheelTemplateR
    ) {
      throw new Error('山城越野车 GLB 缺少必需的车身、车灯或左右独立车轮节点');
    }

    const bodyNode: THREE.Mesh = chassisMesh;
    const headNode: THREE.Mesh = headlightMesh;
    const brakeNode: THREE.Mesh = brakelightMesh;
    const leftWheelSource: THREE.Mesh = wheelTemplateL;
    const rightWheelSource: THREE.Mesh = wheelTemplateR;

    bodyNode.position.set(0, 0, 0);
    headNode.position.set(0, 0, 0);
    brakeNode.position.set(0, 0, 0);
    this.chassisTiltGroup.add(bodyNode, headNode, brakeNode);

    this.lightingRig = new VehicleLightingRig(
      this.chassisTiltGroup,
      headNode,
      brakeNode,
    );
    this.root.add(this.chassisTiltGroup);

    // Rapier 四轮顺序：0=右前(x<0), 1=左前(x>0), 2=右后(x<0), 3=左后(x>0)
    const wheelSides: Array<'R' | 'L'> = ['R', 'L', 'R', 'L'];
    for (const side of wheelSides) {
      const pivot = new THREE.Group();
      const wheelClone = (side === 'L' ? leftWheelSource : rightWheelSource).clone();
      wheelClone.position.set(0, 0, 0);
      wheelClone.rotation.set(0, 0, 0);
      wheelClone.castShadow = true;
      wheelClone.receiveShadow = true;

      pivot.add(wheelClone);
      this.root.add(pivot);
      this.wheelPivots.push(pivot);
      this.wheelSpinNodes.push(wheelClone);
    }

    scene.add(this.root);
  }

  public update(payload: VehicleSyncPayload): void {
    this.root.position.copy(payload.position);
    this.root.quaternion.copy(payload.quaternion);

    for (let i = 0; i < payload.wheels.length && i < this.wheelPivots.length; i += 1) {
      const w = payload.wheels[i];
      const pivot = this.wheelPivots[i];
      pivot.position.set(
        w.connection.x,
        w.connection.y - w.suspensionLength,
        w.connection.z,
      );
      pivot.rotation.y = w.steering;
      this.wheelSpinNodes[i].rotation.x = w.rotation;
    }

    // 依据纵向加速度与横向离心力模拟越野高悬挂车身俯仰（刹车点头/起步抬头）与过弯侧倾
    const safeDt = Math.max(0.001, payload.dt);
    const accelMs2 =
      payload.dt > 0.0005
        ? THREE.MathUtils.clamp(
            (payload.forwardSpeedMs - this.prevForwardSpeedMs) / safeDt,
            -18,
            14,
          )
        : 0;
    this.prevForwardSpeedMs = payload.forwardSpeedMs;

    const targetPitch = THREE.MathUtils.clamp(-accelMs2 * 0.0028, -0.038, 0.042);
    const lateralFactor = payload.steering * payload.forwardSpeedMs;
    const targetRoll = THREE.MathUtils.clamp(lateralFactor * 0.0042, -0.052, 0.052);

    const smoothAlpha = 1 - Math.exp(-10 * safeDt);
    this.smoothedPitch = THREE.MathUtils.lerp(this.smoothedPitch, targetPitch, smoothAlpha);
    this.smoothedRoll = THREE.MathUtils.lerp(this.smoothedRoll, targetRoll, smoothAlpha);
    this.chassisTiltGroup.rotation.set(this.smoothedPitch, 0, this.smoothedRoll);

    this.lightingRig?.update(
      safeDt,
      payload.headlightsOn,
      payload.isDusk,
      payload.isBraking,
    );
  }
}
