import * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  float,
  floor,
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

  // 每层约 4.2m 高的檐下洗墙射灯周期带（严格保持 smoothstep low < high 以符合 WGSL 规范）
  const floorCycle = fract(positionWorld.y.mul(0.24));
  const underEaveWash = float(1.0).sub(smoothstep(0.0, 0.55, floorCycle));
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
    side: THREE.DoubleSide,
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

  // 巴渝反宇飞檐小青瓦：顶面严格保持深炭青瓦质感（零暖黄自发光），仅最底侧檐腹保留极克制线性暖铜反光
  const tileUv = uv();
  const tileTex = texture(pack.tileAlbedo, tileUv).rgb;
  const tileNorm = texture(pack.tileNormal, tileUv);
  const tileRough = texture(pack.tileRoughness, tileUv).r;

  const eaveUnder = float(1.0).sub(smoothstep(-0.55, -0.15, normalWorld.y));
  const roofEmissive = vec3(0.85, 0.34, 0.06)
    .mul(eaveUnder)
    .mul(hydHeightBand.mul(0.7).add(0.3))
    .mul(0.024)
    .mul(uDusk);

  const roofMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.78,
    metalness: 0.06,
    envMapIntensity: 0.38,
    // 仰视 11 层大挑檐时渲染屋面底侧，确保每个飞檐翘角灯笼都清晰悬垂于实体瓦檐之下
    side: THREE.DoubleSide,
  });
  roofMaterial.name = 'Mat_HYD_GrayTileRoof_TSL';
  roofMaterial.colorNode = mix(
    tileTex.mul(vec3(0.34, 0.38, 0.45)),
    tileTex.mul(vec3(0.11, 0.13, 0.18)),
    uDusk,
  );
  roofMaterial.normalNode = normalMap(tileNorm, vec2(1.05, 1.05));
  roofMaterial.roughnessNode = clamp(
    mix(tileRough.mul(0.55).add(0.34), float(0.62), uWetness.mul(0.45)),
    0.58,
    0.92,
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

  // 吊脚楼暖光窗格：深木窗棂网格按视距平滑抗锯齿过渡，消除跨江与长焦视角下的高频摩尔纹闪烁
  const hydViewDist = length(cameraPosition.sub(positionWorld));
  const latticeAa = float(1.0).sub(smoothstep(55.0, 190.0, hydViewDist));
  const paneX = abs(fract(positionWorld.x.mul(1.15).add(positionWorld.z.mul(0.45))).sub(0.5));
  const paneY = abs(fract(positionWorld.y.mul(0.85)).sub(0.5));
  const rawLatticeMask = float(1.0)
    .sub(smoothstep(0.36, 0.46, paneX))
    .mul(float(1.0).sub(smoothstep(0.36, 0.46, paneY)));
  const latticeMask = mix(float(0.64), rawLatticeMask, latticeAa);

  const roomHash = fract(
    sin(
      floor(positionWorld.x.mul(0.32).add(positionWorld.z.mul(0.21)))
        .mul(127.1)
        .add(floor(positionWorld.y.mul(0.24)).mul(311.7)),
    ).mul(43758.5453),
  );
  // 在线性 HDR 空间严格拉开 30% 暗木未亮房 / 40% 深橘灯笼房 / 30% 暖金明房三档反差，防 ACES 漂成均质淡黄
  const warmCol = mix(vec3(0.92, 0.24, 0.02), vec3(1.0, 0.56, 0.10), roomHash);
  const roomLit = smoothstep(0.28, 0.42, roomHash);
  const roomIntensity = mix(float(0.012), float(0.16).add(roomHash.mul(0.56)), roomLit);

  const windowMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.26,
    metalness: 0.20,
    envMapIntensity: 0.75,
  });
  windowMaterial.name = 'Mat_HYD_WarmWindowGlow_TSL';
  windowMaterial.colorNode = mix(vec3(0.14, 0.16, 0.20), vec3(0.09, 0.06, 0.04), uDusk);
  windowMaterial.emissiveNode = warmCol
    .mul(roomIntensity)
    .mul(latticeMask.mul(0.9).add(0.1))
    .mul(mix(float(0.01), float(1.0), uDusk));

  let currentDusk = initialPreset === 'dusk';
  let currentWetness = 0;

  const syncMaterialEnv = (): void => {
    timberMaterial.envMapIntensity = currentDusk
      ? THREE.MathUtils.lerp(0.55, 0.98, currentWetness)
      : THREE.MathUtils.lerp(1.05, 1.55, currentWetness);
    roofMaterial.envMapIntensity = currentDusk
      ? THREE.MathUtils.lerp(0.28, 0.46, currentWetness)
      : THREE.MathUtils.lerp(1.05, 1.35, currentWetness);
    cliffMaterial.envMapIntensity = THREE.MathUtils.lerp(0.65, 1.35, currentWetness);
    windowMaterial.envMapIntensity = currentDusk ? 0.75 : 0.42;
  };

  const applyLightingPreset = (preset: LightingPreset): void => {
    currentDusk = preset === 'dusk';
    uDusk.value = currentDusk ? 1 : 0;
    syncMaterialEnv();
  };

  const setWeatherState = (wetness: number): void => {
    currentWetness = THREE.MathUtils.clamp(wetness, 0, 1);
    uWetness.value = currentWetness;
    syncMaterialEnv();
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
