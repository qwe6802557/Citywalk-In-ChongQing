import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { PlayerInputCommand } from '@chongqing/protocol';
import {
  DRIVABLE_VEHICLES,
  type DrivableVehicleSpec,
} from '@/engine/entities/vehicle/VehicleCatalog';
import type {
  VehicleDamageZone,
  VehicleImpactEvent,
} from '@/engine/entities/vehicle/VehicleDamageSystem';
import type { VehiclePhysicsState, WheelVisualState } from '@/engine/physics/PhysicsTypes';
import type { TerrainElevationField } from '@/engine/physics/TerrainElevationField';

/**
 * 四轮射线悬挂载具物理控制器
 * 封装底盘刚体、多车种热切换重构、陡坡扭矩与电子手刹锁止、撞击事件采样及实体地层 8 角防穿地约束
 */
export class VehiclePhysicsController {
  private controller!: RAPIER.DynamicRayCastVehicleController;
  private chassisBody!: RAPIER.RigidBody;
  private chassisCollider!: RAPIER.Collider;
  private activeSpec: DrivableVehicleSpec = DRIVABLE_VEHICLES[0];

  private currentSteering = 0;
  private lastThrottleInput = 0;
  private lastBraking = false;
  private lastHandbraking = false;
  private lastEffectiveForwardMs = 0;
  private wheelRotationAngles = [0, 0, 0, 0];
  private readonly prevChassisPos = new THREE.Vector3();
  private hasPrevChassisPos = false;
  private readonly prevLinvel = new THREE.Vector3();
  private hasPrevLinvel = false;
  private impactCooldownSec = 0;
  private spawnGraceSec = 1.2;
  private readonly pendingImpacts: VehicleImpactEvent[] = [];
  private roadWetness = 0;
  private powerMultiplier = 1;
  private readonly earthCheckQuat = new THREE.Quaternion();
  private readonly earthCheckCorner = new THREE.Vector3();

  private static readonly ZERO_VEC = { x: 0, y: 0, z: 0 };
  private static readonly WHEEL_ROLL_DEADZONE_METERS = 0.0018;
  /** 倒挡物理最高限速（约 33 KM/H），避免倒车无限加速冲入步行广场 */
  private static readonly MAX_REVERSE_SPEED_MS = 9.2;

  public initialize(
    world: RAPIER.World,
    spawnPos: THREE.Vector3,
    initialYaw: number,
    spec: DrivableVehicleSpec = this.activeSpec,
  ): void {
    this.activeSpec = spec;
    const initQuat = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      initialYaw,
    );
    const chassisDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(spawnPos.x, spawnPos.y, spawnPos.z)
      .setRotation({ x: initQuat.x, y: initQuat.y, z: initQuat.z, w: initQuat.w })
      .setLinearDamping(0.18)
      .setAngularDamping(0.48)
      .setCcdEnabled(true);

    this.chassisBody = world.createRigidBody(chassisDesc);

    const [hx, hy, hz] = spec.colliderHalfExtents;
    const [ox, oy, oz] = spec.colliderOffset;
    const colliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
      .setTranslation(ox, oy, oz)
      .setMass(spec.massKg)
      .setFriction(0.6);
    this.chassisCollider = world.createCollider(colliderDesc, this.chassisBody);

    this.controller = world.createVehicleController(this.chassisBody);
    this.controller.indexUpAxis = 1;
    this.controller.setIndexForwardAxis = 2;

    const suspensionDir = { x: 0, y: -1, z: 0 };
    // 右手系下 axle(-X) × suspension(-Y) = +Z，严格对齐车头朝向
    const axleDir = { x: -1, y: 0, z: 0 };

