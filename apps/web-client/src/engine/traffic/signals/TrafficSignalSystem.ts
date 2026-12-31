import * as THREE from 'three';
import type {
  RadarBuildingFootprint,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';
import {
  bindLanesToIntersections,
  detectSignalIntersections,
  type LaneStopLine,
  type SignalAxisGroup,
  type SignalIntersection,
  type SignalPolePlacement,
  type SignalVisualGroundSample,
  type TrafficLaneDescriptor,
} from '@/engine/traffic/signals/IntersectionDetector';
import { buildTrafficSignalGeometries } from '@/engine/traffic/signals/TrafficSignalGeometries';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import type { LightingPreset } from '@/game/types';

/** 单轴组实时信号灯色态 */
export type SignalColorState = 'green' | 'amber' | 'red';

/** 暴露给 AI 车流与 NPC 行人的只读红绿灯相位查询契约 */
export interface TrafficSignalQuery {
  /** 返回当前车道前方最近红/黄灯停止线的剩余距离（米）；绿灯或无停止线返回 Infinity */
  getStopDistanceForLane(laneId: number, currentS: number): number;
  /** 判断行人处于指定坐标及过街方向时是否应当驻足等红灯 */
  shouldPedestrianWait(x: number, y: number, z: number, dirX: number, dirZ: number): boolean;
}

/**
 * 渝中半岛智能交通信号灯系统（固定 5 次 Draw Call 合批渲染）
 * - 基于主次干道拓扑自动识别 18–22 处平面交叉口并布设 L 型悬臂信号灯
 * - 执行四相位全红清空绿波时序，驱动 AI 出租车/车流红灯平顺排队制动与 NPC 行人过街等待
 */
export class TrafficSignalSystem implements TrafficSignalQuery {
  private intersections: SignalIntersection[] = [];
  private poles: SignalPolePlacement[] = [];
  private laneStopLines = new Map<number, LaneStopLine[]>();
  private intersectionPhaseCache: Array<{ a: SignalColorState; b: SignalColorState }> = [];

  private poleMesh: THREE.InstancedMesh | null = null;
  private housingMesh: THREE.InstancedMesh | null = null;
  private redLensMesh: THREE.InstancedMesh | null = null;
  private amberLensMesh: THREE.InstancedMesh | null = null;
  private greenLensMesh: THREE.InstancedMesh | null = null;
  private shadowProxyMesh: THREE.Mesh | null = null;

  private redMat: THREE.MeshStandardMaterial | null = null;
  private amberMat: THREE.MeshStandardMaterial | null = null;
  private greenMat: THREE.MeshStandardMaterial | null = null;

  private poleMatrices: THREE.Matrix4[] = [];
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private elapsedSec = 0;

  private static readonly A_GREEN = 16.0;
  private static readonly A_AMBER = 3.0;
  private static readonly ALL_RED_1 = 1.5;
  private static readonly B_GREEN = 13.0;
  private static readonly B_AMBER = 3.0;
  private static readonly ALL_RED_2 = 1.5;
  private static readonly CYCLE_SEC =
    TrafficSignalSystem.A_GREEN +
    TrafficSignalSystem.A_AMBER +
    TrafficSignalSystem.ALL_RED_1 +
    TrafficSignalSystem.B_GREEN +
    TrafficSignalSystem.B_AMBER +
    TrafficSignalSystem.ALL_RED_2;

  public build(
    scene: THREE.Scene,
    roads: RadarRoadSegment[],
    lanes: readonly TrafficLaneDescriptor[],
    viewpoints: LandmarkViewpoint[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    waterY: number,
    initialPreset: LightingPreset,
    buildings: readonly RadarBuildingFootprint[] = [],
    sampleVisualGround: ((worldX: number, worldZ: number, refY?: number) => SignalVisualGroundSample | null) | null = null,
  ): void {
    this.intersections = detectSignalIntersections(
      roads,
      viewpoints,
      sampleTerrainY,
      waterY,
      buildings,
      sampleVisualGround,
    );
    this.laneStopLines = bindLanesToIntersections(lanes, this.intersections);
    this.poles = [];
    this.intersectionPhaseCache = this.intersections.map(() => ({ a: 'green', b: 'red' }));

    for (const inter of this.intersections) {
      for (const p of inter.poles) {
        this.poles.push(p);
      }
    }

    if (this.poles.length === 0) {
      return;
    }

    const geos = buildTrafficSignalGeometries();
    const count = this.poles.length;

    const poleMat = new THREE.MeshStandardMaterial({
      color: '#475569',
      roughness: 0.42,
      metalness: 0.72,
    });
    const housingMat = new THREE.MeshStandardMaterial({
      color: '#141820',
      roughness: 0.58,
      metalness: 0.25,
    });
    this.redMat = new THREE.MeshStandardMaterial({
      color: '#ff2b3a',
      emissive: '#ff1f2d',
      emissiveIntensity: 2.2,
      roughness: 0.2,
    });
    this.amberMat = new THREE.MeshStandardMaterial({
      color: '#ffb703',
      emissive: '#ff9e00',
      emissiveIntensity: 2.0,
      roughness: 0.2,
    });
    this.greenMat = new THREE.MeshStandardMaterial({
      color: '#10f58d',
      emissive: '#08df7c',
      emissiveIntensity: 2.1,
      roughness: 0.2,
    });

    this.poleMesh = new THREE.InstancedMesh(geos.pole, poleMat, count);
    this.housingMesh = new THREE.InstancedMesh(geos.housing, housingMat, count);
    this.redLensMesh = new THREE.InstancedMesh(geos.lensRed, this.redMat, count);
    this.amberLensMesh = new THREE.InstancedMesh(geos.lensAmber, this.amberMat, count);
    this.greenLensMesh = new THREE.InstancedMesh(geos.lensGreen, this.greenMat, count);

    const allMeshes = [
      this.poleMesh,
      this.housingMesh,
      this.redLensMesh,
      this.amberLensMesh,
      this.greenLensMesh,
    ];
    for (const mesh of allMeshes) {
      mesh.frustumCulled = false;
    }
    this.poleMesh.castShadow = false;
    this.poleMesh.receiveShadow = true;
    this.housingMesh.castShadow = false;

    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3(1, 1, 1);
    const yAxis = new THREE.Vector3(0, 1, 0);

    this.poleMatrices = [];
    for (let i = 0; i < count; i += 1) {
      const p = this.poles[i];
      pos.set(p.x, p.y, p.z);
      quat.setFromAxisAngle(yAxis, p.yaw);
      const mat = new THREE.Matrix4().compose(pos, quat, scale);
      this.poleMatrices.push(mat);
      this.poleMesh.setMatrixAt(i, mat);
      this.housingMesh.setMatrixAt(i, mat);
    }

    this.poleMesh.instanceMatrix.needsUpdate = true;
    this.housingMesh.instanceMatrix.needsUpdate = true;
    this.poleMesh.computeBoundingSphere();
    this.housingMesh.computeBoundingSphere();

    this.applyLightingPreset(initialPreset);
    this.update(0, true);

    scene.add(
      this.poleMesh,
      this.housingMesh,
      this.redLensMesh,
      this.amberLensMesh,
      this.greenLensMesh,
    );
    this.buildSignalShadowProxy(scene);

    this.disposables.push(
      geos.pole,
      geos.housing,
      geos.lensRed,
      geos.lensAmber,
      geos.lensGreen,
      poleMat,
      housingMat,
      this.redMat,
      this.amberMat,
      this.greenMat,
    );
  }

  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    if (this.redMat) {
      this.redMat.emissiveIntensity = isDusk ? 2.4 : 1.55;
    }
    if (this.amberMat) {
      this.amberMat.emissiveIntensity = isDusk ? 2.2 : 1.45;
    }
    if (this.greenMat) {
      this.greenMat.emissiveIntensity = isDusk ? 2.3 : 1.5;
    }
  }

  public update(dt: number, forceRefresh = false): void {
    if (this.intersections.length === 0) {
      return;
    }
    this.elapsedSec += dt;

    let anyPhaseChanged = forceRefresh;
    for (let i = 0; i < this.intersections.length; i += 1) {
      const inter = this.intersections[i];
      const nextA = this.evaluatePhase(this.elapsedSec + inter.phaseOffsetSec, 'A');
      const nextB = this.evaluatePhase(this.elapsedSec + inter.phaseOffsetSec, 'B');
      const cache = this.intersectionPhaseCache[i];
      if (cache.a !== nextA || cache.b !== nextB) {
        cache.a = nextA;
        cache.b = nextB;
        anyPhaseChanged = true;
      }
    }

    if (!anyPhaseChanged || !this.redLensMesh || !this.amberLensMesh || !this.greenLensMesh) {
      return;
    }

    for (let i = 0; i < this.poles.length; i += 1) {
      const p = this.poles[i];
      const state = this.intersectionPhaseCache[p.intersectionId];
      const color = p.axisGroup === 'A' ? state.a : state.b;
      const m = this.poleMatrices[i];

      this.redLensMesh.setMatrixAt(i, color === 'red' ? m : this.zeroMatrix);
      this.amberLensMesh.setMatrixAt(i, color === 'amber' ? m : this.zeroMatrix);
      this.greenLensMesh.setMatrixAt(i, color === 'green' ? m : this.zeroMatrix);
    }

    this.redLensMesh.instanceMatrix.needsUpdate = true;
    this.amberLensMesh.instanceMatrix.needsUpdate = true;
    this.greenLensMesh.instanceMatrix.needsUpdate = true;
  }

  public getStopDistanceForLane(laneId: number, currentS: number): number {
    const stops = this.laneStopLines.get(laneId);
    if (!stops) {
      return Infinity;
    }
    for (let i = 0; i < stops.length; i += 1) {
      const st = stops[i];
      const remain = st.stopS - currentS;
      if (remain < 0.65) {
        continue;
      }
      if (remain > 30) {
        break;
      }
      const cache = this.intersectionPhaseCache[st.intersectionId];
      const color = st.axisGroup === 'A' ? cache.a : cache.b;
      if (color === 'red' || (color === 'amber' && remain > 6.5)) {
        return remain;
      }
    }
    return Infinity;
  }

  public shouldPedestrianWait(
    x: number,
    y: number,
    z: number,
    dirX: number,
    dirZ: number,
  ): boolean {
    if (this.intersections.length === 0) {
      return false;
    }
    for (let i = 0; i < this.intersections.length; i += 1) {
      const inter = this.intersections[i];
      if (Math.abs(y - inter.y) > 4.0) {
        continue;
      }
      const dx = inter.x - x;
      const dz = inter.z - z;
      const distSq = dx * dx + dz * dz;
      // 仅当行人位于路口边缘斑马线候等环（7.5m ~ 13.5m）且正朝路口内部迈进时受红灯约束
      if (distSq < 7.5 * 7.5 || distSq > 13.5 * 13.5) {
        continue;
      }
      if (dx * dirX + dz * dirZ <= 0.25) {
        continue;
      }
      const heading = Math.atan2(dirZ, dirX);
      let normHeading = heading % Math.PI;
      if (normHeading < 0) normHeading += Math.PI;
      const rawDiff = Math.abs(normHeading - inter.primaryAngle);
      const acute = Math.min(rawDiff, Math.PI - rawDiff);
      const axisGroup: SignalAxisGroup = acute <= Math.PI * 0.25 ? 'A' : 'B';
      const state = this.intersectionPhaseCache[i];
      const color = axisGroup === 'A' ? state.a : state.b;
      if (color !== 'green') {
        return true;
      }
    }
    return false;
  }

  public getIntersectionCount(): number {
    return this.intersections.length;
  }

  public getIntersections(): readonly SignalIntersection[] {
    return this.intersections;
  }

  public getPolePlacements(): readonly SignalPolePlacement[] {
    return this.poles;
  }

  public dispose(): void {
    this.shadowProxyMesh?.removeFromParent();
    this.shadowProxyMesh = null;
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  /** 将全城 L 型悬臂交通信号灯杆与灯箱烘焙为单次 Draw Call 静态仅阴影网格，补齐 WebGPU 方向影 */
  private buildSignalShadowProxy(scene: THREE.Scene): void {
    if (this.poles.length === 0) {
      return;
    }
    const mast = new THREE.CylinderGeometry(0.10, 0.15, 6.2, 6, 1);
    mast.translate(0, 3.0, 0);
    const arm = new THREE.BoxGeometry(3.65, 0.15, 0.15);
    arm.translate(-1.8, 5.58, 0);
    const box = new THREE.BoxGeometry(1.42, 0.52, 0.30);
    box.translate(-2.45, 5.58, 0.12);
    const tpls = [mast, arm, box];

    let totalVerts = 0;
    let totalIndices = 0;
    for (const g of tpls) {
      totalVerts += g.getAttribute('position').count * this.poles.length;
      totalIndices += (g.index ? g.index.count : g.getAttribute('position').count) * this.poles.length;
    }

    const positions = new Float32Array(totalVerts * 3);
    const indices = new Uint32Array(totalIndices);
    let vCursor = 0;
    let iCursor = 0;

    for (let i = 0; i < this.poles.length; i += 1) {
      const p = this.poles[i];
      const c = Math.cos(p.yaw);
      const s = Math.sin(p.yaw);
      for (let k = 0; k < tpls.length; k += 1) {
        const tpl = tpls[k];
        const srcPos = tpl.getAttribute('position');
        const baseV = vCursor;
        for (let v = 0; v < srcPos.count; v += 1) {
          const lx = srcPos.getX(v);
          const ly = srcPos.getY(v);
          const lz = srcPos.getZ(v);
          positions[vCursor * 3] = p.x + lx * c + lz * s;
          positions[vCursor * 3 + 1] = p.y + ly;
          positions[vCursor * 3 + 2] = p.z - lx * s + lz * c;
          vCursor += 1;
        }
        if (tpl.index) {
          for (let ii = 0; ii < tpl.index.count; ii += 1) {
            indices[iCursor] = baseV + tpl.index.getX(ii);
            iCursor += 1;
          }
        } else {
          for (let ii = 0; ii < srcPos.count; ii += 1) {
            indices[iCursor] = baseV + ii;
            iCursor += 1;
          }
        }
      }
    }
    for (const g of tpls) {
      g.dispose();
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(totalVerts * 2), 2));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    const mat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      shadowSide: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'Traffic_Signal_ShadowProxy';
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    scene.add(mesh);
    this.shadowProxyMesh = mesh;
    this.disposables.push(geo, mat);
  }

  private evaluatePhase(cycleTime: number, group: SignalAxisGroup): SignalColorState {
    const t =
      ((cycleTime % TrafficSignalSystem.CYCLE_SEC) + TrafficSignalSystem.CYCLE_SEC) %
      TrafficSignalSystem.CYCLE_SEC;
    const tAGreen = TrafficSignalSystem.A_GREEN;
    const tAAmber = tAGreen + TrafficSignalSystem.A_AMBER;
    const tAllRed1 = tAAmber + TrafficSignalSystem.ALL_RED_1;
    const tBGreen = tAllRed1 + TrafficSignalSystem.B_GREEN;
    const tBAmber = tBGreen + TrafficSignalSystem.B_AMBER;

    if (group === 'A') {
      if (t < tAGreen) return 'green';
      if (t < tAAmber) return 'amber';
      return 'red';
    }
    if (t >= tAllRed1 && t < tBGreen) return 'green';
    if (t >= tBGreen && t < tBAmber) return 'amber';
    return 'red';
  }
}
