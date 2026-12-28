import * as THREE from 'three';
import type {
  RadarBuildingFootprint,
  RadarPackData,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import type { LightingPreset } from '@/game/types';

/** 单盏路灯的世界空间布设参数 */
export interface StreetLampPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  headX: number;
  headY: number;
  headZ: number;
  isBridge: boolean;
}

/** 单段护栏（大桥双横梁金属栏杆或临崖波形护栏）的世界空间端点 */
export interface GuardrailPlacement {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  isBridge: boolean;
}

/** 单棵山城黄桷树的世界空间布设参数 */
export interface HuangjueTreePlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scaleXZ: number;
  scaleY: number;
  tintIndex: number;
}

/** 全城街景道具离线布局计算结果（纯数据，便于引擎构建与无头空间断言复用） */
export interface StreetFurnitureLayout {
  lamps: StreetLampPlacement[];
  bridgeRails: GuardrailPlacement[];
  cliffRails: GuardrailPlacement[];
  trees: HuangjueTreePlacement[];
}

interface IndexedRoadSegment {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  halfW: number;
  tier: number;
  bridge: boolean;
}

interface IndexedBuilding {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Array<[number, number]>;
}

const LAMP_HEAD_LOCAL_Y = 6.72;
const LAMP_ARM_REACH = 1.68;
const WORLD_UP = new THREE.Vector3(0, 1, 0);

function roadHalfWidth(seg: RadarRoadSegment): number {
  if (seg.bridge) {
    return seg.tier === 0 ? 5.5 : 4.4;
  }
  if (seg.tier === 0) {
    return 5.8;
  }
  if (seg.tier === 1) {
    return 4.4;
  }
  return 3.2;
}

function deterministicHash(x: number, z: number, salt: number): number {
  const n = Math.sin(x * 12.9898 + z * 78.233 + salt * 37.719) * 43758.5453;
  return n - Math.floor(n);
}

function pointInPolygonXZ(x: number, z: number, pts: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    const intersect =
      zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) {
      inside = !inside;
    }
  }
  return inside;
}

function distSqPointToSegmentXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { distSq: number; t: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-6) {
    const ox = px - ax;
    const oz = pz - az;
    return { distSq: ox * ox + oz * oz, t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  const cx = ax + dx * t;
  const cz = az + dz * t;
  const ox = px - cx;
  const oz = pz - cz;
  return { distSq: ox * ox + oz * oz, t };
}

class SpatialPlacementGuard {
  private readonly roadBuckets = new Map<string, IndexedRoadSegment[]>();
  private readonly bldgBuckets = new Map<string, IndexedBuilding[]>();
  private readonly cellSize = 32;
  private readonly viewpoints: LandmarkViewpoint[];
  private readonly waterY: number;

  constructor(pack: RadarPackData, viewpoints: LandmarkViewpoint[]) {
    this.viewpoints = viewpoints;
    this.waterY = pack.waterY;

    for (const road of pack.roads) {
      if (road.pts.length < 2) {
        continue;
      }
      const halfW = road.tier === 3 ? 1.8 : roadHalfWidth(road);
      for (let i = 0; i < road.pts.length - 1; i += 1) {
        const a = road.pts[i];
        const b = road.pts[i + 1];
        const item: IndexedRoadSegment = {
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          halfW,
          tier: road.tier,
          bridge: road.bridge,
        };
        const minCx = Math.floor((Math.min(a[0], b[0]) - halfW - 2) / this.cellSize);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + halfW + 2) / this.cellSize);
        const minCz = Math.floor((Math.min(a[2], b[2]) - halfW - 2) / this.cellSize);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + halfW + 2) / this.cellSize);
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          for (let cz = minCz; cz <= maxCz; cz += 1) {
            const key = `${cx},${cz}`;
            let list = this.roadBuckets.get(key);
            if (!list) {
              list = [];
              this.roadBuckets.set(key, list);
            }
            list.push(item);
          }
        }
      }
    }

    for (const b of pack.buildings) {
      this.indexBuilding(b);
    }
  }

  public isOverWater(y: number, margin = 1.6): boolean {
    return y <= this.waterY + margin;
  }

  public isNearViewpoint(x: number, z: number, minRadius = 10.5): boolean {
    const rSq = minRadius * minRadius;
    for (const vp of this.viewpoints) {
      const dx = x - vp.x;
      const dz = z - vp.z;
      if (dx * dx + dz * dz < rSq) {
        return true;
      }
      const vdx = x - vp.vehicleX;
      const vdz = z - vp.vehicleZ;
      if (vdx * vdx + vdz * vdz < rSq * 0.7) {
        return true;
      }
    }
    return false;
  }

  /** 检测候选点是否落入任一同层道路行车道内部（防止双幅并行车道与路口处立杆/植树堵路） */
  public isInsideRoadway(x: number, y: number, z: number, extraMargin = 0.15): boolean {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    const list = this.roadBuckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const seg of list) {
      const { distSq, t } = distSqPointToSegmentXZ(x, z, seg.ax, seg.az, seg.bx, seg.bz);
      const limit = Math.max(0.5, seg.halfW - 0.35 + extraMargin);
      if (distSq < limit * limit) {
        const roadY = seg.ay + (seg.by - seg.ay) * t;
        if (Math.abs(y - roadY) < 4.5) {
          return true;
        }
      }
    }
    return false;
  }

  /** 检测候选点是否侵入任一建筑轮廓或其贴墙缓冲区 */
  public isInsideBuilding(x: number, z: number, margin = 1.4): boolean {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    const list = this.bldgBuckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const b of list) {
      if (
        x < b.minX - margin ||
        x > b.maxX + margin ||
        z < b.minZ - margin ||
        z > b.maxZ + margin
      ) {
        continue;
      }
      if (pointInPolygonXZ(x, z, b.pts)) {
        return true;
      }
      if (margin > 0) {
        const mSq = margin * margin;
        for (let i = 0; i < b.pts.length; i += 1) {
          const p0 = b.pts[i];
          const p1 = b.pts[(i + 1) % b.pts.length];
          if (distSqPointToSegmentXZ(x, z, p0[0], p0[1], p1[0], p1[1]).distSq < mSq) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private indexBuilding(b: RadarBuildingFootprint): void {
    if (b.pts.length < 3) {
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [px, pz] of b.pts) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
    }
    const indexed: IndexedBuilding = { minX, maxX, minZ, maxZ, pts: b.pts };
    const pad = 2.5;
    const minCx = Math.floor((minX - pad) / this.cellSize);
    const maxCx = Math.floor((maxX + pad) / this.cellSize);
    const minCz = Math.floor((minZ - pad) / this.cellSize);
    const maxCz = Math.floor((maxZ + pad) / this.cellSize);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = `${cx},${cz}`;
        let list = this.bldgBuckets.get(key);
        if (!list) {
          list = [];
          this.bldgBuckets.set(key, list);
        }
        list.push(indexed);
      }
    }
  }
}

