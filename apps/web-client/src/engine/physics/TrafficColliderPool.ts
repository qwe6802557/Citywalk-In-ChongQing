import RAPIER from '@dimforge/rapier3d-compat';
import type { TrafficColliderPose } from '@/engine/traffic/CityTrafficSystem';

/**
 * 物理分级唤醒（Physics LOD）AI 车辆运动学刚体池
 * 仅将玩家周边近距 AI 轿车与公交绑定至预分配槽位，远处车辆保持零物理开销
 */
export class TrafficColliderPool {
  private readonly trafficBodies: RAPIER.RigidBody[] = [];
  private readonly trafficColliders: RAPIER.Collider[] = [];
  private readonly busTrafficBodies: RAPIER.RigidBody[] = [];
  private readonly busTrafficColliders: RAPIER.Collider[] = [];
  private readonly colliderHandles = new Set<number>();

  private static readonly CAR_POOL_SIZE = 16;
  private static readonly BUS_POOL_SIZE = 4;

  public initialize(world: RAPIER.World): void {
    for (let i = 0; i < TrafficColliderPool.CAR_POOL_SIZE; i += 1) {
      const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0);
      const body = world.createRigidBody(bodyDesc);
      const colDesc = RAPIER.ColliderDesc.cuboid(0.95, 0.56, 2.08).setFriction(0.5);
      const collider = world.createCollider(colDesc, body);
      collider.setEnabled(false);

      this.trafficBodies.push(body);
      this.trafficColliders.push(collider);
      this.colliderHandles.add(collider.handle);
    }

    for (let i = 0; i < TrafficColliderPool.BUS_POOL_SIZE; i += 1) {
      const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0);
      const body = world.createRigidBody(bodyDesc);
      const colDesc = RAPIER.ColliderDesc.cuboid(1.24, 1.38, 4.76).setFriction(0.55);
      const collider = world.createCollider(colDesc, body);
      collider.setEnabled(false);

      this.busTrafficBodies.push(body);
      this.busTrafficColliders.push(collider);
      this.colliderHandles.add(collider.handle);
    }
  }

  public hasHandle(handle: number): boolean {
    return this.colliderHandles.has(handle);
  }

  /** 将近距 AI 车辆位姿同步至运动学池，并在激活瞬间避开主角载具防挤压弹飞 */
  public sync(
    poses: TrafficColliderPose[],
    heroPos: { x: number; y: number; z: number },
  ): void {
    let carSlot = 0;
    let busSlot = 0;

    for (const p of poses) {
      if (p.isBus) {
        if (busSlot < TrafficColliderPool.BUS_POOL_SIZE) {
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
      } else if (carSlot < TrafficColliderPool.CAR_POOL_SIZE) {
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

    for (let i = carSlot; i < TrafficColliderPool.CAR_POOL_SIZE; i += 1) {
      if (this.trafficColliders[i].isEnabled()) {
        this.trafficColliders[i].setEnabled(false);
        this.trafficBodies[i].setTranslation({ x: 0, y: -500, z: 0 }, false);
      }
    }
    for (let i = busSlot; i < TrafficColliderPool.BUS_POOL_SIZE; i += 1) {
      if (this.busTrafficColliders[i].isEnabled()) {
        this.busTrafficColliders[i].setEnabled(false);
        this.busTrafficBodies[i].setTranslation({ x: 0, y: -500, z: 0 }, false);
      }
    }
  }
}
