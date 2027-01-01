import * as THREE from 'three';

/**
 * 针对低机位实测确认的 4 类路缘断边、同层并道与共端桥梁分叉实施定向高分辨率（4cm 网格与水平封边）巡检：
 * - 区分同层真合流（沧白路、解放东路并道：必须平顺无立坎漏底）
 * - 区分刻意错层双幅（中大街/解放东路、朝东路折返：保留错层高差，但必须有连续实心视觉+碰撞裙墙封边且连接坡无断崖）
 * - 核验共端桥梁分叉（1499776084/1414226581：保留分流高差且高幅箱梁不侵入低幅行车道净空）
 */

function probe4cmGrid(roadsMesh, bridgesMesh, cx, cy, cz, upwardHits) {
  let last = [];
  let cnt = 0;
  let layer = 0;
  let hole = 0;
  let worst = null;
  let nearest = null;
  let inner = null;
  const fmt = (v) => (v == null ? null : +v.toFixed(3));

  const recordPair = (p, q) => {
    if (!p || !q) return;
    const diff = Math.abs(p[1] - q[1]);
    if (diff < 0.08) return;
    const dist = Math.hypot(p[0] - cx, p[2] - cz);
    const val = [diff, dist, ...p, ...q].map(fmt);
    if (!nearest || dist < nearest[1]) nearest = val;
    if (!worst || diff > worst[0]) worst = val;
    if (dist < 1.0 && (!inner || diff > inner[0])) inner = val;
    cnt += 1;
  };

  for (let j = -75; j <= 75; j += 1) {
    let prev = null;
    for (let i = -75; i <= 75; i += 1) {
      const x = cx + 0.04 * i;
      const z = cz + 0.04 * j;
      const ys = [...upwardHits(roadsMesh, x, z), ...upwardHits(bridgesMesh, x, z)]
        .filter((y) => Math.abs(y - cy) <= 4.0)
        .sort((a, b) => b - a);
      const top = ys.length > 0 ? ys[0] : null;
      const pt = top == null ? null : [x, top, z];
      if (ys.length > 1 && top - ys[ys.length - 1] > 0.08) layer += 1;
      if (!pt) hole += 1;
      if (top != null) {
        recordPair(prev, pt);
        recordPair(last[i + 75], pt);
      }
      prev = pt;
      last[i + 75] = pt;
    }
  }

  return {
    cnt,
    layer,
    hole,
    worstStepM: worst ? worst[0] : 0,
    nearestStepM: nearest ? nearest[0] : 0,
    innerMaxStepM: inner ? inner[0] : 0,
    worst,
    nearest,
    inner,
  };
}

