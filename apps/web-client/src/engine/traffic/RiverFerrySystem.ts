import * as THREE from 'three';
import {
  abs,
  clamp,
  cos,
  exp,
  float,
  mix,
  sin,
  smoothstep,
  uniform,
  uv,
  vec3,
} from 'three/tsl';
import { MeshBasicNodeMaterial } from 'three/webgpu';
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
  bowWaveMesh: THREE.Mesh;
  position: THREE.Vector3;
  forward: THREE.Vector3;
  phaseOffset: number;
}

/**
 * 重庆两江游船与轮渡动态航行系统
 * - 在嘉陵江深水主航道（洪崖洞 ⇄ 千厮门大桥主跨 ⇄ 江北嘴 ⇄ 朝天门）与长江主航道（东水门 ⇄ 长江索道下方）运行 4 艘高精巴渝飞檐画舫渡轮
 * - 具备自然波浪浮力横纵摇、GPU TSL 实时向后涌动的开尔文 V 形白浪尾迹 + 船首破浪浪花、昼夜灯火切换及汽笛空间声源联动
 * - 支持接入 [T] 键无缝登船体验嘉陵江夜游观景视角
 */
export class RiverFerrySystem {
  private readonly root = new THREE.Group();
  private readonly ferries: ActiveFerry[] = [];
  private readonly warmGlowMats: THREE.MeshStandardMaterial[] = [];
  private readonly goldRibbonMats: THREE.MeshStandardMaterial[] = [];
  private readonly wakeTimeUniform = uniform(0);
  private readonly wakeOpacityUniform = uniform(0.56);
  private readonly wakeColorUniform = uniform(new THREE.Color('#eef7ff'));
  private wakeMaterial: MeshBasicNodeMaterial | null = null;
  private bowWaveMaterial: MeshBasicNodeMaterial | null = null;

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

    this.wakeMaterial = this.createKelvinWakeMaterial();
    this.bowWaveMaterial = this.createBowWaveMaterial();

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

      // 船尾 40m 实时流动开尔文 V 形白浪尾迹带（rotateX(-PI/2) 后 uv.y=0 贴船尾 +Z -> uv.y=1 向 -Z 拖尾扩散）
      const wakeGeo = new THREE.PlaneGeometry(17.5, 40.0, 1, 1);
      wakeGeo.rotateX(-Math.PI * 0.5);
      wakeGeo.translate(0, 0.22, -29.0);
      const wakeMesh = new THREE.Mesh(wakeGeo, this.wakeMaterial);
      wakeMesh.renderOrder = 3;
      group.add(wakeMesh);

