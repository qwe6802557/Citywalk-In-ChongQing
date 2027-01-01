import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_ROOT = path.join(REPO_ROOT, 'apps', 'web-client', 'src');
const RADAR_PATH = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.radar.json');
const META_PATH = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.meta.json');

const moduleUrlCache = new Map();
function transpileToDataUrl(absTsPath) {
  const norm = path.resolve(absTsPath);
  if (moduleUrlCache.has(norm)) {
    return moduleUrlCache.get(norm);
  }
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

function createNoopCtx2d() {
  const noop = () => {};
  const grad = { addColorStop: noop };
  return new Proxy(
    {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'round',
      lineJoin: 'round',
      globalAlpha: 1,
      lineDashOffset: 0,
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      createLinearGradient: () => grad,
      createRadialGradient: () => grad,
    },
    {
      get(target, prop) {
        if (prop in target) {
          return target[prop];
        }
        return noop;
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    },
  );
}

function createStubCanvas(width = 296, height = 186) {
  const ctx = createNoopCtx2d();
  return {
    width,
    height,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ width, height }),
  };
}

function makeRoad(id, name, tier, oneway, pts, extra = {}) {
  const avgY = pts.reduce((acc, p) => acc + p[1], 0) / pts.length;
  return {
    id,
    name,
    tier,
    bridge: Boolean(extra.bridge),
    oneway,
    ...(extra.onewayDir !== undefined ? { onewayDir: extra.onewayDir } : {}),
    width: extra.width ?? 9,
    avgY,
    pts,
  };
}

function polylineLen(pts) {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += Math.hypot(
      pts[i][0] - pts[i - 1][0],
      pts[i][1] - pts[i - 1][1],
      pts[i][2] - pts[i - 1][2],
    );
  }
  return sum;
}

function hasConn(connSet, a, ai, b, bi) {
  const k1 = `${a}:${ai}|${b}:${bi}`;
  const k2 = `${b}:${bi}|${a}:${ai}`;
  return connSet.has(k1) || connSet.has(k2);
}

function hasRoadPairConn(connections, idA, idB) {
  return connections.some(
    ([a, , b]) => (a === idA && b === idB) || (a === idB && b === idA),
  );
}

function buildDirectedSegmentSet(roads) {
  const directedEdges = [];
  for (const r of roads) {
    if (r.tier === 3) continue;
    const dir = r.oneway ? (r.onewayDir === -1 ? -1 : 1) : 0;
    for (let i = 0; i < r.pts.length - 1; i += 1) {
      const p0 = r.pts[i];
      const p1 = r.pts[i + 1];
      if (dir !== -1) directedEdges.push([p0, p1, r.id]);
      if (dir !== 1) directedEdges.push([p1, p0, r.id]);
    }
  }
  return directedEdges;
}

function pointOnSegmentDist(p, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const vz = b[2] - a[2];
  const lsq = vx * vx + vy * vy + vz * vz;
  const t = lsq > 1e-8
    ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy + (p[2] - a[2]) * vz) / lsq))
    : 0;
  return Math.hypot(
    p[0] - (a[0] + vx * t),
    p[1] - (a[1] + vy * t),
    p[2] - (a[2] + vz * t),
  );
}

