import * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  cos,
  dot,
  float,
  length,
  mix,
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
import { MeshBasicNodeMaterial } from 'three/webgpu';
import type { LightingPreset } from '@/game/types';

/** 嘉陵江与长江抗摩尔纹动态 TSL 水体材质句柄 */
export interface WaterSurfaceController {
  readonly material: MeshBasicNodeMaterial;
  applyLightingPreset: (preset: LightingPreset) => void;
  setWeatherState: (wetness: number, rainIntensity: number) => void;
  update: (elapsedSeconds: number) => void;
  dispose: () => void;
}

/**
 * 构建基于 WebGPU/WebGL2 双后端 TSL 的两江解析式动态水体材质：
 * - 三尺度非谐波定向水流法线波纹（宏观江涌 + 37°交叉中浪 + 近景风纹），兼顾近景灵动与远景零摩尔纹
 * - 解析光照彻底规避低仰角 PBR/PMREM 天空与太阳镜面发白眩光：日间呈现通透翡翠青江水与日光波光，
 *   暮色严格锁深黑曜靛蓝水底，清晰托出两江四岸高饱和霓虹垂直倒影光柱与渡轮开尔文白浪
 */
export function createAntiMoireWaterMaterial(
  waterNormalTex: THREE.Texture,
  initialPreset: LightingPreset,
): WaterSurfaceController {
  const uTime = uniform(0);
  const uDuskWeight = uniform(initialPreset === 'dusk' ? 1 : 0);
  const uWetness = uniform(0);
  const uRainIntensity = uniform(0);

  const worldXZ = positionWorld.xz;

  // 主流波层沿嘉陵江/长江流向平稳推进
  const uvPrimary = worldXZ
    .mul(1 / 48)
    .add(vec2(uTime.mul(0.018), uTime.mul(0.011)));

  // 次级交叉波层旋转 37° 且采用非公倍数波长（117m），破除大江面周期重复网格
  const rot1X = worldXZ.x.mul(0.7986).sub(worldXZ.y.mul(0.6018));
  const rot1Z = worldXZ.x.mul(0.6018).add(worldXZ.y.mul(0.7986));
  const uvSecondary = vec2(rot1X, rot1Z)
    .mul(1 / 117)
    .add(vec2(uTime.mul(-0.009), uTime.mul(0.013)));

  // 近景高频风致毛细涟漪（旋转 -24°，波长 17m，仅在近中景生效避免远景闪烁）
  const rot2X = worldXZ.x.mul(0.9135).add(worldXZ.y.mul(0.4067));
  const rot2Z = worldXZ.x.mul(-0.4067).add(worldXZ.y.mul(0.9135));
  const uvFine = vec2(rot2X, rot2Z)
    .mul(1 / 17)
    .add(vec2(uTime.mul(0.032), uTime.mul(-0.024)));

  const viewVec = cameraPosition.sub(positionWorld);
  const viewDist = length(viewVec);
  const viewDir = normalize(viewVec);
  const ndotv = abs(viewDir.y);

  const distFade = float(1.0).sub(smoothstep(90.0, 620.0, viewDist));
  const fineFade = float(1.0).sub(smoothstep(28.0, 185.0, viewDist));
  const grazingFade = smoothstep(0.025, 0.30, ndotv);
  const antiAliasWeight = clamp(distFade.mul(grazingFade), 0.12, 1.0);

  const samplePrimary = texture(waterNormalTex, uvPrimary);
  const sampleSecondary = texture(waterNormalTex, uvSecondary);
  const sampleFine = texture(waterNormalTex, uvFine);
  const macroNormal = mix(samplePrimary, sampleSecondary, 0.46);
  const blendedNormalTex = mix(macroNormal, sampleFine, fineFade.mul(0.26));

  // 雨天江面有机高频雨滴涟漪
  const uvRainA = worldXZ
    .mul(1 / 11.5)
    .add(vec2(uTime.mul(0.055), uTime.mul(-0.048)));
  const uvRainB = vec2(rot1X, rot1Z)
    .mul(1 / 16.3)
    .add(vec2(uTime.mul(-0.042), uTime.mul(0.061)));
  const rainNoiseTex = mix(texture(waterNormalTex, uvRainA), texture(waterNormalTex, uvRainB), 0.5);
  const rainRippleWeight = uRainIntensity.mul(fineFade);
  const finalNormalTex = mix(blendedNormalTex, rainNoiseTex, rainRippleWeight.mul(0.42));

  // 重构平滑扰动水波法线（限制掠射幅度防止远处噪声）
  const normScale = antiAliasWeight.mul(float(0.36).add(rainRippleWeight.mul(0.14)));
  const waveN = normalize(
    vec3(
      finalNormalTex.r.sub(0.5).mul(2.0).mul(normScale),
      float(1.0),
      finalNormalTex.g.sub(0.5).mul(2.0).mul(normScale),
    ),
  );

  // 克制 Fresnel 水体渐变：白天深翡翠青江水，暮色严格锁深黑曜靛蓝，绝不在低仰角发白泛粉
  const fresnel = pow(clamp(float(1.0).sub(ndotv), 0.0, 1.0), 3.0);
  const deepDayCol = vec3(0.015, 0.088, 0.135);
  const horizonDayCol = vec3(0.095, 0.235, 0.335);
  const deepDuskCol = vec3(0.012, 0.022, 0.054);
  const horizonDuskCol = vec3(0.036, 0.054, 0.112);

  const dayWaterCol = mix(deepDayCol, horizonDayCol, fresnel.mul(0.66));
  const duskWaterCol = mix(deepDuskCol, horizonDuskCol, fresnel.mul(0.54));
  const waterBaseCol = mix(dayWaterCol, duskWaterCol, uDuskWeight);

  // 日间域扭曲非规则三频江涌波纹（叠加低频空间相位扭曲与远距柔化，彻底破除正交棋盘格平铺感）
  const waveWarp = sin(worldXZ.x.mul(0.023).sub(worldXZ.y.mul(0.019))).mul(3.4)
    .add(cos(worldXZ.x.mul(0.011).add(worldXZ.y.mul(0.027))).mul(2.6));
  const dayMacroA = sin(worldXZ.x.mul(0.11).add(worldXZ.y.mul(0.07)).add(waveWarp).add(uTime.mul(1.35)));
  const dayMacroB = cos(worldXZ.x.mul(-0.05).add(worldXZ.y.mul(0.15)).sub(waveWarp.mul(0.7)).sub(uTime.mul(1.05)));
  const dayMacroC = sin(worldXZ.x.mul(0.26).sub(worldXZ.y.mul(0.21)).add(waveWarp.mul(0.45)).add(uTime.mul(1.95)));
  const dayWaveField = dayMacroA.mul(0.45).add(dayMacroB.mul(0.35)).add(dayMacroC.mul(0.2)).mul(0.5).add(0.5);
  const dayWaveAmp = mix(float(0.06), float(0.18), distFade);
  const dayWaveContrast = float(1.0).add(dayWaveField.sub(0.5).mul(2.0).mul(dayWaveAmp));

  // 日间自然太阳高光、晴空法线天光碎波反射与暮色克制晚霞波峰微光
  const daySunDir = normalize(vec3(0.48, 0.72, 0.36));
  const halfVec = normalize(viewDir.add(daySunDir));
  const sunSpec = pow(clamp(dot(waveN, halfVec), 0.0, 1.0), 42.0)
    .mul(float(0.42).add(dayWaveField.mul(0.35)))
    .mul(float(1.0).sub(uDuskWeight));
  const waveCrest = clamp(dot(waveN, normalize(vec3(0.35, 0.9, 0.25))), 0.0, 1.0);
  const subtleWaveShade = mix(
    mix(float(0.84), float(1.12), waveCrest).mul(dayWaveContrast),
    mix(float(0.84), float(1.12), waveCrest),
    uDuskWeight,
  );

  const slopeSparkle = clamp(
    abs(finalNormalTex.r.sub(0.5)).add(abs(finalNormalTex.g.sub(0.5))).mul(2.4),
    0.0,
    1.0,
  );
  const dayGlintBand = smoothstep(0.56, 0.95, dayWaveField);
  const daySkyShimmer = vec3(0.42, 0.70, 0.88)
    .mul(dayGlintBand.mul(0.72).add(pow(slopeSparkle, 1.3).mul(0.38)))
    .mul(fresnel.mul(0.65).add(0.22))
    .mul(0.34)
    .mul(float(1.0).sub(uDuskWeight));
  const wetBoost = float(1.0).add(uWetness.mul(0.32));
  const duskWaveGlint = vec3(0.06, 0.32, 0.58)
    .mul(pow(slopeSparkle, 1.65))
    .mul(fresnel.mul(0.55).add(0.22))
    .mul(distFade.mul(0.75).add(0.25))
    .mul(0.28)
    .mul(uDuskWeight);

  // 两江四岸地标分区非周期倒影：严格按地标物理方位单调渐变（零全城周期 sin 彩虹斑马纹），保持纯净饱和水波倒影
  const camToWaterXZ = normalize(worldXZ.sub(cameraPosition.xz).add(vec2(0.0001, 0.0001)));
  const wavePerturb = finalNormalTex.r.sub(0.5).mul(0.052).add(finalNormalTex.g.sub(0.5).mul(0.04));
  const waterSlice = sin(
    worldXZ.x.mul(0.42).add(worldXZ.y.mul(0.38)).sub(uTime.mul(3.2)).add(finalNormalTex.r.mul(16.0)),
  )
    .mul(0.5)
    .add(0.5);
  const rippleStreaks = smoothstep(0.28, 0.90, waterSlice).mul(0.88).add(0.12);
  const midFarWaterMask = smoothstep(22.0, 95.0, viewDist);

  const buildReflectionColumn = (
    targetX: number,
    targetZ: number,
    conePower: number,
    nearFade: number,
    farFade: number,
  ) => {
    const toLandmarkXZ = vec2(float(targetX).sub(cameraPosition.x), float(targetZ).sub(cameraPosition.z));
    const landmarkDir = normalize(toLandmarkXZ.add(vec2(0.0001, 0.0001)));
    const align = clamp(dot(camToWaterXZ, landmarkDir).add(wavePerturb), 0.0, 1.0);
    const colBeam = pow(align, conePower);
    const distToLm = length(worldXZ.sub(vec2(targetX, targetZ)));
    const poolFade = float(1.0).sub(smoothstep(nearFade, farFade, distToLm));
    return colBeam.mul(poolFade);
  };

  // 来福士沿 8 塔朝天门江岸非周期单调三色渐变（西翼翡翠青 -> 中轴琥珀金 -> 东翼赛博洋红）
  const rfcSpan = clamp(worldXZ.x.sub(440.0).div(360.0), 0.0, 1.0);
  const rfcWest = float(1.0).sub(smoothstep(0.28, 0.48, rfcSpan));
  const rfcMid = smoothstep(0.28, 0.48, rfcSpan).mul(float(1.0).sub(smoothstep(0.62, 0.80, rfcSpan)));
  const rfcEast = smoothstep(0.62, 0.80, rfcSpan);
  const rfcPalette = vec3(0.0, 0.90, 0.86)
    .mul(rfcWest)
    .add(vec3(1.0, 0.48, 0.04).mul(rfcMid))
    .add(vec3(0.96, 0.14, 0.54).mul(rfcEast));

  const rafflesEnv = buildReflectionColumn(620.0, -495.0, 18.0, 80.0, 1320.0);
  const rafflesCol = rfcPalette.mul(rafflesEnv).mul(1.22);

  // 江北嘴北岸单调蓝绿天际倒影
  const jbzSpan = clamp(worldXZ.x.add(360.0).div(520.0), 0.0, 1.0);
  const jbzPalette = mix(vec3(0.06, 0.54, 1.0), vec3(0.02, 0.86, 0.78), jbzSpan);
  const jbzEnv = buildReflectionColumn(-110.0, -1040.0, 18.0, 85.0, 1150.0);
  const jbzCol = jbzPalette.mul(jbzEnv).mul(0.92);

  const hydCol = vec3(1.0, 0.44, 0.05)
    .mul(buildReflectionColumn(-168.0, -173.0, 24.0, 75.0, 780.0))
    .mul(0.98);
  const qsmCol = vec3(0.96, 0.14, 0.08)
    .mul(buildReflectionColumn(-167.0, -496.0, 32.0, 60.0, 680.0))
    .mul(0.76);
  // 广域两江夜色环境天光反射（克制深靛青底，绝不沿江面产生周期性彩色斑马条纹）
  const ambientShoreNeon = vec3(0.06, 0.28, 0.46)
    .mul(fresnel.mul(0.56).add(0.18))
    .mul(0.24);

  const rawRefl = rafflesCol
    .add(jbzCol)
    .add(hydCol)
    .add(qsmCol)
    .add(ambientShoreNeon)
    .mul(rippleStreaks)
    .mul(midFarWaterMask);
  const skylineWaterReflection = rawRefl
    .div(rawRefl.add(vec3(0.52, 0.52, 0.52)))
    .mul(0.64)
    .mul(uDuskWeight)
    .mul(wetBoost);

  const rainSparkle = vec3(0.30, 0.46, 0.66)
    .mul(slopeSparkle)
    .mul(rainRippleWeight)
    .mul(fresnel.mul(0.45).add(0.18))
    .mul(0.12);

  const finalWaterColor = waterBaseCol
    .mul(subtleWaveShade)
    .add(vec3(0.98, 0.94, 0.84).mul(sunSpec))
    .add(daySkyShimmer)
    .add(duskWaveGlint)
    .add(skylineWaterReflection)
    .add(rainSparkle);

  const material = new MeshBasicNodeMaterial({
    color: '#ffffff',
  });
  material.name = 'Mat_TwoRivers_Water_TSL';
  material.colorNode = finalWaterColor;

  const applyLightingPreset = (preset: LightingPreset): void => {
    uDuskWeight.value = preset === 'dusk' ? 1 : 0;
  };

  const setWeatherState = (wetness: number, rainIntensity: number): void => {
    uWetness.value = THREE.MathUtils.clamp(wetness, 0, 1);
    uRainIntensity.value = THREE.MathUtils.clamp(rainIntensity, 0, 1);
  };

  applyLightingPreset(initialPreset);

  return {
    material,
    applyLightingPreset,
    setWeatherState,
    update: (elapsedSeconds: number) => {
      uTime.value = elapsedSeconds;
    },
    dispose: () => {
      material.dispose();
    },
  };
}
