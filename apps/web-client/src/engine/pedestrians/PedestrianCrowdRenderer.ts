import * as THREE from 'three';
import { createContactShadowMaterial } from '@/engine/entities/ContactShadowDecal';
import {
  FAR_ARM_PIVOT,
  FAR_LEG_PIVOT,
  getJacketPalette,
  NPC_FAR_HEAD_TINT_PALETTE,
  NPC_PANTS_PALETTE,
  RAIN_UMBRELLA_PALETTE,
  type ArticulatedPedestrianGeometries,
} from '@/engine/pedestrians/PedestrianGeometries';
import type { PedestrianAgent } from '@/engine/pedestrians/PedestrianTypes';

/**
 * 远景合批行人、雨伞与贴地接触阴影 InstancedMesh 渲染器
 * 固定 6 次人体分体 Draw Call + 1 次雨伞 + 1 次全城贴地软阴影
 */
export class PedestrianCrowdRenderer {
  private torsoMesh: THREE.InstancedMesh | null = null;
  private headMesh: THREE.InstancedMesh | null = null;
  private armLeftMesh: THREE.InstancedMesh | null = null;
  private armRightMesh: THREE.InstancedMesh | null = null;
  private legLeftMesh: THREE.InstancedMesh | null = null;
  private legRightMesh: THREE.InstancedMesh | null = null;
  private nearShadowTorsoMesh: THREE.InstancedMesh | null = null;
  private nearShadowHeadMesh: THREE.InstancedMesh | null = null;
  private nearShadowArmLeftMesh: THREE.InstancedMesh | null = null;
  private nearShadowArmRightMesh: THREE.InstancedMesh | null = null;
  private nearShadowLegLeftMesh: THREE.InstancedMesh | null = null;
  private nearShadowLegRightMesh: THREE.InstancedMesh | null = null;
  private umbrellaMesh: THREE.InstancedMesh | null = null;
  private shadowMesh: THREE.InstancedMesh | null = null;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private static readonly NEAR_SHADOW_CAPACITY = 24;

