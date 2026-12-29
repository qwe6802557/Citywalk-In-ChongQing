import * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  float,
  floor,
  fract,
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
import type { LightingPreset } from '@/game/types';

/** 洪崖洞 11 层吊脚楼 PBR 纹理集合（由 Google Flow 烘焙管线产出） */
export interface HongyadongPbrPack {
  timberAlbedo: THREE.Texture;
  timberNormal: THREE.Texture;
  timberRoughness: THREE.Texture;
  tileAlbedo: THREE.Texture;
  tileNormal: THREE.Texture;
  tileRoughness: THREE.Texture;
  cliffAlbedo: THREE.Texture;
  cliffNormal: THREE.Texture;
}

/** 洪崖洞 11 层吊脚楼「千与千寻」暖金洗墙灯 TSL 材质组控制句柄 */
export interface HongyadongGlowController {
  readonly timberMaterial: MeshStandardNodeMaterial;
  readonly roofMaterial: MeshStandardNodeMaterial;
  readonly cliffMaterial: MeshStandardNodeMaterial;
  readonly windowMaterial: MeshStandardNodeMaterial;
  applyLightingPreset: (preset: LightingPreset) => void;
  setWeatherState: (wetness: number) => void;
  dispose: () => void;
}

/**
 * 构建洪崖洞 11 层悬挑吊脚楼的 WebGPU TSL 暖金洗墙灯材质组：
 * - 漆木柱梁与飞檐小青瓦叠加自下而上的暖琥珀檐底洗墙泛光，告别夜景死黑轮廓
 * - 格栅窗面呈现深木窗棂分隔与逐间明暗温差层次，杜绝平涂亮黄大色块
 */
