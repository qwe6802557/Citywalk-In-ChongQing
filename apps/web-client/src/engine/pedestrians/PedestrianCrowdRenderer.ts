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
  private umbrellaMesh: THREE.InstancedMesh | null = null;
  private shadowMesh: THREE.InstancedMesh | null = null;
  private farShadowMesh: THREE.Mesh | null = null;
  private farShadowGeo: THREE.BufferGeometry | null = null;
  private farShadowPosAttr: THREE.BufferAttribute | null = null;
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private static readonly MAX_FAR_SHADOW_SLOTS = 72;
  private static readonly VERTS_PER_SHADOW_SLOT = 24;
  private static readonly FAR_SHADOW_RADIUS_SQ = 116 * 116;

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

    // WebGPU 下 InstancedMesh 不写入方向光阴影贴图，使用单次 Draw Call 动态普通 THREE.Mesh 为 116m 日影视锥内全部中远景行人投射步态同步方向影
    const maxSlots = PedestrianCrowdRenderer.MAX_FAR_SHADOW_SLOTS;
    const vertsPerSlot = PedestrianCrowdRenderer.VERTS_PER_SHADOW_SLOT;
    const shadowPositions = new Float32Array(maxSlots * vertsPerSlot * 3);
    const boxIdx: ReadonlyArray<number> = [
      0, 1, 2, 0, 2, 3,
      4, 6, 5, 4, 7, 6,
      0, 4, 5, 0, 5, 1,
      2, 6, 7, 2, 7, 3,
      0, 3, 7, 0, 7, 4,
      1, 5, 6, 1, 6, 2,
    ];
    const shadowIndices = new Uint16Array(maxSlots * 3 * boxIdx.length);
    let idxPtr = 0;
    for (let slot = 0; slot < maxSlots; slot += 1) {
      const slotBase = slot * vertsPerSlot;
      for (let b = 0; b < 3; b += 1) {
        const bBase = slotBase + b * 8;
        for (let k = 0; k < boxIdx.length; k += 1) {
          shadowIndices[idxPtr] = bBase + boxIdx[k];
          idxPtr += 1;
        }
      }
    }
    const farShadowGeo = new THREE.BufferGeometry();
    const farShadowPosAttr = new THREE.BufferAttribute(shadowPositions, 3);
    farShadowPosAttr.setUsage(THREE.DynamicDrawUsage);
    farShadowGeo.setAttribute('position', farShadowPosAttr);
    // 补全 normal 与 uv 属性，满足 Three.js WebGPU 阴影覆盖通道完整顶点管线要求
    farShadowGeo.setAttribute(
      'normal',
      new THREE.BufferAttribute(new Float32Array(maxSlots * vertsPerSlot * 3), 3),
    );
    farShadowGeo.setAttribute(
      'uv',
      new THREE.BufferAttribute(new Float32Array(maxSlots * vertsPerSlot * 2), 2),
    );
    farShadowGeo.setIndex(new THREE.BufferAttribute(shadowIndices, 1));
    farShadowGeo.computeVertexNormals();
    farShadowGeo.computeBoundingBox();
    farShadowGeo.computeBoundingSphere();
    const farShadowMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      shadowSide: THREE.DoubleSide,
    });
    const farShadowMesh = new THREE.Mesh(farShadowGeo, farShadowMat);
    farShadowMesh.name = 'Pedestrian_FarShadowProxy';
    farShadowMesh.castShadow = true;
    farShadowMesh.receiveShadow = false;
    farShadowMesh.frustumCulled = false;
    this.farShadowMesh = farShadowMesh;
    this.farShadowGeo = farShadowGeo;
    this.farShadowPosAttr = farShadowPosAttr;

    scene.add(...all, farShadowMesh);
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
      farShadowGeo,
      farShadowMat,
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

  /** 刷新全体远景人体分体矩阵、雨天伞面展开姿态、全员贴地接触阴影与视锥内中远景步态方向影 */
  public updateMatrices(
    agents: PedestrianAgent[],
    nearSelectedSet: ReadonlySet<number>,
    umbrellaOpenFactor: number,
    focusPos: THREE.Vector3,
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
    const farShadowArr = this.farShadowPosAttr
      ? (this.farShadowPosAttr.array as Float32Array)
      : null;
    let farShadowSlot = 0;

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

      if (farShadowArr && farShadowSlot < PedestrianCrowdRenderer.MAX_FAR_SHADOW_SLOTS) {
        const fdx = ag.position.x - focusPos.x;
        const fdz = ag.position.z - focusPos.z;
        if (fdx * fdx + fdz * fdz <= PedestrianCrowdRenderer.FAR_SHADOW_RADIUS_SQ) {
          this.writeFarShadowSlot(
            farShadowArr,
            farShadowSlot,
            ag.position.x,
            ag.position.y + bobY,
            ag.position.z,
            Math.cos(ag.yaw),
            Math.sin(ag.yaw),
            h,
            shoulderW,
            Math.sin(ag.gaitPhase) * 0.16 * moveRatio * h,
          );
          farShadowSlot += 1;
        }
      }
    }

    if (farShadowArr && this.farShadowPosAttr && this.farShadowGeo) {
      const strideFloats = PedestrianCrowdRenderer.VERTS_PER_SHADOW_SLOT * 3;
      const parkY = focusPos.y - 45;
      for (let s = farShadowSlot; s < PedestrianCrowdRenderer.MAX_FAR_SHADOW_SLOTS; s += 1) {
        const base = s * strideFloats;
        for (let k = 0; k < PedestrianCrowdRenderer.VERTS_PER_SHADOW_SLOT; k += 1) {
          farShadowArr[base + k * 3] = focusPos.x;
          farShadowArr[base + k * 3 + 1] = parkY;
          farShadowArr[base + k * 3 + 2] = focusPos.z;
        }
      }
      this.farShadowPosAttr.needsUpdate = true;
      this.farShadowGeo.computeVertexNormals();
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
    this.farShadowMesh?.removeFromParent();
    this.farShadowMesh = null;
    this.farShadowGeo = null;
    this.farShadowPosAttr = null;
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
  }

  /** 将单个中远景行人的上身与双腿 3 盒体步态轮廓写入共享动态仅阴影缓冲区 */
  private writeFarShadowSlot(
    out: Float32Array,
    slot: number,
    px: number,
    py: number,
    pz: number,
    cosY: number,
    sinY: number,
    h: number,
    shoulderW: number,
    legStrideZ: number,
  ): void {
    let cursor = slot * PedestrianCrowdRenderer.VERTS_PER_SHADOW_SLOT * 3;
    const writeBox = (
      x0: number,
      x1: number,
      y0: number,
      y1: number,
      z0Bot: number,
      z1Bot: number,
      z0Top: number,
      z1Top: number,
    ): void => {
      const pts: ReadonlyArray<[number, number, number]> = [
        [x0, y0, z0Bot],
        [x1, y0, z0Bot],
        [x1, y0, z1Bot],
        [x0, y0, z1Bot],
        [x0, y1, z0Top],
        [x1, y1, z0Top],
        [x1, y1, z1Top],
        [x0, y1, z1Top],
      ];
      for (let i = 0; i < 8; i += 1) {
        const lx = pts[i][0];
        const ly = pts[i][1];
        const lz = pts[i][2];
        out[cursor] = px + lx * cosY + lz * sinY;
        out[cursor + 1] = py + ly;
        out[cursor + 2] = pz - lx * sinY + lz * cosY;
        cursor += 3;
      }
    };

    const halfW = 0.19 * h * shoulderW;
    const halfD = 0.11 * h;
    // 躯干与头部一体立柱
    writeBox(-halfW, halfW, 0.82 * h, 1.68 * h, -halfD, halfD, -halfD * 0.85, halfD * 0.85);
    // 左腿（随步态相位前后摆动）
    writeBox(
      -0.14 * h,
      -0.02 * h,
      0.02 * h,
      0.86 * h,
      -0.07 * h + legStrideZ,
      0.07 * h + legStrideZ,
      -0.07 * h,
      0.07 * h,
    );
    // 右腿（与左腿反相摆动）
    writeBox(
      0.02 * h,
      0.14 * h,
      0.02 * h,
      0.86 * h,
      -0.07 * h - legStrideZ,
      0.07 * h - legStrideZ,
      -0.07 * h,
      0.07 * h,
    );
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
