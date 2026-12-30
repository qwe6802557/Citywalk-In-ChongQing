import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { PlayerInputCommand } from '@chongqing/protocol';
import type { DrivableVehicleSpec } from '@/engine/entities/vehicle/VehicleCatalog';
import type { VehicleImpactEvent } from '@/engine/entities/vehicle/VehicleDamageSystem';
import { CharacterPhysicsController } from '@/engine/physics/CharacterPhysicsController';
import type {
  CharacterPhysicsState,
  VehiclePhysicsState,
} from '@/engine/physics/PhysicsTypes';
import { TerrainElevationField } from '@/engine/physics/TerrainElevationField';
import { TrafficColliderPool } from '@/engine/physics/TrafficColliderPool';
import { VehiclePhysicsController } from '@/engine/physics/VehiclePhysicsController';
import type { TrafficColliderPose } from '@/engine/traffic/CityTrafficSystem';

export type {
  CharacterPhysicsState,
  VehiclePhysicsState,
  WheelVisualState,
} from '@/engine/physics/PhysicsTypes';

/**
 * Rapier3D SIMD 物理世界总控门面
 * 统筹静态地形/建筑三角网格、实体地层约束、步行角色、四轮悬挂载具与近距 AI 车流碰撞池
 */
export class PhysicsWorld {
  public world!: RAPIER.World;
  private readonly character = new CharacterPhysicsController();
  private readonly vehicle = new VehiclePhysicsController();
  private readonly trafficPool = new TrafficColliderPool();
  private terrainField: TerrainElevationField | null = null;

  private static readonly GRAVITY_Y = -18.5;

  public async initialize(
    characterSpawn: THREE.Vector3,
    vehicleSpawn: THREE.Vector3,
    initialYaw: number,
  ): Promise<void> {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: PhysicsWorld.GRAVITY_Y, z: 0 });

    this.initWorldBoundaryColliders();
    this.character.initialize(this.world, characterSpawn, initialYaw);
    this.vehicle.initialize(this.world, vehicleSpawn, initialYaw);
    this.trafficPool.initialize(this.world);
  }

  /** 动态更新路面湿润度（0 干燥 .. 1 积水湿滑），降低轮胎抓地滑移系数还原雨夜漂移手感 */
  public setRoadWetness(wetness: number): void {
    this.vehicle.setRoadWetness(wetness);
  }

  /** 按车损耐久度设置引擎动力输出倍率 */
  public setVehiclePowerMultiplier(multiplier: number): void {
    this.vehicle.setPowerMultiplier(multiplier);
  }

  /** 在当前停放坐标与朝向原地重构 Rapier 载具底盘、四轮轴距与悬挂参数 */
  public reconfigureVehicle(spec: DrivableVehicleSpec): void {
    this.vehicle.reconfigure(this.world, spec);
  }

  /** 消费本帧累计的载具碰撞冲击事件列表 */
  public drainVehicleImpacts(out: VehicleImpactEvent[]): number {
    return this.vehicle.drainImpacts(out);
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

  /** 推进步行角色运动控制 */
  public updateCharacter(
    dt: number,
    cmd: PlayerInputCommand,
    active: boolean,
  ): CharacterPhysicsState {
    return this.character.update(dt, cmd, active, PhysicsWorld.GRAVITY_Y);
  }

  /** 推进四轮射线悬挂载具物理控制 */
  public updateVehicle(
    dt: number,
    cmd: PlayerInputCommand,
    occupied: boolean,
  ): VehiclePhysicsState {
    return this.vehicle.update(
      dt,
      cmd,
      occupied,
      this.character.getColliderHandle(),
      (handle) => this.trafficPool.hasHandle(handle),
    );
  }

  /** 检测载具指定侧（+1 左侧主驾 / -1 右侧副驾）门外 2.25m 是否紧贴墙体或护栏阻挡 */
  public isVehicleSideBlocked(sideSign: 1 | -1): boolean {
    return this.vehicle.isSideBlocked(
      this.world,
      sideSign,
      this.character.getColliderHandle(),
    );
  }

  /** 上车时挂起角色胶囊碰撞，下车时在指定侧安全车门（或双侧被堵时于车顶上方）恢复角色并返回落地坐标 */
  public setDrivingMode(
    enteringVehicle: boolean,
    exitSideSign: 1 | -1 | 0 = 1,
    exitYaw?: number,
  ): THREE.Vector3 | null {
    this.vehicle.clearDriveInputs();
    return this.character.setDrivingMode(
      enteringVehicle,
      this.vehicle.getTranslation(),
      this.vehicle.getRotation(),
      this.vehicle.getActiveSpec().exitSideOffsetMeters,
      exitSideSign,
      exitYaw,
      this.terrainField,
    );
  }

  /** 将主角与载具瞬移重置至指定地标道路观景点并清零残余惯性 */
  public teleportEntities(
    characterPos: THREE.Vector3,
    vehiclePos: THREE.Vector3,
    yaw: number,
    isDriving: boolean,
    vehicleYaw = yaw,
  ): void {
    this.character.teleport(characterPos, yaw, isDriving);
    this.vehicle.teleport(vehiclePos, vehicleYaw);
  }

  /** 返回当前载具底盘局部 +Y 轴的世界垂直分量（< 0.48 判定为严重侧翻或倒扣） */
  public getVehicleUpY(): number {
    return this.vehicle.getUpY();
  }

  /** 一键扶正侧翻载具或脱困复位至指定平坦车道中心，严格保障地表净空并清零残余惯性 */
  public rescueVehicleToPose(
    targetPos: THREE.Vector3,
    targetYaw: number,
    isDriving: boolean,
  ): void {
    const safeY = this.vehicle.rescueToPose(targetPos, targetYaw, this.terrainField);
    if (isDriving) {
      this.character.followPosition(targetPos.x, safeY, targetPos.z);
    }
  }

  /** 同步玩家周边近距 AI 车辆运动学碰撞体池 */
  public syncTrafficColliderPool(poses: TrafficColliderPose[]): void {
    this.trafficPool.sync(poses, this.vehicle.getTranslation());
  }

  public step(dt: number): void {
    this.world.timestep = dt;
    this.world.step();
    if (this.terrainField) {
      this.vehicle.enforceSolidEarthBounds(this.terrainField);
      this.character.enforceSolidEarthBounds(this.terrainField);
    }
    this.vehicle.detectImpactAfterStep(dt);
  }

  public dispose(): void {
    this.character.dispose();
    this.vehicle.dispose();
    this.world.free();
  }

  private initWorldBoundaryColliders(): void {
    // 渝中半岛 ±888m 空气围墙与两江河床托底，防止车辆或角色高速冲出地形边缘或坠入虚空
    const half = 888;
    const wallHeight = 260;
    const wallThickness = 6;
    this.addStaticBox(
      new THREE.Vector3(half + 20, wallHeight, wallThickness),
      new THREE.Vector3(0, 120, -half),
    );
    this.addStaticBox(
      new THREE.Vector3(half + 20, wallHeight, wallThickness),
      new THREE.Vector3(0, 120, half),
    );
    this.addStaticBox(
      new THREE.Vector3(wallThickness, wallHeight, half + 20),
      new THREE.Vector3(-half, 120, 0),
    );
    this.addStaticBox(
      new THREE.Vector3(wallThickness, wallHeight, half + 20),
      new THREE.Vector3(half, 120, 0),
    );
    this.addStaticBox(
      new THREE.Vector3(half + 30, 2.0, half + 30),
      new THREE.Vector3(0, -5.6, 0),
    );
  }
}
