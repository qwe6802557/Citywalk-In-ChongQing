import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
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
const GLB_PATH = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.glb');
const RADAR_PATH = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.radar.json');

const moduleCache = new Map();
function transpileTs(absPath) {
  const norm = path.resolve(absPath);
  if (moduleCache.has(norm)) return moduleCache.get(norm);
  const source = fs.readFileSync(norm, 'utf8');
  let code = ts.transpileModule(source, {
    fileName: norm,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  code = code.replace(/from\s+['"]three['"]/g, `from ${JSON.stringify(import.meta.resolve('three'))}`);
  code = code.replace(/from\s+['"](@\/[^'"]+)['"]/g, (_m, spec) => {
    const target = path.join(SRC_ROOT, `${spec.slice(2)}.ts`);
    return `from ${JSON.stringify(transpileTs(target))}`;
  });
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  moduleCache.set(norm, url);
  return url;
}

/** 从 GLB 还原带真实节点世界矩阵（含量化变换）的静态网格，覆盖非单位矩阵路径 */
function buildNodeMeshWithTransform(doc, nodeName) {
  const nd = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  if (!nd || !nd.getMesh()) {
    throw new Error(`GLB 缺少节点: ${nodeName}`);
  }
  const positions = [];
  const indices = [];
  const raw = [0, 0, 0];
  let vertOffset = 0;
  for (const prim of nd.getMesh().listPrimitives()) {
    const pa = prim.getAttribute('POSITION');
    const idx = prim.getIndices();
    for (let i = 0; i < pa.getCount(); i += 1) {
      pa.getElement(i, raw);
      positions.push(raw[0], raw[1], raw[2]);
    }
    for (let i = 0; i < idx.getCount(); i += 1) {
      indices.push(idx.getScalar(i) + vertOffset);
    }
    vertOffset += pa.getCount();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  geo.computeBoundsTree();

  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
  mesh.name = nodeName;
  mesh.matrixAutoUpdate = false;
  mesh.matrix.fromArray(nd.getWorldMatrix());
  mesh.matrixWorld.copy(mesh.matrix);
  return mesh;
}

/** 构建与运行时一致的 6 个额外局部/稀疏静态网格（来福士露台 + 5 个索道站可步行网格 + 模拟全城梯坎） */
function buildExtraWalkableMeshes(cablewayMod, pack) {
  const meshes = [];
  const mat = new THREE.MeshBasicMaterial({ side: THREE.FrontSide });

  // 来福士八角露台
  const rafflesGeo = new THREE.CylinderGeometry(24, 24, 7.5, 8);
  const raffles = new THREE.Mesh(rafflesGeo, mat);
  raffles.name = 'JBZ_RafflesDeck_Slab';
  raffles.position.set(62, 7.75, -856);
  raffles.rotation.y = (24 * Math.PI) / 180;
  raffles.updateMatrixWorld(true);
  meshes.push(raffles);

  const start = cablewayMod.CABLEWAY_START_ANCHOR;
  const end = cablewayMod.CABLEWAY_END_ANCHOR;
  const lineYaw = Math.atan2(end.x - start.x, end.z - start.z);
  const stationGroup = new THREE.Group();
  stationGroup.position.set(start.x, start.y - 7.1, start.z);
  stationGroup.rotation.y = lineYaw;

  for (const spec of cablewayMod.CABLEWAY_NORTH_WALKABLE_LOCAL_BOXES) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(spec.size[0], spec.size[1], spec.size[2]), mat);
    m.name = spec.name;
    m.position.set(spec.center[0], spec.center[1], spec.center[2]);
    m.visible = false;
    stationGroup.add(m);
    meshes.push(m);
  }
  stationGroup.updateMatrixWorld(true);

  const plinth = new THREE.Mesh(new THREE.BoxGeometry(19.5, 9.0, 15.0), mat);
  plinth.name = 'Cableway_NorthPlinth';
  plinth.position.set(start.x, start.y - 11.4, start.z);
  plinth.rotation.y = lineYaw;
  plinth.updateMatrixWorld(true);
  meshes.push(plinth);

  const terraceGroup = new THREE.Group();
  terraceGroup.position.copy(cablewayMod.CABLEWAY_TERRACE_ORIGIN);
  terraceGroup.rotation.y = lineYaw;
  const span = cablewayMod.CABLEWAY_TERRACE_SPAN;
  const depth = cablewayMod.CABLEWAY_TERRACE_DEPTH;
  const eastExt = cablewayMod.CABLEWAY_TERRACE_EAST_EXT;

  const mainDeck = new THREE.Mesh(new THREE.BoxGeometry(span + 0.6, 0.48, depth), mat);
  mainDeck.name = 'Cableway_TerraceDeck_Main';
  mainDeck.position.set(0, -0.22, -depth * 0.5 + 0.25);
  terraceGroup.add(mainDeck);
  meshes.push(mainDeck);

  const eastDeck = new THREE.Mesh(new THREE.BoxGeometry(eastExt, 0.48, depth), mat);
  eastDeck.name = 'Cableway_TerraceDeck_East';
  eastDeck.position.set(span * 0.5 + eastExt * 0.5, -0.22, -depth * 0.5 + 0.25);
  terraceGroup.add(eastDeck);
  meshes.push(eastDeck);
  terraceGroup.updateMatrixWorld(true);

  // 全城梯坎稀疏合批网格（取前 26 条 tier=3 梯坎段构筑真实分布）
  const stepPositions = [];
  const stepIndices = [];
  const stepRoads = pack.roads.filter((r) => r.tier === 3 && r.pts.length >= 2).slice(0, 26);
  for (const rd of stepRoads) {
    for (let i = 0; i < rd.pts.length - 1; i += 1) {
      const a = rd.pts[i];
      const b = rd.pts[i + 1];
      const dx = b[0] - a[0];
      const dz = b[2] - a[2];
      const l = Math.hypot(dx, dz);
      if (l < 0.2) continue;
      const rx = (-dz / l) * 1.4;
      const rz = (dx / l) * 1.4;
      const base = stepPositions.length / 3;
      stepPositions.push(
        a[0] - rx, a[1] + 0.08, a[2] - rz,
        b[0] - rx, b[1] + 0.08, b[2] - rz,
        b[0] + rx, b[1] + 0.08, b[2] + rz,
        a[0] + rx, a[1] + 0.08, a[2] + rz,
      );
      stepIndices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  const stepGeo = new THREE.BufferGeometry();
  stepGeo.setAttribute('position', new THREE.Float32BufferAttribute(stepPositions, 3));
  stepGeo.setIndex(stepIndices);
  stepGeo.computeVertexNormals();
  stepGeo.computeBoundsTree();
  const stepMesh = new THREE.Mesh(stepGeo, mat);
  stepMesh.name = 'Vis_StepDecks_Yuzhong';
  stepMesh.updateMatrixWorld(true);
  meshes.push(stepMesh);

  return meshes;
}

/** 原始无空间粗筛的逐网格 Raycaster 基准实现，用于严格等价性对照与提速量化 */
function makeBaselineSampler(entries) {
  const raycaster = new THREE.Raycaster();
  raycaster.firstHitOnly = true;
  const origin = new THREE.Vector3();
  const dir = new THREE.Vector3(0, -1, 0);
  const tmpNorm = new THREE.Vector3();

  return (worldX, worldZ, refY) => {
    const rayTopY = refY !== undefined ? refY + 2.4 : 320;
    origin.set(worldX, rayTopY, worldZ);
    raycaster.set(origin, dir);
    raycaster.far = refY !== undefined ? 18 : 480;

    let bestY = -Infinity;
    let bestNx = 0;
    let bestNy = 1;
    let bestNz = 0;
    let bestAsphalt = false;
    let found = false;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const hits = raycaster.intersectObject(entry.mesh, false);
      if (hits.length === 0) continue;
      const hit = hits[0];
      if (hit.point.y > bestY) {
        bestY = hit.point.y;
        bestAsphalt = entry.isRoadAsphalt;
        found = true;
        if (hit.face) {
          tmpNorm.copy(hit.face.normal).applyMatrix3(entry.normalMatrix).normalize();
          if (tmpNorm.y < 0) tmpNorm.negate();
          bestNx = tmpNorm.x;
          bestNy = tmpNorm.y;
          bestNz = tmpNorm.z;
        }
      }
    }
    return found ? { y: bestY, normalX: bestNx, normalY: bestNy, normalZ: bestNz, isRoadAsphalt: bestAsphalt } : null;
  };
}

export async function verifyGroundSpatialIndex() {
  const [spatialMod, cablewayMod] = await Promise.all([
    import(transpileTs(path.join(SRC_ROOT, 'engine', 'world', 'GroundSurfaceSpatialIndex.ts'))),
    import(transpileTs(path.join(SRC_ROOT, 'engine', 'world', 'landmarks', 'YangtzeCablewayColliders.ts'))),
  ]);
  const pack = JSON.parse(fs.readFileSync(RADAR_PATH, 'utf8'));

  await MeshoptDecoder.ready;
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const doc = await io.read(GLB_PATH);

  const terrMesh = buildNodeMeshWithTransform(doc, 'Vis_Terrain_Yuzhong');
  const roadMesh = buildNodeMeshWithTransform(doc, 'Vis_Roads_Yuzhong');
  const bridgeMesh = buildNodeMeshWithTransform(doc, 'Vis_Bridges_Yuzhong');
  const extras = buildExtraWalkableMeshes(cablewayMod, pack);

  const allMeshes = [
    { mesh: terrMesh, isTerrain: true, isRoadAsphalt: false, isBridge: false },
    { mesh: roadMesh, isTerrain: false, isRoadAsphalt: true, isBridge: false },
    { mesh: bridgeMesh, isTerrain: false, isRoadAsphalt: true, isBridge: true },
    ...extras.map((mesh) => ({ mesh, isTerrain: false, isRoadAsphalt: false, isBridge: false })),
  ];

  const tBuild0 = performance.now();
  const index = new spatialMod.GroundSurfaceSpatialIndex();
  const baselineEntries = [];
  for (const item of allMeshes) {
    const normalMatrix = index.registerMesh(item.mesh, {
      isTerrain: item.isTerrain,
      isRoadAsphalt: item.isRoadAsphalt,
      isBridge: item.isBridge,
    });
    baselineEntries.push({ mesh: item.mesh, normalMatrix, isRoadAsphalt: item.isRoadAsphalt });
  }
  const buildMs = performance.now() - tBuild0;
  const baseline10 = makeBaselineSampler(baselineEntries);
  const baseline4 = makeBaselineSampler(baselineEntries.slice(0, 4));

  // 构建 3200 个真实查询样本：含全城人行道、多层立交 refY、索道站台/观景露台、来福士露台、梯坎
  const queries = [];
  for (const rd of pack.roads) {
    if (queries.length >= 2600) break;
    for (let i = 0; i < rd.pts.length; i += 2) {
      const p = rd.pts[i];
      if (Math.abs(p[0]) > 860 || Math.abs(p[2]) > 860) continue;
      queries.push([p[0] + 4.5, p[2] - 3.0, undefined]);
      queries.push([p[0], p[2], p[1]]);
      if (queries.length >= 2600) break;
    }
  }
  // 索道北站、悬挑站台、观景露台及周边斜坡密集样本
  const start = cablewayMod.CABLEWAY_START_ANCHOR;
  const end = cablewayMod.CABLEWAY_END_ANCHOR;
  const yaw = Math.atan2(end.x - start.x, end.z - start.z);
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  for (let u = -12; u <= 26; u += 2) {
    for (let v = -12; v <= 14; v += 2) {
      const wx = start.x + u * cosY + v * sinY;
      const wz = start.z - u * sinY + v * cosY;
      queries.push([wx, wz, undefined]);
      queries.push([wx, wz, 52.0]);
      queries.push([wx, wz, 48.0]);
    }
  }
  // 来福士露台密集样本
  for (let dx = -24; dx <= 24; dx += 4) {
    for (let dz = -24; dz <= 24; dz += 4) {
      queries.push([62 + dx, -856 + dz, undefined]);
      queries.push([62 + dx, -856 + dz, 11.5]);
    }
  }
  // 梯坎样本
  for (const rd of pack.roads.filter((r) => r.tier === 3).slice(0, 26)) {
    for (const p of rd.pts) {
      queries.push([p[0], p[2], undefined]);
      queries.push([p[0], p[2], p[1]]);
    }
  }

  let mismatches = 0;
  let maxDeltaY = 0;
  let maxDeltaN = 0;
  let cablewayHits = 0;
  let rafflesHits = 0;
  const outBuf = { y: 0, normalX: 0, normalY: 1, normalZ: 0, isRoadAsphalt: false };

  for (let i = 0; i < queries.length; i += 1) {
    const [x, z, refY] = queries[i];
    const exp = baseline10(x, z, refY);
    const got = index.sampleGroundSurface(x, z, refY, outBuf);
    if ((exp === null) !== (got === null)) {
      mismatches += 1;
      continue;
    }
    if (exp && got) {
      const dy = Math.abs(exp.y - got.y);
      const dn = Math.max(
        Math.abs(exp.normalX - got.normalX),
        Math.abs(exp.normalY - got.normalY),
        Math.abs(exp.normalZ - got.normalZ),
      );
      if (dy > maxDeltaY) maxDeltaY = dy;
      if (dn > maxDeltaN) maxDeltaN = dn;
      if (dy > 1e-4 || dn > 1e-3 || exp.isRoadAsphalt !== got.isRoadAsphalt) {
        mismatches += 1;
      }
      if (Math.hypot(x - 465, z - 420) < 20 && Math.abs(got.y - 51.61) < 0.05) {
        cablewayHits += 1;
      }
      if (Math.hypot(x - 62, z + 856) < 20 && Math.abs(got.y - 11.5) < 0.05) {
        rafflesHits += 1;
      }
    }
  }

  // 性能微基准：模拟 4 帧 × 2300 次索道站周边行人查询（热点场景）
  const hotQueries = [];
  for (let i = 0; i < 2300; i += 1) {
    const ang = (i * 2.39996) % (Math.PI * 2);
    const rad = 18 + (i % 90) * 1.4;
    hotQueries.push([452 + Math.cos(ang) * rad, 396 + Math.sin(ang) * rad, i % 5 === 0 ? 55.0 : undefined]);
  }
  const rounds = 5;
  // 预热 JIT
  for (let i = 0; i < 500; i += 1) {
    const [x, z, refY] = hotQueries[i];
    baseline10(x, z, refY);
    baseline4(x, z, refY);
    index.sampleGroundSurface(x, z, refY, outBuf);
  }

  const tBase10 = performance.now();
  for (let r = 0; r < rounds; r += 1) {
    for (let i = 0; i < hotQueries.length; i += 1) {
      const [x, z, refY] = hotQueries[i];
      baseline10(x, z, refY);
    }
  }
  const base10MsPerFrame = (performance.now() - tBase10) / rounds;

  const tBase4 = performance.now();
  for (let r = 0; r < rounds; r += 1) {
    for (let i = 0; i < hotQueries.length; i += 1) {
      const [x, z, refY] = hotQueries[i];
      baseline4(x, z, refY);
    }
  }
  const base4MsPerFrame = (performance.now() - tBase4) / rounds;

  const tOpt = performance.now();
  for (let r = 0; r < rounds; r += 1) {
    for (let i = 0; i < hotQueries.length; i += 1) {
      const [x, z, refY] = hotQueries[i];
      index.sampleGroundSurface(x, z, refY, outBuf);
    }
  }
  const optMsPerFrame = (performance.now() - tOpt) / rounds;

  // 同步校验 sampleRoadSurface 多层车行道采样与原始逐网格 Raycaster 的严格等价性
  const roadRay = new THREE.Raycaster();
  const roadOrig = new THREE.Vector3();
  const roadDir = new THREE.Vector3(0, -1, 0);
  const roadNormTmp = new THREE.Vector3();
  const roadBaselineEntries = baselineEntries.filter((e) => e.isRoadAsphalt);
  const baselineSampleRoad = (worldX, worldZ, refY) => {
    roadRay.firstHitOnly = false;
    roadOrig.set(worldX, refY + 2.4, worldZ);
    roadRay.set(roadOrig, roadDir);
    roadRay.far = 4.8;
    const hits = [];
    let bestDiff = Infinity;
    for (const entry of roadBaselineEntries) {
      for (const h of roadRay.intersectObject(entry.mesh, false)) {
        const diff = Math.abs(h.point.y - refY);
        if (diff > 1.8) continue;
        let nx = 0, ny = 1, nz = 0;
        if (h.face) {
          roadNormTmp.copy(h.face.normal).applyMatrix3(entry.normalMatrix).normalize();
          if (roadNormTmp.y < 0) roadNormTmp.negate();
          nx = roadNormTmp.x; ny = roadNormTmp.y; nz = roadNormTmp.z;
        }
        hits.push({ y: h.point.y, nx, ny, nz, isBridge: entry.mesh === bridgeMesh, diff });
        if (diff < bestDiff) bestDiff = diff;
      }
    }
    if (hits.length === 0) return null;
    const anchor = hits.find((h) => h.diff === bestDiff);
    let best = anchor;
    for (const c of hits) {
      if (Math.abs(c.y - anchor.y) <= 0.35 && c.y > best.y) best = c;
    }
    roadRay.firstHitOnly = true;
    roadOrig.set(worldX, best.y + 2.0, worldZ);
    roadRay.set(roadOrig, roadDir);
    roadRay.far = 3.0;
    const th = roadRay.intersectObject(terrMesh, false);
    const blockedByTerrain = th.length > 0 && th[0].point.y > best.y + 0.03;
    return { y: best.y, normalX: best.nx, normalY: best.ny, normalZ: best.nz, isBridge: best.isBridge, blockedByTerrain };
  };

  let roadSurfaceVerified = 0;
  let roadSurfaceMismatches = 0;
  for (let i = 0; i < Math.min(1000, queries.length); i += 1) {
    const [x, z, refY] = queries[i];
    if (refY === undefined) continue;
    roadSurfaceVerified += 1;
    const a = baselineSampleRoad(x, z, refY);
    const b = index.sampleRoadSurface(x, z, refY);
    if ((a === null) !== (b === null)) {
      roadSurfaceMismatches += 1;
    } else if (a && b) {
      if (
        Math.abs(a.y - b.y) > 1e-3 ||
        a.isBridge !== b.isBridge ||
        a.blockedByTerrain !== b.blockedByTerrain
      ) {
        roadSurfaceMismatches += 1;
      }
    }
  }

  for (const item of allMeshes) {
    item.mesh.geometry.dispose();
  }

  const summary = {
    entries: index.getEntryCount(),
    indexBuildMs: +buildMs.toFixed(2),
    verifiedQueries: queries.length,
    mismatches,
    roadSurfaceVerified,
    roadSurfaceMismatches,
    maxDeltaY: +maxDeltaY.toFixed(6),
    maxDeltaN: +maxDeltaN.toFixed(6),
    cablewayPlatformHits: cablewayHits,
    rafflesDeckHits: rafflesHits,
    perFrame2300QueriesMs: {
      baseline10Meshes: +base10MsPerFrame.toFixed(2),
      baseline4Meshes: +base4MsPerFrame.toFixed(2),
      spatialIndex10Meshes: +optMsPerFrame.toFixed(2),
      speedupVsBaseline10: +(base10MsPerFrame / Math.max(0.01, optMsPerFrame)).toFixed(2),
      speedupVsBaseline4: +(base4MsPerFrame / Math.max(0.01, optMsPerFrame)).toFixed(2),
    },
  };
  console.log(JSON.stringify(summary, null, 2));

  if (mismatches !== 0 || roadSurfaceMismatches !== 0) {
    throw new Error(
      `空间索引与基准射线存在不一致: groundMismatches=${mismatches}, roadMismatches=${roadSurfaceMismatches}`,
    );
  }
  if (cablewayHits === 0 || rafflesHits === 0) {
    throw new Error(`索道站台或来福士露台未正确命中: cableway=${cablewayHits}, raffles=${rafflesHits}`);
  }
  if (optMsPerFrame >= base4MsPerFrame) {
    throw new Error(
      `空间索引未优于原 4 网格基准: opt=${optMsPerFrame.toFixed(2)}ms vs base4=${base4MsPerFrame.toFixed(2)}ms`,
    );
  }
  return summary;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await verifyGroundSpatialIndex();
}
