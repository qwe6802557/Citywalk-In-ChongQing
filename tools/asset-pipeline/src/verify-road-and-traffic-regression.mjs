import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import * as THREE from 'three';
import { acceleratedRaycast, computeBoundsTree } from 'three-mesh-bvh';
import ts from 'typescript';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_ROOT = path.join(REPO_ROOT, 'apps', 'web-client', 'src');
const DEFAULT_GLB = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.glb');
const RADAR_PATH = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.radar.json');
const PLAN_JSON = path.join(REPO_ROOT, 'blender', 'raw-exports', 'p2_fillet_plans.json');

const moduleUrlCache = new Map();
function transpileToDataUrl(absTsPath) {
  const norm = path.resolve(absTsPath);
  if (moduleUrlCache.has(norm)) return moduleUrlCache.get(norm);
  const source = fs.readFileSync(norm, 'utf8');
  let code = ts.transpileModule(source, {
    fileName: norm,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const threeUrl = import.meta.resolve('three');
  code = code.replace(/from\s+['"]three['"]/g, `from ${JSON.stringify(threeUrl)}`);
  code = code.replace(/from\s+['"](@\/[^'"]+)['"]/g, (_m, spec) => {
    const targetTs = path.join(SRC_ROOT, `${spec.slice(2)}.ts`);
    return `from ${JSON.stringify(transpileToDataUrl(targetTs))}`;
  });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  moduleUrlCache.set(norm, dataUrl);
  return dataUrl;
}

function buildWorldMesh(doc, nodeName, side = THREE.FrontSide) {
  const nd = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  if (!nd || !nd.getMesh()) {
    throw new Error(`GLB 缺少节点: ${nodeName}`);
  }
  const wm = new THREE.Matrix4().fromArray(nd.getWorldMatrix());
  const pos = [];
  const raw = [0, 0, 0];
  const v = new THREE.Vector3();
  for (const prim of nd.getMesh().listPrimitives()) {
    const pa = prim.getAttribute('POSITION');
    const idx = prim.getIndices();
    for (let i = 0; i < idx.getCount(); i += 3) {
      for (let k = 0; k < 3; k += 1) {
        pa.getElement(idx.getScalar(i + k), raw);
        v.set(raw[0], raw[1], raw[2]).applyMatrix4(wm);
        pos.push(v.x, v.y, v.z);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  geo.computeBoundsTree();
  return new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side }));
}

function createRoadSampler(visRoads, visBridges, terrMesh) {
  const ray = new THREE.Raycaster();
  const rOrig = new THREE.Vector3();
  const rDir = new THREE.Vector3(0, -1, 0);
  return (x, z, refY) => {
    ray.firstHitOnly = false;
    rOrig.set(x, refY + 2.4, z);
    ray.set(rOrig, rDir);
    ray.far = 4.8;
    const hits = [];
    let bestDiff = Infinity;
    for (const m of [visRoads, visBridges]) {
      for (const h of ray.intersectObject(m, false)) {
        const diff = Math.abs(h.point.y - refY);
        if (diff > 1.8) continue;
        const n = h.face ? h.face.normal : new THREE.Vector3(0, 1, 0);
        const sign = n.y < 0 ? -1 : 1;
        hits.push({
          y: h.point.y,
          nx: n.x * sign,
          ny: n.y * sign,
          nz: n.z * sign,
          isBridge: m === visBridges,
          diff,
        });
        if (diff < bestDiff) bestDiff = diff;
      }
    }
    if (!hits.length) return null;
    const anchor = hits.find((h) => h.diff === bestDiff);
    let best = anchor;
    for (const c of hits) {
      if (Math.abs(c.y - anchor.y) <= 0.35 && c.y > best.y) best = c;
    }
    rOrig.set(x, best.y + 2.0, z);
    ray.set(rOrig, rDir);
    ray.far = 3.0;
    const blockedByTerrain = ray.intersectObject(terrMesh, false).some((h) => h.point.y > best.y + 0.03);
    return {
      y: best.y,
      normalX: best.nx,
      normalY: best.ny,
      normalZ: best.nz,
      isBridge: best.isBridge,
      blockedByTerrain,
    };
  };
}

function verifyMissingSupportFails(TrafficLaneGraph, sampleRoad) {
  const emptyGraph = new TrafficLaneGraph();
  const fakeRoads = [
    {
      id: 999999999,
      name: 'synthetic_void_road',
      tier: 1,
      oneway: true,
      bridge: false,
      width: 9,
      pts: [
        [0, 50, 0],
        [40, 50, 0],
      ],
    },
  ];
  let threw = false;
  try {
    emptyGraph.buildFromRoads(fakeRoads, () => null);
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error('缺支撑遇空未显式失败：空路面采样器仍静默生成了车道');
  }
  // 同步验证传入真实采样器但高程离谱悬空也必须显式失败
  let threwOff = false;
  try {
    emptyGraph.buildFromRoads(
      [
        {
          id: 999999998,
          name: 'synthetic_off_layer_road',
          tier: 1,
          oneway: true,
          bridge: false,
          width: 9,
          pts: [
            [0, 260, 0],
            [40, 260, 0],
          ],
        },
      ],
      sampleRoad,
    );
  } catch {
    threwOff = true;
  }
  if (!threwOff) {
    throw new Error('悬空无支撑车道未显式失败：仍静默回退旧雷达高程');
  }
}

function createUpwardAsphaltInspector(visRoads, visBridges) {
  const ray = new THREE.Raycaster();
  const rOrig = new THREE.Vector3();
  const rDir = new THREE.Vector3(0, -1, 0);
  const queryUpwardYs = (x, z, refY) => {
    ray.firstHitOnly = false;
    rOrig.set(x, refY + 2.4, z);
    ray.set(rOrig, rDir);
    ray.far = 4.8;
    const ys = [];
    for (const m of [visRoads, visBridges]) {
      for (const h of ray.intersectObject(m, false)) {
        if (h.face && h.face.normal.y > 0.0) {
          ys.push(h.point.y);
        }
      }
    }
    return ys;
  };
  return {
    nearestAsphalt(x, z, refY) {
      const ys = queryUpwardYs(x, z, refY);
      let best = null;
      let bestDiff = Infinity;
      for (const y of ys) {
        const diff = Math.abs(y - refY);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = { y, diff };
        }
      }
      return best;
    },
    upperSlicingAsphalt(x, z, vehicleY) {
      return queryUpwardYs(x, z, vehicleY).filter((y) => y > vehicleY + 0.25 && y <= vehicleY + 1.8);
    },
  };
}

function runDenseLaneSweep(graph, sampleRoad, asphaltInspector, excludeEnds) {
  const pos = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  let stations = 0;
  let miss = 0;
  let blocked = 0;
  let highGt25 = 0;
  let lowGt25 = 0;
  let maxAbsErr = 0;
  let wheelUnsupported = 0;
  let indWheelProbes = 0;
  let indWheelBadProbes = 0;
  let indWheelBadStations = 0;
  const indWheelByLane = new Map();
  let segs = 0;
  let steepGt05 = 0;
  let maxSlope = 0;
  const issues = [];
  const steepSamples = [];
  const wheelSamples = [];

  for (const lane of graph.lanes) {
    const startS = excludeEnds ? 2.0 : 0.0;
    const endS = excludeEnds ? lane.totalLength - 2.0 : lane.totalLength;
    const sampleStations = [];
    for (let s = startS; s <= endS; s += 0.25) {
      sampleStations.push(s);
    }
    // 显式补齐精确终点弧长，避免步长整除余数漏检车道末端
    if (endS >= startS && (sampleStations.length === 0 || endS - sampleStations[sampleStations.length - 1] > 1e-4)) {
      sampleStations.push(endS);
    }
    for (const s of sampleStations) {
      graph.samplePose(lane, s, pos, fwd);
      if (Math.abs(pos.x) > 885 || Math.abs(pos.z) > 885) continue;
      stations += 1;
      const rs = sampleRoad(pos.x, pos.z, pos.y);
      if (!rs) {
        miss += 1;
        if (issues.length < 12) {
          issues.push({ kind: 'miss', laneId: lane.id, s: +s.toFixed(2), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), z: +pos.z.toFixed(2) });
        }
        continue;
      }
      if (rs.blockedByTerrain) {
        blocked += 1;
        if (issues.length < 12) {
          issues.push({ kind: 'blocked', laneId: lane.id, s: +s.toFixed(2), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), roadY: +rs.y.toFixed(2), z: +pos.z.toFixed(2) });
        }
      }
      const dy = pos.y - rs.y;
      maxAbsErr = Math.max(maxAbsErr, Math.abs(dy));
      if (dy > 0.25) {
        highGt25 += 1;
        if (issues.length < 12) {
          issues.push({ kind: 'high', laneId: lane.id, s: +s.toFixed(2), dy: +dy.toFixed(3), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), roadY: +rs.y.toFixed(2), z: +pos.z.toFixed(2) });
        }
      } else if (dy < -0.25) {
        lowGt25 += 1;
        if (issues.length < 12) {
          issues.push({ kind: 'low', laneId: lane.id, s: +s.toFixed(2), dy: +dy.toFixed(3), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), roadY: +rs.y.toFixed(2), z: +pos.z.toFixed(2) });
        }
      }

      const fLen = Math.hypot(fwd.x, fwd.z);
      if (fLen > 1e-4) {
        const rx = -fwd.z / fLen;
        const rz = fwd.x / fLen;
        const wl = sampleRoad(pos.x - rx * 0.85, pos.z - rz * 0.85, rs.y);
        const wr = sampleRoad(pos.x + rx * 0.85, pos.z + rz * 0.85, rs.y);
        const lOk = Boolean(wl && !wl.blockedByTerrain && wl.normalY >= 0.8 && Math.abs(wl.y - rs.y) <= 0.25);
        const rOk = Boolean(wr && !wr.blockedByTerrain && wr.normalY >= 0.8 && Math.abs(wr.y - rs.y) <= 0.25);
        if (!lOk || !rOk) {
          wheelUnsupported += 1;
          if (wheelSamples.length < 12) {
            wheelSamples.push({ laneId: lane.id, s: +s.toFixed(2), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), z: +pos.z.toFixed(2), lOk, rOk });
          }
        }
        // 独立轮迹基线口径：直接以两侧 ±0.85m 最近真实沥青高差 <=0.25m 且无缺面判定
        let stBad = false;
        for (const side of [-0.85, 0.85]) {
          indWheelProbes += 1;
          const nh = asphaltInspector.nearestAsphalt(pos.x + rx * side, pos.z + rz * side, pos.y);
          if (!nh || nh.diff > 0.25) {
            indWheelBadProbes += 1;
            stBad = true;
            indWheelByLane.set(lane.id, (indWheelByLane.get(lane.id) || 0) + 1);
          }
        }
        if (stBad) {
          indWheelBadStations += 1;
        }
      }
    }

    for (let i = 0; i < lane.points.length - 1; i += 1) {
      const a = lane.points[i];
      const b = lane.points[i + 1];
      if (Math.abs(a.x) > 885 || Math.abs(a.z) > 885) continue;
      const hl = Math.hypot(b.x - a.x, b.z - a.z);
      if (hl < 1e-4) continue;
      segs += 1;
      const slope = Math.abs(b.y - a.y) / hl;
      if (slope > maxSlope) maxSlope = slope;
      if (slope > 0.5) {
        steepGt05 += 1;
        if (steepSamples.length < 12) {
          steepSamples.push({
            laneId: lane.id,
            s: +lane.cumLengths[i].toFixed(2),
            slope: +slope.toFixed(3),
            hl: +hl.toFixed(3),
            dy: +(b.y - a.y).toFixed(3),
            ax: +a.x.toFixed(2),
            ay: +a.y.toFixed(2),
            az: +a.z.toFixed(2),
          });
        }
      }
    }
  }

  return {
    excludeEnds,
    stations,
    miss,
    blocked,
    highGt25,
    lowGt25,
    maxAbsErr: +maxAbsErr.toFixed(4),
    wheelUnsupported85cm: wheelUnsupported,
    independentWheelTrack85cm: {
      probes: indWheelProbes,
      badProbes: indWheelBadProbes,
      badStations: indWheelBadStations,
      topLanes: [...indWheelByLane.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
    },
    segs,
    steepGt05,
    maxSlope: +maxSlope.toFixed(4),
    issues,
    steepSamples,
    wheelSamples,
  };
}

