import {
  addComponent,
  addEntity,
  createWorld,
  registerComponents,
  soa,
  type EntityId,
  type World,
} from 'bitecs';
import { LocomotionMode } from '@chongqing/protocol';

const MAX_ENTITIES = 4096;

/** 连续 TypedArray 存储的三维空间姿态组件，避免每帧产生 JS 对象垃圾回收 */
export const TransformComponent = soa({
  px: new Float32Array(MAX_ENTITIES),
  py: new Float32Array(MAX_ENTITIES),
  pz: new Float32Array(MAX_ENTITIES),
  yaw: new Float32Array(MAX_ENTITIES),
});

/** 实体运动学速率与当前运动模式组件 */
export const MotionComponent = soa({
  vx: new Float32Array(MAX_ENTITIES),
  vy: new Float32Array(MAX_ENTITIES),
  vz: new Float32Array(MAX_ENTITIES),
  speedKmh: new Float32Array(MAX_ENTITIES),
  mode: new Uint8Array(MAX_ENTITIES),
});

/** 标记本地玩家操控的角色实体 */
export const PlayerTag = {};

/** 标记场景内可驾驶的四轮物理载具实体 */
export const VehicleTag = {};

export interface GameEcsRegistry {
  world: World;
  playerEntity: EntityId;
  primaryVehicleEntity: EntityId;
}

/** 初始化 ECS 世界并注册主角与首发山城越野车实体 */
export function createGameEcsRegistry(): GameEcsRegistry {
  const world = createWorld();
  registerComponents(world, [
    TransformComponent,
    MotionComponent,
    PlayerTag,
    VehicleTag,
  ]);

  const playerEntity = addEntity(world);
  addComponent(world, playerEntity, TransformComponent);
  addComponent(world, playerEntity, MotionComponent);
  addComponent(world, playerEntity, PlayerTag);
  MotionComponent.mode[playerEntity] = LocomotionMode.OnFoot;

  const primaryVehicleEntity = addEntity(world);
  addComponent(world, primaryVehicleEntity, TransformComponent);
  addComponent(world, primaryVehicleEntity, MotionComponent);
  addComponent(world, primaryVehicleEntity, VehicleTag);
  MotionComponent.mode[primaryVehicleEntity] = LocomotionMode.Driving;

  return {
    world,
    playerEntity,
    primaryVehicleEntity,
  };
}
