import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { createContactShadowDecal } from '@/engine/entities/ContactShadowDecal';
import {
  DRIVABLE_VEHICLES,
  tupleToVec3,
  type DrivableVehicleSpec,
} from '@/engine/entities/vehicle/VehicleCatalog';
import {
  VehicleDamageSystem,
  type VehicleImpactEvent,
} from '@/engine/entities/vehicle/VehicleDamageSystem';
import {
  VehicleDoorRig,
  type VehicleDoorSide,
} from '@/engine/entities/vehicle/VehicleDoorRig';
import { VehicleDriftFx } from '@/engine/entities/vehicle/VehicleDriftFx';
import { VehicleLightingRig } from '@/engine/entities/vehicle/VehicleLightingRig';
import type { VehicleSyncPayload } from '@/engine/entities/vehicle/VehicleTypes';

interface MountedVehicleRig {
  spec: DrivableVehicleSpec;
  chassisTiltGroup: THREE.Group;
  contactShadow: THREE.Mesh;
  wheelPivots: THREE.Group[];
  wheelSpinGroups: THREE.Group[];
  lightingRig: VehicleLightingRig;
  doorRig: VehicleDoorRig;
  deformableRoots: THREE.Object3D[];
}

/**
 * 承载主角可驾驶多车种实体管理器（山城超跑 / 黄色法拉利出租 / 硬派越野 SUV / 山城 461 路公交）
 * 集成按需缓存热切换、四轮独立悬挂转向、真实 A 柱铰链车门、双聚光车灯、漂移胎印烟尘及 GTA5 级车损变形反馈
 */
export class HeroVehicleActor {
  public readonly root = new THREE.Group();

  private readonly rigCache = new Map<string, MountedVehicleRig>();
  private activeRig: MountedVehicleRig | null = null;
  private driftFx: VehicleDriftFx | null = null;
  private damageSystem: VehicleDamageSystem | null = null;

  private prevForwardSpeedMs = 0;
  private smoothedPitch = 0;
  private smoothedRoll = 0;

  public async load(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
    initialSpec: DrivableVehicleSpec = DRIVABLE_VEHICLES[0],
  ): Promise<void> {
    this.driftFx = new VehicleDriftFx(scene);
    this.damageSystem = new VehicleDamageSystem(scene);
    scene.add(this.root);
    await this.switchVehicle(initialSpec, assetLoader);
  }

  /** 热切换至指定车种（已加载车种直接复用缓存，零重复解析开销并自动重置车损与胎印） */
  public async switchVehicle(
    spec: DrivableVehicleSpec,
    assetLoader: AssetLoader,
  ): Promise<void> {
    if (this.activeRig?.spec.id === spec.id) {
      return;
    }

    if (this.activeRig) {
      this.detachRig(this.activeRig);
    }

    let rig = this.rigCache.get(spec.id);
    if (!rig) {
      rig = await this.buildRigFromGlb(spec, assetLoader);
      this.rigCache.set(spec.id, rig);
    }

    this.attachRig(rig);
    this.activeRig = rig;
    this.prevForwardSpeedMs = 0;
    this.smoothedPitch = 0;
    this.smoothedRoll = 0;
    this.driftFx?.resetTrails();
    this.damageSystem?.bindVehicleTarget(
      this.root,
      rig.deformableRoots,
      spec.durabilityFactor,
      spec.hoodSmokeLocalPos,
    );
  }

  public getActiveSpec(): DrivableVehicleSpec {
    return this.activeRig?.spec ?? DRIVABLE_VEHICLES[0];
  }

  public applyImpact(event: VehicleImpactEvent): void {
    this.damageSystem?.applyImpact(event);
  }

  public repairVehicle(): void {
    this.damageSystem?.repair();
  }

  public getIntegrity(): number {
    return this.damageSystem?.getIntegrity() ?? 100;
  }

  public getEnginePowerMultiplier(): number {
    return this.damageSystem?.getEnginePowerMultiplier() ?? 1.0;
  }

  public resetEffects(): void {
    this.driftFx?.resetTrails();
  }

  public pulseBoardingDip(side: VehicleDoorSide, strength = 1): void {
    this.activeRig?.doorRig.pulseSuspensionRoll(side, strength);
  }

  public getDoorWorldPosition(side: VehicleDoorSide, out: THREE.Vector3): THREE.Vector3 {
    if (this.activeRig) {
      return this.activeRig.doorRig.getDoorWorldPosition(side, out);
    }
    return out.copy(this.root.position);
  }

  public dispose(): void {
    for (const rig of this.rigCache.values()) {
      rig.lightingRig.dispose();
      rig.contactShadow.geometry.dispose();
      (rig.contactShadow.material as THREE.Material).dispose();
    }
    this.rigCache.clear();
    this.activeRig = null;
    this.driftFx?.dispose();
    this.driftFx = null;
    this.damageSystem?.dispose();
    this.damageSystem = null;
  }

