import type * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  float,
  length,
  mix,
  normalMap,
  normalize,
  positionWorld,
  smoothstep,
  texture,
  uniform,
  vec2,
} from 'three/tsl';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import type { LightingPreset } from '@/game/types';

/** 嘉陵江与长江抗摩尔纹 TSL 水体材质句柄 */
export interface WaterSurfaceController {
  readonly material: MeshStandardNodeMaterial;
  applyLightingPreset: (preset: LightingPreset) => void;
  update: (elapsedSeconds: number) => void;
  dispose: () => void;
}

/**
 * 构建基于 WebGPU/WebGL2 双后端 TSL 的两江抗摩尔纹水体材质
 * 通过非谐波双尺度旋转滚动采样破除远景周期平铺，结合视距与掠射角衰减法线并按 Toksvig 原理展宽远景粗糙度
 */
export function createAntiMoireWaterMaterial(
  waterNormalTex: THREE.Texture,
  initialPreset: LightingPreset,
): WaterSurfaceController {
  const uTime = uniform(0);

  const worldXZ = positionWorld.xz;
  const uvPrimary = worldXZ
    .mul(1 / 46)
    .add(vec2(uTime.mul(0.014), uTime.mul(0.009)));

  // 次级波层旋转约 37° 并采用非公倍数波长（113m），消除宽阔江面的重复网格感
  const rotX = worldXZ.x.mul(0.7986).sub(worldXZ.y.mul(0.6018));
  const rotZ = worldXZ.x.mul(0.6018).add(worldXZ.y.mul(0.7986));
  const uvSecondary = vec2(rotX, rotZ)
    .mul(1 / 113)
    .add(vec2(uTime.mul(-0.008), uTime.mul(0.011)));

  const samplePrimary = texture(waterNormalTex, uvPrimary);
  const sampleSecondary = texture(waterNormalTex, uvSecondary);
  const blendedNormalTex = mix(samplePrimary, sampleSecondary, 0.48);

  const viewVec = cameraPosition.sub(positionWorld);
  const viewDist = length(viewVec);
  const ndotv = abs(normalize(viewVec).y);

  const distFade = float(1.0).sub(smoothstep(85.0, 520.0, viewDist));
  const grazingFade = smoothstep(0.03, 0.32, ndotv);
  const antiAliasWeight = clamp(distFade.mul(grazingFade), 0.09, 1.0);

  const material = new MeshStandardNodeMaterial({
    color: '#102438',
    metalness: 0.38,
    roughness: 0.12,
    envMapIntensity: 2.1,
  });
  material.name = 'Mat_TwoRivers_Water_TSL';
  material.normalNode = normalMap(blendedNormalTex, vec2(antiAliasWeight.mul(0.42)));
  material.roughnessNode = mix(float(0.24), float(0.09), antiAliasWeight);

  const applyLightingPreset = (preset: LightingPreset): void => {
    const isDusk = preset === 'dusk';
    material.color.set(isDusk ? '#102438' : '#235978');
    material.envMapIntensity = isDusk ? 2.1 : 1.55;
  };

  applyLightingPreset(initialPreset);

  return {
    material,
    applyLightingPreset,
    update: (elapsedSeconds: number) => {
      uTime.value = elapsedSeconds;
    },
    dispose: () => {
      material.dispose();
    },
  };
}
