import * as THREE from 'three';
import {
  abs,
  cameraPosition,
  clamp,
  cos,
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
import type { FacadeTextureSet } from '@/engine/world/materials/ProceduralTextureFactory';
import type { LightingPreset } from '@/game/types';

/** 现代幕墙玻璃 PBR 贴图组（由 Google Flow 纹理烘焙管线生成） */
export interface CurtainWallPbrPack {
  albedo: THREE.Texture;
  normal: THREE.Texture;
  roughness: THREE.Texture;
  facadeWindows: FacadeTextureSet;
}

/** 来福士八塔与横向水晶连廊 WebGPU TSL 动态夜景灯光秀控制句柄 */
export interface RafflesLightShowController {
  readonly sailMaterial: MeshStandardNodeMaterial;
  readonly crystalMaterial: MeshStandardNodeMaterial;
  readonly skyGardenMaterial: MeshStandardNodeMaterial;
  readonly exoskeletonMaterial: MeshStandardNodeMaterial;
  applyLightingPreset: (preset: LightingPreset) => void;
  setWeatherState: (wetness: number) => void;
  update: (elapsedSeconds: number) => void;
  dispose: () => void;
}

/**
 * 构建重庆来福士八塔与 300m 横向水晶连廊的 WebGPU TSL 高对比度赛博夜景灯光秀：
 * - 夜间压深玻璃基底与天空反射，杜绝泛白冲淡；通过 4 幕单主色陡峭过渡（杜绝互补色相加变灰），
 *   在深邃夜幕玻璃上呈现跨 8 塔同步横扫的高饱和霓虹巨浪、上升扫描光环、星河粒子与细密 LED 楼层光栅。
 * - 横向 300m 水晶连廊保持通透冰蓝玻璃折射，沿东西弧线双向奔涌流光丝带，裙楼外骨骼夜间沉稳收敛。
 */
export function createRafflesLightShow(
  curtainPack: CurtainWallPbrPack,
  initialPreset: LightingPreset,
): RafflesLightShowController {
  const uTime = uniform(0);
  const uDusk = uniform(initialPreset === 'dusk' ? 1 : 0);
  const uWetness = uniform(0);

  // 来福士沿朝天门江岸主轴（西偏南 -> 东偏北）与垂直高程归一化世界坐标
  const relX = positionWorld.x.sub(600.0);
  const relZ = positionWorld.z.sub(-455.0);
  const spanAxis = relX.mul(0.84).sub(relZ.mul(0.54));
  const heightNorm = clamp(positionWorld.y.sub(58.0).div(315.0), 0.0, 1.0);
  const spanNorm = clamp(spanAxis.add(195.0).div(400.0), 0.0, 1.0);

  // 36 秒 4 幕平滑轮播，单幕以锐利包络主导，杜绝互补色混合成灰白
  const phase = fract(uTime.div(36.0)).mul(4.0);
  const w0 = smoothstep(0.0, 0.14, phase).mul(float(1.0).sub(smoothstep(0.86, 1.0, phase)));
  const w1 = smoothstep(1.0, 1.14, phase).mul(float(1.0).sub(smoothstep(1.86, 2.0, phase)));
  const w2 = smoothstep(2.0, 2.14, phase).mul(float(1.0).sub(smoothstep(2.86, 3.0, phase)));
  const w3 = smoothstep(3.0, 3.14, phase).mul(float(1.0).sub(smoothstep(3.86, 4.0, phase)));
  const wrapEdge = float(1.0).sub(smoothstep(0.0, 0.14, phase)).add(smoothstep(3.86, 4.0, phase));
  const mCyber = clamp(w0.add(wrapEdge), 0.0, 1.0);
  const mGold = w1;
  const mEmerald = w2;
  const mCrimson = w3;

  // 来福士 8 座朝天扬帆塔楼 LED 巨幕材质
  const fineUv = uv().mul(2.4);
  const curtainAlbedo = texture(curtainPack.albedo, fineUv).rgb;
  const curtainNorm = texture(curtainPack.normal, fineUv);
  const curtainRough = texture(curtainPack.roughness, fineUv).r;

  const isVertical = float(1.0).sub(smoothstep(0.55, 0.78, abs(normalWorld.y)));
  const towerZone = smoothstep(54.0, 72.0, positionWorld.y);

  // 建筑级精细 LED 媒体灯栅：清晰 3.6m 楼层结构暗缝 + 密集竖向 LED 像素灯条（精准值域 [0, 0.5] 裁切）
  const floorSlot = float(1.0).sub(smoothstep(0.16, 0.34, abs(fract(positionWorld.y.mul(0.28)).sub(0.5))));
  const ledFin = float(1.0).sub(
    smoothstep(0.12, 0.32, abs(fract(spanAxis.mul(0.74).add(relZ.mul(0.28))).sub(0.5))),
  );
  const ledGrid = floorSlot.mul(ledFin.mul(0.74).add(0.26));

  // 跨 8 塔起伏流动的波浪丝带包络（刻意留出深黑暗部，突出电影级高反差层次）
  const ribbonCurveA = sin(spanNorm.mul(7.2).sub(uTime.mul(1.35))).mul(0.24)
    .add(cos(spanNorm.mul(3.6).add(uTime.mul(0.65))).mul(0.14))
    .add(0.48);
  const ribbonBandA = pow(clamp(float(1.0).sub(abs(heightNorm.sub(ribbonCurveA)).mul(3.6)), 0.0, 1.0), 1.9);

  const ribbonCurveB = sin(spanNorm.mul(9.5).add(uTime.mul(1.15))).mul(0.22).add(0.56);
  const ribbonBandB = pow(clamp(float(1.0).sub(abs(heightNorm.sub(ribbonCurveB)).mul(4.5)), 0.0, 1.0), 2.2);

  const ascendScan = pow(
    clamp(float(1.0).sub(abs(heightNorm.sub(fract(uTime.mul(0.18)))).mul(9.5)), 0.0, 1.0),
    2.4,
  );
  const starHash = fract(
    sin(floor(spanAxis.mul(0.48)).mul(127.1).add(floor(positionWorld.y.mul(0.28)).mul(311.7)))
      .mul(43758.5453),
  );
  const sparkle = smoothstep(0.78, 0.97, sin(uTime.mul(3.2).add(starHash.mul(31.0))).mul(0.5).add(0.5));

  // 幕一：赛博两江波浪（深蓝黑底 + 电光青巨浪 + 霓虹洋红/电紫丝带）
  const colCyber = vec3(0.02, 0.09, 0.24)
    .add(vec3(0.0, 0.82, 1.0).mul(ribbonBandA).mul(1.22))
    .add(vec3(0.96, 0.14, 0.68).mul(ribbonBandB).mul(1.18))
    .add(vec3(0.58, 0.20, 1.0).mul(ascendScan).mul(0.95));

  // 幕二：鎏金巴渝星河（深琥珀黑底 + 炽金波浪 + 璀璨金星粒子）
  const colGold = vec3(0.14, 0.05, 0.02)
    .add(vec3(1.0, 0.56, 0.06).mul(ribbonBandA).mul(1.24))
    .add(vec3(1.0, 0.84, 0.28).mul(ribbonBandB).mul(1.15))
    .add(vec3(1.0, 0.94, 0.72).mul(sparkle).mul(0.92));

  // 幕三：极光翡翠矩阵（深海黑底 + 碧波翠青雨幕 + 冰青上升扫描激光）
  const rainFall = fract(
    heightNorm.mul(3.6).add(uTime.mul(0.46)).add(fract(sin(floor(spanAxis.mul(0.32)).mul(91.7)).mul(4375.5))),
  );
  const rainHead = pow(float(1.0).sub(rainFall), 4.2);
  const colEmerald = vec3(0.01, 0.10, 0.16)
    .add(vec3(0.04, 0.96, 0.68).mul(rainHead).mul(1.26))
    .add(vec3(0.08, 0.72, 1.0).mul(ribbonBandA).mul(0.82))
    .add(vec3(0.54, 0.98, 1.0).mul(ascendScan).mul(1.15));

  // 幕四：盛世山城红金华彩（深酒红底 + 重庆朱红绸带 + 鎏金高光波峰）
  const colCrimson = vec3(0.16, 0.02, 0.04)
    .add(vec3(0.96, 0.12, 0.22).mul(ribbonBandA).mul(1.25))
    .add(vec3(1.0, 0.74, 0.18).mul(ribbonBandB).mul(1.20))
    .add(vec3(1.0, 0.90, 0.50).mul(ascendScan).mul(0.88));

  const mSum = mCyber.add(mGold).add(mEmerald).add(mCrimson).add(0.0001);
  const rawShowColor = colCyber
    .mul(mCyber)
    .add(colGold.mul(mGold))
    .add(colEmerald.mul(mEmerald))
    .add(colCrimson.mul(mCrimson))
    .div(mSum);
  // 软色调压缩防止多波峰叠加泛白，保留深海蓝玻璃暗部与饱和霓虹层次
  const showColor = rawShowColor.div(rawShowColor.add(vec3(0.58, 0.58, 0.58))).mul(1.42);

  // 高对比度单幕主色（供水晶连廊与拱肋边缘同步呼应）
  const accentColor = vec3(0.04, 0.86, 1.0)
    .mul(mCyber)
    .add(vec3(1.0, 0.76, 0.24).mul(mGold))
    .add(vec3(0.08, 0.96, 0.72).mul(mEmerald))
    .add(vec3(1.0, 0.30, 0.26).mul(mCrimson))
    .div(mSum);

  const viewDir = normalize(cameraPosition.sub(positionWorld));
  const rimGlow = pow(clamp(float(1.0).sub(abs(normalWorld.dot(viewDir))), 0.0, 1.0), 2.8);

  // 塔身底层微弱暖白办公窗点缀，在灯光秀暗部区域保持真实摩天大楼质感
  const officeWin = smoothstep(0.68, 0.90, starHash).mul(floorSlot).mul(isVertical);
  const officeEmit = vec3(1.0, 0.86, 0.62).mul(officeWin).mul(0.24);

  const sailEmissive = showColor
    .mul(ledGrid.mul(0.90).add(0.10))
    .mul(towerZone.mul(0.90).add(0.10))
    .mul(isVertical)
    .mul(1.08)
    .add(accentColor.mul(rimGlow).mul(towerZone).mul(isVertical).mul(0.28))
    .add(officeEmit)
    .mul(uDusk);

  const sailDayBase = mix(vec3(0.22, 0.40, 0.56), curtainAlbedo.mul(vec3(0.68, 0.86, 1.0)), 0.58);
  const sailDuskBase = vec3(0.016, 0.030, 0.058).add(curtainAlbedo.mul(vec3(0.025, 0.042, 0.072)));

  const sailMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.16,
    metalness: 0.68,
    envMapIntensity: 0.58,
  });
  sailMaterial.name = 'Mat_RFC_SailCurtainGlass_TSL';
  sailMaterial.colorNode = mix(sailDayBase, sailDuskBase, uDusk);
  sailMaterial.normalNode = normalMap(curtainNorm, vec2(0.45, 0.45));
  sailMaterial.roughnessNode = clamp(
    mix(curtainRough.mul(0.42).add(0.10), float(0.12), uWetness.mul(0.5)),
    0.08,
    0.44,
  );
  sailMaterial.emissiveNode = sailEmissive;

  // 横向 300m 水晶连廊半透明弧顶玻璃（深透冰蓝 + 双向奔涌霓虹流光脉冲）
  const crystalDist = abs(spanNorm.sub(0.52)).mul(2.0);
  const streamOut = pow(sin(crystalDist.mul(15.0).sub(uTime.mul(3.2))).mul(0.5).add(0.5), 3.4);
  const streamCross = pow(sin(spanNorm.mul(22.0).add(uTime.mul(2.4))).mul(0.5).add(0.5), 4.0);
  const tipAccent = smoothstep(0.70, 0.98, crystalDist);

  const crystalEmissive = mix(vec3(0.12, 0.78, 1.0), accentColor, 0.74)
    .mul(float(0.28).add(streamOut.mul(1.05)).add(streamCross.mul(0.55)).add(tipAccent.mul(0.52)))
    .mul(uDusk);

  const crystalMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.10,
    metalness: 0.28,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    envMapIntensity: 1.25,
  });
  crystalMaterial.name = 'Mat_RFC_CrystalSkyGlass_TSL';
  crystalMaterial.colorNode = mix(vec3(0.44, 0.76, 0.92), vec3(0.06, 0.18, 0.34), uDusk);
  crystalMaterial.emissiveNode = crystalEmissive;

  // 水晶连廊内部空中花园暖金甲板 & 8 塔避难层环带
  const gardenWave = sin(spanNorm.mul(10.0).sub(uTime.mul(1.9))).mul(0.5).add(0.5);
  const skyGardenMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.28,
    metalness: 0.14,
  });
  skyGardenMaterial.name = 'Mat_RFC_SkyGardenGlow_TSL';
  skyGardenMaterial.colorNode = mix(vec3(0.48, 0.54, 0.62), vec3(0.95, 0.72, 0.36), uDusk);
  skyGardenMaterial.emissiveNode = mix(vec3(1.0, 0.68, 0.24), accentColor, 0.22)
    .mul(float(0.88).add(gardenWave.mul(0.46)))
    .mul(mix(float(0.05), float(1.0), uDusk));

  // 来福士白钢外骨骼与裙楼（夜间水晶连廊 45 道拱肋流光 + 裙楼 1F–5F 暖金商业中庭带亮化，告别底部黑块）
  const exoCrystalZone = smoothstep(266.0, 276.0, positionWorld.y).mul(
    float(1.0).sub(smoothstep(298.0, 308.0, positionWorld.y)),
  );
  const podiumBandZone = smoothstep(14.0, 22.0, positionWorld.y).mul(
    float(1.0).sub(smoothstep(52.0, 58.0, positionWorld.y)),
  );
  const podiumAtriumSlot = float(1.0)
    .sub(smoothstep(0.16, 0.34, abs(fract(positionWorld.y.mul(0.20)).sub(0.5))))
    .mul(float(1.0).sub(smoothstep(0.32, 0.45, abs(fract(spanAxis.mul(0.12)).sub(0.5)))));
  const podiumRim = pow(
    clamp(float(1.0).sub(abs(positionWorld.y.sub(58.0)).div(3.8)), 0.0, 1.0),
    2.0,
  );
  const exoWave = pow(sin(spanNorm.mul(14.0).sub(uTime.mul(2.4))).mul(0.5).add(0.5), 3.0);
  const exoEmissive = accentColor
    .mul(exoCrystalZone.mul(float(0.42).add(exoWave.mul(0.78))))
    .add(vec3(1.0, 0.72, 0.30).mul(podiumRim).mul(0.84))
    .add(vec3(1.0, 0.68, 0.28).mul(podiumBandZone).mul(podiumAtriumSlot).mul(isVertical).mul(0.68))
    .add(accentColor.mul(towerZone).mul(0.10))
    .mul(uDusk);

  const exoskeletonMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.36,
    metalness: 0.32,
    envMapIntensity: 0.55,
  });
  exoskeletonMaterial.name = 'Mat_RFC_WhiteExoskeleton_TSL';
  // 日间裙楼叠加水平通透玻璃窗带分隔，告别纯白大平板质感
  const exoDayCol = mix(
    vec3(0.84, 0.89, 0.94),
    vec3(0.32, 0.48, 0.64),
    podiumBandZone.mul(podiumAtriumSlot).mul(isVertical).mul(0.72),
  );
  exoskeletonMaterial.colorNode = mix(exoDayCol, vec3(0.10, 0.14, 0.20), uDusk);
  exoskeletonMaterial.emissiveNode = exoEmissive;

  const applyLightingPreset = (preset: LightingPreset): void => {
    const isDusk = preset === 'dusk';
    uDusk.value = isDusk ? 1 : 0;
    sailMaterial.envMapIntensity = isDusk ? 0.58 : 1.62;
    crystalMaterial.envMapIntensity = isDusk ? 1.25 : 1.80;
    exoskeletonMaterial.envMapIntensity = isDusk ? 0.52 : 1.15;
  };

  const setWeatherState = (wetness: number): void => {
    uWetness.value = THREE.MathUtils.clamp(wetness, 0, 1);
  };

  applyLightingPreset(initialPreset);

  return {
    sailMaterial,
    crystalMaterial,
    skyGardenMaterial,
    exoskeletonMaterial,
    applyLightingPreset,
    setWeatherState,
    update: (elapsedSeconds: number) => {
      uTime.value = elapsedSeconds;
    },
    dispose: () => {
      sailMaterial.dispose();
      crystalMaterial.dispose();
      skyGardenMaterial.dispose();
      exoskeletonMaterial.dispose();
    },
  };
}