const REPRO_MAX_HORIZ_DIST_M = 0.8;

// 基于真实雷达来源道路 ID、目标高程范围与宏观行驶方向定位 V4 实机复现的 6 处车流工况，避免绑定临时 laneId 或误选错层/反向车道
const REPRO_SITES = [
  {
    label: 'zhonghua_xinhua',
    roadId: 176968727,
    x: -207.0248,
    z: 732.2774,
    minY: 74.2,
    maxY: 77.2,
    dirXZ: [-0.3282, -0.9446],
    minDirDot: 0.5,
  },
  {
    label: 'jiefangdong_a',
    roadId: 831047003,
    x: 376.3057,
    z: 463.0546,
    minY: 64.0,
    maxY: 67.0,
    dirXZ: [0.6051, -0.7962],
    minDirDot: 0.5,
  },
  {
    label: 'jiefangdong_b',
    roadId: 831047003,
    x: 376.4536,
    z: 462.8533,
    minY: 64.0,
    maxY: 67.0,
    dirXZ: [0.6051, -0.7962],
    minDirDot: 0.5,
  },
  {
    label: 'xinhua_xinyi',
    roadId: 831047014,
    x: 470.6777,
    z: -345.7666,
    minY: 48.6,
    maxY: 51.6,
    dirXZ: [0.5118, -0.8591],
    minDirDot: 0.5,
  },
  {
    label: 'linjiang_fork',
    roadId: 1324438842,
    x: -282.7136,
    z: -37.8315,
    minY: 60.9,
    maxY: 63.9,
    dirXZ: [0.203, 0.9792],
    minDirDot: 0.5,
  },
  {
    label: 'chaoqian_cont',
    roadId: 1562233440,
    x: 395.3104,
    z: -461.8114,
    minY: 18.2,
    maxY: 21.2,
    dirXZ: [0.1732, -0.9849],
    minDirDot: 0.5,
  },
];

