import * as THREE from 'three';
import type {
  RadarBuildingFootprint,
  RadarPackData,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';

/** 单条可供 NPC 行人巡游的三维步行样条路径（覆盖石阶梯坎、商圈步行街与地面人行道） */
export interface PedestrianPath {
  id: number;
  points: THREE.Vector3[];
  cumLengths: number[];
  totalLength: number;
  isHotspot: boolean;
  isStairs: boolean;
  nextPaths: number[];
}

interface IndexedBuildingBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Array<[number, number]>;
}

const WORLD_LIMIT = 860;

function pointInPolyXZ(x: number, z: number, pts: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

class BuildingFootprintGrid {
  private readonly buckets = new Map<string, IndexedBuildingBox[]>();
  private static readonly CELL = 32;

  constructor(buildings: RadarBuildingFootprint[]) {
    for (const b of buildings) {
      if (b.pts.length < 3) {
        continue;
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
      const box: IndexedBuildingBox = { minX, maxX, minZ, maxZ, pts: b.pts };
      const minCx = Math.floor((minX - 1.2) / BuildingFootprintGrid.CELL);
      const maxCx = Math.floor((maxX + 1.2) / BuildingFootprintGrid.CELL);
      const minCz = Math.floor((minZ - 1.2) / BuildingFootprintGrid.CELL);
      const maxCz = Math.floor((maxZ + 1.2) / BuildingFootprintGrid.CELL);
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const key = `${cx},${cz}`;
          let list = this.buckets.get(key);
          if (!list) {
            list = [];
            this.buckets.set(key, list);
          }
          list.push(box);
        }
      }
    }
  }

  public isInside(x: number, z: number): boolean {
    const cx = Math.floor(x / BuildingFootprintGrid.CELL);
    const cz = Math.floor(z / BuildingFootprintGrid.CELL);
    const list = this.buckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const b of list) {
      if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) {
        continue;
      }
      if (pointInPolyXZ(x, z, b.pts)) {
        return true;
      }
    }
    return false;
  }
}

interface IndexedCarLane {
  roadId: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  innerHalfW: number;
}

class CarriagewayGuardGrid {
  private readonly buckets = new Map<string, IndexedCarLane[]>();
  private static readonly CELL = 28;

  constructor(roads: RadarRoadSegment[]) {
    for (const rd of roads) {
      if (rd.tier === 3 || rd.pts.length < 2) {
        continue;
      }
      // 保留车道中央车行区（扣除边沿人行肩宽），拦截跨路穿插至其他道路车行道中央的行人路径
      const innerHalfW = rd.bridge
        ? rd.tier === 0
          ? 4.4
          : 3.2
        : rd.tier === 0
          ? 4.65
          : rd.tier === 1
            ? 3.45
            : 2.05;
      for (let i = 0; i < rd.pts.length - 1; i += 1) {
        const a = rd.pts[i];
        const b = rd.pts[i + 1];
        const seg: IndexedCarLane = {
          roadId: rd.id,
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          innerHalfW,
        };
        const minCx = Math.floor((Math.min(a[0], b[0]) - innerHalfW - 1) / CarriagewayGuardGrid.CELL);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + innerHalfW + 1) / CarriagewayGuardGrid.CELL);
        const minCz = Math.floor((Math.min(a[2], b[2]) - innerHalfW - 1) / CarriagewayGuardGrid.CELL);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + innerHalfW + 1) / CarriagewayGuardGrid.CELL);
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          for (let cz = minCz; cz <= maxCz; cz += 1) {
            const key = `${cx}_${cz}`;
            let list = this.buckets.get(key);
            if (!list) {
              list = [];
              this.buckets.set(key, list);
            }
            list.push(seg);
          }
        }
      }
    }
  }

  public isInsideCarLane(
    selfRoadId: number,
    x: number,
    y: number,
    z: number,
  ): boolean {
    const cx = Math.floor(x / CarriagewayGuardGrid.CELL);
    const cz = Math.floor(z / CarriagewayGuardGrid.CELL);
    const list = this.buckets.get(`${cx}_${cz}`);
    if (!list) {
      return false;
    }
    for (const seg of list) {
      if (seg.roadId === selfRoadId) {
        continue;
      }
      const dx = seg.bx - seg.ax;
      const dz = seg.bz - seg.az;
      const l2 = dx * dx + dz * dz;
      const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((x - seg.ax) * dx + (z - seg.az) * dz) / l2)) : 0;
      const ox = x - (seg.ax + dx * t);
      const oz = z - (seg.az + dz * t);
      if (ox * ox + oz * oz < seg.innerHalfW * seg.innerHalfW) {
        const cy = seg.ay + (seg.by - seg.ay) * t;
        if (Math.abs(y - cy) < 2.6) {
          return true;
        }
      }
    }
    return false;
  }
}

