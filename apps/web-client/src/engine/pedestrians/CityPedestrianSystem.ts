import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import type { RadarPackData } from '@/engine/minimap/RadarTypes';
import { NearSkeletalNpcPool } from '@/engine/pedestrians/NearSkeletalNpcPool';
import {
  buildArticulatedPedestrianGeometries,
  NPC_HAIR_PALETTE,
  NPC_JACKET_PALETTE,
  NPC_PANTS_PALETTE,
} from '@/engine/pedestrians/PedestrianGeometries';
import {
  buildPedestrianWalkGraph,
  type PedestrianPath,
} from '@/engine/pedestrians/PedestrianGraphBuilder';
import type { TrafficSignalQuery } from '@/engine/traffic/signals/TrafficSignalSystem';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';

interface PedestrianAgent {
  id: number;
  pathId: number;
  s: number;
  speedMs: number;
  baseWalkSpeedMs: number;
  pauseTimerSec: number;
  gaitPhase: number;
  heightScale: number;
  jacketColorIndex: number;
  pantsColorIndex: number;
  hairColorIndex: number;
  lateralOffset: number;
  position: THREE.Vector3;
  forward: THREE.Vector3;
  yaw: number;
}

/**
 * 重庆山城 NPC 行人混合 LOD 仿真与渲染系统（方案 B）
 * - 近距（< 34m，滞回至 41m，上限 10 人）：由 Blender 5.3 烘焙的 17 骨动捕蒙皮池无感接管，近看步态细腻自然
 * - 中远距（其余 ~100 人）：固定 6 次 Draw Call 分体关节 InstancedMesh 实时摆臂迈腿，全城稳保 60+ FPS
 * - 内置商圈观景驻足、路口红灯等候、玩家礼让侧步与车辆逼近敏捷闪避
 */
export class CityPedestrianSystem {
  private paths: PedestrianPath[] = [];
  private hotspotPathIds: number[] = [];
  private readonly agents: PedestrianAgent[] = [];
  private readonly skeletalPool = new NearSkeletalNpcPool();
  private signalQuery: TrafficSignalQuery | null = null;

  private torsoMesh: THREE.InstancedMesh | null = null;
  private headMesh: THREE.InstancedMesh | null = null;
  private armLeftMesh: THREE.InstancedMesh | null = null;
  private armRightMesh: THREE.InstancedMesh | null = null;
  private legLeftMesh: THREE.InstancedMesh | null = null;
  private legRightMesh: THREE.InstancedMesh | null = null;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private readonly nearCandidates: Array<{ id: number; distSq: number }> = [];
  private readonly nearSelectedSet = new Set<number>();