function matchReproSite(graph, site, pos, fwd) {
  const targetDirLen = Math.hypot(site.dirXZ[0], site.dirXZ[1]);
  if (targetDirLen < 1e-6) {
    throw new Error(`复现点目标方向为零向量: ${site.label}`);
  }
  const targetDx = site.dirXZ[0] / targetDirLen;
  const targetDz = site.dirXZ[1] / targetDirLen;

  let bestMatch = null;
  for (const lane of graph.lanes) {
    if (lane.roadId !== site.roadId) continue;
    for (let s = 0; s <= lane.totalLength; s += 0.25) {
      graph.samplePose(lane, s, pos, fwd);
      if (pos.y < site.minY || pos.y > site.maxY) continue;
      const fwdHorizLen = Math.hypot(fwd.x, fwd.z);
      if (fwdHorizLen < 1e-6) continue;
      const dirDot = (fwd.x * targetDx + fwd.z * targetDz) / fwdHorizLen;
      if (dirDot < site.minDirDot) continue;
      // 匹配距离排序与阈值判断使用完整浮点精度，仅在生成报告时舍入
      const dist = Math.hypot(pos.x - site.x, pos.z - site.z);
      if (dist <= REPRO_MAX_HORIZ_DIST_M && (!bestMatch || dist < bestMatch.dist)) {
        bestMatch = {
          laneId: lane.id,
          roadId: lane.roadId,
          s,
          dist,
          dirDot,
          pos: pos.clone(),
          fwd: fwd.clone(),
        };
      }
    }
  }
  return bestMatch;
}

