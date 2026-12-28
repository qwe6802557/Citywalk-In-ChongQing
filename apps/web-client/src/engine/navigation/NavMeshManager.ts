import { init as initRecast, NavMeshQuery, type NavMesh } from '@recast-navigation/core';
import { threeToSoloNavMesh } from '@recast-navigation/three';
import * as THREE from 'three';

/**
 * 面向重庆多层重叠道路、高架匝道与石阶步道的 Recast WASM 三维立体寻路管理器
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

  /** 从可通行静态网格列表烘焙支持垂直分层的三维导航网格 */
  public buildFromWalkableMeshes(meshes: THREE.Mesh[]): boolean {
    if (!this.initialized || meshes.length === 0) {
      return false;
    }

    this.disposeNavMesh();

    const result = threeToSoloNavMesh(meshes, {
      cs: 0.35,
      ch: 0.2,
      walkableSlopeAngle: 48,
      walkableHeight: 10,
      walkableClimb: 2,
      walkableRadius: 2,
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
