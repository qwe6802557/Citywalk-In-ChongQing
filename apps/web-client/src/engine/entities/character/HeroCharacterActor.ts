import * as THREE from 'three';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { createContactShadowDecal } from '@/engine/entities/ContactShadowDecal';
import { CharacterAnimator } from '@/engine/entities/character/CharacterAnimator';
import type {
  CharacterAnimState,
  CharacterSyncPayload,
} from '@/engine/entities/character/CharacterTypes';
import { loadRainUmbrellaGeometry } from '@/engine/pedestrians/PedestrianGeometries';

/**
 * 承载 Blender 5.1 导出的高质感第三人称山城探险主角骨骼网格与四态动画控制器
 */
export class HeroCharacterActor {
  public readonly root = new THREE.Group();
  private animator: CharacterAnimator | null = null;
  private contactShadow: THREE.Mesh | null = null;
  private umbrellaMesh: THREE.Mesh | null = null;
  private umbrellaOpenFactor = 0;

  /** Rapier 角色胶囊半高(0.55) + 半径(0.35) = 0.90m，使角色鞋底精准贴合石阶与坡道路面 */
  private static readonly FOOT_GROUND_OFFSET_Y = -0.9;

  public async load(scene: THREE.Scene, assetLoader: AssetLoader): Promise<void> {
    const [gltf, umbrellaGeo] = await Promise.all([
      assetLoader.loadModelGlb('/models/hero_explorer.glb'),
      loadRainUmbrellaGeometry(assetLoader),
    ]);
    const modelRoot = gltf.scene;
    modelRoot.position.y = HeroCharacterActor.FOOT_GROUND_OFFSET_Y;

    modelRoot.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      node.castShadow = true;
      node.receiveShadow = true;
      // 柔和增强角色织物夜间环境反射与微弱背光可见度，避免在暮色街区缩成死黑剪影
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      for (const m of mats) {
        if (m instanceof THREE.MeshStandardMaterial) {
          m.envMapIntensity = Math.max(m.envMapIntensity, 1.48);
          m.emissive.set('#1e2b3c');
          m.emissiveIntensity = 0.22;
        }
      }
      // 蒙皮网格包围盒随骨骼实时变形，禁用静态视锥裁剪以避免奔跑腾空时边缘闪烁
      if (node instanceof THREE.SkinnedMesh) {
        node.frustumCulled = false;
      }
    });

    this.contactShadow = createContactShadowDecal(1.25, 1.25, 0.72);
    this.contactShadow.position.y = HeroCharacterActor.FOOT_GROUND_OFFSET_Y + 0.035;
    this.root.add(this.contactShadow);

    // 主角细雨天专属雨伞（复用 Blender 84 面高精雨伞，细雨来袭平滑开合）
    const umbrellaMat = new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      roughness: 0.32,
      metalness: 0.08,
      vertexColors: true,
    });
    this.umbrellaMesh = new THREE.Mesh(umbrellaGeo, umbrellaMat);
    this.umbrellaMesh.name = 'Hero_Rain_Umbrella';
    this.umbrellaMesh.position.set(0.14, HeroCharacterActor.FOOT_GROUND_OFFSET_Y + 1.48, 0.04);
    this.umbrellaMesh.rotation.x = -0.08;
    this.umbrellaMesh.visible = false;
    this.root.add(this.umbrellaMesh);

    this.animator = new CharacterAnimator(modelRoot, gltf.animations);
    this.root.add(modelRoot);
    scene.add(this.root);
  }

  public update(payload: CharacterSyncPayload): void {
    this.root.visible = payload.visible;
    this.root.position.copy(payload.position);
    this.root.rotation.y = payload.yaw;
    if (this.contactShadow) {
      this.contactShadow.visible = payload.isGrounded;
    }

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

  /** 联动山城细雨强度平滑开合主角雨伞（步行且细雨可见） */
  public setRainState(rainIntensity: number, dt: number): void {
    const target = rainIntensity > 0.08 ? 1 : 0;
    this.umbrellaOpenFactor = THREE.MathUtils.lerp(
      this.umbrellaOpenFactor,
      target,
      1 - Math.exp(-5.0 * Math.max(0.001, dt)),
    );
    if (!this.umbrellaMesh) {
      return;
    }
    const show = this.root.visible && this.umbrellaOpenFactor > 0.04;
    this.umbrellaMesh.visible = show;
    if (show) {
      const s = this.umbrellaOpenFactor;
      this.umbrellaMesh.scale.set(s, s, s);
    }
  }

  public dispose(): void {
    this.animator?.dispose();
    if (this.contactShadow) {
      this.contactShadow.geometry.dispose();
      (this.contactShadow.material as THREE.Material).dispose();
      this.contactShadow = null;
    }
    if (this.umbrellaMesh) {
      this.umbrellaMesh.geometry.dispose();
      (this.umbrellaMesh.material as THREE.Material).dispose();
      this.umbrellaMesh = null;
    }
  }
}
