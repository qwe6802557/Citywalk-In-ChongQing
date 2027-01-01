import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { PlayerInputCommand } from '@chongqing/protocol';
import type { CharacterPhysicsState } from '@/engine/physics/PhysicsTypes';
import type { TerrainElevationField } from '@/engine/physics/TerrainElevationField';

/**
 * 重庆陡坡与石阶步行角色运动学物理控制器
 * 封装 Rapier 胶囊体、52° 陡坡攀爬、石阶自动跨步、下坡吸附与实体地层下限约束
 */
export class CharacterPhysicsController {
  private controller!: RAPIER.KinematicCharacterController;
  private body!: RAPIER.RigidBody;
  private collider!: RAPIER.Collider;

  private verticalVelocity = 0;
  private yaw = 0;
  private velX = 0;
  private velZ = 0;
  private lastSpeedKmh = 0;
  private lastGrounded = true;
  private lastGroundColliderHandle: number | null = null;

  private static readonly CAPSULE_HALF_HEIGHT = 0.55;
  private static readonly CAPSULE_RADIUS = 0.35;
  private static readonly MAX_SLOPE_CLIMB_RAD = (52 * Math.PI) / 180;
  private static readonly WALKABLE_NORMAL_MIN_Y = Math.cos(
    CharacterPhysicsController.MAX_SLOPE_CLIMB_RAD,
  );
  // 接地吸附由 enableSnapToGround(0.55) 承担，仅保留极小下压速度触发贴地，避免大下压力在可走斜坡投影形成逆坡起步死锁
  private static readonly GROUNDED_STICK_VELOCITY = -0.08;

  public initialize(world: RAPIER.World, spawnPos: THREE.Vector3, initialYaw: number): void {
    this.yaw = initialYaw;
    const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
      spawnPos.x,
      spawnPos.y,
      spawnPos.z,
    );
    this.body = world.createRigidBody(bodyDesc);
    const colDesc = RAPIER.ColliderDesc.capsule(
      CharacterPhysicsController.CAPSULE_HALF_HEIGHT,
      CharacterPhysicsController.CAPSULE_RADIUS,
    );
    this.collider = world.createCollider(colDesc, this.body);