function sidewalkOffsetMeters(road: RadarRoadSegment): number {
  if (road.tier === 3) {
    return 0;
  }
  if (road.tier === 2) {
    return 2.65;
  }
  if (road.tier === 1) {
    return 4.15;
  }
  return 5.45;
}

function isNearHotspot(x: number, z: number, viewpoints: LandmarkViewpoint[]): boolean {
  const hotR2 = 175 * 175;
  for (const vp of viewpoints) {
    const dx = x - vp.x;
    const dz = z - vp.z;
    if (dx * dx + dz * dz <= hotR2) {
      return true;
    }
  }
  return false;
}

/**
 * 基于渝中半岛真实 OSM 三维路网生成全城 NPC 行人可行走路径网络
 * 融合石阶梯坎（tier 3）、解放碑/洪崖洞商业街（tier 2）与地面干道双侧人行道，并自动连通相邻街口
 */
export function buildPedestrianWalkGraph(
  pack: RadarPackData,
  viewpoints: LandmarkViewpoint[],
  sampleTerrainY: (worldX: number, worldZ: number) => number,
): PedestrianPath[] {
  const bldgGrid = new BuildingFootprintGrid(pack.buildings);
  const carLaneGrid = new CarriagewayGuardGrid(pack.roads);
  const paths: PedestrianPath[] = [];

  const pushPolyline = (
    rawPts: THREE.Vector3[],
    isStairs: boolean,
  ): void => {
    if (rawPts.length < 2) {
      return;
    }
    const cum: number[] = [0];
    let acc = 0;
    for (let i = 1; i < rawPts.length; i += 1) {
      acc += rawPts[i].distanceTo(rawPts[i - 1]);
      cum.push(acc);
    }
    if (acc < 14) {
      return;
    }
    const mid = rawPts[Math.floor(rawPts.length * 0.5)];
    paths.push({
      id: paths.length,
      points: rawPts,
      cumLengths: cum,
      totalLength: acc,
      isHotspot: isNearHotspot(mid.x, mid.z, viewpoints),
      isStairs,
      nextPaths: [],
    });
  };

  for (const road of pack.roads) {
    if (road.pts.length < 2 || road.name.includes('隧道')) {
      continue;
    }
    // 跨江机动大桥仅保留千厮门外侧人行步道，其余高速高架不生成普通行人
    const isQiansimenBridge = road.bridge && road.name.includes('千厮门');
    if (road.bridge && !isQiansimenBridge) {
      continue;
    }

    const clipped = road.pts.filter(
      (p) => Math.abs(p[0]) <= WORLD_LIMIT && Math.abs(p[2]) <= WORLD_LIMIT,
    );
    if (clipped.length < 2) {
      continue;
    }

    const offset = isQiansimenBridge ? 4.85 : sidewalkOffsetMeters(road);
    const sides = road.tier === 3 ? [0] : isQiansimenBridge ? [1] : [-1, 1];

    for (const side of sides) {
      let currentRun: THREE.Vector3[] = [];

      for (let i = 0; i < clipped.length; i += 1) {
        const curr = clipped[i];
        const prev = clipped[Math.max(0, i - 1)];
        const next = clipped[Math.min(clipped.length - 1, i + 1)];
        const dx = next[0] - prev[0];
        const dz = next[2] - prev[2];
        const len = Math.hypot(dx, dz) || 1;
        const rightX = -dz / len;
        const rightZ = dx / len;

        const wx = curr[0] + rightX * side * offset;
        const wz = curr[2] + rightZ * side * offset;
        let wy = curr[1];

        let valid = !bldgGrid.isInside(wx, wz);
        if (valid && road.tier !== 3) {
          valid = !carLaneGrid.isInsideCarLane(road.id, wx, wy, wz);
        }
        if (valid && !isQiansimenBridge) {
          const terrY = sampleTerrainY(wx, wz);
          if (terrY <= pack.waterY + 1.6) {
            valid = false;
          } else if (road.tier <= 1 && curr[1] - terrY > 3.2) {
            // 临崖堡坎路段严格贴靠护栏内侧路肩行走，既不悬空飞出护栏外也不侵占行车道
            wy = curr[1] + 0.04;
          } else if (road.tier <= 1 && Math.abs(terrY - curr[1]) <= 3.2) {
            wy = THREE.MathUtils.lerp(curr[1], terrY, 0.25);
          }
        }

        if (valid) {
          currentRun.push(new THREE.Vector3(wx, wy, wz));
        } else {
          if (currentRun.length >= 2) {
            pushPolyline(currentRun, road.tier === 3);
            pushPolyline([...currentRun].reverse(), road.tier === 3);
          }
          currentRun = [];
        }
      }

      if (currentRun.length >= 2) {
        pushPolyline(currentRun, road.tier === 3);
        pushPolyline([...currentRun].reverse(), road.tier === 3);
      }
    }
  }

  // 针对解放碑步行街广场与洪崖洞滨江观景步廊补充高人气近景漫步环线，让核心打卡点随时富有生活烟火气
  const jfbVp = viewpoints.find((v) => v.id === 'jiefangbei');
  if (jfbVp) {
    const jfbLoop: THREE.Vector3[] = [
      new THREE.Vector3(jfbVp.x - 16, jfbVp.y - 0.85, jfbVp.z - 8),
      new THREE.Vector3(jfbVp.x + 14, jfbVp.y - 0.85, jfbVp.z - 12),
      new THREE.Vector3(jfbVp.x + 22, jfbVp.y - 0.85, jfbVp.z - 38),
      new THREE.Vector3(jfbVp.x - 12, jfbVp.y - 0.85, jfbVp.z - 36),
      new THREE.Vector3(jfbVp.x - 16, jfbVp.y - 0.85, jfbVp.z - 8),
    ].filter((pt) => !bldgGrid.isInside(pt.x, pt.z));
    if (jfbLoop.length >= 3) {
      pushPolyline(jfbLoop, false);
      pushPolyline([...jfbLoop].reverse(), false);
    }
  }

  const hydVp = viewpoints.find((v) => v.id === 'hongyadong');
  if (hydVp) {
    const hydPromenade: THREE.Vector3[] = [
      new THREE.Vector3(hydVp.x - 36, hydVp.y - 0.85, hydVp.z + 18),
      new THREE.Vector3(hydVp.x - 14, hydVp.y - 0.85, hydVp.z + 6),
      new THREE.Vector3(hydVp.x + 12, hydVp.y - 0.85, hydVp.z - 8),
      new THREE.Vector3(hydVp.x + 38, hydVp.y - 0.85, hydVp.z - 22),
    ].filter((pt) => !bldgGrid.isInside(pt.x, pt.z));
    if (hydPromenade.length >= 2) {
      pushPolyline(hydPromenade, false);
      pushPolyline([...hydPromenade].reverse(), false);
    }
  }

  // 空间桶快速连通端点相邻的人行道与石阶，形成闭环街区漫步流
  const startBuckets = new Map<string, number[]>();
  const cell = 10;
  for (const p of paths) {
    const s = p.points[0];
    const key = `${Math.floor(s.x / cell)}_${Math.floor(s.z / cell)}`;
    let list = startBuckets.get(key);
    if (!list) {
      list = [];
      startBuckets.set(key, list);
    }
    list.push(p.id);
  }

  for (const pA of paths) {
    const endPt = pA.points[pA.points.length - 1];
    const prevPt = pA.points[pA.points.length - 2];
    const dirAx = endPt.x - prevPt.x;
    const dirAz = endPt.z - prevPt.z;
    const lenA = Math.hypot(dirAx, dirAz) || 1;

    const bx = Math.floor(endPt.x / cell);
    const bz = Math.floor(endPt.z / cell);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        const list = startBuckets.get(`${bx + dx}_${bz + dz}`);
        if (!list) {
          continue;
        }
        for (const bid of list) {
          if (bid === pA.id) {
            continue;
          }
          const pB = paths[bid];
          const startB = pB.points[0];
          if (
            Math.hypot(endPt.x - startB.x, endPt.z - startB.z) > 8.5 ||
            Math.abs(endPt.y - startB.y) > 3.6
          ) {
            continue;
          }
          const nextB = pB.points[1];
          const dirBx = nextB.x - startB.x;
          const dirBz = nextB.z - startB.z;
          const lenB = Math.hypot(dirBx, dirBz) || 1;
          const dot = (dirAx * dirBx + dirAz * dirBz) / (lenA * lenB);
          // 优先向前或转弯续行，避免在同路段原地立即 180° 折返
          if (dot > -0.45) {
            pA.nextPaths.push(bid);
          }
        }
      }
    }
  }

  return paths;
}