class SpacingGrid {
  private readonly cells = new Map<string, Array<[number, number, number]>>();
  private readonly minDist: number;
  private readonly minDistSq: number;

  constructor(minDist: number) {
    this.minDist = minDist;
    this.minDistSq = minDist * minDist;
  }

  public tryAccept(x: number, y: number, z: number): boolean {
    const cx = Math.floor(x / this.minDist);
    const cz = Math.floor(z / this.minDist);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const list = this.cells.get(`${cx + dx},${cz + dz}`);
        if (!list) {
          continue;
        }
        for (const [ox, oy, oz] of list) {
          if (Math.abs(y - oy) > 8.0) {
            continue;
          }
          const ddx = x - ox;
          const ddz = z - oz;
          if (ddx * ddx + ddz * ddz < this.minDistSq) {
            return false;
          }
        }
      }
    }
    const key = `${cx},${cz}`;
    let list = this.cells.get(key);
    if (!list) {
      list = [];
      this.cells.set(key, list);
    }
    list.push([x, y, z]);
    return true;
  }
}

/**
 * 基于渝中半岛真实 OSM 三维路网、地形高程与建筑轮廓计算全城街景道具布设点位
 * 纯数据函数与渲染解耦，确保双幅道路/建筑/水体/观景点严格零穿模冲突
 */
