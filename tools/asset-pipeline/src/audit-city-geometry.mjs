import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import * as THREE from 'three';
import { acceleratedRaycast, computeBoundsTree } from 'three-mesh-bvh';
import { collectTargetedSeamFailures, runTargetedSeamProbes } from './targeted-seam-probes.mjs';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SPEC_PATH = path.join(REPO_ROOT, 'blender', 'raw-exports', 'gis-cache', 'yuzhong_3d_spec.json');
const DEFAULT_GLB = path.join(REPO_ROOT, 'apps', 'web-client', 'public', 'chunks', 'yuzhong_0_0.glb');
const WORLD_LIMIT = 888;

function isClosedUnnamedPedestrian(rd) {
  const pts = rd.points ?? [];
  if (rd.kind !== 'pedestrian' || rd.name || pts.length < 4) return false;
  return Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 0.8;
}

function toThreePt(pt) {
  return [pt[0], pt[2], -pt[1]];
}

function distPtToSeg2D(px, pz, ax, az, bx, bz) {
  const vx = bx - ax;
  const vz = bz - az;
  const l2 = vx * vx + vz * vz;
  if (l2 < 1e-8) return { dist: Math.hypot(px - ax, pz - az), t: 0 };
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / l2));
  return { dist: Math.hypot(px - (ax + vx * t), pz - (az + vz * t)), t };
}

function pointInPoly2D(px, pz, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const xi = poly[i][0];
    const zi = poly[i][1];
    const xj = poly[j][0];
    const zj = poly[j][1];
    if (zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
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
  return new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side }));
}

function buildMergedMesh(doc, prefix, side = THREE.FrontSide) {
  const pos = [];
  const raw = [0, 0, 0];
  const v = new THREE.Vector3();
  for (const nd of doc.getRoot().listNodes()) {
    if (!nd.getName().startsWith(prefix) || !nd.getMesh()) continue;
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
  return new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side }));
}

function makeRayHelpers() {
  const ray = new THREE.Raycaster();
  const orig = new THREE.Vector3();
  const dir = new THREE.Vector3(0, -1, 0);

  function upwardHits(mesh, x, z, minNy = 0.35) {
    ray.firstHitOnly = false;
    orig.set(x, 420, z);
    dir.set(0, -1, 0);
    ray.set(orig, dir);
    ray.far = 840;
    const hits = ray.intersectObject(mesh, false);
    const ys = [];
    for (const h of hits) {
      if (h.face && h.face.normal.y > minNy) ys.push(h.point.y);
    }
    return ys;
  }

  function nearestHit(ys, refY, maxDiff = 2.0) {
    let best = null;
    let bestD = Infinity;
    for (const y of ys) {
      const d = Math.abs(y - refY);
      if (d < bestD && d <= maxDiff) {
        bestD = d;
        best = y;
      }
    }
    return best;
  }

  function horizHit(mesh, ox, oy, oz, dx, dy, dz, far) {
    ray.firstHitOnly = true;
    orig.set(ox, oy, oz);
    dir.set(dx, dy, dz);
    ray.set(orig, dir);
    ray.far = far;
    const hits = ray.intersectObject(mesh, false);
    return hits.length > 0 ? hits[0] : null;
  }

  return { upwardHits, nearestHit, horizHit };
}

