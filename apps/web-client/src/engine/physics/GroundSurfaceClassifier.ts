import type { RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import { getRoadHalfWidth } from '@/engine/world/props/RoadRetainingWallBuilder';

/** 山城步行脚下声学材质分类：青石阶/广场石板、柏油路、跨江钢混桥面、山城土石坡地 */
export type GroundSurfaceType = 'stone' | 'asphalt' | 'bridge' | 'earth';

/** 区块静态碰撞体语义分类 */
export type StaticColliderCategory = 'roads_bridges' | 'terrain' | 'landmarks' | 'buildings';

interface IndexedSurfaceRoad {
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

function roadSurfaceHalfWidth(seg: RadarRoadSegment): number {
  if (seg.tier === 3) {
    return 2.6;
  }
  return getRoadHalfWidth(seg) + 0.45;
}

function distSqToSegmentXZ(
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
  const ox = px - (ax + dx * t);
  const oz = pz - (az + dz * t);
  return { distSq: ox * ox + oz * oz, t };
}

/**
 * 零高频射线开销的山城地表声学材质分类器
 * 结合 Rapier 角色脚下静态碰撞体句柄表与 24m 空间网格路网桶，O(1) 精准区分青石阶、柏油道、跨江桥面与土石坡地
 */
export class GroundSurfaceClassifier {
  private readonly colliderCategories = new Map<number, StaticColliderCategory>();
  private readonly roadBuckets = new Map<string, IndexedSurfaceRoad[]>();
  private static readonly CELL_SIZE = 24;

  /** 按 Blender 区块碰撞体命名规约登记静态碰撞句柄语义 */
  public registerColliderMesh(handle: number, meshName: string): void {
    if (meshName === 'Col_Roads_Bridges') {
      this.colliderCategories.set(handle, 'roads_bridges');
    } else if (
      meshName === 'Col_Landmarks_Yuzhong' ||
      meshName.startsWith('Col_Cableway_') ||
      meshName === 'JBZ_RafflesDeck_Slab' ||
      meshName === 'Vis_StepDecks_Yuzhong'
    ) {
      this.colliderCategories.set(handle, 'landmarks');
    } else if (meshName === 'Col_Buildings_Yuzhong') {
      this.colliderCategories.set(handle, 'buildings');
    } else {
      this.colliderCategories.set(handle, 'terrain');
    }
  }

  /** 将全部 OSM 道路与石阶折线预建空间桶索引，供每步 O(1) 判定脚下路段类型 */
  public indexRoads(roads: RadarRoadSegment[]): void {
    this.roadBuckets.clear();
    const cell = GroundSurfaceClassifier.CELL_SIZE;

    for (const seg of roads) {
      if (seg.pts.length < 2) {
        continue;
      }
      const halfW = roadSurfaceHalfWidth(seg);
      for (let i = 0; i < seg.pts.length - 1; i += 1) {
        const a = seg.pts[i];
        const b = seg.pts[i + 1];
        const item: IndexedSurfaceRoad = {
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          halfW,
          tier: seg.tier,
          bridge: seg.bridge,
        };
        const minCx = Math.floor((Math.min(a[0], b[0]) - halfW - 2) / cell);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + halfW + 2) / cell);
        const minCz = Math.floor((Math.min(a[2], b[2]) - halfW - 2) / cell);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + halfW + 2) / cell);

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
  }

  /** 依据当前脚底支撑碰撞体与足底三维坐标解析精确地表声学材质 */
  public classify(
    colliderHandle: number | null,
    footX: number,
    footY: number,
    footZ: number,
  ): GroundSurfaceType {
    const category =
      colliderHandle !== null ? this.colliderCategories.get(colliderHandle) : undefined;

    if (category === 'landmarks' || category === 'buildings') {
      return 'stone';
    }

    const matched = this.findClosestRoad(footX, footY, footZ);
    if (matched) {
      if (matched.tier === 3) {
        return 'stone';
      }
      if (matched.bridge) {
        return 'bridge';
      }
      if (category === 'roads_bridges' || matched.distSq <= matched.halfW * matched.halfW) {
        return 'asphalt';
      }
    }

    if (category === 'roads_bridges') {
      return 'asphalt';
    }
    return 'earth';
  }

  private findClosestRoad(
    footX: number,
    footY: number,
    footZ: number,
  ): { tier: number; bridge: boolean; halfW: number; distSq: number } | null {
    const cx = Math.floor(footX / GroundSurfaceClassifier.CELL_SIZE);
    const cz = Math.floor(footZ / GroundSurfaceClassifier.CELL_SIZE);
    const list = this.roadBuckets.get(`${cx},${cz}`);
    if (!list) {
      return null;
    }

    let best: { tier: number; bridge: boolean; halfW: number; distSq: number } | null = null;
    let bestScore = Infinity;

    for (const seg of list) {
      const { distSq, t } = distSqToSegmentXZ(footX, footZ, seg.ax, seg.az, seg.bx, seg.bz);
      const limit = seg.halfW + 1.8;
      if (distSq > limit * limit) {
        continue;
      }
      const roadY = seg.ay + (seg.by - seg.ay) * t;
      const dy = Math.abs(roadY - footY);
      if (dy > 2.8) {
        continue;
      }
      const stairBias = seg.tier === 3 ? 0.65 : 1.0;
      const score = (Math.sqrt(distSq) + dy * 1.6) * stairBias;
      if (score < bestScore) {
        bestScore = score;
        best = { tier: seg.tier, bridge: seg.bridge, halfW: seg.halfW, distSq };
      }
    }

    return best;
  }
}
