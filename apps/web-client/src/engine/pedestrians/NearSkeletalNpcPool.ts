import * as THREE from 'three';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import {
  getJacketPalette,
  NPC_HAIR_PALETTE,
  NPC_INNER_SHIRT_PALETTE,
  NPC_PANTS_PALETTE,
  type PedestrianGender,
  type PedestrianIdleStyle,
  type PedestrianWalkStyle,
} from '@/engine/pedestrians/PedestrianGeometries';

type ActionKey = 'walk_primary' | 'walk_relaxed' | 'idle_wait' | 'idle_phone';

interface FabricMapSet {
  albedo: THREE.Texture;
  normal: THREE.Texture;
}

interface SkeletalSlot {
  gender: PedestrianGender;
  root: THREE.Object3D;
  meshes: THREE.Mesh[];
  castsShadow: boolean;
  mixer: THREE.AnimationMixer;
  actions: Record<ActionKey, THREE.AnimationAction>;
  strideMeters: { primary: number; relaxed: number };
  activeKey: ActionKey;
  actionHoldSec: number;
  jacketMat: THREE.MeshStandardMaterial | null;
  innerMat: THREE.MeshStandardMaterial | null;
  pantsMat: THREE.MeshStandardMaterial | null;
  hairMat: THREE.MeshStandardMaterial | null;
  assignedAgentId: number;
}

/**
 * 现代男女双性别近距真实骨骼蒙皮 NPC 对象池（7 男 + 7 女共 14 槽，单 SkinnedMesh + 22 核心骨）
 * 采用真实 Mixamo 人类动捕重定向与步长精确对齐（零滑步），26m 内开启实时投影、26–54m 自动关闭投影兼顾视野覆盖与帧率
 */
export class NearSkeletalNpcPool {
  private readonly slots: SkeletalSlot[] = [];
  private readonly agentToSlot = new Map<number, number>();
  private readonly activeMark = new Set<number>();
  private readonly sharedTextures: THREE.Texture[] = [];

  private static readonly SLOTS_PER_GENDER = 7;
  private static readonly SHADOW_CUTOFF_SQ = 26 * 26;

  public async load(scene: THREE.Scene, assetLoader: AssetLoader): Promise<void> {
    const [maleGltf, femaleGltf] = await Promise.all([
      assetLoader.loadModelGlb('/models/npc_male_modern.glb'),
      assetLoader.loadModelGlb('/models/npc_female_modern.glb'),
    ]);

    const coatFabric = this.loadFabricSet('cq_fabric_coat', 4.5);
    const denimFabric = this.loadFabricSet('cq_fabric_denim', 5.0);

    // 步长数值与 Blender build_modern_npcs.py 实测单循环双步跨距严格一致，彻底消除脚底滑步
    this.allocateGenderSlots(
      scene,
      'male',
      maleGltf.scene,
      maleGltf.animations,
      {
        idle_wait: 'Idle',
        walk_primary: 'Walk_Brisk',
        walk_relaxed: 'Walk_Relaxed',
        idle_phone: 'Idle_Phone',
      },
      { primary: 1.547, relaxed: 1.22 },
      coatFabric,
      denimFabric,
    );

    this.allocateGenderSlots(
      scene,
      'female',
      femaleGltf.scene,
      femaleGltf.animations,
      {
        idle_wait: 'Idle',
        walk_primary: 'Walk_Casual',
        walk_relaxed: 'Walk_Stroll',
        idle_phone: 'Idle_Phone',
      },
      { primary: 1.516, relaxed: 1.213 },
      coatFabric,
      denimFabric,
    );
  }

  public getCapacity(): number {
    return this.slots.length;
  }

  public getCapacityPerGender(): number {
    return NearSkeletalNpcPool.SLOTS_PER_GENDER;
  }

  public isAgentBound(agentId: number): boolean {
    return this.agentToSlot.has(agentId);
  }

  /** 同帧预释放不再位于本帧优先集合中的旧槽位，确保瞬移或转头时首帧即完成无感接管 */
  public releaseUnselected(selectedIds: ReadonlySet<number>): void {
    for (let i = 0; i < this.slots.length; i += 1) {
      const slot = this.slots[i];
      if (slot.assignedAgentId >= 0 && !selectedIds.has(slot.assignedAgentId)) {
        this.agentToSlot.delete(slot.assignedAgentId);
        slot.assignedAgentId = -1;
        slot.root.visible = false;
      }
    }
  }

  public beginFrame(): void {
    this.activeMark.clear();
  }