function classifyRoadTopology(activeRoads) {
  const nodes = [];
  const addEnd = (rd, atStart) => {
    const pts = rd.threePts;
    const p0 = atStart ? pts[0] : pts[pts.length - 1];
    const p1 = atStart ? pts[1] : pts[pts.length - 2];
    const ang = Math.atan2(p1[2] - p0[2], p1[0] - p0[0]);
    let node = nodes.find((n) => Math.hypot(n.x - p0[0], n.z - p0[2]) < 1.8 && Math.abs(n.y - p0[1]) < 1.2);
    if (!node) {
      node = { x: p0[0], y: p0[1], z: p0[2], arms: [] };
      nodes.push(node);
    }
    node.arms.push({ rd, atStart, ang });
  };
  for (const rd of activeRoads) {
    if (rd.kind === 'steps' || rd.threePts.length < 2) continue;
    addEnd(rd, true);
    addEnd(rd, false);
  }
  const stats = {
    deadEnds: [],
    deg2BridgeSurface: [],
    deg2Other: 0,
    tJunctions: [],
    shallowMerges: [],
    xOrMultiJunctions: [],
  };
  for (const n of nodes) {
    const deg = n.arms.length;
    if (deg === 1) {
      stats.deadEnds.push(n);
    } else if (deg === 2) {
      const b0 = n.arms[0].rd.bridge;
      const b1 = n.arms[1].rd.bridge;
      if (b0 !== b1) stats.deg2BridgeSurface.push(n);
      else stats.deg2Other += 1;
    } else {
      const sorted = [...n.arms].sort((a, b) => a.ang - b.ang);
      let minGapDeg = 360;
      for (let i = 0; i < sorted.length; i += 1) {
        let diff = ((sorted[(i + 1) % sorted.length].ang - sorted[i].ang) * 180) / Math.PI;
        if (diff < 0) diff += 360;
        if (diff < minGapDeg) minGapDeg = diff;
      }
      const entry = { ...n, minGapDeg: +minGapDeg.toFixed(1) };
      if (minGapDeg < 40) stats.shallowMerges.push(entry);
      if (deg === 3) stats.tJunctions.push(entry);
      else stats.xOrMultiJunctions.push(entry);
    }
  }
  return stats;
}