function verifyReproSites(graph, sampleRoad, asphaltInspector, sites = REPRO_SITES) {
  const pos = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const results = [];
  for (const site of sites) {
    const bestMatch = matchReproSite(graph, site, pos, fwd);
    if (!bestMatch) {
      results.push({
        label: site.label,
        matched: false,
        roadId: site.roadId,
        targetX: site.x,
        targetZ: site.z,
        minY: site.minY,
        maxY: site.maxY,
      });
      continue;
    }
    const { pos: mp, fwd: mf } = bestMatch;
    const rs = sampleRoad(mp.x, mp.z, mp.y);
    const fLen = Math.hypot(mf.x, mf.z);
    const rx = -mf.z / fLen;
    const rz = mf.x / fLen;
    const leftHit = asphaltInspector.nearestAsphalt(mp.x - rx * 0.85, mp.z - rz * 0.85, mp.y);
    const rightHit = asphaltInspector.nearestAsphalt(mp.x + rx * 0.85, mp.z + rz * 0.85, mp.y);
    const upperSlices = asphaltInspector.upperSlicingAsphalt(mp.x, mp.z, mp.y);
    const centerErr = rs ? mp.y - rs.y : null;
    const blockedByTerrain = rs ? rs.blockedByTerrain : true;
    const leftWheelErr = leftHit ? leftHit.diff : null;
    const rightWheelErr = rightHit ? rightHit.diff : null;
    const checks = {
      centerOk: centerErr !== null && Math.abs(centerErr) <= 0.25 && !blockedByTerrain,
      wheelOk: leftWheelErr !== null && leftWheelErr <= 0.25 && rightWheelErr !== null && rightWheelErr <= 0.25,
      clearanceOk: upperSlices.length === 0,
    };
    results.push({
      label: site.label,
      matched: true,
      laneId: bestMatch.laneId,
      roadId: bestMatch.roadId,
      s: bestMatch.s,
      distM: +bestMatch.dist.toFixed(3),
      dirDot: +bestMatch.dirDot.toFixed(4),
      x: +mp.x.toFixed(3),
      y: +mp.y.toFixed(3),
      z: +mp.z.toFixed(3),
      centerErrM: centerErr !== null ? +centerErr.toFixed(4) : null,
      blockedByTerrain,
      leftWheelErrM: leftWheelErr !== null ? +leftWheelErr.toFixed(4) : null,
      rightWheelErrM: rightWheelErr !== null ? +rightWheelErr.toFixed(4) : null,
      upperSlices: upperSlices.map((y) => +y.toFixed(4)),
      checks,
    });
  }
  return results;
}

