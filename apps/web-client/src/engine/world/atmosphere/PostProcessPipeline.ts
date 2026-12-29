import type * as THREE from 'three';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import {
  clamp,
  dot,
  float,
  length,
  mix,
  pass,
  screenUV,
  smoothstep,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { RenderPipeline, type WebGPURenderer } from 'three/webgpu';
import type { PhotoFilterId } from '@/engine/gameplay/photo/PhotoCatalog';
import type { LightingPreset } from '@/game/types';

/**
 * 基于 Three.js WebGPU RenderPipeline + TSL BloomNode 的电影级选择性光学泛光与实时拍照调色管线
 * - 平时保持克制光学泛光（仅对 HDR 光源微晕不糊字）
 * - 拍照模式下在 GPU 管线末端实时叠加重庆专属电影滤镜与暗角，保证屏幕预览与导出 PNG 100% 像素一致
 */
export class PostProcessPipeline {
  private readonly pipeline: RenderPipeline;
  private readonly bloomNode: ReturnType<typeof bloom>;

  private readonly uSaturation = uniform(1.0);
  private readonly uContrast = uniform(1.0);
  private readonly uTint = uniform(vec3(1.0, 1.0, 1.0));
  private readonly uShadowTint = uniform(vec3(0.0, 0.0, 0.0));
  private readonly uVignette = uniform(0.0);

  constructor(renderer: WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera) {
    const scenePass = pass(scene, camera);
    const scenePassColor = scenePass.getTextureNode('output');

    this.bloomNode = bloom(scenePassColor, 0.19, 0.42, 1.1);
    const combined = scenePassColor.add(this.bloomNode);

    const baseRgb = combined.rgb;
    const luma = dot(baseRgb, vec3(0.2126, 0.7152, 0.0722));
    const satRgb = mix(vec3(luma, luma, luma), baseRgb, this.uSaturation);
    const contrastRgb = satRgb.sub(0.5).mul(this.uContrast).add(0.5);
    const tintedRgb = contrastRgb.mul(this.uTint).add(this.uShadowTint);

    const distFromCenter = length(screenUV.sub(vec2(0.5, 0.5)));
    const vigFactor = float(1.0).sub(smoothstep(0.32, 0.88, distFromCenter).mul(this.uVignette));
    const finalRgb = clamp(tintedRgb.mul(vigFactor), 0.0, 4.0);

    this.pipeline = new RenderPipeline(renderer, vec4(finalRgb, combined.a));
  }

  /** 按昼夜时段动态调节泛光阈值与强度：暮色柔和泛光不糊字，日光高度克制 */
  public applyLightingPreset(preset: LightingPreset): void {
    if (preset === 'dusk') {
      this.bloomNode.strength.value = 0.19;
      this.bloomNode.radius.value = 0.42;
      this.bloomNode.threshold.value = 1.1;
    } else {
      this.bloomNode.strength.value = 0.06;
      this.bloomNode.radius.value = 0.28;
      this.bloomNode.threshold.value = 1.32;
    }
  }

  /** 在 WebGPU 末端管线实时切换拍照模式重庆电影滤镜预设 */
  public applyPhotoFilter(filterId: PhotoFilterId): void {
    switch (filterId) {
      case 'cyber':
        this.uSaturation.value = 1.28;
        this.uContrast.value = 1.14;
        this.uTint.value.set(0.94, 1.02, 1.14);
        this.uShadowTint.value.set(0.02, 0.0, 0.045);
        this.uVignette.value = 0.34;
        break;
      case 'film':
        this.uSaturation.value = 0.92;
        this.uContrast.value = 1.08;
        this.uTint.value.set(1.05, 1.01, 0.94);
        this.uShadowTint.value.set(0.0, 0.022, 0.024);
        this.uVignette.value = 0.28;
        break;
      case 'noir':
        this.uSaturation.value = 0.04;
        this.uContrast.value = 1.28;
        this.uTint.value.set(1.02, 1.01, 0.98);
        this.uShadowTint.value.set(0.0, 0.0, 0.0);
        this.uVignette.value = 0.42;
        break;
      case 'golden':
        this.uSaturation.value = 1.18;
        this.uContrast.value = 1.07;
        this.uTint.value.set(1.12, 0.99, 0.84);
        this.uShadowTint.value.set(0.028, 0.012, 0.0);
        this.uVignette.value = 0.26;
        break;
      case 'natural':
      default:
        this.uSaturation.value = 1.0;
        this.uContrast.value = 1.0;
        this.uTint.value.set(1.0, 1.0, 1.0);
        this.uShadowTint.value.set(0.0, 0.0, 0.0);
        this.uVignette.value = 0.0;
        break;
    }
  }

  public render(): void {
    this.pipeline.render();
  }

  public dispose(): void {
    this.pipeline.dispose();
  }
}