export function computeStreetFurnitureLayout(
  pack: RadarPackData,
  viewpoints: LandmarkViewpoint[],
  sampleTerrainY: (worldX: number, worldZ: number) => number,
): StreetFurnitureLayout {
  const guard = new SpatialPlacementGuard(pack, viewpoints);
  const lampGrid = new SpacingGrid(22.0);
  const treeGrid = new SpacingGrid(15.5);

  const lamps: StreetLampPlacement[] = [];
  const bridgeRails: GuardrailPlacement[] = [];
  const cliffRails: GuardrailPlacement[] = [];
  const trees: HuangjueTreePlacement[] = [];

  const maxLamps = 480;
  const maxTrees = 440;
  const maxRailSegments = 1800;

  for (const road of pack.roads) {
    if (road.tier === 3 || road.pts.length < 2) {
      continue;
    }
    const isTunnel = road.name.includes('隧道');
    if (isTunnel) {
      continue;
    }

    const halfW = roadHalfWidth(road);
    const lampStep = road.bridge ? 34 : road.tier === 0 ? 36 : road.tier === 1 ? 52 : 0;
    const treeStep = !road.bridge && road.tier <= 2 ? (road.tier === 0 ? 22 : 26) : 0;

    let lampDistAcc = 12;
    let treeDistAcc = 6;
    let lampToggle = road.id % 2 === 0 ? 1 : -1;
    let treeToggle = -lampToggle;

    for (let i = 0; i < road.pts.length - 1; i += 1) {
      const a = road.pts[i];
      const b = road.pts[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const dz = b[2] - a[2];
      const segLen = Math.hypot(dx, dy, dz);
      const horizLen = Math.hypot(dx, dz);
      if (segLen < 1.2 || horizLen < 0.8) {
        continue;
      }

      const dirX = dx / horizLen;
      const dirZ = dz / horizLen;
      const rightX = -dirZ;
      const rightZ = dirX;

      // 桥梁双侧金属防撞护栏与山城临崖外侧波形防撞护栏
      if (road.bridge && bridgeRails.length < maxRailSegments) {
        const railOffset = halfW - 0.21;
        for (const side of [-1, 1]) {
          const midX = (a[0] + b[0]) * 0.5 + rightX * side * railOffset;
          const midY = (a[1] + b[1]) * 0.5 + 1.05;
          const midZ = (a[2] + b[2]) * 0.5 + rightZ * side * railOffset;
          if (!guard.isInsideRoadway(midX, midY - 1.05, midZ, -0.35)) {
            bridgeRails.push({
              ax: a[0] + rightX * side * railOffset,
              ay: a[1] + 1.05,
              az: a[2] + rightZ * side * railOffset,
              bx: b[0] + rightX * side * railOffset,
              by: b[1] + 1.05,
              bz: b[2] + rightZ * side * railOffset,
              isBridge: true,
            });
          }
        }
      } else if (!road.bridge && road.tier <= 1 && cliffRails.length < maxRailSegments) {
        const railOffset = halfW + 0.18;
        const probeOffset = halfW + 2.8;
        for (const side of [-1, 1]) {
          const midRoadY = (a[1] + b[1]) * 0.5;
          const probeX = (a[0] + b[0]) * 0.5 + rightX * side * probeOffset;
          const probeZ = (a[2] + b[2]) * 0.5 + rightZ * side * probeOffset;
          const drop = midRoadY - sampleTerrainY(probeX, probeZ);
          if (drop <= 1.85) {
            continue;
          }
          const midX = (a[0] + b[0]) * 0.5 + rightX * side * railOffset;
          const midZ = (a[2] + b[2]) * 0.5 + rightZ * side * railOffset;
          if (
            !guard.isInsideRoadway(midX, midRoadY, midZ, 0.05) &&
            !guard.isInsideBuilding(midX, midZ, 0.6)
          ) {
            cliffRails.push({
              ax: a[0] + rightX * side * railOffset,
              ay: a[1],
              az: a[2] + rightZ * side * railOffset,
              bx: b[0] + rightX * side * railOffset,
              by: b[1],
              bz: b[2] + rightZ * side * railOffset,
              isBridge: false,
            });
          }
        }
      }

      // 主干道、精选次干道与跨江大桥弧臂路灯
      if (lampStep > 0 && lamps.length < maxLamps) {
        let cursor = lampStep - lampDistAcc;
        while (cursor <= segLen && lamps.length < maxLamps) {
          const t = cursor / segLen;
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const pz = a[2] + dz * t;

          const sidesToTry = road.bridge || road.tier === 0 ? [lampToggle, -lampToggle] : [lampToggle];
          lampToggle = -lampToggle;

          for (const side of sidesToTry) {
            if (lamps.length >= maxLamps) {
              break;
            }
            const latOffset = road.bridge ? halfW - 0.21 : halfW + 0.55;
            const lx = px + rightX * side * latOffset;
            const lz = pz + rightZ * side * latOffset;
            let ly = road.bridge ? py + 0.96 : py - 0.12;

            if (!road.bridge) {
              const terrainY = sampleTerrainY(lx, lz);
              if (guard.isOverWater(terrainY, 1.5)) {
                continue;
              }
              if (Math.abs(terrainY - py) > 3.2) {
                continue;
              }
              ly = Math.min(py, terrainY) - 0.2;
            } else if (guard.isOverWater(py, 1.5)) {
              continue;
            }

            // 保持李子坝穿楼正面打卡取景走廊净空，避免路灯杆遮挡站厅灯箱
            const inLizibaSightline =
              lx >= -352 && lx <= -304 && lz >= -176 && lz <= -144;

            if (
              inLizibaSightline ||
              guard.isInsideRoadway(lx, py, lz, road.bridge ? -0.35 : 0.15) ||
              (!road.bridge && guard.isInsideBuilding(lx, lz, 0.85)) ||
              guard.isNearViewpoint(lx, lz, 11.5)
            ) {
              continue;
            }

            if (!lampGrid.tryAccept(lx, ly, lz)) {
              continue;
            }

            const inX = -rightX * side;
            const inZ = -rightZ * side;
            const yaw = Math.atan2(inX, inZ);
            lamps.push({
              x: lx,
              y: ly,
              z: lz,
              yaw,
              headX: lx + inX * LAMP_ARM_REACH,
              headY: ly + LAMP_HEAD_LOCAL_Y,
              headZ: lz + inZ * LAMP_ARM_REACH,
              isBridge: road.bridge,
            });
          }

          cursor += lampStep;
        }
        lampDistAcc = (lampDistAcc + segLen) % lampStep;
      }

      // 非桥梁街区外侧路缘山城黄桷树行道树
      if (treeStep > 0 && trees.length < maxTrees) {
        let cursor = treeStep - treeDistAcc;
        while (cursor <= segLen && trees.length < maxTrees) {
          const t = cursor / segLen;
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const pz = a[2] + dz * t;

          const side = treeToggle;
          treeToggle = -treeToggle;

          const latOffset = halfW + 2.05;
          const tx = px + rightX * side * latOffset;
          const tz = pz + rightZ * side * latOffset;
          const terrainY = sampleTerrainY(tx, tz);

          if (
            !guard.isOverWater(terrainY, 2.2) &&
            Math.abs(terrainY - py) <= 3.2 &&
            !guard.isInsideRoadway(tx, py, tz, 0.85) &&
            !guard.isInsideBuilding(tx, tz, 2.2) &&
            !guard.isNearViewpoint(tx, tz, 11.5) &&
            treeGrid.tryAccept(tx, terrainY, tz)
          ) {
            const h1 = deterministicHash(tx, tz, 1);
            const h2 = deterministicHash(tx, tz, 2);
            const h3 = deterministicHash(tx, tz, 3);
            trees.push({
              x: tx,
              y: Math.min(py, terrainY) - 0.35,
              z: tz,
              yaw: h1 * Math.PI * 2,
              scaleXZ: 0.84 + h2 * 0.42,
              scaleY: 0.86 + h3 * 0.34,
              tintIndex: Math.floor(h1 * 4),
            });
          }

          cursor += treeStep;
        }
        treeDistAcc = (treeDistAcc + segLen) % treeStep;
      }
    }
  }

  return { lamps, bridgeRails, cliffRails, trees };
}

/** 将多个基础几何体合批为单次绘制几何体（统一为非索引结构，可选写入顶点色） */
function mergeSimpleGeometries(
  parts: Array<{ geom: THREE.BufferGeometry; color?: THREE.Color }>,
  withVertexColors: boolean,
): THREE.BufferGeometry {
  let totalVerts = 0;
  const expanded: Array<{ geom: THREE.BufferGeometry; color?: THREE.Color }> = [];
  for (const part of parts) {
    const nonIndexed = part.geom.index ? part.geom.toNonIndexed() : part.geom.clone();
    if (!nonIndexed.getAttribute('normal')) {
      nonIndexed.computeVertexNormals();
    }
    totalVerts += nonIndexed.getAttribute('position').count;
    expanded.push({ geom: nonIndexed, color: part.color });
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = withVertexColors ? new Float32Array(totalVerts * 3) : null;

  let offset = 0;
  for (const { geom, color } of expanded) {
    const pos = geom.getAttribute('position');
    const norm = geom.getAttribute('normal');
    const srcCol = geom.getAttribute('color');
    const count = pos.count;
    for (let i = 0; i < count; i += 1) {
      const idx = (offset + i) * 3;
      positions[idx] = pos.getX(i);
      positions[idx + 1] = pos.getY(i);
      positions[idx + 2] = pos.getZ(i);
      normals[idx] = norm.getX(i);
      normals[idx + 1] = norm.getY(i);
      normals[idx + 2] = norm.getZ(i);
      if (colors) {
        if (srcCol) {
          colors[idx] = srcCol.getX(i);
          colors[idx + 1] = srcCol.getY(i);
          colors[idx + 2] = srcCol.getZ(i);
        } else if (color) {
          colors[idx] = color.r;
          colors[idx + 1] = color.g;
          colors[idx + 2] = color.b;
        } else {
          colors[idx] = 1;
          colors[idx + 1] = 1;
          colors[idx + 2] = 1;
        }
      }
    }
    offset += count;
    geom.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (colors) {
    merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }
  return merged;
}

function buildLampPoleGeometry(): THREE.BufferGeometry {
  const base = new THREE.CylinderGeometry(0.14, 0.19, 0.72, 6);
  base.translate(0, 0.36, 0);

  const shaft = new THREE.CylinderGeometry(0.068, 0.115, 6.25, 7);
  shaft.translate(0, 3.65, 0);

  const armLower = new THREE.CylinderGeometry(0.046, 0.06, 1.38, 6);
  armLower.rotateX(Math.PI * 0.42);
  armLower.translate(0, 6.66, 0.62);

  const armTip = new THREE.CylinderGeometry(0.042, 0.046, 0.78, 6);
  armTip.rotateX(Math.PI * 0.5);
  armTip.translate(0, 6.84, 1.48);

  const hood = new THREE.BoxGeometry(0.36, 0.11, 0.64);
  hood.translate(0, 6.82, LAMP_ARM_REACH);

  const merged = mergeSimpleGeometries(
    [{ geom: base }, { geom: shaft }, { geom: armLower }, { geom: armTip }, { geom: hood }],
    false,
  );
  base.dispose();
  shaft.dispose();
  armLower.dispose();
  armTip.dispose();
  hood.dispose();
  return merged;
}

function buildLampBulbGeometry(): THREE.BufferGeometry {
  const lens = new THREE.BoxGeometry(0.3, 0.08, 0.52);
  lens.translate(0, LAMP_HEAD_LOCAL_Y, LAMP_ARM_REACH);
  return lens;
}

function buildLampHaloGeometry(): THREE.BufferGeometry {
  const q1 = new THREE.PlaneGeometry(3.4, 3.4);
  q1.translate(0, LAMP_HEAD_LOCAL_Y - 0.12, LAMP_ARM_REACH);
  const q2 = new THREE.PlaneGeometry(3.4, 3.4);
  q2.rotateY(Math.PI * 0.5);
  q2.translate(0, LAMP_HEAD_LOCAL_Y - 0.12, LAMP_ARM_REACH);

  const a = q1.index ? q1.toNonIndexed() : q1;
  const b = q2.index ? q2.toNonIndexed() : q2;
  const aPos = a.getAttribute('position');
  const bPos = b.getAttribute('position');
  const aUv = a.getAttribute('uv');
  const bUv = b.getAttribute('uv');
  const total = aPos.count + bPos.count;

  const positions = new Float32Array(total * 3);
  const uvs = new Float32Array(total * 2);
  positions.set(aPos.array as Float32Array, 0);
  positions.set(bPos.array as Float32Array, aPos.count * 3);
  uvs.set(aUv.array as Float32Array, 0);
  uvs.set(bUv.array as Float32Array, aUv.count * 2);

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  q1.dispose();
  q2.dispose();
  a.dispose();
  b.dispose();
  return merged;
}

function buildLampHaloTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const half = size * 0.5;
  const grad = ctx.createRadialGradient(half, half, 2, half, half, half);
  grad.addColorStop(0, 'rgba(255, 224, 158, 0.85)');
  grad.addColorStop(0.28, 'rgba(255, 178, 76, 0.42)');
  grad.addColorStop(0.65, 'rgba(245, 140, 42, 0.11)');
  grad.addColorStop(1, 'rgba(245, 140, 42, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildBridgeRailUnitGeometry(): THREE.BufferGeometry {
  const topBar = new THREE.BoxGeometry(0.11, 0.08, 1.0);
  topBar.translate(0, 0.56, 0.5);
  const midBar = new THREE.BoxGeometry(0.08, 0.06, 1.0);
  midBar.translate(0, 0.28, 0.5);
  const postA = new THREE.BoxGeometry(0.09, 0.6, 0.045);
  postA.translate(0, 0.3, 0.025);
  const postB = new THREE.BoxGeometry(0.09, 0.6, 0.045);
  postB.translate(0, 0.3, 0.5);

  const merged = mergeSimpleGeometries(
    [{ geom: topBar }, { geom: midBar }, { geom: postA }, { geom: postB }],
    false,
  );
  topBar.dispose();
  midBar.dispose();
  postA.dispose();
  postB.dispose();
  return merged;
}

function buildCliffRailUnitGeometry(): THREE.BufferGeometry {
  const beam = new THREE.BoxGeometry(0.12, 0.28, 1.0);
  beam.translate(0, 0.62, 0.5);
  const postA = new THREE.BoxGeometry(0.1, 0.84, 0.055);
  postA.translate(0, 0.4, 0.04);
  const postB = new THREE.BoxGeometry(0.1, 0.84, 0.055);
  postB.translate(0, 0.4, 0.52);

  const merged = mergeSimpleGeometries(
    [{ geom: beam }, { geom: postA }, { geom: postB }],
    false,
  );
  beam.dispose();
  postA.dispose();
  postB.dispose();
  return merged;
}

/** 构造重庆市树黄桷树的多杈粗壮树干几何体 */
function buildHuangjueTrunkGeometry(): THREE.BufferGeometry {
  const stem = new THREE.CylinderGeometry(0.24, 0.44, 3.2, 7);
  stem.translate(0, 1.25, 0);

  const limbSpecs: Array<[number, number, number, number]> = [
    [0, 0.48, 2.1, 0.14],
    [2.1, 0.54, 1.9, 0.13],
    [4.2, 0.5, 2.0, 0.13],
  ];
  const parts: Array<{ geom: THREE.BufferGeometry }> = [{ geom: stem }];
  for (const [azim, tilt, len, rad] of limbSpecs) {
    const limb = new THREE.CylinderGeometry(rad * 0.68, rad, len, 5);
    limb.translate(0, len * 0.5, 0);
    limb.rotateZ(tilt);
    limb.rotateY(azim);
    limb.translate(0, 2.35, 0);
    parts.push({ geom: limb });
  }

  const merged = mergeSimpleGeometries(parts, false);
  for (const p of parts) {
    p.geom.dispose();
  }
  return merged;
}

/** 构造重庆黄桷树宽阔伞状多球簇树冠几何体，烘焙由底至顶的写实环境光遮蔽顶点色 */
function buildHuangjueCanopyGeometry(): THREE.BufferGeometry {
  const lobes: Array<[number, number, number, number, number, number]> = [
    [0.0, 5.55, 0.0, 2.35, 1.42, 2.25],
    [1.65, 4.95, 0.45, 1.85, 1.18, 1.78],
    [-1.55, 5.05, 0.65, 1.9, 1.2, 1.82],
    [0.35, 5.0, -1.65, 1.82, 1.16, 1.75],
    [-0.95, 4.78, -1.25, 1.62, 1.08, 1.6],
    [1.1, 4.72, -1.05, 1.55, 1.05, 1.55],
    [0.0, 6.28, -0.1, 1.65, 1.05, 1.6],
  ];

  const deepShade = new THREE.Color('#1e3d2b');
  const midFoliage = new THREE.Color('#345c38');
  const crownSun = new THREE.Color('#547b43');
  const tmpColor = new THREE.Color();

  const parts: Array<{ geom: THREE.BufferGeometry }> = [];
  for (const [cx, cy, cz, rx, ry, rz] of lobes) {
    const g = new THREE.IcosahedronGeometry(1.0, 1);
    const pos = g.getAttribute('position');
    const colArr = new Float32Array(pos.count * 3);

    for (let i = 0; i < pos.count; i += 1) {
      const vx = pos.getX(i);
      const vy = pos.getY(i);
      const vz = pos.getZ(i);
      const jitter = 0.88 + 0.24 * deterministicHash(vx * 7 + cx, vz * 7 + cz, vy * 11);
      const px = vx * rx * jitter + cx;
      const py = vy * ry * jitter + cy;
      const pz = vz * rz * jitter + cz;
      pos.setXYZ(i, px, py, pz);

      const heightNorm = THREE.MathUtils.clamp((py - 3.6) / 3.5, 0, 1);
      if (heightNorm < 0.5) {
        tmpColor.lerpColors(deepShade, midFoliage, heightNorm * 2);
      } else {
        tmpColor.lerpColors(midFoliage, crownSun, (heightNorm - 0.5) * 2);
      }
      colArr[i * 3] = tmpColor.r;
      colArr[i * 3 + 1] = tmpColor.g;
      colArr[i * 3 + 2] = tmpColor.b;
    }

    g.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
    g.computeVertexNormals();
    parts.push({ geom: g });
  }

  const merged = mergeSimpleGeometries(parts, true);
  for (const p of parts) {
    p.geom.dispose();
  }
  return merged;
}

/**
 * 重庆全城街头烟火气 InstancedMesh 道具系统：
 * - 主干道、精选次干道与千厮门等跨江大桥弧臂路灯（带暮色暖光晕与 4 盏动态近景实光池）
 * - 跨江大桥双横梁金属防撞护栏与山城临崖段镀锌波形防撞护栏
 * - 重庆市树黄桷树伞状行道绿荫
 */
export class StreetFurnitureBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private readonly lampHeads: THREE.Vector3[] = [];
  private readonly nearbyLights: THREE.PointLight[] = [];
  private readonly lastLightFocus = new THREE.Vector3(1e9, 1e9, 1e9);

  private lampBulbMat: THREE.MeshStandardMaterial | null = null;
  private lampHaloMesh: THREE.InstancedMesh | null = null;
  private isDusk = true;

  public build(
    scene: THREE.Scene,
    pack: RadarPackData,
    viewpoints: LandmarkViewpoint[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    initialPreset: LightingPreset,
  ): void {
    const layout = computeStreetFurnitureLayout(pack, viewpoints, sampleTerrainY);
    this.buildLamps(layout.lamps);
    this.buildGuardrails(layout.bridgeRails, true);
    this.buildGuardrails(layout.cliffRails, false);
    this.buildTrees(layout.trees);
    this.setupDynamicLampLightPool();

    scene.add(this.root);
    this.applyLightingPreset(initialPreset);
  }

  /** 按昼夜时段联动路灯灯罩自发光、柔和暖黄光晕显隐与近景实光池强度 */
  public applyLightingPreset(preset: LightingPreset): void {
    this.isDusk = preset === 'dusk';
    if (this.lampBulbMat) {
      this.lampBulbMat.emissiveIntensity = this.isDusk ? 3.4 : 0.05;
    }
    if (this.lampHaloMesh) {
      this.lampHaloMesh.visible = this.isDusk;
    }
    for (const light of this.nearbyLights) {
      if (!this.isDusk) {
        light.intensity = 0;
      }
    }
    // 强制下一帧刷新近景路灯实光分配
    this.lastLightFocus.set(1e9, 1e9, 1e9);
  }

  /** 将 4 盏无阴影暖琥珀 PointLight 平滑吸附至玩家周围最近的路灯灯头下方 */
  public update(focusPos: THREE.Vector3): void {
    if (!this.isDusk || this.lampHeads.length === 0 || this.nearbyLights.length === 0) {
      return;
    }
    if (focusPos.distanceToSquared(this.lastLightFocus) < 16) {
      return;
    }
    this.lastLightFocus.copy(focusPos);

    const maxRangeSq = 55 * 55;
    const pickedIndices: number[] = [];
    const pickedDists: number[] = [];
    const poolCount = this.nearbyLights.length;

    for (let i = 0; i < this.lampHeads.length; i += 1) {
      const dSq = this.lampHeads[i].distanceToSquared(focusPos);
      if (dSq > maxRangeSq) {
        continue;
      }
      if (pickedIndices.length < poolCount) {
        pickedIndices.push(i);
        pickedDists.push(dSq);
      } else {
        let worstIdx = 0;
        for (let k = 1; k < poolCount; k += 1) {
          if (pickedDists[k] > pickedDists[worstIdx]) {
            worstIdx = k;
          }
        }
        if (dSq < pickedDists[worstIdx]) {
          pickedIndices[worstIdx] = i;
          pickedDists[worstIdx] = dSq;
        }
      }
    }

    for (let k = 0; k < poolCount; k += 1) {
      const light = this.nearbyLights[k];
      if (k < pickedIndices.length) {
        const hp = this.lampHeads[pickedIndices[k]];
        light.position.set(hp.x, hp.y - 0.5, hp.z);
        light.intensity = 22;
      } else {
        light.intensity = 0;
      }
    }
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.lampHeads.length = 0;
    this.nearbyLights.length = 0;
  }

  private buildLamps(lamps: StreetLampPlacement[]): void {
    if (lamps.length === 0) {
      return;
    }

    const poleGeom = buildLampPoleGeometry();
    const poleMat = new THREE.MeshStandardMaterial({
      color: '#343d49',
      roughness: 0.44,
      metalness: 0.72,
    });
    const poleInst = new THREE.InstancedMesh(poleGeom, poleMat, lamps.length);
    poleInst.castShadow = false;
    poleInst.receiveShadow = true;

    const bulbGeom = buildLampBulbGeometry();
    const bulbMat = new THREE.MeshStandardMaterial({
      color: '#fff4d6',
      emissive: '#ffb854',
      emissiveIntensity: 3.4,
      roughness: 0.22,
    });
    const bulbInst = new THREE.InstancedMesh(bulbGeom, bulbMat, lamps.length);
    this.lampBulbMat = bulbMat;

    const haloGeom = buildLampHaloGeometry();
    const haloTex = buildLampHaloTexture();
    const haloMat = new THREE.MeshBasicMaterial({
      map: haloTex,
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const haloInst = new THREE.InstancedMesh(haloGeom, haloMat, lamps.length);
    this.lampHaloMesh = haloInst;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < lamps.length; i += 1) {
      const lp = lamps[i];
      dummy.position.set(lp.x, lp.y, lp.z);
      dummy.rotation.set(0, lp.yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();

      poleInst.setMatrixAt(i, dummy.matrix);
      bulbInst.setMatrixAt(i, dummy.matrix);
      haloInst.setMatrixAt(i, dummy.matrix);
      this.lampHeads.push(new THREE.Vector3(lp.headX, lp.headY, lp.headZ));
    }

    poleInst.instanceMatrix.needsUpdate = true;
    bulbInst.instanceMatrix.needsUpdate = true;
    haloInst.instanceMatrix.needsUpdate = true;

    this.root.add(poleInst, bulbInst, haloInst);
    this.disposables.push(poleGeom, poleMat, bulbGeom, bulbMat, haloGeom, haloTex, haloMat);
  }

  private buildGuardrails(rails: GuardrailPlacement[], isBridge: boolean): void {
    if (rails.length === 0) {
      return;
    }

    const geom = isBridge ? buildBridgeRailUnitGeometry() : buildCliffRailUnitGeometry();
    const mat = new THREE.MeshStandardMaterial({
      color: isBridge ? '#98a6b5' : '#cbd5e1',
      roughness: isBridge ? 0.36 : 0.42,
      metalness: isBridge ? 0.68 : 0.62,
    });
    const inst = new THREE.InstancedMesh(geom, mat, rails.length);
    inst.castShadow = false;
    inst.receiveShadow = true;

    const zAxis = new THREE.Vector3();
    const xAxis = new THREE.Vector3();
    const yAxis = new THREE.Vector3();
    const mat4 = new THREE.Matrix4();
    const scaleVec = new THREE.Vector3();

    for (let i = 0; i < rails.length; i += 1) {
      const r = rails[i];
      zAxis.set(r.bx - r.ax, r.by - r.ay, r.bz - r.az);
      const len = zAxis.length();
      if (len < 0.2) {
        mat4.makeScale(0, 0, 0);
        inst.setMatrixAt(i, mat4);
        continue;
      }
      zAxis.divideScalar(len);
      xAxis.crossVectors(WORLD_UP, zAxis);
      if (xAxis.lengthSq() < 1e-5) {
        xAxis.set(1, 0, 0);
      } else {
        xAxis.normalize();
      }
      yAxis.crossVectors(zAxis, xAxis).normalize();

      mat4.makeBasis(xAxis, yAxis, zAxis);
      scaleVec.set(1, 1, len);
      mat4.scale(scaleVec);
      mat4.setPosition(r.ax, r.ay, r.az);
      inst.setMatrixAt(i, mat4);
    }

    inst.instanceMatrix.needsUpdate = true;
    this.root.add(inst);
    this.disposables.push(geom, mat);
  }

  private buildTrees(trees: HuangjueTreePlacement[]): void {
    if (trees.length === 0) {
      return;
    }

    const trunkGeom = buildHuangjueTrunkGeometry();
    const trunkMat = new THREE.MeshStandardMaterial({
      color: '#5a4d42',
      roughness: 0.92,
      metalness: 0.02,
    });
    const trunkInst = new THREE.InstancedMesh(trunkGeom, trunkMat, trees.length);
    trunkInst.castShadow = true;
    trunkInst.receiveShadow = true;

    const canopyGeom = buildHuangjueCanopyGeometry();
    const canopyMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      roughness: 0.86,
      metalness: 0.02,
    });
    const canopyInst = new THREE.InstancedMesh(canopyGeom, canopyMat, trees.length);
    canopyInst.castShadow = true;
    canopyInst.receiveShadow = true;

    const tints = [
      new THREE.Color('#ffffff'),
      new THREE.Color('#eef4e2'),
      new THREE.Color('#e2f0e6'),
      new THREE.Color('#f4eed8'),
    ];
    const dummy = new THREE.Object3D();

    for (let i = 0; i < trees.length; i += 1) {
      const tr = trees[i];
      dummy.position.set(tr.x, tr.y, tr.z);
      dummy.rotation.set(0, tr.yaw, 0);
      dummy.scale.set(tr.scaleXZ, tr.scaleY, tr.scaleXZ);
      dummy.updateMatrix();

      trunkInst.setMatrixAt(i, dummy.matrix);
      canopyInst.setMatrixAt(i, dummy.matrix);
      canopyInst.setColorAt(i, tints[tr.tintIndex % tints.length]);
    }

    trunkInst.instanceMatrix.needsUpdate = true;
    canopyInst.instanceMatrix.needsUpdate = true;
    if (canopyInst.instanceColor) {
      canopyInst.instanceColor.needsUpdate = true;
    }

    this.root.add(trunkInst, canopyInst);
    this.disposables.push(trunkGeom, trunkMat, canopyGeom, canopyMat);
  }

  private setupDynamicLampLightPool(): void {
    for (let i = 0; i < 4; i += 1) {
      const light = new THREE.PointLight('#ffba66', 0, 28, 1.7);
      light.castShadow = false;
      this.root.add(light);
      this.nearbyLights.push(light);
    }
  }
}
