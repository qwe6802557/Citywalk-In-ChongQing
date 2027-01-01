import * as THREE from 'three';

/** 静态实例视锥剔除器的只读统计快照 */
export interface StaticInstanceCullingStats {
  batchCount: number;
  totalInstances: number;
  visibleInstances: number;
  totalTriangles: number;
  visibleTriangles: number;
}

interface StaticInstancedBatch {
  mesh: THREE.InstancedMesh;
  totalCount: number;
  trianglesPerInstance: number;
  sourceMatrices: Float32Array;
  sourceColors: Float32Array | null;
  worldBounds: Float32Array;
  visibleIndices: Uint32Array;
  lastVisibleIndices: Uint32Array;
  lastVisibleCount: number;
}

/**
 * 面向静态、不直接投射阴影（或已有独立静态阴影代理）合批的 InstancedMesh 视锥剔除器：
 * - 注册时一次性缓存原始矩阵、实例颜色及变换后的世界包围球，保持原有合批数量不变
 * - 每帧按当前相机 projectionMatrix * matrixWorldInverse、coordinateSystem 与 reversedDepth 筛选
 * - 零逐帧堆分配，仅当可见实例集合变化时才紧排矩阵/颜色并上传 GPU，完整支持零可见后恢复
 */
export class StaticInstancedFrustumCuller {
  private readonly batches: StaticInstancedBatch[] = [];
  private readonly projScreenMatrix = new THREE.Matrix4();
  // 与 Three.js Matrix4.elements 同为 IEEE-754 double 精度，避免 Float32 截断导致静止相机缓存每帧失效
  private readonly lastProjScreenElements = new Float64Array(16);
  private lastCoordinateSystem: THREE.CoordinateSystem | null = null;
  private lastReversedDepth = false;
  private lastProjScreenValid = false;
  private readonly frustum = new THREE.Frustum();
  private readonly tmpMatrix = new THREE.Matrix4();
  private readonly tmpWorldMatrix = new THREE.Matrix4();
  private readonly tmpSphere = new THREE.Sphere();

  /** 注册一个不直接投射阴影的静态 InstancedMesh 合批 */
  public register(mesh: THREE.InstancedMesh, radiusPadding = 0.5): void {
    if (mesh.castShadow) {
      throw new Error(`静态视锥剔除器仅允许注册不投射阴影的合批网格: ${mesh.name || '(unnamed)'}`);
    }
    const totalCount = mesh.count;
    if (totalCount <= 0) {
      return;
    }

    mesh.updateMatrixWorld(true);
    const geometry = mesh.geometry;
    if (!geometry.boundingSphere) {
      geometry.computeBoundingSphere();
    }
    const localSphere = geometry.boundingSphere;
    if (!localSphere) {
      throw new Error(`无法为静态实例合批计算局部包围球: ${mesh.name || '(unnamed)'}`);
    }

    const posAttr = geometry.getAttribute('position');
    const triCount = geometry.index
      ? Math.floor(geometry.index.count / 3)
      : posAttr
        ? Math.floor(posAttr.count / 3)
        : 0;

    const srcMatArray = mesh.instanceMatrix.array as Float32Array;
    const sourceMatrices = new Float32Array(totalCount * 16);
    sourceMatrices.set(srcMatArray.subarray(0, totalCount * 16));

    let sourceColors: Float32Array | null = null;
    if (mesh.instanceColor) {
      const srcColArray = mesh.instanceColor.array as Float32Array;
      sourceColors = new Float32Array(totalCount * 3);
      sourceColors.set(srcColArray.subarray(0, totalCount * 3));
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }

    const worldBounds = new Float32Array(totalCount * 4);
    for (let i = 0; i < totalCount; i += 1) {
      this.tmpMatrix.fromArray(sourceMatrices, i * 16);
      this.tmpWorldMatrix.multiplyMatrices(mesh.matrixWorld, this.tmpMatrix);
      this.tmpSphere.copy(localSphere).applyMatrix4(this.tmpWorldMatrix);
      const bo = i * 4;
      const cx = this.tmpSphere.center.x;
      const cy = this.tmpSphere.center.y;
      const cz = this.tmpSphere.center.z;
      const radius = this.tmpSphere.radius + radiusPadding;
      if (
        !Number.isFinite(cx) ||
        !Number.isFinite(cy) ||
        !Number.isFinite(cz) ||
        !Number.isFinite(radius)
      ) {
        throw new Error(
          `静态实例合批包含非法非有限包围球 (${mesh.name || '(unnamed)'} #${i})`,
        );
      }
      worldBounds[bo] = cx;
      worldBounds[bo + 1] = cy;
      worldBounds[bo + 2] = cz;
      worldBounds[bo + 3] = radius;
    }

    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    this.batches.push({
      mesh,
      totalCount,
      trianglesPerInstance: triCount,
      sourceMatrices,
      sourceColors,
      worldBounds,
      visibleIndices: new Uint32Array(totalCount),
      lastVisibleIndices: new Uint32Array(totalCount),
      lastVisibleCount: -1,
    });
    this.lastProjScreenValid = false;
  }

