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

/** 嘉陵江与长江抗摩尔纹动态 TSL 水体材质句柄 */
export interface WaterSurfaceController {
  readonly material: MeshStandardNodeMaterial;
  applyLightingPreset: (preset: LightingPreset) => void;
  setWeatherState: (wetness: number, rainIntensity: number) => void;
  update: (elapsedSeconds: number) => void;
  dispose: () => void;
}

/**
 * 构建基于 WebGPU/WebGL2 双后端 TSL 的两江动态水体材质：
 * - 三尺度非谐波定向水流法线波纹（宏观江涌 + 37°交叉中浪 + 近景风纹），兼顾近景灵动与远景零摩尔纹
 * - Schlick Fresnel 视角渐变水色 + 暮色/雨夜两岸城市灯火波面闪烁倒影
 * - 细雨天气实时叠加江面雨滴微涟漪与高光湿润反射增强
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
  const ndotv = abs(normalize(viewVec).y);

  const distFade = float(1.0).sub(smoothstep(90.0, 560.0, viewDist));
  const fineFade = float(1.0).sub(smoothstep(28.0, 185.0, viewDist));
  const grazingFade = smoothstep(0.025, 0.30, ndotv);
  const antiAliasWeight = clamp(distFade.mul(grazingFade), 0.10, 1.0);

  const samplePrimary = texture(waterNormalTex, uvPrimary);
  const sampleSecondary = texture(waterNormalTex, uvSecondary);
  const sampleFine = texture(waterNormalTex, uvFine);
  const macroNormal = mix(samplePrimary, sampleSecondary, 0.46);
  const blendedNormalTex = mix(macroNormal, sampleFine, fineFade.mul(0.26));

  // 雨天江面有机高频雨滴涟漪：复用非谐波双层快速滚动噪声法线，彻底避免规则三角函数网格感
  const uvRainA = worldXZ
    .mul(1 / 11.5)
    .add(vec2(uTime.mul(0.055), uTime.mul(-0.048)));
  const uvRainB = vec2(rot1X, rot1Z)
    .mul(1 / 16.3)
    .add(vec2(uTime.mul(-0.042), uTime.mul(0.061)));
  const rainNoiseTex = mix(texture(waterNormalTex, uvRainA), texture(waterNormalTex, uvRainB), 0.5);
  const rainRippleWeight = uRainIntensity.mul(fineFade);
  const finalNormalTex = mix(blendedNormalTex, rainNoiseTex, rainRippleWeight.mul(0.42));

  // Schlick Fresnel 掠射角水色渐变：白天深沉翡翠青江水（拉清与苍白雾天分界），暮色压深至黑曜蓝突显四岸霓虹倒影
  const fresnel = pow(clamp(float(1.0).sub(ndotv), 0.0, 1.0), 3.4);
  const deepDayCol = vec3(0.025, 0.145, 0.205);
  const horizonDayCol = vec3(0.085, 0.235, 0.335);
  const deepDuskCol = vec3(0.012, 0.028, 0.068);
  const horizonDuskCol = vec3(0.045, 0.065, 0.135);

  const dayWaterCol = mix(deepDayCol, horizonDayCol, fresnel.mul(0.72));
  const duskWaterCol = mix(deepDuskCol, horizonDuskCol, fresnel.mul(0.78));
  const waterBaseCol = mix(dayWaterCol, duskWaterCol, uDuskWeight);

  // 暮色与雨夜江面波峰碎金倒影：结合有机法线坡度与掠射 Fresnel 形成自然流动的城市灯火波光
  const slopeSparkle = clamp(
    abs(finalNormalTex.r.sub(0.5)).add(abs(finalNormalTex.g.sub(0.5))).mul(2.5),
    0.0,
    1.0,
  );
  const shimmerMask = pow(slopeSparkle, 2.0)
    .mul(fresnel.mul(0.85).add(0.15))
    .mul(distFade.mul(0.75).add(0.25));
  const wetBoost = float(1.0).add(uWetness.mul(0.45));
  const amberGlint = vec3(0.96, 0.58, 0.22).mul(shimmerMask).mul(0.26).mul(uDuskWeight).mul(wetBoost);

  // 视角对齐的两江四岸霓虹垂直倒影光柱（来福士八塔、江北嘴十联屏+大剧院、洪崖洞金瀑、千厮门朱红桥塔）
  const camToWaterXZ = normalize(worldXZ.sub(cameraPosition.xz).add(vec2(0.0001, 0.0001)));
  const wavePerturb = finalNormalTex.r.sub(0.5).mul(0.24).add(finalNormalTex.g.sub(0.5).mul(0.16));
  const waterSlice = sin(
    worldXZ.x.mul(0.085).add(worldXZ.y.mul(0.075)).sub(uTime.mul(2.1)).add(finalNormalTex.r.mul(10.0)),
  )
    .mul(0.5)
    .add(0.5);
  const streakGain = waterSlice.mul(0.68).add(0.32).mul(fresnel.mul(0.75).add(0.25));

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

  const cyclePhase = uTime.mul(0.1745);
  const rafflesTint = mix(
    vec3(0.06, 0.84, 1.0),
    mix(vec3(0.96, 0.22, 0.72), vec3(1.0, 0.72, 0.20), sin(cyclePhase).mul(0.5).add(0.5)),
    cos(cyclePhase).mul(0.5).add(0.5),
  );
  const jbzTint = mix(vec3(0.04, 0.92, 0.68), vec3(0.96, 0.42, 0.78), sin(cyclePhase.add(1.2)).mul(0.5).add(0.5));

  const rafflesCol = rafflesTint
    .mul(buildReflectionColumn(625.0, -525.0, 16.0, 180.0, 1050.0))
    .mul(1.65);
  const jbzCol = jbzTint
    .mul(buildReflectionColumn(-110.0, -1040.0, 13.0, 180.0, 960.0))
    .mul(1.35);
  const hydCol = vec3(1.0, 0.58, 0.14)
    .mul(buildReflectionColumn(-168.0, -173.0, 15.0, 100.0, 620.0))
    .mul(1.48);
  const qsmCol = vec3(0.96, 0.24, 0.16)
    .mul(buildReflectionColumn(-167.0, -496.0, 22.0, 80.0, 560.0))
    .mul(1.15);

  const skylineWaterReflection = rafflesCol
    .add(jbzCol)
    .add(hydCol)
    .add(qsmCol)
    .mul(streakGain)
    .mul(shimmerMask.mul(0.45).add(0.55))
    .mul(1.58)
    .mul(uDuskWeight)
    .mul(wetBoost);

  const rainSparkle = vec3(0.38, 0.54, 0.72)
    .mul(slopeSparkle)
    .mul(rainRippleWeight)
    .mul(fresnel.mul(0.55).add(0.2))
    .mul(0.14);

  const material = new MeshStandardNodeMaterial({
    color: '#ffffff',
    metalness: 0.42,
    roughness: 0.11,
    envMapIntensity: 1.05,
  });
  material.name = 'Mat_TwoRivers_Water_TSL';
  material.colorNode = waterBaseCol;
  material.emissiveNode = amberGlint.add(skylineWaterReflection).add(rainSparkle);
  material.normalNode = normalMap(
    finalNormalTex,
    vec2(antiAliasWeight.mul(float(0.62).add(rainRippleWeight.mul(0.20)))),
  );
  material.roughnessNode = clamp(
    mix(float(0.20), float(0.075), antiAliasWeight)
      .sub(uWetness.mul(0.025))
      .add(slopeSparkle.mul(rainRippleWeight).mul(0.05)),
    0.045,
    0.26,
  );

  const applyLightingPreset = (preset: LightingPreset): void => {
    const isDusk = preset === 'dusk';
    uDuskWeight.value = isDusk ? 1 : 0;
    material.envMapIntensity = isDusk ? 1.05 : 1.12;
  };

  const setWeatherState = (wetness: number, rainIntensity: number): void => {
    uWetness.value = THREE.MathUtils.clamp(wetness, 0, 1);
    uRainIntensity.value = THREE.MathUtils.clamp(rainIntensity, 0, 1);
    const baseEnv = uDuskWeight.value > 0.5 ? 1.05 : 1.12;
    material.envMapIntensity = baseEnv + uWetness.value * 0.42;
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
