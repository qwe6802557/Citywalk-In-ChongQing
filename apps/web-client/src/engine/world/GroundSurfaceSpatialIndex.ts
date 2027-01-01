import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';

/** 视觉地表联合采样返回值契约 */
export interface VisualGroundSurfaceSample {
  y: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  isRoadAsphalt: boolean;
}

/** 多层道路/桥面视觉采样返回值契约 */
export interface VisualRoadSurfaceSample {
  y: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  isBridge: boolean;
  blockedByTerrain: boolean;
}

export interface RegisterGroundSurfaceOptions {
  isRoadAsphalt?: boolean;
  isBridge?: boolean;
  isTerrain?: boolean;
}

interface IndexedSurfaceEntry {
  mesh: THREE.Mesh;
  bvh: MeshBVH;
  normalMatrix: THREE.Matrix3;
  inverseMatrixWorld: THREE.Matrix4;
  isIdentityMatrix: boolean;
  localDownX: number;
  localDownY: number;
  localDownZ: number;
  worldToLocalFarScale: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  cellBit: number;
  isRoadAsphalt: boolean;
  isBridge: boolean;
}

interface LayerHitSlot {
  y: number;
  nx: number;
  ny: number;
  nz: number;
  isBridge: boolean;
  diff: number;
}

const GRID_MIN = -1400;
const GRID_MAX = 1400;
const GRID_CELL_SIZE = 4;
const GRID_DIM = (GRID_MAX - GRID_MIN) / GRID_CELL_SIZE;
const SPARSE_SPAN_THRESHOLD = 80;
const AABB_PAD = 1e-3;
const CELL_TRI_PAD = 0.02;
const MAX_CELL_BITS = 16;

function isIdentityMat4(m: THREE.Matrix4): boolean {
  const e = m.elements;
  return (
    Math.abs(e[0] - 1) < 1e-7 &&
    Math.abs(e[1]) < 1e-7 &&
    Math.abs(e[2]) < 1e-7 &&
    Math.abs(e[3]) < 1e-7 &&
    Math.abs(e[4]) < 1e-7 &&
    Math.abs(e[5] - 1) < 1e-7 &&
    Math.abs(e[6]) < 1e-7 &&
    Math.abs(e[7]) < 1e-7 &&
    Math.abs(e[8]) < 1e-7 &&
    Math.abs(e[9]) < 1e-7 &&
    Math.abs(e[10] - 1) < 1e-7 &&
    Math.abs(e[11]) < 1e-7 &&
    Math.abs(e[12]) < 1e-7 &&
    Math.abs(e[13]) < 1e-7 &&
    Math.abs(e[14]) < 1e-7 &&
    Math.abs(e[15] - 1) < 1e-7
  );
}

/**
 * 静态视觉地表与多层道路空间索引：
 * - 为每个静态地表网格预计算紧致世界 AABB、逆矩阵与垂直向下局部射线参数；
 * - 为跨城稀疏网格（道路、桥梁、全城梯坎）离线光栅化 4m 世界 XZ 精确三角形占用位图（零漏判）；
 * - 热路径直调 MeshBVH.raycastFirst，避免每帧数千次矩阵求逆、数组与对象分配。
 */
export class GroundSurfaceSpatialIndex {
  private readonly entries: IndexedSurfaceEntry[] = [];
  private readonly roadEntries: IndexedSurfaceEntry[] = [];
  private terrainEntry: IndexedSurfaceEntry | null = null;
  private readonly occupancyGrid = new Uint16Array(GRID_DIM * GRID_DIM);
  private nextCellBitIndex = 0;

  private readonly tempLocalRay = new THREE.Ray();
  private readonly tempNormal = new THREE.Vector3();
  private readonly tempVertex = new THREE.Vector3();
  private readonly tempLayerHits: LayerHitSlot[] = [];

  public clear(): void {
    this.entries.length = 0;
    this.roadEntries.length = 0;
    this.terrainEntry = null;
    this.occupancyGrid.fill(0);
    this.nextCellBitIndex = 0;
  }

