import * as THREE from 'three';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { CharacterAnimator } from '@/engine/entities/character/CharacterAnimator';
import type {
  CharacterAnimState,
  CharacterSyncPayload,
} from '@/engine/entities/character/CharacterTypes';

/**
 * 承载 Blender 5.1 导出的高质感第三人称山城探险主角骨骼网格与四态动画控制器
 */
export class HeroCharacterActor {
  public readonly root = new THREE.Group();
  private animator: CharacterAnimator | null = null;

  /** Rapier 角色胶囊半高(0.55) + 半径(0.35) = 0.90m，使角色鞋底精准贴合石阶与坡道路面 */
  private static readonly FOOT_GROUND_OFFSET_Y = -0.9;

  public async load(scene: THREE.Scene, assetLoader: AssetLoader): Promise<void> {
    const gltf = await assetLoader.loadModelGlb('/models/hero_explorer.glb');
    const modelRoot = gltf.scene;
    modelRoot.position.y = HeroCharacterActor.FOOT_GROUND_OFFSET_Y;

    modelRoot.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      node.castShadow = true;
      node.receiveShadow = true;
      // 蒙皮网格包围盒随骨骼实时变形，禁用静态视锥裁剪以避免奔跑腾空时边缘闪烁
      if (node instanceof THREE.SkinnedMesh) {
        node.frustumCulled = false;
      }
    });

    this.animator = new CharacterAnimator(modelRoot, gltf.animations);
    this.root.add(modelRoot);
    scene.add(this.root);
  }

  public update(payload: CharacterSyncPayload): void {
    this.root.visible = payload.visible;
    this.root.position.copy(payload.position);
    this.root.rotation.y = payload.yaw;

    if (this.animator && payload.visible) {
      this.animator.update(
        payload.dt,
        payload.speedKmh,
        payload.isGrounded,
        payload.isJumpingUp,
        payload.sprinting,
      );
    }
  }

  public drainFootstepEvents(out: FootstepEventKind[]): number {
    if (!this.animator || !this.root.visible) {
      out.length = 0;
      return 0;
    }
    return this.animator.drainFootstepEvents(out);
  }

  public getAnimState(): CharacterAnimState {
    return this.animator ? this.animator.getState() : 'Idle';
  }

  public dispose(): void {
    this.animator?.dispose();
  }
}