export function runTargetedSeamProbes({
  visRoadsFront,
  visBridgesFront,
  piersFront,
  colRoadsDouble,
  upwardHits,
  horizHit,
}) {
  const grids = {
    zhongdaSplit: probe4cmGrid(visRoadsFront, visBridgesFront, 279.54, 62.62, 599.84, upwardHits),
    chaodongFold: probe4cmGrid(visRoadsFront, visBridgesFront, 693.95, 29.94, -296.73, upwardHits),
    cangbaiMerge1: probe4cmGrid(visRoadsFront, visBridgesFront, -223.95, 38.5, -95.23, upwardHits),
    cangbaiMerge2: probe4cmGrid(visRoadsFront, visBridgesFront, -226.96, 40.3, -87.58, upwardHits),
    jiefangMerge: probe4cmGrid(visRoadsFront, visBridgesFront, 380.22, 65.66, 452.28, upwardHits),
    sharedRampFork: probe4cmGrid(visRoadsFront, visBridgesFront, 499.5, 67.19, 157.7, upwardHits),
  };

  // 沧白路实机机位 (-222.1,39.14,-98.7)->(-223.7,38.8,-94) 偏心视线扫查，严禁暴露道路薄板立面侧墙（黑三角缝根因）
  const cbCam = new THREE.PerspectiveCamera(58.04, 1280 / 800, 0.1, 2000);
  cbCam.position.set(-222.1, 39.14, -98.7);
  cbCam.lookAt(-223.7, 38.8, -94.0);
  cbCam.updateMatrixWorld(true);
  const cbRay = new THREE.Raycaster();
  cbRay.firstHitOnly = true;
  cbRay.far = 20;
  let cbVerticalHits = 0;
  const cbVerticalSamples = [];
  for (let py = 240; py <= 420; py += 15) {
    for (let px = 500; px <= 980; px += 20) {
      cbRay.setFromCamera(new THREE.Vector2((px / 1280) * 2 - 1, 1 - (py / 800) * 2), cbCam);
      const h = cbRay.intersectObject(visRoadsFront, false)[0];
      if (h && h.face && Math.abs(h.face.normal.y) < 0.5) {
        cbVerticalHits += 1;
        if (cbVerticalSamples.length < 6) {
          cbVerticalSamples.push({
            px,
            py,
            pt: h.point.toArray().map((v) => +v.toFixed(3)),
            ny: +h.face.normal.y.toFixed(3),
          });
        }
      }
    }
  }
  const probeLocalStep = (x, z, refY) => {
    const ys = [...upwardHits(visRoadsFront, x, z), ...upwardHits(visBridgesFront, x, z)]
      .filter((y) => Math.abs(y - refY) <= 2.5)
      .sort((a, b) => b - a);
    const stepM = ys.length > 1 ? +(ys[0] - ys[ys.length - 1]).toFixed(4) : 0;
    return { x, z, layers: ys.map((y) => +y.toFixed(4)), stepM };
  };
  const cangbaiSightline = {
    verticalSlabHits: cbVerticalHits,
    verticalSamples: cbVerticalSamples,
    wallPoint: probeLocalStep(-224.07, -95.29, 39.2),
    mergePoint: probeLocalStep(-223.27, -95.69, 39.0),
  };

  // 滨江汇合口偏心叠合高差测点与对向朝天门隧道洞门中央分隔带保留核验
  const binjiangMerge = {
    upperMerge: probeLocalStep(598.0, 477.0, 8.8),
    leftConnectorCorner: probeLocalStep(599.64, 482.68, 8.6),
    rightConnectorCorner: probeLocalStep(608.0, 486.0, 6.7),
    portalMedianRoadLayers: upwardHits(visRoadsFront, 605.0, 480.0).length,
  };

  // 错层双幅悬挑侧封边实心墙（视觉混凝土裙墙正面 + 物理碰撞墙）同步核验
  const splitLevelSeals = [];
  for (const [label, ox, oy, oz, dx, dz, maxDist] of [
    ['zdj_south_flank', 279.6, 62.4, 603.8, -0.88, -0.47, 2.2],
    ['zdj_south_flank2', 277.7, 62.0, 607.2, -0.88, -0.47, 2.2],
    ['zdj_north_flank', 284.7, 63.4, 594.3, -0.88, -0.47, 2.2],
    ['cd_upper_fold_seam', 696.4, 29.3, -296.8, -0.72, 0.69, 2.6],
    ['cd_upper_fold_seam_mid', 695.0, 29.6, -297.6, -0.72, 0.69, 2.6],
  ]) {
    const dir = new THREE.Vector3(dx, 0, dz).normalize();
    const visHit = horizHit(piersFront, ox, oy, oz, dir.x, 0, dir.z, maxDist);
    const colHit = horizHit(colRoadsDouble, ox, oy, oz, dir.x, 0, dir.z, maxDist);
    splitLevelSeals.push({
      label,
      visDistM: visHit ? +visHit.distance.toFixed(3) : null,
      colDistM: colHit ? +colHit.distance.toFixed(3) : null,
      sealed: Boolean(visHit && colHit && Math.abs(visHit.distance - colHit.distance) <= 0.08),
    });
  }

  // 中大街 59146666 连接上下双幅的 5.33m 坡道连续性（不得在上幅东缘出现断崖）
  const zdjRampHeights = [];
  for (let i = 0; i <= 10; i += 1) {
    const f = i / 10;
    const x = 279.85 + (284.17 - 279.85) * f;
    const z = 596.38 + (599.51 - 596.38) * f;
    const ys = upwardHits(visRoadsFront, x, z).filter((y) => y >= 61.5 && y <= 64.5);
    zdjRampHeights.push(ys.length > 0 ? +Math.max(...ys).toFixed(3) : null);
  }
  let zdjRampMaxStepM = 0;
  for (let i = 1; i < zdjRampHeights.length; i += 1) {
    if (zdjRampHeights[i] != null && zdjRampHeights[i - 1] != null) {
      zdjRampMaxStepM = Math.max(zdjRampMaxStepM, Math.abs(zdjRampHeights[i] - zdjRampHeights[i - 1]));
    }
  }

  // 共端高架桥梁分叉 1499776084（低幅）与 1414226581（高幅）行车侧向净空及双幅分流高差核验
  const p0 = [512.42, 71.36, 161.24];
  const p1 = [489.91, 64.06, 157.03];
  const rdx = p1[0] - p0[0];
  const rdz = p1[2] - p0[2];
  const rlen = Math.hypot(rdx, rdz);
  const towardOther = new THREE.Vector3(-rdz / rlen, 0, rdx / rlen).normalize();
  const rampClearanceProbes = [];
  let rampMinClearanceM = Infinity;
  let rampSplitDeltaAt14m = 0;

  for (let d = 4; d <= 20; d += 2) {
    const f = d / rlen;
    const cx = p0[0] + rdx * f;
    const cz = p0[2] + rdz * f;
    const refY = p0[1] + (p1[1] - p0[1]) * f;
    const deckYs = upwardHits(visBridgesFront, cx, cz).filter((y) => Math.abs(y - refY) <= 3.0);
    const deckY = deckYs.length > 0 ? Math.max(...deckYs) : refY;
    const visSide = horizHit(visBridgesFront, cx, deckY + 0.65, cz, towardOther.x, 0, towardOther.z, 3.5);
    const colSide = horizHit(colRoadsDouble, cx, deckY + 0.65, cz, towardOther.x, 0, towardOther.z, 3.5);
    const clearM = visSide ? +visSide.distance.toFixed(3) : 3.5;
    const colClearM = colSide ? +colSide.distance.toFixed(3) : 3.5;
    if (clearM < rampMinClearanceM) rampMinClearanceM = clearM;
    if (colClearM < rampMinClearanceM) rampMinClearanceM = colClearM;
    if (d === 14) {
      const highYs = upwardHits(visBridgesFront, cx + towardOther.x * 3.0, cz + towardOther.z * 3.0);
      const highY = highYs.length > 0 ? Math.max(...highYs) : deckY;
      rampSplitDeltaAt14m = +(highY - deckY).toFixed(3);
    }
    rampClearanceProbes.push({ d, visClearM: clearM, colClearM });
  }

  return {
    grids,
    cangbaiSightline,
    binjiangMerge,
    splitLevelSeals,
    zdjRamp: {
      maxStepPerHalfMeterM: +zdjRampMaxStepM.toFixed(3),
      heights: zdjRampHeights,
    },
    sharedRampFork: {
      minSideClearanceM: +rampMinClearanceM.toFixed(3),
      splitDeckDeltaAt14mM: rampSplitDeltaAt14m,
      probes: rampClearanceProbes,
    },
  };
}