function collectReproSiteFailures(reproSites) {
  const failures = [];
  for (const site of reproSites) {
    if (!site.matched) {
      failures.push(`复现点未匹配到目标车道: ${site.label} (roadId=${site.roadId}, xz=(${site.targetX}, ${site.targetZ}), y=[${site.minY}, ${site.maxY}])`);
      continue;
    }
    if (!site.checks.centerOk) {
      failures.push(`复现点中心行车面异常: ${JSON.stringify(site)}`);
    }
    if (!site.checks.wheelOk) {
      failures.push(`复现点 ±0.85m 轮迹支撑超限: ${JSON.stringify(site)}`);
    }
    if (!site.checks.clearanceOk) {
      failures.push(`复现点车身 [y+0.25, y+1.80] 净空被上层沥青遮切: ${JSON.stringify(site)}`);
    }
  }
  const jfdA = reproSites.find((s) => s.label === 'jiefangdong_a');
  const jfdB = reproSites.find((s) => s.label === 'jiefangdong_b');
  if (jfdA?.matched && jfdB?.matched && jfdA.laneId === jfdB.laneId && jfdA.s === jfdB.s) {
    failures.push(`解放东路两处复现点误选了同一取样站: laneId=${jfdA.laneId}, s=${jfdA.s}`);
  }
  return failures;
}