  public getEntryCount(): number {
    return this.entries.length;
  }

  /** 注册静态可步行或路面网格，自动确保 BVH 就绪并按跨度建立世界 AABB / 稀疏 XZ 占用位图 */
  public registerMesh(mesh: THREE.Mesh, options: RegisterGroundSurfaceOptions = {}): THREE.Matrix3 {
    mesh.updateMatrixWorld(true);
    if (!mesh.geometry.boundsTree) {
      mesh.geometry.computeBoundsTree();
    }
    const rawBvh = mesh.geometry.boundsTree;
    if (!rawBvh || !('raycastFirst' in rawBvh) || !('raycast' in rawBvh)) {
      throw new Error(`静态地表网格缺少有效 MeshBVH 射线索引: ${mesh.name}`);
    }
    const bvh = rawBvh as MeshBVH;

    const normalMatrix = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
    const isIdentity = isIdentityMat4(mesh.matrixWorld);
    const inverseMatrixWorld = new THREE.Matrix4();
    if (!isIdentity) {
      inverseMatrixWorld.copy(mesh.matrixWorld).invert();
    }

    let localDownX = 0;
    let localDownY = -1;
    let localDownZ = 0;
    let worldToLocalFarScale = 1;
    if (!isIdentity) {
      const inv = inverseMatrixWorld.elements;
      // 线性变换世界向下方向 (0, -1, 0) 至局部空间，其模长即为精确的世界->局部射线距离缩放系数
      const rx = -inv[4];
      const ry = -inv[5];
      const rz = -inv[6];
      const rawLen = Math.hypot(rx, ry, rz);
      if (!Number.isFinite(rawLen) || rawLen < 1e-8) {
        throw new Error(`静态地表网格矩阵奇异，无法建立垂直射线索引: ${mesh.name}`);
      }
      localDownX = rx / rawLen;
      localDownY = ry / rawLen;
      localDownZ = rz / rawLen;
      worldToLocalFarScale = rawLen;
    }

    const bounds = this.computeExactWorldBounds(mesh, isIdentity);
    const spanX = bounds.maxX - bounds.minX;
    const spanZ = bounds.maxZ - bounds.minZ;
    let cellBit = 0;
    if (
      !options.isTerrain &&
      (spanX > SPARSE_SPAN_THRESHOLD || spanZ > SPARSE_SPAN_THRESHOLD) &&
      this.nextCellBitIndex < MAX_CELL_BITS
    ) {
      cellBit = 1 << this.nextCellBitIndex;
      this.nextCellBitIndex += 1;
      this.rasterizeMeshFootprint(mesh, isIdentity, cellBit);
    }

    const entry: IndexedSurfaceEntry = {
      mesh,
      bvh,
      normalMatrix,
      inverseMatrixWorld,
      isIdentityMatrix: isIdentity,
      localDownX,
      localDownY,
      localDownZ,
      worldToLocalFarScale,
      minX: bounds.minX - AABB_PAD,
      maxX: bounds.maxX + AABB_PAD,
      minY: bounds.minY - AABB_PAD,
      maxY: bounds.maxY + AABB_PAD,
      minZ: bounds.minZ - AABB_PAD,
      maxZ: bounds.maxZ + AABB_PAD,
      cellBit,
      isRoadAsphalt: Boolean(options.isRoadAsphalt),
      isBridge: Boolean(options.isBridge),
    };

    this.entries.push(entry);
    if (options.isTerrain) {
      this.terrainEntry = entry;
    }
    if (options.isRoadAsphalt) {
      this.roadEntries.push(entry);
    }
    return normalMatrix;
  }

