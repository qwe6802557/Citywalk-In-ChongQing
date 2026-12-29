import * as THREE from 'three';

/**
 * 3D 实景终点信标引导（仅保留远景柔和天际光柱与终点光环，路面导航路线由左下角 3D 雷达承载）
 */
export class GpsBeaconGuide {
  private readonly root = new THREE.Group();
  private readonly beaconGroup = new THREE.Group();
  private readonly beaconBeam: THREE.Mesh;
  private readonly beaconCore: THREE.Mesh;
  private readonly beaconRing: THREE.Mesh;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private active = false;

  constructor(scene: THREE.Scene) {
    const beamGeom = new THREE.CylinderGeometry(1.4, 3.6, 240, 18, 1, true);
    beamGeom.translate(0, 120, 0);
    const beamMat = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
      fog: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.beaconBeam = new THREE.Mesh(beamGeom, beamMat);

    const coreGeom = new THREE.CylinderGeometry(0.28, 0.55, 240, 12, 1, true);
    coreGeom.translate(0, 120, 0);
    const coreMat = new THREE.MeshBasicMaterial({
      color: '#bae6fd',
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
      fog: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.beaconCore = new THREE.Mesh(coreGeom, coreMat);

    const ringGeom = new THREE.RingGeometry(2.4, 3.3, 32);
    ringGeom.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#7dd3fc',
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.beaconRing = new THREE.Mesh(ringGeom, ringMat);
    this.beaconRing.position.y = 0.22;

    this.beaconGroup.add(this.beaconBeam, this.beaconCore, this.beaconRing);

    this.root.add(this.beaconGroup);
    this.root.visible = false;
    scene.add(this.root);

    this.disposables.push(
      beamGeom,
      beamMat,
      coreGeom,
      coreMat,
      ringGeom,
      ringMat,
    );
  }

  /** 同步当前雷达导航终点位置，并驱动温和呼吸光环动画 */
  public update(
    elapsedSeconds: number,
    target: { x: number; y: number; z: number } | null,
  ): void {
    if (!target) {
      if (this.active) {
        this.active = false;
        this.root.visible = false;
      }
      return;
    }

    this.active = true;
    this.root.visible = true;
    this.beaconGroup.position.set(target.x, target.y, target.z);

    const pulse = 1 + Math.sin(elapsedSeconds * 3.2) * 0.16;
    this.beaconRing.scale.set(pulse, pulse, 1);
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }
}
