import * as THREE from 'three';
import type { LightingPreset, WeatherPreset } from '@/game/types';

interface RainDropSlot {
  ox: number;
  oy: number;
  oz: number;
  fallSpeed: number;
  lengthScale: number;
  yaw: number;
}

interface SplashSlot {
  x: number;
  y: number;
  z: number;
  age: number;
  life: number;
  maxScale: number;
}

/**
 * 重庆山城动态细雨天气渲染与湿润度状态机（总计仅 2 次 InstancedMesh Draw Call）
 * - 1400 根随相机环形包裹的斜掠雨丝，支持高速驾车穿越千厮门大桥时零空洞断层
 * - 180 处贴近地面与桥面的高频雨滴微溅水花环，强化雨夜临场颗粒感
 * - 连续平滑输出 wetness（路面浸润/干燥）与 rainIntensity（降雨强度），联动 TSL 湿滑路面、轮胎抓地力与空间雨声
 */
export class RainWeatherSystem {
  private preset: WeatherPreset = 'clear';
  private rainIntensity = 0;
  private wetness = 0;

  private readonly rainMesh: THREE.InstancedMesh;
  private readonly rainMat: THREE.MeshBasicMaterial;
  private readonly splashMesh: THREE.InstancedMesh;
  private readonly splashMat: THREE.MeshBasicMaterial;