  /**
   * 联合采样全部已注册静态视觉地表顶面高程与法线；
   * 传入可选 out 缓冲时原地写入，热路径实现零堆对象分配。
   */
  public sampleGroundSurface(
    worldX: number,
    worldZ: number,
    refY?: number,
    out?: VisualGroundSurfaceSample,
  ): VisualGroundSurfaceSample | null {
    const entryCount = this.entries.length;
    if (entryCount === 0) {
      return null;
    }

    const rayTopY = refY !== undefined ? refY + 2.4 : 320;
    const rayFar = refY !== undefined ? 18 : 480;
    const rayBottomY = rayTopY - rayFar;

    let cellMask = 0xffff;
    if (worldX >= GRID_MIN && worldX < GRID_MAX && worldZ >= GRID_MIN && worldZ < GRID_MAX) {
      const ix = Math.floor((worldX - GRID_MIN) / GRID_CELL_SIZE);
      const iz = Math.floor((worldZ - GRID_MIN) / GRID_CELL_SIZE);
      cellMask = this.occupancyGrid[iz * GRID_DIM + ix];
    }

    let bestY = -Infinity;
    let bestNx = 0;
    let bestNy = 1;
    let bestNz = 0;
    let bestIsRoadAsphalt = false;
    let found = false;

    const localRay = this.tempLocalRay;

    for (let i = 0; i < entryCount; i += 1) {
      const entry = this.entries[i];
      if (
        worldX < entry.minX ||
        worldX > entry.maxX ||
        worldZ < entry.minZ ||
        worldZ > entry.maxZ ||
        entry.maxY < rayBottomY ||
        entry.minY > rayTopY
      ) {
        continue;
      }
      if (entry.cellBit !== 0 && (cellMask & entry.cellBit) === 0) {
        continue;
      }
      // 若当前已知最高命中已高于该网格世界顶高，数学上不可能再刷新最高面
      if (found && entry.maxY <= bestY) {
        continue;
      }

      const bvh = entry.bvh;

      if (entry.isIdentityMatrix) {
        localRay.origin.set(worldX, rayTopY, worldZ);
        localRay.direction.set(0, -1, 0);
      } else {
        const inv = entry.inverseMatrixWorld.elements;
        localRay.origin.set(
          inv[0] * worldX + inv[4] * rayTopY + inv[8] * worldZ + inv[12],
          inv[1] * worldX + inv[5] * rayTopY + inv[9] * worldZ + inv[13],
          inv[2] * worldX + inv[6] * rayTopY + inv[10] * worldZ + inv[14],
        );
        localRay.direction.set(entry.localDownX, entry.localDownY, entry.localDownZ);
      }

      const hit = bvh.raycastFirst(
        localRay,
        entry.mesh.material,
        0,
        rayFar * entry.worldToLocalFarScale,
      );
      if (!hit) {
        continue;
      }

      let hitY: number;
      if (entry.isIdentityMatrix) {
        hitY = hit.point.y;
      } else {
        const wm = entry.mesh.matrixWorld.elements;
        hitY =
          wm[1] * hit.point.x + wm[5] * hit.point.y + wm[9] * hit.point.z + wm[13];
      }

      if (hitY > bestY) {
        bestY = hitY;
        bestIsRoadAsphalt = entry.isRoadAsphalt;
        found = true;
        if (hit.face) {
          if (entry.isIdentityMatrix) {
            const fn = hit.face.normal;
            if (fn.y < 0) {
              bestNx = -fn.x;
              bestNy = -fn.y;
              bestNz = -fn.z;
            } else {
              bestNx = fn.x;
              bestNy = fn.y;
              bestNz = fn.z;
            }
          } else {
            this.tempNormal
              .copy(hit.face.normal)
              .applyMatrix3(entry.normalMatrix)
              .normalize();
            if (this.tempNormal.y < 0) {
              this.tempNormal.negate();
            }
            bestNx = this.tempNormal.x;
            bestNy = this.tempNormal.y;
            bestNz = this.tempNormal.z;
          }
        } else {
          bestNx = 0;
          bestNy = 1;
          bestNz = 0;
        }
      }
    }

    if (!found) {
      return null;
    }
    if (out) {
      out.y = bestY;
      out.normalX = bestNx;
      out.normalY = bestNy;
      out.normalZ = bestNz;
      out.isRoadAsphalt = bestIsRoadAsphalt;
      return out;
    }
    return {
      y: bestY,
      normalX: bestNx,
      normalY: bestNy,
      normalZ: bestNz,
      isRoadAsphalt: bestIsRoadAsphalt,
    };
  }

