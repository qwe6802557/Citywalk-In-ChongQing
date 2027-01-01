import * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  cos,
  float,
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
  vec2,
  vec3,
} from 'three/tsl';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import type { LightingPreset } from '@/game/types';

/** 重庆山城三层坡度/海拔混合地形 PBR 贴图集（绿草坡 + 陡崖砂岩 + 城市广场花岗岩） */
export interface TerrainPbrTexturePack {
  grassAlbedo: THREE.Texture;
  grassNormal: THREE.Texture;
  grassRoughness: THREE.Texture;
  cliffAlbedo: THREE.Texture;
  cliffNormal: THREE.Texture;
  cliffRoughness: THREE.Texture;
  plazaAlbedo: THREE.Texture;
  plazaNormal: THREE.Texture;
  plazaRoughness: THREE.Texture;
}

/** 山城 TSL 三层混合地形材质实时控制句柄 */
export interface TerrainSurfaceController {
  readonly material: MeshStandardNodeMaterial;
  applyLightingPreset: (preset: LightingPreset) => void;
  setWeatherState: (wetness: number, rainIntensity: number) => void;
  dispose: () => void;
}

/**
 * 构建基于 WebGPU/WebGL2 双后端 TSL 的重庆 8D 立体地形三层坡度/海拔混合 PBR 材质：
 * - 低海拔缓坡（李子坝山坡、江北嘴滨江岸、索道山坡）：双尺度防平铺亚热带绿草/苔藓草坡
 * - 陡崖切坡与低水位江岸（坡度 > 25° 或海拔 < 4m）：重庆层理风化砂岩崖壁与湿润河岸卵石
 * - 高海拔平缓城市台地（解放碑步行街、渝中平街广场、索道北站台地）：现代花岗岩广场地砖
 * - 联动细雨天气实现湿润花岗岩广场与岩壁反光，与湿滑沥青路网视觉无缝融合
 */