function verifyReproSiteGuards(TrafficLaneGraph, sampleRoad, asphaltInspector) {
  const makeLane = (id, roadId, x0, y0, z0, x1, y1, z1) => {
    const p0 = new THREE.Vector3(x0, y0, z0);
    const p1 = new THREE.Vector3(x1, y1, z1);
    const totalLength = p0.distanceTo(p1);
    return {
      id,
      roadId,
      points: [p0, p1],
      cumLengths: [0, totalLength],
      totalLength,
    };
  };
  const makeGraph = (lanes) => ({
    lanes,
    samplePose: TrafficLaneGraph.prototype.samplePose,
  });
  const targetSite = {
    label: 'synthetic_guard',
    roadId: 1001,
    x: 0,
    z: 0,
    minY: 9.0,
    maxY: 12.0,
    dirXZ: [1, 0],
    minDirDot: 0.5,
  };
  const negativeCases = [
    { name: 'same_xz_wrong_level', graph: makeGraph([makeLane(0, 1001, -5, 16.0, 0, 5, 16.0, 0)]) },
    { name: 'same_xz_wrong_direction', graph: makeGraph([makeLane(0, 1001, 5, 10.5, 0, -5, 10.5, 0)]) },
    { name: 'missing_target_road', graph: makeGraph([makeLane(0, 2002, -5, 10.5, 0, 5, 10.5, 0)]) },
  ];
  const results = {};
  for (const nc of negativeCases) {
    const probed = verifyReproSites(nc.graph, sampleRoad, asphaltInspector, [targetSite]);
    if (probed[0].matched) {
      throw new Error(`复现点负例 ${nc.name} 误匹配: ${JSON.stringify(probed[0])}`);
    }
    const failures = collectReproSiteFailures(probed);
    if (failures.length === 0) {
      throw new Error(`复现点负例 ${nc.name} 未触发失败断言`);
    }
    results[nc.name] = { matched: false, failedAsExpected: true, failure: failures[0] };
  }
  return results;
}

function verifyZhongdajie(visRoads, colRoads, piersFront, terrMesh) {
  const cam = new THREE.PerspectiveCamera(58.04, 1280 / 800, 0.1, 2000);
  cam.position.set(283, 62.95, 604.7);
  cam.lookAt(279.5, 62.65, 600.1);
  cam.updateMatrixWorld(true);

  const pixels = [
    [570, 407],
    [610, 407],
    [640, 407],
    [673, 407],
    [1060, 322],
    [1120, 324],
    [1160, 324],
    [1218, 324],
  ];
  const ray = new THREE.Raycaster();
  ray.firstHitOnly = true;
  ray.far = 25;
  const targets = [
    ['Col_Roads_Bridges', colRoads],
    ['Vis_Roads_Yuzhong', visRoads],
    ['Vis_Bridge_Piers', piersFront],
  ];
  const pixelResults = [];
  let pixelMiss = 0;
  for (const [px, py] of pixels) {
    const ndc = new THREE.Vector2((px / 1280) * 2 - 1, 1 - (py / 800) * 2);
    ray.setFromCamera(ndc, cam);
    const hits = [];
    for (const [name, mesh] of targets) {
      const h = ray.intersectObject(mesh, false)[0];
      if (h) hits.push({ name, dist: +h.distance.toFixed(3) });
    }
    const solidHit = hits.some((h) => h.name === 'Vis_Roads_Yuzhong' || h.name === 'Vis_Bridge_Piers');
    const colHit = hits.some((h) => h.name === 'Col_Roads_Bridges');
    if (!solidHit || !colHit) pixelMiss += 1;
    pixelResults.push({ px, py, hits });
  }

  // 坡脚 (284, 62.43, 599.42) 沿 (-0.809, -0.588) 连续 10m 每 0.10m 验证沥青与碰撞连续支撑
  const startX = 284;
  const startZ = 599.42;
  const dirX = -0.809;
  const dirZ = -0.588;
  const down = new THREE.Vector3(0, -1, 0);
  let samples = 0;
  let asphaltMiss = 0;
  let colMiss = 0;
  let terrBlocked = 0;
  let maxVisColDelta = 0;
  let prevY = 62.43;
  for (let d = 0; d <= 10.0 + 1e-6; d += 0.1) {
    samples += 1;
    const x = startX + dirX * d;
    const z = startZ + dirZ * d;
    ray.set(new THREE.Vector3(x, prevY + 2.0, z), down);
    ray.far = 4.0;
    const vh = ray.intersectObject(visRoads, false)[0];
    const ch = ray.intersectObject(colRoads, false)[0];
    const th = ray.intersectObject(terrMesh, false)[0];
    if (!vh) {
      asphaltMiss += 1;
      continue;
    }
    if (!ch) {
      colMiss += 1;
      continue;
    }
    maxVisColDelta = Math.max(maxVisColDelta, Math.abs(vh.point.y - ch.point.y));
    if (th && th.point.y > vh.point.y + 0.03) {
      terrBlocked += 1;
    }
    prevY = vh.point.y;
  }

  return {
    pixelCount: pixels.length,
    pixelMiss,
    pixelResults,
    rampSamples: samples,
    asphaltMiss,
    colMiss,
    terrBlocked,
    maxVisColDeltaMm: +(maxVisColDelta * 1000).toFixed(2),
  };
}

