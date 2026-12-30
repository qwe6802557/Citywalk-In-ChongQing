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
  private readonly skyHaloRing: THREE.Mesh;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private active = false;

  constructor(scene: THREE.Scene) {
    // 兼顾 2.8km 跨半岛远景辨识度与垂直柔和消隐的 480m 冰青色天际光柱与高空信标光环
    const applyVerticalFade = (
      geo: THREE.CylinderGeometry,
      height: number,
      r: number,
      g: number,
      b: number,
    ): void => {
      const pos = geo.getAttribute('position');
      const cols = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i += 1) {
        const t = THREE.MathUtils.clamp(pos.getY(i) / height, 0, 1);
        const fade = Math.pow(1 - t, 1.15) * Math.min(1, t * 9.0 + 0.22);
        cols[i * 3] = r * fade;
        cols[i * 3 + 1] = g * fade;
        cols[i * 3 + 2] = b * fade;
      }
      geo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    };

    const beamHeight = 480;
    const beamGeom = new THREE.CylinderGeometry(6.0, 12.0, beamHeight, 20, 14, true);
    beamGeom.translate(0, beamHeight * 0.5, 0);
    applyVerticalFade(beamGeom, beamHeight, 0.22, 0.78, 1.0);
    const beamMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      vertexColors: true,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
      fog: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.beaconBeam = new THREE.Mesh(beamGeom, beamMat);
    this.beaconBeam.frustumCulled = false;
    this.beaconBeam.renderOrder = 6;

    const coreGeom = new THREE.CylinderGeometry(2.2, 3.8, beamHeight, 14, 14, true);
    coreGeom.translate(0, beamHeight * 0.5, 0);
    applyVerticalFade(coreGeom, beamHeight, 0.86, 0.96, 1.0);
    const coreMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      fog: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.beaconCore = new THREE.Mesh(coreGeom, coreMat);
    this.beaconCore.frustumCulled = false;
    this.beaconCore.renderOrder = 7;

    const ringGeom = new THREE.RingGeometry(2.8, 4.2, 36);
    ringGeom.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#7dd3fc',
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      fog: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.beaconRing = new THREE.Mesh(ringGeom, ringMat);
    this.beaconRing.position.y = 0.24;

    const haloGeom = new THREE.RingGeometry(11.0, 15.5, 36);
    haloGeom.rotateX(-Math.PI / 2);
    const haloMat = new THREE.MeshBasicMaterial({
      color: '#7dd3fc',
      transparent: true,
      opacity: 0.68,
      depthWrite: false,
      fog: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.skyHaloRing = new THREE.Mesh(haloGeom, haloMat);
    this.skyHaloRing.position.y = 95;
    this.skyHaloRing.frustumCulled = false;
    this.skyHaloRing.renderOrder = 7;

    this.beaconGroup.add(this.beaconBeam, this.beaconCore, this.beaconRing, this.skyHaloRing);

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
      haloGeom,
      haloMat,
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
    const haloPulse = 1 + Math.sin(elapsedSeconds * 2.2) * 0.12;
    this.skyHaloRing.scale.set(haloPulse, haloPulse, 1);
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }
}
