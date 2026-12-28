import * as THREE from 'three';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import {
  NPC_JACKET_PALETTE,
  NPC_PANTS_PALETTE,
} from '@/engine/pedestrians/PedestrianGeometries';

interface SkeletalSlot {
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  idleAction: THREE.AnimationAction;
  walkAction: THREE.AnimationAction;
  jacketMat: THREE.MeshStandardMaterial | null;
  pantsMat: THREE.MeshStandardMaterial | null;
  assignedAgentId: number;
  isWalking: boolean;
}

/**
 * 方案 B 近距真实骨骼蒙皮 NPC 对象池（预分配 10 个独立动捕槽位，运行期零 clone/GC）
 * 当行人进入玩家 34m 近景视野时无感接管其位置、朝向、步态与穿搭色盘，离开 41m 后归还给中远距合批网格
 */
export class NearSkeletalNpcPool {
  private readonly slots: SkeletalSlot[] = [];
  private readonly agentToSlot = new Map<number, number>();
  private readonly activeMark = new Set<number>();

  private static readonly POOL_SIZE = 10;

  public async load(scene: THREE.Scene, assetLoader: AssetLoader): Promise<void> {
    const gltf = await assetLoader.loadModelGlb('/models/npc_pedestrian_lod.glb');
    const idleClip = THREE.AnimationClip.findByName(gltf.animations, 'Idle');
    const walkClip = THREE.AnimationClip.findByName(gltf.animations, 'Walk');
    if (!idleClip || !walkClip) {
      throw new Error('轻量骨骼 NPC GLB 缺少必需的 Idle / Walk 骨骼动画轨道');
    }

    for (let i = 0; i < NearSkeletalNpcPool.POOL_SIZE; i += 1) {
      const cloned = SkeletonUtils.clone(gltf.scene);
      cloned.visible = false;

      let jacketMat: THREE.MeshStandardMaterial | null = null;
      let pantsMat: THREE.MeshStandardMaterial | null = null;

      cloned.traverse((node) => {
        if (!(node instanceof THREE.Mesh)) {
          return;
        }
        node.castShadow = true;
        node.receiveShadow = true;
        if (node instanceof THREE.SkinnedMesh) {
          node.frustumCulled = false;
        }
        const rawMats = Array.isArray(node.material) ? node.material : [node.material];
        const nextMats = rawMats.map((m) => {
          if (!(m instanceof THREE.MeshStandardMaterial)) {
            return m;
          }
          if (m.name === 'Mat_NPC_Jacket') {
            const copy = m.clone();
            copy.side = THREE.DoubleSide;
            jacketMat = copy;
            return copy;
          }
          if (m.name === 'Mat_NPC_Pants') {
            const copy = m.clone();
            pantsMat = copy;
            return copy;
          }
          return m;
        });
        node.material = Array.isArray(node.material) ? nextMats : nextMats[0];
      });

      const mixer = new THREE.AnimationMixer(cloned);
      const idleAction = mixer.clipAction(idleClip);
      const walkAction = mixer.clipAction(walkClip);
      idleAction.setLoop(THREE.LoopRepeat, Infinity);
      walkAction.setLoop(THREE.LoopRepeat, Infinity);
      walkAction.reset().setEffectiveWeight(1).play();

      scene.add(cloned);
      this.slots.push({
        root: cloned,
        mixer,
        idleAction,
        walkAction,
        jacketMat,
        pantsMat,
        assignedAgentId: -1,
        isWalking: true,
      });
    }
  }

  public getCapacity(): number {
    return this.slots.length;
  }

  public isAgentBound(agentId: number): boolean {
    return this.agentToSlot.has(agentId);
  }

  /** 开始新一帧的近距骨骼归属同步 */
  public beginFrame(): void {
    this.activeMark.clear();
  }

  /** 将指定近距行人同步到其专属骨骼槽位（首次绑定自动匹配穿搭色盘与步态相位） */
  public syncNearAgent(params: {
    agentId: number;
    dt: number;
    position: THREE.Vector3;
    yaw: number;
    heightScale: number;
    jacketColorIndex: number;
    pantsColorIndex: number;
    speedMs: number;
    gaitPhase: number;
  }): boolean {
    let slotIdx = this.agentToSlot.get(params.agentId);
    if (slotIdx === undefined) {
      slotIdx = this.slots.findIndex((s) => s.assignedAgentId < 0);
      if (slotIdx < 0) {
        return false;
      }
      const slot = this.slots[slotIdx];
      slot.assignedAgentId = params.agentId;
      this.agentToSlot.set(params.agentId, slotIdx);

      if (slot.jacketMat) {
        slot.jacketMat.color.set(
          NPC_JACKET_PALETTE[params.jacketColorIndex % NPC_JACKET_PALETTE.length],
        );
      }
      if (slot.pantsMat) {
        slot.pantsMat.color.set(
          NPC_PANTS_PALETTE[params.pantsColorIndex % NPC_PANTS_PALETTE.length],
        );
      }

      // 将骨骼循环初始时间对齐至代理当前步态相位，实现从分体实例到真实骨骼的无感切入
      const walkDur = slot.walkAction.getClip().duration;
      if (walkDur > 0.05) {
        slot.walkAction.time = ((params.gaitPhase / (Math.PI * 2)) % 1) * walkDur;
      }
      slot.root.visible = true;
    }

    const slot = this.slots[slotIdx];
    this.activeMark.add(params.agentId);

    slot.root.position.copy(params.position);
    slot.root.rotation.y = params.yaw;
    slot.root.scale.setScalar(params.heightScale);

    const shouldWalk = params.speedMs > 0.22;
    if (shouldWalk !== slot.isWalking) {
      slot.isWalking = shouldWalk;
      if (shouldWalk) {
        slot.walkAction.reset().setEffectiveWeight(1).crossFadeFrom(slot.idleAction, 0.22, false).play();
      } else {
        slot.idleAction.reset().setEffectiveWeight(1).crossFadeFrom(slot.walkAction, 0.22, false).play();
      }
    }

    if (shouldWalk) {
      slot.walkAction.setEffectiveTimeScale(
        THREE.MathUtils.clamp(params.speedMs / 1.38, 0.72, 1.55),
      );
    }

    slot.mixer.update(params.dt);
    return true;
  }

  /** 释放本帧已移出近距滞回圈的行人槽位，归还给远景合批渲染 */
  public endFrame(): void {
    for (let i = 0; i < this.slots.length; i += 1) {
      const slot = this.slots[i];
      if (slot.assignedAgentId >= 0 && !this.activeMark.has(slot.assignedAgentId)) {
        this.agentToSlot.delete(slot.assignedAgentId);
        slot.assignedAgentId = -1;
        slot.root.visible = false;
      }
    }
  }

  public dispose(): void {
    for (const slot of this.slots) {
      slot.mixer.stopAllAction();
      slot.jacketMat?.dispose();
      slot.pantsMat?.dispose();
    }
    this.slots.length = 0;
    this.agentToSlot.clear();
  }
}
