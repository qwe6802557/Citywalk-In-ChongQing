import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import RAPIER from '@dimforge/rapier3d-compat';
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
const CABLE_GLB = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'models', 'yangtze_cablecar.glb');
const RADAR_PATH = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.radar.json');
const META_PATH = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.meta.json');

/** 轻量离线 Canvas 桩，使依赖程序化贴图画布的构建器可在纯 Node 环境中无浏览器运行 */
function installMinimalCanvasStub() {
  if (typeof globalThis.document !== 'undefined') return;
  const noopCtx = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'createLinearGradient') {
          return () => ({ addColorStop() {} });
        }
        return () => {};
      },
      set() {
        return true;
      },
    },
  );
  globalThis.document = {
    createElement() {
      return {
        width: 512,
        height: 512,
        getContext() {
          return noopCtx;
        },
      };
    },
  };
}

/** 递归将前端 TS 模块及其 @/ 内部依赖转译为 data: URL 模块以在 Node 中直接执行真实运行时逻辑 */
const moduleUrlCache = new Map();
function transpileToDataUrl(absTsPath) {
  const norm = path.resolve(absTsPath);
  if (moduleUrlCache.has(norm)) return moduleUrlCache.get(norm);

  const source = fs.readFileSync(norm, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: norm,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  let code = transpiled.outputText;
  const threeUrl = import.meta.resolve('three');
  code = code.replace(/from\s+['"]three['"]/g, `from ${JSON.stringify(threeUrl)}`);

  code = code.replace(/from\s+['"](@\/[^'"]+)['"]/g, (_m, spec) => {
    const rel = spec.slice(2);
    const targetTs = path.join(SRC_ROOT, `${rel}.ts`);
    const url = transpileToDataUrl(targetTs);
    return `from ${JSON.stringify(url)}`;
  });

  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  moduleUrlCache.set(norm, dataUrl);
  return dataUrl;
}

async function importTs(relFromSrc) {
  const url = transpileToDataUrl(path.join(SRC_ROOT, relFromSrc));
  return import(url);
}

function buildWorldMesh(doc, nodeName, side = THREE.FrontSide) {
  const nd = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  if (!nd || !nd.getMesh()) return null;
  const wm = new THREE.Matrix4().fromArray(nd.getWorldMatrix());
  const pos = [];
  const raw = [0, 0, 0];
  const v = new THREE.Vector3();
  for (const p of nd.getMesh().listPrimitives()) {
    const pa = p.getAttribute('POSITION');
    const idx = p.getIndices();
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
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side }));
  mesh.name = nodeName;
  mesh.updateMatrixWorld(true);
  return mesh;
}

function buildMergedBuildingsMesh(doc) {
  const pos = [];
  const raw = [0, 0, 0];
  const v = new THREE.Vector3();
  for (const nd of doc.getRoot().listNodes()) {
    if (!nd.getName().startsWith('Vis_Bldg_') || !nd.getMesh()) continue;
    const wm = new THREE.Matrix4().fromArray(nd.getWorldMatrix());
    for (const p of nd.getMesh().listPrimitives()) {
      const pa = p.getAttribute('POSITION');
      const idx = p.getIndices();
      for (let i = 0; i < idx.getCount(); i += 3) {
        for (let k = 0; k < 3; k += 1) {
          pa.getElement(idx.getScalar(i + k), raw);
          v.set(raw[0], raw[1], raw[2]).applyMatrix4(wm);
          pos.push(v.x, v.y, v.z);
        }
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  geo.computeBoundsTree();
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  mesh.updateMatrixWorld(true);
  return mesh;
}

function extractTerrainVertices(doc) {
  const nd = doc.getRoot().listNodes().find((n) => n.getName() === 'Vis_Terrain_Yuzhong');
  const wm = new THREE.Matrix4().fromArray(nd.getWorldMatrix());
  const prim = nd.getMesh().listPrimitives()[0];
  const pa = prim.getAttribute('POSITION');
  const verts = new Float32Array(pa.getCount() * 3);
  const raw = [0, 0, 0];
  const v = new THREE.Vector3();
  for (let i = 0; i < pa.getCount(); i += 1) {
    pa.getElement(i, raw);
    v.set(raw[0], raw[1], raw[2]).applyMatrix4(wm);
    verts[i * 3] = v.x;
    verts[i * 3 + 1] = v.y;
    verts[i * 3 + 2] = v.z;
  }
  return verts;
}

async function auditP0Cableway(io, terrMesh, visRoadsMesh, cablewayMod) {
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -18.5, z: 0 });
  const specs = cablewayMod.buildYangtzeCablewayColliderSpecs();
  const colNames = new Map();
  for (const s of specs) {
    const quat = new THREE.Quaternion().setFromEuler(s.rotationEuler);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed()
        .setTranslation(s.position.x, s.position.y, s.position.z)
        .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w }),
    );
    const col = world.createCollider(
      RAPIER.ColliderDesc.cuboid(s.halfExtents.x, s.halfExtents.y, s.halfExtents.z),
      body,
    );
    colNames.set(col.handle, s.name);
  }
  world.step();

  const start = cablewayMod.CABLEWAY_START_ANCHOR;
  const end = cablewayMod.CABLEWAY_END_ANCHOR;
  const yaw = Math.atan2(end.x - start.x, end.z - start.z);
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const stationOrig = new THREE.Vector3(start.x, start.y - 7.1, start.z);
  const terraceOrig = cablewayMod.CABLEWAY_TERRACE_ORIGIN;
  const toWorld = (orig, lx, ly, lz) =>
    new THREE.Vector3(orig.x + lx * cosY + lz * sinY, orig.y + ly, orig.z - lx * sinY + lz * cosY);

  const downProbes = [
    ['platform_center', stationOrig, 0, 5.0, 6.2, 51.61],
    ['platform_river_end', stationOrig, 0, 5.0, 10.8, 51.61],
    ['platform_left', stationOrig, -5.5, 5.0, 6.2, 51.61],
    ['platform_right', stationOrig, 5.5, 5.0, 6.2, 51.61],
    ['station_cap_L', stationOrig, -8.7, 5.0, 0.0, 51.225],
    ['station_cap_R', stationOrig, 8.7, 5.0, 0.0, 51.225],
    ['north_plinth_L', stationOrig, -9.4, 5.0, 3.0, 51.2],
    ['terrace_main', terraceOrig, 0, 4.0, -2.5, 56.57],
    ['terrace_east', terraceOrig, 15.0, 4.0, -2.5, 56.57],
  ];
  const downResults = [];
  for (const [label, orig, lx, ly, lz, expY] of downProbes) {
    const p = toWorld(orig, lx, ly, lz);
    const hit = world.castRay(new RAPIER.Ray({ x: p.x, y: p.y, z: p.z }, { x: 0, y: -1, z: 0 }), 12, true);
    const hitY = hit ? +(p.y - hit.timeOfImpact).toFixed(3) : null;
    downResults.push({
      label,
      expectedY: expY,
      hitY,
      deltaMm: hitY !== null ? +((hitY - expY) * 1000).toFixed(1) : null,
      collider: hit ? colNames.get(hit.collider.handle) : null,
    });
  }

  // Side probes (approaching from outside towards plinth/waitingHall/rails + under-platform pass-through!)
  const sideProbes = [
    ['outside_plinth_R_shot', stationOrig, 12.0, -0.5, 4.0, -1, 0, 0, true],
    ['outside_plinth_L_shot', stationOrig, -12.0, -0.5, 4.0, 1, 0, 0, true],
    ['platform_rail_R', stationOrig, 5.0, 1.2, 6.2, 1, 0, 0, true],
    ['platform_rail_L', stationOrig, -5.0, 1.2, 6.2, -1, 0, 0, true],
    ['waiting_hall_front', stationOrig, 0.0, 2.5, -13.0, 0, 0, 1, true],
    ['terrace_rail_front', terraceOrig, 0.0, 0.6, -2.5, 0, 0, 1, true],
    ['terrace_back_open', terraceOrig, 0.0, 0.9, -2.5, 0, 0, -1, false],
    ['under_platform_clear', stationOrig, -10.0, -2.0, 9.5, 1, 0, 0, false],
  ];
  const sideResults = [];
  for (const [label, orig, lx, ly, lz, ldx, ldy, ldz, expectHit] of sideProbes) {
    const p = toWorld(orig, lx, ly, lz);
    const d = new THREE.Vector3(ldx * cosY + ldz * sinY, ldy, -ldx * sinY + ldz * cosY).normalize();
    const hit = world.castRay(new RAPIER.Ray({ x: p.x, y: p.y, z: p.z }, { x: d.x, y: d.y, z: d.z }), 20, true);
    sideResults.push({
      label,
      expectHit,
      didHit: Boolean(hit),
      dist: hit ? +hit.timeOfImpact.toFixed(2) : null,
      collider: hit ? colNames.get(hit.collider.handle) : null,
      pass: Boolean(hit) === expectHit,
    });
  }

  // Compare cableway GLB bounds vs station colliders
  const cDoc = await io.read(CABLE_GLB);
  const stNode = cDoc.getRoot().listNodes().find((n) => n.getName() === 'Cableway_Station');
  const stBox = new THREE.Box3();
  const wm = new THREE.Matrix4().fromArray(stNode.getWorldMatrix());
  const raw = [0, 0, 0];
  const v = new THREE.Vector3();
  for (const p of stNode.getMesh().listPrimitives()) {
    const pa = p.getAttribute('POSITION');
    for (let i = 0; i < pa.getCount(); i += 1) {
      pa.getElement(i, raw);
      v.set(raw[0], raw[1], raw[2]).applyMatrix4(wm);
      stBox.expandByPoint(v);
    }
  }

  // Under-platform terrain clearance check
  const ray = new THREE.Raycaster();
  const upPt = toWorld(stationOrig, 0, 0, 9.5);
  ray.set(new THREE.Vector3(upPt.x, 300, upPt.z), new THREE.Vector3(0, -1, 0));
  ray.far = 400;
  const th = ray.intersectObject(terrMesh, false);
  const underTerrY = th.length ? th[0].point.y : null;
  const underClearance = underTerrY !== null ? +(stationOrig.y - 0.11 - underTerrY).toFixed(2) : null;

  // Check if any road overlaps MidCaisson
  const mid = cablewayMod.CABLEWAY_MID_ANCHOR;
  let midRoadHits = 0;
  for (let lx = -6.3; lx <= 6.3; lx += 0.7) {
    for (let lz = -2.9; lz <= 2.9; lz += 0.7) {
      const wp = toWorld(mid, lx, 0, lz);
      ray.set(new THREE.Vector3(wp.x, 50, wp.z), new THREE.Vector3(0, -1, 0));
      ray.far = 100;
      if (ray.intersectObject(visRoadsMesh, false).length > 0) midRoadHits += 1;
    }
  }

  world.free();
  return {
    colliderCount: specs.length,
    stationGlbLocalBounds: {
      min: stBox.min.toArray().map((x) => +x.toFixed(3)),
      max: stBox.max.toArray().map((x) => +x.toFixed(3)),
    },
    underPlatformClearanceM: underClearance,
    midCaissonRoadOverlapHits: midRoadHits,
    downProbesPass: downResults.every((r) => r.deltaMm !== null && Math.abs(r.deltaMm) <= 1.0),
    sideProbesPass: sideResults.every((r) => r.pass),
    downResults,
    sideResults,
  };
}

