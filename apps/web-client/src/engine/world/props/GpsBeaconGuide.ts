import * as THREE from 'three';

/**
 * 3D 实景战术 GPS 引导系统（240m 穿透雾效终点天际光柱 + 贴地路面青蓝引导丝带）
 * 引导丝带严格贴合路面（y + 0.14m）从车底与脚底平稳穿过，杜绝穿插车身后备箱与角色双腿
 */
export class GpsBeaconGuide {
  private readonly root = new THREE.Group();
  private readonly beaconGroup = new THREE.Group();
  private readonly beaconBeam: THREE.Mesh;
  private readonly beaconCore: THREE.Mesh;
  private readonly beaconRing: THREE.Mesh;
  private readonly routeRibbon: THREE.Mesh;
  private readonly ribbonPositions: Float32Array;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private lastSignature = '';
  private active = false;

  private static readonly MAX_SEGMENTS = 240;
  private static readonly RIBBON_HALF_WIDTH = 0.24;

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

    // 贴地平铺青蓝路径丝带（每段 2 个三角形 = 6 顶点）
    this.ribbonPositions = new Float32Array(GpsBeaconGuide.MAX_SEGMENTS * 6 * 3);
    const ribbonGeom = new THREE.BufferGeometry();
    ribbonGeom.setAttribute('position', new THREE.BufferAttribute(this.ribbonPositions, 3));
    ribbonGeom.setDrawRange(0, 0);
    const ribbonMat = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    this.routeRibbon = new THREE.Mesh(ribbonGeom, ribbonMat);
    this.routeRibbon.frustumCulled = false;
    this.routeRibbon.renderOrder = 2;

    this.root.add(this.beaconGroup, this.routeRibbon);
    this.root.visible = false;
    scene.add(this.root);

    this.disposables.push(
      beamGeom,
      beamMat,
      coreGeom,
      coreMat,
      ringGeom,
      ringMat,
      ribbonGeom,
      ribbonMat,
    );
  }

  /** 同步当前雷达三维导航路径与终点位置，并驱动温和呼吸光环动画 */
  public update(
    elapsedSeconds: number,
    target: { x: number; y: number; z: number } | null,
    path: ReadonlyArray<[number, number, number]>,
  ): void {
    if (!target) {
      if (this.active) {
        this.active = false;
        this.root.visible = false;
        this.lastSignature = '';
      }
      return;
    }

    this.active = true;
    this.root.visible = true;
    this.beaconGroup.position.set(target.x, target.y, target.z);

    const pulse = 1 + Math.sin(elapsedSeconds * 3.2) * 0.16;
    this.beaconRing.scale.set(pulse, pulse, 1);

    const first = path[0];
    const last = path[path.length - 1];
    const sig = `${target.x.toFixed(1)},${target.z.toFixed(1)},${path.length},${first?.[0].toFixed(0) ?? ''},${last?.[0].toFixed(0) ?? ''}`;
    if (sig !== this.lastSignature) {
      this.lastSignature = sig;
      const segCount = Math.min(Math.max(0, path.length - 1), GpsBeaconGuide.MAX_SEGMENTS);
      const hw = GpsBeaconGuide.RIBBON_HALF_WIDTH;
      let cursor = 0;

      for (let i = 0; i < segCount; i += 1) {
        const a = path[i];
        const b = path[i + 1];
        const dx = b[0] - a[0];
        const dz = b[2] - a[2];
        const hLen = Math.hypot(dx, dz);
        if (hLen < 0.25) {
          continue;
        }
        const rx = (-dz / hLen) * hw;
        const rz = (dx / hLen) * hw;
        const ay = a[1] + 0.14;
        const by = b[1] + 0.14;

        const aLx = a[0] - rx;
        const aLz = a[2] - rz;
        const aRx = a[0] + rx;
        const aRz = a[2] + rz;
        const bLx = b[0] - rx;
        const bLz = b[2] - rz;
        const bRx = b[0] + rx;
        const bRz = b[2] + rz;

        this.ribbonPositions[cursor++] = aLx;
        this.ribbonPositions[cursor++] = ay;
        this.ribbonPositions[cursor++] = aLz;
        this.ribbonPositions[cursor++] = aRx;
        this.ribbonPositions[cursor++] = ay;
        this.ribbonPositions[cursor++] = aRz;
        this.ribbonPositions[cursor++] = bRx;
        this.ribbonPositions[cursor++] = by;
        this.ribbonPositions[cursor++] = bRz;

        this.ribbonPositions[cursor++] = aLx;
        this.ribbonPositions[cursor++] = ay;
        this.ribbonPositions[cursor++] = aLz;
        this.ribbonPositions[cursor++] = bRx;
        this.ribbonPositions[cursor++] = by;
        this.ribbonPositions[cursor++] = bRz;
        this.ribbonPositions[cursor++] = bLx;
        this.ribbonPositions[cursor++] = by;
        this.ribbonPositions[cursor++] = bLz;
      }

      const posAttr = this.routeRibbon.geometry.getAttribute('position') as THREE.BufferAttribute;
      posAttr.needsUpdate = true;
      this.routeRibbon.geometry.setDrawRange(0, cursor / 3);
    }
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }
}