    this.controller = world.createCharacterController(0.05);
    this.controller.enableAutostep(0.45, 0.22, true);
    this.controller.enableSnapToGround(0.55);
    this.controller.setMaxSlopeClimbAngle(CharacterPhysicsController.MAX_SLOPE_CLIMB_RAD);
    this.controller.setMinSlopeSlideAngle((56 * Math.PI) / 180);
    this.controller.setApplyImpulsesToDynamicBodies(true);
  }

  public getColliderHandle(): number {
    return this.collider.handle;
  }

  /** 推进单步步行控制并返回接地状态与地面碰撞体句柄 */
  public update(
    dt: number,
    cmd: PlayerInputCommand,
    active: boolean,
    gravityY: number,
  ): CharacterPhysicsState {
    if (!active || dt <= 0) {
      const tr = this.body.translation();
      return {
        position: new THREE.Vector3(tr.x, tr.y, tr.z),
        yaw: this.yaw,
        speedKmh: active ? this.lastSpeedKmh : 0,
        isGrounded: active ? this.lastGrounded : true,
        isJumpingUp: active && this.verticalVelocity > 1.0,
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
    this.velX = THREE.MathUtils.lerp(this.velX, targetVx, velAlpha);
    this.velZ = THREE.MathUtils.lerp(this.velZ, targetVz, velAlpha);

    const planarVel = Math.hypot(this.velX, this.velZ);
    if (planarVel < 0.04 && moveLen <= 0.001) {
      this.velX = 0;
      this.velZ = 0;
    } else if (planarVel > 0.12) {
      const targetYaw = Math.atan2(this.velX, this.velZ);
      const yawDiff = Math.atan2(
        Math.sin(targetYaw - this.yaw),
        Math.cos(targetYaw - this.yaw),
      );
      this.yaw += yawDiff * (1 - Math.exp(-12 * dt));
    }

    const wasGrounded = this.controller.computedGrounded();
    if (wasGrounded) {
      this.verticalVelocity = cmd.jumpOrHandbrake
        ? 7.8
        : CharacterPhysicsController.GROUNDED_STICK_VELOCITY;
    } else {
      this.verticalVelocity += gravityY * dt;
    }

    this.controller.computeColliderMovement(this.collider, {
      x: this.velX * dt,
      y: this.verticalVelocity * dt,
      z: this.velZ * dt,
    });

    const applied = this.controller.computedMovement();
    const nowGrounded = this.controller.computedGrounded();
    let bestFloorHandle: number | null = null;
    let bestFloorNormalY = 0.45;
    let hitBlockingWall = false;
    const moveDirX = moveLen > 0.001 ? moveX / moveLen : 0;
    const moveDirZ = moveLen > 0.001 ? moveZ / moveLen : 0;
    const collisionCount = this.controller.numComputedCollisions();
    for (let i = 0; i < collisionCount; i += 1) {
      const col = this.controller.computedCollision(i);
      if (!col?.collider) {
        continue;
      }
      if (col.normal1.y > bestFloorNormalY) {
        bestFloorNormalY = col.normal1.y;
        bestFloorHandle = col.collider.handle;
      }
      if (
        moveLen > 0.001 &&
        col.normal1.y < CharacterPhysicsController.WALKABLE_NORMAL_MIN_Y &&
        col.normal1.x * moveDirX + col.normal1.z * moveDirZ < -0.2
      ) {
        hitBlockingWall = true;
      }
    }
    if (bestFloorHandle !== null) {
      this.lastGroundColliderHandle = bestFloorHandle;
    } else if (!nowGrounded) {
      this.lastGroundColliderHandle = null;
    }

    const currentPos = this.body.translation();
    const nextPos = {
      x: currentPos.x + applied.x,
      y: currentPos.y + applied.y,
      z: currentPos.z + applied.z,
    };
    this.body.setNextKinematicTranslation(nextPos);

    const appliedSpeedMs = Math.hypot(applied.x, applied.z) / dt;
    // 仅在真正撞击墙体或不可攀爬陡壁受阻时衰减残余期望速度，防止可走斜坡起步被误判锁死
    if (hitBlockingWall && appliedSpeedMs < planarVel * 0.25 && moveLen > 0.001) {
      this.velX *= 0.5;
      this.velZ *= 0.5;
    }
    this.lastSpeedKmh = appliedSpeedMs * 3.6;
    this.lastGrounded = nowGrounded;

    return {
      position: new THREE.Vector3(nextPos.x, nextPos.y, nextPos.z),
      yaw: this.yaw,
      speedKmh: this.lastSpeedKmh,
      isGrounded: nowGrounded,
      isJumpingUp: this.verticalVelocity > 1.2,
      groundColliderHandle: this.lastGroundColliderHandle,
    };
  }

  /** 上车时禁用胶囊体碰撞；下车时在指定侧门（或双侧贴墙时于车顶上方）安全恢复并校验陡坡净空 */
  public setDrivingMode(
    enteringVehicle: boolean,
    vehiclePos: { x: number; y: number; z: number },
    vehicleRot: { x: number; y: number; z: number; w: number },
    exitSideOffsetMeters: number,
    exitSideSign: 1 | -1 | 0,
    exitYaw: number | undefined,
    terrainField: TerrainElevationField | null,
  ): THREE.Vector3 | null {
    this.velX = 0;
    this.velZ = 0;
    this.lastSpeedKmh = 0;
    if (enteringVehicle) {
      this.collider.setEnabled(false);
      return null;
    }

    const quat = new THREE.Quaternion(vehicleRot.x, vehicleRot.y, vehicleRot.z, vehicleRot.w);
    const exitOffset =
      exitSideSign === 0
        ? new THREE.Vector3(0, 2.35, -1.6)
        : new THREE.Vector3(exitSideSign * exitSideOffsetMeters, 0.36, -0.08).applyQuaternion(quat);

    const dropPos = {
      x: vehiclePos.x + exitOffset.x,
      y: vehiclePos.y + exitOffset.y,
      z: vehiclePos.z + exitOffset.z,
    };
    // 陡坡侧向开门下车时强制校验实体地表净空，防止高坡侧将主角直接传送至地形下方
    if (terrainField) {
      const groundY = terrainField.sampleY(dropPos.x, dropPos.z);
      const minCharY =
        groundY +
        CharacterPhysicsController.CAPSULE_HALF_HEIGHT +
        CharacterPhysicsController.CAPSULE_RADIUS +
        0.14;
      if (dropPos.y < minCharY) {
        dropPos.y = minCharY;
      }
    }

    this.body.setTranslation(dropPos, true);
    this.body.setNextKinematicTranslation(dropPos);
    if (exitYaw !== undefined) {
      this.yaw = exitYaw;
    }
    this.verticalVelocity = 0;
    this.lastGrounded = true;
    this.collider.setEnabled(true);
    return new THREE.Vector3(dropPos.x, dropPos.y, dropPos.z);
  }

  public teleport(position: THREE.Vector3, yaw: number, isDriving: boolean): void {
    this.yaw = yaw;
    this.velX = 0;
    this.velZ = 0;
    this.verticalVelocity = 0;
    this.lastSpeedKmh = 0;
    this.lastGrounded = true;
    this.lastGroundColliderHandle = null;

    const target = { x: position.x, y: position.y, z: position.z };
    this.body.setTranslation(target, true);
    this.body.setNextKinematicTranslation(target);
    this.collider.setEnabled(!isDriving);
  }

  /** 救援复位驾驶态车辆时同步更新随车隐藏的角色坐标 */
  public followPosition(x: number, y: number, z: number): void {
    const pos = { x, y, z };
    this.body.setTranslation(pos, true);
    this.body.setNextKinematicTranslation(pos);
  }

  /** 实体地层半空间约束：阻止步行胶囊体穿透高精度视觉地形下方 */
  public enforceSolidEarthBounds(terrainField: TerrainElevationField): void {
    if (!this.collider.isEnabled()) {
      return;
    }
    const cPos = this.body.translation();
    const charGroundY = terrainField.sampleY(cPos.x, cPos.z);
    const minCharY =
      charGroundY +
      CharacterPhysicsController.CAPSULE_HALF_HEIGHT +
      CharacterPhysicsController.CAPSULE_RADIUS -
      0.04;
    if (cPos.y < minCharY) {
      const clamped = { x: cPos.x, y: minCharY + 0.04, z: cPos.z };
      this.body.setTranslation(clamped, true);
      this.body.setNextKinematicTranslation(clamped);
      if (this.verticalVelocity < 0) {
        this.verticalVelocity = 0;
      }
      this.lastGrounded = true;
    }
  }

  public dispose(): void {
    this.controller.free();
  }
}