export async function runRuntimeAudit(glbPath = DEFAULT_GLB) {
  installMinimalCanvasStub();
  const pack = JSON.parse(fs.readFileSync(RADAR_PATH, 'utf8'));
  const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));

  const [
    terrFieldMod,
    cablewayMod,
    retainingMod,
    markingsMod,
    interMod,
    furnitureMod,
    streetLifeMod,
    pedMod,
    trafficMod,
  ] = await Promise.all([
    importTs('engine/physics/TerrainElevationField.ts'),
    importTs('engine/world/landmarks/YangtzeCablewayColliders.ts'),
    importTs('engine/world/props/RoadRetainingWallBuilder.ts'),
    importTs('engine/world/materials/RoadMarkingsBuilder.ts'),
    importTs('engine/traffic/signals/IntersectionDetector.ts'),
    importTs('engine/world/props/furniture/StreetFurnitureLayout.ts'),
    importTs('engine/world/props/streetlife/ChongqingStreetLifeLayout.ts'),
    importTs('engine/pedestrians/PedestrianGraphBuilder.ts'),
    importTs('engine/traffic/TrafficLaneGraph.ts'),
  ]);

  await MeshoptDecoder.ready;
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const doc = await io.read(glbPath);

  const terrMesh = buildWorldMesh(doc, 'Vis_Terrain_Yuzhong', THREE.FrontSide);
  const visRoads = buildWorldMesh(doc, 'Vis_Roads_Yuzhong', THREE.FrontSide);
  const visBridges = buildWorldMesh(doc, 'Vis_Bridges_Yuzhong', THREE.FrontSide);
  const piersFront = buildWorldMesh(doc, 'Vis_Bridge_Piers', THREE.FrontSide);
  const bldgsMesh = buildMergedBuildingsMesh(doc);
  const terrVerts = extractTerrainVertices(doc);
  const terrField = terrFieldMod.TerrainElevationField.fromWorldVertices(terrVerts);
  const sampleTerrainY = (x, z) => terrField.sampleY(x, z);

  const ray = new THREE.Raycaster();
  const rOrig = new THREE.Vector3();
  const rDir = new THREE.Vector3(0, -1, 0);

  const sampleVisualTerrainY = (x, z) => {
    ray.firstHitOnly = true;
    rOrig.set(x, 320, z);
    ray.set(rOrig, rDir);
    ray.far = 520;
    const h = ray.intersectObject(terrMesh, false);
    return h.length ? h[0].point.y : null;
  };

  const groundEntries = [terrMesh, visRoads, visBridges];
  const sampleVisualGround = (x, z, refY) => {
    ray.firstHitOnly = true;
    rOrig.set(x, refY !== undefined ? refY + 2.4 : 320, z);
    ray.set(rOrig, rDir);
    ray.far = refY !== undefined ? 18 : 480;
    let bestY = -Infinity;
    let bestNy = 1;
    let isRoadAsphalt = false;
    let found = false;
    for (const m of groundEntries) {
      const h = ray.intersectObject(m, false);
      if (!h.length) continue;
      if (h[0].point.y > bestY) {
        bestY = h[0].point.y;
        bestNy = h[0].face ? Math.abs(h[0].face.normal.y) : 1;
        isRoadAsphalt = m === visRoads || m === visBridges;
        found = true;
      }
    }
    return found ? { y: bestY, normalX: 0, normalY: bestNy, normalZ: 0, isRoadAsphalt } : null;
  };

  const sampleVisualRoadSurface = (x, z, refY) => {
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
    const th = ray.intersectObject(terrMesh, false);
    const blockedByTerrain = th.some((h) => h.point.y > best.y + 0.03);
    return {
      y: best.y,
      normalX: best.nx,
      normalY: best.ny,
      normalZ: best.nz,
      isBridge: best.isBridge,
      blockedByTerrain,
    };
  };

  // --- P0 ---
  const p0 = await auditP0Cableway(io, terrMesh, visRoads, cablewayMod);

  // --- P1: Retaining walls & overlap with Blender curb skirts ---
  const wallScene = new THREE.Scene();
  const wallBuilder = new retainingMod.RoadRetainingWallBuilder();
  const wallRes = wallBuilder.build(wallScene, pack, sampleTerrainY, sampleVisualTerrainY);

  // Check duplicate / poke-through between copingSegments (where runtime wall exists) and Blender curb skirts (piersFront)
  let copingOverlapWithSkirt = 0;
  let skirtPokeThroughWall = 0;
  const pokeThroughSamples = [];
  const copingMesh = wallScene.getObjectByName('Vis_RetainingWall_Coping');
  const wallMesh = wallRes.occluderMesh;
  if (wallMesh) wallMesh.updateMatrixWorld(true);

  const wallRay = new THREE.Raycaster();
  wallRay.firstHitOnly = true;
  for (let i = 0; i < wallRes.copingSegments.length; i += 2) {
    const c = wallRes.copingSegments[i];
    const mx = (c.ax + c.bx) * 0.5;
    const my = (c.ay + c.by) * 0.5;
    const mz = (c.az + c.bz) * 0.5;
    const dx = c.bx - c.ax;
    const dz = c.bz - c.az;
    const sl = Math.hypot(dx, dz);
    if (sl < 0.3) continue;
    // Probe from both perpendicular directions toward the wall just below coping (my - 0.25)
    const nx = -dz / sl;
    const nz = dx / sl;
    for (const s of [-1, 1]) {
      const ox = mx + nx * s * 1.4;
      const oz = mz + nz * s * 1.4;
      const oy = my - 0.25;
      wallRay.set(new THREE.Vector3(ox, oy, oz), new THREE.Vector3(-nx * s, 0, -nz * s));
      wallRay.far = 1.65;
      const wHit = wallMesh ? wallRay.intersectObject(wallMesh, false)[0] : null;
      const pHit = wallRay.intersectObject(piersFront, false)[0];
      if (wHit && pHit && Math.abs(wHit.distance - pHit.distance) < 0.6) {
        copingOverlapWithSkirt += 1;
        // If Blender concrete skirt is closer to the outside viewer than the runtime masonry wall -> pokes through!
        if (pHit.distance + 0.01 < wHit.distance) {
          skirtPokeThroughWall += 1;
          if (pokeThroughSamples.length < 15) {
            pokeThroughSamples.push({
              x: +mx.toFixed(2),
              y: +my.toFixed(2),
              z: +mz.toFixed(2),
              pierDist: +pHit.distance.toFixed(3),
              wallDist: +wHit.distance.toFixed(3),
              pokeM: +(wHit.distance - pHit.distance).toFixed(3),
            });
          }
        }
        break;
      }
    }
  }

  // 检查运行时陆上高架 T 型桥墩（InstancedMesh）是否侵入任意下方真实道路净空
  const instancedPiers = [];
  wallScene.traverse((o) => {
    if (o.isInstancedMesh) instancedPiers.push(o);
  });
  const overlandPierCount = instancedPiers.length > 0 ? instancedPiers[0].count : 0;
  let overlandPierRoadIntrusions = 0;
  const overlandPierIntrusionSamples = [];
  if (instancedPiers.length > 0) {
    const shaftMesh = instancedPiers[0];
    const mat4 = new THREE.Matrix4();
    const posV = new THREE.Vector3();
    const quatV = new THREE.Quaternion();
    const scaleV = new THREE.Vector3();
    for (let i = 0; i < shaftMesh.count; i += 1) {
      shaftMesh.getMatrixAt(i, mat4);
      mat4.decompose(posV, quatV, scaleV);
      const halfH = scaleV.y * 0.5;
      const botY = posV.y - halfH;
      const topY = posV.y + halfH;
      ray.firstHitOnly = false;
      rOrig.set(posV.x, topY + 0.2, posV.z);
      ray.set(rOrig, rDir);
      ray.far = scaleV.y + 4.0;
      const hits = [
        ...ray.intersectObject(visRoads, false),
        ...ray.intersectObject(visBridges, false),
      ];
      const blockedRoad = hits.find(
        (h) => h.face && h.face.normal.y > 0.35 && h.point.y >= botY - 0.5 && h.point.y <= topY - 0.35,
      );
      if (blockedRoad) {
        overlandPierRoadIntrusions += 1;
        if (overlandPierIntrusionSamples.length < 8) {
          overlandPierIntrusionSamples.push({
            pierIdx: i,
            x: +posV.x.toFixed(2),
            roadY: +blockedRoad.point.y.toFixed(2),
            pierBotY: +botY.toFixed(2),
            pierTopY: +topY.toFixed(2),
            z: +posV.z.toFixed(2),
          });
        }
      }
    }
  }

  // --- P1: Road Markings ---
  const allViewpoints = [
    ...meta.viewpoints,
    { id: 'yangtze_cableway', label: '长江索道', x: 452, y: 58.2, z: 396, yaw: 4.17, vehicleX: 446, vehicleY: 59.8, vehicleZ: 392 },
  ];
  const trafficBuildStart = performance.now();
  const trafficGraph = new trafficMod.TrafficLaneGraph();
  trafficGraph.buildFromRoads(pack.roads, sampleVisualRoadSurface);
  const trafficBuildMs = +(performance.now() - trafficBuildStart).toFixed(1);
  const intersections = interMod.detectSignalIntersections(
    pack.roads,
    allViewpoints,
    sampleTerrainY,
    pack.waterY,
    pack.buildings,
    sampleVisualGround,
  );
  const signalPoles = intersections.flatMap((inter) => inter.poles);

  const markScene = new THREE.Scene();
  const markBuilder = new markingsMod.RoadMarkingsBuilder();
  markBuilder.build(markScene, pack.roads, intersections, sampleVisualRoadSurface, sampleVisualGround, pack.buildings);
  const yellowMesh = markScene.getObjectByName('Road_Markings_Yellow');
  const whiteMesh = markScene.getObjectByName('Road_Markings_White');
  let markTris = 0;
  let markFloatCount = 0;
  let markBuriedCount = 0;
  let markChecked = 0;
  const markIssues = [];
  for (const m of [yellowMesh, whiteMesh]) {
    if (!m) continue;
    const pos = m.geometry.getAttribute('position');
    const idx = m.geometry.getIndex();
    markTris += idx ? idx.count / 3 : pos.count / 3;
    const stride = Math.max(1, Math.floor(pos.count / 1200));
    for (let i = 0; i < pos.count; i += stride) {
      const mx = pos.getX(i), my = pos.getY(i), mz = pos.getZ(i);
      markChecked += 1;
      const rs = sampleVisualRoadSurface(mx, mz, my);
      if (!rs) {
        markFloatCount += 1;
        if (markIssues.length < 10) markIssues.push({ kind: 'noRoadUnder', x: +mx.toFixed(1), y: +my.toFixed(2), z: +mz.toFixed(1) });
      } else if (my - rs.y > 0.16) {
        markFloatCount += 1;
        if (markIssues.length < 10) markIssues.push({ kind: 'floating', x: +mx.toFixed(1), y: +my.toFixed(2), roadY: +rs.y.toFixed(2), z: +mz.toFixed(1) });
      } else if (rs.blockedByTerrain || my - rs.y < -0.01) {
        markBuriedCount += 1;
        if (markIssues.length < 10) markIssues.push({ kind: 'buried', x: +mx.toFixed(1), y: +my.toFixed(2), roadY: +rs.y.toFixed(2), z: +mz.toFixed(1) });
      }
    }
  }

  // --- P2: Street Furniture, Stairs, Pedestrians, Vehicles ---
  const furnitureLayout = furnitureMod.computeStreetFurnitureLayout(
    pack,
    allViewpoints,
    sampleTerrainY,
    signalPoles,
    sampleVisualGround,
    wallRes.copingSegments,
  );
  const streetLifeLayout = streetLifeMod.computeChongqingStreetLifeLayout(
    pack,
    allViewpoints,
    furnitureLayout,
    wallRes.copingSegments,
    sampleTerrainY,
    (x, z) => sampleVisualGround(x, z),
    signalPoles,
  );

  // Spot-check Street Furniture & Street Life props vs asphalt & buildings & ground height
  const checkProps = (list, label) => {
    let onAsphalt = 0, floating = 0, buried = 0;
    const samples = [];
    for (const p of list) {
      const g = sampleVisualGround(p.x, p.z, p.y + 1.0);
      if (!g) continue;
      if (g.isRoadAsphalt && Math.abs(g.y - p.y) < 1.2 && label !== 'lamps_bridge') {
        onAsphalt += 1;
        if (samples.length < 5) samples.push({ issue: 'onAsphalt', x: +p.x.toFixed(1), y: +p.y.toFixed(2), gY: +g.y.toFixed(2), z: +p.z.toFixed(1) });
      }
      if (p.y - g.y > 0.45) {
        floating += 1;
        if (samples.length < 5) samples.push({ issue: 'floating', x: +p.x.toFixed(1), y: +p.y.toFixed(2), gY: +g.y.toFixed(2), z: +p.z.toFixed(1) });
      }
      if (g.y - p.y > 0.65) {
        buried += 1;
        if (samples.length < 5) samples.push({ issue: 'buried', x: +p.x.toFixed(1), y: +p.y.toFixed(2), gY: +g.y.toFixed(2), z: +p.z.toFixed(1) });
      }
    }
    return { count: list.length, onAsphalt, floating, buried, samples };
  };

  // Spot-check Stairs (stepDeckChains)
  let stairPts = 0, stairFloating = 0, stairOnAsphalt = 0;
  const stairSamples = [];
  for (const ch of streetLifeLayout.stepDeckChains) {
    for (const pt of ch.points) {
      stairPts += 1;
      const g = sampleVisualGround(pt[0], pt[2], pt[1] + 1.2);
      if (!g) continue;
      if (pt[1] - g.y > 1.2) {
        stairFloating += 1;
        if (stairSamples.length < 6) stairSamples.push({ issue: 'floating', x: +pt[0].toFixed(1), y: +pt[1].toFixed(2), gY: +g.y.toFixed(2), z: +pt[2].toFixed(1) });
      }
      if (g.isRoadAsphalt && Math.abs(g.y - pt[1]) < 1.2) {
        stairOnAsphalt += 1;
        if (stairSamples.length < 6) stairSamples.push({ issue: 'onAsphalt', x: +pt[0].toFixed(1), y: +pt[1].toFixed(2), gY: +g.y.toFixed(2), z: +pt[2].toFixed(1) });
      }
    }
  }

  // Spot-check Pedestrian paths
  const pedRes = pedMod.buildPedestrianWalkGraph(
    pack,
    allViewpoints,
    sampleTerrainY,
    {
      copingSegments: wallRes.copingSegments,
      furnitureLayout,
      signalPoles,
      streetPropObstacles: streetLifeLayout.pedestrianObstacles,
      stepDeckChains: streetLifeLayout.stepDeckChains,
      stepHandrailChains: streetLifeLayout.stepHandrailChains,
    },
    sampleVisualGround,
  );
  let pedPts = 0, pedInBldg = 0, pedOnAsphalt = 0, pedDropGap = 0;
  const pedSamples = [];
  for (const p of pedRes.paths) {
    if (p.isStairs || p.isElevatedWalkway) continue;
    for (let i = 0; i < p.points.length; i += 2) {
      const v = p.points[i];
      pedPts += 1;
      const g = sampleVisualGround(v.x, v.z, v.y + 1.2);
      if (g && Math.abs(g.y - v.y) > 0.65) {
        pedDropGap += 1;
        if (pedSamples.length < 6) pedSamples.push({ issue: 'groundGap', x: +v.x.toFixed(1), y: +v.y.toFixed(2), gY: +g.y.toFixed(2), z: +v.z.toFixed(1) });
      }
      if (g && g.isRoadAsphalt && Math.abs(g.y - v.y) < 1.0) {
        pedOnAsphalt += 1;
        if (pedSamples.length < 6) pedSamples.push({ issue: 'onAsphalt', x: +v.x.toFixed(1), y: +v.y.toFixed(2), gY: +g.y.toFixed(2), z: +v.z.toFixed(1) });
      }
      // Check building raycast
      ray.firstHitOnly = true;
      rOrig.set(v.x, v.y + 20, v.z);
      ray.set(rOrig, rDir);
      ray.far = 22;
      const bh = ray.intersectObject(bldgsMesh, false);
      if (bh.length && bh[0].point.y > v.y + 1.5) {
        pedInBldg += 1;
        if (pedSamples.length < 6) pedSamples.push({ issue: 'inBuilding', x: +v.x.toFixed(1), y: +v.y.toFixed(2), roofY: +bh[0].point.y.toFixed(2), z: +v.z.toFixed(1) });
      }
    }
  }

  // Spot-check AI Vehicle lanes (center support, height error, dual wheel tracks ±0.88m, pier/wall clearance)
  let vehPts = 0;
  let vehNoRoad = 0;
  let vehTerrBlock = 0;
  let vehHighGt25cm = 0;
  let vehLowGt25cm = 0;
  let vehMaxAbsErrM = 0;
  let vehWheelUnsupported = 0;
  let vehInPier = 0;
  let vehInWall = 0;
  const vehSamples = [];
  const vehWheelSamples = [];
  const pos = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  for (const lane of trafficGraph.lanes) {
    for (let s = 2; s < lane.totalLength - 2; s += 4.0) {
      trafficGraph.samplePose(lane, s, pos, fwd);
      if (Math.abs(pos.x) > 885 || Math.abs(pos.z) > 885) continue;
      vehPts += 1;
      const rs = sampleVisualRoadSurface(pos.x, pos.z, pos.y);
      if (!rs) {
        vehNoRoad += 1;
        if (vehSamples.length < 10) {
          vehSamples.push({ issue: 'noRoad', laneId: lane.id, s: +s.toFixed(1), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), z: +pos.z.toFixed(2) });
        }
      } else {
        const dy = pos.y - rs.y;
        const absDy = Math.abs(dy);
        if (absDy > vehMaxAbsErrM) vehMaxAbsErrM = absDy;
        if (rs.blockedByTerrain) {
          vehTerrBlock += 1;
          if (vehSamples.length < 10) {
            vehSamples.push({ issue: 'terrainBlock', laneId: lane.id, s: +s.toFixed(1), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), roadY: +rs.y.toFixed(2), z: +pos.z.toFixed(2) });
          }
        }
        if (dy > 0.25) {
          vehHighGt25cm += 1;
          if (vehSamples.length < 10) {
            vehSamples.push({ issue: 'highGt25cm', laneId: lane.id, s: +s.toFixed(1), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), roadY: +rs.y.toFixed(2), dy: +dy.toFixed(3), z: +pos.z.toFixed(2) });
          }
        } else if (dy < -0.25) {
          vehLowGt25cm += 1;
          if (vehSamples.length < 10) {
            vehSamples.push({ issue: 'lowGt25cm', laneId: lane.id, s: +s.toFixed(1), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), roadY: +rs.y.toFixed(2), dy: +dy.toFixed(3), z: +pos.z.toFixed(2) });
          }
        }

        const fLen = Math.hypot(fwd.x, fwd.z);
        if (fLen > 1e-4) {
          const rx = -fwd.z / fLen;
          const rz = fwd.x / fLen;
          const wl = sampleVisualRoadSurface(pos.x - rx * 0.88, pos.z - rz * 0.88, rs.y);
          const wr = sampleVisualRoadSurface(pos.x + rx * 0.88, pos.z + rz * 0.88, rs.y);
          const lOk = Boolean(wl && !wl.blockedByTerrain && wl.normalY >= 0.8 && Math.abs(wl.y - rs.y) <= 0.25);
          const rOk = Boolean(wr && !wr.blockedByTerrain && wr.normalY >= 0.8 && Math.abs(wr.y - rs.y) <= 0.25);
          if (!lOk || !rOk) {
            vehWheelUnsupported += 1;
            if (vehWheelSamples.length < 12) {
              vehWheelSamples.push({
                laneId: lane.id,
                s: +s.toFixed(1),
                x: +pos.x.toFixed(2),
                y: +pos.y.toFixed(2),
                z: +pos.z.toFixed(2),
                lOk,
                rOk,
                lY: wl ? +wl.y.toFixed(2) : null,
                rY: wr ? +wr.y.toFixed(2) : null,
              });
            }
          }
        }
      }
      // Forward raycast against Vis_Bridge_Piers & Vis_RetainingWalls_Yuzhong at bumper/hood height (pos.y + 1.0)
      wallRay.set(new THREE.Vector3(pos.x, pos.y + 1.0, pos.z), fwd);
      wallRay.far = 2.0;
      const ph = wallRay.intersectObject(piersFront, false);
      if (ph.length) {
        vehInPier += 1;
        if (vehSamples.length < 10) {
          vehSamples.push({ issue: 'hitsPierOrSkirt', laneId: lane.id, s: +s.toFixed(1), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), z: +pos.z.toFixed(2), hitDist: +ph[0].distance.toFixed(2) });
        }
      }
      if (wallMesh) {
        const wh = wallRay.intersectObject(wallMesh, false);
        if (wh.length) {
          vehInWall += 1;
          if (vehSamples.length < 10) {
            vehSamples.push({ issue: 'hitsRetainingWall', laneId: lane.id, s: +s.toFixed(1), x: +pos.x.toFixed(2), y: +pos.y.toFixed(2), z: +pos.z.toFixed(2), hitDist: +wh[0].distance.toFixed(2) });
          }
        }
      }
    }
  }

  // 检查同路双车道横向净距，确保双向对向车道零重叠碰撞
  let vehDualChecked = 0;
  let vehOpposingOverlap = 0;
  let vehSameDirPinch = 0;
  const posB = new THREE.Vector3();
  const fwdB = new THREE.Vector3();
  for (let a = 0; a < trafficGraph.lanes.length - 1; a += 1) {
    const la = trafficGraph.lanes[a];
    const lb = trafficGraph.lanes[a + 1];
    if (Math.abs(la.totalLength - lb.totalLength) > 15) continue;
    const dSS = la.points[0].distanceTo(lb.points[0]);
    const dSE = la.points[0].distanceTo(lb.points[lb.points.length - 1]);
    if (Math.min(dSS, dSE) > 12) continue;
    const isOpposing = dSE < dSS;
    for (let s = 4; s < la.totalLength - 4; s += 6) {
      trafficGraph.samplePose(la, s, pos, fwd);
      const sb = isOpposing ? Math.max(0, lb.totalLength - s) : Math.min(lb.totalLength, s);
      trafficGraph.samplePose(lb, sb, posB, fwdB);
      if (Math.abs(pos.y - posB.y) > 0.8) continue;
      vehDualChecked += 1;
      const dXZ = Math.hypot(pos.x - posB.x, pos.z - posB.z);
      if (dXZ < 1.85) {
        if (isOpposing) vehOpposingOverlap += 1;
        else vehSameDirPinch += 1;
      }
    }
  }

  // Cleanup
  wallBuilder.dispose();
  markBuilder.dispose();
  for (const m of [terrMesh, visRoads, visBridges, piersFront, bldgsMesh]) {
    if (m) { m.geometry.dispose(); m.material.dispose(); }
  }
  if (copingMesh) copingMesh.geometry.dispose();

  return {
    glbPath,
    p0,
    retainingWalls: {
      copingSegments: wallRes.copingSegments.length,
      overlandViaductPiers: overlandPierCount,
      overlandPierRoadIntrusions,
      overlandPierIntrusionSamples,
      copingProbedPairs: Math.ceil(wallRes.copingSegments.length / 2),
      copingOverlapWithSkirt,
      skirtPokeThroughWall,
      pokeThroughSamples,
    },
    roadMarkings: {
      intersections: intersections.length,
      signalPoles: signalPoles.length,
      markingTris: markTris,
      sampledVerts: markChecked,
      floatingOrMissing: markFloatCount,
      buriedOrTerrainBlocked: markBuriedCount,
      sampleIssues: markIssues,
    },
    p2SpotChecks: {
      stairs: {
        chains: streetLifeLayout.stepDeckChains.length,
        handrailChains: streetLifeLayout.stepHandrailChains.length,
        sampledPts: stairPts,
        floatingGt1_2m: stairFloating,
        onAsphalt: stairOnAsphalt,
        samples: stairSamples,
      },
      streetFurniture: {
        lampsGround: checkProps(furnitureLayout.lamps.filter((l) => !l.isBridge), 'lamps_ground'),
        lampsBridgeCount: furnitureLayout.lamps.filter((l) => l.isBridge).length,
        trees: checkProps(furnitureLayout.trees, 'trees'),
        busShelters: checkProps(streetLifeLayout.busShelters, 'busShelters'),
        hotpotTables: checkProps(streetLifeLayout.hotpotTables, 'hotpotTables'),
        kiosks: checkProps(streetLifeLayout.kiosks, 'kiosks'),
        trashBins: checkProps(streetLifeLayout.trashBins, 'trashBins'),
        bollards: checkProps(streetLifeLayout.bollards, 'bollards'),
      },
      pedestrians: {
        pathsTotal: pedRes.paths.length,
        sampledGroundPts: pedPts,
        groundGapGt65cm: pedDropGap,
        onAsphalt: pedOnAsphalt,
        insideBuilding: pedInBldg,
        samples: pedSamples,
      },
      vehicles: {
        lanesTotal: trafficGraph.lanes.length,
        entryLanesTotal: trafficGraph.entryLaneIds.length,
        featuredBridgeLanesTotal: trafficGraph.featuredBridgeLaneIds.length,
        buildMs: trafficBuildMs,
        sampledPts: vehPts,
        noRoadUnder: vehNoRoad,
        terrainBlocked: vehTerrBlock,
        highGt25cm: vehHighGt25cm,
        lowGt25cm: vehLowGt25cm,
        maxAbsHeightErrM: +vehMaxAbsErrM.toFixed(3),
        wheelUnsupported: vehWheelUnsupported,
        dualCheckedPts: vehDualChecked,
        opposingOverlap: vehOpposingOverlap,
        sameDirPinchLt1_85m: vehSameDirPinch,
        hitsPierOrSkirt: vehInPier,
        hitsRetainingWall: vehInWall,
        samples: vehSamples,
        wheelSamples: vehWheelSamples,
      },
    },
  };
}