    spec.wheelPositions.forEach((pos, index) => {
      this.controller.addWheel(
        pos,
        suspensionDir,
        axleDir,
        spec.suspensionRestLength,
        spec.wheelRadius,
      );
      this.controller.setWheelSuspensionStiffness(index, spec.suspensionStiffness);
      this.controller.setWheelSuspensionCompression(index, spec.suspensionCompression);
      this.controller.setWheelSuspensionRelaxation(index, spec.suspensionRelaxation);
      this.controller.setWheelMaxSuspensionTravel(index, spec.maxSuspensionTravel);
      this.controller.setWheelMaxSuspensionForce(index, spec.maxSuspensionForce);
      this.controller.setWheelFrictionSlip(index, 2.8);
      this.controller.setWheelSideFrictionStiffness(index, 1.9);
    });
    this.prevChassisPos.copy(spawnPos);
    this.hasPrevChassisPos = false;
    this.spawnGraceSec = 1.2;
  }

  public getTranslation(): { x: number; y: number; z: number } {
    return this.chassisBody.translation();
  }

  public getRotation(): { x: number; y: number; z: number; w: number } {
    return this.chassisBody.rotation();
  }

  public getActiveSpec(): DrivableVehicleSpec {
    return this.activeSpec;
  }

  public setRoadWetness(wetness: number): void {
    this.roadWetness = THREE.MathUtils.clamp(wetness, 0, 1);
  }

  public setPowerMultiplier(multiplier: number): void {
    this.powerMultiplier = THREE.MathUtils.clamp(multiplier, 0.5, 1.0);
  }

  public clearDriveInputs(): void {
    this.lastThrottleInput = 0;
    this.lastBraking = false;
    this.lastHandbraking = false;
  }

  /** 在当前停放坐标与朝向原地重构载具底盘与悬挂参数，支持多车种热切换 */
  public reconfigure(world: RAPIER.World, spec: DrivableVehicleSpec): void {
    const tr = this.chassisBody.translation();
    const rot = this.chassisBody.rotation();
    const quat = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
    const headingYaw = Math.atan2(fwd.x, fwd.z);
    const extraLenLift = Math.max(0, spec.colliderHalfExtents[2] - 2.24) * 0.45;
    const respawnPos = new THREE.Vector3(tr.x, tr.y + 0.55 + extraLenLift, tr.z);

    this.controller.free();
    world.removeRigidBody(this.chassisBody);

    this.currentSteering = 0;
    this.lastThrottleInput = 0;
    this.lastBraking = false;
    this.lastHandbraking = false;
    this.lastEffectiveForwardMs = 0;
    this.wheelRotationAngles = [0, 0, 0, 0];
    this.hasPrevLinvel = false;
    this.pendingImpacts.length = 0;
    this.initialize(world, respawnPos, headingYaw, spec);
  }

  public drainImpacts(out: VehicleImpactEvent[]): number {
    const count = this.pendingImpacts.length;
    for (let i = 0; i < count; i += 1) {
      out[i] = this.pendingImpacts[i];
    }
    out.length = count;
    this.pendingImpacts.length = 0;
    return count;
  }

  /** 推进单步四轮悬挂载具物理控制并采样轮胎接地与滚动状态 */
  public update(
    dt: number,
    cmd: PlayerInputCommand,
    occupied: boolean,
    characterColliderHandle: number,
    isTrafficCollider: (handle: number) => boolean,
  ): VehiclePhysicsState {
    const preRot = this.chassisBody.rotation();
    const preQuat = new THREE.Quaternion(preRot.x, preRot.y, preRot.z, preRot.w);
    const preForwardVec = new THREE.Vector3(0, 0, 1).applyQuaternion(preQuat);

    if (dt > 0) {
      const hasDriveInput = occupied && cmd.forward !== 0;
      if (hasDriveInput && this.chassisBody.isSleeping()) {
        // 从休眠状态起步前先清空残余速度，避免继承睡眠前瞬时阻尼向量
        this.chassisBody.setLinvel(VehiclePhysicsController.ZERO_VEC, false);
        this.chassisBody.setAngvel(VehiclePhysicsController.ZERO_VEC, false);
        this.chassisBody.wakeUp();
      }

      const isSleeping = this.chassisBody.isSleeping();
      const rawLinvel = this.chassisBody.linvel();
      const signedForwardSpeed = isSleeping
        ? 0
        : rawLinvel.x * preForwardVec.x +
          rawLinvel.y * preForwardVec.y +
          rawLinvel.z * preForwardVec.z;

      const spec = this.activeSpec;
      const normalSlip = THREE.MathUtils.lerp(2.8, 2.02, this.roadWetness);
      const handbrakeSlip = THREE.MathUtils.lerp(1.35, 0.86, this.roadWetness);

      if (occupied) {
        const maxSteer = spec.maxSteerRad / (1 + Math.abs(signedForwardSpeed) * 0.035);
        const targetSteer = -cmd.right * maxSteer;
        this.currentSteering = THREE.MathUtils.lerp(
          this.currentSteering,
          targetSteer,
          1 - Math.exp(-12 * dt),
        );
        this.controller.setWheelSteering(0, this.currentSteering);
        this.controller.setWheelSteering(1, this.currentSteering);

        let engineForce = 0;
        let frontBrake = 0;
        let rearBrake = 0;
        let serviceBraking = false;

        if (cmd.forward > 0) {
          if (signedForwardSpeed < -1.0) {
            frontBrake = spec.brakeForce;
            rearBrake = spec.brakeForce * 0.72;
            serviceBraking = true;
          } else {
            const rawForce = cmd.sprint ? spec.engineForceSprint : spec.engineForceNormal;
            engineForce = rawForce * this.powerMultiplier;
          }
        } else if (cmd.forward < 0) {
          if (signedForwardSpeed > 1.0) {
            frontBrake = spec.brakeForce;
            rearBrake = spec.brakeForce * 0.72;
            serviceBraking = true;
          } else {
            const revSpeed = Math.max(0, -signedForwardSpeed);
            if (revSpeed >= VehiclePhysicsController.MAX_REVERSE_SPEED_MS) {
              frontBrake = spec.brakeForce * 0.48;
              rearBrake = spec.brakeForce * 0.48;
            } else {
              const revTaper = THREE.MathUtils.clamp(
                (VehiclePhysicsController.MAX_REVERSE_SPEED_MS - revSpeed) / 2.4,
                0,
                1,
              );
              engineForce = -spec.reverseForce * this.powerMultiplier * revTaper;
            }
          }
        } else if (Math.abs(signedForwardSpeed) < 0.65) {
          frontBrake = spec.brakeForce * 1.1;
          rearBrake = spec.brakeForce * 1.1;
        } else {
          frontBrake = 3.5;
          rearBrake = 3.5;
        }

        this.controller.setWheelFrictionSlip(0, normalSlip);
        this.controller.setWheelFrictionSlip(1, normalSlip);
        if (cmd.jumpOrHandbrake) {
          rearBrake = spec.brakeForce * 1.85;
          this.controller.setWheelFrictionSlip(2, handbrakeSlip);
          this.controller.setWheelFrictionSlip(3, handbrakeSlip);
        } else {
          this.controller.setWheelFrictionSlip(2, normalSlip);
          this.controller.setWheelFrictionSlip(3, normalSlip);
        }

        this.lastBraking = serviceBraking || cmd.jumpOrHandbrake;
        this.lastHandbraking = cmd.jumpOrHandbrake;
        this.lastThrottleInput = engineForce !== 0 ? (cmd.sprint ? 1.0 : 0.72) : 0;

        for (let i = 0; i < 4; i += 1) {
          this.controller.setWheelEngineForce(i, engineForce);
        }
        this.controller.setWheelBrake(0, frontBrake);
        this.controller.setWheelBrake(1, frontBrake);
        this.controller.setWheelBrake(2, rearBrake);
        this.controller.setWheelBrake(3, rearBrake);

        if (!isSleeping) {
          this.stepController(dt, characterColliderHandle, isTrafficCollider);
          if (cmd.forward === 0) {
            this.applyAutoHold(dt, 0.35);
          }
        }
      } else {
        this.lastBraking = false;
        this.lastHandbraking = false;
        this.lastThrottleInput = 0;
        // 休眠驻车时跳过 updateVehicle，防止 Rapier 向休眠刚体持续注入虚假悬架速度
        if (!isSleeping) {
          for (let i = 0; i < 4; i += 1) {
            this.controller.setWheelEngineForce(i, 0);
            this.controller.setWheelBrake(i, 140);
          }
          this.stepController(dt, characterColliderHandle, isTrafficCollider);
          this.applyAutoHold(dt, 0.45);
        }
      }
    }

    const tr = this.chassisBody.translation();
    const rot = this.chassisBody.rotation();
    const sleepingNow = this.chassisBody.isSleeping();
    const quat = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
    const forwardVec = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
    const headingYaw = Math.atan2(forwardVec.x, forwardVec.z);

    let forwardDisp = 0;
    if (dt > 0) {
      if (this.hasPrevChassisPos && !sleepingNow) {
        const dx = tr.x - this.prevChassisPos.x;
        const dy = tr.y - this.prevChassisPos.y;
        const dz = tr.z - this.prevChassisPos.z;
        const rawDisp = dx * forwardVec.x + dy * forwardVec.y + dz * forwardVec.z;
        if (Math.abs(rawDisp) > VehiclePhysicsController.WHEEL_ROLL_DEADZONE_METERS) {
          forwardDisp = rawDisp;
        }
      }
      this.prevChassisPos.set(tr.x, tr.y, tr.z);
      this.hasPrevChassisPos = true;
      this.lastEffectiveForwardMs = forwardDisp / dt;
    }

    const linvel = this.chassisBody.linvel();
    const rawPlanarSpeed = sleepingNow ? 0 : Math.hypot(linvel.x, linvel.z);
    const totalSpeedKmh = rawPlanarSpeed < 0.12 ? 0 : rawPlanarSpeed * 3.6;
    const rightVec = new THREE.Vector3(1, 0, 0).applyQuaternion(quat);
    const lateralSlipMs = sleepingNow
      ? 0
      : Math.abs(linvel.x * rightVec.x + linvel.y * rightVec.y + linvel.z * rightVec.z);

    const wheels: WheelVisualState[] = [];
    for (let i = 0; i < 4; i += 1) {
      const conn = this.controller.wheelChassisConnectionPointCs(i);
      const radius = this.controller.wheelRadius(i) ?? 0.42;
      const suspLen = this.controller.wheelSuspensionLength(i) ?? 0.35;
      const steering = this.controller.wheelSteering(i) ?? 0;
      const isInContact = this.controller.wheelIsInContact(i);
      const rawContact = isInContact ? this.controller.wheelContactPoint(i) : null;
      const rearHandbrakeLocked = occupied && cmd.jumpOrHandbrake && i >= 2;
      if (dt > 0 && forwardDisp !== 0 && !rearHandbrakeLocked) {
        this.wheelRotationAngles[i] += forwardDisp / radius;
      }

      wheels.push({
        connection: new THREE.Vector3(conn?.x ?? 0, conn?.y ?? 0, conn?.z ?? 0),
        suspensionLength: suspLen,
        steering,
        rotation: this.wheelRotationAngles[i],
        radius,
        isInContact,
        contactPoint: rawContact
          ? new THREE.Vector3(rawContact.x, rawContact.y, rawContact.z)
          : new THREE.Vector3(),
      });
    }

    return {
      position: new THREE.Vector3(tr.x, tr.y, tr.z),
      quaternion: quat,
      yaw: headingYaw,
      speedKmh: totalSpeedKmh,
      forwardSpeedMs: this.lastEffectiveForwardMs,
      lateralSlipMs,
      steering: this.currentSteering,
      throttleInput: this.lastThrottleInput,
      isBraking: this.lastBraking,
      isHandbraking: this.lastHandbraking,
      wheels,
    };
  }

  /** 检测载具指定侧（+1 左侧主驾 / -1 右侧副驾）门外 2.25m 是否存在墙体或护栏阻挡 */
  public isSideBlocked(
    world: RAPIER.World,
    sideSign: 1 | -1,
    characterColliderHandle: number,
  ): boolean {
    const vPos = this.chassisBody.translation();
    const vRot = this.chassisBody.rotation();
    const quat = new THREE.Quaternion(vRot.x, vRot.y, vRot.z, vRot.w);
    const sideDir = new THREE.Vector3(sideSign, 0, 0).applyQuaternion(quat).normalize();
    const origin = { x: vPos.x, y: vPos.y + 0.55, z: vPos.z };
    const ray = new RAPIER.Ray(origin, { x: sideDir.x, y: sideDir.y, z: sideDir.z });
    const hit = world.castRay(
      ray,
      2.3,
      true,
      undefined,
      undefined,
      this.chassisCollider,
      this.chassisBody,
      (collider) => collider.handle !== characterColliderHandle,
    );
    return hit !== null && hit.timeOfImpact > 0.35;
  }

  /** 返回当前载具底盘局部 +Y 轴的世界垂直分量（< 0.48 判定为严重侧翻或倒扣） */
  public getUpY(): number {
    const r = this.chassisBody.rotation();
    return 1 - 2 * (r.x * r.x + r.z * r.z);
  }

  public teleport(position: THREE.Vector3, vehicleYaw: number): void {
    this.currentSteering = 0;
    this.lastThrottleInput = 0;
    this.lastBraking = false;
    this.lastHandbraking = false;
    this.lastEffectiveForwardMs = 0;
    this.wheelRotationAngles = [0, 0, 0, 0];
    this.prevChassisPos.copy(position);
    this.hasPrevChassisPos = false;
    this.hasPrevLinvel = false;
    this.spawnGraceSec = 1.2;
    this.pendingImpacts.length = 0;
    this.controller.setWheelSteering(0, 0);
    this.controller.setWheelSteering(1, 0);

    const vehQuat = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      vehicleYaw,
    );
    this.chassisBody.setTranslation({ x: position.x, y: position.y, z: position.z }, true);
    this.chassisBody.setRotation(
      { x: vehQuat.x, y: vehQuat.y, z: vehQuat.z, w: vehQuat.w },
      true,
    );
    this.chassisBody.setLinvel(VehiclePhysicsController.ZERO_VEC, true);
    this.chassisBody.setAngvel(VehiclePhysicsController.ZERO_VEC, true);
  }

  /** 扶正侧翻载具至指定平坦车道中心并返回抬升后的安全高度 */
  public rescueToPose(
    targetPos: THREE.Vector3,
    targetYaw: number,
    terrainField: TerrainElevationField | null,
  ): number {
    const chassisClearance =
      this.activeSpec.colliderHalfExtents[1] + this.activeSpec.wheelRadius;
    let safeY = targetPos.y + chassisClearance + 0.35;
    if (terrainField) {
      const groundY = terrainField.sampleY(targetPos.x, targetPos.z);
      safeY = Math.max(safeY, groundY + chassisClearance + 0.45);
    }

    const vehQuat = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      targetYaw,
    );
    this.chassisBody.setTranslation({ x: targetPos.x, y: safeY, z: targetPos.z }, true);
    this.chassisBody.setRotation(
      { x: vehQuat.x, y: vehQuat.y, z: vehQuat.z, w: vehQuat.w },
      true,
    );
    this.chassisBody.setLinvel(VehiclePhysicsController.ZERO_VEC, true);
    this.chassisBody.setAngvel(VehiclePhysicsController.ZERO_VEC, true);

    this.currentSteering = 0;
    this.lastThrottleInput = 0;
    this.lastBraking = false;
    this.lastHandbraking = false;
    this.lastEffectiveForwardMs = 0;
    this.hasPrevChassisPos = false;
    this.hasPrevLinvel = false;
    this.spawnGraceSec = 1.2;
    this.pendingImpacts.length = 0;
    this.controller.setWheelSteering(0, 0);
    this.controller.setWheelSteering(1, 0);
    return safeY;
  }

  /** 物理步进后依据底盘水平速度骤变采样撞击方位与强度 */
  public detectImpactAfterStep(dt: number): void {
    if (this.impactCooldownSec > 0) {
      this.impactCooldownSec = Math.max(0, this.impactCooldownSec - dt);
    }
    if (this.spawnGraceSec > 0) {
      this.spawnGraceSec = Math.max(0, this.spawnGraceSec - dt);
      const lvGrace = this.chassisBody.linvel();
      this.prevLinvel.set(lvGrace.x, lvGrace.y, lvGrace.z);
      this.hasPrevLinvel = !this.chassisBody.isSleeping();
      return;
    }

    const sleeping = this.chassisBody.isSleeping();
    const lv = this.chassisBody.linvel();
    if (!sleeping && this.hasPrevLinvel) {
      const dvx = lv.x - this.prevLinvel.x;
      const dvz = lv.z - this.prevLinvel.z;
      const horizontalShock = Math.hypot(dvx, dvz);
      if (horizontalShock >= 4.2 && this.impactCooldownSec <= 0) {
        this.recordImpact(dvx, dvz, horizontalShock);
        this.impactCooldownSec = 0.26;
      }
    }
    if (!sleeping) {
      this.prevLinvel.set(lv.x, lv.y, lv.z);
      this.hasPrevLinvel = true;
    } else {
      this.prevLinvel.set(0, 0, 0);
      this.hasPrevLinvel = false;
    }
  }

  /** 实体地层半空间约束：阻止载具底盘与车顶 8 角在高速撞击或翻滚时钻入山体岩层 */
  public enforceSolidEarthBounds(terrainField: TerrainElevationField): void {
    const vPos = this.chassisBody.translation();
    const vRot = this.chassisBody.rotation();
    this.earthCheckQuat.set(vRot.x, vRot.y, vRot.z, vRot.w);
    const [hx, hy, hz] = this.activeSpec.colliderHalfExtents;
    const [ox, oy, oz] = this.activeSpec.colliderOffset;
    const bottomLocalY = oy - hy;
    const topLocalY = oy + hy;

    let maxPenetration = 0;
    const centerGroundY = terrainField.sampleY(vPos.x, vPos.z);
    const centerMinY = centerGroundY + Math.max(0.38, hy - oy);
    if (vPos.y < centerMinY - 0.06) {
      maxPenetration = Math.max(maxPenetration, centerMinY - vPos.y);
    }

    const cornerSigns: ReadonlyArray<[number, number, number]> = [
      [-1, bottomLocalY, -1],
      [1, bottomLocalY, -1],
      [-1, bottomLocalY, 1],
      [1, bottomLocalY, 1],
      [-1, topLocalY, -1],
      [1, topLocalY, -1],
      [-1, topLocalY, 1],
      [1, topLocalY, 1],
    ];
    for (let i = 0; i < cornerSigns.length; i += 1) {
      const [sx, ly, sz] = cornerSigns[i];
      this.earthCheckCorner
        .set(ox + sx * hx, ly, oz + sz * hz)
        .applyQuaternion(this.earthCheckQuat);
      const wx = vPos.x + this.earthCheckCorner.x;
      const wy = vPos.y + this.earthCheckCorner.y;
      const wz = vPos.z + this.earthCheckCorner.z;
      const groundY = terrainField.sampleY(wx, wz);
      if (wy < groundY - 0.05) {
        maxPenetration = Math.max(maxPenetration, groundY - wy);
      }
    }

    if (maxPenetration > 0) {
      const lift = maxPenetration + 0.03;
      this.chassisBody.setTranslation({ x: vPos.x, y: vPos.y + lift, z: vPos.z }, true);
      const lv = this.chassisBody.linvel();
      if (lv.y < 0) {
        this.chassisBody.setLinvel({ x: lv.x * 0.92, y: 0, z: lv.z * 0.92 }, false);
      }
      if (maxPenetration > 0.16) {
        const av = this.chassisBody.angvel();
        this.chassisBody.setAngvel({ x: av.x * 0.65, y: av.y * 0.8, z: av.z * 0.65 }, false);
      }
    }
  }

  public dispose(): void {
    this.controller.free();
  }

  private recordImpact(dvx: number, dvz: number, horizontalShock: number): void {
    const tr = this.chassisBody.translation();
    const rot = this.chassisBody.rotation();
    const quat = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
    const invQuat = quat.clone().invert();
    // 撞击方位与速度突变矢量反向（若车头撞墙，速度向 -Z 骤减，故撞击点位于车体 +Z 前端）
    const localHitDir = new THREE.Vector3(-dvx, 0, -dvz).applyQuaternion(invQuat);
    const absX = Math.abs(localHitDir.x);
    const absZ = Math.abs(localHitDir.z);
    const [hx, hy, hz] = this.activeSpec.colliderHalfExtents;
    const [ox, oy, oz] = this.activeSpec.colliderOffset;

    let zone: VehicleDamageZone;
    const localPoint = new THREE.Vector3(ox, oy + hy * 0.2, oz);
    if (absZ >= absX) {
      zone = localHitDir.z >= 0 ? 'front' : 'rear';
      localPoint.z = oz + (localHitDir.z >= 0 ? hz : -hz);
      localPoint.x = ox + THREE.MathUtils.clamp(localHitDir.x * 0.12, -hx * 0.65, hx * 0.65);
    } else {
      zone = localHitDir.x >= 0 ? 'left' : 'right';
      localPoint.x = ox + (localHitDir.x >= 0 ? hx : -hx);
      localPoint.z = oz + THREE.MathUtils.clamp(localHitDir.z * 0.14, -hz * 0.65, hz * 0.65);
    }

    const worldPoint = localPoint
      .clone()
      .applyQuaternion(quat)
      .add(new THREE.Vector3(tr.x, tr.y, tr.z));
    const intensity = THREE.MathUtils.clamp((horizontalShock - 3.2) / 14.5, 0.16, 1.0);
    this.pendingImpacts.push({ intensity, worldPoint, localPoint, zone });
  }

  private stepController(
    dt: number,
    characterColliderHandle: number,
    isTrafficCollider: (handle: number) => boolean,
  ): void {
    this.controller.updateVehicle(
      dt,
      undefined,
      undefined,
      (collider) =>
        collider.handle !== this.chassisCollider.handle &&
        collider.handle !== characterColliderHandle &&
        !isTrafficCollider(collider.handle),
    );
  }

  /** 坡道电子驻车与 Auto-Hold：接地低速车辆快速收敛溜坡微动并进入休眠锁止 */
  private applyAutoHold(dt: number, engageSpeedMs: number): void {
    let contactCount = 0;
    for (let i = 0; i < 4; i += 1) {
      if (this.controller.wheelIsInContact(i)) {
        contactCount += 1;
      }
    }
    if (contactCount < 2) {
      return;
    }

    const lv = this.chassisBody.linvel();
    const av = this.chassisBody.angvel();
    const planarSpeed = Math.hypot(lv.x, lv.z);
    if (planarSpeed >= engageSpeedMs || Math.abs(lv.y) >= 0.45) {
      return;
    }

    const damp = Math.exp(-18 * dt);
    const nextLv = { x: lv.x * damp, y: lv.y * damp, z: lv.z * damp };
    const nextAv = { x: av.x * damp, y: av.y * damp, z: av.z * damp };

    if (
      Math.hypot(nextLv.x, nextLv.y, nextLv.z) < 0.08 &&
      Math.hypot(nextAv.x, nextAv.y, nextAv.z) < 0.08
    ) {
      this.chassisBody.setLinvel(VehiclePhysicsController.ZERO_VEC, false);
      this.chassisBody.setAngvel(VehiclePhysicsController.ZERO_VEC, false);
      this.chassisBody.sleep();
      return;
    }

    this.chassisBody.setLinvel(nextLv, false);
    this.chassisBody.setAngvel(nextAv, false);
  }
}