export function createChongqingTerrainMaterial(
  pack: TerrainPbrTexturePack,
  initialPreset: LightingPreset,
): TerrainSurfaceController {
  const uWetness = uniform(0);
  const uDusk = uniform(initialPreset === 'dusk' ? 1 : 0);

  const worldXZ = positionWorld.xz;
  const worldY = positionWorld.y;

  // 旋转 31° 的宏观采样坐标，破除大片山坡与广场远景平铺重复感
  const rotX = worldXZ.x.mul(0.8572).sub(worldXZ.y.mul(0.5150));
  const rotZ = worldXZ.x.mul(0.5150).add(worldXZ.y.mul(0.8572));
  const rotXZ = vec2(rotX, rotZ);

  const uvGrassNear = worldXZ.mul(1 / 6.8);
  const uvGrassMacro = rotXZ.mul(1 / 26.0);
  const uvCliffNear = worldXZ.mul(1 / 7.5);
  const uvCliffMacro = rotXZ.mul(1 / 24.0);
  const uvPlazaNear = worldXZ.mul(1 / 4.4);
  const uvPlazaMacro = rotXZ.mul(1 / 19.0);

  const viewDist = length(cameraPosition.sub(positionWorld));
  const macroBlend = smoothstep(24.0, 145.0, viewDist);
  const distNormalFade = float(1.0).sub(smoothstep(55.0, 290.0, viewDist));

  // 坡度指标：平地为 0，25° 为 0.094，40° 陡崖为 0.234
  const slope = clamp(float(1.0).sub(abs(normalWorld.y)), 0.0, 1.0);
  const cliffBySlope = smoothstep(0.085, 0.22, slope);
  const shoreRock = float(1.0).sub(smoothstep(-1.0, 4.2, worldY));
  const rockWeight = clamp(cliffBySlope.add(shoreRock.mul(0.88)), 0.0, 1.0);

  // 高海拔平缓台地（>48m 且坡度缓和）铺装现代花岗岩广场地砖
  const highPlateau = smoothstep(46.0, 56.0, worldY);
  const flatGround = float(1.0).sub(smoothstep(0.022, 0.072, slope));
  const plazaWeight = highPlateau.mul(flatGround).mul(float(1.0).sub(rockWeight));

  // 大尺度低频自然色调起伏，赋予绿草山坡真实植被层次而不显单调壁纸感
  const macroPatch = sin(worldXZ.x.mul(0.028).add(worldXZ.y.mul(0.019)))
    .mul(cos(worldXZ.x.mul(0.017).sub(worldXZ.y.mul(0.031))))
    .mul(0.11)
    .add(1.0);

  // 三层反照率双尺度采样与融合
  const grassAlbedo = mix(
    texture(pack.grassAlbedo, uvGrassNear).rgb,
    texture(pack.grassAlbedo, uvGrassMacro).rgb,
    macroBlend.mul(0.55),
  ).mul(macroPatch);
  const cliffAlbedo = mix(
    texture(pack.cliffAlbedo, uvCliffNear).rgb,
    texture(pack.cliffAlbedo, uvCliffMacro).rgb,
    macroBlend.mul(0.5),
  );
  const plazaAlbedo = mix(
    texture(pack.plazaAlbedo, uvPlazaNear).rgb,
    texture(pack.plazaAlbedo, uvPlazaMacro).rgb,
    macroBlend.mul(0.45),
  );

  // 三层粗糙度采样
  const grassRough = texture(pack.grassRoughness, uvGrassNear).r;
  const cliffRough = texture(pack.cliffRoughness, uvCliffNear).r;
  const plazaRough = texture(pack.plazaRoughness, uvPlazaNear).r;

  // 三层切线法线融合（远景线性淡化避免花岗岩砖缝摩尔纹）
  const grassNorm = texture(pack.grassNormal, uvGrassNear);
  const cliffNorm = texture(pack.cliffNormal, uvCliffNear);
  const plazaNorm = texture(pack.plazaNormal, uvPlazaNear);

  const grassToRockAlbedo = mix(grassAlbedo, cliffAlbedo, rockWeight);
  const dryAlbedo = mix(grassToRockAlbedo, plazaAlbedo, plazaWeight);

  const grassToRockRough = mix(grassRough, cliffRough, rockWeight);
  const dryRough = mix(grassToRockRough, plazaRough, plazaWeight);

  const grassToRockNorm = mix(grassNorm, cliffNorm, rockWeight);
  const blendedNorm = mix(grassToRockNorm, plazaNorm, plazaWeight);

  // 江岸低水位水渍浸润带 + 细雨天气广场石砖/砂岩湿润加深与光泽提升
  const waterlineDamp = float(1.0).sub(smoothstep(-2.4, 1.4, worldY));
  const effectiveWet = clamp(uWetness.add(waterlineDamp.mul(0.85)), 0.0, 1.0);
  const wetDarken = mix(
    float(1.0),
    mix(float(0.72), float(0.58), clamp(plazaWeight.add(rockWeight), 0.0, 1.0)),
    effectiveWet,
  );
  const finalAlbedo = dryAlbedo.mul(wetDarken);

  const wetTargetRough = mix(float(0.62), float(0.11), clamp(plazaWeight.add(rockWeight.mul(0.55)), 0.0, 1.0));
  const finalRough = clamp(mix(dryRough, wetTargetRough, effectiveWet), 0.1, 0.96);

  // 雨夜高海拔花岗岩广场（解放碑步行街等）形成有机浅积水膜与城市霓虹掠射反光，告别雨天石砖干涩感
  const plazaPuddle = smoothstep(
    0.05,
    0.58,
    sin(worldXZ.x.mul(0.12).add(worldXZ.y.mul(0.09)))
      .mul(0.55)
      .add(cos(worldXZ.x.mul(0.23).sub(worldXZ.y.mul(0.18))).mul(0.45)),
  );
  const plazaViewDir = normalize(cameraPosition.sub(positionWorld));
  const plazaFresnel = pow(clamp(float(1.0).sub(abs(plazaViewDir.y)), 0.0, 1.0), 2.0);
  const plazaNeonTint = mix(
    vec3(0.98, 0.56, 0.18),
    vec3(0.26, 0.72, 0.98),
    sin(worldXZ.x.mul(0.08).sub(worldXZ.y.mul(0.07))).mul(0.5).add(0.5).mul(0.45),
  );
  const plazaWetSheen = plazaNeonTint
    .mul(plazaWeight)
    .mul(plazaPuddle.mul(0.75).add(0.25))
    .mul(plazaFresnel.mul(0.72).add(0.28))
    .mul(uWetness)
    .mul(uDusk)
    .mul(0.2);

  // 解放碑东侧暗影人行道（x≈-328, z≈404）至碑体广场暮色小范围冷暖反射补光：近碑偏暖商铺反光、东侧人行道偏冷天光反光，保留砖缝纹理且不波及沥青与白昼
  const jfbLocalMask = float(1.0).sub(
    smoothstep(18.0, 52.0, length(worldXZ.sub(vec2(-338.0, 390.0)))),
  );
  const jfbWarmZone = float(1.0).sub(
    smoothstep(10.0, 34.0, length(worldXZ.sub(vec2(-352.7, 376.8)))),
  );
  const jfbBounceTint = mix(vec3(0.76, 0.87, 1.02), vec3(1.0, 0.89, 0.74), jfbWarmZone);
  const jfbDryWetGain = mix(float(0.24), float(0.12), uWetness);
  const jfbPlazaFill = finalAlbedo
    .mul(jfbBounceTint)
    .mul(plazaWeight)
    .mul(jfbLocalMask)
    .mul(uDusk)
    .mul(jfbDryWetGain);

  const baseNormStrength = mix(float(0.82), float(0.62), plazaWeight);
  const finalNormStrength = baseNormStrength.mul(clamp(distNormalFade.mul(0.82).add(0.18), 0.18, 1.0));

  const material = new MeshStandardNodeMaterial({
    color: '#ffffff',
    metalness: 0.03,
    roughness: 0.88,
    envMapIntensity: 0.65,
  });
  material.name = 'Mat_Terrain_Yuzhong_TSL';
  material.colorNode = finalAlbedo;
  material.roughnessNode = finalRough;
  material.normalNode = normalMap(blendedNorm, vec2(finalNormStrength));
  material.emissiveNode = plazaWetSheen.add(jfbPlazaFill);

  let currentPreset: LightingPreset = initialPreset;
  let currentWetness = 0;

  const syncEnv = (): void => {
    const dryEnv = currentPreset === 'dusk' ? 0.62 : 0.68;
    const wetEnv = currentPreset === 'dusk' ? 1.95 : 1.52;
    material.envMapIntensity = THREE.MathUtils.lerp(dryEnv, wetEnv, currentWetness);
    material.metalness = THREE.MathUtils.lerp(0.03, 0.18, currentWetness);
    uDusk.value = currentPreset === 'dusk' ? 1 : 0;
  };

  syncEnv();

  return {
    material,
    applyLightingPreset: (preset: LightingPreset) => {
      currentPreset = preset;
      syncEnv();
    },
    setWeatherState: (wetness: number) => {
      currentWetness = THREE.MathUtils.clamp(wetness, 0, 1);
      uWetness.value = currentWetness;
      syncEnv();
    },
    dispose: () => {
      material.dispose();
    },
  };
}