  /** 采样高精度视觉地形网格（Vis_Terrain_Yuzhong）精确高程 */
  public sampleTerrainY(worldX: number, worldZ: number): number | null {
    const entry = this.terrainEntry;
    if (!entry) {
      return null;
    }
    if (
      worldX < entry.minX ||
      worldX > entry.maxX ||
      worldZ < entry.minZ ||
      worldZ > entry.maxZ
    ) {
      return null;
    }
    const bvh = entry.bvh;
    const localRay = this.tempLocalRay;
    const rayTopY = 320;
    const rayFar = 520;
    if (entry.isIdentityMatrix) {
      localRay.origin.set(worldX, rayTopY, worldZ);
      localRay.direction.set(0, -1, 0);
    } else {
      const inv = entry.inverseMatrixWorld.elements;
      localRay.origin.set(
        inv[0] * worldX + inv[4] * rayTopY + inv[8] * worldZ + inv[12],
        inv[1] * worldX + inv[5] * rayTopY + inv[9] * worldZ + inv[13],
        inv[2] * worldX + inv[6] * rayTopY + inv[10] * worldZ + inv[14],
      );
      localRay.direction.set(entry.localDownX, entry.localDownY, entry.localDownZ);
    }
    const hit = bvh.raycastFirst(
      localRay,
      entry.mesh.material,
      0,
      rayFar * entry.worldToLocalFarScale,
    );
    if (!hit) {
      return null;
    }
    if (entry.isIdentityMatrix) {
      return hit.point.y;
    }
    const wm = entry.mesh.matrixWorld.elements;
    return wm[1] * hit.point.x + wm[5] * hit.point.y + wm[9] * hit.point.z + wm[13];
  }

