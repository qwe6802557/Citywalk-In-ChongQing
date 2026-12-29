import * as THREE from 'three';
import type { RadarRoadSegment } from '@/engine/minimap/RadarTypes';
import { getRoadHalfWidth } from '@/engine/world/props/RoadRetainingWallBuilder';

interface RibbonAccumulator {
  positions: number[];
  normals: number[];
  indices: number[];
}

/**
 * 基于渝中半岛真实 OSM 三维路网样条生成全城合批车道标线（双黄中线 + 白色虚线/路缘标线）
 * 全部道路标线合并为仅 2 次 Draw Call，彻底消除柏油路面「光板纯色丝带」感
 */
export class RoadMarkingsBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];

  /** 将道路标线网格生成并挂载到三维场景 */
  public build(scene: THREE.Scene, roads: RadarRoadSegment[]): void {
    const yellowAcc: RibbonAccumulator = { positions: [], normals: [], indices: [] };
    const whiteAcc: RibbonAccumulator = { positions: [], normals: [], indices: [] };

    const p0 = new THREE.Vector3();
    const p1 = new THREE.Vector3();
    const segDir = new THREE.Vector3();
    const rightVec = new THREE.Vector3();
    const upVec = new THREE.Vector3(0, 1, 0);

    const worldLimit = 892;

    for (const seg of roads) {
      if (seg.tier === 3 || seg.pts.length < 2) {
        continue;
      }

      const isQiansimen = seg.bridge && seg.name.includes('千厮门');
      const isMajor = seg.tier === 0;
      const isSecondary = seg.tier === 1;
      const halfW = getRoadHalfWidth(seg);
      const isNarrowOneway = Boolean(seg.oneway && (seg.bridge || halfW <= 4.3));
      let distAcc = 0;

      for (let i = 0; i < seg.pts.length - 1; i += 1) {
        const a = seg.pts[i];
        const b = seg.pts[i + 1];
        // 严格过滤越出地形区块边界的外延路段，杜绝远景水面悬空标线
        if (
          Math.abs(a[0]) > worldLimit ||
          Math.abs(a[2]) > worldLimit ||
          Math.abs(b[0]) > worldLimit ||
          Math.abs(b[2]) > worldLimit
        ) {
          continue;
        }
        p0.set(a[0], a[1] + 0.085, a[2]);
        p1.set(b[0], b[1] + 0.085, b[2]);

        segDir.subVectors(p1, p0);
        const segLen = segDir.length();
        if (segLen < 0.8) {
          continue;
        }
        segDir.divideScalar(segLen);
        rightVec.crossVectors(segDir, upVec);
        if (rightVec.lengthSq() < 1e-4) {
          continue;
        }
        rightVec.normalize();

        if (isQiansimen) {
          // 千厮门单向双幅公轨桥面：按实际桥宽内收绘制左侧单黄边线、居中白虚线与右侧白边线
          const edgeOff = Math.max(2.6, halfW - 0.82);
          this.appendQuad(yellowAcc, p0, p1, rightVec, -edgeOff, 0.11);
          this.appendQuad(whiteAcc, p0, p1, rightVec, edgeOff, 0.11);
          this.appendDashedLine(whiteAcc, p0, segDir, segLen, rightVec, 0, 0.11, 4.4, 5.6, distAcc);
        } else if (isNarrowOneway && (isMajor || isSecondary)) {
          // 单向双幅高架与单向匝道严禁绘制双向双黄线，严格按真实半宽内收双侧白边线与居中白虚线
          const edgeOff = Math.max(1.65, halfW - 0.68);
          this.appendQuad(whiteAcc, p0, p1, rightVec, -edgeOff, 0.1);
          this.appendQuad(whiteAcc, p0, p1, rightVec, edgeOff, 0.1);
          if (halfW >= 2.65) {
            this.appendDashedLine(whiteAcc, p0, segDir, segLen, rightVec, 0, 0.1, 3.8, 5.0, distAcc);
          }
        } else if (isMajor) {
          // 双向主干道：双黄中线 + 车道虚线 + 内收安全白边线
          this.appendQuad(yellowAcc, p0, p1, rightVec, -0.14, 0.09);
          this.appendQuad(yellowAcc, p0, p1, rightVec, 0.14, 0.09);

          const edgeOff = Math.min(seg.bridge ? 4.65 : 4.25, Math.max(2.6, halfW - 0.78));
          const laneOff = Math.min(2.15, edgeOff * 0.5);
          this.appendQuad(whiteAcc, p0, p1, rightVec, -edgeOff, 0.11);
          this.appendQuad(whiteAcc, p0, p1, rightVec, edgeOff, 0.11);

          this.appendDashedLine(whiteAcc, p0, segDir, segLen, rightVec, -laneOff, 0.11, 4.2, 5.4, distAcc);
          this.appendDashedLine(whiteAcc, p0, segDir, segLen, rightVec, laneOff, 0.11, 4.2, 5.4, distAcc);
        } else if (isSecondary) {
          // 双向次干道与宽匝道：居中白虚线 + 贴合真实宽度的双侧白边线（杜绝悬出护栏）
          const edgeOff = Math.min(seg.bridge ? 2.85 : 3.2, Math.max(1.8, halfW - 0.7));
          this.appendQuad(whiteAcc, p0, p1, rightVec, -edgeOff, 0.1);
          this.appendQuad(whiteAcc, p0, p1, rightVec, edgeOff, 0.1);
          this.appendDashedLine(whiteAcc, p0, segDir, segLen, rightVec, 0, 0.11, 3.6, 4.8, distAcc);
        }

        distAcc += segLen;
      }
    }

    const yellowMesh = this.createBatchMesh(yellowAcc, '#d89b28');
    const whiteMesh = this.createBatchMesh(whiteAcc, '#d5dce4');

    if (yellowMesh) {
      this.root.add(yellowMesh);
    }
    if (whiteMesh) {
      this.root.add(whiteMesh);
    }
    scene.add(this.root);
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  private appendDashedLine(
    acc: RibbonAccumulator,
    start: THREE.Vector3,
    dir: THREE.Vector3,
    segLen: number,
    right: THREE.Vector3,
    lateralOffset: number,
    width: number,
    dashLen: number,
    gapLen: number,
    startDist: number,
  ): void {
    const cycle = dashLen + gapLen;
    const firstIdx = Math.floor(startDist / cycle);
    const lastIdx = Math.floor((startDist + segLen) / cycle);
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();

    for (let k = firstIdx; k <= lastIdx; k += 1) {
      const dashStart = Math.max(0, k * cycle - startDist);
      const dashEnd = Math.min(segLen, k * cycle + dashLen - startDist);
      if (dashEnd - dashStart > 0.35) {
        a.copy(start).addScaledVector(dir, dashStart);
        b.copy(start).addScaledVector(dir, dashEnd);
        this.appendQuad(acc, a, b, right, lateralOffset, width);
      }
    }
  }

  private appendQuad(
    acc: RibbonAccumulator,
    a: THREE.Vector3,
    b: THREE.Vector3,
    right: THREE.Vector3,
    lateralOffset: number,
    width: number,
  ): void {
    const halfW = width * 0.5;
    const offL = lateralOffset - halfW;
    const offR = lateralOffset + halfW;
    const baseIdx = acc.positions.length / 3;

    acc.positions.push(
      a.x + right.x * offL, a.y, a.z + right.z * offL,
      a.x + right.x * offR, a.y, a.z + right.z * offR,
      b.x + right.x * offR, b.y, b.z + right.z * offR,
      b.x + right.x * offL, b.y, b.z + right.z * offL,
    );
    acc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    acc.indices.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);
  }

  private createBatchMesh(acc: RibbonAccumulator, hexColor: string): THREE.Mesh | null {
    if (acc.indices.length === 0) {
      return null;
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(acc.normals, 3));
    geom.setIndex(acc.indices);

    const mat = new THREE.MeshStandardMaterial({
      color: hexColor,
      roughness: 0.72,
      metalness: 0.04,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.disposables.push(geom, mat);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    return mesh;
  }
}
