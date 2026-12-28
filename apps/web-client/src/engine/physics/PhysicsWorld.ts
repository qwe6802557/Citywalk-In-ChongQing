import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { PlayerInputCommand } from '@chongqing/protocol';
import type { TrafficColliderPose } from '@/engine/traffic/CityTrafficSystem';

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

  private readonly trafficBodies: RAPIER.RigidBody[] = [];
  private readonly trafficColliders: RAPIER.Collider[] = [];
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

  private static readonly GRAVITY_Y = -18.5;
  private static readonly CAPSULE_HALF_HEIGHT = 0.55;
  private static readonly CAPSULE_RADIUS = 0.35;
  private static readonly TRAFFIC_POOL_SIZE = 16;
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
    this.initVehicle(vehicleSpawn, initialYaw);
    this.initTrafficColliderPool();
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

  /** 从 Three.js 网格提取世界空间顶点与索引并构建精确三维三角网格碰撞器（适配立体匝道与桥面） */
  public addStaticTrimeshFromMesh(mesh: THREE.Mesh): RAPIER.Collider {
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

    const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const colDesc = RAPIER.ColliderDesc.trimesh(vertices, indices).setFriction(0.95);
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

      if (occupied) {
        const maxSteer = 0.52 / (1 + Math.abs(signedForwardSpeed) * 0.035);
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
            frontBrake = 44;
            rearBrake = 32;
            serviceBraking = true;
          } else {
            engineForce = cmd.sprint ? 5600 : 4200;
          }
        } else if (cmd.forward < 0) {
          if (signedForwardSpeed > 1.0) {
            frontBrake = 48;
            rearBrake = 34;
            serviceBraking = true;
          } else {
            engineForce = -2600;
          }
        } else if (Math.abs(signedForwardSpeed) < 0.65) {
          frontBrake = 52;
          rearBrake = 52;
        } else {
          frontBrake = 3.5;
          rearBrake = 3.5;
        }

        if (cmd.jumpOrHandbrake) {
          rearBrake = 85;
          this.vehicleController.setWheelFrictionSlip(2, 1.35);
          this.vehicleController.setWheelFrictionSlip(3, 1.35);
        } else {
          this.vehicleController.setWheelFrictionSlip(2, 2.8);
          this.vehicleController.setWheelFrictionSlip(3, 2.8);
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

  /** 上车时挂起角色胶囊碰撞并置于车身位置，下车时在指定侧安全车门空位恢复角色 */
  public setDrivingMode(
    enteringVehicle: boolean,
    exitSideSign: 1 | -1 = 1,
    exitYaw?: number,
  ): void {
    this.charVelX = 0;
    this.charVelZ = 0;
    this.lastCharacterSpeedKmh = 0;
    this.lastThrottleInput = 0;
    this.lastVehicleBraking = false;
    this.lastVehicleHandbraking = false;
    if (enteringVehicle) {
      this.characterCollider.setEnabled(false);
      return;
    }

    const vPos = this.chassisBody.translation();
    const vRot = this.chassisBody.rotation();
    const quat = new THREE.Quaternion(vRot.x, vRot.y, vRot.z, vRot.w);
    const exitOffset = new THREE.Vector3(exitSideSign * 2.15, 0.72, -0.08).applyQuaternion(quat);

    const dropPos = {
      x: vPos.x + exitOffset.x,
      y: vPos.y + exitOffset.y,
      z: vPos.z + exitOffset.z,
    };
    this.characterBody.setTranslation(dropPos, true);
    this.characterBody.setNextKinematicTranslation(dropPos);
    if (exitYaw !== undefined) {
      this.characterYaw = exitYaw;
    }
    this.characterVerticalVelocity = 0;
    this.characterCollider.setEnabled(true);
  }

  /** 将主角与载具瞬移重置至指定地标道路观景点并清零残余惯性 */
  public teleportEntities(
    characterPos: THREE.Vector3,
    vehiclePos: THREE.Vector3,
    yaw: number,
    isDriving: boolean,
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
    this.vehicleController.setWheelSteering(0, 0);
    this.vehicleController.setWheelSteering(1, 0);

    const charTarget = { x: characterPos.x, y: characterPos.y, z: characterPos.z };
    this.characterBody.setTranslation(charTarget, true);
    this.characterBody.setNextKinematicTranslation(charTarget);
    this.characterCollider.setEnabled(!isDriving);

    const vehQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    this.chassisBody.setTranslation({ x: vehiclePos.x, y: vehiclePos.y, z: vehiclePos.z }, true);
    this.chassisBody.setRotation({ x: vehQuat.x, y: vehQuat.y, z: vehQuat.z, w: vehQuat.w }, true);
    this.chassisBody.setLinvel(zeroVec, true);
    this.chassisBody.setAngvel(zeroVec, true);
  }

  /**
   * 物理分级唤醒（Physics LOD）：仅将玩家周边最近的 AI 车辆绑定至预分配的运动学刚体槽位，
   * 实现零动态内存分配的真实撞车与行人阻挡物理反馈，远处 AI 车辆保持 0 物理开销
   */
  public syncTrafficColliderPool(poses: TrafficColliderPose[]): void {
    for (let i = 0; i < PhysicsWorld.TRAFFIC_POOL_SIZE; i += 1) {
      const body = this.trafficBodies[i];
      const col = this.trafficColliders[i];
      if (i < poses.length) {
        const p = poses[i];
        if (!col.isEnabled()) {
          col.setEnabled(true);
          body.setTranslation({ x: p.x, y: p.y, z: p.z }, false);
          body.setRotation({ x: p.qx, y: p.qy, z: p.qz, w: p.qw }, false);
        } else {
          body.setNextKinematicTranslation({ x: p.x, y: p.y, z: p.z });
          body.setNextKinematicRotation({ x: p.qx, y: p.qy, z: p.qz, w: p.qw });
        }
      } else if (col.isEnabled()) {
        col.setEnabled(false);
        body.setTranslation({ x: 0, y: -500, z: 0 }, false);
      }
    }
  }

  public step(dt: number): void {
    this.world.timestep = dt;
    this.world.step();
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

  private initVehicle(spawnPos: THREE.Vector3, initialYaw: number): void {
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

    // 精准包裹 Khronos 流线跑车前鼻 (+2.38m) 与车尾 (-2.10m)，配合 CCD 防止高速穿模撞进墙体或 AI 车辆
    const colliderDesc = RAPIER.ColliderDesc.cuboid(1.04, 0.42, 2.24)
      .setTranslation(0, 0.02, 0.14)
      .setMass(1380)
      .setFriction(0.6);
    this.chassisCollider = this.world.createCollider(colliderDesc, this.chassisBody);

    this.vehicleController = this.world.createVehicleController(this.chassisBody);
    this.vehicleController.indexUpAxis = 1;
    this.vehicleController.setIndexForwardAxis = 2;

    const wheelPositions = [
      { x: -0.92, y: -0.05, z: 1.42 },
      { x: 0.92, y: -0.05, z: 1.42 },
      { x: -0.92, y: -0.05, z: -1.38 },
      { x: 0.92, y: -0.05, z: -1.38 },
    ];
    const suspensionDir = { x: 0, y: -1, z: 0 };
    // 右手系下 axle(-X) × suspension(-Y) = +Z，严格对齐车头朝向
    const axleDir = { x: -1, y: 0, z: 0 };

    wheelPositions.forEach((pos, index) => {
      this.vehicleController.addWheel(pos, suspensionDir, axleDir, 0.36, 0.42);
      this.vehicleController.setWheelSuspensionStiffness(index, 36);
      this.vehicleController.setWheelSuspensionCompression(index, 4.2);
      this.vehicleController.setWheelSuspensionRelaxation(index, 4.8);
      this.vehicleController.setWheelMaxSuspensionTravel(index, 0.26);
      this.vehicleController.setWheelMaxSuspensionForce(index, 18000);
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
  }
}