function verifyNamedCameraSightlines(visRoads, piersFront, terrMesh) {
  const ray = new THREE.Raycaster();
  ray.firstHitOnly = true;
  ray.far = 40;
  const cams = [
    { name: '朝东路', pos: [700.1, 34.3, -298.8], look: [692, 30.4, -296.51] },
    { name: '长江滨江路', pos: [594, 10.1, 484], look: [600, 8.54, 482] },
  ];
  const out = [];
  for (const c of cams) {
    const cam = new THREE.PerspectiveCamera(58.04, 1280 / 800, 0.1, 2000);
    cam.position.set(...c.pos);
    cam.lookAt(...c.look);
    cam.updateMatrixWorld(true);
    const counts = { road: 0, pier: 0, terr: 0, sky: 0 };
    const terrHits = [];
    for (let gy = -2; gy <= 2; gy += 1) {
      for (let gx = -2; gx <= 2; gx += 1) {
        ray.setFromCamera(new THREE.Vector2(gx * 0.25, gy * 0.25), cam);
        let best = ['sky', Infinity, null];
        for (const [k, m] of [['road', visRoads], ['pier', piersFront], ['terr', terrMesh]]) {
          const h = ray.intersectObject(m, false)[0];
          if (h && h.distance < best[1]) best = [k, h.distance, h.point];
        }
        counts[best[0]] += 1;
        if (best[0] === 'terr' && terrHits.length < 4) {
          terrHits.push([+best[2].x.toFixed(2), +best[2].y.toFixed(2), +best[2].z.toFixed(2)]);
        }
      }
    }
    out.push({ name: c.name, counts, terrHits });
  }
  return out;
}

export async function runRoadAndTrafficRegression(glbPath = DEFAULT_GLB) {
  const pack = JSON.parse(fs.readFileSync(RADAR_PATH, 'utf8'));
  const report = JSON.parse(fs.readFileSync(PLAN_JSON, 'utf8'));
  const trafficMod = await import(transpileToDataUrl(path.join(SRC_ROOT, 'engine/traffic/TrafficLaneGraph.ts')));

  await MeshoptDecoder.ready;
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const doc = await io.read(glbPath);

  const visRoads = buildWorldMesh(doc, 'Vis_Roads_Yuzhong');
  const visBridges = buildWorldMesh(doc, 'Vis_Bridges_Yuzhong');
  const colRoads = buildWorldMesh(doc, 'Col_Roads_Bridges');
  const piersFront = buildWorldMesh(doc, 'Vis_Bridge_Piers');
  const terrMesh = buildWorldMesh(doc, 'Vis_Terrain_Yuzhong');
  const sampleRoad = createRoadSampler(visRoads, visBridges, terrMesh);
  const asphaltInspector = createUpwardAsphaltInspector(visRoads, visBridges);

  try {
    verifyMissingSupportFails(trafficMod.TrafficLaneGraph, sampleRoad);
    const reproSiteGuards = verifyReproSiteGuards(trafficMod.TrafficLaneGraph, sampleRoad, asphaltInspector);

    const t0 = performance.now();
    const graph = new trafficMod.TrafficLaneGraph();
    graph.buildFromRoads(pack.roads, sampleRoad);
    const buildMs = +(performance.now() - t0).toFixed(1);

    const sweepAll = runDenseLaneSweep(graph, sampleRoad, asphaltInspector, false);
    const sweepInterior = runDenseLaneSweep(graph, sampleRoad, asphaltInspector, true);
    const reproSites = verifyReproSites(graph, sampleRoad, asphaltInspector);
    const zhongdajie = verifyZhongdajie(visRoads, colRoads, piersFront, terrMesh);
    const sightlines = verifyNamedCameraSightlines(visRoads, piersFront, terrMesh);

    const uniqueJuncs = new Set(report.plans.map((p) => `${p.junctionXy[0]},${p.junctionXy[1]}`));
    const hasZhengyang = report.plans.some(
      (p) => Math.hypot(p.junctionXy[0] + 147.65, p.junctionXy[1] + 207.91) < 1.0,
    );

    return {
      glbPath,
      fillets: { junctions: uniqueJuncs.size, patches: report.plans.length, hasZhengyang },
      lanes: graph.lanes.length,
      buildMs,
      sweepAll,
      sweepInterior,
      reproSiteGuards,
      reproSites,
      zhongdajie,
      sightlines,
    };
  } finally {
    for (const m of [visRoads, visBridges, colRoads, piersFront, terrMesh]) {
      m.geometry.dispose();
      m.material.dispose();
    }
  }
}