export async function runCityAudit(glbPath = DEFAULT_GLB) {
  const spec = JSON.parse(fs.readFileSync(SPEC_PATH, 'utf8'));
  const waterY = spec.meta.waterZ;

  await MeshoptDecoder.ready;
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const doc = await io.read(glbPath);

  const terrFront = buildWorldMesh(doc, 'Vis_Terrain_Yuzhong', THREE.FrontSide);
  const visRoadsFront = buildWorldMesh(doc, 'Vis_Roads_Yuzhong', THREE.FrontSide);
  const visBridgesFront = buildWorldMesh(doc, 'Vis_Bridges_Yuzhong', THREE.FrontSide);
  const colRoadsFront = buildWorldMesh(doc, 'Col_Roads_Bridges', THREE.FrontSide);
  const colRoadsDouble = buildWorldMesh(doc, 'Col_Roads_Bridges', THREE.DoubleSide);
  const piersFront = buildWorldMesh(doc, 'Vis_Bridge_Piers', THREE.FrontSide);
  const piersDouble = buildWorldMesh(doc, 'Vis_Bridge_Piers', THREE.DoubleSide);
  const portalsDouble = buildWorldMesh(doc, 'Vis_Tunnel_Portals', THREE.DoubleSide);
  const bldgsDouble = buildMergedMesh(doc, 'Vis_Bldg_', THREE.DoubleSide);

  const { upwardHits, nearestHit, horizHit } = makeRayHelpers();

  const activeRoads = spec.roads
    .filter((rd) => !isClosedUnnamedPedestrian(rd))
    .map((rd, idx) => ({
      ...rd,
      idx,
      halfW: rd.width * 0.5,
      threePts: rd.points.map(toThreePt),
    }));

  const motorRoads = activeRoads.filter((rd) => rd.kind !== 'steps' && rd.threePts.length >= 2);
  const stepRoads = activeRoads.filter((rd) => rd.kind === 'steps' && rd.threePts.length >= 2);
  const bldgPolys = spec.buildings.map((b) => {
    const pts = b.footprint.map((p) => [p[0], -p[1]]);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    return { minX, maxX, minZ, maxZ, pts };
  });

  const isNearBldg = (x, z, pad = 0.2) => {
    for (const b of bldgPolys) {
      if (x < b.minX - pad || x > b.maxX + pad || z < b.minZ - pad || z > b.maxZ + pad) continue;
      if (pointInPoly2D(x, z, b.pts)) return true;
      for (let i = 0; i < b.pts.length; i += 1) {
        const p0 = b.pts[i];
        const p1 = b.pts[(i + 1) % b.pts.length];
        if (distPtToSeg2D(x, z, p0[0], p0[1], p1[0], p1[1]).dist < pad) return true;
      }
    }
    return false;
  };

  // 排查历史隐藏梯坎是否残留高出地形的幽灵碰撞
  let stepSamples = 0;
  let stepGhostHits = 0;
  let stepMaxGhostClear = 0;
  for (const rd of stepRoads) {
    for (let i = 0; i < rd.threePts.length - 1; i += 1) {
      const a = rd.threePts[i];
      const b = rd.threePts[i + 1];
      const segL = Math.hypot(b[0] - a[0], b[2] - a[2]);
      const steps = Math.max(1, Math.ceil(segL / 1.5));
      for (let s = 0; s <= steps; s += 1) {
        if (i > 0 && s === 0) continue;
        const f = s / steps;
        const x = a[0] + (b[0] - a[0]) * f;
        const y = a[1] + (b[1] - a[1]) * f;
        const z = a[2] + (b[2] - a[2]) * f;
        if (Math.abs(x) > WORLD_LIMIT || Math.abs(z) > WORLD_LIMIT) continue;
        stepSamples += 1;
        const colYs = upwardHits(colRoadsFront, x, z);
        const colNear = nearestHit(colYs, y, 0.8);
        if (colNear === null) continue;
        const terrYs = upwardHits(terrFront, x, z, 0.1);
        const terrY = terrYs.length > 0 ? Math.max(...terrYs) : -999;
        if (colNear - terrY <= 0.2) continue;
        const visR = upwardHits(visRoadsFront, x, z);
        const visB = upwardHits(visBridgesFront, x, z);
        const hasVisible = [...visR, ...visB].some((vy) => Math.abs(vy - colNear) <= 0.15);
        if (!hasVisible) {
          stepGhostHits += 1;
          stepMaxGhostClear = Math.max(stepMaxGhostClear, colNear - terrY);
        }
      }
    }
  }

  // 全城车行/步行道路中心线抽检：地形反穿路面与视觉/物理高程差
  let centerlineSamples = 0;
  const terrainProtrusionsBridge = [];
  const terrainProtrusionsSurface = [];
  const visColMismatchesSingle = [];
  const visColMismatchesMulti = [];

  for (const rd of motorRoads) {
    const visMesh = rd.bridge ? visBridgesFront : visRoadsFront;
    for (let i = 0; i < rd.threePts.length - 1; i += 1) {
      const a = rd.threePts[i];
      const b = rd.threePts[i + 1];
      const segL = Math.hypot(b[0] - a[0], b[2] - a[2]);
      if (segL < 1e-3) continue;
      const steps = Math.max(1, Math.ceil(segL / 1.5));
      for (let s = 0; s <= steps; s += 1) {
        if (i > 0 && s === 0) continue;
        const f = s / steps;
        const x = a[0] + (b[0] - a[0]) * f;
        const refY = a[1] + (b[1] - a[1]) * f;
        const z = a[2] + (b[2] - a[2]) * f;
        if (Math.abs(x) > WORLD_LIMIT || Math.abs(z) > WORLD_LIMIT) continue;
        centerlineSamples += 1;

        const visYs = upwardHits(visMesh, x, z);
        const visY = nearestHit(visYs, refY, 1.5);
        if (visY === null) continue;

        const terrYs = upwardHits(terrFront, x, z, 0.1);
        const terrY = terrYs.length > 0 ? Math.max(...terrYs) : -999;
        const terrOver = terrY - visY;
        if (terrOver > 0.03) {
          const rec = {
            id: rd.id,
            name: rd.name,
            kind: rd.kind,
            bridge: rd.bridge,
            x: +x.toFixed(3),
            y: +visY.toFixed(3),
            z: +z.toFixed(3),
            terrY: +terrY.toFixed(3),
            overM: +terrOver.toFixed(3),
          };
          if (rd.bridge) terrainProtrusionsBridge.push(rec);
          else terrainProtrusionsSurface.push(rec);
        }

        const colYs = upwardHits(colRoadsFront, x, z);
        const colNear = nearestHit(colYs, visY, 1.5);
        const diff = colNear === null ? Infinity : Math.abs(visY - colNear);
        if (diff > 0.03) {
          const allVis = [...upwardHits(visRoadsFront, x, z), ...upwardHits(visBridgesFront, x, z)];
          const hasOtherLayer = allVis.some((vy) => Math.abs(vy - visY) > 0.03 && Math.abs(vy - visY) < 2.5);
          const rec = {
            id: rd.id,
            name: rd.name,
            bridge: rd.bridge,
            x: +x.toFixed(3),
            visY: +visY.toFixed(3),
            colY: colNear === null ? null : +colNear.toFixed(3),
            z: +z.toFixed(3),
            diffM: +diff.toFixed(3),
            allVis: allVis.map((v) => +v.toFixed(3)),
            allCol: colYs.map((v) => +v.toFixed(3)),
          };
          if (hasOtherLayer) visColMismatchesMulti.push(rec);
          else visColMismatchesSingle.push(rec);
        }
      }
    }
  }

  // 预索引同层共享接点道路对，区分真正需要压平的同层浅角并道与刻意错层的并行双幅路
  const sameLayerConns = new Map();
  for (const ra of motorRoads) {
    for (const ep of [ra.threePts[0], ra.threePts[ra.threePts.length - 1]]) {
      for (const rb of motorRoads) {
        if (rb.id === ra.id) continue;
        for (let k = 0; k < rb.threePts.length - 1; k += 1) {
          const p0 = rb.threePts[k];
          const p1 = rb.threePts[k + 1];
          const { dist, t } = distPtToSeg2D(ep[0], ep[2], p0[0], p0[2], p1[0], p1[2]);
          if (dist < 1.8) {
            const by = p0[1] + (p1[1] - p0[1]) * t;
            if (Math.abs(ep[1] - by) < 0.85) {
              const key = ra.id < rb.id ? `${ra.id}:${rb.id}` : `${rb.id}:${ra.id}`;
              const list = sameLayerConns.get(key) ?? [];
              list.push([ep[0], ep[2]]);
              sameLayerConns.set(key, list);
              break;
            }
          }
        }
      }
    }
  }

  // 道路边沿交叠凸起、坡路接缝与同层浅角并道阶差扫描
  const overlapRidgesShallowConnected = [];
  const overlapRidgesShallowSplit = [];
  const overlapRidgesOblique = [];
  let overlapChecked = 0;

  for (const rd of motorRoads) {
    if (rd.bridge) continue;
    for (let i = 0; i < rd.threePts.length - 1; i += 1) {
      const a = rd.threePts[i];
      const b = rd.threePts[i + 1];
      const dx = b[0] - a[0];
      const dz = b[2] - a[2];
      const segL = Math.hypot(dx, dz);
      if (segL < 0.2) continue;
      const ux = dx / segL;
      const uz = dz / segL;
      const rx = -uz;
      const rz = ux;
      const steps = Math.max(1, Math.ceil(segL / 2.0));

      for (let s = 0; s <= steps; s += 1) {
        if (i > 0 && s === 0) continue;
        const f = s / steps;
        const cx = a[0] + dx * f;
        const cy = a[1] + (b[1] - a[1]) * f;
        const cz = a[2] + dz * f;
        if (Math.abs(cx) > WORLD_LIMIT || Math.abs(cz) > WORLD_LIMIT) continue;

        for (const side of [-1, 1]) {
          // Check just inside edge (halfW - 0.15) and just outside edge (halfW + 0.18)
          const ex = cx + rx * side * (rd.halfW - 0.12);
          const ez = cz + rz * side * (rd.halfW - 0.12);
          const ox = cx + rx * side * (rd.halfW + 0.22);
          const oz = cz + rz * side * (rd.halfW + 0.22);

          // Is (ox, oz) on another same-layer road?
          let otherMatch = null;
          for (const o of motorRoads) {
            if (o.id === rd.id) continue;
            for (let k = 0; k < o.threePts.length - 1; k += 1) {
              const oa = o.threePts[k];
              const ob = o.threePts[k + 1];
              const { dist, t } = distPtToSeg2D(ox, oz, oa[0], oa[2], ob[0], ob[2]);
              if (dist <= o.halfW - 0.25) {
                const oy = oa[1] + (ob[1] - oa[1]) * t;
                if (Math.abs(cy - oy) < 1.8) {
                  const odx = ob[0] - oa[0];
                  const odz = ob[2] - oa[2];
                  const ol = Math.hypot(odx, odz) || 1;
                  const dot = Math.abs(ux * (odx / ol) + uz * (odz / ol));
                  otherMatch = { o, oy, dot };
                  break;
                }
              }
            }
            if (otherMatch) break;
          }
          if (!otherMatch) continue;
          overlapChecked += 1;

          const inYs = upwardHits(visRoadsFront, ex, ez);
          const outYs = [
            ...upwardHits(visRoadsFront, ox, oz),
            ...upwardHits(visBridgesFront, ox, oz),
          ];
          const inY = nearestHit(inYs, cy, 1.4);
          const outY = nearestHit(outYs, otherMatch.oy, 1.4);
          if (inY === null || outY === null) continue;
          const stepH = inY - outY;
          if (stepH > 0.08 && stepH < 1.8) {
            const angDeg = +((Math.acos(Math.min(1, otherMatch.dot)) * 180) / Math.PI).toFixed(1);
            const pairKey = rd.id < otherMatch.o.id ? `${rd.id}:${otherMatch.o.id}` : `${otherMatch.o.id}:${rd.id}`;
            const conns = sameLayerConns.get(pairKey);
            const nearSharedConn = Boolean(conns && conns.some(([cxp, czp]) => Math.hypot(ex - cxp, ez - czp) <= 28));
            const rec = {
              roadA: rd.id,
              nameA: rd.name,
              roadB: otherMatch.o.id,
              nameB: otherMatch.o.name,
              x: +ex.toFixed(2),
              yA: +inY.toFixed(3),
              yB: +outY.toFixed(3),
              z: +ez.toFixed(2),
              stepM: +stepH.toFixed(3),
              angDeg,
              nearSharedConn,
            };
            if (otherMatch.dot >= 0.82) {
              if (nearSharedConn) overlapRidgesShallowConnected.push(rec);
              else overlapRidgesShallowSplit.push(rec);
            } else {
              overlapRidgesOblique.push(rec);
            }
          }
        }
      }
    }
  }

  // 暴露路缘悬空段覆盖率及混凝土裙墙正反面可见性巡检
  let curbEdgeSamples = 0;
  let exposedLow = 0;
  let exposedLowCoveredBySkirt = 0;
  let exposedLowUncovered = [];
  let exposedHighUncoveredBySkirt = 0;
  let skirtBackfaceOnlyHits = 0;
  let skirtFrontHits = 0;

  for (const rd of motorRoads) {
    if (rd.bridge) continue;
    for (let i = 0; i < rd.threePts.length - 1; i += 1) {
      const a = rd.threePts[i];
      const b = rd.threePts[i + 1];
      const dx = b[0] - a[0];
      const dz = b[2] - a[2];
      const segL = Math.hypot(dx, dz);
      if (segL < 0.5) continue;
      const ux = dx / segL;
      const uz = dz / segL;
      const rx = -uz;
      const rz = ux;
      const steps = Math.max(1, Math.ceil(segL / 2.5));

      for (let s = 0; s < steps; s += 1) {
        const f = (s + 0.5) / steps;
        const cx = a[0] + dx * f;
        const cy = a[1] + (b[1] - a[1]) * f;
        const cz = a[2] + dz * f;
        if (Math.abs(cx) > WORLD_LIMIT - 2 || Math.abs(cz) > WORLD_LIMIT - 2) continue;
        if (cy <= waterY + 0.6) continue;

        for (const side of [-1, 1]) {
          const outX = rx * side;
          const outZ = rz * side;
          const ex = cx + outX * rd.halfW;
          const ez = cz + outZ * rd.halfW;
          curbEdgeSamples += 1;

          // Skip if inside another road or building
          if (isNearBldg(ex + outX * 0.15, ez + outZ * 0.15, 0.25)) continue;
          const roadUnder = [
            ...upwardHits(visRoadsFront, ex + outX * 0.2, ez + outZ * 0.2),
            ...upwardHits(visBridgesFront, ex + outX * 0.2, ez + outZ * 0.2),
          ];
          if (roadUnder.some((ry) => Math.abs(ry - cy) < 0.8)) continue;

          // Verify actual visual edge near (ex - outX*0.15)
          const edgeHitYs = upwardHits(visRoadsFront, ex - outX * 0.15, ez - outZ * 0.15);
          const edgeY = nearestHit(edgeHitYs, cy, 0.8);
          if (edgeY === null) continue;

          const terrYs = upwardHits(terrFront, ex + outX * 0.1, ez + outZ * 0.1, 0.1);
          const terrY = terrYs.length > 0 ? Math.max(...terrYs) : -999;
          const clear = edgeY - terrY;
          if (clear < 0.2) continue;

          const probeY = edgeY - Math.min(0.18, clear * 0.5);
          const fHit = horizHit(piersFront, ex + outX * 0.55, probeY, ez + outZ * 0.55, -outX, 0, -outZ, 0.85);
          const dHit = horizHit(piersDouble, ex + outX * 0.55, probeY, ez + outZ * 0.55, -outX, 0, -outZ, 0.85);
          if (fHit) skirtFrontHits += 1;
          else if (dHit) skirtBackfaceOnlyHits += 1;

          if (clear <= 1.2) {
            exposedLow += 1;
            if (fHit) {
              exposedLowCoveredBySkirt += 1;
            } else {
              exposedLowUncovered.push({
                id: rd.id,
                name: rd.name,
                kind: rd.kind,
                x: +ex.toFixed(2),
                y: +edgeY.toFixed(2),
                z: +ez.toFixed(2),
                clearM: +clear.toFixed(2),
              });
            }
          } else if (!fHit) {
            exposedHighUncoveredBySkirt += 1;
          }
        }
      }
    }
  }

  // 扫描 Vis_Bridge_Piers 全部三角面是否侵入全城真实沥青路面净空（同步区分原始路宽包络与真实可通行沥青面）
  const pierPos = piersFront.geometry.getAttribute('position');
  const pierRoadIntrusions = [];
  const pierTrueAsphaltIntrusions = [];
  const roadBoxes = motorRoads.map((rd) => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of rd.threePts) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[2] < minZ) minZ = p[2];
      if (p[2] > maxZ) maxZ = p[2];
    }
    return { rd, minX: minX - rd.halfW - 1, maxX: maxX + rd.halfW + 1, minZ: minZ - rd.halfW - 1, maxZ: maxZ + rd.halfW + 1 };
  });

  for (let i = 0; i < pierPos.count; i += 3) {
    const ax = pierPos.getX(i), ay = pierPos.getY(i), az = pierPos.getZ(i);
    const bx = pierPos.getX(i + 1), by = pierPos.getY(i + 1), bz = pierPos.getZ(i + 1);
    const cx = pierPos.getX(i + 2), cy = pierPos.getY(i + 2), cz = pierPos.getZ(i + 2);
    const mx = (ax + bx + cx) / 3;
    const my = (ay + by + cy) / 3;
    const mz = (az + bz + cz) / 3;
    for (const rb of roadBoxes) {
      if (mx < rb.minX || mx > rb.maxX || mz < rb.minZ || mz > rb.maxZ) continue;
      const rd = rb.rd;
      const lim = Math.max(0.4, rd.halfW - 0.55);
      for (let k = 0; k < rd.threePts.length - 1; k += 1) {
        const p0 = rd.threePts[k];
        const p1 = rd.threePts[k + 1];
        const { dist, t } = distPtToSeg2D(mx, mz, p0[0], p0[2], p1[0], p1[2]);
        if (dist < lim) {
          const ry = p0[1] + (p1[1] - p0[1]) * t;
          const dy = my - ry;
          if (dy > 0.35 && dy < 3.8) {
            const distStart = Math.hypot(mx - rd.threePts[0][0], mz - rd.threePts[0][2]);
            const distEnd = Math.hypot(mx - rd.threePts[rd.threePts.length - 1][0], mz - rd.threePts[rd.threePts.length - 1][2]);
            const nearRoadEnd = Math.min(distStart, distEnd) < 4.5;
            const deckHits = [
              ...upwardHits(visRoadsFront, mx, mz),
              ...upwardHits(visBridgesFront, mx, mz),
            ];
            const overRealAsphalt = deckHits.some((hy) => my - hy > 0.35 && my - hy < 3.8);
            const rec = {
              roadId: rd.id,
              name: rd.name,
              bridge: rd.bridge,
              x: +mx.toFixed(2),
              pierY: +my.toFixed(2),
              roadY: +ry.toFixed(2),
              z: +mz.toFixed(2),
              clearanceM: +dy.toFixed(2),
              distToCenterM: +dist.toFixed(2),
              nearRoadEnd,
              overRealAsphalt,
            };
            pierRoadIntrusions.push(rec);
            if (overRealAsphalt) pierTrueAsphaltIntrusions.push(rec);
            break;
          }
        }
      }
    }
  }

  // 高架断头路悬空与隧道洞门封口巡检
  const topo = classifyRoadTopology(activeRoads);
  const floatingDeadEnds = [];
  for (const de of topo.deadEnds) {
    if (Math.abs(de.x) > WORLD_LIMIT - 5 || Math.abs(de.z) > WORLD_LIMIT - 5) continue;
    const terrYs = upwardHits(terrFront, de.x, de.z, 0.1);
    const terrY = terrYs.length > 0 ? Math.max(...terrYs) : -999;
    const clear = de.y - terrY;
    if (clear > 1.8) {
      const rd = de.arms[0].rd;
      // Check if touches another road mid-segment
      let touchesMid = false;
      for (const o of motorRoads) {
        if (o.id === rd.id) continue;
        for (let k = 0; k < o.threePts.length - 1; k += 1) {
          const { dist, t } = distPtToSeg2D(de.x, de.z, o.threePts[k][0], o.threePts[k][2], o.threePts[k + 1][0], o.threePts[k + 1][2]);
          const oy = o.threePts[k][1] + (o.threePts[k + 1][1] - o.threePts[k][1]) * t;
          if (dist < o.halfW + 1.5 && Math.abs(de.y - oy) < 2.2) {
            touchesMid = true;
            break;
          }
        }
        if (touchesMid) break;
      }
      if (!touchesMid) {
        const hasPortal = portalsDouble
          ? upwardHits(portalsDouble, de.x, de.z, -1).some((py) => Math.abs(py - de.y) < 5)
            || horizHit(portalsDouble, de.x, de.y + 1.5, de.z, Math.cos(de.arms[0].ang + Math.PI), 0, Math.sin(de.arms[0].ang + Math.PI), 6) !== null
          : false;
        floatingDeadEnds.push({
          id: rd.id,
          name: rd.name,
          kind: rd.kind,
          bridge: rd.bridge,
          x: +de.x.toFixed(2),
          y: +de.y.toFixed(2),
          z: +de.z.toFixed(2),
          clearM: +clear.toFixed(2),
          hasPortal,
        });
      }
    }
  }

  const targetedSeamProbes = runTargetedSeamProbes({
    visRoadsFront,
    visBridgesFront,
    piersFront,
    colRoadsDouble,
    upwardHits,
    horizHit,
  });

  // Dispose geometries
  for (const m of [terrFront, visRoadsFront, visBridgesFront, colRoadsFront, colRoadsDouble, piersFront, piersDouble, portalsDouble, bldgsDouble]) {
    if (m) {
      m.geometry.dispose();
      m.material.dispose();
    }
  }

  return {
    glbPath,
    topology: {
      motorRoads: motorRoads.length,
      surfaceRoads: motorRoads.filter((r) => !r.bridge).length,
      bridges: motorRoads.filter((r) => r.bridge).length,
      stepRoads: stepRoads.length,
      deadEnds: topo.deadEnds.length,
      deg2BridgeSurface: topo.deg2BridgeSurface.length,
      tJunctions: topo.tJunctions.length,
      shallowMerges: topo.shallowMerges.length,
      xOrMultiJunctions: topo.xOrMultiJunctions.length,
    },
    stepsGhost: {
      samples: stepSamples,
      ghostHits: stepGhostHits,
      maxGhostClearM: +stepMaxGhostClear.toFixed(3),
    },
    surfaceVsTerrainAndCol: {
      centerlineSamples,
      bridgeTerrainProtrusions: terrainProtrusionsBridge,
      surfaceTerrainProtrusionsCount: terrainProtrusionsSurface.length,
      surfaceTerrainProtrusionsTop: terrainProtrusionsSurface.sort((a, b) => b.overM - a.overM).slice(0, 15),
      visColMismatchesSingleCount: visColMismatchesSingle.length,
      visColMismatchesSingleTop: visColMismatchesSingle.sort((a, b) => b.diffM - a.diffM).slice(0, 15),
      visColMismatchesMultiCount: visColMismatchesMulti.length,
      visColMismatchesMultiTop: visColMismatchesMulti.sort((a, b) => b.diffM - a.diffM).slice(0, 15),
    },
    overlapRidges: {
      overlapChecked,
      shallowConnectedCount: overlapRidgesShallowConnected.length,
      shallowConnectedMaxM: overlapRidgesShallowConnected.length
        ? Math.max(...overlapRidgesShallowConnected.map((r) => r.stepM))
        : 0,
      shallowConnectedTop: overlapRidgesShallowConnected.sort((a, b) => b.stepM - a.stepM).slice(0, 15),
      shallowSplitLevelCount: overlapRidgesShallowSplit.length,
      obliqueCount: overlapRidgesOblique.length,
      obliqueMaxM: overlapRidgesOblique.length ? Math.max(...overlapRidgesOblique.map((r) => r.stepM)) : 0,
      obliqueTop: overlapRidgesOblique.sort((a, b) => b.stepM - a.stepM).slice(0, 15),
    },
    curbSkirts: {
      curbEdgeSamples,
      exposedLow,
      exposedLowCoveredBySkirt,
      exposedLowUncoveredCount: exposedLowUncovered.length,
      exposedLowUncoveredTop: exposedLowUncovered.sort((a, b) => b.clearM - a.clearM).slice(0, 15),
      exposedHighUncoveredBySkirt,
      skirtFrontHits,
      skirtBackfaceOnlyHits,
    },
    pierRoadIntrusions: {
      totalEnvelopeTris: pierRoadIntrusions.length,
      trueAsphaltTris: pierTrueAsphaltIntrusions.length,
      trueAsphaltNonEndTris: pierTrueAsphaltIntrusions.filter((r) => !r.nearRoadEnd).length,
      sampleTrueAsphalt: pierTrueAsphaltIntrusions.slice(0, 15),
      sampleEnvelopeNonEnd: pierRoadIntrusions.filter((r) => !r.nearRoadEnd).slice(0, 10),
    },
    floatingDeadEnds,
    targetedSeamProbes,
  };
}