  /** 按当前渲染相机最新矩阵执行实例级视锥剔除，仅在可见列表变化时紧排并标记上传 */
  public update(camera: THREE.Camera): void {
    if (this.batches.length === 0) {
      return;
    }

    this.projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const elems = this.projScreenMatrix.elements;
    const coordSys = camera.coordinateSystem;
    const revDepth = camera.reversedDepth;
    if (
      this.lastProjScreenValid &&
      coordSys === this.lastCoordinateSystem &&
      revDepth === this.lastReversedDepth
    ) {
      let matrixSame = true;
      for (let i = 0; i < 16; i += 1) {
        if (elems[i] !== this.lastProjScreenElements[i]) {
          matrixSame = false;
          break;
        }
      }
      if (matrixSame) {
        return;
      }
    }
    for (let i = 0; i < 16; i += 1) {
      this.lastProjScreenElements[i] = elems[i];
    }
    this.lastCoordinateSystem = coordSys;
    this.lastReversedDepth = revDepth;
    this.lastProjScreenValid = true;
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix, coordSys, revDepth);

    const planes = this.frustum.planes;
    const p0n = planes[0].normal;
    const p0c = planes[0].constant;
    const p1n = planes[1].normal;
    const p1c = planes[1].constant;
    const p2n = planes[2].normal;
    const p2c = planes[2].constant;
    const p3n = planes[3].normal;
    const p3c = planes[3].constant;
    const p4n = planes[4].normal;
    const p4c = planes[4].constant;
    const p5n = planes[5].normal;
    const p5c = planes[5].constant;

    for (let b = 0; b < this.batches.length; b += 1) {
      const batch = this.batches[b];
      const total = batch.totalCount;
      const bounds = batch.worldBounds;
      const visIdx = batch.visibleIndices;
      const lastVis = batch.lastVisibleIndices;
      const prevCount = batch.lastVisibleCount;

      let visCount = 0;
      let changed = prevCount < 0;

      for (let i = 0; i < total; i += 1) {
        const bo = i * 4;
        const cx = bounds[bo];
        const cy = bounds[bo + 1];
        const cz = bounds[bo + 2];
        const negR = -bounds[bo + 3];

        if (
          p0n.x * cx + p0n.y * cy + p0n.z * cz + p0c < negR ||
          p1n.x * cx + p1n.y * cy + p1n.z * cz + p1c < negR ||
          p2n.x * cx + p2n.y * cy + p2n.z * cz + p2c < negR ||
          p3n.x * cx + p3n.y * cy + p3n.z * cz + p3c < negR ||
          p4n.x * cx + p4n.y * cy + p4n.z * cz + p4c < negR ||
          p5n.x * cx + p5n.y * cy + p5n.z * cz + p5c < negR
        ) {
          continue;
        }

        if (!changed && (visCount >= prevCount || lastVis[visCount] !== i)) {
          changed = true;
        }
        visIdx[visCount] = i;
        visCount += 1;
      }

      if (!changed && visCount === prevCount) {
        continue;
      }

      batch.lastVisibleCount = visCount;

      if (visCount === 0) {
        batch.mesh.count = 0;
        batch.mesh.visible = false;
        continue;
      }

      const srcMat = batch.sourceMatrices;
      const dstMat = batch.mesh.instanceMatrix.array as Float32Array;
      const srcCol = batch.sourceColors;
      const dstCol = batch.mesh.instanceColor
        ? (batch.mesh.instanceColor.array as Float32Array)
        : null;

      for (let k = 0; k < visCount; k += 1) {
        const srcIndex = visIdx[k];
        lastVis[k] = srcIndex;

        const sm = srcIndex * 16;
        const dm = k * 16;
        for (let m = 0; m < 16; m += 1) {
          dstMat[dm + m] = srcMat[sm + m];
        }

        if (srcCol && dstCol) {
          const sc = srcIndex * 3;
          const dc = k * 3;
          dstCol[dc] = srcCol[sc];
          dstCol[dc + 1] = srcCol[sc + 1];
          dstCol[dc + 2] = srcCol[sc + 2];
        }
      }

      batch.mesh.count = visCount;
      batch.mesh.visible = true;
      batch.mesh.instanceMatrix.needsUpdate = true;
      if (batch.mesh.instanceColor) {
        batch.mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  /** 读取当前所有已注册静态合批的实例与三角形剔除统计 */
  public getStats(): StaticInstanceCullingStats {
    let totalInstances = 0;
    let visibleInstances = 0;
    let totalTriangles = 0;
    let visibleTriangles = 0;
    for (let i = 0; i < this.batches.length; i += 1) {
      const batch = this.batches[i];
      const vis = batch.lastVisibleCount >= 0 ? batch.lastVisibleCount : batch.totalCount;
      totalInstances += batch.totalCount;
      visibleInstances += vis;
      totalTriangles += batch.totalCount * batch.trianglesPerInstance;
      visibleTriangles += vis * batch.trianglesPerInstance;
    }
    return {
      batchCount: this.batches.length,
      totalInstances,
      visibleInstances,
      totalTriangles,
      visibleTriangles,
    };
  }

  public dispose(): void {
    this.batches.length = 0;
    this.lastProjScreenValid = false;
    this.lastCoordinateSystem = null;
    this.lastReversedDepth = false;
  }
}