export function collectTargetedSeamFailures(targeted) {
  const failures = [];
  if (targeted.grids.cangbaiMerge1.innerMaxStepM > 0.1) {
    failures.push(`沧白路同层并道中心 1m 内仍有立坎: innerMax=${targeted.grids.cangbaiMerge1.innerMaxStepM}m`);
  }
  if (targeted.grids.cangbaiMerge1.worstStepM > 0.16) {
    failures.push(`沧白路同层并道最大高差超限: worst=${targeted.grids.cangbaiMerge1.worstStepM}m`);
  }
  if (targeted.grids.cangbaiMerge2.cnt !== 0) {
    failures.push(`沧白路并道延伸段仍有 >8cm 断边: cnt=${targeted.grids.cangbaiMerge2.cnt}`);
  }
  if (targeted.cangbaiSightline.verticalSlabHits !== 0) {
    failures.push(`沧白路实机机位仍命中道路薄板立面侧墙: hits=${targeted.cangbaiSightline.verticalSlabHits}`);
  }
  if (targeted.cangbaiSightline.wallPoint.layers.length === 0 || targeted.cangbaiSightline.wallPoint.stepM > 0.05) {
    failures.push(`沧白路 (-224.07,-95.29) 偏心接缝异常: ${JSON.stringify(targeted.cangbaiSightline.wallPoint)}`);
  }
  if (targeted.cangbaiSightline.mergePoint.layers.length === 0 || targeted.cangbaiSightline.mergePoint.stepM > 0.05) {
    failures.push(`沧白路 (-223.27,-95.69) 偏心并道台阶超限: ${JSON.stringify(targeted.cangbaiSightline.mergePoint)}`);
  }
  if (targeted.binjiangMerge.upperMerge.layers.length === 0 || targeted.binjiangMerge.upperMerge.stepM > 0.05) {
    failures.push(`滨江汇合口上幅 (598,477) 台阶超限: ${JSON.stringify(targeted.binjiangMerge.upperMerge)}`);
  }
  if (targeted.binjiangMerge.leftConnectorCorner.layers.length === 0 || targeted.binjiangMerge.leftConnectorCorner.stepM > 0.25) {
    failures.push(`滨江汇合口连接线西角 (599.64,482.68) 落差超限: ${JSON.stringify(targeted.binjiangMerge.leftConnectorCorner)}`);
  }
  if (targeted.binjiangMerge.rightConnectorCorner.layers.length === 0 || targeted.binjiangMerge.rightConnectorCorner.stepM > 0.05) {
    failures.push(`滨江汇合口连接线东角 (608,486) 落差超限: ${JSON.stringify(targeted.binjiangMerge.rightConnectorCorner)}`);
  }
  if (targeted.binjiangMerge.portalMedianRoadLayers !== 0) {
    failures.push(`滨江对向隧道洞门中央分隔带被路面误填: layers=${targeted.binjiangMerge.portalMedianRoadLayers}`);
  }
  if (targeted.grids.jiefangMerge.cnt !== 0) {
    failures.push(`解放东路同层并道仍有 >8cm 断边: cnt=${targeted.grids.jiefangMerge.cnt}`);
  }
  for (const seal of targeted.splitLevelSeals) {
    if (!seal.sealed) {
      failures.push(`错层双幅悬挑侧封边缺失或视碰不同步: ${seal.label} (vis=${seal.visDistM}, col=${seal.colDistM})`);
    }
  }
  if (targeted.zdjRamp.maxStepPerHalfMeterM > 0.35) {
    failures.push(`中大街错层连接坡存在陡坎: maxStep=${targeted.zdjRamp.maxStepPerHalfMeterM}m`);
  }
  if (targeted.sharedRampFork.minSideClearanceM < 1.45) {
    failures.push(`共端高架匝道 1499776084 侧向净空不足: min=${targeted.sharedRampFork.minSideClearanceM}m`);
  }
  if (targeted.sharedRampFork.splitDeckDeltaAt14mM < 0.7) {
    failures.push(`共端高架匝道分流高差异常被拉平: deltaAt14m=${targeted.sharedRampFork.splitDeckDeltaAt14mM}m`);
  }
  return failures;
}
