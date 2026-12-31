import * as THREE from 'three';
import type { FootstepEventKind } from '@/engine/audio/FootstepAudioSynth';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { createContactShadowDecal } from '@/engine/entities/ContactShadowDecal';
import { CharacterAnimator } from '@/engine/entities/character/CharacterAnimator';
import type {
  CharacterAnimState,
  CharacterSyncPayload,
} from '@/engine/entities/character/CharacterTypes';
import type { LightingPreset } from '@/game/types';
import { loadRainUmbrellaGeometry } from '@/engine/pedestrians/PedestrianGeometries';

/**
 * 承载 Blender 5.1 导出的高质感第三人称山城探险主角骨骼网格与四态动画控制器
 */
export class HeroCharacterActor {
  public readonly root = new THREE.Group();
  private modelRoot: THREE.Object3D | null = null;
  private animator: CharacterAnimator | null = null;
  private contactShadow: THREE.Mesh | null = null;
  private umbrellaMesh: THREE.Mesh | null = null;
  private rightUpperArmBone: THREE.Object3D | null = null;
  private rightLowerArmBone: THREE.Object3D | null = null;
  private rightHandBone: THREE.Object3D | null = null;
  private readonly handPosScratch = new THREE.Vector3();
  private readonly upAxis = new THREE.Vector3(0, 1, 0);
  private readonly localGroundNormal = new THREE.Vector3(0, 1, 0);
  private umbrellaDisposables: Array<{ dispose: () => void }> = [];
  private shadowProxyDisposables: Array<{ dispose: () => void }> = [];
  private umbrellaOpenFactor = 0;

  /** Rapier 角色胶囊半高(0.55) + 半径(0.35) = 0.90m，使角色鞋底精准贴合石阶与坡道路面 */
  private static readonly FOOT_GROUND_OFFSET_Y = -0.9;

