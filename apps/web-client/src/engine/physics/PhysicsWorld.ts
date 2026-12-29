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
import type { TrafficColliderPose } from '@/engine/traffic/CityTrafficSystem';
import { TerrainElevationField } from '@/engine/physics/TerrainElevationField';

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

/**
 * 封装 Rapier3D SIMD 物理世界、重庆陡坡/梯坎角色控制器与四轮射线悬挂载具控制器
 */
export class PhysicsWorld {
  public world!: RAPIER.World;
  private characterController!: RAPIER.KinematicCharacterController;
  private characterBody!: RAPIER.RigidBody;
  private characterCollider!: RAPIER.Collider;

  private vehicleController!: RAPIER.DynamicRayCastVehicleController;
  private chassisBody!: RAPIER.RigidBody;
  private chassisCollider!: RAPIER.Collider;
  private activeVehicleSpec: DrivableVehicleSpec = DRIVABLE_VEHICLES[0];

  private readonly trafficBodies: RAPIER.RigidBody[] = [];
  private readonly trafficColliders: RAPIER.Collider[] = [];
  private readonly busTrafficBodies: RAPIER.RigidBody[] = [];
  private readonly busTrafficColliders: RAPIER.Collider[] = [];
  private readonly trafficColliderHandles = new Set<number>();

  private characterVerticalVelocity = 0;
  private characterYaw = 0;
  private charVelX = 0;
  private charVelZ = 0;
  private lastCharacterSpeedKmh = 0;
  private lastCharacterGrounded = true;
  private lastGroundColliderHandle: number | null = null;
  private currentSteering = 0;
  private lastThrottleInput = 0;
  private lastVehicleBraking = false;
  private lastVehicleHandbraking = false;
  private lastEffectiveForwardMs = 0;
  private wheelRotationAngles = [0, 0, 0, 0];
  private readonly prevChassisPos = new THREE.Vector3();
  private hasPrevChassisPos = false;
  private readonly prevVehicleLinvel = new THREE.Vector3();
  private hasPrevVehicleLinvel = false;
  private impactCooldownSec = 0;
  private readonly pendingImpacts: VehicleImpactEvent[] = [];
  private roadWetness = 0;
  private vehiclePowerMultiplier = 1;
  private terrainField: TerrainElevationField | null = null;
  private readonly earthCheckQuat = new THREE.Quaternion();
  private readonly earthCheckCorner = new THREE.Vector3();

  private static readonly GRAVITY_Y = -18.5;
  private static readonly CAPSULE_HALF_HEIGHT = 0.55;
  private static readonly CAPSULE_RADIUS = 0.35;
  private static readonly TRAFFIC_POOL_SIZE = 16;
  private static readonly BUS_TRAFFIC_POOL_SIZE = 4;
  private static readonly ZERO_VEC = { x: 0, y: 0, z: 0 };
  private static readonly WHEEL_ROLL_DEADZONE_METERS = 0.0018;