function assertPolylineFollowsDirectedEdges(poly, directedEdges, label) {
  assert.ok(poly.length >= 2, `${label} 折线点数不足 2`);
  for (let i = 0; i < poly.length - 1; i += 1) {
    const a = poly[i];
    const b = poly[i + 1];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (segLen <= 1e-3) continue;
    const mid = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5];
    const dirX = (b[0] - a[0]) / segLen;
    const dirY = (b[1] - a[1]) / segLen;
    const dirZ = (b[2] - a[2]) / segLen;
    let matched = false;
    for (const [ea, eb] of directedEdges) {
      const elen = Math.hypot(eb[0] - ea[0], eb[1] - ea[1], eb[2] - ea[2]);
      if (elen <= 1e-4) continue;
      if (pointOnSegmentDist(mid, ea, eb) > 0.25) continue;
      const dot = (
        dirX * (eb[0] - ea[0]) +
        dirY * (eb[1] - ea[1]) +
        dirZ * (eb[2] - ea[2])
      ) / elen;
      if (dot > 0.96) {
        matched = true;
        break;
      }
    }
    assert.ok(matched, `${label} 存在逆行或跳层非法段 ${i}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
  }
}

async function main() {
  const navMod = await import(transpileToDataUrl(path.join(SRC_ROOT, 'engine/minimap/RoadGraphNavigator.ts')));
  const minimapMod = await import(transpileToDataUrl(path.join(SRC_ROOT, 'engine/minimap/MinimapRenderer.ts')));
  const trafficMod = await import(transpileToDataUrl(path.join(SRC_ROOT, 'engine/traffic/TrafficLaneGraph.ts')));
  const raceMod = await import(transpileToDataUrl(path.join(SRC_ROOT, 'engine/gameplay/race/RaceCourseCatalog.ts')));
  const trialMod = await import(transpileToDataUrl(path.join(SRC_ROOT, 'engine/gameplay/race/TimeTrialManager.ts')));

  const { RoadGraphNavigator } = navMod;
  const { MinimapRenderer } = minimapMod;
  const { TrafficLaneGraph } = trafficMod;
  const { RACE_COURSES, buildRaceCourseFromRoadGraph } = raceMod;
  const { TimeTrialManager } = trialMod;

  const pack = JSON.parse(fs.readFileSync(RADAR_PATH, 'utf8'));
  const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));
  const roadById = new Map(pack.roads.map((r) => [r.id, r]));

  assert.ok(Array.isArray(pack.roadConnections) && pack.roadConnections.length >= 400, '缺少生产 roadConnections');
  const connSet = new Set(pack.roadConnections.map(([a, ai, b, bi]) => `${a}:${ai}|${b}:${bi}`));

  for (const [a, ai, b, bi] of pack.roadConnections) {
    const ra = roadById.get(a);
    const rb = roadById.get(b);
    assert.ok(ra && rb, `连接引用了不存在的路段: ${a}, ${b}`);
    assert.ok(ai >= 0 && ai < ra.pts.length && bi >= 0 && bi < rb.pts.length, `连接索引越界: ${a}:${ai} <-> ${b}:${bi}`);
    const pa = ra.pts[ai];
    const pb = rb.pts[bi];
    const dh = Math.hypot(pa[0] - pb[0], pa[2] - pb[2]);
    const dv = Math.abs(pa[1] - pb[1]);
    assert.ok(dh <= 0.15 && dv <= 1.25, `连接坐标不一致: ${a}:${ai}=${pa} vs ${b}:${bi}=${pb} (dh=${dh}, dv=${dv})`);
  }

  assert.equal(hasRoadPairConn(pack.roadConnections, 754858720, 1466747853), false, '跨层 754858720 与 1466747853 不应连接');
  assert.equal(hasRoadPairConn(pack.roadConnections, 1501194643, 1501194644), false, '跨层步行桥 1501194643 与 1501194644 不应连接');
  assert.equal(hasRoadPairConn(pack.roadConnections, 804790928, 831047009), false, '千厮门桥面与桥下嘉滨路不应连接');

  assert.equal(hasRoadPairConn(pack.roadConnections, 345984422, 345984423), true, '千厮门南引道 345984422->345984423 必须连通');
  assert.equal(hasRoadPairConn(pack.roadConnections, 345984418, 819801616), true, '千厮门北引道 345984418->819801616 必须连通');
  assert.equal(hasRoadPairConn(pack.roadConnections, 345984424, 819801616), true, '千厮门北引道 345984424->819801616 必须连通');
  assert.equal(hasRoadPairConn(pack.roadConnections, 672167671, 831047009), true, '嘉陵江滨江路入桥口 672167671<->831047009 必须连通');
  assert.equal(hasRoadPairConn(pack.roadConnections, 809713498, 1416968837), true, '降采样受保护共享节点 809713498<->1416968837 必须保留');
  assert.equal(hasRoadPairConn(pack.roadConnections, 831047006, 1417501987), true, '降采样受保护共享节点 831047006<->1417501987 必须保留');
  assert.equal(hasRoadPairConn(pack.roadConnections, 1418261456, 1418261455), true, '降采样受保护共享节点 1418261456<->1418261455 必须保留');
  const isolatedOverpassStepsIds = [
    847288602, 847288603, 950173497, 950173498, 950173499,
    950173500, 1416968855, 1416968856, 1418261461, 1418261467,
  ];
  for (const ghostId of isolatedOverpassStepsIds) {
    assert.equal(roadById.has(ghostId), false, `孤立悬空无名梯坎残段 ${ghostId} 不应导出至雷达路网`);
  }
  assert.equal(roadById.has(312090245), true, '具名阶梯 十八梯 必须保留');
  assert.equal(roadById.has(847288619), true, '已连通梯坎 847288619 必须保留');

  assert.equal(hasConn(connSet, 1358370847, 0, 1358370847, roadById.get(1358370847).pts.length - 1), true, '解放碑广场闭合环路必须自闭环');

  assert.throws(() => new RoadGraphNavigator([makeRoad(1, 'bad', 1, true, [[0, 0, 0], [10, 0, 0]], { onewayDir: 2 })]), /onewayDir/);
  assert.throws(() => new RoadGraphNavigator([makeRoad(1, 'a', 1, false, [[0, 0, 0], [10, 0, 0]]), makeRoad(1, 'b', 1, false, [[10, 0, 0], [20, 0, 0]])], []), /重复道路 ID/);
  assert.throws(() => new RoadGraphNavigator([
    makeRoad(1, 'a', 1, false, [[0, 0, 0], [10, 0, 0]]),
    makeRoad(2, 'b', 1, false, [[0, 4, 0], [10, 4, 0]]),
  ], [[1, 0, 2, 0]]), /坐标不一致/);

  const prodNav = new RoadGraphNavigator(pack.roads, pack.roadConnections);
  const r152 = roadById.get(1526449546);
  const s152 = { x: r152.pts[0][0], y: r152.pts[0][1], z: r152.pts[0][2] };
  const e152 = { x: r152.pts[r152.pts.length - 1][0], y: r152.pts[r152.pts.length - 1][1], z: r152.pts[r152.pts.length - 1][2] };

  const jfdFwd = prodNav.computeRouteResult(s152, e152, false);
  assert.equal(jfdFwd.status, 'reached');
  assert.ok(jfdFwd.distanceMeters > 790 && jfdFwd.distanceMeters < 802, `解放东路顺行距离异常: ${jfdFwd.distanceMeters}`);

  const jfdRevDrive = prodNav.computeRouteResult(e152, s152, false);
  assert.equal(jfdRevDrive.status, 'unreachable');
  assert.equal(jfdRevDrive.reason, 'disconnected');
  assert.equal(jfdRevDrive.points.length, 0);
  assert.equal(jfdRevDrive.distanceMeters, null);
  assert.deepEqual(prodNav.computeRoute(e152, s152, false), []);

  const jfdMidA = {
    x: (r152.pts[20][0] + r152.pts[21][0]) * 0.5,
    y: (r152.pts[20][1] + r152.pts[21][1]) * 0.5,
    z: (r152.pts[20][2] + r152.pts[21][2]) * 0.5,
  };
  const jfdMidB = {
    x: (r152.pts[20][0] * 0.2 + r152.pts[21][0] * 0.8),
    y: (r152.pts[20][1] * 0.2 + r152.pts[21][1] * 0.8),
    z: (r152.pts[20][2] * 0.2 + r152.pts[21][2] * 0.8),
  };
  const jfdMidFwd = prodNav.computeRouteResult(jfdMidA, jfdMidB, false);
  assert.equal(jfdMidFwd.status, 'reached');
  assert.ok(Math.abs(jfdMidFwd.distanceMeters - Math.hypot(jfdMidB.x - jfdMidA.x, jfdMidB.y - jfdMidA.y, jfdMidB.z - jfdMidA.z)) < 0.05);
  const directedEdges = buildDirectedSegmentSet(pack.roads);
  const jfdMidRev = prodNav.computeRouteResult(jfdMidB, jfdMidA, false);
  if (jfdMidRev.status === 'reached') {
    assert.ok(jfdMidRev.distanceMeters > 200, `同边反向不得直退逆行: ${jfdMidRev.distanceMeters}m`);
    assertPolylineFollowsDirectedEdges(jfdMidRev.points, directedEdges, 'jfdMidRev');
  } else {
    assert.equal(jfdMidRev.status, 'unreachable');
    assert.equal(jfdMidRev.points.length, 0);
  }

  const jfdRevWalk = prodNav.computeRouteResult(e152, s152, true);
  assert.equal(jfdRevWalk.status, 'reached');
  assert.ok(Math.abs(jfdRevWalk.distanceMeters - jfdFwd.distanceMeters) < 0.5);

  const pose152 = prodNav.findNearestRoadPose(jfdMidA.x, jfdMidA.y, jfdMidA.z, true, 0);
  const segDx = r152.pts[21][0] - r152.pts[20][0];
  const segDz = r152.pts[21][2] - r152.pts[20][2];
  const segLen = Math.hypot(segDx, segDz);
  assert.ok(pose152 && (Math.sin(pose152.yaw) * segDx + Math.cos(pose152.yaw) * segDz) / segLen > 0.99, '解放东路复位朝向必须顺行');
  assert.equal(pose152.onewayDir, 1, '解放东路 onewayDir 必须为 1');

  const roundaboutIds = [59146749, 1189963548, 1540290266, 1540290286];
  for (const rbId of roundaboutIds) {
    const rb = roadById.get(rbId);
    assert.ok(rb && rb.oneway === true, `较场口环岛 ${rbId} 必须按隐式单行导出`);
  }
  const rb59 = roadById.get(59146749);
  const rbStart = { x: rb59.pts[0][0], y: rb59.pts[0][1], z: rb59.pts[0][2] };
  const rbNext = { x: rb59.pts[1][0], y: rb59.pts[1][1], z: rb59.pts[1][2] };
  const rbFwd = prodNav.computeRouteResult(rbStart, rbNext, false);
  assert.equal(rbFwd.status, 'reached', '较场口环岛顺行应可达');
  const rbRev = prodNav.computeRouteResult(rbNext, rbStart, false);
  assert.equal(rbRev.status, 'reached', '较场口环岛逆向两点应沿环线绕行可达');
  assert.ok(rbRev.distanceMeters > 80, `较场口环岛不得逆行直退: ${rbRev.distanceMeters}m`);
  assertPolylineFollowsDirectedEdges(rbRev.points, directedEdges, 'roundaboutRev');

  const r422 = roadById.get(345984422);
  const r928 = roadById.get(804790928);
  const qsmDrive = prodNav.computeRouteResult(
    { x: r422.pts[0][0], y: r422.pts[0][1], z: r422.pts[0][2] },
    { x: r928.pts[10][0], y: r928.pts[10][1], z: r928.pts[10][2] },
    false,
  );
  assert.equal(qsmDrive.status, 'reached', '千厮门南引道至桥面应顺行可达');

  const r809 = roadById.get(831047009);
  const r671 = roadById.get(672167671);
  const bridgeHeadDrive = prodNav.computeRouteResult(
    { x: r809.pts[r809.pts.length - 3][0], y: r809.pts[r809.pts.length - 3][1], z: r809.pts[r809.pts.length - 3][2] },
    { x: r671.pts[2][0], y: r671.pts[2][1], z: r671.pts[2][2] },
    false,
  );
  assert.equal(bridgeHeadDrive.status, 'reached', '嘉陵江滨江路入桥口应连通');

  const r853 = roadById.get(1466747853);
  const r720 = roadById.get(754858720);
  const crossDeckCheck = prodNav.computeRouteResult(
    { x: r853.pts[r853.pts.length - 1][0], y: r853.pts[r853.pts.length - 1][1], z: r853.pts[r853.pts.length - 1][2] },
    { x: r720.pts[0][0], y: r720.pts[0][1], z: r720.pts[0][2] },
    true,
  );
  assert.equal(crossDeckCheck.status, 'unreachable', '754858720 与 1466747853 在 dz=13.24m 处不得连通');

  const rSteps = roadById.get(847288619);
  const rTert = roadById.get(59146659);
  const stepGoal = { x: rSteps.pts[rSteps.pts.length - 1][0], y: rSteps.pts[rSteps.pts.length - 1][1], z: rSteps.pts[rSteps.pts.length - 1][2] };
  const tertStart = { x: rTert.pts[10][0], y: rTert.pts[10][1], z: rTert.pts[10][2] };
  assert.equal(prodNav.computeRouteResult(tertStart, stepGoal, true).status, 'reached', '步行必须保留梯坎路径');
  assert.equal(prodNav.computeRouteResult(tertStart, stepGoal, false).status, 'unreachable', '驾车必须拒绝梯坎路段');

  const crossNav = new RoadGraphNavigator([
    makeRoad(1, 'lower', 1, false, [[-12, 0, 0], [0, 0, 0], [12, 0, 0]]),
    makeRoad(2, 'upper', 1, false, [[0, 3.8, -12], [0, 3.8, 0], [0, 3.8, 12]], { bridge: true }),
  ]);
  assert.equal(crossNav.computeRouteResult({ x: -12, y: 0, z: 0 }, { x: 0, y: 3.8, z: 12 }, false).status, 'unreachable');
  assert.equal(crossNav.computeRouteResult({ x: -12, y: 0, z: 0 }, { x: 0, y: 3.8, z: 12 }, true).status, 'unreachable');

  const sameLayerNav = new RoadGraphNavigator([
    makeRoad(1, 'ew', 1, false, [[-12, 0, 0], [0, 0, 0], [12, 0, 0]]),
    makeRoad(2, 'ns', 1, false, [[0, 0, -12], [0, 0, 0], [0, 0, 12]]),
  ]);
  const sameLayerRoute = sameLayerNav.computeRouteResult({ x: -12, y: 0, z: 0 }, { x: 0, y: 0, z: 12 }, false);
  assert.equal(sameLayerRoute.status, 'reached');
  assert.ok(Math.abs(sameLayerRoute.distanceMeters - 24) < 0.05);

  const discNav = new RoadGraphNavigator([
    makeRoad(1, 'a', 1, false, [[0, 0, 0], [12, 0, 0], [24, 0, 0]]),
    makeRoad(2, 'b', 1, false, [[55, 0, 20], [67, 0, 20], [79, 0, 20]]),
  ]);
  const discRoute = discNav.computeRouteResult({ x: 0, y: 0, z: 0 }, { x: 55, y: 0, z: 20 }, false);
  assert.equal(discRoute.status, 'unreachable');
  assert.equal(discRoute.reason, 'disconnected');
  assert.deepEqual(discRoute.points, []);
  assert.equal(discRoute.distanceMeters, null);
  assert.deepEqual(discNav.computeRoute({ x: 0, y: 0, z: 0 }, { x: 55, y: 0, z: 20 }, true), []);

  const revOnewayNav = new RoadGraphNavigator([
    makeRoad(1, 'rev_main', 1, true, [[0, 0, 0], [100, 0, 0]], { onewayDir: -1 }),
    makeRoad(2, 'detour_a', 1, true, [[0, 0, 0], [0, 0, 50]]),
    makeRoad(3, 'detour_b', 1, true, [[0, 0, 50], [100, 0, 50]]),
    makeRoad(4, 'detour_c', 1, true, [[100, 0, 50], [100, 0, 0]]),
  ]);
  const revFwdLegal = revOnewayNav.computeRouteResult({ x: 80, y: 0, z: 0 }, { x: 20, y: 0, z: 0 }, false);
  assert.equal(revFwdLegal.status, 'reached');
  assert.ok(Math.abs(revFwdLegal.distanceMeters - 60) < 0.05);
  const revLoopDetour = revOnewayNav.computeRouteResult({ x: 20, y: 0, z: 0 }, { x: 80, y: 0, z: 0 }, false);
  assert.equal(revLoopDetour.status, 'reached');
  assert.ok(Math.abs(revLoopDetour.distanceMeters - 240) < 0.05, `合法绕行距离应为 240m，实际 ${revLoopDetour.distanceMeters}`);
  const revWalk = revOnewayNav.computeRouteResult({ x: 20, y: 0, z: 0 }, { x: 80, y: 0, z: 0 }, true);
  assert.equal(revWalk.status, 'reached');
  assert.ok(Math.abs(revWalk.distanceMeters - 60) < 0.05);
  const revPose = revOnewayNav.findNearestRoadPose(50, 0, 0, true, 0);
  assert.ok(revPose && Math.sin(revPose.yaw) < -0.99, 'onewayDir=-1 复位朝向必须指向 -X');
  assert.equal(revPose.onewayDir, -1, 'onewayDir=-1 路段必须透出 -1');
  const twoWayPose = sameLayerNav.findNearestRoadPose(-6, 0, 0, true, 0);
  assert.equal(twoWayPose?.onewayDir, 0, '双向路段 onewayDir 必须为 0');

  const trafficGraph = new TrafficLaneGraph();
  const sampleFlatRoad = (_x, _z, refY) => ({
    y: refY,
    normalY: 1,
    surface: 'road',
    isBridge: false,
  });
  trafficGraph.buildFromRoads([
    makeRoad(10, 'rev_dual', 1, true, [[0, 0, 0], [60, 0, 0]], { onewayDir: -1, width: 9 }),
    makeRoad(11, 'rev_single', 1, true, [[0, 0, 40], [60, 0, 40]], { onewayDir: -1, width: 4.5 }),
  ], sampleFlatRoad);
  const dualLanes = trafficGraph.lanes.filter((l) => l.roadId === 10);
  assert.equal(dualLanes.length, 2, '双向宽度的 onewayDir=-1 路段应生成 2 条车道');
  for (const lane of dualLanes) {
    assert.ok(lane.points[lane.points.length - 1].x < lane.points[0].x, 'onewayDir=-1 车道必须沿 -X 行驶');
  }
  const slowerDual = dualLanes.reduce((a, b) => (a.speedLimitMs < b.speedLimitMs ? a : b));
  const fasterDual = dualLanes.reduce((a, b) => (a.speedLimitMs > b.speedLimitMs ? a : b));
  assert.ok(slowerDual.points[0].z < fasterDual.points[0].z, 'onewayDir=-1 慢车道应位于行车方向右侧 (-Z)');
  const singleLanes = trafficGraph.lanes.filter((l) => l.roadId === 11);
  assert.equal(singleLanes.length, 1, '窄 onewayDir=-1 路段应生成 1 条车道');
  assert.ok(singleLanes[0].points[singleLanes[0].points.length - 1].x < singleLanes[0].points[0].x, '窄 onewayDir=-1 车道必须沿 -X 行驶');

  const noSnapStart = revOnewayNav.computeRouteResult({ x: 50, y: 12, z: 0 }, { x: 20, y: 0, z: 0 }, false);
  assert.equal(noSnapStart.status, 'unreachable');
  assert.equal(noSnapStart.reason, 'no_start_snap');
  const noSnapGoal = revOnewayNav.computeRouteResult({ x: 50, y: 0, z: 0 }, { x: 50, y: 0, z: 160 }, false);
  assert.equal(noSnapGoal.status, 'unreachable');
  assert.equal(noSnapGoal.reason, 'no_goal_snap');
  const sameMid = revOnewayNav.computeRouteResult({ x: 50, y: 0, z: 0 }, { x: 50, y: 0, z: 0 }, false);
  assert.equal(sameMid.status, 'same_point');
  assert.equal(sameMid.points.length, 1);
  assert.equal(sameMid.distanceMeters, 0);

  const junctionTieNav = new RoadGraphNavigator([
    makeRoad(1, 'in_a', 1, true, [[-10, 0, 0], [0, 0, 0]]),
    makeRoad(2, 'out_b', 1, true, [[0, 0, 0], [10, 0, 0]]),
  ]);
  const jTie = junctionTieNav.computeRouteResult({ x: 0, y: 0, z: 0 }, { x: -5, y: 0, z: 0 }, false);
  assert.equal(jTie.status, 'unreachable');
  const jTieFwd = junctionTieNav.computeRouteResult({ x: 0, y: 0, z: 0 }, { x: 5, y: 0, z: 0 }, false);
  assert.equal(jTieFwd.status, 'reached');
  assert.ok(Math.abs(jTieFwd.distanceMeters - 5) < 0.05);

  const oldWindow = globalThis.window;
  const oldFetch = globalThis.fetch;
  globalThis.window = { devicePixelRatio: 1, localStorage: { getItem: () => null, setItem: () => {} } };
  try {
    const miniPack = {
      halfExtent: 200,
      elevationDatum: 0,
      waterY: -3,
      gridN: 2,
      minY: 0,
      maxY: 10,
      heightB64: Buffer.from([0, 0, 0, 0]).toString('base64'),
      roads: [
        makeRoad(1, 'lower_oneway', 1, true, [[0, 0, 0], [80, 0, 0]]),
        makeRoad(2, 'upper_bridge', 1, false, [[0, 4.5, 0], [80, 4.5, 0]], { bridge: true }),
      ],
      roadConnections: [],
      buildings: [],
    };
    globalThis.fetch = async () => ({ ok: true, json: async () => miniPack });
    const mm = new MinimapRenderer();
    mm.loadPack = async function mockLoad() {
      this.pack = miniPack;
      this.heightGrid = new Float32Array([0, 0, 0, 0]);
      this.reliefCanvas = createStubCanvas(4, 4);
      this.navigator = new RoadGraphNavigator(miniPack.roads, miniPack.roadConnections);
    };
    await mm.loadPack();
    mm.attachCanvas(createStubCanvas(296, 186));
    mm.primePlayerPosition(60, 0, 0);
    mm.setWaypoint(20, 0, 0, '逆向终点', false);
    assert.equal(mm.getNavSummary().reachable, true);
    assert.equal(mm.getNavSummary().distanceMeters, 40);

    const frameBase = {
      dt: 0.016,
      elapsedSeconds: 1,
      playerX: 60,
      playerY: 0,
      playerZ: 0,
      playerYaw: 0,
      cameraYaw: 0,
      speedKmh: 0,
      isDriving: true,
      vehicleX: 60,
      vehicleY: 0,
      vehicleZ: 0,
      vehicleYaw: 0,
      landmarks: [],
      trains: [],
      trafficDots: [],
    };
    mm.renderFrame(frameBase);
    assert.equal(mm.getNavSummary().active, true);
    assert.equal(mm.getNavSummary().reachable, false, '切换驾驶模式后单行逆向必须重新计算为不可达');
    assert.equal(mm.getNavSummary().distanceMeters, null, '不可达不得伪造直线距离');
    assert.equal(mm.getNavRouteSnapshot().path.length, 0, '不可达不得保留虚构折线');
    assert.ok(mm.getNavRouteSnapshot().target !== null, '不可达应保留目标供清除或重算');

    mm.renderFrame({ ...frameBase, playerY: 4.5 });
    assert.equal(mm.getNavSummary().reachable, false, '同 XZ 抬升至桥面后与桥下目标不可达');
    mm.setWaypoint(20, 4.5, 0, '上层目标', true);
    assert.equal(mm.getNavSummary().reachable, true, '同层上层桥面目标应可达');
    assert.equal(mm.getNavSummary().distanceMeters, 40);
    mm.renderFrame({ ...frameBase, playerY: 12 });
    assert.equal(mm.getNavSummary().reachable, false, '起点高程大幅变化后应重算为无吸附不可达');
    mm.setWaypoint(52, 0, 0, '近距不可达单行', true);
    mm.renderFrame({ ...frameBase, playerX: 60, playerY: 0, playerZ: 0 });
    assert.equal(mm.getNavSummary().active, true, '不可达目标即便距离 < 16m 也不得被自动清除');
    assert.equal(mm.getNavSummary().reachable, false);
    assert.equal(mm.getNavRouteSnapshot().reachable, false);
    mm.setWaypoint(68, 0, 0, '近距可达目标', true);
    mm.renderFrame({ ...frameBase, playerX: 60, playerY: 0, playerZ: 0 });
    assert.equal(mm.getNavSummary().active, false, '可达目标进入 16m 范围后应正常清除');
    mm.clearWaypoint();
    assert.equal(mm.getNavSummary().active, false);

    mm.setWaypointFromCanvasClick(296, 0, true);
    assert.equal(mm.getNavSummary().active, true);
    assert.equal(mm.getNavSummary().reachable, false);
    assert.equal(mm.getNavSummary().distanceMeters, null);
  } finally {
    globalThis.window = oldWindow;
    globalThis.fetch = oldFetch;
  }

  const builtCourses = [];
  for (const spec of RACE_COURSES) {
    const built = buildRaceCourseFromRoadGraph(spec, prodNav);
    assert.equal(built.buildError, undefined, `赛道 ${spec.id} 构建失败: ${built.buildError}`);
    assert.ok(built.checkpoints.length >= 5, `赛道 ${spec.id} 检查点过少: ${built.checkpoints.length}`);
    const fullPoly = [];
    for (let i = 0; i < spec.viaAnchors.length - 1; i += 1) {
      const a = spec.viaAnchors[i];
      const b = spec.viaAnchors[i + 1];
      const seg = prodNav.computeRouteResult(
        { x: a[0], y: a[1], z: a[2] },
        { x: b[0], y: b[1], z: b[2] },
        false,
        { maxHorizDist: 10, maxVertDist: 3.0 },
      );
      assert.equal(seg.status, 'reached', `赛道 ${spec.id} 分段 ${i}->${i + 1} 失败`);
      assertPolylineFollowsDirectedEdges(seg.points, directedEdges, `${spec.id}[${i}->${i + 1}]`);
      for (const p of seg.points) fullPoly.push(p);
    }
    const avgKmhGold = (built.totalLengthMeters / 1000) / (spec.goldSeconds / 3600);
    builtCourses.push({
      id: spec.id,
      lengthMeters: built.totalLengthMeters,
      rawLegSum: Math.round(polylineLen(fullPoly)),
      checkpoints: built.checkpoints.length,
      goldSeconds: spec.goldSeconds,
      silverSeconds: spec.silverSeconds,
      bronzeSeconds: spec.bronzeSeconds,
      avgKmhGold: Number(avgKmhGold.toFixed(1)),
    });
  }

  const brokenCourse = buildRaceCourseFromRoadGraph(
    {
      id: 'jialing_sprint',
      name: 'broken',
      subtitle: '',
      viaAnchors: [[0, 0, 0], [55, 0, 20]],
      checkpointSpacingMeters: 100,
      goldSeconds: 30,
      silverSeconds: 40,
      bronzeSeconds: 50,
    },
    discNav,
  );
  assert.ok(brokenCourse.buildError, '断路赛道必须显式报告 buildError');
  assert.equal(brokenCourse.checkpoints.length, 0, '断路赛道不得伪造检查点');
  assert.equal(brokenCourse.totalLengthMeters, 0);

  const origErr = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  const manager = new TimeTrialManager();
  try {
    manager.initialize(new THREE.Scene(), discNav);
    assert.equal(logged.length, RACE_COURSES.length, 'TimeTrialManager 初始化必须明确报告每条失败赛道');
    assert.equal(manager.startCourse(RACE_COURSES[0].id), null, '不可用赛道不得启动');
  } finally {
    console.error = origErr;
    manager.dispose();
  }

  const spawn = meta.spawn;
  const spawnReport = {};
  for (const vp of [...meta.viewpoints, { id: 'yangtze_cableway', x: 452, y: 58.2, z: 396 }]) {
    const dr = prodNav.computeRouteResult({ x: spawn.x, y: spawn.y, z: spawn.z }, vp, false);
    const wk = prodNav.computeRouteResult({ x: spawn.x, y: spawn.y, z: spawn.z }, vp, true);
    spawnReport[vp.id] = {
      drive: dr.status === 'reached' ? Number(dr.distanceMeters.toFixed(1)) : dr.reason,
      walk: wk.status === 'reached' ? Number(wk.distanceMeters.toFixed(1)) : wk.reason,
    };
  }
  assert.equal(typeof spawnReport.jiefangbei.walk, 'number', '出生点步行至解放碑必须可达');
  assert.equal(typeof spawnReport.qiansimen.walk, 'number', '出生点步行至千厮门必须可达');
  assert.equal(typeof spawnReport.hongyadong.walk, 'number', '出生点步行至洪崖洞必须可达');

  console.log(JSON.stringify({
    ok: true,
    radarConnections: pack.roadConnections.length,
    jfd1526449546: {
      driveForwardM: Number(jfdFwd.distanceMeters.toFixed(1)),
      driveReverseStatus: jfdRevDrive.status,
      walkReverseM: Number(jfdRevWalk.distanceMeters.toFixed(1)),
    },
    builtCourses,
    spawnToViewpoints: spawnReport,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
