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

  // 跨 8 塔空间相位偏移的 36 秒 4 幕平滑流动联播（拉宽幕间渐变避免生硬色块切边）
  const phase = fract(uTime.div(36.0).add(spanNorm.mul(0.42))).mul(4.0);
  const w0 = smoothstep(0.0, 0.36, phase).mul(float(1.0).sub(smoothstep(0.64, 1.0, phase)));
  const w1 = smoothstep(1.0, 1.36, phase).mul(float(1.0).sub(smoothstep(1.64, 2.0, phase)));
  const w2 = smoothstep(2.0, 2.36, phase).mul(float(1.0).sub(smoothstep(2.64, 3.0, phase)));
  const w3 = smoothstep(3.0, 3.36, phase).mul(float(1.0).sub(smoothstep(3.64, 4.0, phase)));
  const wrapEdge = float(1.0).sub(smoothstep(0.0, 0.36, phase)).add(smoothstep(3.64, 4.0, phase));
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

  // 建筑级精细 LED 媒体灯栅：随相机视距平滑抗锯齿淡化高频细栅，彻底根除中远景曲面塔楼摩尔纹闪影
  const rfcViewDist = length(cameraPosition.sub(positionWorld));
  const floorAa = float(1.0).sub(smoothstep(220.0, 720.0, rfcViewDist));
  const finAa = float(1.0).sub(smoothstep(160.0, 480.0, rfcViewDist));
  const rawFloorSlot = float(1.0).sub(
    smoothstep(0.16, 0.34, abs(fract(positionWorld.y.mul(0.28)).sub(0.5))),
  );
  const rawLedFin = float(1.0).sub(
    smoothstep(0.12, 0.32, abs(fract(spanAxis.mul(0.74).add(relZ.mul(0.28))).sub(0.5))),
  );
  const floorSlot = mix(float(0.64), rawFloorSlot, floorAa);
  const ledFin = mix(float(0.68), rawLedFin, finAa);
  const ledGrid = floorSlot.mul(ledFin.mul(0.74).add(0.26));

  // 跨 8 塔柔和流畅的宽波浪丝带包络，消除生硬横带切边并呈现流动建筑媒体质感
  const ribbonCurveA = sin(spanNorm.mul(6.4).sub(uTime.mul(1.25))).mul(0.24)
    .add(cos(spanNorm.mul(3.2).add(uTime.mul(0.60))).mul(0.14))
    .add(0.48);
  const ribbonBandA = pow(clamp(float(1.0).sub(abs(heightNorm.sub(ribbonCurveA)).mul(3.0)), 0.0, 1.0), 1.45);

  const ribbonCurveB = sin(spanNorm.mul(8.2).add(uTime.mul(1.05))).mul(0.22).add(0.56);
  const ribbonBandB = pow(clamp(float(1.0).sub(abs(heightNorm.sub(ribbonCurveB)).mul(3.6)), 0.0, 1.0), 1.6);

  const ascendScan = pow(
    clamp(float(1.0).sub(abs(heightNorm.sub(fract(uTime.mul(0.18)))).mul(11.0)), 0.0, 1.0),
    2.6,
  );
  const starHash = fract(
    sin(floor(spanAxis.mul(0.48)).mul(127.1).add(floor(positionWorld.y.mul(0.28)).mul(311.7)))
      .mul(43758.5453),
  );
  const sparkle = smoothstep(0.78, 0.97, sin(uTime.mul(3.2).add(starHash.mul(31.0))).mul(0.5).add(0.5));

  // 幕一：赛博两江波浪（深海蓝底 + 饱和电光青巨浪 + 艳洋红/电紫丝带）
  const colCyber = vec3(0.014, 0.055, 0.16)
    .add(vec3(0.0, 0.72, 1.0).mul(ribbonBandA).mul(1.18))
    .add(vec3(0.98, 0.08, 0.62).mul(ribbonBandB).mul(1.22))
    .add(vec3(0.54, 0.14, 1.0).mul(ascendScan).mul(0.85));

  // 幕二：鎏金巴渝星河（深靛海玻璃暗底 + 炽琥珀金浪 + 朱红洋红副波 + 电青星辰，杜绝单色奶白泛白）
  const colGold = vec3(0.02, 0.032, 0.095)
    .add(vec3(1.0, 0.42, 0.02).mul(ribbonBandA).mul(1.22))
    .add(vec3(0.96, 0.14, 0.38).mul(ribbonBandB).mul(1.16))
    .add(vec3(0.06, 0.88, 1.0).mul(sparkle).mul(0.88));

  // 幕三：极光翡翠矩阵（深海黑底 + 碧波翠青雨幕 + 深电蓝扫描激光）
  const rainFall = fract(
    heightNorm.mul(3.6).add(uTime.mul(0.46)).add(fract(sin(floor(spanAxis.mul(0.32)).mul(91.7)).mul(4375.5))),
  );
  const rainHead = pow(float(1.0).sub(rainFall), 4.4);
  const colEmerald = vec3(0.008, 0.07, 0.12)
    .add(vec3(0.02, 0.92, 0.56).mul(rainHead).mul(1.22))
    .add(vec3(0.04, 0.52, 1.0).mul(ribbonBandA).mul(0.92))
    .add(vec3(0.18, 0.88, 1.0).mul(ascendScan).mul(0.95));

  // 幕四：盛世山城红金华彩（深酒红底 + 重庆朱红绸带 + 鎏金高光波峰）
  const colCrimson = vec3(0.12, 0.014, 0.025)
    .add(vec3(0.98, 0.08, 0.18).mul(ribbonBandA).mul(1.24))
    .add(vec3(1.0, 0.64, 0.10).mul(ribbonBandB).mul(1.16))
    .add(vec3(1.0, 0.82, 0.34).mul(ascendScan).mul(0.80));

  const mSum = mCyber.add(mGold).add(mEmerald).add(mCrimson).add(0.0001);
  const rawShowColor = colCyber
    .mul(mCyber)
    .add(colGold.mul(mGold))
    .add(colEmerald.mul(mEmerald))
    .add(colCrimson.mul(mCrimson))
    .div(mSum);
  // 软色调压缩防止多波峰叠加泛白，保留深海蓝玻璃暗部与饱和霓虹层次
  const showColor = rawShowColor.div(rawShowColor.add(vec3(0.75, 0.75, 0.75))).mul(1.18);

  // 高对比度单幕主色（全四幕保持高饱和纯色相，避免浅黄与青色混合泛奶白）
  const accentColor = vec3(0.04, 0.84, 1.0)
    .mul(mCyber)
    .add(vec3(1.0, 0.34, 0.04).mul(mGold))
    .add(vec3(0.04, 0.92, 0.62).mul(mEmerald))
    .add(vec3(0.98, 0.14, 0.44).mul(mCrimson))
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
    .mul(0.96)
    .add(accentColor.mul(rimGlow).mul(towerZone).mul(isVertical).mul(0.26))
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

  const crystalEmissive = mix(vec3(0.04, 0.76, 1.0), accentColor, 0.34)
    .mul(float(0.24).add(streamOut.mul(0.76)).add(streamCross.mul(0.38)))
    .add(mix(vec3(0.76, 0.94, 1.0), accentColor, 0.3).mul(tipAccent).mul(0.46))
    .mul(uDusk);

  const crystalMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.12,
    metalness: 0.58,
    transparent: false,
    depthWrite: true,
    side: THREE.DoubleSide,
    envMapIntensity: 1.45,
  });
  crystalMaterial.name = 'Mat_RFC_CrystalSkyGlass_TSL';
  // 水晶连廊采用实体建筑反光幕墙玻璃（杜绝日间透底镂空线框感），并叠加密集幕墙法线保持与八塔一致的高端建筑质感
  const crystalDayCol = mix(vec3(0.28, 0.54, 0.76), curtainAlbedo.mul(vec3(0.62, 0.84, 1.0)), 0.45);
  const crystalDuskCol = vec3(0.05, 0.16, 0.32).add(curtainAlbedo.mul(vec3(0.03, 0.06, 0.10)));
  crystalMaterial.colorNode = mix(crystalDayCol, crystalDuskCol, uDusk);
  crystalMaterial.normalNode = normalMap(curtainNorm, vec2(0.35, 0.35));
  crystalMaterial.emissiveNode = crystalEmissive;

  // 水晶连廊内部空中花园甲板 & 8 塔避难层百叶格栅环带（加入竖向建筑百叶与克制融色，彻底消除生硬纯青/纯橙平涂横带）
  const gardenWave = sin(spanNorm.mul(10.0).sub(uTime.mul(1.9))).mul(0.5).add(0.5);
  const gardenLouver = ledFin.mul(0.65).add(0.18);
  const skyGardenMaterial = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.38,
    metalness: 0.35,
  });
  skyGardenMaterial.name = 'Mat_RFC_SkyGardenGlow_TSL';
  skyGardenMaterial.colorNode = mix(vec3(0.36, 0.44, 0.54), vec3(0.04, 0.08, 0.15), uDusk);
  skyGardenMaterial.emissiveNode = mix(showColor, accentColor, 0.25)
    .mul(gardenLouver)
    .mul(float(0.14).add(gardenWave.mul(0.14)))
    .mul(mix(float(0.02), float(1.0), uDusk));

  // 来福士白钢外骨骼与裙楼（夜间水晶连廊拱肋克制流光 + 裙楼暖琥珀商业带，杜绝浅奶白大面积过曝）
  const exoCrystalZone = smoothstep(266.0, 276.0, positionWorld.y).mul(
    float(1.0).sub(smoothstep(298.0, 308.0, positionWorld.y)),
  );
  const podiumBandZone = smoothstep(14.0, 22.0, positionWorld.y).mul(
    float(1.0).sub(smoothstep(52.0, 58.0, positionWorld.y)),
  );
  const podiumAa = float(1.0).sub(smoothstep(150.0, 440.0, rfcViewDist));
  const rawPodiumSlot = float(1.0)
    .sub(smoothstep(0.18, 0.36, abs(fract(positionWorld.y.mul(0.24)).sub(0.5))))
    .mul(float(1.0).sub(smoothstep(0.24, 0.40, abs(fract(spanAxis.mul(0.32)).sub(0.5)))));
  const podiumAtriumSlot = mix(float(0.42), rawPodiumSlot, podiumAa);
  const podiumRim = pow(
    clamp(float(1.0).sub(abs(positionWorld.y.sub(58.0)).div(3.8)), 0.0, 1.0),
    2.0,
  );
  const exoWave = pow(sin(spanNorm.mul(14.0).sub(uTime.mul(2.4))).mul(0.5).add(0.5), 3.0);
  const exoEmissive = accentColor
    .mul(exoCrystalZone.mul(float(0.34).add(exoWave.mul(0.58))))
    .add(vec3(0.96, 0.52, 0.12).mul(podiumRim).mul(0.42))
    .add(vec3(0.96, 0.52, 0.14).mul(podiumBandZone).mul(podiumAtriumSlot).mul(isVertical).mul(0.20))
    .add(accentColor.mul(towerZone).mul(0.08))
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
    crystalMaterial.envMapIntensity = isDusk ? 1.35 : 1.95;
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
