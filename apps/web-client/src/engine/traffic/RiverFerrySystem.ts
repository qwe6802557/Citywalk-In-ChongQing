import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { TransitRideView } from '@/engine/traffic/TransitSystem';
import type { LightingPreset } from '@/game/types';

interface FerryRouteSpec {
  id: string;
  name: string;
  cruiseSpeedMs: number;
  initialProgress: number;
  initialDirection: 1 | -1;
  pts: Array<[number, number]>;
}

interface ActiveFerry {
  spec: FerryRouteSpec;
  curve: THREE.CatmullRomCurve3;
  totalLength: number;
  progress: number;
  direction: 1 | -1;
  group: THREE.Group;
  hullPivot: THREE.Group;
  wakeMesh: THREE.Mesh;
  position: THREE.Vector3;
  forward: THREE.Vector3;
  phaseOffset: number;
}

/**
 * 重庆两江游船与轮渡动态航行系统
 * - 在嘉陵江深水主航道（洪崖洞 ⇄ 千厮门大桥主跨 ⇄ 江北嘴 ⇄ 朝天门）与长江主航道（东水门 ⇄ 长江索道下方）运行 4 艘仿古鎏金画舫渡轮
 * - 具备自然波浪浮力横纵摇、船尾 V 形白色尾迹泡沫带、昼夜灯火切换及实时汽笛空间声源坐标联动
 * - 支持接入 [T] 键无缝登船体验嘉陵江夜游观景视角
 */
export class RiverFerrySystem {
  private readonly root = new THREE.Group();
  private readonly ferries: ActiveFerry[] = [];
  private readonly warmGlowMats: THREE.MeshStandardMaterial[] = [];
  private readonly goldRibbonMats: THREE.MeshStandardMaterial[] = [];
  private readonly wakeMats: THREE.MeshBasicMaterial[] = [];

  private readonly tempPos = new THREE.Vector3();
  private readonly tempTan = new THREE.Vector3();
  private readonly ridePos = new THREE.Vector3();
  private readonly rideFwd = new THREE.Vector3();
  private waterY = -3.0;
  private elapsedSeconds = 0;

  private static readonly ROUTES: readonly FerryRouteSpec[] = [
    {
      id: 'ferry_jialing_1',
      name: '两江小渡 · 洪崖洞夜游号',
      cruiseSpeedMs: 6.2,
      initialProgress: 0.36,
      initialDirection: 1,
      pts: [
        [-710, -515],
        [-470, -545],
        [-255, -595],
        [-95, -598],
        [85, -612],
        [265, -672],
        [415, -755],
      ],
    },
    {
      id: 'ferry_jialing_2',
      name: '两江游船 · 朝天门明珠号',
      cruiseSpeedMs: 5.4,
      initialProgress: 0.78,
      initialDirection: -1,
      pts: [
        [-690, -565],
        [-455, -585],
        [-245, -628],
        [-80, -630],
        [105, -645],
        [285, -700],
        [435, -775],
      ],
    },
    {
      id: 'ferry_yangtze_1',
      name: '两江游船 · 东水门古渡号',
      cruiseSpeedMs: 5.8,
      initialProgress: 0.34,
      initialDirection: 1,
      pts: [
        [850, 225],
        [798, 358],
        [735, 495],
        [655, 645],
        [565, 785],
      ],
    },
    {
      id: 'ferry_yangtze_2',
      name: '两江游船 · 长嘉汇星光号',
      cruiseSpeedMs: 5.2,
      initialProgress: 0.76,
      initialDirection: -1,
      pts: [
        [825, 255],
        [772, 385],
        [705, 520],
        [628, 668],
        [538, 800],
      ],
    },
  ];