  /** 按参考样条高程多层采样真实路面/桥面，供标线、车流构建期贴合与防浮沉校验 */
  public sampleRoadSurface(
    worldX: number,
    worldZ: number,
    refY: number,
  ): VisualRoadSurfaceSample | null {
    const roadCount = this.roadEntries.length;
    if (roadCount === 0) {
      return null;
    }

    const rayTopY = refY + 2.4;
    const rayFar = 4.8;
    const rayBottomY = rayTopY - rayFar;

    let cellMask = 0xffff;
    if (worldX >= GRID_MIN && worldX < GRID_MAX && worldZ >= GRID_MIN && worldZ < GRID_MAX) {
      const ix = Math.floor((worldX - GRID_MIN) / GRID_CELL_SIZE);
      const iz = Math.floor((worldZ - GRID_MIN) / GRID_CELL_SIZE);
      cellMask = this.occupancyGrid[iz * GRID_DIM + ix];
    }

    let hitCount = 0;
    let bestDiff = Infinity;
    const localRay = this.tempLocalRay;

    for (let i = 0; i < roadCount; i += 1) {
      const entry = this.roadEntries[i];
      if (
        worldX < entry.minX ||
        worldX > entry.maxX ||
        worldZ < entry.minZ ||
        worldZ > entry.maxZ ||
        entry.maxY < rayBottomY ||
        entry.minY > rayTopY
      ) {
        continue;
      }
      if (entry.cellBit !== 0 && (cellMask & entry.cellBit) === 0) {
        continue;
      }
      const bvh = entry.bvh;

      if (entry.isIdentityMatrix) {
        localRay.origin.set(worldX, rayTopY, worldZ);
        localRay.direction.set(0, -1, 0);
      } else {
        const inv = entry.inverseMatrixWorld.elements;
        localRay.origin.set(
          inv[0] * worldX + inv[4] * rayTopY + inv[8] * worldZ + inv[12],
          inv[1] * worldX + inv[5] * rayTopY + inv[9] * worldZ + inv[13],
          inv[2] * worldX + inv[6] * rayTopY + inv[10] * worldZ + inv[14],
        );
        localRay.direction.set(entry.localDownX, entry.localDownY, entry.localDownZ);
      }

      const hits = bvh.raycast(
        localRay,
        entry.mesh.material,
        0,
        rayFar * entry.worldToLocalFarScale,
      );
      const wm = entry.mesh.matrixWorld.elements;

      for (let h = 0; h < hits.length; h += 1) {
        const hit = hits[h];
        const hitY = entry.isIdentityMatrix
          ? hit.point.y
          : wm[1] * hit.point.x + wm[5] * hit.point.y + wm[9] * hit.point.z + wm[13];
        const diff = Math.abs(hitY - refY);
        if (diff > 1.8) {
          continue;
        }
        let nx = 0;
        let ny = 1;
        let nz = 0;
        if (hit.face) {
          if (entry.isIdentityMatrix) {
            const fn = hit.face.normal;
            if (fn.y < 0) {
              nx = -fn.x;
              ny = -fn.y;
              nz = -fn.z;
            } else {
              nx = fn.x;
              ny = fn.y;
              nz = fn.z;
            }
          } else {
            this.tempNormal
              .copy(hit.face.normal)
              .applyMatrix3(entry.normalMatrix)
              .normalize();
            if (this.tempNormal.y < 0) {
              this.tempNormal.negate();
            }
            nx = this.tempNormal.x;
            ny = this.tempNormal.y;
            nz = this.tempNormal.z;
          }
        }

        if (hitCount < this.tempLayerHits.length) {
          const slot = this.tempLayerHits[hitCount];
          slot.y = hitY;
          slot.nx = nx;
          slot.ny = ny;
          slot.nz = nz;
          slot.isBridge = entry.isBridge;
          slot.diff = diff;
        } else {
          this.tempLayerHits.push({
            y: hitY,
            nx,
            ny,
            nz,
            isBridge: entry.isBridge,
            diff,
          });
        }
        hitCount += 1;
        if (diff < bestDiff) {
          bestDiff = diff;
        }
      }
    }

    if (hitCount === 0) {
      return null;
    }

    let anchorY = 0;
    for (let i = 0; i < hitCount; i += 1) {
      if (this.tempLayerHits[i].diff === bestDiff) {
        anchorY = this.tempLayerHits[i].y;
        break;
      }
    }

    let bestY = -Infinity;
    let bestNx = 0;
    let bestNy = 1;
    let bestNz = 0;
    let bestIsBridge = false;
    let found = false;

    for (let i = 0; i < hitCount; i += 1) {
      const cand = this.tempLayerHits[i];
      if (Math.abs(cand.y - anchorY) <= 0.35 && cand.y > bestY) {
        bestY = cand.y;
        bestNx = cand.nx;
        bestNy = cand.ny;
        bestNz = cand.nz;
        bestIsBridge = cand.isBridge;
        found = true;
      }
    }
    if (!found) {
      return null;
    }

    let blockedByTerrain = false;
    const terr = this.terrainEntry;
    if (
      terr &&
      worldX >= terr.minX &&
      worldX <= terr.maxX &&
      worldZ >= terr.minZ &&
      worldZ <= terr.maxZ &&
      terr.maxY > bestY + 0.03
    ) {
      const terrTopY = bestY + 2.0;
      const terrFar = 3.0;
      if (terr.isIdentityMatrix) {
        localRay.origin.set(worldX, terrTopY, worldZ);
        localRay.direction.set(0, -1, 0);
      } else {
        const inv = terr.inverseMatrixWorld.elements;
        localRay.origin.set(
          inv[0] * worldX + inv[4] * terrTopY + inv[8] * worldZ + inv[12],
          inv[1] * worldX + inv[5] * terrTopY + inv[9] * worldZ + inv[13],
          inv[2] * worldX + inv[6] * terrTopY + inv[10] * worldZ + inv[14],
        );
        localRay.direction.set(terr.localDownX, terr.localDownY, terr.localDownZ);
      }
      const terrHits = terr.bvh.raycast(
        localRay,
        terr.mesh.material,
        0,
        terrFar * terr.worldToLocalFarScale,
      );
      const wm = terr.mesh.matrixWorld.elements;
      for (let t = 0; t < terrHits.length; t += 1) {
        const ty = terr.isIdentityMatrix
          ? terrHits[t].point.y
          : wm[1] * terrHits[t].point.x + wm[5] * terrHits[t].point.y + wm[9] * terrHits[t].point.z + wm[13];
        if (ty > bestY + 0.03) {
          blockedByTerrain = true;
          break;
        }
      }
    }

    return {
      y: bestY,
      normalX: bestNx,
      normalY: bestNy,
      normalZ: bestNz,
      isBridge: bestIsBridge,
      blockedByTerrain,
    };
  }