export function assertCityAudit(res) {
  const failures = [];
  if (res.stepsGhost.ghostHits !== 0) {
    failures.push(`隐藏梯坎幽灵碰撞未清零: ghostHits=${res.stepsGhost.ghostHits}`);
  }
  if (res.surfaceVsTerrainAndCol.bridgeTerrainProtrusions.length !== 0) {
    failures.push(`桥梁路面存在地形反穿: count=${res.surfaceVsTerrainAndCol.bridgeTerrainProtrusions.length}`);
  }
  if (res.surfaceVsTerrainAndCol.surfaceTerrainProtrusionsCount !== 0) {
    failures.push(`地面道路中心线存在地形反穿: count=${res.surfaceVsTerrainAndCol.surfaceTerrainProtrusionsCount}`);
  }
  if (res.surfaceVsTerrainAndCol.visColMismatchesSingleCount !== 0) {
    failures.push(`单层路面存在视觉/物理高程差(>3cm): count=${res.surfaceVsTerrainAndCol.visColMismatchesSingleCount}`);
  }
  if (res.surfaceVsTerrainAndCol.visColMismatchesMultiCount !== 0) {
    failures.push(`多层叠路存在视觉/物理高程差(>3cm): count=${res.surfaceVsTerrainAndCol.visColMismatchesMultiCount}`);
  }
  if (res.pierRoadIntrusions.trueAsphaltNonEndTris !== 0) {
    failures.push(`Vis_Bridge_Piers 侵入真实沥青车道净空: tris=${res.pierRoadIntrusions.trueAsphaltNonEndTris}`);
  }
  if (res.floatingDeadEnds.some((d) => d.bridge && !d.hasPortal)) {
    failures.push('存在缺失隧道洞门的高架悬空断头路');
  }
  if (res.targetedSeamProbes) {
    failures.push(...collectTargetedSeamFailures(res.targetedSeamProbes));
  }
  if (failures.length > 0) {
    throw new Error(`全城几何巡检断言失败:\n- ${failures.join('\n- ')}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const glbArgIdx = process.argv.indexOf('--glb');
  const glbPath = glbArgIdx >= 0 ? path.resolve(process.argv[glbArgIdx + 1]) : DEFAULT_GLB;
  const doAssert = process.argv.includes('--assert');
  const res = await runCityAudit(glbPath);
  console.log(JSON.stringify(res, null, 2));
  if (doAssert) {
    assertCityAudit(res);
    console.error('[audit-city-geometry] ALL ASSERTIONS PASSED');
  }
}