  public async initialize(
    characterSpawn: THREE.Vector3,
    vehicleSpawn: THREE.Vector3,
    initialYaw: number,
  ): Promise<void> {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: PhysicsWorld.GRAVITY_Y, z: 0 });
    this.characterYaw = initialYaw;

    this.initWorldBoundaryColliders();
    this.initCharacter(characterSpawn);
    this.initVehicle(vehicleSpawn, initialYaw, this.activeVehicleSpec);
    this.initTrafficColliderPool();
  }

  /** 动态更新路面湿润度（0 干燥 .. 1 积水湿滑），降低轮胎抓地滑移系数还原雨夜漂移手感 */
  public setRoadWetness(wetness: number): void {
    this.roadWetness = THREE.MathUtils.clamp(wetness, 0, 1);
  }

  /** 按车损耐久度设置引擎动力输出倍率 */
  public setVehiclePowerMultiplier(multiplier: number): void {
    this.vehiclePowerMultiplier = THREE.MathUtils.clamp(multiplier, 0.5, 1.0);
  }

  /** 在当前停放坐标与朝向原地重构 Rapier 载具底盘、四轮轴距与悬挂参数，支持多车种热切换 */
  public reconfigureVehicle(spec: DrivableVehicleSpec): void {
    const tr = this.chassisBody.translation();
    const rot = this.chassisBody.rotation();
    const quat = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
    const headingYaw = Math.atan2(fwd.x, fwd.z);
    const extraLenLift = Math.max(0, spec.colliderHalfExtents[2] - 2.24) * 0.45;
    const respawnPos = new THREE.Vector3(tr.x, tr.y + 0.55 + extraLenLift, tr.z);

    this.vehicleController.free();
    this.world.removeRigidBody(this.chassisBody);

    this.activeVehicleSpec = spec;
    this.currentSteering = 0;
    this.lastThrottleInput = 0;
    this.lastVehicleBraking = false;
    this.lastVehicleHandbraking = false;
    this.lastEffectiveForwardMs = 0;
    this.wheelRotationAngles = [0, 0, 0, 0];
    this.hasPrevVehicleLinvel = false;
    this.pendingImpacts.length = 0;
    this.initVehicle(respawnPos, headingYaw, spec);
  }

  /** 消费本帧累计的载具碰撞冲击事件列表 */
  public drainVehicleImpacts(out: VehicleImpactEvent[]): number {
    const count = this.pendingImpacts.length;
    for (let i = 0; i < count; i += 1) {
      out[i] = this.pendingImpacts[i];
    }
    out.length = count;
    this.pendingImpacts.length = 0;
    return count;
  }

  /** 将静态盒体注册为环境刚体碰撞器 */
  public addStaticBox(
    halfExtents: THREE.Vector3,
    position: THREE.Vector3,
    rotationEuler?: THREE.Euler,
  ): RAPIER.Collider {
    const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(
      position.x,
      position.y,
      position.z,
    );
    if (rotationEuler) {
      const quat = new THREE.Quaternion().setFromEuler(rotationEuler);
      bodyDesc.setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
    }
    const body = this.world.createRigidBody(bodyDesc);
    const colDesc = RAPIER.ColliderDesc.cuboid(
      halfExtents.x,
      halfExtents.y,
      halfExtents.z,
    ).setFriction(0.9);
    return this.world.createCollider(colDesc, body);
  }

  /** 从 Three.js 网格提取世界空间顶点与索引并构建精确三维三角网格碰撞器（启用内边修复杜绝接缝卡顿） */
  public addStaticTrimeshFromMesh(mesh: THREE.Mesh, isTerrain = false): RAPIER.Collider {
    mesh.updateMatrixWorld(true);
    const geom = mesh.geometry;
    const posAttr = geom.getAttribute('position');
    const vertices = new Float32Array(posAttr.count * 3);
    const tempVec = new THREE.Vector3();

    for (let i = 0; i < posAttr.count; i += 1) {
      tempVec.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
      vertices[i * 3] = tempVec.x;
      vertices[i * 3 + 1] = tempVec.y;
      vertices[i * 3 + 2] = tempVec.z;
    }

    let indices: Uint32Array;
    if (geom.index) {
      indices = new Uint32Array(geom.index.array);
    } else {
      indices = new Uint32Array(posAttr.count);
      for (let i = 0; i < posAttr.count; i += 1) {
        indices[i] = i;
      }
    }

    if (isTerrain) {
      this.terrainField = TerrainElevationField.fromWorldVertices(vertices);
    }

    const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const flags =
      RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES | RAPIER.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES;
    const colDesc = RAPIER.ColliderDesc.trimesh(vertices, indices, flags).setFriction(0.95);
    return this.world.createCollider(colDesc, body);
  }

  /** 推进步行角色运动控制（支持重庆陡坡攀爬、石阶自动跨步与下坡贴地吸附） */
  public updateCharacter(
    dt: number,
    cmd: PlayerInputCommand,
    active: boolean,
  ): CharacterPhysicsState {
    if (!active || dt <= 0) {
      const tr = this.characterBody.translation();
      return {
        position: new THREE.Vector3(tr.x, tr.y, tr.z),
        yaw: this.characterYaw,
        speedKmh: active ? this.lastCharacterSpeedKmh : 0,
        isGrounded: active ? this.lastCharacterGrounded : true,
        isJumpingUp: active && this.characterVerticalVelocity > 1.0,
        groundColliderHandle: active ? this.lastGroundColliderHandle : null,
      };
    }

    const targetSpeed = cmd.sprint ? 7.4 : 3.6;
    const sinYaw = Math.sin(cmd.cameraYaw);
    const cosYaw = Math.cos(cmd.cameraYaw);

    const moveX = -sinYaw * cmd.forward + cosYaw * cmd.right;
    const moveZ = -cosYaw * cmd.forward - sinYaw * cmd.right;
    const moveLen = Math.hypot(moveX, moveZ);

    let targetVx = 0;
    let targetVz = 0;
    if (moveLen > 0.001) {
      targetVx = (moveX / moveLen) * targetSpeed;
      targetVz = (moveZ / moveLen) * targetSpeed;
    }

    // 平滑起停加减速惯性，消除轻点方向键时的生硬跳变
    const accelRate = moveLen > 0.001 ? 16 : 22;
    const velAlpha = 1 - Math.exp(-accelRate * dt);
    this.charVelX = THREE.MathUtils.lerp(this.charVelX, targetVx, velAlpha);
    this.charVelZ = THREE.MathUtils.lerp(this.charVelZ, targetVz, velAlpha);

    const planarVel = Math.hypot(this.charVelX, this.charVelZ);
    if (planarVel < 0.04 && moveLen <= 0.001) {
      this.charVelX = 0;
      this.charVelZ = 0;
    } else if (planarVel > 0.12) {
      const targetYaw = Math.atan2(this.charVelX, this.charVelZ);
      const yawDiff = Math.atan2(
        Math.sin(targetYaw - this.characterYaw),
        Math.cos(targetYaw - this.characterYaw),
      );
      this.characterYaw += yawDiff * (1 - Math.exp(-12 * dt));
    }

    const wasGrounded = this.characterController.computedGrounded();
    if (wasGrounded) {
      // 重庆陡坡下坡需足够向下的贴地吸附速度，避免高速下坡时离地闪烁触发微抖动
      this.characterVerticalVelocity = cmd.jumpOrHandbrake ? 7.8 : -3.5;
    } else {
      this.characterVerticalVelocity += PhysicsWorld.GRAVITY_Y * dt;
    }

    const desiredDelta = {
      x: this.charVelX * dt,
      y: this.characterVerticalVelocity * dt,
      z: this.charVelZ * dt,
    };

    this.characterController.computeColliderMovement(
      this.characterCollider,
      desiredDelta,
    );

    const applied = this.characterController.computedMovement();
    const nowGrounded = this.characterController.computedGrounded();
    let bestFloorHandle: number | null = null;
    let bestFloorNormalY = 0.45;
    const collisionCount = this.characterController.numComputedCollisions();
    for (let i = 0; i < collisionCount; i += 1) {
      const col = this.characterController.computedCollision(i);
      if (col?.collider && col.normal1.y > bestFloorNormalY) {
        bestFloorNormalY = col.normal1.y;
        bestFloorHandle = col.collider.handle;
      }
    }
    if (bestFloorHandle !== null) {
      this.lastGroundColliderHandle = bestFloorHandle;
    } else if (!nowGrounded) {
      this.lastGroundColliderHandle = null;
    }
    const currentPos = this.characterBody.translation();
    const nextPos = {
      x: currentPos.x + applied.x,
      y: currentPos.y + applied.y,
      z: currentPos.z + applied.z,
    };
    this.characterBody.setNextKinematicTranslation(nextPos);

    const appliedSpeedMs = Math.hypot(applied.x, applied.z) / dt;
    // 若撞墙被阻挡则及时清零对应残余期望速度，防止松键后继续蹭墙滑动
    if (appliedSpeedMs < planarVel * 0.25 && moveLen > 0.001) {
      this.charVelX *= 0.5;
      this.charVelZ *= 0.5;
    }
    this.lastCharacterSpeedKmh = appliedSpeedMs * 3.6;
    this.lastCharacterGrounded = nowGrounded;

    return {
      position: new THREE.Vector3(nextPos.x, nextPos.y, nextPos.z),
      yaw: this.characterYaw,
      speedKmh: this.lastCharacterSpeedKmh,
      isGrounded: nowGrounded,
      isJumpingUp: this.characterVerticalVelocity > 1.2,
      groundColliderHandle: this.lastGroundColliderHandle,
    };
  }

  /** 推进四轮射线悬挂载具物理控制（覆盖坡道扭矩、驻车电子手刹锁止与真实位移车轮滚动） */
  public updateVehicle(
    dt: number,
    cmd: PlayerInputCommand,
    occupied: boolean,
  ): VehiclePhysicsState {
    const preRot = this.chassisBody.rotation();
    const preQuat = new THREE.Quaternion(preRot.x, preRot.y, preRot.z, preRot.w);
    const preForwardVec = new THREE.Vector3(0, 0, 1).applyQuaternion(preQuat);

    if (dt > 0) {
      const hasDriveInput = occupied && cmd.forward !== 0;
      if (hasDriveInput && this.chassisBody.isSleeping()) {
        // 从休眠状态起步前先清空残余速度，避免继承睡眠前瞬时阻尼向量
        this.chassisBody.setLinvel(PhysicsWorld.ZERO_VEC, false);
        this.chassisBody.setAngvel(PhysicsWorld.ZERO_VEC, false);
        this.chassisBody.wakeUp();
      }

      const isSleeping = this.chassisBody.isSleeping();
      const rawLinvel = this.chassisBody.linvel();
      const signedForwardSpeed = isSleeping
        ? 0
        : rawLinvel.x * preForwardVec.x +
          rawLinvel.y * preForwardVec.y +
          rawLinvel.z * preForwardVec.z;

      const spec = this.activeVehicleSpec;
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
        this.vehicleController.setWheelSteering(0, this.currentSteering);
        this.vehicleController.setWheelSteering(1, this.currentSteering);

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
            engineForce = rawForce * this.vehiclePowerMultiplier;
          }
        } else if (cmd.forward < 0) {
          if (signedForwardSpeed > 1.0) {
            frontBrake = spec.brakeForce;
            rearBrake = spec.brakeForce * 0.72;
            serviceBraking = true;
          } else {
            engineForce = -spec.reverseForce * this.vehiclePowerMultiplier;
          }
        } else if (Math.abs(signedForwardSpeed) < 0.65) {
          frontBrake = spec.brakeForce * 1.1;
          rearBrake = spec.brakeForce * 1.1;
        } else {
          frontBrake = 3.5;
          rearBrake = 3.5;
        }

        this.vehicleController.setWheelFrictionSlip(0, normalSlip);
        this.vehicleController.setWheelFrictionSlip(1, normalSlip);
        if (cmd.jumpOrHandbrake) {
          rearBrake = spec.brakeForce * 1.85;
          this.vehicleController.setWheelFrictionSlip(2, handbrakeSlip);
          this.vehicleController.setWheelFrictionSlip(3, handbrakeSlip);
        } else {
          this.vehicleController.setWheelFrictionSlip(2, normalSlip);
          this.vehicleController.setWheelFrictionSlip(3, normalSlip);
        }

        this.lastVehicleBraking = serviceBraking || cmd.jumpOrHandbrake;
        this.lastVehicleHandbraking = cmd.jumpOrHandbrake;
        this.lastThrottleInput =
          engineForce !== 0 ? (cmd.sprint ? 1.0 : 0.72) : 0;

        for (let i = 0; i < 4; i += 1) {
          this.vehicleController.setWheelEngineForce(i, engineForce);
        }
        this.vehicleController.setWheelBrake(0, frontBrake);
        this.vehicleController.setWheelBrake(1, frontBrake);
        this.vehicleController.setWheelBrake(2, rearBrake);
        this.vehicleController.setWheelBrake(3, rearBrake);

        if (!isSleeping) {
          this.stepVehicleController(dt);
          if (cmd.forward === 0) {
            this.applyAutoHold(dt, 0.35);
          }
        }
      } else {
        this.lastVehicleBraking = false;
        this.lastVehicleHandbraking = false;
        this.lastThrottleInput = 0;
        // 休眠驻车时跳过 updateVehicle，防止 Rapier 向休眠刚体持续注入虚假悬架速度
        if (!isSleeping) {
          for (let i = 0; i < 4; i += 1) {
            this.vehicleController.setWheelEngineForce(i, 0);
            this.vehicleController.setWheelBrake(i, 140);
          }
          this.stepVehicleController(dt);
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
        if (Math.abs(rawDisp) > PhysicsWorld.WHEEL_ROLL_DEADZONE_METERS) {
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
      : Math.abs(
          linvel.x * rightVec.x + linvel.y * rightVec.y + linvel.z * rightVec.z,
        );

    const wheels: WheelVisualState[] = [];
    for (let i = 0; i < 4; i += 1) {
      const conn = this.vehicleController.wheelChassisConnectionPointCs(i);
      const radius = this.vehicleController.wheelRadius(i) ?? 0.42;
      const suspLen = this.vehicleController.wheelSuspensionLength(i) ?? 0.35;
      const steering = this.vehicleController.wheelSteering(i) ?? 0;
      const isInContact = this.vehicleController.wheelIsInContact(i);
      const rawContact = isInContact ? this.vehicleController.wheelContactPoint(i) : null;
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
      isBraking: this.lastVehicleBraking,
      isHandbraking: this.lastVehicleHandbraking,
      wheels,
    };
  }

  /** 检测载具指定侧（+1 左侧主驾 / -1 右侧副驾）门外 2.25m 是否紧贴墙体或护栏阻挡 */
  public isVehicleSideBlocked(sideSign: 1 | -1): boolean {
    const vPos = this.chassisBody.translation();
    const vRot = this.chassisBody.rotation();
    const quat = new THREE.Quaternion(vRot.x, vRot.y, vRot.z, vRot.w);
    const sideDir = new THREE.Vector3(sideSign, 0, 0).applyQuaternion(quat).normalize();
    const origin = { x: vPos.x, y: vPos.y + 0.55, z: vPos.z };
    const ray = new RAPIER.Ray(origin, { x: sideDir.x, y: sideDir.y, z: sideDir.z });
    const hit = this.world.castRay(
      ray,
      2.3,
      true,
      undefined,
      undefined,
      this.chassisCollider,
      this.chassisBody,
      (collider) => collider.handle !== this.characterCollider.handle,
    );
    return hit !== null && hit.timeOfImpact > 0.35;
  }

  /** 上车时挂起角色胶囊碰撞并置于车身位置，下车时在指定侧安全车门空位恢复角色并返回落地坐标 */
  public setDrivingMode(
    enteringVehicle: boolean,
    exitSideSign: 1 | -1 = 1,
    exitYaw?: number,
  ): THREE.Vector3 | null {
    this.charVelX = 0;
    this.charVelZ = 0;
    this.lastCharacterSpeedKmh = 0;
    this.lastThrottleInput = 0;
    this.lastVehicleBraking = false;
    this.lastVehicleHandbraking = false;
    if (enteringVehicle) {
      this.characterCollider.setEnabled(false);
      return null;
    }

    const vPos = this.chassisBody.translation();
    const vRot = this.chassisBody.rotation();
    const quat = new THREE.Quaternion(vRot.x, vRot.y, vRot.z, vRot.w);
    const sideOffset = this.activeVehicleSpec.exitSideOffsetMeters;
    const exitOffset = new THREE.Vector3(exitSideSign * sideOffset, 0.36, -0.08).applyQuaternion(
      quat,
    );

    const dropPos = {
      x: vPos.x + exitOffset.x,
      y: vPos.y + exitOffset.y,
      z: vPos.z + exitOffset.z,
    };
    // 陡坡侧向开门下车时强制校验实体地表净空，防止高坡侧将主角直接传送至地形下方
    if (this.terrainField) {
      const groundY = this.terrainField.sampleY(dropPos.x, dropPos.z);
      const minCharY = groundY + PhysicsWorld.CAPSULE_HALF_HEIGHT + PhysicsWorld.CAPSULE_RADIUS + 0.14;
      if (dropPos.y < minCharY) {
        dropPos.y = minCharY;
      }
    }
    this.characterBody.setTranslation(dropPos, true);
    this.characterBody.setNextKinematicTranslation(dropPos);
    if (exitYaw !== undefined) {
      this.characterYaw = exitYaw;
    }
    this.characterVerticalVelocity = 0;
    this.lastCharacterGrounded = true;
    this.characterCollider.setEnabled(true);
    return new THREE.Vector3(dropPos.x, dropPos.y, dropPos.z);
  }

  /** 将主角与载具瞬移重置至指定地标道路观景点并清零残余惯性 */
  public teleportEntities(
    characterPos: THREE.Vector3,
    vehiclePos: THREE.Vector3,
    yaw: number,
    isDriving: boolean,
    vehicleYaw = yaw,
  ): void {
    const zeroVec = { x: 0, y: 0, z: 0 };
    this.characterYaw = yaw;
    this.charVelX = 0;
    this.charVelZ = 0;
    this.characterVerticalVelocity = 0;
    this.lastCharacterSpeedKmh = 0;
    this.lastCharacterGrounded = true;
    this.lastGroundColliderHandle = null;
    this.currentSteering = 0;
    this.lastThrottleInput = 0;
    this.lastVehicleBraking = false;
    this.lastVehicleHandbraking = false;
    this.lastEffectiveForwardMs = 0;
    this.wheelRotationAngles = [0, 0, 0, 0];
    this.prevChassisPos.copy(vehiclePos);
    this.hasPrevChassisPos = false;
    this.hasPrevVehicleLinvel = false;
    this.pendingImpacts.length = 0;
    this.vehicleController.setWheelSteering(0, 0);
    this.vehicleController.setWheelSteering(1, 0);

    const charTarget = { x: characterPos.x, y: characterPos.y, z: characterPos.z };
    this.characterBody.setTranslation(charTarget, true);
    this.characterBody.setNextKinematicTranslation(charTarget);
    this.characterCollider.setEnabled(!isDriving);

    const vehQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), vehicleYaw);
    this.chassisBody.setTranslation({ x: vehiclePos.x, y: vehiclePos.y, z: vehiclePos.z }, true);
    this.chassisBody.setRotation({ x: vehQuat.x, y: vehQuat.y, z: vehQuat.z, w: vehQuat.w }, true);
    this.chassisBody.setLinvel(zeroVec, true);
    this.chassisBody.setAngvel(zeroVec, true);
  }

  /** 返回当前载具底盘局部 +Y 轴的世界垂直分量（< 0.48 判定为严重侧翻或倒扣） */
  public getVehicleUpY(): number {
    const r = this.chassisBody.rotation();
    return 1 - 2 * (r.x * r.x + r.z * r.z);
  }

  /** 一键扶正侧翻载具或脱困复位至指定平坦车道中心，严格保障地表净空并清零残余惯性 */
  public rescueVehicleToPose(
    targetPos: THREE.Vector3,
    targetYaw: number,
    isDriving: boolean,
  ): void {
    const zeroVec = { x: 0, y: 0, z: 0 };
    const chassisClearance =
      this.activeVehicleSpec.colliderHalfExtents[1] + this.activeVehicleSpec.wheelRadius;
    let safeY = targetPos.y + chassisClearance + 0.35;
    if (this.terrainField) {
      const groundY = this.terrainField.sampleY(targetPos.x, targetPos.z);
      safeY = Math.max(safeY, groundY + chassisClearance + 0.45);
    }

    const vehQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), targetYaw);
    this.chassisBody.setTranslation({ x: targetPos.x, y: safeY, z: targetPos.z }, true);
    this.chassisBody.setRotation({ x: vehQuat.x, y: vehQuat.y, z: vehQuat.z, w: vehQuat.w }, true);
    this.chassisBody.setLinvel(zeroVec, true);
    this.chassisBody.setAngvel(zeroVec, true);

    this.currentSteering = 0;
    this.lastThrottleInput = 0;
    this.lastVehicleBraking = false;
    this.lastVehicleHandbraking = false;
    this.lastEffectiveForwardMs = 0;
    this.hasPrevChassisPos = false;
    this.hasPrevVehicleLinvel = false;
    this.pendingImpacts.length = 0;
    this.vehicleController.setWheelSteering(0, 0);
    this.vehicleController.setWheelSteering(1, 0);

    if (isDriving) {
      this.characterBody.setTranslation({ x: targetPos.x, y: safeY, z: targetPos.z }, true);
      this.characterBody.setNextKinematicTranslation({ x: targetPos.x, y: safeY, z: targetPos.z });
    }
  }

  /**
   * 物理分级唤醒（Physics LOD）：仅将玩家周边最近的 AI 车辆绑定至预分配的运动学刚体槽位，
   * 实现零动态内存分配的真实撞车与行人阻挡物理反馈，远处 AI 车辆保持 0 物理开销
   */
  public syncTrafficColliderPool(poses: TrafficColliderPose[]): void {
    let carSlot = 0;
    let busSlot = 0;
    const heroPos = this.chassisBody.translation();

    for (const p of poses) {
      if (p.isBus) {
        if (busSlot < PhysicsWorld.BUS_TRAFFIC_POOL_SIZE) {
          const body = this.busTrafficBodies[busSlot];
          const col = this.busTrafficColliders[busSlot];
          if (!col.isEnabled()) {
            const overlapsHero =
              Math.hypot(p.x - heroPos.x, p.z - heroPos.z) < 5.8 &&
              Math.abs(p.y + 0.85 - heroPos.y) < 2.6;
            if (overlapsHero) {
              continue;
            }
            col.setEnabled(true);
            body.setTranslation({ x: p.x, y: p.y + 0.85, z: p.z }, false);
            body.setRotation({ x: p.qx, y: p.qy, z: p.qz, w: p.qw }, false);
          } else {
            body.setNextKinematicTranslation({ x: p.x, y: p.y + 0.85, z: p.z });
            body.setNextKinematicRotation({ x: p.qx, y: p.qy, z: p.qz, w: p.qw });
          }
          busSlot += 1;
        }
      } else if (carSlot < PhysicsWorld.TRAFFIC_POOL_SIZE) {
        const body = this.trafficBodies[carSlot];
        const col = this.trafficColliders[carSlot];
        if (!col.isEnabled()) {
          const overlapsHero =
            Math.hypot(p.x - heroPos.x, p.z - heroPos.z) < 3.4 &&
            Math.abs(p.y - heroPos.y) < 2.2;
          if (overlapsHero) {
            continue;
          }
          col.setEnabled(true);
          body.setTranslation({ x: p.x, y: p.y, z: p.z }, false);
          body.setRotation({ x: p.qx, y: p.qy, z: p.qz, w: p.qw }, false);
        } else {
          body.setNextKinematicTranslation({ x: p.x, y: p.y, z: p.z });
          body.setNextKinematicRotation({ x: p.qx, y: p.qy, z: p.qz, w: p.qw });
        }
        carSlot += 1;
      }
    }

    for (let i = carSlot; i < PhysicsWorld.TRAFFIC_POOL_SIZE; i += 1) {
      if (this.trafficColliders[i].isEnabled()) {
        this.trafficColliders[i].setEnabled(false);
        this.trafficBodies[i].setTranslation({ x: 0, y: -500, z: 0 }, false);
      }
    }
    for (let i = busSlot; i < PhysicsWorld.BUS_TRAFFIC_POOL_SIZE; i += 1) {
      if (this.busTrafficColliders[i].isEnabled()) {
        this.busTrafficColliders[i].setEnabled(false);
        this.busTrafficBodies[i].setTranslation({ x: 0, y: -500, z: 0 }, false);
      }
    }
  }

  public step(dt: number): void {
    this.world.timestep = dt;
    this.world.step();
    this.enforceSolidEarthBounds();

    if (this.impactCooldownSec > 0) {
      this.impactCooldownSec = Math.max(0, this.impactCooldownSec - dt);
    }

    const sleeping = this.chassisBody.isSleeping();
    const lv = this.chassisBody.linvel();
    if (!sleeping && this.hasPrevVehicleLinvel) {
      const dvx = lv.x - this.prevVehicleLinvel.x;
      const dvz = lv.z - this.prevVehicleLinvel.z;
      const horizontalShock = Math.hypot(dvx, dvz);
      if (horizontalShock >= 4.2 && this.impactCooldownSec <= 0) {
        this.recordVehicleImpact(dvx, dvz, horizontalShock);
        this.impactCooldownSec = 0.26;
      }
    }
    if (!sleeping) {
      this.prevVehicleLinvel.set(lv.x, lv.y, lv.z);
      this.hasPrevVehicleLinvel = true;
    } else {
      this.prevVehicleLinvel.set(0, 0, 0);
      this.hasPrevVehicleLinvel = false;
    }
  }

  private recordVehicleImpact(dvx: number, dvz: number, horizontalShock: number): void {
    const tr = this.chassisBody.translation();
    const rot = this.chassisBody.rotation();
    const quat = new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w);
    const invQuat = quat.clone().invert();
    // 撞击方位与速度突变矢量反向（若车头撞墙，速度向 -Z 骤减，故撞击点位于车体 +Z 前端）
    const localHitDir = new THREE.Vector3(-dvx, 0, -dvz).applyQuaternion(invQuat);
    const absX = Math.abs(localHitDir.x);
    const absZ = Math.abs(localHitDir.z);
    const [hx, hy, hz] = this.activeVehicleSpec.colliderHalfExtents;
    const [ox, oy, oz] = this.activeVehicleSpec.colliderOffset;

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

    const worldPoint = localPoint.clone().applyQuaternion(quat).add(new THREE.Vector3(tr.x, tr.y, tr.z));
    const intensity = THREE.MathUtils.clamp((horizontalShock - 3.2) / 14.5, 0.16, 1.0);
    this.pendingImpacts.push({ intensity, worldPoint, localPoint, zone });
  }

  /**
   * 实体地层半空间约束：Vis_Terrain_Yuzhong 以下皆为实心山体岩层，
   * 即使高速撞击、翻滚或遭运动学 AI 车辆/斜墙夹挤，也不允许载具底盘或步行胶囊被压穿零厚度三角网格
   */
  private enforceSolidEarthBounds(): void {
    const field = this.terrainField;
    if (!field) {
      return;
    }

    const vPos = this.chassisBody.translation();
    const vRot = this.chassisBody.rotation();
    this.earthCheckQuat.set(vRot.x, vRot.y, vRot.z, vRot.w);
    const [hx, hy, hz] = this.activeVehicleSpec.colliderHalfExtents;
    const [ox, oy, oz] = this.activeVehicleSpec.colliderOffset;
    const bottomLocalY = oy - hy;
    const topLocalY = oy + hy;

    let maxPenetration = 0;
    const centerGroundY = field.sampleY(vPos.x, vPos.z);
    const centerMinY = centerGroundY + Math.max(0.38, hy - oy);
    if (vPos.y < centerMinY - 0.06) {
      maxPenetration = Math.max(maxPenetration, centerMinY - vPos.y);
    }

    // 同步检测底盘下缘与车顶四角（翻车时顶角贴地同样不得钻入山体岩层）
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
      const groundY = field.sampleY(wx, wz);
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

    if (this.characterCollider.isEnabled()) {
      const cPos = this.characterBody.translation();
      const charGroundY = field.sampleY(cPos.x, cPos.z);
      const minCharY = charGroundY + PhysicsWorld.CAPSULE_HALF_HEIGHT + PhysicsWorld.CAPSULE_RADIUS - 0.04;
      if (cPos.y < minCharY) {
        const clamped = { x: cPos.x, y: minCharY + 0.04, z: cPos.z };
        this.characterBody.setTranslation(clamped, true);
        this.characterBody.setNextKinematicTranslation(clamped);
        if (this.characterVerticalVelocity < 0) {
          this.characterVerticalVelocity = 0;
        }
        this.lastCharacterGrounded = true;
      }
    }
  }

  public dispose(): void {
    this.characterController.free();
    this.vehicleController.free();
    this.world.free();
  }

  private initWorldBoundaryColliders(): void {
    // 渝中半岛 ±888m 空气围墙与两江河床托底，防止车辆或角色高速冲出地形边缘或坠入虚空
    const half = 888;
    const wallHeight = 260;
    const wallThickness = 6;
    this.addStaticBox(new THREE.Vector3(half + 20, wallHeight, wallThickness), new THREE.Vector3(0, 120, -half));
    this.addStaticBox(new THREE.Vector3(half + 20, wallHeight, wallThickness), new THREE.Vector3(0, 120, half));
    this.addStaticBox(new THREE.Vector3(wallThickness, wallHeight, half + 20), new THREE.Vector3(-half, 120, 0));
    this.addStaticBox(new THREE.Vector3(wallThickness, wallHeight, half + 20), new THREE.Vector3(half, 120, 0));
    this.addStaticBox(new THREE.Vector3(half + 30, 2.0, half + 30), new THREE.Vector3(0, -5.6, 0));
  }

  private initCharacter(spawnPos: THREE.Vector3): void {
    const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
      spawnPos.x,
      spawnPos.y,
      spawnPos.z,
    );
    this.characterBody = this.world.createRigidBody(bodyDesc);
    const colDesc = RAPIER.ColliderDesc.capsule(
      PhysicsWorld.CAPSULE_HALF_HEIGHT,
      PhysicsWorld.CAPSULE_RADIUS,
    );
    this.characterCollider = this.world.createCollider(colDesc, this.characterBody);

    this.characterController = this.world.createCharacterController(0.05);
    this.characterController.enableAutostep(0.45, 0.22, true);
    this.characterController.enableSnapToGround(0.55);
    this.characterController.setMaxSlopeClimbAngle((52 * Math.PI) / 180);
    this.characterController.setMinSlopeSlideAngle((56 * Math.PI) / 180);
    this.characterController.setApplyImpulsesToDynamicBodies(true);
  }

  private initVehicle(
    spawnPos: THREE.Vector3,
    initialYaw: number,
    spec: DrivableVehicleSpec,
  ): void {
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

    this.chassisBody = this.world.createRigidBody(chassisDesc);

    const [hx, hy, hz] = spec.colliderHalfExtents;
    const [ox, oy, oz] = spec.colliderOffset;
    const colliderDesc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
      .setTranslation(ox, oy, oz)
      .setMass(spec.massKg)
      .setFriction(0.6);
    this.chassisCollider = this.world.createCollider(colliderDesc, this.chassisBody);

    this.vehicleController = this.world.createVehicleController(this.chassisBody);
    this.vehicleController.indexUpAxis = 1;
    this.vehicleController.setIndexForwardAxis = 2;

    const suspensionDir = { x: 0, y: -1, z: 0 };
    // 右手系下 axle(-X) × suspension(-Y) = +Z，严格对齐车头朝向
    const axleDir = { x: -1, y: 0, z: 0 };

    spec.wheelPositions.forEach((pos, index) => {
      this.vehicleController.addWheel(
        pos,
        suspensionDir,
        axleDir,
        spec.suspensionRestLength,
        spec.wheelRadius,
      );
      this.vehicleController.setWheelSuspensionStiffness(index, spec.suspensionStiffness);
      this.vehicleController.setWheelSuspensionCompression(index, spec.suspensionCompression);
      this.vehicleController.setWheelSuspensionRelaxation(index, spec.suspensionRelaxation);
      this.vehicleController.setWheelMaxSuspensionTravel(index, spec.maxSuspensionTravel);
      this.vehicleController.setWheelMaxSuspensionForce(index, spec.maxSuspensionForce);
      this.vehicleController.setWheelFrictionSlip(index, 2.8);
      this.vehicleController.setWheelSideFrictionStiffness(index, 1.9);
    });
    this.prevChassisPos.copy(spawnPos);
    this.hasPrevChassisPos = false;
  }

  private stepVehicleController(dt: number): void {
    this.vehicleController.updateVehicle(
      dt,
      undefined,
      undefined,
      (collider) =>
        collider.handle !== this.chassisCollider.handle &&
        collider.handle !== this.characterCollider.handle &&
        !this.trafficColliderHandles.has(collider.handle),
    );
  }

  /** 坡道电子驻车与 Auto-Hold：当接地车辆减速至阈值以下时快速消除溜坡微动并进入休眠锁止 */
  private applyAutoHold(dt: number, engageSpeedMs: number): void {
    let contactCount = 0;
    for (let i = 0; i < 4; i += 1) {
      if (this.vehicleController.wheelIsInContact(i)) {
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
      this.chassisBody.setLinvel(PhysicsWorld.ZERO_VEC, false);
      this.chassisBody.setAngvel(PhysicsWorld.ZERO_VEC, false);
      this.chassisBody.sleep();
      return;
    }

    this.chassisBody.setLinvel(nextLv, false);
    this.chassisBody.setAngvel(nextAv, false);
  }

  private initTrafficColliderPool(): void {
    for (let i = 0; i < PhysicsWorld.TRAFFIC_POOL_SIZE; i += 1) {
      const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0);
      const body = this.world.createRigidBody(bodyDesc);
      const colDesc = RAPIER.ColliderDesc.cuboid(0.95, 0.56, 2.08).setFriction(0.5);
      const collider = this.world.createCollider(colDesc, body);
      collider.setEnabled(false);

      this.trafficBodies.push(body);
      this.trafficColliders.push(collider);
      this.trafficColliderHandles.add(collider.handle);
    }

    for (let i = 0; i < PhysicsWorld.BUS_TRAFFIC_POOL_SIZE; i += 1) {
      const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0);
      const body = this.world.createRigidBody(bodyDesc);
      const colDesc = RAPIER.ColliderDesc.cuboid(1.24, 1.38, 4.76).setFriction(0.55);
      const collider = this.world.createCollider(colDesc, body);
      collider.setEnabled(false);

      this.busTrafficBodies.push(body);
      this.busTrafficColliders.push(collider);
      this.trafficColliderHandles.add(collider.handle);
    }
  }
}
