import * as THREE from 'three';
import { PMREMGenerator, type WebGPURenderer } from 'three/webgpu';
import type { LightingPreset } from '@/game/types';

/** 单套时段的背景全景贴图与物理 IBL 环境反射贴图资源对 */
export interface AtmosphereTexturePair {
  background: THREE.Texture;
  environment: THREE.Texture;
  dispose: () => void;
}

/**
 * 程序化生成重庆山城 360° 全景天空（日间晴岚云霞 / 暮色紫金江雾）及对应 PMREM 光学环境反射贴图
 * 让车漆、全景玻璃、来福士幕墙与两江江面拥有真实一致的天空与万家灯火反射
 */
export class ChongqingSkyBuilder {
  private readonly pmrem: PMREMGenerator;
  private readonly cache = new Map<LightingPreset, AtmosphereTexturePair>();

  constructor(renderer: WebGPURenderer) {
    this.pmrem = new PMREMGenerator(renderer);
  }

  public getPresetTextures(preset: LightingPreset): AtmosphereTexturePair {
    const existing = this.cache.get(preset);
    if (existing) {
      return existing;
    }

    const canvas =
      preset === 'dusk' ? this.paintDuskEquirectangular() : this.paintDayEquirectangular();

    const bgTex = new THREE.CanvasTexture(canvas);
    bgTex.mapping = THREE.EquirectangularReflectionMapping;
    bgTex.colorSpace = THREE.SRGBColorSpace;
    bgTex.needsUpdate = true;

    const envTarget = this.pmrem.fromEquirectangular(bgTex);
    const pair: AtmosphereTexturePair = {
      background: bgTex,
      environment: envTarget.texture,
      dispose: () => {
        bgTex.dispose();
        envTarget.dispose();
      },
    };
    this.cache.set(preset, pair);
    return pair;
  }

  public dispose(): void {
    for (const pair of this.cache.values()) {
      pair.dispose();
    }
    this.cache.clear();
    this.pmrem.dispose();
  }

  /** 绘制渝中鎏金暮色 360° 全景图：深靛蓝天顶 -> 紫灰霞层 -> 熔金橘红晚霞地平线 -> 远岸暖金灯火反光带 */
  private paintDuskEquirectangular(): HTMLCanvasElement {
    const w = 1024;
    const h = 512;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return canvas;
    }

    const skyGrad = ctx.createLinearGradient(0, 0, 0, h);
    skyGrad.addColorStop(0.0, '#070c1c');
    skyGrad.addColorStop(0.22, '#0f1b36');
    skyGrad.addColorStop(0.39, '#233258');
    skyGrad.addColorStop(0.465, '#4b4568');
    skyGrad.addColorStop(0.495, '#b86843');
    skyGrad.addColorStop(0.515, '#d88b4e');
    skyGrad.addColorStop(0.545, '#3b2e43');
    skyGrad.addColorStop(0.64, '#1a2033');
    skyGrad.addColorStop(1.0, '#0b101d');
    ctx.fillStyle = skyGrad;
    ctx.fillRect(0, 0, w, h);