export function assertRuntimeAudit(res) {
  const failures = [];
  if (!res.p0.downProbesPass || !res.p0.sideProbesPass) {
    failures.push(`P0 长江索道探针未全部通过: down=${res.p0.downProbesPass}, side=${res.p0.sideProbesPass}`);
  }
  if (res.p0.midCaissonRoadOverlapHits !== 0) {
    failures.push(`P0 MidCaisson 与道路重叠: hits=${res.p0.midCaissonRoadOverlapHits}`);
  }
  if (res.p0.underPlatformClearanceM === null || res.p0.underPlatformClearanceM < 2.5) {
    failures.push(`P0 站台下方净空不足: clearance=${res.p0.underPlatformClearanceM}`);
  }
  if (res.retainingWalls.overlandPierRoadIntrusions !== 0) {
    failures.push(`运行时陆上高架桥墩侵入下方道路: count=${res.retainingWalls.overlandPierRoadIntrusions}`);
  }
  if (res.retainingWalls.skirtPokeThroughWall > 5) {
    failures.push(`混凝土裙墙刺穿运行时砂岩挡土墙过多: count=${res.retainingWalls.skirtPokeThroughWall}`);
  }
  if (res.roadMarkings.floatingOrMissing !== 0 || res.roadMarkings.buriedOrTerrainBlocked !== 0) {
    failures.push(
      `道路标线存在悬空或埋地: float=${res.roadMarkings.floatingOrMissing}, buried=${res.roadMarkings.buriedOrTerrainBlocked}`,
    );
  }
  if (res.p2SpotChecks.vehicles.lanesTotal < 200) {
    failures.push(`AI 车流车道数量异常流失: lanes=${res.p2SpotChecks.vehicles.lanesTotal}`);
  }
  if (res.p2SpotChecks.vehicles.noRoadUnder !== 0 || res.p2SpotChecks.vehicles.terrainBlocked !== 0) {
    failures.push(
      `AI 车流存在悬空缺路或地形埋穿: noRoad=${res.p2SpotChecks.vehicles.noRoadUnder}, terrBlock=${res.p2SpotChecks.vehicles.terrainBlocked}`,
    );
  }
  if (res.p2SpotChecks.vehicles.highGt25cm > 5 || res.p2SpotChecks.vehicles.lowGt25cm > 5) {
    failures.push(
      `AI 车流存在显著高程错层(>25cm): high=${res.p2SpotChecks.vehicles.highGt25cm}, low=${res.p2SpotChecks.vehicles.lowGt25cm}`,
    );
  }
  if (res.p2SpotChecks.vehicles.wheelUnsupported > 30) {
    failures.push(`AI 车流双侧轮迹(±0.88m)失支承点数超限: count=${res.p2SpotChecks.vehicles.wheelUnsupported}`);
  }
  if (res.p2SpotChecks.vehicles.opposingOverlap !== 0) {
    failures.push(`AI 双向对向车道存在重叠对撞风险: count=${res.p2SpotChecks.vehicles.opposingOverlap}`);
  }
  if (res.p2SpotChecks.vehicles.hitsPierOrSkirt !== 0 || res.p2SpotChecks.vehicles.hitsRetainingWall !== 0) {
    failures.push(
      `AI 车辆车道前向撞击桥墩/裙墙/挡墙: pier=${res.p2SpotChecks.vehicles.hitsPierOrSkirt}, wall=${res.p2SpotChecks.vehicles.hitsRetainingWall}`,
    );
  }
  if (res.p2SpotChecks.pedestrians.onAsphalt !== 0 || res.p2SpotChecks.pedestrians.insideBuilding !== 0) {
    failures.push(
      `行人路网存在上车行道或穿楼: onAsphalt=${res.p2SpotChecks.pedestrians.onAsphalt}, inBldg=${res.p2SpotChecks.pedestrians.insideBuilding}`,
    );
  }
  if (failures.length > 0) {
    throw new Error(`运行时净空与 P0/P1/P2 断言失败:\n- ${failures.join('\n- ')}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const glbArgIdx = process.argv.indexOf('--glb');
  const glbPath = glbArgIdx >= 0 ? path.resolve(process.argv[glbArgIdx + 1]) : DEFAULT_GLB;
  const doAssert = process.argv.includes('--assert');
  const res = await runRuntimeAudit(glbPath);
  console.log(JSON.stringify(res, null, 2));
  if (doAssert) {
    assertRuntimeAudit(res);
    console.error('[audit-runtime-clearance] ALL ASSERTIONS PASSED');
  }
}