      // 船首破浪双翼白沫弧浪（uv.y=0 在尖艏最前端 -> uv.y=1 沿船舷两侧后掠排开）
      const bowGeo = new THREE.PlaneGeometry(10.8, 9.6, 1, 1);
      bowGeo.rotateX(-Math.PI * 0.5);
      bowGeo.translate(0, 0.22, 11.2);
      const bowWaveMesh = new THREE.Mesh(bowGeo, this.bowWaveMaterial);
      bowWaveMesh.renderOrder = 3;
      group.add(bowWaveMesh);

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
        bowWaveMesh,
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
    this.wakeTimeUniform.value = this.elapsedSeconds;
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
      const isLantern = m.name.includes('Lantern');
      m.emissiveIntensity = isDusk ? (isLantern ? 2.2 : 1.65) : isLantern ? 0.25 : 0.12;
      if (!isLantern) {
        m.color.set(isDusk ? '#fce4a6' : '#334155');
      }
    }
    for (const m of this.goldRibbonMats) {
      m.emissiveIntensity = isDusk ? 1.25 : 0.06;
    }
    this.wakeOpacityUniform.value = isDusk ? 0.62 : 0.86;
    this.wakeColorUniform.value.set(isDusk ? '#e6decb' : '#ffffff');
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
    this.ridePos.copy(f.position).addScaledVector(this.rideFwd, -24.5);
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
          if (m !== this.wakeMaterial && m !== this.bowWaveMaterial) {
            m.dispose();
          }
        }
      }
    });
    this.wakeMaterial?.dispose();
    this.bowWaveMaterial?.dispose();
    this.wakeMaterial = null;
    this.bowWaveMaterial = null;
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

    const wakePulse = 0.96 + Math.sin(this.elapsedSeconds * 2.8 + f.phaseOffset) * 0.04;
    f.wakeMesh.scale.set(1, 1, wakePulse);
    f.bowWaveMesh.scale.set(0.96 + Math.sin(this.elapsedSeconds * 3.4 + f.phaseOffset) * 0.05, 1, 1);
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

  /** 构建船尾 GPU TSL 实时流动开尔文 V 形扩散白浪与中心螺旋桨泡沫带 */
  private createKelvinWakeMaterial(): MeshBasicNodeMaterial {
    const uvCoord = uv();
    // PlaneGeometry rotateX(-PI/2) 后 uv.y = 0 位于 +Z（紧贴船尾），uv.y = 1 位于 -Z（拖尾末端）
    const tailDist = uvCoord.y;
    const lat = abs(uvCoord.x.sub(0.5));
    const coneHalfW = float(0.11).add(tailDist.mul(0.37));

    // 向后涌动的多频湍流波纹
    const flowPhase = tailDist.mul(36.0).sub(this.wakeTimeUniform.mul(7.5));
    const turbulence = sin(flowPhase.add(sin(uvCoord.x.mul(22.0)).mul(1.6)))
      .mul(0.5)
      .add(0.5)
      .mul(0.65)
      .add(
        cos(tailDist.mul(21.0).sub(this.wakeTimeUniform.mul(5.2)).add(uvCoord.x.mul(14.0)))
          .mul(0.5)
          .add(0.5)
          .mul(0.35),
      );

    // 两侧锐利开尔文 V 翼波峰 + 中轴螺旋桨搅动白沫
    const armBand = exp(abs(lat.sub(coneHalfW)).div(float(0.030).add(tailDist.mul(0.035))).negate());
    const coreWidth = float(0.085).add(tailDist.mul(0.17));
    const coreWash = exp(lat.div(coreWidth).mul(lat.div(coreWidth)).negate()).mul(0.76);
    const chevronRipple = armBand.mul(float(0.62).add(turbulence.mul(0.38)));
    const centerFoam = coreWash.mul(float(0.48).add(turbulence.mul(0.52)));

    const sternSoft = smoothstep(0.0, 0.04, tailDist);
    const tailFade = float(1.0).sub(smoothstep(0.32, 1.0, tailDist));
    const sideMask = float(1.0).sub(smoothstep(0.45, 0.50, lat));

    const alpha = clamp(
      chevronRipple.add(centerFoam).mul(sternSoft).mul(tailFade).mul(sideMask).mul(this.wakeOpacityUniform),
      0.0,
      0.92,
    );

    const mat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    mat.name = 'Mat_Ferry_KelvinWake_TSL';
    mat.colorNode = mix(vec3(0.82, 0.92, 0.98), this.wakeColorUniform, clamp(chevronRipple.add(0.35), 0, 1));
    mat.opacityNode = alpha;
    return mat;
  }

  /** 构建船首尖艏推水向两侧排开的弧形破浪白沫 */
  private createBowWaveMaterial(): MeshBasicNodeMaterial {
    const uvCoord = uv();
    // rotateX(-PI/2) 后 uv.y = 0 位于船首最前端 (+Z)，uv.y = 1 沿两舷后掠 (-Z)
    const backDist = uvCoord.y;
    const lat = abs(uvCoord.x.sub(0.5));
    const bowArc = float(0.03).add(backDist.mul(0.41));
    const wavePulse = sin(backDist.mul(24.0).sub(this.wakeTimeUniform.mul(9.0))).mul(0.25).add(0.75);
    const crest = exp(abs(lat.sub(bowArc)).div(0.056).negate()).mul(wavePulse);
    const fade = smoothstep(0.0, 0.12, backDist).mul(float(1.0).sub(smoothstep(0.62, 1.0, backDist)));
    const alpha = clamp(crest.mul(fade).mul(this.wakeOpacityUniform).mul(0.95), 0.0, 0.88);

    const mat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    mat.name = 'Mat_Ferry_BowWave_TSL';
    mat.colorNode = this.wakeColorUniform;
    mat.opacityNode = alpha;
    return mat;
  }
}