  public syncNearAgent(params: {
    agentId: number;
    gender: PedestrianGender;
    walkStyle: PedestrianWalkStyle;
    idleStyle: PedestrianIdleStyle;
    dt: number;
    distSq: number;
    position: THREE.Vector3;
    yaw: number;
    heightScale: number;
    jacketColorIndex: number;
    innerColorIndex: number;
    pantsColorIndex: number;
    hairColorIndex: number;
    speedMs: number;
    gaitPhase: number;
  }): boolean {
    let slotIdx = this.agentToSlot.get(params.agentId);
    const computeActionKey = (prevKey: ActionKey | null, holdSec: number): ActionKey => {
      const walkKey: ActionKey = params.walkStyle === 'primary' ? 'walk_primary' : 'walk_relaxed';
      const idleKey: ActionKey = params.idleStyle === 'phone' ? 'idle_phone' : 'idle_wait';
      if (!prevKey) {
        return params.speedMs > 0.25 ? walkKey : idleKey;
      }
      const wasWalking = prevKey === 'walk_primary' || prevKey === 'walk_relaxed';
      // 步态启停加入迟滞带（0.34 / 0.15 m/s）与 0.35s 最小保持时长，根除窄路微动时的腿部抽搐切换
      if (holdSec < 0.35) {
        return wasWalking ? walkKey : idleKey;
      }
      if (wasWalking) {
        return params.speedMs < 0.15 ? idleKey : walkKey;
      }
      return params.speedMs > 0.34 ? walkKey : idleKey;
    };

    if (slotIdx === undefined) {
      slotIdx = this.slots.findIndex(
        (s) => s.assignedAgentId < 0 && s.gender === params.gender,
      );
      if (slotIdx < 0) {
        return false;
      }
      const slot = this.slots[slotIdx];
      slot.assignedAgentId = params.agentId;
      this.agentToSlot.set(params.agentId, slotIdx);

      const jacketPalette = getJacketPalette(params.gender);
      if (slot.jacketMat) {
        slot.jacketMat.color.set(
          jacketPalette[params.jacketColorIndex % jacketPalette.length],
        );
      }
      if (slot.innerMat) {
        slot.innerMat.color.set(
          NPC_INNER_SHIRT_PALETTE[params.innerColorIndex % NPC_INNER_SHIRT_PALETTE.length],
        );
      }
      if (slot.pantsMat) {
        slot.pantsMat.color.set(
          NPC_PANTS_PALETTE[params.pantsColorIndex % NPC_PANTS_PALETTE.length],
        );
      }
      if (slot.hairMat) {
        slot.hairMat.color.set(
          NPC_HAIR_PALETTE[params.hairColorIndex % NPC_HAIR_PALETTE.length],
        );
      }

      const initKey = computeActionKey(null, 1);
      slot.mixer.stopAllAction();
      const entryAction = slot.actions[initKey];
      entryAction.reset().setEffectiveWeight(1).play();
      if (initKey === 'walk_primary' || initKey === 'walk_relaxed') {
        const dur = entryAction.getClip().duration;
        if (dur > 0.05) {
          entryAction.time = ((params.gaitPhase / (Math.PI * 2)) % 1) * dur;
        }
      }
      slot.activeKey = initKey;
      slot.actionHoldSec = 0;
      slot.root.visible = true;
    }

    const slot = this.slots[slotIdx];
    this.activeMark.add(params.agentId);
    slot.actionHoldSec += params.dt;
    const desiredKey = computeActionKey(slot.activeKey, slot.actionHoldSec);

    slot.root.position.copy(params.position);
    slot.root.rotation.y = params.yaw;
    slot.root.scale.setScalar(params.heightScale);

    // 仅 26m 内开启实时阴影投射，中距骨骼模型免阴影通道以稳保 50+ FPS
    const wantShadow = params.distSq <= NearSkeletalNpcPool.SHADOW_CUTOFF_SQ;
    if (wantShadow !== slot.castsShadow) {
      slot.castsShadow = wantShadow;
      for (const m of slot.meshes) {
        m.castShadow = wantShadow;
      }
    }

    if (desiredKey !== slot.activeKey) {
      const prevAction = slot.actions[slot.activeKey];
      const nextAction = slot.actions[desiredKey];
      nextAction.reset().setEffectiveWeight(1).crossFadeFrom(prevAction, 0.24, false).play();
      slot.activeKey = desiredKey;
      slot.actionHoldSec = 0;
    }

    if (desiredKey === 'walk_primary' || desiredKey === 'walk_relaxed') {
      const action = slot.actions[desiredKey];
      const clipDur = Math.max(0.2, action.getClip().duration);
      const strideM =
        desiredKey === 'walk_primary' ? slot.strideMeters.primary : slot.strideMeters.relaxed;
      const naturalSpeedMs = (strideM * params.heightScale) / clipDur;
      action.setEffectiveTimeScale(
        THREE.MathUtils.clamp(params.speedMs / Math.max(0.35, naturalSpeedMs), 0.55, 1.48),
      );
    } else {
      slot.actions[desiredKey].setEffectiveTimeScale(1.0);
    }

    slot.mixer.update(params.dt);
    return true;
  }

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
      slot.innerMat?.dispose();
      slot.pantsMat?.dispose();
      slot.hairMat?.dispose();
    }
    this.slots.length = 0;
    this.agentToSlot.clear();
    for (const tex of this.sharedTextures) {
      tex.dispose();
    }
    this.sharedTextures.length = 0;
  }

  private loadFabricSet(prefix: string, repeatScale: number): FabricMapSet {
    const loader = new THREE.TextureLoader();
    const configure = (url: string, isColor: boolean): THREE.Texture => {
      const tex = loader.load(url);
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(repeatScale, repeatScale);
      tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.anisotropy = 4;
      this.sharedTextures.push(tex);
      return tex;
    };

    return {
      albedo: configure(`/textures/${prefix}_albedo.jpg`, true),
      normal: configure(`/textures/${prefix}_normal.jpg`, false),
    };
  }

  private allocateGenderSlots(
    scene: THREE.Scene,
    gender: PedestrianGender,
    sourceScene: THREE.Object3D,
    animations: THREE.AnimationClip[],
    clipNames: Record<ActionKey, string>,
    strideMeters: { primary: number; relaxed: number },
    coatFabric: FabricMapSet,
    denimFabric: FabricMapSet,
  ): void {
    const clips: Record<ActionKey, THREE.AnimationClip> = {
      idle_wait: this.requireClip(animations, clipNames.idle_wait, gender),
      walk_primary: this.requireClip(animations, clipNames.walk_primary, gender),
      walk_relaxed: this.requireClip(animations, clipNames.walk_relaxed, gender),
      idle_phone: this.requireClip(animations, clipNames.idle_phone, gender),
    };

    for (let i = 0; i < NearSkeletalNpcPool.SLOTS_PER_GENDER; i += 1) {
      const cloned = SkeletonUtils.clone(sourceScene);
      cloned.visible = false;

      const meshes: THREE.Mesh[] = [];
      let jacketMat: THREE.MeshStandardMaterial | null = null;
      let innerMat: THREE.MeshStandardMaterial | null = null;
      let pantsMat: THREE.MeshStandardMaterial | null = null;
      let hairMat: THREE.MeshStandardMaterial | null = null;

      cloned.traverse((node) => {
        if (!(node instanceof THREE.Mesh)) {
          return;
        }
        node.castShadow = true;
        node.receiveShadow = false;
        meshes.push(node);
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
            copy.map = coatFabric.albedo;
            copy.normalMap = coatFabric.normal;
            copy.normalScale.set(0.45, 0.45);
            copy.roughness = 0.85;
            copy.metalness = 0.02;
            copy.needsUpdate = true;
            jacketMat = copy;
            return copy;
          }
          if (m.name === 'Mat_NPC_Pants') {
            const copy = m.clone();
            copy.map = denimFabric.albedo;
            copy.normalMap = denimFabric.normal;
            copy.normalScale.set(0.55, 0.55);
            copy.roughness = 0.88;
            copy.metalness = 0.02;
            copy.needsUpdate = true;
            pantsMat = copy;
            return copy;
          }
          if (m.name === 'Mat_NPC_InnerShirt') {
            const copy = m.clone();
            innerMat = copy;
            return copy;
          }
          if (m.name === 'Mat_NPC_Hair') {
            const copy = m.clone();
            hairMat = copy;
            return copy;
          }
          return m;
        });
        node.material = Array.isArray(node.material) ? nextMats : nextMats[0];
      });

      const mixer = new THREE.AnimationMixer(cloned);
      const actions: Record<ActionKey, THREE.AnimationAction> = {
        idle_wait: mixer.clipAction(clips.idle_wait),
        walk_primary: mixer.clipAction(clips.walk_primary),
        walk_relaxed: mixer.clipAction(clips.walk_relaxed),
        idle_phone: mixer.clipAction(clips.idle_phone),
      };
      for (const act of Object.values(actions)) {
        act.setLoop(THREE.LoopRepeat, Infinity);
      }
      actions.walk_primary.reset().setEffectiveWeight(1).play();

      scene.add(cloned);
      this.slots.push({
        gender,
        root: cloned,
        meshes,
        castsShadow: true,
        mixer,
        actions,
        strideMeters,
        activeKey: 'walk_primary',
        actionHoldSec: 0,
        jacketMat,
        innerMat,
        pantsMat,
        hairMat,
        assignedAgentId: -1,
      });
    }
  }

  private requireClip(
    animations: THREE.AnimationClip[],
    clipName: string,
    gender: PedestrianGender,
  ): THREE.AnimationClip {
    const found = THREE.AnimationClip.findByName(animations, clipName);
    if (!found) {
      throw new Error(`现代 ${gender} 骨骼 NPC GLB 缺少必需的动画轨道: ${clipName}`);
    }
    return found;
  }
}