    // 嘉陵江落日方位主霞光晕（与主太阳方向对齐，形成水面与车漆的高光主源）
    const sunX = w * 0.36;
    const sunY = h * 0.495;
    const sunGlow = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, 210);
    sunGlow.addColorStop(0.0, 'rgba(255, 224, 168, 0.92)');
    sunGlow.addColorStop(0.18, 'rgba(255, 162, 86, 0.56)');
    sunGlow.addColorStop(0.48, 'rgba(204, 96, 78, 0.24)');
    sunGlow.addColorStop(1.0, 'rgba(40, 32, 68, 0)');
    ctx.fillStyle = sunGlow;
    ctx.fillRect(0, 0, w, h);

    // 高空薄暮云带（增加金属漆面与江面的反射纹理丰富度）
    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < 42; i += 1) {
      const cx = rand() * w;
      const cy = h * (0.28 + rand() * 0.21);
      const rx = 55 + rand() * 140;
      const ry = 6 + rand() * 16;
      const nearSun = Math.max(0, 1 - Math.abs(cx - sunX) / (w * 0.32));
      const cloudGrad = ctx.createRadialGradient(cx, cy, 2, cx, cy, rx);
      if (nearSun > 0.35) {
        cloudGrad.addColorStop(0, `rgba(255, 174, 108, ${0.14 + nearSun * 0.16})`);
        cloudGrad.addColorStop(1, 'rgba(255, 140, 88, 0)');
      } else {
        cloudGrad.addColorStop(0, 'rgba(92, 112, 158, 0.16)');
        cloudGrad.addColorStop(1, 'rgba(30, 44, 78, 0)');
      }
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, ry / rx);
      ctx.fillStyle = cloudGrad;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 穹顶微星点缀
    ctx.fillStyle = 'rgba(235, 244, 255, 0.65)';
    for (let i = 0; i < 120; i += 1) {
      const sx = rand() * w;
      const sy = rand() * h * 0.32;
      const sz = rand() > 0.85 ? 1.5 : 0.9;
      ctx.globalAlpha = 0.25 + rand() * 0.55;
      ctx.fillRect(sx, sy, sz, sz);
    }
    ctx.globalAlpha = 1;

    // 远岸山城万家灯火地平线光晕（让环境反射贴图下半球带有真实城市暖光反光）
    for (let i = 0; i < 65; i += 1) {
      const lx = rand() * w;
      const ly = h * (0.518 + rand() * 0.045);
      const lr = 10 + rand() * 28;
      const lg = ctx.createRadialGradient(lx, ly, 1, lx, ly, lr);
      const warm = rand() > 0.28;
      lg.addColorStop(0, warm ? 'rgba(255, 182, 88, 0.36)' : 'rgba(120, 200, 255, 0.24)');
      lg.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = lg;
      ctx.fillRect(lx - lr, ly - lr, lr * 2, lr * 2);
    }

    return canvas;
  }

  /** 绘制山城晴朗日光 360° 全景图：通透蔚蓝天顶 -> 长江谷地薄岚地平线 -> 柔和日轮与层积白云 */
  private paintDayEquirectangular(): HTMLCanvasElement {
    const w = 1024;
    const h = 512;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return canvas;
    }

    const skyGrad = ctx.createLinearGradient(0, 0, 0, h);
    skyGrad.addColorStop(0.0, '#2c68a8');
    skyGrad.addColorStop(0.24, '#5995cc');
    skyGrad.addColorStop(0.42, '#9ec3e2');
    skyGrad.addColorStop(0.495, '#dce8f2');
    skyGrad.addColorStop(0.52, '#c8d6df');
    skyGrad.addColorStop(0.62, '#697885');
    skyGrad.addColorStop(1.0, '#3a4652');
    ctx.fillStyle = skyGrad;
    ctx.fillRect(0, 0, w, h);

    // 高悬日光晕斑
    const sunX = w * 0.38;
    const sunY = h * 0.24;
    const sunGlow = ctx.createRadialGradient(sunX, sunY, 8, sunX, sunY, 175);
    sunGlow.addColorStop(0.0, 'rgba(255, 252, 240, 1)');
    sunGlow.addColorStop(0.16, 'rgba(255, 244, 214, 0.62)');
    sunGlow.addColorStop(0.55, 'rgba(255, 236, 200, 0.16)');
    sunGlow.addColorStop(1.0, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = sunGlow;
    ctx.fillRect(0, 0, w, h);

    // 柔和层积白云，打破塑料感单色天空并提供自然镜面高光
    let seed = 4242;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < 54; i += 1) {
      const cx = rand() * w;
      const cy = h * (0.24 + rand() * 0.23);
      const rx = 45 + rand() * 125;
      const ry = 8 + rand() * 18;
      const cg = ctx.createRadialGradient(cx, cy, 4, cx, cy, rx);
      cg.addColorStop(0, 'rgba(255, 255, 255, 0.38)');
      cg.addColorStop(0.55, 'rgba(240, 247, 255, 0.18)');
      cg.addColorStop(1, 'rgba(240, 247, 255, 0)');
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, ry / rx);
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    return canvas;
  }
}
