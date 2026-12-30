import * as THREE from 'three';
import type { RaceCheckpointPose } from '@/engine/gameplay/race/RaceCourseCatalog';

/**
 * 渝中极速限时挑战 3D 检查点光门渲染器（零每帧对象分配，固定复用 3 组立体光环）
 * - 当前检查点：耀眼琥珀金立体拱门环 + 地面脉冲光环 + 柔和冲天引导柱
 * - 下一检查点：半透明冰青色预告光环，辅助高速入弯提前预判走线
 */
export class RaceCheckpointRenderer {
  private readonly root = new THREE.Group();
  private readonly activeGate = new THREE.Group();
  private readonly nextGate = new THREE.Group();
  private readonly activeRingMesh: THREE.Mesh;
  private readonly activeBeamMesh: THREE.Mesh;
  private readonly activeGroundMesh: THREE.Mesh;
  private readonly nextRingMesh: THREE.Mesh;
  private readonly burstRingMesh: THREE.Mesh;
  private readonly burstMat: THREE.MeshBasicMaterial;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private burstProgress = 1;

  constructor(scene: THREE.Scene) {
    this.root.name = 'Race_Checkpoint_Gates';

    const gateRingGeo = new THREE.TorusGeometry(6.2, 0.34, 12, 36);
    const activeRingMat = new THREE.MeshBasicMaterial({
      color: '#fbbf24',
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.activeRingMesh = new THREE.Mesh(gateRingGeo, activeRingMat);
    this.activeRingMesh.position.y = 4.4;

    // 26m 高度柔和渐隐琥珀金光柱，高速冲刺临近光门时自然消融于顶部 HUD 之下不遮字
    const beamHeight = 26;
    const beamGeo = new THREE.CylinderGeometry(4.4, 6.2, beamHeight, 24, 12, true);
    beamGeo.translate(0, beamHeight * 0.5, 0);
    const beamPos = beamGeo.getAttribute('position');
    const beamColors = new Float32Array(beamPos.count * 3);
    for (let i = 0; i < beamPos.count; i += 1) {
      const t = THREE.MathUtils.clamp(beamPos.getY(i) / beamHeight, 0, 1);
      const fade = Math.pow(1 - t, 2.2) * Math.min(1, t * 8.0 + 0.14);
      beamColors[i * 3] = fade;
      beamColors[i * 3 + 1] = fade * 0.78;
      beamColors[i * 3 + 2] = fade * 0.22;
    }
    beamGeo.setAttribute('color', new THREE.BufferAttribute(beamColors, 3));
    const beamMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      vertexColors: true,
      transparent: true,
      opacity: 0.26,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.activeBeamMesh = new THREE.Mesh(beamGeo, beamMat);
    this.activeBeamMesh.renderOrder = 7;

    const groundGeo = new THREE.RingGeometry(4.8, 6.6, 36);
    groundGeo.rotateX(-Math.PI / 2);
    const groundMat = new THREE.MeshBasicMaterial({
      color: '#fde68a',
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.activeGroundMesh = new THREE.Mesh(groundGeo, groundMat);
    this.activeGroundMesh.position.y = 0.25;

    this.activeGate.add(this.activeRingMesh, this.activeBeamMesh, this.activeGroundMesh);

    const nextRingMat = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.56,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.nextRingMesh = new THREE.Mesh(gateRingGeo, nextRingMat);
    this.nextRingMesh.position.y = 4.4;
    this.nextGate.add(this.nextRingMesh);

    this.burstMat = new THREE.MeshBasicMaterial({
      color: '#fef08a',
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.burstRingMesh = new THREE.Mesh(groundGeo, this.burstMat);
    this.burstRingMesh.visible = false;

    this.root.add(this.activeGate, this.nextGate, this.burstRingMesh);
    this.root.visible = false;
    scene.add(this.root);

    this.disposables.push(
      gateRingGeo,
      activeRingMat,
      beamGeo,
      beamMat,
      groundGeo,
      groundMat,
      nextRingMat,
      this.burstMat,
    );
  }

  /** 在冲过检查点瞬间于原位触发光环爆发扩张特效 */
  public triggerPassBurst(pose: RaceCheckpointPose): void {
    this.burstProgress = 0;
    this.burstRingMesh.position.set(pose.x, pose.y + 0.45, pose.z);
    this.burstRingMesh.scale.set(1, 1, 1);
    this.burstRingMesh.visible = true;
    this.burstMat.opacity = 0.92;
  }

  public update(
    dt: number,
    elapsedSeconds: number,
    currentCp: RaceCheckpointPose | null,
    nextCp: RaceCheckpointPose | null,
  ): void {
    const visible = currentCp !== null || this.burstProgress < 1;
    this.root.visible = visible;
    if (!visible) {
      return;
    }

    if (currentCp) {
      this.activeGate.visible = true;
      this.activeGate.position.set(currentCp.x, currentCp.y, currentCp.z);
      this.activeGate.rotation.y = currentCp.yaw;
      const pulse = 1 + Math.sin(elapsedSeconds * 5.2) * 0.08;
      this.activeGroundMesh.scale.set(pulse, pulse, 1);
      this.activeRingMesh.rotation.z = elapsedSeconds * 0.65;
    } else {
      this.activeGate.visible = false;
    }

    if (nextCp) {
      this.nextGate.visible = true;
      this.nextGate.position.set(nextCp.x, nextCp.y, nextCp.z);
      this.nextGate.rotation.y = nextCp.yaw;
    } else {
      this.nextGate.visible = false;
    }

    if (this.burstProgress < 1) {
      this.burstProgress = Math.min(1, this.burstProgress + dt * 2.4);
      const scale = 1 + this.burstProgress * 2.8;
      this.burstRingMesh.scale.set(scale, scale, 1);
      this.burstMat.opacity = (1 - this.burstProgress) * 0.9;
      if (this.burstProgress >= 1) {
        this.burstRingMesh.visible = false;
      }
    }
  }

  public dispose(): void {
    this.root.removeFromParent();
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }
}
