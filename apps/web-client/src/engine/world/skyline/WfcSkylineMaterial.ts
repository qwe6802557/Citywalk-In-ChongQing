import * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  float,
  fract,
  length,
  mix,
  normalMap,
  normalWorld,
  normalize,
  positionWorld,
  pow,
  sin,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import type { CurtainWallPbrPack } from '@/engine/world/skyline/RafflesLightShowMaterial';
import type { LightingPreset } from '@/game/types';

/** 重庆环球金融中心 WFC（339m）与解放碑天际线动态轮廓材质控制句柄 */
export interface WfcSkylineController {
  readonly sapphireMaterial: MeshStandardNodeMaterial;
  readonly amberCrownMaterial: MeshStandardNodeMaterial;
  applyLightingPreset: (preset: LightingPreset) => void;
  setWeatherState: (wetness: number) => void;
  update: (elapsedSeconds: number) => void;
  dispose: () => void;
}

/**
 * 构建重庆环球金融中心 WFC（339m 渝中之巅）蓝宝石玻璃幕墙与三层鎏金皇冠的 WebGPU TSL 动态夜景材质：
 * - 复用精致细密的写字楼窗格贴图叠加 Google Flow 幕墙法线，彻底消除粗块拼缝；
 * - 暮色夜景激活深邃蓝宝石玻璃基底、精密办公灯火、自下而上金蓝流光环与高空皇冠呼吸脉动。
 */
export function createWfcSkylineMaterials(
  curtainPack: CurtainWallPbrPack,
  initialPreset: LightingPreset,
): WfcSkylineController {
  const uTime = uniform(0);
  const uDusk = uniform(initialPreset === 'dusk' ? 1 : 0);
  const uWetness = uniform(0);

  // WFC 塔身世界高程区间约 y ∈ [73m, 394m]
  const wfcHeightNorm = clamp(positionWorld.y.sub(76.0).div(318.0), 0.0, 1.0);
  const isVertical = float(1.0).sub(smoothstep(0.55, 0.78, abs(normalWorld.y)));

  const windowUv = uv();
  const detailUv = uv().mul(2.4);
  const winAlbedo = texture(curtainPack.facadeWindows.map, windowUv).rgb;
  const winEmissive = texture(curtainPack.facadeWindows.emissiveMap, windowUv).rgb;
  const wallNorm = texture(curtainPack.normal, detailUv);
  const wallRough = texture(curtainPack.roughness, detailUv).r;

  // 自下而上扫过 339m 蓝宝石塔身的金蓝流光带与锐利边缘棱线勾边
  const ascendPulse = pow(
    clamp(
      float(1.0).sub(abs(wfcHeightNorm.sub(fract(uTime.mul(0.15)))).mul(8.0)),
      0.0,
      1.0,
    ),
    2.5,
  );
  const wfcViewDist = length(cameraPosition.sub(positionWorld));
  const floorAa = float(1.0).sub(smoothstep(200.0, 620.0, wfcViewDist));
  const rawFloorMask = float(1.0).sub(
    smoothstep(0.16, 0.34, abs(fract(positionWorld.y.mul(0.28)).sub(0.5))),
  );
  const floorMask = mix(float(0.66), rawFloorMask, floorAa);
  const secondaryWave = sin(wfcHeightNorm.mul(10.0).sub(uTime.mul(1.25))).mul(0.5).add(0.5);
  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const edgeFresnel = pow(clamp(float(1.0).sub(abs(normalWorld.dot(viewDir))), 0.0, 1.0), 2.5);
  const upperAccent = smoothstep(0.22, 0.92, wfcHeightNorm);

  const sweepTint = mix(vec3(0.08, 0.76, 1.0), vec3(1.0, 0.76, 0.28), smoothstep(0.42, 0.90, wfcHeightNorm));
  const wfcEmissive = winEmissive
    .mul(isVertical)
    .mul(1.05)
    .add(sweepTint.mul(ascendPulse).mul(floorMask.mul(0.75).add(0.25)).mul(isVertical).mul(1.05))
    .add(vec3(0.12, 0.68, 1.0).mul(secondaryWave).mul(edgeFresnel).mul(isVertical).mul(0.56))
    .add(vec3(1.0, 0.76, 0.30).mul(upperAccent).mul(edgeFresnel).mul(isVertical).mul(0.48))
    .mul(uDusk);

  const sapphireMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.16,
    metalness: 0.72,
    envMapIntensity: 0.75,
  });
  sapphireMaterial.name = 'Mat_WFC_SapphireGlass_TSL';
  sapphireMaterial.colorNode = mix(
    winAlbedo.mul(vec3(0.52, 0.74, 0.96)),
    winAlbedo.mul(vec3(0.16, 0.28, 0.48)),
    uDusk,
  );
  sapphireMaterial.normalNode = normalMap(wallNorm, vec2(0.45, 0.45));
  sapphireMaterial.roughnessNode = clamp(
    mix(wallRough.mul(0.44).add(0.08), float(0.11), uWetness.mul(0.5)),
    0.07,
    0.44,
  );
  sapphireMaterial.emissiveNode = wfcEmissive;

  // Mat_Skyline_AmberGlow 区域智能分流：WFC 高空皇冠流光 / 国泰红金呼吸 / 桥面稳态暖金
  const isHighCrown = smoothstep(135.0, 175.0, positionWorld.y);
  const isBridgeZone = float(1.0).sub(smoothstep(-220.0, -140.0, positionWorld.z));
  const crownWave = sin(positionWorld.y.mul(0.08).sub(uTime.mul(1.9))).mul(0.5).add(0.5);
  const crownShimmer = mix(vec3(1.0, 0.70, 0.22), vec3(1.0, 0.92, 0.58), crownWave);
  const steadyBridgeGold = vec3(0.94, 0.58, 0.20);
  const guotaiWarmRed = vec3(0.98, 0.36, 0.18);

  const nonCrownCol = mix(guotaiWarmRed, steadyBridgeGold, isBridgeZone);
  const crownCol = mix(nonCrownCol, crownShimmer, isHighCrown);
  const crownGain = mix(float(0.98), float(1.14).add(crownWave.mul(0.36)), isHighCrown);

  const amberCrownMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.24,
    metalness: 0.16,
  });
  amberCrownMaterial.name = 'Mat_Skyline_AmberGlow_TSL';
  amberCrownMaterial.colorNode = mix(vec3(0.52, 0.50, 0.46), vec3(0.96, 0.78, 0.44), uDusk);
  amberCrownMaterial.emissiveNode = crownCol
    .mul(crownGain)
    .mul(mix(float(0.05), float(1.0), uDusk));

  const applyLightingPreset = (preset: LightingPreset): void => {
    const isDusk = preset === 'dusk';
    uDusk.value = isDusk ? 1 : 0;
    sapphireMaterial.envMapIntensity = isDusk ? 0.72 : 1.60;
  };

  const setWeatherState = (wetness: number): void => {
    uWetness.value = THREE.MathUtils.clamp(wetness, 0, 1);
  };

  applyLightingPreset(initialPreset);

  return {
    sapphireMaterial,
    amberCrownMaterial,
    applyLightingPreset,
    setWeatherState,
    update: (elapsedSeconds: number) => {
      uTime.value = elapsedSeconds;
    },
    dispose: () => {
      sapphireMaterial.dispose();
      amberCrownMaterial.dispose();
    },
  };
}