  public async load(scene: THREE.Scene, assetLoader: AssetLoader): Promise<void> {
    const [gltf, umbrellaGeo] = await Promise.all([
      assetLoader.loadModelGlb('/models/hero_explorer.glb'),
      loadRainUmbrellaGeometry(assetLoader),
    ]);
    const modelRoot = gltf.scene;
    this.modelRoot = modelRoot;
    modelRoot.position.y = HeroCharacterActor.FOOT_GROUND_OFFSET_Y;

    modelRoot.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      // WebGPU 阴影覆盖通道下 SkinnedMesh 不输出深度，由下方挂载于真实动画骨骼上的刚体代理网格投射 1:1 同步方向影
      node.castShadow = false;
      node.receiveShadow = true;
      // 柔和增强角色织物夜间环境反射与暖调背光补光，避免在暮色街区发丝与帽衫缩成死黑剪影
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const hsl = { h: 0, s: 0, l: 0 };
      for (const m of mats) {
        if (m instanceof THREE.MeshStandardMaterial) {
          m.envMapIntensity = Math.max(m.envMapIntensity, 1.85);
          m.color.getHSL(hsl);
          if (hsl.l < 0.22) {
            m.color.setHSL(hsl.h, hsl.s, 0.22);
          }
          m.emissive.set('#5a4b40');
          m.emissiveIntensity = 0.3;
        }
      }
      // 蒙皮网格包围盒随骨骼实时变形，禁用静态视锥裁剪以避免奔跑腾空时边缘闪烁
      if (node instanceof THREE.SkinnedMesh) {
        node.frustumCulled = false;
      }
    });

    // 紧凑贴合鞋底的脚底环境光遮蔽（0.72m），随坡度法线倾转杜绝山城陡坡浮空或宽大双影光斑
    this.contactShadow = createContactShadowDecal(0.86, 0.86, 0.84);
    this.contactShadow.position.y = HeroCharacterActor.FOOT_GROUND_OFFSET_Y + 0.028;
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
    // 为雨伞补全深金属伞骨长柄与握把，连接伞面至角色右手防悬空观感
    const shaftGeo = new THREE.CylinderGeometry(0.011, 0.011, 0.66, 8);
    const shaftMat = new THREE.MeshStandardMaterial({
      color: '#1f2937',
      roughness: 0.42,
      metalness: 0.68,
    });
    const shaftMesh = new THREE.Mesh(shaftGeo, shaftMat);
    shaftMesh.position.y = -0.33;
    const gripGeo = new THREE.CylinderGeometry(0.017, 0.017, 0.12, 8);
    const gripMat = new THREE.MeshStandardMaterial({
      color: '#3f2c1f',
      roughness: 0.72,
      metalness: 0.1,
    });
    const gripMesh = new THREE.Mesh(gripGeo, gripMat);
    gripMesh.position.y = -0.66;
    this.umbrellaMesh.add(shaftMesh, gripMesh);
    this.umbrellaDisposables.push(shaftGeo, shaftMat, gripGeo, gripMat);
    this.umbrellaMesh.visible = false;
    this.root.add(this.umbrellaMesh);

    this.rightUpperArmBone = modelRoot.getObjectByName('RightUpperArm') ?? null;
    this.rightLowerArmBone = modelRoot.getObjectByName('RightLowerArm') ?? null;
    this.rightHandBone = modelRoot.getObjectByName('RightHand') ?? null;

    this.attachBoneShadowProxies(modelRoot);

    this.animator = new CharacterAnimator(modelRoot, gltf.animations);
    this.root.add(modelRoot);
    scene.add(this.root);
  }

  /** 将轻量“仅阴影代理”胶囊/球体直接挂接至主角真实动画骨骼，确保 WebGPU 下站立、奔跑与登梯均有 1:1 同步锐利方向影 */
  private attachBoneShadowProxies(modelRoot: THREE.Object3D): void {
    const proxyMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      shadowSide: THREE.DoubleSide,
    });
    this.shadowProxyDisposables.push(proxyMat);

    const bonePairs: Array<[string, string, number, number]> = [
      ['Hips', 'Spine', 0.12, 0.125],
      ['Spine', 'Chest', 0.13, 0.135],
      ['Chest', 'Neck', 0.135, 0.11],
      ['LeftUpperArm', 'LeftLowerArm', 0.044, 0.038],
      ['LeftLowerArm', 'LeftHand', 0.036, 0.03],
      ['RightUpperArm', 'RightLowerArm', 0.044, 0.038],
      ['RightLowerArm', 'RightHand', 0.036, 0.03],
      ['LeftUpperLeg', 'LeftLowerLeg', 0.066, 0.052],
      ['LeftLowerLeg', 'LeftFoot', 0.05, 0.042],
      ['RightUpperLeg', 'RightLowerLeg', 0.066, 0.052],
      ['RightLowerLeg', 'RightFoot', 0.05, 0.042],
    ];

    const yUp = new THREE.Vector3(0, 1, 0);
    const dir = new THREE.Vector3();

    for (const [parentName, childName, rTop, rBot] of bonePairs) {
      const parentBone = modelRoot.getObjectByName(parentName);
      const childBone = modelRoot.getObjectByName(childName);
      if (!parentBone || !childBone) {
        continue;
      }
      const len = childBone.position.length();
      if (len < 0.02) {
        continue;
      }
      const geo = new THREE.CylinderGeometry(rBot, rTop, len, 7);
      this.shadowProxyDisposables.push(geo);
      const mesh = new THREE.Mesh(geo, proxyMat);
      mesh.position.copy(childBone.position).multiplyScalar(0.5);
      dir.copy(childBone.position).normalize();
      mesh.quaternion.setFromUnitVectors(yUp, dir);
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      parentBone.add(mesh);
    }

    const headBone = modelRoot.getObjectByName('Head');
    if (headBone) {
      const headGeo = new THREE.SphereGeometry(0.105, 8, 8);
      this.shadowProxyDisposables.push(headGeo);
      const headProxy = new THREE.Mesh(headGeo, proxyMat);
      headProxy.position.set(0, 0.095, 0);
      headProxy.castShadow = true;
      headProxy.receiveShadow = false;
      headBone.add(headProxy);
    }
  }

  public update(payload: CharacterSyncPayload): void {
    this.root.visible = payload.visible;
    this.root.position.copy(payload.position);
    this.root.rotation.y = payload.yaw;
    if (this.modelRoot) {
      let slopeLift = 0;
      if (payload.isGrounded && payload.groundNormal && payload.groundNormal.y >= 0.6) {
        // 陡坡按坡度正切微量抬升鞋底净空（平地为 0），防止上坡前脚鞋尖陷入路面
        const ny = payload.groundNormal.y;
        const slopeSin = Math.sqrt(Math.max(0, 1 - ny * ny));
        slopeLift = Math.min(0.045, (slopeSin / ny) * 0.24);
      }
      this.modelRoot.position.y = HeroCharacterActor.FOOT_GROUND_OFFSET_Y + slopeLift;
    }
    if (this.contactShadow) {
      this.contactShadow.visible = payload.isGrounded;
      if (payload.groundNormal && payload.groundNormal.y >= 0.6) {
        // 将世界地面法线反旋 -yaw 至角色局部坐标系，使脚底接触阴影贴片精准贴合斜坡路面
        const cosY = Math.cos(payload.yaw);
        const sinY = Math.sin(payload.yaw);
        const nx = payload.groundNormal.x;
        const ny = payload.groundNormal.y;
        const nz = payload.groundNormal.z;
        this.localGroundNormal
          .set(nx * cosY - nz * sinY, ny, nx * sinY + nz * cosY)
          .normalize();
        this.contactShadow.quaternion.setFromUnitVectors(this.upAxis, this.localGroundNormal);
      } else {
        this.contactShadow.quaternion.identity();
      }
    }

    if (this.animator && payload.visible) {
      this.animator.update(
        payload.dt,
        payload.speedKmh,
        payload.isGrounded,
        payload.isJumpingUp,
        payload.sprinting,
      );
      // 撑伞时按绝对目标姿态覆盖右臂骨骼（外展右肘并前屈小臂），使背视与行进均清晰呈现青绿袖口稳握伞柄
      if (this.umbrellaOpenFactor > 0.02 && this.rightUpperArmBone && this.rightLowerArmBone) {
        const f = this.umbrellaOpenFactor;
        this.rightUpperArmBone.rotation.x = THREE.MathUtils.lerp(
          this.rightUpperArmBone.rotation.x,
          -0.82,
          f,
        );
        this.rightUpperArmBone.rotation.z = THREE.MathUtils.lerp(
          this.rightUpperArmBone.rotation.z,
          -0.68,
          f,
        );
        this.rightLowerArmBone.rotation.x = THREE.MathUtils.lerp(
          this.rightLowerArmBone.rotation.x,
          -1.18,
          f,
        );
        if (this.umbrellaMesh && this.rightHandBone) {
          this.root.updateMatrixWorld(true);
          this.rightHandBone.getWorldPosition(this.handPosScratch);
          this.root.worldToLocal(this.handPosScratch);
          this.umbrellaMesh.position.set(
            this.handPosScratch.x,
            this.handPosScratch.y + 0.64,
            this.handPosScratch.z,
          );
        }
      }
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

  /** 按昼夜时段调节脚底接触影强度：日间适度稳固背阴鞋底接地(0.42)，暮色(0.58)增强暗部贴地感 */
  public applyLightingPreset(preset: LightingPreset): void {
    if (!this.contactShadow) {
      return;
    }
    const mat = this.contactShadow.material;
    if (mat instanceof THREE.MeshBasicMaterial) {
      mat.opacity = preset === 'dusk' ? 0.58 : 0.42;
    }
  }

  /** 联动山城细雨强度平滑开合主角雨伞（转晴后迅速收伞避免晴空举伞） */
  public setRainState(rainIntensity: number, dt: number): void {
    const target = rainIntensity > 0.22 ? 1 : 0;
    const rate = target === 1 ? 6.0 : 9.0;
    this.umbrellaOpenFactor = THREE.MathUtils.lerp(
      this.umbrellaOpenFactor,
      target,
      1 - Math.exp(-rate * Math.max(0.001, dt)),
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
    this.modelRoot = null;
    this.animator?.dispose();
    if (this.contactShadow) {
      this.contactShadow.geometry.dispose();
      (this.contactShadow.material as THREE.Material).dispose();
      this.contactShadow = null;
    }
    if (this.umbrellaMesh) {
      this.umbrellaMesh.geometry.dispose();
      (this.umbrellaMesh.material as THREE.Material).dispose();
      for (const item of this.umbrellaDisposables) {
        item.dispose();
      }
      this.umbrellaDisposables.length = 0;
      this.umbrellaMesh = null;
    }
    for (const item of this.shadowProxyDisposables) {
      item.dispose();
    }
    this.shadowProxyDisposables.length = 0;
  }
}