  public async load(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
    waterY: number,
    initialPreset: LightingPreset,
  ): Promise<void> {
    this.waterY = waterY;
    this.root.name = 'Liangjiang_Ferry_System';

    const gltf = await assetLoader.loadModelGlb('/models/liangjiang_ferry.glb');
    const hullTpl = gltf.scene.getObjectByName('Ferry_Hull');
    if (!hullTpl) {
      throw new Error('两江渡轮 GLB 缺少 Ferry_Hull 节点');
    }

    const wakeTex = this.buildWakeTexture();

    for (let i = 0; i < RiverFerrySystem.ROUTES.length; i += 1) {
      const spec = RiverFerrySystem.ROUTES[i];
      const curvePts = spec.pts.map(([x, z]) => new THREE.Vector3(x, this.waterY, z));
      const curve = new THREE.CatmullRomCurve3(curvePts, false, 'catmullrom', 0.35);
      const totalLength = curve.getLength();

      const group = new THREE.Group();
      const hullPivot = new THREE.Group();
      const hullClone = this.cloneHullWithTrackedMaterials(hullTpl);
      hullPivot.add(hullClone);
      group.add(hullPivot);

      // 船尾 V 形白色泡沫尾迹贴水面平铺（船头朝 +Z，尾迹向 -Z 延伸 28m）
      const wakeGeo = new THREE.PlaneGeometry(11.5, 28.0);
      wakeGeo.rotateX(-Math.PI * 0.5);
      wakeGeo.translate(0, 0.16, -18.5);
      const wakeMat = new THREE.MeshBasicMaterial({
        map: wakeTex,
        transparent: true,
        opacity: 0.48,
        depthWrite: false,
      });
      this.wakeMats.push(wakeMat);
      const wakeMesh = new THREE.Mesh(wakeGeo, wakeMat);
      wakeMesh.renderOrder = 3;
      group.add(wakeMesh);

      this.root.add(group);

      const ferry: ActiveFerry = {
        spec,
        curve,
        totalLength,
        progress: spec.initialProgress,
        direction: spec.initialDirection,
        group,
        hullPivot,
        wakeMesh,
        position: new THREE.Vector3(),
        forward: new THREE.Vector3(),
        phaseOffset: i * 1.73,
      };
      this.ferries.push(ferry);
      this.syncFerryPose(ferry);
    }

    this.applyLightingPreset(initialPreset);
    scene.add(this.root);
  }

