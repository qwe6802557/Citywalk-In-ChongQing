import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import * as THREE from 'three';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const RAW_GLB = path.join(REPO_ROOT, 'blender', 'raw-exports', 'yuzhong_0_0_raw.glb');
const PUB_GLB = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.glb');
const PLAN_JSON = path.join(REPO_ROOT, 'blender', 'raw-exports', 'p2_fillet_plans.json');

function assert(condition, message) {
  if (!condition) {
    throw new Error(`[verify-p2] FAIL: ${message}`);
  }
}

function getNodeTriCount(doc, nodeName) {
  const nd = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  assert(nd, `缺少节点 ${nodeName}`);
  let sum = 0;
  for (const prim of nd.getMesh().listPrimitives()) {
    sum += prim.getIndices().getCount() / 3;
  }
  return sum;
}

/** 将 glTF 节点转为世界空间 Three.js 网格，可选按空间焦点裁剪三角形以加速海量射线检测 */
function buildThreeMeshFromNode(doc, nodeName, options = {}) {
  const { foci = null, radius = Infinity, side = THREE.FrontSide } = options;
  const nd = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  assert(nd, `缺少节点 ${nodeName}`);

  const worldMatrix = new THREE.Matrix4().fromArray(nd.getWorldMatrix());
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const raw = [0, 0, 0];
  const rSq = radius * radius;
  const positions = [];
  const matNames = [];

  const nearAnyFocus = (ax, az, bx, bz, cx, cz) => {
    if (!foci) return true;
    const mx = (ax + bx + cx) / 3;
    const mz = (az + bz + cz) / 3;
    for (let i = 0; i < foci.length; i += 1) {
      const dx = mx - foci[i][0];
      const dz = mz - foci[i][1];
      if (dx * dx + dz * dz <= rSq) return true;
    }
    return false;
  };

  for (const prim of nd.getMesh().listPrimitives()) {
    const matName = prim.getMaterial()?.getName() ?? '';
    const pos = prim.getAttribute('POSITION');
    const idx = prim.getIndices();
    assert(pos && idx, `${nodeName} 缺少 POSITION 或 indices`);
    for (let i = 0; i < idx.getCount(); i += 3) {
      pos.getElement(idx.getScalar(i), raw);
      va.set(raw[0], raw[1], raw[2]).applyMatrix4(worldMatrix);
      pos.getElement(idx.getScalar(i + 1), raw);
      vb.set(raw[0], raw[1], raw[2]).applyMatrix4(worldMatrix);
      pos.getElement(idx.getScalar(i + 2), raw);
      vc.set(raw[0], raw[1], raw[2]).applyMatrix4(worldMatrix);
      if (!nearAnyFocus(va.x, va.z, vb.x, vb.z, vc.x, vc.z)) {
        continue;
      }
      positions.push(va.x, va.y, va.z, vb.x, vb.y, vb.z, vc.x, vc.y, vc.z);
      matNames.push(matName);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.computeBoundingSphere();
  const mat = new THREE.MeshBasicMaterial({ side });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.userData.faceMaterials = matNames;
  return mesh;
}

function disposeMesh(mesh) {
  mesh.geometry.dispose();
  mesh.material.dispose();
}

function raycastUpwardHitsY(raycaster, mesh, x, z, minNormalY = 0.5) {
  raycaster.set(new THREE.Vector3(x, 500, z), new THREE.Vector3(0, -1, 0));
  raycaster.far = 1000;
  const hits = raycaster.intersectObject(mesh, false);
  const ys = [];
  for (const h of hits) {
    if (h.face && h.face.normal.y > minNormalY) {
      ys.push(h.point.y);
    }
  }
  return ys;
}

function highestUpwardY(raycaster, mesh, x, z, minNormalY = 0.3) {
  const ys = raycastUpwardHitsY(raycaster, mesh, x, z, minNormalY);
  return ys.length > 0 ? Math.max(...ys) : null;
}

function verifyPruneAndPrecision(rawDoc, pubDoc) {
  const uvMats = [];
  for (const mesh of pubDoc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (prim.getAttribute('TEXCOORD_0')) {
        uvMats.push(`${mesh.getName()}:${prim.getMaterial()?.getName() ?? '(none)'}`);
      }
    }
  }
  assert(
    uvMats.length === 1 && uvMats[0] === 'Vis_Hero_Jiefangbei:Mat_JFB_ClockGlow',
    `prune 后 TEXCOORD_0 仅应保留在 Vis_Hero_Jiefangbei:Mat_JFB_ClockGlow，实际: ${uvMats.join(', ')}`,
  );

  const counts = {};
  for (const name of ['Vis_Roads_Yuzhong', 'Col_Roads_Bridges', 'Vis_Bridge_Piers', 'Vis_Hero_Jiefangbei']) {
    counts[name] = getNodeTriCount(pubDoc, name);
    assert(counts[name] === getNodeTriCount(rawDoc, name), `${name} 发布与 raw GLB 三角形数不一致`);
  }

  for (const name of ['Vis_Roads_Yuzhong', 'Col_Roads_Bridges', 'Vis_Bridge_Piers']) {
    const nd = pubDoc.getRoot().listNodes().find((n) => n.getName() === name);
    assert(nd, `缺少高精度节点 ${name}`);
    const prims = nd.getMesh().listPrimitives();
    assert(prims.length > 0, `高精度节点 ${name} 缺少图元`);
    for (const prim of prims) {
      const pos = prim.getAttribute('POSITION');
      assert(pos && pos.getComponentType() === 5126, `${name} 的 POSITION 应保持 Float32 (5126)，实际 ${pos?.getComponentType()}`);
    }
  }

  const pierNode = pubDoc.getRoot().listNodes().find((n) => n.getName() === 'Vis_Bridge_Piers');
  const pierPrims = pierNode.getMesh().listPrimitives();
  assert(
    pierPrims.length === 1 && pierPrims[0].getMaterial()?.getName() === 'Mat_Bridge_PierConcrete',
    `Vis_Bridge_Piers 应独占 Mat_Bridge_PierConcrete 材质，实际 ${pierPrims.map((p) => p.getMaterial()?.getName()).join(', ')}`,
  );
  return counts;
}

function verifyFilletsAndSeams(pubDoc, report) {
  const { plans, skirtChains } = report;
  assert(Array.isArray(plans) && plans.length > 0, 'p2_fillet_plans.json 缺少圆角方案 plans');
  assert(Array.isArray(skirtChains) && skirtChains.length > 0, 'p2_fillet_plans.json 缺少路缘挡墙链条 skirtChains');
  const uniqueJuncs = new Set(plans.map((p) => `${p.junctionXy[0]},${p.junctionXy[1]}`));
  assert(
    uniqueJuncs.size >= 12 && plans.length >= 25,
    `地面三岔路口圆角覆盖出现回退: 至少 12 个路口 / 25 片，实际 ${uniqueJuncs.size} / ${plans.length}`,
  );
  const targetPlans = plans.filter((p) => Math.hypot(p.junctionXy[0] + 140.99, p.junctionXy[1] + 58.71) < 1.0);
  assert(targetPlans.length === 3, `目标路口 (-140.99,-58.71) 应覆盖全部 3 个扇区，实际 ${targetPlans.length}`);
  const zhengyangPlans = plans.filter((p) => Math.hypot(p.junctionXy[0] + 147.65, p.junctionXy[1] + 207.91) < 1.0);
  assert(zhengyangPlans.length >= 1, `正阳街/八一路路口 (-147.65,-207.91) 圆角缺失`);

  const juncFoci = plans.map((p) => [p.junctionXy[0], -p.junctionXy[1]]);
  const skirtFoci = [];
  for (const ch of skirtChains) {
    for (let i = 0; i < ch.points.length; i += 2) {
      skirtFoci.push([ch.points[i][0], ch.points[i][2]]);
    }
    const last = ch.points[ch.points.length - 1];
    skirtFoci.push([last[0], last[2]]);
  }

  const visRoadMesh = buildThreeMeshFromNode(pubDoc, 'Vis_Roads_Yuzhong', { foci: juncFoci, radius: 32 });
  const colRoadMesh = buildThreeMeshFromNode(pubDoc, 'Col_Roads_Bridges', { foci: juncFoci, radius: 32 });
  const pierMesh = buildThreeMeshFromNode(pubDoc, 'Vis_Bridge_Piers', { foci: skirtFoci, radius: 14 });
  const terrMesh = buildThreeMeshFromNode(pubDoc, 'Vis_Terrain_Yuzhong', { foci: skirtFoci, radius: 22 });
  const ray = new THREE.Raycaster();

  try {
    // 圆角三角形质心唯一命中与视觉/碰撞高程一致性
    let totalCentroids = 0;
    let maxCentroidDeltaY = 0;
    for (const plan of plans) {
      for (const [i0, i1, i2] of plan.triangles) {
        const a = plan.ring[i0];
        const b = plan.ring[i1];
        const c = plan.ring[i2];
        const cx = (a[0] + b[0] + c[0]) / 3;
        const cy = (a[1] + b[1] + c[1]) / 3;
        const cz = (a[2] + b[2] + c[2]) / 3;
        totalCentroids += 1;
        const vh = raycastUpwardHitsY(ray, visRoadMesh, cx, cz);
        const ch = raycastUpwardHitsY(ray, colRoadMesh, cx, cz);
        assert(vh.length === 1, `视觉命中异常 (${vh.length}) @ junc=${plan.junctionXy} (${cx.toFixed(2)},${cz.toFixed(2)})`);
        assert(ch.length === 1, `碰撞命中异常 (${ch.length}) @ junc=${plan.junctionXy} (${cx.toFixed(2)},${cz.toFixed(2)})`);
        maxCentroidDeltaY = Math.max(maxCentroidDeltaY, Math.abs(vh[0] - ch[0]), Math.abs(vh[0] - cy));
      }
    }
    assert(maxCentroidDeltaY < 0.001, `圆角质心高差超标: ${(maxCentroidDeltaY * 1000).toFixed(3)}mm`);

    // 全量非弧共享边 5%..95% ±1mm 法向采样：检验视觉与碰撞两侧零台阶连续衔接
    let seamPairs = 0;
    let maxVisSeamStep = 0;
    let maxColSeamStep = 0;
    for (const plan of plans) {
      const n = plan.ring.length;
      const arcEdges = new Set();
      for (let k = 0; k < plan.arcIndices.length - 1; k += 1) {
        arcEdges.add(`${plan.arcIndices[k]}:${plan.arcIndices[k + 1]}`);
        arcEdges.add(`${plan.arcIndices[k + 1]}:${plan.arcIndices[k]}`);
      }
      for (let i = 0; i < n; i += 1) {
        const j = (i + 1) % n;
        if (arcEdges.has(`${i}:${j}`)) continue;
        const a = plan.ring[i];
        const b = plan.ring[j];
        const ex = b[0] - a[0];
        const ez = b[2] - a[2];
        const el = Math.hypot(ex, ez);
        if (el < 1e-4) continue;
        const nx = -ez / el;
        const nz = ex / el;
        for (let step = 1; step <= 19; step += 1) {
          const f = step * 0.05;
          const sx = a[0] + ex * f;
          const sz = a[2] + ez * f;
          seamPairs += 1;
          const vy1 = highestUpwardY(ray, visRoadMesh, sx + nx * 0.001, sz + nz * 0.001);
          const vy2 = highestUpwardY(ray, visRoadMesh, sx - nx * 0.001, sz - nz * 0.001);
          assert(vy1 !== null && vy2 !== null, `视觉共享边漏命中 @ (${sx.toFixed(3)},${sz.toFixed(3)})`);
          maxVisSeamStep = Math.max(maxVisSeamStep, Math.abs(vy1 - vy2));

          const cy1 = highestUpwardY(ray, colRoadMesh, sx + nx * 0.001, sz + nz * 0.001);
          const cy2 = highestUpwardY(ray, colRoadMesh, sx - nx * 0.001, sz - nz * 0.001);
          assert(cy1 !== null && cy2 !== null, `碰撞共享边漏命中 @ (${sx.toFixed(3)},${sz.toFixed(3)})`);
          maxColSeamStep = Math.max(maxColSeamStep, Math.abs(cy1 - cy2));
        }
      }
    }
    assert(maxVisSeamStep < 0.005, `视觉共享边最大竖向台阶超标: ${(maxVisSeamStep * 1000).toFixed(2)}mm`);
    assert(maxColSeamStep < 0.005, `碰撞共享边最大竖向台阶超标: ${(maxColSeamStep * 1000).toFixed(2)}mm`);

    // 外弧及相邻暴露直路混凝土路缘挡墙连续贴地验证（水平射线实测零悬空透底、零沥青拉丝高墙）
    let skirtSamples = 0;
    let maxGroundGap = -Infinity;
    const orig = new THREE.Vector3();
    const dir = new THREE.Vector3();
    for (const ch of skirtChains) {
      const segCount = ch.isClosed ? ch.points.length : ch.points.length - 1;
      for (let i = 0; i < segCount; i += 1) {
        const a = ch.points[i];
        const b = ch.points[(i + 1) % ch.points.length];
        const na = ch.outNormals[i];
        const nb = ch.outNormals[(i + 1) % ch.points.length];
        const mx = 0.5 * (a[0] + b[0]);
        const my = 0.5 * (a[1] + b[1]);
        const mz = 0.5 * (a[2] + b[2]);
        const ox = 0.5 * (na[0] + nb[0]);
        const oz = 0.5 * (na[1] + nb[1]);
        const ol = Math.hypot(ox, oz);
        assert(ol > 1e-6, `路缘挡墙外法线退化为零向量 @ (${mx.toFixed(2)},${mz.toFixed(2)})`);
        const ux = ox / ol;
        const uz = oz / ol;

        const terrY = highestUpwardY(ray, terrMesh, mx + ux * 0.08, mz + uz * 0.08, 0.1);
        assert(terrY !== null, `路缘挡墙采样点未命中地形 @ (${mx.toFixed(2)},${mz.toFixed(2)})`);
        const expectedBotY = 0.5 * (ch.botY[i] + ch.botY[(i + 1) % ch.points.length]);
        maxGroundGap = Math.max(maxGroundGap, expectedBotY - terrY);
        assert(expectedBotY <= terrY - 0.15, `路缘挡墙底边未扎入可见三角地形 @ (${mx.toFixed(2)},${mz.toFixed(2)}): bot=${expectedBotY.toFixed(3)}, terr=${terrY.toFixed(3)}`);

        dir.set(-ux, 0, -uz);
        for (const probeY of [my - 0.08, 0.5 * (my + terrY), terrY + 0.02, terrY - 0.05]) {
          orig.set(mx + ux * 0.45, probeY, mz + uz * 0.45);
          ray.set(orig, dir);
          ray.far = 0.65;
          const hits = ray.intersectObject(pierMesh, false);
          assert(
            hits.length > 0 && hits[0].distance < 0.55,
            `混凝土路缘挡墙水平射线透空 @ (${mx.toFixed(2)},${probeY.toFixed(2)},${mz.toFixed(2)})`,
          );
        }
        skirtSamples += 1;
      }
    }

    // 确认圆角外弧两端均与连续混凝土路缘链条顺畅衔接，且向外延续至相邻暴露直路（避免把悬空转移到弧端旁）
    let arcEndChecked = 0;
    let minArcEndExt = Infinity;
    for (const plan of plans) {
      for (const [isStart, endIdx] of [
        [true, plan.arcIndices[0]],
        [false, plan.arcIndices[plan.arcIndices.length - 1]],
      ]) {
        const ep = plan.ring[endIdx];
        const hitChain = skirtChains.find((ch) =>
          ch.points.some((p) => Math.hypot(p[0] - ep[0], p[2] - ep[2]) < 0.02 && Math.abs(p[1] - ep[1]) < 0.02),
        );
        assert(hitChain, `圆角弧端未接入连续混凝土路缘链条 @ (${ep[0].toFixed(2)},${ep[2].toFixed(2)})`);
        const vIdx = hitChain.points.findIndex(
          (p) => Math.hypot(p[0] - ep[0], p[2] - ep[2]) < 0.02 && Math.abs(p[1] - ep[1]) < 0.02,
        );
        let extLen = hitChain.isClosed ? Infinity : 0;
        if (!hitChain.isClosed) {
          const from = isStart ? 0 : vIdx;
          const to = isStart ? vIdx : hitChain.points.length - 1;
          for (let k = from; k < to; k += 1) {
            extLen += Math.hypot(
              hitChain.points[k + 1][0] - hitChain.points[k][0],
              hitChain.points[k + 1][2] - hitChain.points[k][2],
            );
          }
        }
        assert(extLen >= 1.0, `圆角弧端向外直路延续过短 (${extLen.toFixed(2)}m) @ (${ep[0].toFixed(2)},${ep[2].toFixed(2)})`);
        const isTarget = Math.hypot(plan.junctionXy[0] + 140.99, plan.junctionXy[1] + 58.71) < 1.0;
        if (isTarget) {
          assert(extLen >= 20.0, `目标路口圆角弧端应连续收边至相邻直路 (>=20m)，实际 ${extLen.toFixed(2)}m`);
        }
        minArcEndExt = Math.min(minArcEndExt, extLen);
        arcEndChecked += 1;
      }
    }

    return {
      junctionCount: uniqueJuncs.size,
      patchCount: plans.length,
      totalCentroids,
      maxCentroidDeltaY,
      seamPairs,
      maxVisSeamStep,
      maxColSeamStep,
      skirtChainCount: skirtChains.length,
      skirtSamples,
      maxGroundGap,
      arcEndChecked,
      minArcEndExt,
    };
  } finally {
    disposeMesh(visRoadMesh);
    disposeMesh(colRoadMesh);
    disposeMesh(pierMesh);
    disposeMesh(terrMesh);
  }
}

function verifyJiefangbeiPlaque(pubDoc) {
  const jfbNode = pubDoc.getRoot().listNodes().find((n) => n.getName() === 'Vis_Hero_Jiefangbei');
  assert(jfbNode, '缺少 Vis_Hero_Jiefangbei');
  const jfbPrims = jfbNode.getMesh().listPrimitives();
  assert(jfbPrims.length === 5, `解放碑应复用 5 个材质批次，实际 ${jfbPrims.length}`);

  const clockPrim = jfbPrims.find((p) => p.getMaterial()?.getName() === 'Mat_JFB_ClockGlow');
  assert(clockPrim, '缺少 Mat_JFB_ClockGlow');
  const worldMatrix = new THREE.Matrix4().fromArray(jfbNode.getWorldMatrix());
  const cPos = clockPrim.getAttribute('POSITION');
  const cUv = clockPrim.getAttribute('TEXCOORD_0');
  const v = new THREE.Vector3();
  const raw = [0, 0, 0];
  const ruv = [0, 0];
  let pMinX = Infinity;
  let pMaxX = -Infinity;
  let pMinY = Infinity;
  let pMaxY = -Infinity;
  let plaqueZ = 0;
  let plaqueUvVerts = 0;
  let dialUvVerts = 0;
  let strayUvVerts = 0;
  for (let i = 0; i < cPos.getCount(); i += 1) {
    cPos.getElement(i, raw);
    cUv.getElement(i, ruv);
    if (ruv[0] >= 0.03 && ruv[0] <= 0.22) {
      plaqueUvVerts += 1;
      v.set(raw[0], raw[1], raw[2]).applyMatrix4(worldMatrix);
      pMinX = Math.min(pMinX, v.x);
      pMaxX = Math.max(pMaxX, v.x);
      pMinY = Math.min(pMinY, v.y);
      pMaxY = Math.max(pMaxY, v.y);
      plaqueZ = v.z;
    } else if (Math.hypot(ruv[0] - 0.66, ruv[1] - 0.66) <= 0.3) {
      dialUvVerts += 1;
    } else if (!(ruv[0] >= 0.4 && ruv[0] <= 0.96 && ruv[1] >= 0.04 && ruv[1] <= 0.28)) {
      strayUvVerts += 1;
    }
  }
  assert(
    plaqueUvVerts >= 4 && Number.isFinite(pMinX) && pMaxX > pMinX && pMaxY > pMinY,
    `Mat_JFB_ClockGlow 缺少有效碑匾 UV 顶点 (count=${plaqueUvVerts})`,
  );
  assert(dialUvVerts >= 96, `Mat_JFB_ClockGlow 四面表盘 UV 顶点数异常 (${dialUvVerts})`);
  assert(strayUvVerts === 0, `Mat_JFB_ClockGlow 存在落出图集有效分区的 UV 顶点 (${strayUvVerts})`);

  const jfbMesh = buildThreeMeshFromNode(pubDoc, 'Vis_Hero_Jiefangbei', { side: THREE.DoubleSide });
  const faceMats = jfbMesh.userData.faceMaterials;
  const ray = new THREE.Raycaster();
  const camOrig = new THREE.Vector3(-352.7, 91.4, 385.5);

  try {
    for (let row = 0; row < 7; row += 1) {
      const ty = pMinY + (pMaxY - pMinY) * ((row + 0.5) / 7);
      for (const fx of [0.15, 0.5, 0.85]) {
        const tx = pMinX + (pMaxX - pMinX) * fx;
        const dir = new THREE.Vector3(tx - camOrig.x, ty - camOrig.y, plaqueZ - camOrig.z).normalize();
        ray.set(camOrig, dir);
        ray.far = 30;
        const hits = ray.intersectObject(jfbMesh, false);
        assert(hits.length > 0, `解放碑第 ${row + 1} 字区射线未命中`);
        const hitMat = faceMats[hits[0].faceIndex];
        assert(hitMat === 'Mat_JFB_ClockGlow', `解放碑牌面第 ${row + 1} 字区被 ${hitMat} 遮挡`);
      }
    }

    const bronzePrim = jfbPrims.find((p) => p.getMaterial()?.getName() === 'Mat_JFB_DarkBronze');
    assert(bronzePrim, '缺少 Mat_JFB_DarkBronze');
    const bPos = bronzePrim.getAttribute('POSITION');
    let plaqueBronzeBackZ = Infinity;
    for (let i = 0; i < bPos.getCount(); i += 1) {
      bPos.getElement(i, raw);
      v.set(raw[0], raw[1], raw[2]).applyMatrix4(worldMatrix);
      if (v.y >= pMinY - 0.6 && v.y <= pMaxY + 0.6 && v.z > 377.5) {
        plaqueBronzeBackZ = Math.min(plaqueBronzeBackZ, v.z);
      }
    }
    assert(plaqueBronzeBackZ < 378.7, `碑匾背框应嵌入碑身内部 (<378.70)，实际 ${plaqueBronzeBackZ.toFixed(3)}`);
    return { plaqueBronzeBackZ };
  } finally {
    disposeMesh(jfbMesh);
  }
}

export async function verifyGlbDeliverables() {
  assert(fs.existsSync(PUB_GLB), `缺少已发布区块资产 ${PUB_GLB}`);
  assert(
    fs.existsSync(RAW_GLB),
    `缺少 Blender 原始导出资产 ${RAW_GLB}（需先执行 blender/scripts/build_yuzhong_peninsula.py 生成）`,
  );
  assert(
    fs.existsSync(PLAN_JSON),
    `缺少 Blender 构建导出的生产方案文件 ${PLAN_JSON}（需先执行 blender/scripts/build_yuzhong_peninsula.py 生成）`,
  );
  const report = JSON.parse(fs.readFileSync(PLAN_JSON, 'utf8'));

  await MeshoptDecoder.ready;
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });

  const [rawDoc, pubDoc] = await Promise.all([io.read(RAW_GLB), io.read(PUB_GLB)]);
  const counts = verifyPruneAndPrecision(rawDoc, pubDoc);
  const filletStats = verifyFilletsAndSeams(pubDoc, report);
  const jfbStats = verifyJiefangbeiPlaque(pubDoc);

  const glbKb = (fs.statSync(PUB_GLB).size / 1024).toFixed(1);
  console.log(
    `[verify-p2] GLB PASS: size=${glbKb}KB | fillets=${filletStats.junctionCount}j/${filletStats.patchCount}p/${filletStats.totalCentroids}tris (centroidDelta=${(filletStats.maxCentroidDeltaY * 1000).toFixed(3)}mm) | seams=${filletStats.seamPairs} pairs (visMax=${(filletStats.maxVisSeamStep * 1000).toFixed(2)}mm, colMax=${(filletStats.maxColSeamStep * 1000).toFixed(2)}mm) | curbSkirts=${filletStats.skirtChainCount} chains/${filletStats.skirtSamples} segs (maxBotMinusTerr=${(filletStats.maxGroundGap * 100).toFixed(1)}cm, arcEnds=${filletStats.arcEndChecked}/${filletStats.patchCount * 2}, minExt=${filletStats.minArcEndExt.toFixed(1)}m) | roads=${counts.Vis_Roads_Yuzhong} col=${counts.Col_Roads_Bridges} piers=${counts.Vis_Bridge_Piers} jfb=${counts.Vis_Hero_Jiefangbei} | JFB 21/21 unobstructed (backZ=${jfbStats.plaqueBronzeBackZ.toFixed(3)})`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await verifyGlbDeliverables();
}
