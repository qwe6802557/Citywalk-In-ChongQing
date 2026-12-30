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

  /** 绘制渝中鎏金暮色 360° 高清 2K 全景图：深靛蓝天顶 -> 紫灰霞层 -> 熔金橘红晚霞地平线 -> 远岸暖金灯火反光带 */
  private paintDuskEquirectangular(): HTMLCanvasElement {
    const w = 2048;
    const h = 1024;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return canvas;
    }

    // 平滑多段暮色霞光过渡，消除地平线上下陡变形成的硬边色带
    const skyGrad = ctx.createLinearGradient(0, 0, 0, h);
    skyGrad.addColorStop(0.0, '#070c1c');
    skyGrad.addColorStop(0.22, '#0f1b36');
    skyGrad.addColorStop(0.38, '#233258');
    skyGrad.addColorStop(0.445, '#3b3c60');
    skyGrad.addColorStop(0.48, '#6e4e64');
    skyGrad.addColorStop(0.505, '#a8654e');
    skyGrad.addColorStop(0.525, '#8f554f');
    skyGrad.addColorStop(0.555, '#533c4f');
    skyGrad.addColorStop(0.60, '#2a283e');
    skyGrad.addColorStop(0.67, '#181f32');
    skyGrad.addColorStop(1.0, '#0b101d');
    ctx.fillStyle = skyGrad;
    ctx.fillRect(0, 0, w, h);

    // 嘉陵江落日方位主霞光晕（按 2K 画布等比放大以保证平滑无色带）
    const sunX = w * 0.36;
    const sunY = h * 0.495;
    const sunGlow = ctx.createRadialGradient(sunX, sunY, 8, sunX, sunY, 420);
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
      const rx = 110 + rand() * 280;
      const ry = 12 + rand() * 32;
      const nearSun = Math.max(0, 1 - Math.abs(cx - sunX) / (w * 0.32));
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, ry / rx);
      // 渐变圆心须在 translate 后的局部原点 (0,0)，否则圆心偏移会切出无羽化的硬边椭圆弧
      const cloudGrad = ctx.createRadialGradient(0, 0, 2, 0, 0, rx);
      if (nearSun > 0.35) {
        cloudGrad.addColorStop(0, `rgba(255, 174, 108, ${0.14 + nearSun * 0.16})`);
        cloudGrad.addColorStop(0.55, `rgba(255, 154, 96, ${(0.14 + nearSun * 0.16) * 0.35})`);
        cloudGrad.addColorStop(1, 'rgba(255, 140, 88, 0)');
      } else {
        cloudGrad.addColorStop(0, 'rgba(92, 112, 158, 0.16)');
        cloudGrad.addColorStop(0.55, 'rgba(56, 74, 112, 0.06)');
        cloudGrad.addColorStop(1, 'rgba(30, 44, 78, 0)');
      }
      ctx.fillStyle = cloudGrad;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 穹顶纤细微星点缀（2K 画布像素细腻不糊成光斑）
    ctx.fillStyle = 'rgba(235, 244, 255, 0.52)';
    for (let i = 0; i < 120; i += 1) {
      const sx = rand() * w;
      const sy = rand() * h * 0.32;
      const sz = rand() > 0.85 ? 1.4 : 0.9;
      ctx.globalAlpha = 0.2 + rand() * 0.45;
      ctx.fillRect(sx, sy, sz, sz);
    }
    ctx.globalAlpha = 1;

    // 远岸山城万家灯火地平线光晕（让环境反射贴图下半球带有真实城市暖光反光）
    for (let i = 0; i < 65; i += 1) {
      const lx = rand() * w;
      const ly = h * (0.518 + rand() * 0.045);
      const lr = 20 + rand() * 56;
      const lg = ctx.createRadialGradient(lx, ly, 1, lx, ly, lr);
      const warm = rand() > 0.28;
      lg.addColorStop(0, warm ? 'rgba(255, 182, 88, 0.36)' : 'rgba(120, 200, 255, 0.24)');
      lg.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = lg;
      ctx.fillRect(lx - lr, ly - lr, lr * 2, lr * 2);
    }

    return canvas;
  }

  /** 绘制山城晴朗日光 360° 全景图：通透蔚蓝天顶 -> 长江谷地薄岚地平线 -> 平滑高斯日轮与层积白云 */
  private paintDayEquirectangular(): HTMLCanvasElement {
    const w = 2048;
    const h = 1024;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return canvas;
    }

    const skyGrad = ctx.createLinearGradient(0, 0, 0, h);
    skyGrad.addColorStop(0.0, '#2a64a2');
    skyGrad.addColorStop(0.18, '#4a88c4');
    skyGrad.addColorStop(0.32, '#79aed9');
    skyGrad.addColorStop(0.43, '#aacae4');
    skyGrad.addColorStop(0.495, '#dce8f2');
    skyGrad.addColorStop(0.52, '#c8d6df');
    skyGrad.addColorStop(0.62, '#697885');
    skyGrad.addColorStop(1.0, '#3a4652');
    ctx.fillStyle = skyGrad;
    ctx.fillRect(0, 0, w, h);

    // 多停点高斯衰减柔和日晕（确保日晕外沿严格留于 y=0 天顶极点下方，彻底消除等距圆柱极点截断形成的环形盖帽色带）
    const sunX = w * 0.38;
    const sunY = h * 0.32;
    const sunR = 250;
    ctx.save();
    ctx.translate(sunX, sunY);
    ctx.scale(1.28, 1.0);
    const sunGlow = ctx.createRadialGradient(0, 0, 4, 0, 0, sunR);
    sunGlow.addColorStop(0.0, 'rgba(255, 253, 245, 0.95)');
    sunGlow.addColorStop(0.08, 'rgba(255, 249, 232, 0.68)');
    sunGlow.addColorStop(0.18, 'rgba(255, 244, 218, 0.38)');
    sunGlow.addColorStop(0.34, 'rgba(255, 240, 210, 0.18)');
    sunGlow.addColorStop(0.55, 'rgba(255, 238, 210, 0.07)');
    sunGlow.addColorStop(0.78, 'rgba(255, 242, 224, 0.02)');
    sunGlow.addColorStop(1.0, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = sunGlow;
    ctx.beginPath();
    ctx.arc(0, 0, sunR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 柔和层积白云，严格限定在中低仰角避免触碰天顶极点
    let seed = 4242;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < 64; i += 1) {
      const cx = rand() * w;
      const cy = h * (0.30 + rand() * 0.18);
      const rx = 95 + rand() * 240;
      const ry = 14 + rand() * 30;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, ry / rx);
      // 渐变圆心严格置于局部原点 (0,0) 以自然羽化收尾，彻底根除天空顶部弧形亮环
      const cg = ctx.createRadialGradient(0, 0, 8, 0, 0, rx);
      cg.addColorStop(0, 'rgba(255, 255, 255, 0.28)');
      cg.addColorStop(0.42, 'rgba(242, 248, 255, 0.13)');
      cg.addColorStop(0.75, 'rgba(240, 247, 255, 0.04)');
      cg.addColorStop(1, 'rgba(240, 247, 255, 0)');
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    return canvas;
  }
}
