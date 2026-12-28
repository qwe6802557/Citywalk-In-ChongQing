import { init as initRecast, NavMeshQuery, type NavMesh } from '@recast-navigation/core';
import {
  generateTiledNavMesh,
  mergePositionsAndIndices,
} from '@recast-navigation/generators';
import * as THREE from 'three';

/**
 * 面向重庆多层重叠道路、高架匝道与石阶步道的 Recast WASM 分块三维立体寻路管理器
 */
export class NavMeshManager {
  private initialized = false;
  private navMesh: NavMesh | null = null;
  private navQuery: NavMeshQuery | null = null;

  public async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await initRecast();
    this.initialized = true;
  }

  /** 提取经 Meshopt 反量化后的世界空间三角网格并分块烘焙大尺度三维导航网格 */
  public buildFromWalkableMeshes(meshes: THREE.Mesh[]): boolean {
    if (!this.initialized || meshes.length === 0) {
      return false;
    }

    this.disposeNavMesh();

    const parts: Array<{ positions: Float32Array; indices: Uint32Array }> = [];
    const tempVec = new THREE.Vector3();

    for (const mesh of meshes) {
      const posAttr = mesh.geometry.getAttribute('position');
      if (!posAttr || posAttr.itemSize !== 3) {
        continue;
      }

      mesh.updateMatrixWorld(true);
      const positions = new Float32Array(posAttr.count * 3);
      // 通过 fromBufferAttribute 触发归一化 Int16 反量化，避免直接读取原始整型数组造成坐标放大 32767 倍
      for (let i = 0; i < posAttr.count; i += 1) {
        tempVec.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
        positions[i * 3] = tempVec.x;
        positions[i * 3 + 1] = tempVec.y;
        positions[i * 3 + 2] = tempVec.z;
      }

      let indices: Uint32Array;
      if (mesh.geometry.index) {
        indices = new Uint32Array(mesh.geometry.index.array);
      } else {
        indices = new Uint32Array(posAttr.count);
        for (let i = 0; i < posAttr.count; i += 1) {
          indices[i] = i;
        }
      }
      parts.push({ positions, indices });
    }

    if (parts.length === 0) {
      return false;
    }

    const [mergedPositions, mergedIndices] = mergePositionsAndIndices(parts);
    const result = generateTiledNavMesh(mergedPositions, mergedIndices, {
      cs: 1.5,
      ch: 0.4,
      tileSize: 64,
      walkableSlopeAngle: 50,
      walkableHeight: 5,
      walkableClimb: 2,
      walkableRadius: 1,
    });

    if (!result.success || !result.navMesh) {
      return false;
    }

    this.navMesh = result.navMesh;
    this.navQuery = new NavMeshQuery(this.navMesh);
    return true;
  }

  /** 查询三维空间中两点间的立体表面折线路径 */
  public findPath(start: THREE.Vector3, end: THREE.Vector3): THREE.Vector3[] {
    if (!this.navQuery) {
      return [];
    }
    const pathResult = this.navQuery.computePath(
      { x: start.x, y: start.y, z: start.z },
      { x: end.x, y: end.y, z: end.z },
    );
    if (!pathResult.success) {
      return [];
    }
    return pathResult.path.map((pt) => new THREE.Vector3(pt.x, pt.y, pt.z));
  }

  public dispose(): void {
    this.disposeNavMesh();
  }

  private disposeNavMesh(): void {
    if (this.navQuery) {
      this.navQuery.destroy();
      this.navQuery = null;
    }
    if (this.navMesh) {
      this.navMesh.destroy();
      this.navMesh = null;
    }
  }
}