  private readonly tempPartPos = new THREE.Vector3();
  private readonly tempScale = new THREE.Vector3();
  private readonly baseQuat = new THREE.Quaternion();
  private readonly swingQuat = new THREE.Quaternion();
  private readonly partQuat = new THREE.Quaternion();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);
  private readonly xAxis = new THREE.Vector3(1, 0, 0);
  private readonly slopeQuat = new THREE.Quaternion();
  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

  public createBatches(
    scene: THREE.Scene,
    geos: ArticulatedPedestrianGeometries,
    umbrellaGeo: THREE.BufferGeometry,
    totalCount: number,
  ): void {
    // 启用 vertexColors 保留 Blender 烘焙的肤色面部、深色发冠、白内搭与深色皮鞋分区
    const jacketMat = new THREE.MeshStandardMaterial({
      roughness: 0.84,
      metalness: 0.02,
      vertexColors: true,
    });
    const headMat = new THREE.MeshStandardMaterial({
      roughness: 0.72,
      metalness: 0.01,
      vertexColors: true,
    });
    const pantsMat = new THREE.MeshStandardMaterial({
      roughness: 0.87,
      metalness: 0.02,
      vertexColors: true,
    });
    const umbrellaMat = new THREE.MeshStandardMaterial({
      roughness: 0.34,
      metalness: 0.08,
      vertexColors: true,
    });

    this.torsoMesh = new THREE.InstancedMesh(geos.torso, jacketMat, totalCount);
    this.headMesh = new THREE.InstancedMesh(geos.head, headMat, totalCount);
    this.armLeftMesh = new THREE.InstancedMesh(geos.armLeft, jacketMat, totalCount);
    this.armRightMesh = new THREE.InstancedMesh(geos.armRight, jacketMat, totalCount);
    this.legLeftMesh = new THREE.InstancedMesh(geos.legLeft, pantsMat, totalCount);
    this.legRightMesh = new THREE.InstancedMesh(geos.legRight, pantsMat, totalCount);
    this.umbrellaMesh = new THREE.InstancedMesh(umbrellaGeo, umbrellaMat, totalCount);
    this.umbrellaMesh.visible = false;

    // 紧贴脚底的 0.62m 接触环境光遮蔽贴片，随坡度法线贴地并在建筑阴影区稳固鞋底落地感
    const shadowGeo = new THREE.PlaneGeometry(0.62, 0.62);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const shadowMat = createContactShadowMaterial(0.68);
    this.shadowMesh = new THREE.InstancedMesh(shadowGeo, shadowMat, totalCount);
    this.shadowMesh.renderOrder = 2;

    // 仅供近景骨骼 NPC 使用的六分体“仅阴影代理”合批网格（主通道零颜色零深度写入，阴影通道输出完整人体方向影）
    const nearShadowMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      shadowSide: THREE.DoubleSide,
    });
    const nearCap = PedestrianCrowdRenderer.NEAR_SHADOW_CAPACITY;
    this.nearShadowTorsoMesh = new THREE.InstancedMesh(geos.torso, nearShadowMat, nearCap);
    this.nearShadowHeadMesh = new THREE.InstancedMesh(geos.head, nearShadowMat, nearCap);
    this.nearShadowArmLeftMesh = new THREE.InstancedMesh(geos.armLeft, nearShadowMat, nearCap);
    this.nearShadowArmRightMesh = new THREE.InstancedMesh(geos.armRight, nearShadowMat, nearCap);
    this.nearShadowLegLeftMesh = new THREE.InstancedMesh(geos.legLeft, nearShadowMat, nearCap);
    this.nearShadowLegRightMesh = new THREE.InstancedMesh(geos.legRight, nearShadowMat, nearCap);

    const nearShadowAll = [
      this.nearShadowTorsoMesh,
      this.nearShadowHeadMesh,
      this.nearShadowArmLeftMesh,
      this.nearShadowArmRightMesh,
      this.nearShadowLegLeftMesh,
      this.nearShadowLegRightMesh,
    ];
    for (const mesh of nearShadowAll) {
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      for (let k = 0; k < nearCap; k += 1) {
        mesh.setMatrixAt(k, this.zeroMatrix);
      }
      mesh.instanceMatrix.needsUpdate = true;
    }

    const all = [
      this.torsoMesh,
      this.headMesh,
      this.armLeftMesh,
      this.armRightMesh,
      this.legLeftMesh,
      this.legRightMesh,
      this.umbrellaMesh,
      this.shadowMesh,
    ];
    for (const mesh of all) {
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
    }
    // 开启远中景合批行人完整六分体阴影投射（含双臂），使阴影视锥内所有日光行人均有饱满清晰的人体方向影
    this.torsoMesh.castShadow = true;
    this.headMesh.castShadow = true;
    this.armLeftMesh.castShadow = true;
    this.armRightMesh.castShadow = true;
    this.legLeftMesh.castShadow = true;
    this.legRightMesh.castShadow = true;

    scene.add(...all, ...nearShadowAll);
    this.disposables.push(
      geos.torso,
      geos.head,
      geos.armLeft,
      geos.armRight,
      geos.legLeft,
      geos.legRight,
      umbrellaGeo,
      shadowGeo,
      jacketMat,
      headMat,
      pantsMat,
      umbrellaMat,
      shadowMat,
      nearShadowMat,
    );
  }

  /** 为全体行人槽位写入上衣、长裤、肤色及雨伞实例色 */
  public applyAgentColors(agents: PedestrianAgent[]): void {
    const color = new THREE.Color();
    for (let i = 0; i < agents.length; i += 1) {
      const ag = agents[i];
      const jacketPalette = getJacketPalette(ag.gender);
      color.set(jacketPalette[ag.jacketColorIndex]);
      this.torsoMesh?.setColorAt(i, color);
      this.armLeftMesh?.setColorAt(i, color);
      this.armRightMesh?.setColorAt(i, color);

      color.set(NPC_PANTS_PALETTE[ag.pantsColorIndex]);
      this.legLeftMesh?.setColorAt(i, color);
      this.legRightMesh?.setColorAt(i, color);

      color.set(NPC_FAR_HEAD_TINT_PALETTE[i % NPC_FAR_HEAD_TINT_PALETTE.length]);
      this.headMesh?.setColorAt(i, color);

      color.set(RAIN_UMBRELLA_PALETTE[i % RAIN_UMBRELLA_PALETTE.length]);
      this.umbrellaMesh?.setColorAt(i, color);
    }

    for (const mesh of [
      this.torsoMesh,
      this.headMesh,
      this.armLeftMesh,
      this.armRightMesh,
      this.legLeftMesh,
      this.legRightMesh,
      this.umbrellaMesh,
    ]) {
      if (mesh?.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
      mesh?.computeBoundingSphere();
    }
  }

  /** 刷新全体远景人体分体矩阵、雨天伞面展开姿态与全员贴地接触阴影 */
  public updateMatrices(
    agents: PedestrianAgent[],
    nearSelectedSet: ReadonlySet<number>,
    umbrellaOpenFactor: number,
  ): void {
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

    const showUmbrellas = this.umbrellaMesh !== null && umbrellaOpenFactor > 0.03;
    if (this.umbrellaMesh) {
      this.umbrellaMesh.visible = showUmbrellas;
    }
    let nearShadowCursor = 0;

    for (let i = 0; i < agents.length; i += 1) {
      const ag = agents[i];
      const isFemale = ag.gender === 'female';
      const h = ag.heightScale * (isFemale ? 0.965 : 1.035);
      const moveRatio = THREE.MathUtils.clamp(ag.speedMs / 1.35, 0, 1.2);
      const bobY = Math.abs(Math.sin(ag.gaitPhase)) * 0.022 * moveRatio * h;

      if (showUmbrellas && this.umbrellaMesh) {
        if (ag.carriesUmbrella) {
          this.baseQuat.setFromAxisAngle(this.yAxis, ag.yaw);
          const swayPitch = -0.10 + Math.sin(ag.gaitPhase) * 0.04 * moveRatio;
          this.swingQuat.setFromAxisAngle(this.xAxis, swayPitch);
          this.partQuat.multiplyQuaternions(this.baseQuat, this.swingQuat);
          // 锚定于行人右肩上方（男 1.54m / 女 1.48m），确保近景骨骼行人头顶与伞冠完全净空不穿模
          const crownY = isFemale ? 1.48 : 1.54;
          this.tempPartPos
            .set(0.14 * h, crownY * h + bobY, 0.04 * h)
            .applyQuaternion(this.baseQuat)
            .add(ag.position);
          const uScale = umbrellaOpenFactor * h;
          this.tempScale.set(uScale, uScale, uScale);
          this.dummyMatrix.compose(this.tempPartPos, this.partQuat, this.tempScale);
          this.umbrellaMesh.setMatrixAt(i, this.dummyMatrix);
        } else {
          this.umbrellaMesh.setMatrixAt(i, this.zeroMatrix);
        }
      }

      if (this.shadowMesh) {
        this.tempPartPos.set(
          ag.position.x + ag.groundNormal.x * 0.025,
          ag.position.y + ag.groundNormal.y * 0.025,
          ag.position.z + ag.groundNormal.z * 0.025,
        );
        this.slopeQuat.setFromUnitVectors(this.yAxis, ag.groundNormal);
        this.tempScale.set(h, 1, h);
        this.dummyMatrix.compose(this.tempPartPos, this.slopeQuat, this.tempScale);
        this.shadowMesh.setMatrixAt(i, this.dummyMatrix);
      }

      const shoulderW = isFemale ? 0.90 : 1.02;
      const swingAmp = isFemale ? 0.36 : 0.42;
      const swing = Math.sin(ag.gaitPhase) * swingAmp * moveRatio;
      this.baseQuat.setFromAxisAngle(this.yAxis, ag.yaw);
      this.tempPartPos.set(ag.position.x, ag.position.y + bobY, ag.position.z);

      const armX = FAR_ARM_PIVOT.x * h * shoulderW;
      const armY = FAR_ARM_PIVOT.y * h + bobY;
      const armZ = FAR_ARM_PIVOT.z * h;
      const hipX = FAR_LEG_PIVOT.x * h * (isFemale ? 0.93 : 1.0);
      const hipY = FAR_LEG_PIVOT.y * h + bobY;
      const hipZ = FAR_LEG_PIVOT.z * h;
      const limbThick = isFemale ? 0.90 : 1.0;

      if (nearSelectedSet.has(ag.id)) {
        this.torsoMesh.setMatrixAt(i, this.zeroMatrix);
        this.headMesh.setMatrixAt(i, this.zeroMatrix);
        this.armLeftMesh.setMatrixAt(i, this.zeroMatrix);
        this.armRightMesh.setMatrixAt(i, this.zeroMatrix);
        this.legLeftMesh.setMatrixAt(i, this.zeroMatrix);
        this.legRightMesh.setMatrixAt(i, this.zeroMatrix);

        if (
          nearShadowCursor < PedestrianCrowdRenderer.NEAR_SHADOW_CAPACITY &&
          this.nearShadowTorsoMesh &&
          this.nearShadowHeadMesh &&
          this.nearShadowArmLeftMesh &&
          this.nearShadowArmRightMesh &&
          this.nearShadowLegLeftMesh &&
          this.nearShadowLegRightMesh
        ) {
          const sIdx = nearShadowCursor;
          nearShadowCursor += 1;
          this.tempScale.set(h * shoulderW, h, h * (isFemale ? 0.95 : 1.0));
          this.dummyMatrix.compose(this.tempPartPos, this.baseQuat, this.tempScale);
          this.nearShadowTorsoMesh.setMatrixAt(sIdx, this.dummyMatrix);

          this.tempScale.set(h * (isFemale ? 0.96 : 1.0), h, h * (isFemale ? 0.96 : 1.0));
          this.dummyMatrix.compose(this.tempPartPos, this.baseQuat, this.tempScale);
          this.nearShadowHeadMesh.setMatrixAt(sIdx, this.dummyMatrix);

          this.composeLimb(ag, armX, armY, armZ, -swing * 0.72, h, limbThick, this.nearShadowArmLeftMesh, sIdx);
          this.composeLimb(ag, -armX, armY, armZ, swing * 0.72, h, limbThick, this.nearShadowArmRightMesh, sIdx);
          this.composeLimb(ag, hipX, hipY, hipZ, swing, h, limbThick, this.nearShadowLegLeftMesh, sIdx);
          this.composeLimb(ag, -hipX, hipY, hipZ, -swing, h, limbThick, this.nearShadowLegRightMesh, sIdx);
        }
        continue;
      }

      this.tempScale.set(h * shoulderW, h, h * (isFemale ? 0.95 : 1.0));
      this.dummyMatrix.compose(this.tempPartPos, this.baseQuat, this.tempScale);
      this.torsoMesh.setMatrixAt(i, this.dummyMatrix);

      this.tempScale.set(h * (isFemale ? 0.96 : 1.0), h, h * (isFemale ? 0.96 : 1.0));
      this.dummyMatrix.compose(this.tempPartPos, this.baseQuat, this.tempScale);
      this.headMesh.setMatrixAt(i, this.dummyMatrix);

      this.composeLimb(ag, armX, armY, armZ, -swing * 0.72, h, limbThick, this.armLeftMesh, i);
      this.composeLimb(ag, -armX, armY, armZ, swing * 0.72, h, limbThick, this.armRightMesh, i);
      this.composeLimb(ag, hipX, hipY, hipZ, swing, h, limbThick, this.legLeftMesh, i);
      this.composeLimb(ag, -hipX, hipY, hipZ, -swing, h, limbThick, this.legRightMesh, i);
    }

    if (
      this.nearShadowTorsoMesh &&
      this.nearShadowHeadMesh &&
      this.nearShadowArmLeftMesh &&
      this.nearShadowArmRightMesh &&
      this.nearShadowLegLeftMesh &&
      this.nearShadowLegRightMesh
    ) {
      for (let k = nearShadowCursor; k < PedestrianCrowdRenderer.NEAR_SHADOW_CAPACITY; k += 1) {
        this.nearShadowTorsoMesh.setMatrixAt(k, this.zeroMatrix);
        this.nearShadowHeadMesh.setMatrixAt(k, this.zeroMatrix);
        this.nearShadowArmLeftMesh.setMatrixAt(k, this.zeroMatrix);
        this.nearShadowArmRightMesh.setMatrixAt(k, this.zeroMatrix);
        this.nearShadowLegLeftMesh.setMatrixAt(k, this.zeroMatrix);
        this.nearShadowLegRightMesh.setMatrixAt(k, this.zeroMatrix);
      }
      this.nearShadowTorsoMesh.instanceMatrix.needsUpdate = true;
      this.nearShadowHeadMesh.instanceMatrix.needsUpdate = true;
      this.nearShadowArmLeftMesh.instanceMatrix.needsUpdate = true;
      this.nearShadowArmRightMesh.instanceMatrix.needsUpdate = true;
      this.nearShadowLegLeftMesh.instanceMatrix.needsUpdate = true;
      this.nearShadowLegRightMesh.instanceMatrix.needsUpdate = true;
    }

    this.torsoMesh.instanceMatrix.needsUpdate = true;
    this.headMesh.instanceMatrix.needsUpdate = true;
    this.armLeftMesh.instanceMatrix.needsUpdate = true;
    this.armRightMesh.instanceMatrix.needsUpdate = true;
    this.legLeftMesh.instanceMatrix.needsUpdate = true;
    this.legRightMesh.instanceMatrix.needsUpdate = true;
    if (showUmbrellas && this.umbrellaMesh) {
      this.umbrellaMesh.instanceMatrix.needsUpdate = true;
    }
    if (this.shadowMesh) {
      this.shadowMesh.instanceMatrix.needsUpdate = true;
    }
  }

  public dispose(): void {
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  private composeLimb(
    ag: PedestrianAgent,
    localX: number,
    localY: number,
    localZ: number,
    pitchRad: number,
    scaleY: number,
    scaleXZ: number,
    mesh: THREE.InstancedMesh,
    index: number,
  ): void {
    this.tempPartPos.set(localX, localY, localZ).applyQuaternion(this.baseQuat).add(ag.position);
    this.swingQuat.setFromAxisAngle(this.xAxis, pitchRad);
    this.partQuat.multiplyQuaternions(this.baseQuat, this.swingQuat);
    this.tempScale.set(scaleY * scaleXZ, scaleY, scaleY * scaleXZ);
    this.dummyMatrix.compose(this.tempPartPos, this.partQuat, this.tempScale);
    mesh.setMatrixAt(index, this.dummyMatrix);
  }
}
