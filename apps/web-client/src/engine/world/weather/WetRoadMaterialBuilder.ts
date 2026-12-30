import * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  cos,
  float,
  floor,
  fract,
  length,
  mix,
  normalMap,
  normalize,
  positionWorld,
  pow,
  sin,
  smoothstep,
  texture,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import type { LightingPreset } from '@/game/types';

/** 湿滑反光沥青/桥面 TSL 材质实时控制句柄 */
export interface WetRoadSurfaceController {
  readonly material: MeshStandardNodeMaterial;
  applyLightingPreset: (preset: LightingPreset) => void;
  setWeatherState: (wetness: number, rainIntensity: number) => void;
  update: (elapsedSeconds: number) => void;
  dispose: () => void;
}

/**
 * 构建基于 WebGPU/WebGL2 双后端 TSL 的山城动态湿滑反光沥青路面材质
 * - 接入 Google Flow 生成并无缝化处理的玄武岩沥青反照率、法线与粗糙度贴图
 * - 随 wetness 实时加深湿润多孔沥青反照率、生成世界空间有机积水镜面（roughness 降至 0.045）并叠加同心雨滴涟漪法线
 */
export function createWetAsphaltRoadMaterial(
  albedoTex: THREE.Texture,
  normalTex: THREE.Texture,
  roughnessTex: THREE.Texture,
  initialPreset: LightingPreset,
): WetRoadSurfaceController {
  const uTime = uniform(0);
  const uWetness = uniform(0);
  const uRainIntensity = uniform(0);
  const uDusk = uniform(initialPreset === 'dusk' ? 1 : 0);

  const worldXZ = positionWorld.xz;
  const roadUv = worldXZ.mul(1 / 7.5);

  const baseAlbedo = texture(albedoTex, roadUv).rgb;
  const baseRough = texture(roughnessTex, roadUv).r;
  const baseNormalSample = texture(normalTex, roadUv);

  // 多频非谐波世界空间有机积水分布场，确保长跨度干道与千厮门桥面自然形成错落水洼
  const pWaveA = sin(worldXZ.x.mul(0.085).add(worldXZ.y.mul(0.062)));
  const pWaveB = cos(worldXZ.x.mul(0.165).sub(worldXZ.y.mul(0.128)));
  const pWaveC = sin(worldXZ.x.mul(0.31).add(worldXZ.y.mul(0.27)));
  const puddleField = pWaveA.mul(0.48).add(pWaveB.mul(0.34)).add(pWaveC.mul(0.18));
  const puddleMask = smoothstep(0.12, 0.56, puddleField).mul(uWetness);

  // 日间干燥沥青呈现真实风化浅灰质感以清晰承接人影与桥塔影；湿润多孔沥青与积水区压暗凸显灯火镜面反射
  const dryDayLift = mix(float(1.32), float(1.0), uDusk);
  const dampFactor = mix(dryDayLift, float(0.52), uWetness);
  const puddleDarken = mix(dampFactor, float(0.36), puddleMask);
  const wetColorNode = baseAlbedo.mul(puddleDarken);

  // 粗糙度：干燥保持矿料粗糙感，湿润降至 0.24，积水区光滑至 0.045 呈清澈倒影
  const dryRough = clamp(baseRough.mul(0.95), 0.62, 0.94);
  const dampRough = mix(dryRough, float(0.24), uWetness);
  const finalRough = mix(dampRough, float(0.045), puddleMask);

  // 积水内动态同心雨滴涟漪（每 1.65m 网格独立随机相位扩散，避免全局同步闪烁）
  const cellScale = worldXZ.mul(0.62);
  const cellId = floor(cellScale);
  const cellLocal = fract(cellScale).sub(0.5);
  const cellHash = fract(sin(cellId.x.mul(127.1).add(cellId.y.mul(311.7))).mul(43758.5453));
  const ripplePhase = fract(uTime.mul(1.55).add(cellHash));
  const distToCenter = length(cellLocal);
  const ringRadius = ripplePhase.mul(0.46);
  const ringBand = float(1.0).sub(smoothstep(0.0, 0.085, abs(distToCenter.sub(ringRadius))));
  const ringFade = float(1.0).sub(ripplePhase);
  const rippleWave = sin(distToCenter.sub(ringRadius).mul(52.0)).mul(ringBand).mul(ringFade);
  const rippleDir = cellLocal.mul(rippleWave).mul(puddleMask).mul(uRainIntensity).mul(0.45);

  const dryNormalStrength = mix(float(0.68), float(0.12), puddleMask);
  const perturbedNormalTex = vec3(
    clamp(baseNormalSample.r.add(rippleDir.x), 0.0, 1.0),
    clamp(baseNormalSample.g.add(rippleDir.y), 0.0, 1.0),
    baseNormalSample.b,
  );

  // 暮色雨夜积水映射城市暖琥珀路灯与赛博青霓虹掠射反光，让湿滑沥青拥有真实水膜质感
  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const roadFresnel = pow(clamp(float(1.0).sub(abs(viewDir.y)), 0.0, 1.0), 2.1);
  const neonMix = sin(worldXZ.x.mul(0.055).sub(worldXZ.y.mul(0.048))).mul(0.5).add(0.5);
  const cityPuddleCol = mix(vec3(0.96, 0.50, 0.14), vec3(0.24, 0.62, 0.94), neonMix.mul(0.45));
  const rippleHighlight = float(1.0).add(abs(rippleWave).mul(0.65));
  const puddleSheen = cityPuddleCol
    .mul(puddleMask)
    .mul(roadFresnel.mul(0.76).add(0.24))
    .mul(rippleHighlight)
    .mul(0.24)
    .mul(uDusk);

  const material = new MeshStandardNodeMaterial({
    color: '#ffffff',
    metalness: 0.08,
    roughness: 0.85,
    envMapIntensity: 0.8,
  });
  material.name = 'Mat_Road_WetAsphalt_TSL';
  material.colorNode = wetColorNode;
  material.roughnessNode = finalRough;
  material.normalNode = normalMap(perturbedNormalTex, vec2(dryNormalStrength));
  material.emissiveNode = puddleSheen;

  let currentPreset: LightingPreset = initialPreset;
  let currentWetness = 0;

  const syncEnvIntensity = (): void => {
    const dryEnv = currentPreset === 'dusk' ? 0.85 : 0.72;
    const wetEnv = currentPreset === 'dusk' ? 2.75 : 2.05;
    material.envMapIntensity = THREE.MathUtils.lerp(dryEnv, wetEnv, currentWetness);
    material.metalness = THREE.MathUtils.lerp(0.06, 0.24, currentWetness);
    uDusk.value = currentPreset === 'dusk' ? 1 : 0;
  };

  syncEnvIntensity();

  return {
    material,
    applyLightingPreset: (preset: LightingPreset) => {
      currentPreset = preset;
      syncEnvIntensity();
    },
    setWeatherState: (wetness: number, rainIntensity: number) => {
      currentWetness = THREE.MathUtils.clamp(wetness, 0, 1);
      uWetness.value = currentWetness;
      uRainIntensity.value = THREE.MathUtils.clamp(rainIntensity, 0, 1);
      syncEnvIntensity();
    },
    update: (elapsedSeconds: number) => {
      uTime.value = elapsedSeconds;
    },
    dispose: () => {
      material.dispose();
    },
  };
}
