import * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  cos,
  float,
  fract,
  length,
  mix,
  positionLocal,
  positionWorld,
  pow,
  sin,
  smoothstep,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import type { LightingPreset } from '@/game/types';

interface StorefrontStripSpec {
  x: number;
  y: number;
  z: number;
  nx: number;
  nz: number;
  width: number;
  height: number;
}

/** 解放碑核心步行街商业裙楼 1F–2F 暖光橱窗长廊布置坐标（贴合周边真实商厦外墙） */
const JFB_STOREFRONTS: ReadonlyArray<StorefrontStripSpec> = [
  { x: -360.6, y: 78.6, z: 319.3, nx: 0.131, nz: 0.991, width: 26.0, height: 4.8 },
  { x: -431.3, y: 79.2, z: 389.6, nx: 0.809, nz: 0.587, width: 24.0, height: 4.8 },
  { x: -403.3, y: 78.8, z: 421.1, nx: 0.806, nz: 0.592, width: 20.0, height: 4.5 },
];

/**
 * 解放碑重庆百货上空裸眼 3D 全息巨屏与步行街商业裙楼 1F–2F 临街橱窗亮化构建器
 * 采用纯 WebGPU TSL 程序化视差空间网格与流动赛博光环，零外部大贴图开销
 */
export class JiefangbeiScreenBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private readonly uTime = uniform(0);
  private readonly uDusk = uniform(1);

  public build(scene: THREE.Scene, initialPreset: LightingPreset): void {
    this.uDusk.value = initialPreset === 'dusk' ? 1 : 0;
    this.root.name = 'Jiefangbei_Commercial_Showcase';

    this.buildNakedEye3DScreen();
    this.buildStorefrontColonnades();

    scene.add(this.root);
  }

  public applyLightingPreset(preset: LightingPreset): void {
    this.uDusk.value = preset === 'dusk' ? 1 : 0;
  }

  public update(elapsedSeconds: number): void {
    this.uTime.value = elapsedSeconds;
  }

  public dispose(): void {
    this.root.removeFromParent();
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  private buildNakedEye3DScreen(): void {
    const screenW = 22.0;
    const screenH = 12.0;
    const nx = 0.131;
    const nz = 0.991;
    const yaw = Math.atan2(nx, nz);

    const group = new THREE.Group();
    group.position.set(-360.6 + nx * 0.72, 106.8, 319.3 + nz * 0.72);
    group.rotation.y = yaw;

    // 深色金属外框与后置结构支撑梁（与商厦主体立面紧密咬合，消除大屏边缘凌空感）
    const bezelGeo = new THREE.BoxGeometry(screenW + 1.1, screenH + 1.1, 0.75);
    const bezelMat = new THREE.MeshStandardMaterial({
      color: '#111827',
      roughness: 0.42,
      metalness: 0.78,
    });
    const bezelMesh = new THREE.Mesh(bezelGeo, bezelMat);
    bezelMesh.position.z = -0.38;
    group.add(bezelMesh);

    const strutGeo = new THREE.BoxGeometry(0.42, 0.42, 1.8);
    for (const sx of [-screenW * 0.36, screenW * 0.36]) {
      for (const sy of [-screenH * 0.34, screenH * 0.34]) {
        const strut = new THREE.Mesh(strutGeo, bezelMat);
        strut.position.set(sx, sy, -1.25);
        group.add(strut);
      }
    }

    // 裸眼 3D 巨屏主画布：8D 山城流动山江光浪 + 斜拉桥全息丝带 + 建筑级 LED 细密像素灯栅
    const screenGeo = new THREE.PlaneGeometry(screenW, screenH);
    const uTime = this.uTime;
    const uDusk = this.uDusk;

    const pUv = uv();
    const centered = pUv.sub(vec2(0.5, 0.5)).mul(vec2(screenW / screenH, 1.0));
    const r = length(centered);

    // 透视建筑地平线纵深网格营造裸眼 3D 空间室腔
    const perspY = abs(pUv.y.sub(0.46)).add(0.14);
    const horizDepth = float(0.28).div(perspY).add(uTime.mul(0.55));
    const depthGrid = float(1.0).sub(smoothstep(0.06, 0.16, abs(fract(horizDepth).sub(0.5))));
    const radialLines = float(1.0).sub(
      smoothstep(
        0.04,
        0.13,
        abs(fract(centered.x.div(perspY.mul(1.8)).mul(1.6)).sub(0.5)),
      ),
    );

    // 非对称双层赛博山城流光丝带与跨江光弧（告别同心靶环占位感）
    const waveCurveA = sin(pUv.x.mul(7.5).sub(uTime.mul(1.25))).mul(0.16)
      .add(cos(pUv.x.mul(3.4).add(uTime.mul(0.6))).mul(0.08))
      .add(0.52);
    const ribbonWaveA = pow(
      clamp(float(1.0).sub(abs(pUv.y.sub(waveCurveA)).mul(7.5)), 0.0, 1.0),
      1.8,
    );
    const waveCurveB = cos(pUv.x.mul(9.2).add(uTime.mul(1.0))).mul(0.14)
      .add(sin(pUv.x.mul(4.6).sub(uTime.mul(0.8))).mul(0.06))
      .add(0.42);
    const ribbonWaveB = pow(
      clamp(float(1.0).sub(abs(pUv.y.sub(waveCurveB)).mul(8.8)), 0.0, 1.0),
      2.0,
    );
    const horizonPulse = pow(clamp(float(1.0).sub(r.mul(1.15)), 0.0, 1.0), 2.2);
    const scanBand = pow(
      clamp(float(1.0).sub(abs(pUv.y.sub(fract(uTime.mul(0.22)))).mul(10.0)), 0.0, 1.0),
      2.0,
    );

    // 真实 LED 巨幕细密像素灯栅（中远景随距离平滑淡出防 720p 摩尔纹混叠）
    const screenViewDist = length(cameraPosition.sub(positionWorld));
    const ledDistFade = float(1.0).sub(smoothstep(22.0, 72.0, screenViewDist));
    const ledH = float(1.0).sub(smoothstep(0.18, 0.38, abs(fract(pUv.y.mul(48.0)).sub(0.5))));
    const ledV = float(1.0).sub(smoothstep(0.18, 0.38, abs(fract(pUv.x.mul(88.0)).sub(0.5))));
    const ledMask = mix(float(1.0), ledH.mul(ledV.mul(0.55).add(0.45)), ledDistFade);

    // 内凹 3D 白色边界框线强化“出屏”视错觉
    const frameEdgeX = smoothstep(0.455, 0.472, abs(pUv.x.sub(0.5)));
    const frameEdgeY = smoothstep(0.44, 0.468, abs(pUv.y.sub(0.5)));
    const innerFrame = clamp(frameEdgeX.add(frameEdgeY), 0.0, 1.0);

    const holoCol = vec3(0.018, 0.055, 0.14)
      .add(vec3(0.04, 0.64, 0.96).mul(depthGrid).mul(0.46))
      .add(vec3(0.46, 0.20, 0.88).mul(radialLines).mul(0.22))
      .add(vec3(0.08, 0.52, 0.95).mul(horizonPulse).mul(0.32))
      .add(vec3(1.0, 0.62, 0.14).mul(ribbonWaveA).mul(1.18))
      .add(vec3(0.04, 0.92, 0.84).mul(ribbonWaveB).mul(1.08))
      .add(vec3(0.96, 0.24, 0.62).mul(scanBand).mul(0.44))
      .add(vec3(0.92, 0.96, 1.0).mul(innerFrame).mul(0.42));

    const toneMapped = holoCol.div(holoCol.add(vec3(0.68, 0.68, 0.68))).mul(1.26);

    const screenMat = new MeshStandardNodeMaterial({
      color: '#0b1220',
      roughness: 0.22,
      metalness: 0.35,
    });
    screenMat.name = 'Mat_JFB_NakedEye3DScreen_TSL';
    screenMat.emissiveNode = toneMapped
      .mul(ledMask.mul(0.82).add(0.18))
      .mul(mix(float(0.32), float(1.0), uDusk));

    const screenMesh = new THREE.Mesh(screenGeo, screenMat);
    screenMesh.position.z = 0.02;
    group.add(screenMesh);

    this.root.add(group);
    this.disposables.push(bezelGeo, bezelMat, strutGeo, screenGeo, screenMat);
  }

  private buildStorefrontColonnades(): void {
    const uDusk = this.uDusk;

    // 步行街商厦 1F–2F 通透玻璃橱窗暖金纵深光带（克制自发光防奶白过曝，加入水平陈列明暗节奏）
    const mullionX = float(1.0).sub(smoothstep(0.36, 0.46, abs(fract(positionLocal.x.mul(0.32)).sub(0.5))));
    const transomY = float(1.0).sub(smoothstep(0.38, 0.47, abs(fract(uv().y.mul(2.0)).sub(0.5))));
    const bayDepth = sin(positionLocal.x.mul(0.52)).mul(0.22).add(0.78);
    const warmGrad = mix(vec3(0.96, 0.56, 0.16), vec3(1.0, 0.80, 0.46), uv().y);

    const storeMat = new MeshStandardNodeMaterial({
      color: '#1e293b',
      roughness: 0.16,
      metalness: 0.48,
    });
    storeMat.name = 'Mat_JFB_StorefrontGlow_TSL';
    storeMat.emissiveNode = warmGrad
      .mul(mullionX.mul(transomY).mul(0.82).add(0.18))
      .mul(bayDepth)
      .mul(0.44)
      .mul(mix(float(0.05), float(1.0), uDusk));

    this.disposables.push(storeMat);

    for (const sf of JFB_STOREFRONTS) {
      const geo = new THREE.PlaneGeometry(sf.width, sf.height);
      const mesh = new THREE.Mesh(geo, storeMat);
      mesh.position.set(sf.x + sf.nx * 0.48, sf.y, sf.z + sf.nz * 0.48);
      mesh.rotation.y = Math.atan2(sf.nx, sf.nz);
      this.root.add(mesh);
      this.disposables.push(geo);
    }
  }
}
