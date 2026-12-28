import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import {
  VehicleDoorRig,
  type VehicleDoorSide,
} from '@/engine/entities/vehicle/VehicleDoorRig';
import { VehicleDriftFx } from '@/engine/entities/vehicle/VehicleDriftFx';
import { VehicleLightingRig } from '@/engine/entities/vehicle/VehicleLightingRig';
import type { VehicleSyncPayload } from '@/engine/entities/vehicle/VehicleTypes';

/**
 * 承载 Blender 5.3 导出的主角专属山城超跑实体
 * 集成四轮独立转向/悬挂旋转、真实 A 柱铰链左右车门、加减速过弯俯仰侧倾、双聚光车灯及手刹漂移胎印烟尘
 */
export class HeroVehicleActor {
  public readonly root = new THREE.Group();
  private readonly chassisTiltGroup = new THREE.Group();
  private readonly wheelPivots: THREE.Group[] = [];
  private readonly wheelSpinGroups: THREE.Group[] = [];
  private lightingRig: VehicleLightingRig | null = null;
  private doorRig: VehicleDoorRig | null = null;
  private driftFx: VehicleDriftFx | null = null;

  private prevForwardSpeedMs = 0;
  private smoothedPitch = 0;
  private smoothedRoll = 0;

  public async load(scene: THREE.Scene, assetLoader: AssetLoader): Promise<void> {
    const gltf = await assetLoader.loadModelGlb('/models/mountain_suv.glb');

    gltf.scene.traverse((node) => {
      if (node instanceof THREE.Mesh) {
        node.castShadow = true;
        node.receiveShadow = true;
      }
    });

    // 多材质 glTF 网格会被 GLTFLoader 解析为 THREE.Group，且节点自身携带 Meshopt 顶点反量化变换，须按 Object3D 原样挂载
    const chassisNode = gltf.scene.getObjectByName('Chassis_Body');
    const doorLeftNode = gltf.scene.getObjectByName('Door_L');
    const doorRightNode = gltf.scene.getObjectByName('Door_R');
    const headlightNode = gltf.scene.getObjectByName('Lamp_Headlights');
    const brakelightNode = gltf.scene.getObjectByName('Lamp_Brakelights');
    const wheelTemplateL = gltf.scene.getObjectByName('Wheel_Unit_L');
    const wheelTemplateR = gltf.scene.getObjectByName('Wheel_Unit_R');

    if (
      !chassisNode ||
      !doorLeftNode ||
      !doorRightNode ||
      !headlightNode ||
      !brakelightNode ||
      !wheelTemplateL ||
      !wheelTemplateR
    ) {
      throw new Error('山城超跑 GLB 缺少必需的车身、左右车门、车灯或独立车轮节点');
    }

    this.chassisTiltGroup.add(chassisNode, headlightNode, brakelightNode);
    this.doorRig = new VehicleDoorRig(this.chassisTiltGroup, doorLeftNode, doorRightNode);

    this.lightingRig = new VehicleLightingRig(
      this.chassisTiltGroup,
      headlightNode,
      brakelightNode,
    );
    this.root.add(this.chassisTiltGroup);

    // Rapier 四轮顺序：0=右前(x<0), 1=左前(x>0), 2=右后(x<0), 3=左后(x>0)
    const wheelSides: Array<'R' | 'L'> = ['R', 'L', 'R', 'L'];
    for (const side of wheelSides) {
      const pivot = new THREE.Group();
      const spinGroup = new THREE.Group();
      const wheelClone = (side === 'L' ? wheelTemplateL : wheelTemplateR).clone(true);
      wheelClone.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
        }
      });

      spinGroup.add(wheelClone);
      pivot.add(spinGroup);
      this.root.add(pivot);
      this.wheelPivots.push(pivot);
      this.wheelSpinGroups.push(spinGroup);
    }

    this.driftFx = new VehicleDriftFx(scene);
    scene.add(this.root);
  }

  public resetEffects(): void {
    this.driftFx?.resetTrails();
  }

  public pulseBoardingDip(side: VehicleDoorSide, strength = 1): void {
    this.doorRig?.pulseSuspensionRoll(side, strength);
  }

  public getDoorWorldPosition(side: VehicleDoorSide, out: THREE.Vector3): THREE.Vector3 {
    if (this.doorRig) {
      return this.doorRig.getDoorWorldPosition(side, out);
    }
    return out.copy(this.root.position);
  }

  public dispose(): void {
    this.driftFx?.dispose();
    this.driftFx = null;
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
      this.wheelSpinGroups[i].rotation.x = w.rotation;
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
    const doorDipRoll = this.doorRig
      ? this.doorRig.update(safeDt, payload.doorLeftTarget, payload.doorRightTarget)
      : 0;
    this.chassisTiltGroup.rotation.set(
      this.smoothedPitch,
      0,
      this.smoothedRoll + doorDipRoll,
    );

    this.lightingRig?.update(
      safeDt,
      payload.headlightsOn,
      payload.isDusk,
      payload.isBraking,
      payload.occupied,
    );
    this.driftFx?.update({
      dt: safeDt,
      wheels: payload.wheels,
      speedKmh: payload.speedKmh,
      lateralSlipMs: payload.lateralSlipMs,
      isBraking: payload.isBraking,
      isHandbraking: payload.isHandbraking,
      occupied: payload.occupied,
      isDusk: payload.isDusk,
      cameraQuaternion: payload.cameraQuaternion,
    });
  }
}