  private computeExactWorldBounds(
    mesh: THREE.Mesh,
    isIdentity: boolean,
  ): { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number } {
    const pos = mesh.geometry.getAttribute('position');
    if (!pos || pos.count === 0) {
      throw new Error(`静态地表网格缺少有效顶点属性: ${mesh.name}`);
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    if (isIdentity) {
      for (let i = 0; i < pos.count; i += 1) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    } else {
      const wm = mesh.matrixWorld;
      const v = this.tempVertex;
      for (let i = 0; i < pos.count; i += 1) {
        v.fromBufferAttribute(pos, i).applyMatrix4(wm);
        if (v.x < minX) minX = v.x;
        if (v.x > maxX) maxX = v.x;
        if (v.y < minY) minY = v.y;
        if (v.y > maxY) maxY = v.y;
        if (v.z < minZ) minZ = v.z;
        if (v.z > maxZ) maxZ = v.z;
      }
    }
    return { minX, maxX, minY, maxY, minZ, maxZ };
  }

  /** 将网格全部三角形的世界 XZ 投影保守光栅化至 4m 位图，确保粗筛数学上绝对零漏判 */
  private rasterizeMeshFootprint(mesh: THREE.Mesh, isIdentity: boolean, bit: number): void {
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) {
      return;
    }
    const idx = mesh.geometry.getIndex();
    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    const wm = mesh.matrixWorld;
    const v = this.tempVertex;

    for (let t = 0; t < triCount; t += 1) {
      const base = t * 3;
      let tMinX = Infinity;
      let tMaxX = -Infinity;
      let tMinZ = Infinity;
      let tMaxZ = -Infinity;

      for (let k = 0; k < 3; k += 1) {
        const vi = idx ? idx.getX(base + k) : base + k;
        let wx: number;
        let wz: number;
        if (isIdentity) {
          wx = pos.getX(vi);
          wz = pos.getZ(vi);
        } else {
          v.fromBufferAttribute(pos, vi).applyMatrix4(wm);
          wx = v.x;
          wz = v.z;
        }
        if (wx < tMinX) tMinX = wx;
        if (wx > tMaxX) tMaxX = wx;
        if (wz < tMinZ) tMinZ = wz;
        if (wz > tMaxZ) tMaxZ = wz;
      }

      if (tMaxX < GRID_MIN - CELL_TRI_PAD || tMinX > GRID_MAX + CELL_TRI_PAD) {
        continue;
      }
      if (tMaxZ < GRID_MIN - CELL_TRI_PAD || tMinZ > GRID_MAX + CELL_TRI_PAD) {
        continue;
      }

      const ix0 = Math.max(0, Math.floor((tMinX - CELL_TRI_PAD - GRID_MIN) / GRID_CELL_SIZE));
      const ix1 = Math.min(GRID_DIM - 1, Math.floor((tMaxX + CELL_TRI_PAD - GRID_MIN) / GRID_CELL_SIZE));
      const iz0 = Math.max(0, Math.floor((tMinZ - CELL_TRI_PAD - GRID_MIN) / GRID_CELL_SIZE));
      const iz1 = Math.min(GRID_DIM - 1, Math.floor((tMaxZ + CELL_TRI_PAD - GRID_MIN) / GRID_CELL_SIZE));

      for (let iz = iz0; iz <= iz1; iz += 1) {
        const rowOff = iz * GRID_DIM;
        for (let ix = ix0; ix <= ix1; ix += 1) {
          this.occupancyGrid[rowOff + ix] |= bit;
        }
      }
    }
  }
}
