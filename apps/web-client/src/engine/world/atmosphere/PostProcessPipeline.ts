import type * as THREE from 'three';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { pass } from 'three/tsl';
import { RenderPipeline, type WebGPURenderer } from 'three/webgpu';
import type { LightingPreset } from '@/game/types';

/**
 * 基于 Three.js WebGPU RenderPipeline + TSL BloomNode 的电影级选择性光学泛光后处理管线
 * 仅对高动态 HDR 光源（洪崖洞暖灯、车头远光、贯穿式刹车尾灯、城市天际线灯带）产生克制的光学晕散
 */
export class PostProcessPipeline {
  private readonly pipeline: RenderPipeline;
  private readonly bloomNode: ReturnType<typeof bloom>;

  constructor(renderer: WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera) {
    const scenePass = pass(scene, camera);
    const scenePassColor = scenePass.getTextureNode('output');

    // 初始阈值与强度保持克制，杜绝廉价过曝「光污染」
    this.bloomNode = bloom(scenePassColor, 0.26, 0.42, 0.98);
    this.pipeline = new RenderPipeline(renderer, scenePassColor.add(this.bloomNode));
  }

  /** 按昼夜时段动态调节泛光阈值与强度：暮色柔和泛光，日光高度克制 */
  public applyLightingPreset(preset: LightingPreset): void {
    if (preset === 'dusk') {
      this.bloomNode.strength.value = 0.28;
      this.bloomNode.radius.value = 0.46;
      this.bloomNode.threshold.value = 0.94;
    } else {
      this.bloomNode.strength.value = 0.08;
      this.bloomNode.radius.value = 0.32;
      this.bloomNode.threshold.value = 1.25;
    }
  }

  public render(): void {
    this.pipeline.render();
  }

  public dispose(): void {
    this.pipeline.dispose();
  }
}