  private readonly drops: RainDropSlot[] = [];
  private readonly splashes: SplashSlot[] = [];

  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly dummyPos = new THREE.Vector3();
  private readonly dummyQuat = new THREE.Quaternion();
  private readonly dummyScale = new THREE.Vector3();
  private readonly slantEuler = new THREE.Euler();
  private readonly flatQuat = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(-Math.PI * 0.5, 0, 0),
  );

  private static readonly DROP_COUNT = 1400;
  private static readonly SPLASH_COUNT = 180;
  private static readonly VOLUME_XZ = 54;
  private static readonly VOLUME_Y = 32;
  private static readonly WIND_X = 3.4;
  private static readonly WIND_Z = 1.6;

  constructor(scene: THREE.Scene) {
    // 交叉双面细长雨丝几何体，确保任意相机偏航角下均有清晰反光雨线
    const dropGeo = new THREE.PlaneGeometry(0.017, 1.32);
    this.rainMat = new THREE.MeshBasicMaterial({
      color: '#cbdcf2',
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.rainMesh = new THREE.InstancedMesh(dropGeo, this.rainMat, RainWeatherSystem.DROP_COUNT);
    this.rainMesh.frustumCulled = false;
    this.rainMesh.visible = false;
    this.rainMesh.renderOrder = 6;

    const splashGeo = new THREE.RingGeometry(0.022, 0.058, 10);
    this.splashMat = new THREE.MeshBasicMaterial({
      color: '#d8e9fa',
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.splashMesh = new THREE.InstancedMesh(
      splashGeo,
      this.splashMat,
      RainWeatherSystem.SPLASH_COUNT,
    );
    this.splashMesh.frustumCulled = false;
    this.splashMesh.visible = false;
    this.splashMesh.renderOrder = 5;

    let seed = 8821;
    const rand = (): number => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < RainWeatherSystem.DROP_COUNT; i += 1) {
      this.drops.push({
        ox: (rand() - 0.5) * RainWeatherSystem.VOLUME_XZ,
        oy: rand() * RainWeatherSystem.VOLUME_Y,
        oz: (rand() - 0.5) * RainWeatherSystem.VOLUME_XZ,
        fallSpeed: 24 + rand() * 11,
        lengthScale: 0.72 + rand() * 0.65,
        yaw: rand() * Math.PI,
      });
    }

    for (let i = 0; i < RainWeatherSystem.SPLASH_COUNT; i += 1) {
      this.splashes.push({
        x: 0,
        y: -999,
        z: 0,
        age: rand() * 0.28,
        life: 0.2 + rand() * 0.14,
        maxScale: 0.8 + rand() * 1.1,
      });
    }

    scene.add(this.rainMesh, this.splashMesh);
  }

  public getPreset(): WeatherPreset {
    return this.preset;
  }

  public setPreset(next: WeatherPreset): void {
    this.preset = next;
  }

  public togglePreset(): WeatherPreset {
    this.preset = this.preset === 'rain' ? 'clear' : 'rain';
    return this.preset;
  }

  public getRainIntensity(): number {
    return this.rainIntensity;
  }

  public getWetness(): number {
    return this.wetness;
  }

  public applyLightingPreset(lighting: LightingPreset): void {
    const isDusk = lighting === 'dusk';
    this.rainMat.color.set(isDusk ? '#9ec0e6' : '#dce8f5');
    this.splashMat.color.set(isDusk ? '#b4d2f2' : '#e6f0fa');
  }

  /** 每帧平滑推进降雨与地面浸润度，并驱动相机周围雨丝与地面积水微溅粒子 */
  public update(
    dt: number,
    cameraPos: THREE.Vector3,
    focusPos: THREE.Vector3,
    sampleTerrainY: (x: number, z: number) => number,
    isTransit = false,
  ): void {
    const targetRain = this.preset === 'rain' ? 1 : 0;
    const rainRate = targetRain > this.rainIntensity ? 1.35 : 1.15;
    this.rainIntensity = THREE.MathUtils.lerp(
      this.rainIntensity,
      targetRain,
      1 - Math.exp(-rainRate * dt),
    );
    if (Math.abs(this.rainIntensity - targetRain) < 0.002) {
      this.rainIntensity = targetRain;
    }

    // 地面浸润速度快于蒸发干燥速度，还原重庆雨后路面持续反光的真实体验
    const targetWet = this.preset === 'rain' ? 1 : 0;
    const wetRate = targetWet > this.wetness ? 0.55 : 0.22;
    this.wetness = THREE.MathUtils.lerp(
      this.wetness,
      targetWet,
      1 - Math.exp(-wetRate * dt),
    );
    if (Math.abs(this.wetness - targetWet) < 0.002) {
      this.wetness = targetWet;
    }

    const active = this.rainIntensity > 0.015;
    this.rainMesh.visible = active;
    // 轨道/索道/渡轮高空或水面乘行时隐藏贴地水花环，彻底杜绝半空悬浮水花
    this.splashMesh.visible = active && !isTransit;
    if (!active) {
      return;
    }

    this.rainMat.opacity = 0.24 * this.rainIntensity;
    this.splashMat.opacity = 0.19 * this.rainIntensity;

    const halfXZ = RainWeatherSystem.VOLUME_XZ * 0.5;
    const volXZ = RainWeatherSystem.VOLUME_XZ;
    const volY = RainWeatherSystem.VOLUME_Y;
    const baseY = cameraPos.y - 10;

    for (let i = 0; i < this.drops.length; i += 1) {
      const d = this.drops[i];
      d.oy -= d.fallSpeed * dt;
      d.ox += RainWeatherSystem.WIND_X * dt;
      d.oz += RainWeatherSystem.WIND_Z * dt;

      if (d.oy < 0) {
        d.oy += volY;
      }
      // 相对相机环形取模，任意高速位移下保持相机四周雨幕均匀密实
      let wx = d.ox - cameraPos.x;
      wx = ((((wx + halfXZ) % volXZ) + volXZ) % volXZ) - halfXZ + cameraPos.x;
      let wz = d.oz - cameraPos.z;
      wz = ((((wz + halfXZ) % volXZ) + volXZ) % volXZ) - halfXZ + cameraPos.z;
      const wy = baseY + d.oy;

      this.dummyPos.set(wx, wy, wz);
      this.slantEuler.set(0.06, d.yaw, -0.11);
      this.dummyQuat.setFromEuler(this.slantEuler);
      this.dummyScale.set(1, d.lengthScale * (0.7 + this.rainIntensity * 0.45), 1);
      this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale);
      this.rainMesh.setMatrixAt(i, this.dummyMatrix);
    }
    this.rainMesh.instanceMatrix.needsUpdate = true;

    if (!this.splashMesh.visible) {
      return;
    }

    for (let i = 0; i < this.splashes.length; i += 1) {
      const sp = this.splashes[i];
      sp.age += dt;
      if (sp.age >= sp.life) {
        sp.age -= sp.life;
        const angle = ((i * 2.39996 + focusPos.x * 0.17) % (Math.PI * 2));
        const dist = 2.0 + ((i * 6.37) % 18);
        sp.x = focusPos.x + Math.cos(angle) * dist;
        sp.z = focusPos.z + Math.sin(angle) * dist;
        const terrY = sampleTerrainY(sp.x, sp.z);
        const useBridgePlane = Math.abs(focusPos.y - terrY) > 3.2 && Math.abs(focusPos.y - terrY) < 60;
        sp.y = (useBridgePlane ? focusPos.y - 0.85 : terrY) + 0.07;
      }
      const prog = THREE.MathUtils.clamp(sp.age / sp.life, 0, 1);
      const scale = sp.maxScale * (0.25 + prog * 1.15) * (1 - prog * 0.35);
      this.dummyPos.set(sp.x, sp.y, sp.z);
      this.dummyScale.set(scale, scale, scale);
      this.dummyMatrix.compose(this.dummyPos, this.flatQuat, this.dummyScale);
      this.splashMesh.setMatrixAt(i, this.dummyMatrix);
    }
    this.splashMesh.instanceMatrix.needsUpdate = true;
  }

  public dispose(): void {
    this.rainMesh.geometry.dispose();
    this.rainMat.dispose();
    this.splashMesh.geometry.dispose();
    this.splashMat.dispose();
  }
}