export function createHongyadongGlowMaterials(
  pack: HongyadongPbrPack,
  initialPreset: LightingPreset,
): HongyadongGlowController {
  const uDusk = uniform(initialPreset === 'dusk' ? 1 : 0);
  const uWetness = uniform(0);

  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const rimFresnel = pow(clamp(float(1.0).sub(abs(normalWorld.dot(viewDir))), 0.0, 1.0), 2.4);

  // 每层约 4.2m 高的檐下洗墙射灯周期带（楼层底部与飞檐下沿受光最暖）
  const floorCycle = fract(positionWorld.y.mul(0.24));
  const underEaveWash = smoothstep(0.55, 0.0, floorCycle);
  const upwardGrazing = clamp(float(1.0).sub(normalWorld.y.mul(0.85)), 0.15, 1.0);
  const hydHeightBand = smoothstep(14.0, 24.0, positionWorld.y).mul(
    float(1.0).sub(smoothstep(74.0, 86.0, positionWorld.y)),
  );

  // 巴渝深褐漆木柱梁与挑檐栏杆：保留木纹 PBR，夜间受层间暖金射灯洗亮
  const timberUv = uv();
  const timberTex = texture(pack.timberAlbedo, timberUv).rgb;
  const timberNorm = texture(pack.timberNormal, timberUv);
  const timberRough = texture(pack.timberRoughness, timberUv).r;

  const timberWashCol = mix(vec3(0.76, 0.24, 0.03), vec3(0.98, 0.50, 0.12), underEaveWash);
  const timberEmissive = timberWashCol
    .mul(timberTex.mul(0.82).add(0.18))
    .mul(underEaveWash.mul(0.72).add(0.28))
    .mul(upwardGrazing)
    .mul(hydHeightBand.mul(0.84).add(0.16))
    .mul(float(0.23).add(rimFresnel.mul(0.16)))
    .mul(uDusk);

  const timberMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.78,
    metalness: 0.06,
    envMapIntensity: 0.72,
  });
  timberMaterial.name = 'Mat_HYD_DarkTimber_TSL';
  timberMaterial.colorNode = mix(
    timberTex.mul(vec3(0.66, 0.51, 0.38)),
    timberTex.mul(vec3(0.52, 0.36, 0.24)),
    uDusk,
  );
  timberMaterial.normalNode = normalMap(timberNorm, vec2(0.85, 0.85));
  timberMaterial.roughnessNode = clamp(
    mix(timberRough.mul(0.78).add(0.14), float(0.28), uWetness.mul(0.65)),
    0.22,
    0.92,
  );
  timberMaterial.emissiveNode = timberEmissive;

  // 巴渝反宇飞檐小青瓦：翘角与檐底边缘泛暖琥珀反光，雨夜呈现温润瓦面镜光
  const tileUv = uv();
  const tileTex = texture(pack.tileAlbedo, tileUv).rgb;
  const tileNorm = texture(pack.tileNormal, tileUv);
  const tileRough = texture(pack.tileRoughness, tileUv).r;

  const eaveUnder = smoothstep(0.45, -0.35, normalWorld.y);
  const roofAmber = mix(vec3(0.68, 0.22, 0.04), vec3(0.96, 0.48, 0.12), eaveUnder.mul(0.6).add(rimFresnel.mul(0.4)));
  const roofEmissive = roofAmber
    .mul(eaveUnder.mul(0.68).add(rimFresnel.mul(0.28)).add(0.08))
    .mul(hydHeightBand.mul(0.85).add(0.15))
    .mul(0.20)
    .mul(uDusk);

  const roofMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.64,
    metalness: 0.12,
    envMapIntensity: 0.92,
  });
  roofMaterial.name = 'Mat_HYD_GrayTileRoof_TSL';
  roofMaterial.colorNode = tileTex.mul(vec3(0.37, 0.42, 0.49));
  roofMaterial.normalNode = normalMap(tileNorm, vec2(1.05, 1.05));
  roofMaterial.roughnessNode = clamp(
    mix(tileRough.mul(0.66).add(0.14), float(0.20), uWetness.mul(0.72)),
    0.16,
    0.85,
  );
  roofMaterial.emissiveNode = roofEmissive;

  // 洪崖洞临江条石崖壁底座：受滨江暖金泛光灯自下而上柔光照亮
  const cliffUv = uv();
  const cliffTex = texture(pack.cliffAlbedo, cliffUv).rgb;
  const cliffNorm = texture(pack.cliffNormal, cliffUv);
  const cliffUpFade = float(1.0).sub(smoothstep(14.0, 42.0, positionWorld.y));
  const cliffEmissive = vec3(0.92, 0.50, 0.16)
    .mul(cliffTex.mul(0.7).add(0.3))
    .mul(cliffUpFade.mul(0.72).add(0.28))
    .mul(0.24)
    .mul(uDusk);

  const cliffMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.90,
    metalness: 0.04,
    envMapIntensity: 0.65,
  });
  cliffMaterial.name = 'Mat_HYD_CliffStone_TSL';
  cliffMaterial.colorNode = cliffTex.mul(vec3(0.52, 0.48, 0.44));
  cliffMaterial.normalNode = normalMap(cliffNorm, vec2(0.90, 0.90));
  cliffMaterial.roughnessNode = clamp(mix(float(0.90), float(0.36), uWetness), 0.30, 0.95);
  cliffMaterial.emissiveNode = cliffEmissive;

  // 吊脚楼暖光窗格：深木窗棂网格 + 逐间色温与亮度起伏，呈现立体灯火质感
  const paneX = abs(fract(positionWorld.x.mul(1.15).add(positionWorld.z.mul(0.45))).sub(0.5));
  const paneY = abs(fract(positionWorld.y.mul(0.85)).sub(0.5));
  const latticeMask = float(1.0)
    .sub(smoothstep(0.36, 0.46, paneX))
    .mul(float(1.0).sub(smoothstep(0.36, 0.46, paneY)));

  const roomHash = fract(
    sin(floor(positionWorld.x.mul(0.32)).mul(127.1).add(floor(positionWorld.y.mul(0.24)).mul(311.7)))
      .mul(43758.5453),
  );
  const warmCol = mix(vec3(1.0, 0.56, 0.16), vec3(1.0, 0.84, 0.44), roomHash);
  const roomIntensity = float(0.68).add(roomHash.mul(0.52));

  const windowMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.26,
    metalness: 0.20,
    envMapIntensity: 0.85,
  });
  windowMaterial.name = 'Mat_HYD_WarmWindowGlow_TSL';
  windowMaterial.colorNode = mix(vec3(0.14, 0.16, 0.20), vec3(0.96, 0.70, 0.32), uDusk);
  windowMaterial.emissiveNode = warmCol
    .mul(roomIntensity)
    .mul(latticeMask.mul(0.84).add(0.16))
    .mul(1.18)
    .mul(mix(float(0.02), float(1.0), uDusk));

  const applyLightingPreset = (preset: LightingPreset): void => {
    const isDusk = preset === 'dusk';
    uDusk.value = isDusk ? 1 : 0;
    timberMaterial.envMapIntensity = isDusk ? 0.65 : 1.05;
    roofMaterial.envMapIntensity = isDusk ? 0.85 : 1.35;
    windowMaterial.envMapIntensity = isDusk ? 0.85 : 0.42;
  };

  const setWeatherState = (wetness: number): void => {
    const w = THREE.MathUtils.clamp(wetness, 0, 1);
    uWetness.value = w;
    timberMaterial.envMapIntensity = THREE.MathUtils.lerp(0.72, 1.55, w);
    roofMaterial.envMapIntensity = THREE.MathUtils.lerp(0.92, 1.85, w);
    cliffMaterial.envMapIntensity = THREE.MathUtils.lerp(0.65, 1.55, w);
  };

  applyLightingPreset(initialPreset);

  return {
    timberMaterial,
    roofMaterial,
    cliffMaterial,
    windowMaterial,
    applyLightingPreset,
    setWeatherState,
    dispose: () => {
      timberMaterial.dispose();
      roofMaterial.dispose();
      cliffMaterial.dispose();
      windowMaterial.dispose();
    },
  };
}