export function assertRoadAndTrafficRegression(res) {
  const failures = [];
  if (res.fillets.junctions < 12 || res.fillets.patches < 25 || !res.fillets.hasZhengyang) {
    failures.push(`圆角覆盖异常: ${JSON.stringify(res.fillets)}`);
  }
  if (res.lanes < 200) {
    failures.push(`车道数量异常流失: ${res.lanes}`);
  }
  for (const [label, sw] of [['含首尾', res.sweepAll], ['去首尾2m', res.sweepInterior]]) {
    if (sw.miss !== 0) failures.push(`${label} 存在缺路面支撑点: miss=${sw.miss}`);
    if (sw.blocked !== 0) failures.push(`${label} 存在地形阻断路面点: blocked=${sw.blocked}`);
    if (sw.highGt25 !== 0 || sw.lowGt25 !== 0) {
      failures.push(`${label} 存在高差超 ±0.25m 点: high=${sw.highGt25}, low=${sw.lowGt25}, max=${sw.maxAbsErr}`);
    }
    if (sw.steepGt05 !== 0) failures.push(`${label} 存在逐段纵坡 >0.50: count=${sw.steepGt05}, max=${sw.maxSlope}`);
  }
  if (res.sweepInterior.independentWheelTrack85cm.badProbes > 175 || res.sweepInterior.independentWheelTrack85cm.badStations > 135) {
    failures.push(`内段 ±0.85m 独立轮迹基线劣化: ${JSON.stringify(res.sweepInterior.independentWheelTrack85cm)}`);
  }
  failures.push(...collectReproSiteFailures(res.reproSites));
  if (res.zhongdajie.pixelMiss !== 0) {
    failures.push(`中大街 59146666 侧视 8 射线未全部命中实体: miss=${res.zhongdajie.pixelMiss}`);
  }
  if (res.zhongdajie.asphaltMiss !== 0 || res.zhongdajie.colMiss !== 0 || res.zhongdajie.terrBlocked !== 0 || res.zhongdajie.maxVisColDeltaMm > 20) {
    failures.push(`中大街坡脚 10m 连续沥青断言失败: ${JSON.stringify(res.zhongdajie)}`);
  }
  if (failures.length > 0) {
    throw new Error(`高密度车道与定点回归断言失败:\n- ${failures.join('\n- ')}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const glbArgIdx = process.argv.indexOf('--glb');
  const glbPath = glbArgIdx >= 0 ? path.resolve(process.argv[glbArgIdx + 1]) : DEFAULT_GLB;
  const doAssert = process.argv.includes('--assert');
  const res = await runRoadAndTrafficRegression(glbPath);
  console.log(JSON.stringify(res, null, 2));
  if (doAssert) {
    assertRoadAndTrafficRegression(res);
    console.error('[verify-road-and-traffic-regression] ALL ASSERTIONS PASSED');
  }
}