  private readonly tempPos = new THREE.Vector3();
  private readonly tempFwd = new THREE.Vector3();
  private readonly tempDiff = new THREE.Vector3();
  private readonly tempPartPos = new THREE.Vector3();
  private readonly tempScale = new THREE.Vector3();
  private readonly baseQuat = new THREE.Quaternion();
  private readonly swingQuat = new THREE.Quaternion();
  private readonly partQuat = new THREE.Quaternion();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);
  private readonly xAxis = new THREE.Vector3(1, 0, 0);
  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  private static readonly TOTAL_PEDESTRIANS = 110;
  private static readonly NEAR_ENTER_RADIUS = 34;
  private static readonly NEAR_EXIT_RADIUS = 41;
  private static readonly RECYCLE_MAX_RADIUS = 290;

  public async initialize(
    scene: THREE.Scene,
    pack: RadarPackData,
    viewpoints: LandmarkViewpoint[],
    sampleTerrainY: (worldX: number, worldZ: number) => number,
    assetLoader: AssetLoader,
    signalQuery: TrafficSignalQuery | null,
  ): Promise<void> {
    this.signalQuery = signalQuery;
    this.paths = buildPedestrianWalkGraph(pack, viewpoints, sampleTerrainY);
    this.hotspotPathIds = this.paths.filter((p) => p.isHotspot).map((p) => p.id);
    if (this.paths.length === 0) {
      return;
    }

    await this.skeletalPool.load(scene, assetLoader);
    this.createInstancedCrowdBatches(scene);
    this.spawnPedestrians();
    this.updateInstancedMatrices();
  }

  public update(params: {
    dt: number;
    focusPos: THREE.Vector3;
    playerPos: THREE.Vector3;
    vehiclePos: THREE.Vector3;
    vehicleForward: THREE.Vector3;
    vehicleSpeedKmh: number;
  }): void {
    if (this.agents.length === 0) {
      return;
    }

    const { dt, focusPos, playerPos, vehiclePos, vehicleForward, vehicleSpeedKmh } = params;
    const safeDt = Math.min(0.05, Math.max(0.001, dt));
    const maxRadiusSq =
      CityPedestrianSystem.RECYCLE_MAX_RADIUS * CityPedestrianSystem.RECYCLE_MAX_RADIUS;
    const enterR2 = CityPedestrianSystem.NEAR_ENTER_RADIUS * CityPedestrianSystem.NEAR_ENTER_RADIUS;
    const exitR2 = CityPedestrianSystem.NEAR_EXIT_RADIUS * CityPedestrianSystem.NEAR_EXIT_RADIUS;

    this.nearCandidates.length = 0;

    for (let i = 0; i < this.agents.length; i += 1) {
      const ag = this.agents[i];
      const path = this.paths[ag.pathId];

      // 超过 290m 的非广场常驻行人悄然回流至玩家周边视野外人行道，前 16 名常驻核心地标广场保证瞬移即见人气
      const distFocusSq = ag.position.distanceToSquared(focusPos);
      if (ag.id >= 16 && distFocusSq > maxRadiusSq) {
        this.relocateNearFocus(ag, focusPos);
      }

      let desiredSpeed = ag.baseWalkSpeedMs;
      let targetLateral = 0;

      // 观景驻足计时（热门地标偶发停步欣赏风景 2.5–5s）
      if (ag.pauseTimerSec > 0) {
        ag.pauseTimerSec -= safeDt;
        desiredSpeed = 0;
      }

      // 路口红绿灯礼让：接近斑马线遇红灯停步候行
      if (
        desiredSpeed > 0 &&
        this.signalQuery?.shouldPedestrianWait(
          ag.position.x,
          ag.position.y,
          ag.position.z,
          ag.forward.x,
          ag.forward.z,
        )
      ) {
        desiredSpeed = 0;
      }

      // 步行玩家靠近时平顺侧让，保持自然社交间距
      this.tempDiff.subVectors(ag.position, playerPos);
      const playerDistSq = this.tempDiff.x * this.tempDiff.x + this.tempDiff.z * this.tempDiff.z;
      if (Math.abs(this.tempDiff.y) < 2.6 && playerDistSq < 2.4 * 2.4 && playerDistSq > 0.01) {
        const rightX = -ag.forward.z;
        const rightZ = ag.forward.x;
        const sideSign = this.tempDiff.x * rightX + this.tempDiff.z * rightZ >= 0 ? 1 : -1;
        targetLateral = sideSign * 0.85;
        desiredSpeed *= 0.65;
      }

      // 玩家驾驶超跑驶近时敏捷侧向人行道外缘闪避，杜绝穿车碾压
      this.tempDiff.subVectors(ag.position, vehiclePos);
      const vehDistSq = this.tempDiff.x * this.tempDiff.x + this.tempDiff.z * this.tempDiff.z;
      if (Math.abs(this.tempDiff.y) < 3.2 && vehDistSq < 10.5 * 10.5 && vehicleSpeedKmh > 6) {
        const aheadDot = this.tempDiff.x * vehicleForward.x + this.tempDiff.z * vehicleForward.z;
        if (aheadDot > -1.2) {
          const rightX = -ag.forward.z;
          const rightZ = ag.forward.x;
          const escapeSign = this.tempDiff.x * rightX + this.tempDiff.z * rightZ >= 0 ? 1 : -1;
          targetLateral = escapeSign * 1.45;
          desiredSpeed = Math.max(desiredSpeed, 2.25);
          ag.pauseTimerSec = 0;
        }
      }

      const speedLerp = 1 - Math.exp(-7.5 * safeDt);
      ag.speedMs = THREE.MathUtils.lerp(ag.speedMs, desiredSpeed, speedLerp);
      ag.lateralOffset = THREE.MathUtils.lerp(
        ag.lateralOffset,
        targetLateral,
        1 - Math.exp(-5.5 * safeDt),
      );

      ag.s += ag.speedMs * safeDt;
      if (ag.speedMs > 0.15) {
        const strideFreq = path.isStairs ? 4.4 : 3.9;
        ag.gaitPhase = (ag.gaitPhase + ag.speedMs * strideFreq * safeDt) % (Math.PI * 2);
      }

      if (ag.s >= path.totalLength) {
        this.advanceToNextPath(ag);
      }

      const activePath = this.paths[ag.pathId];
      this.samplePathPose(activePath, ag.s, this.tempPos, this.tempFwd);

      const rightX = -this.tempFwd.z;
      const rightZ = this.tempFwd.x;
      ag.position.set(
        this.tempPos.x + rightX * ag.lateralOffset,
        this.tempPos.y,
        this.tempPos.z + rightZ * ag.lateralOffset,
      );
      ag.forward.copy(this.tempFwd);

      const targetYaw = Math.atan2(this.tempFwd.x, this.tempFwd.z);
      const yawDiff = Math.atan2(Math.sin(targetYaw - ag.yaw), Math.cos(targetYaw - ag.yaw));
      ag.yaw += yawDiff * (1 - Math.exp(-9 * safeDt));

      const updatedDistSq = ag.position.distanceToSquared(focusPos);
      const alreadyNear = this.skeletalPool.isAgentBound(ag.id);
      if (updatedDistSq <= (alreadyNear ? exitR2 : enterR2)) {
        this.nearCandidates.push({ id: ag.id, distSq: updatedDistSq });
      }
    }

    // 选出最近的至多 10 名行人交由真实骨骼蒙皮池渲染，其余走 6 次 Draw Call 合批
    this.nearCandidates.sort((a, b) => a.distSq - b.distSq);
    this.nearSelectedSet.clear();
    const maxNear = Math.min(this.skeletalPool.getCapacity(), this.nearCandidates.length);

    this.skeletalPool.beginFrame();
    for (let k = 0; k < maxNear; k += 1) {
      const ag = this.agents[this.nearCandidates[k].id];
      const bound = this.skeletalPool.syncNearAgent({
        agentId: ag.id,
        dt: safeDt,
        position: ag.position,
        yaw: ag.yaw,
        heightScale: ag.heightScale,
        jacketColorIndex: ag.jacketColorIndex,
        pantsColorIndex: ag.pantsColorIndex,
        speedMs: ag.speedMs,
        gaitPhase: ag.gaitPhase,
      });
      if (bound) {
        this.nearSelectedSet.add(ag.id);
      }
    }
    this.skeletalPool.endFrame();

    this.updateInstancedMatrices();
  }

  public getPedestrianCount(): number {
    return this.agents.length;
  }

  public getNearSkeletalActiveCount(): number {
    return this.nearSelectedSet.size;
  }

  public dispose(): void {
    this.skeletalPool.dispose();
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  private createInstancedCrowdBatches(scene: THREE.Scene): void {
    const n = CityPedestrianSystem.TOTAL_PEDESTRIANS;
    const geos = buildArticulatedPedestrianGeometries();

    const jacketMat = new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0.04 });
    const headMat = new THREE.MeshStandardMaterial({ roughness: 0.64, metalness: 0.04 });
    const pantsMat = new THREE.MeshStandardMaterial({ roughness: 0.84, metalness: 0.02 });

    this.torsoMesh = new THREE.InstancedMesh(geos.torso, jacketMat, n);
    this.headMesh = new THREE.InstancedMesh(geos.head, headMat, n);
    this.armLeftMesh = new THREE.InstancedMesh(geos.armLeft, jacketMat, n);
    this.armRightMesh = new THREE.InstancedMesh(geos.armRight, jacketMat, n);
    this.legLeftMesh = new THREE.InstancedMesh(geos.legLeft, pantsMat, n);
    this.legRightMesh = new THREE.InstancedMesh(geos.legRight, pantsMat, n);

    const all = [
      this.torsoMesh,
      this.headMesh,
      this.armLeftMesh,
      this.armRightMesh,
      this.legLeftMesh,
      this.legRightMesh,
    ];
    for (const mesh of all) {
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
    }

    scene.add(...all);
    this.disposables.push(
      geos.torso,
      geos.head,
      geos.armLeft,
      geos.armRight,
      geos.legLeft,
      geos.legRight,
      jacketMat,
      headMat,
      pantsMat,
    );
  }

  private spawnPedestrians(): void {
    const color = new THREE.Color();
    const hotCount = this.hotspotPathIds.length;
    const plazaLoopStart = Math.max(0, this.paths.length - 4);
    const plazaLoopCount = this.paths.length - plazaLoopStart;

    for (let i = 0; i < CityPedestrianSystem.TOTAL_PEDESTRIANS; i += 1) {
      const usePlaza = i < 16 && plazaLoopCount > 0;
      const useHot =
        !usePlaza &&
        hotCount > 0 &&
        i < Math.floor(CityPedestrianSystem.TOTAL_PEDESTRIANS * 0.68);
      const pathId = usePlaza
        ? plazaLoopStart + (i % plazaLoopCount)
        : useHot
          ? this.hotspotPathIds[(i * 7) % hotCount]
          : (i * 13) % this.paths.length;
      const path = this.paths[pathId];
      const frac = ((i * 0.31 + 0.07) % 0.86) + 0.06;
      const s = path.totalLength * frac;

      const pos = new THREE.Vector3();
      const fwd = new THREE.Vector3();
      this.samplePathPose(path, s, pos, fwd);

      const jacketIdx = i % NPC_JACKET_PALETTE.length;
      const pantsIdx = (i * 3) % NPC_PANTS_PALETTE.length;
      const hairIdx = i % NPC_HAIR_PALETTE.length;
      const baseWalk = 1.18 + ((i * 19) % 11) * 0.048;
      const heightScale = 0.94 + ((i * 17) % 13) * 0.01;

      this.agents.push({
        id: i,
        pathId,
        s,
        speedMs: baseWalk,
        baseWalkSpeedMs: baseWalk,
        pauseTimerSec: 0,
        gaitPhase: (i * 1.17) % (Math.PI * 2),
        heightScale,
        jacketColorIndex: jacketIdx,
        pantsColorIndex: pantsIdx,
        hairColorIndex: hairIdx,
        lateralOffset: 0,
        position: pos,
        forward: fwd,
        yaw: Math.atan2(fwd.x, fwd.z),
      });

      color.set(NPC_JACKET_PALETTE[jacketIdx]);
      this.torsoMesh?.setColorAt(i, color);
      this.armLeftMesh?.setColorAt(i, color);
      this.armRightMesh?.setColorAt(i, color);

      color.set(NPC_PANTS_PALETTE[pantsIdx]);
      this.legLeftMesh?.setColorAt(i, color);
      this.legRightMesh?.setColorAt(i, color);

      color.set(NPC_HAIR_PALETTE[hairIdx]);
      this.headMesh?.setColorAt(i, color);
    }

    for (const mesh of [
      this.torsoMesh,
      this.headMesh,
      this.armLeftMesh,
      this.armRightMesh,
      this.legLeftMesh,
      this.legRightMesh,
    ]) {
      if (mesh?.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
      mesh?.computeBoundingSphere();
    }
  }

  private advanceToNextPath(ag: PedestrianAgent): void {
    const prevPath = this.paths[ag.pathId];
    if (prevPath.isHotspot && Math.random() < 0.22) {
      ag.pauseTimerSec = 2.4 + Math.random() * 3.0;
    }

    if (prevPath.nextPaths.length > 0) {
      const idx = Math.floor(Math.random() * prevPath.nextPaths.length);
      ag.pathId = prevPath.nextPaths[idx];
      ag.s = 0.4;
      return;
    }

    // 走到无后继断头巷口时原地柔和折返
    ag.s = 0.4;
    const revCand = ag.pathId % 2 === 0 ? ag.pathId + 1 : ag.pathId - 1;
    if (revCand >= 0 && revCand < this.paths.length) {
      ag.pathId = revCand;
    }
  }

  private relocateNearFocus(ag: PedestrianAgent, focusPos: THREE.Vector3): void {
    const minR2 = 62 * 62;
    const maxR2 = 215 * 215;
    const startOffset = (ag.id * 17 + Math.floor(ag.gaitPhase * 10)) % this.paths.length;

    for (let step = 0; step < Math.min(36, this.paths.length); step += 1) {
      const candId = (startOffset + step * 5) % this.paths.length;
      const p = this.paths[candId];
      const pt = p.points[0];
      const d2 = pt.distanceToSquared(focusPos);
      if (d2 >= minR2 && d2 <= maxR2) {
        ag.pathId = candId;
        ag.s = p.totalLength * 0.15;
        this.samplePathPose(p, ag.s, ag.position, ag.forward);
        ag.yaw = Math.atan2(ag.forward.x, ag.forward.z);
        return;
      }
    }
  }

  private samplePathPose(
    path: PedestrianPath,
    s: number,
    outPos: THREE.Vector3,
    outFwd: THREE.Vector3,
  ): void {
    const clamped = Math.max(0, Math.min(path.totalLength, s));
    let low = 0;
    let high = path.cumLengths.length - 1;
    while (low < high - 1) {
      const mid = (low + high) >> 1;
      if (path.cumLengths[mid] <= clamped) {
        low = mid;
      } else {
        high = mid;
      }
    }
    const s0 = path.cumLengths[low];
    const s1 = path.cumLengths[high];
    const t = (clamped - s0) / Math.max(1e-4, s1 - s0);
    const p0 = path.points[low];
    const p1 = path.points[high];
    outPos.lerpVectors(p0, p1, t);
    outFwd.subVectors(p1, p0);
    outFwd.y = 0;
    if (outFwd.lengthSq() > 1e-5) {
      outFwd.normalize();
    } else {
      outFwd.set(0, 0, 1);
    }
  }

  private updateInstancedMatrices(): void {
    if (
      !this.torsoMesh ||
      !this.headMesh ||
      !this.armLeftMesh ||
      !this.armRightMesh ||
      !this.legLeftMesh ||
      !this.legRightMesh
    ) {
      return;
    }

    for (let i = 0; i < this.agents.length; i += 1) {
      const ag = this.agents[i];
      if (this.nearSelectedSet.has(ag.id)) {
        this.torsoMesh.setMatrixAt(i, this.zeroMatrix);
        this.headMesh.setMatrixAt(i, this.zeroMatrix);
        this.armLeftMesh.setMatrixAt(i, this.zeroMatrix);
        this.armRightMesh.setMatrixAt(i, this.zeroMatrix);
        this.legLeftMesh.setMatrixAt(i, this.zeroMatrix);
        this.legRightMesh.setMatrixAt(i, this.zeroMatrix);
        continue;
      }

      const h = ag.heightScale;
      const moveRatio = THREE.MathUtils.clamp(ag.speedMs / 1.4, 0, 1.3);
      const swing = Math.sin(ag.gaitPhase) * 0.56 * moveRatio;
      const bobY = Math.abs(Math.sin(ag.gaitPhase)) * 0.03 * moveRatio * h;

      this.baseQuat.setFromAxisAngle(this.yAxis, ag.yaw);
      this.tempScale.set(h, h, h);

      this.tempPartPos.set(ag.position.x, ag.position.y + bobY, ag.position.z);
      this.dummyMatrix.compose(this.tempPartPos, this.baseQuat, this.tempScale);
      this.torsoMesh.setMatrixAt(i, this.dummyMatrix);
      this.headMesh.setMatrixAt(i, this.dummyMatrix);

      // 左臂（肩关节局部坐标 +0.215, 1.36, 0）与右腿同相摆动
      this.composeLimb(ag, 0.215 * h, 1.36 * h + bobY, -swing * 0.85, h, this.armLeftMesh, i);
      this.composeLimb(ag, -0.215 * h, 1.36 * h + bobY, swing * 0.85, h, this.armRightMesh, i);
      this.composeLimb(ag, 0.095 * h, 0.83 * h + bobY, swing, h, this.legLeftMesh, i);
      this.composeLimb(ag, -0.095 * h, 0.83 * h + bobY, -swing, h, this.legRightMesh, i);
    }

    this.torsoMesh.instanceMatrix.needsUpdate = true;
    this.headMesh.instanceMatrix.needsUpdate = true;
    this.armLeftMesh.instanceMatrix.needsUpdate = true;
    this.armRightMesh.instanceMatrix.needsUpdate = true;
    this.legLeftMesh.instanceMatrix.needsUpdate = true;
    this.legRightMesh.instanceMatrix.needsUpdate = true;
  }

  private composeLimb(
    ag: PedestrianAgent,
    localX: number,
    localY: number,
    pitchRad: number,
    scale: number,
    mesh: THREE.InstancedMesh,
    index: number,
  ): void {
    this.tempPartPos.set(localX, localY, 0).applyQuaternion(this.baseQuat).add(ag.position);
    this.swingQuat.setFromAxisAngle(this.xAxis, pitchRad);
    this.partQuat.multiplyQuaternions(this.baseQuat, this.swingQuat);
    this.tempScale.set(scale, scale, scale);
    this.dummyMatrix.compose(this.tempPartPos, this.partQuat, this.tempScale);
    mesh.setMatrixAt(index, this.dummyMatrix);
  }
}