  public update(payload: VehicleSyncPayload): void {
    const rig = this.activeRig;
    if (!rig) {
      return;
    }

    this.root.position.copy(payload.position);
    this.root.quaternion.copy(payload.quaternion);

    for (let i = 0; i < payload.wheels.length && i < rig.wheelPivots.length; i += 1) {
      const w = payload.wheels[i];
      const pivot = rig.wheelPivots[i];
      pivot.position.set(
        w.connection.x,
        w.connection.y - w.suspensionLength,
        w.connection.z,
      );
      pivot.rotation.y = w.steering;
      rig.wheelSpinGroups[i].rotation.x = w.rotation;
    }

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
    const doorDipRoll = rig.doorRig.update(
      safeDt,
      payload.doorLeftTarget,
      payload.doorRightTarget,
    );
    rig.chassisTiltGroup.rotation.set(
      this.smoothedPitch,
      0,
      this.smoothedRoll + doorDipRoll,
    );

    const headlightHealth = this.damageSystem?.getHeadlightHealthMultiplier() ?? 1;
    rig.lightingRig.update(
      safeDt,
      payload.headlightsOn,
      payload.isDusk,
      payload.isBraking,
      payload.occupied,
      headlightHealth,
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
    this.damageSystem?.update(
      safeDt,
      payload.position,
      payload.quaternion,
      payload.cameraQuaternion,
    );
  }

  private async buildRigFromGlb(
    spec: DrivableVehicleSpec,
    assetLoader: AssetLoader,
  ): Promise<MountedVehicleRig> {
    const gltf = await assetLoader.loadModelGlb(spec.modelUrl);

    const hsl = { h: 0, s: 0, l: 0 };
    gltf.scene.traverse((node) => {
      if (node instanceof THREE.Mesh) {
        node.castShadow = true;
        node.receiveShadow = true;
        // 增强车漆与金属件环境反射并轻抬暗碳纤维车身亮度下限，兼顾夜景立体轮廓与正午背光细节
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for (const m of mats) {
          if (m instanceof THREE.MeshStandardMaterial) {
            m.envMapIntensity = Math.max(m.envMapIntensity, 1.65);
            const matName = m.name.toLowerCase();
            if (!matName.includes('tire') && !matName.includes('rubber') && !matName.includes('glass')) {
              m.color.getHSL(hsl);
              if (hsl.l < 0.11) {
                m.color.setHSL(hsl.h, hsl.s, 0.13);
              }
            }
          }
        }
      }
    });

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
      throw new Error(`载具 GLB (${spec.modelUrl}) 缺少必需的车身、左右车门、车灯或独立车轮节点`);
    }

    const chassisTiltGroup = new THREE.Group();
    chassisTiltGroup.add(chassisNode, headlightNode, brakelightNode);

    const doorRig = new VehicleDoorRig(
      chassisTiltGroup,
      doorLeftNode,
      doorRightNode,
      tupleToVec3(spec.doorHingeLeft),
      tupleToVec3(spec.doorHingeRight),
      spec.doorMaxOpenDeg,
    );

    const lightingRig = new VehicleLightingRig(
      chassisTiltGroup,
      headlightNode,
      brakelightNode,
      spec.headlightOffsets,
      spec.brakeLightOffset,
    );

    const wheelPivots: THREE.Group[] = [];
    const wheelSpinGroups: THREE.Group[] = [];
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
      wheelPivots.push(pivot);
      wheelSpinGroups.push(spinGroup);
    }

    const contactShadow = createContactShadowDecal(
      spec.colliderHalfExtents[0] * 2.55,
      spec.colliderHalfExtents[2] * 2.35,
      0.84,
    );
    contactShadow.position.y = -(spec.colliderHalfExtents[1] + spec.wheelRadius * 0.55) + 0.05;

    return {
      spec,
      chassisTiltGroup,
      contactShadow,
      wheelPivots,
      wheelSpinGroups,
      lightingRig,
      doorRig,
      deformableRoots: [chassisNode, doorLeftNode, doorRightNode],
    };
  }

  private attachRig(rig: MountedVehicleRig): void {
    this.root.add(rig.chassisTiltGroup, rig.contactShadow);
    for (const pivot of rig.wheelPivots) {
      this.root.add(pivot);
    }
  }

  private detachRig(rig: MountedVehicleRig): void {
    this.root.remove(rig.chassisTiltGroup, rig.contactShadow);
    for (const pivot of rig.wheelPivots) {
      this.root.remove(pivot);
    }
  }
}