  public update(dt: number): void {
    this.elapsedSeconds += dt;
    for (const f of this.ferries) {
      const deltaT = (f.spec.cruiseSpeedMs * dt) / Math.max(1, f.totalLength);
      f.progress += f.direction * deltaT;
      if (f.progress >= 0.98) {
        f.progress = 0.98;
        f.direction = -1;
      } else if (f.progress <= 0.02) {
        f.progress = 0.02;
        f.direction = 1;
      }
      this.syncFerryPose(f);
    }
  }

  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    for (const m of this.warmGlowMats) {
      m.emissiveIntensity = isDusk ? 1.65 : 0.12;
      m.color.set(isDusk ? '#fce4a6' : '#334155');
    }
    for (const m of this.goldRibbonMats) {
      m.emissiveIntensity = isDusk ? 1.25 : 0.05;
    }
    for (const m of this.wakeMats) {
      m.opacity = isDusk ? 0.34 : 0.52;
    }
  }

  /** 提供 [T] 键无缝切换的嘉陵江夜游观光渡轮侧后方伴飞视角（完整展示 26m 鎏金画舫与两岸天际线） */
  public getRideView(): TransitRideView | null {
    const f = this.ferries[0];
    if (!f) {
      return null;
    }
    this.rideFwd.copy(f.forward);
    const sideX = -this.rideFwd.z;
    const sideZ = this.rideFwd.x;
    this.ridePos
      .copy(f.position)
      .addScaledVector(this.rideFwd, -24.5);
    this.ridePos.x += sideX * 12.5;
    this.ridePos.z += sideZ * 12.5;
    this.ridePos.y = this.waterY + 11.8;

    return {
      lineId: f.spec.id,
      lineName: f.spec.name,
      statusText: '嘉陵江两江交汇巡航中',
      position: this.ridePos,
      forward: this.rideFwd,
      speedKmh: f.spec.cruiseSpeedMs * 3.6,
    };
  }

  /** 获取距听者最近渡轮的实时三维位置，供两江渡轮汽笛空间音效精准定位 */
  public getNearestFerryPosition(focusPos: THREE.Vector3): THREE.Vector3 | null {
    let best: THREE.Vector3 | null = null;
    let bestDistSq = Infinity;
    for (const f of this.ferries) {
      const dSq = f.position.distanceToSquared(focusPos);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = f.position;
      }
    }
    return best;
  }

  public dispose(): void {
    this.root.traverse((node) => {
      if (node instanceof THREE.Mesh) {
        node.geometry.dispose();
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for (const m of mats) {
          m.dispose();
        }
      }
    });
    this.root.removeFromParent();
  }

  private syncFerryPose(f: ActiveFerry): void {
    f.curve.getPointAt(f.progress, this.tempPos);
    f.curve.getTangentAt(f.progress, this.tempTan);
    if (f.direction === -1) {
      this.tempTan.negate();
    }
    this.tempTan.y = 0;
    this.tempTan.normalize();

    const bobY = Math.sin(this.elapsedSeconds * 1.15 + f.phaseOffset) * 0.14;
    const roll = Math.sin(this.elapsedSeconds * 0.92 + f.phaseOffset) * 0.024;
    const pitch = Math.cos(this.elapsedSeconds * 1.28 + f.phaseOffset) * 0.015;

    f.position.set(this.tempPos.x, this.waterY + bobY, this.tempPos.z);
    f.forward.copy(this.tempTan);

    const yaw = Math.atan2(this.tempTan.x, this.tempTan.z);
    f.group.position.copy(f.position);
    f.group.rotation.set(0, yaw, 0);
    f.hullPivot.rotation.set(pitch, 0, roll);

    // 尾迹随波浪轻微伸缩脉动
    const wakePulse = 0.94 + Math.sin(this.elapsedSeconds * 3.1 + f.phaseOffset) * 0.06;
    f.wakeMesh.scale.set(1, 1, wakePulse);
  }

  private cloneHullWithTrackedMaterials(template: THREE.Object3D): THREE.Object3D {
    const clone = template.clone(true);
    clone.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      node.castShadow = true;
      node.receiveShadow = true;
      const rawMats = Array.isArray(node.material) ? node.material : [node.material];
      const clonedMats = rawMats.map((m) => {
        if (!(m instanceof THREE.MeshStandardMaterial)) {
          return m;
        }
        const copy = m.clone();
        if (copy.name.includes('WarmGlow')) {
          this.warmGlowMats.push(copy);
        } else if (copy.name.includes('GoldRibbon')) {
          this.goldRibbonMats.push(copy);
        }
        return copy;
      });
      node.material = Array.isArray(node.material) ? clonedMats : clonedMats[0];
    });
    return clone;
  }

  /** 绘制柔和的船尾 V 形扩散泡沫水迹透明贴图 */
  private buildWakeTexture(): THREE.CanvasTexture {
    const w = 128;
    const h = 256;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;

    ctx.clearRect(0, 0, w, h);
    // 中心螺旋桨泡沫白带 + 两侧 V 字扩散波纹
    const centerGrad = ctx.createLinearGradient(0, 0, 0, h);
    centerGrad.addColorStop(0.0, 'rgba(230, 244, 255, 0.72)');
    centerGrad.addColorStop(0.45, 'rgba(210, 234, 250, 0.34)');
    centerGrad.addColorStop(1.0, 'rgba(210, 234, 250, 0)');

    ctx.fillStyle = centerGrad;
    ctx.beginPath();
    ctx.moveTo(w * 0.42, 0);
    ctx.lineTo(w * 0.58, 0);
    ctx.lineTo(w * 0.94, h);
    ctx.lineTo(w * 0.06, h);
    ctx.closePath();
    ctx.fill();

    // 两侧清晰 V 翼浪花高亮
    for (const side of [-1, 1]) {
      ctx.strokeStyle = 'rgba(245, 250, 255, 0.65)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(w * (0.5 + side * 0.14), 2);
      ctx.lineTo(w * (0.5 + side * 0.45), h * 0.92);
      ctx.stroke();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }
}
