import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { createContactShadowMaterial } from '@/engine/entities/ContactShadowDecal';
import type { AiVehicleAgent } from '@/engine/traffic/TrafficLaneGraph';
import type { LightingPreset } from '@/game/types';

/**
 * AI 车流 InstancedMesh 合批渲染器
 * 托管 48 辆轿车/黄的、8 辆山城公交的车身/车灯/车轮及 1-Draw-Call 全城贴地阴影与昼夜灯光联动
 */
export class TrafficBatchRenderer {
  private hullMesh!: THREE.InstancedMesh;
  private cabinMesh!: THREE.InstancedMesh;
  private taxiSignMesh!: THREE.InstancedMesh;
  private wheelMesh!: THREE.InstancedMesh;
  private headLightMesh!: THREE.InstancedMesh;
  private tailLightMesh!: THREE.InstancedMesh;
  private busHullMesh!: THREE.InstancedMesh;
  private busGlassMesh!: THREE.InstancedMesh;
  private busStripeMesh!: THREE.InstancedMesh;
  private busHeadLightMesh!: THREE.InstancedMesh;
  private busTailLightMesh!: THREE.InstancedMesh;
  private busWheelMesh!: THREE.InstancedMesh;
  private shadowMesh!: THREE.InstancedMesh;

  private readonly managedMeshes: THREE.InstancedMesh[] = [];
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private taxiSignMat: THREE.MeshStandardMaterial | null = null;
  private headLightMat: THREE.MeshStandardMaterial | null = null;
  private tailLightMat: THREE.MeshStandardMaterial | null = null;
  private busStripeMat: THREE.MeshStandardMaterial | null = null;

  private vehicleCount = 0;
  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly dummyPos = new THREE.Vector3();
  private readonly dummyScale = new THREE.Vector3(1, 1, 1);
  private readonly zeroScale = new THREE.Vector3(0, 0, 0);
  private readonly shadowScale = new THREE.Vector3();
  private readonly xAxis = new THREE.Vector3(1, 0, 0);
  private readonly yFlipQuat = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    Math.PI,
  );
  private readonly wheelSpinQuat = new THREE.Quaternion();
  private readonly rightWheelSpinQuat = new THREE.Quaternion();
  private readonly wheelWorldQuat = new THREE.Quaternion();
  private readonly rightWheelWorldQuat = new THREE.Quaternion();
  private readonly colorBrakeOn = new THREE.Color('#ff2a2a');
  private readonly colorBrakeDim = new THREE.Color('#7f1d1d');

  private static readonly WHEEL_OFFSETS: ReadonlyArray<[number, number, number]> = [
    [-0.875, 0.36, 1.34],
    [0.875, 0.36, 1.34],
    [-0.875, 0.36, -1.29],
    [0.875, 0.36, -1.29],
  ];
  private static readonly BUS_WHEEL_OFFSETS: ReadonlyArray<[number, number, number]> = [
    [-1.08, 0.5, 2.85],
    [1.08, 0.5, 2.85],
    [-1.08, 0.5, -2.85],
    [1.08, 0.5, -2.85],
  ];

  public async initialize(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
    vehicleCount: number,
    busCount: number,
  ): Promise<void> {
    this.vehicleCount = vehicleCount;
    const [gltf, busGltf] = await Promise.all([
      assetLoader.loadModelGlb('/models/ai_chongqing_car.glb'),
      assetLoader.loadModelGlb('/models/ai_cq_bus.glb'),
    ]);
    gltf.scene.updateMatrixWorld(true);
    busGltf.scene.updateMatrixWorld(true);

    const hullGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Body');
    const hullMat = new THREE.MeshStandardMaterial({ roughness: 0.24, metalness: 0.56 });
    this.hullMesh = new THREE.InstancedMesh(hullGeo, hullMat, vehicleCount);
    this.hullMesh.castShadow = true;
    this.hullMesh.receiveShadow = true;
    this.hullMesh.frustumCulled = false;

    const cabinGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Glass');
    const cabinMat = new THREE.MeshStandardMaterial({
      color: '#0e1726',
      roughness: 0.1,
      metalness: 0.65,
    });
    this.cabinMesh = new THREE.InstancedMesh(cabinGeo, cabinMat, vehicleCount);
    this.cabinMesh.castShadow = true;
    this.cabinMesh.frustumCulled = false;

    // 重庆「黄色法拉利」出租车车顶带深色外壳与「重庆出租 · TAXI」灯箱贴图的营运顶灯（1 次 Draw Call）
    const signGeo = this.buildTaxiRoofSignGeometry();
    const signTex = this.createTaxiSignTexture();
    const signMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: signTex,
      emissive: '#ffffff',
      emissiveMap: signTex,
      emissiveIntensity: 1.55,
      roughness: 0.28,
      metalness: 0.14,
    });
    this.taxiSignMat = signMat;
    this.taxiSignMesh = new THREE.InstancedMesh(signGeo, signMat, vehicleCount);
    this.taxiSignMesh.frustumCulled = false;

    const headGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Headlights');
    const headMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#fef3c7',
      emissiveIntensity: 2.1,
      roughness: 0.14,
    });
    this.headLightMat = headMat;
    this.headLightMesh = new THREE.InstancedMesh(headGeo, headMat, vehicleCount);
    this.headLightMesh.frustumCulled = false;

    const tailGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Taillights');
    const tailMat = new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#dc2626',
      emissiveIntensity: 1.85,
      roughness: 0.18,
    });
    this.tailLightMat = tailMat;
    this.tailLightMesh = new THREE.InstancedMesh(tailGeo, tailMat, vehicleCount);
    this.tailLightMesh.frustumCulled = false;

    const rawWheelGeo = this.extractBakedGeometry(gltf.scene, 'AI_Car_Wheel');
    const wheelGeo = this.appendWheelBrakeBacking(rawWheelGeo);
    rawWheelGeo.dispose();
    const wheelMat = new THREE.MeshStandardMaterial({
      color: '#202630',
      roughness: 0.52,
      metalness: 0.42,
      side: THREE.DoubleSide,
    });
    this.wheelMesh = new THREE.InstancedMesh(wheelGeo, wheelMat, vehicleCount * 4);
    this.wheelMesh.frustumCulled = false;

    const busHullGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Body');
    const busHullMat = new THREE.MeshStandardMaterial({
      color: '#1e64a8',
      roughness: 0.28,
      metalness: 0.34,
    });
    this.busHullMesh = new THREE.InstancedMesh(busHullGeo, busHullMat, busCount);
    this.busHullMesh.castShadow = true;
    this.busHullMesh.receiveShadow = true;
    this.busHullMesh.frustumCulled = false;

    const busGlassGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Glass');
    this.busGlassMesh = new THREE.InstancedMesh(busGlassGeo, cabinMat, busCount);
    this.busGlassMesh.frustumCulled = false;

    const busStripeGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Stripe');
    this.busStripeMat = new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      emissive: '#f59e0b',
      emissiveIntensity: 1.65,
      roughness: 0.26,
    });
    this.busStripeMesh = new THREE.InstancedMesh(busStripeGeo, this.busStripeMat, busCount);
    this.busStripeMesh.frustumCulled = false;

    const busHeadGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Headlights');
    this.busHeadLightMesh = new THREE.InstancedMesh(busHeadGeo, headMat, busCount);
    this.busHeadLightMesh.frustumCulled = false;

    const busTailGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Taillights');
    this.busTailLightMesh = new THREE.InstancedMesh(busTailGeo, tailMat, busCount);
    this.busTailLightMesh.frustumCulled = false;

    const busWheelGeo = this.extractBakedGeometry(busGltf.scene, 'AI_Bus_Wheel');
    this.busWheelMesh = new THREE.InstancedMesh(busWheelGeo, wheelMat, busCount * 4);
    this.busWheelMesh.frustumCulled = false;

    // 1 次 Draw Call 覆盖全城轿车/黄的与山城公交的柔和贴地接触阴影
    const shadowGeo = new THREE.PlaneGeometry(1, 1);
    shadowGeo.rotateX(-Math.PI * 0.5);
    const shadowMat = createContactShadowMaterial(0.76);
    this.shadowMesh = new THREE.InstancedMesh(shadowGeo, shadowMat, vehicleCount + busCount);
    this.shadowMesh.frustumCulled = false;
    this.shadowMesh.renderOrder = 2;

    const meshes = [
      this.hullMesh,
      this.cabinMesh,
      this.taxiSignMesh,
      this.headLightMesh,
      this.tailLightMesh,
      this.wheelMesh,
      this.busHullMesh,
      this.busGlassMesh,
      this.busStripeMesh,
      this.busHeadLightMesh,
      this.busTailLightMesh,
      this.busWheelMesh,
      this.shadowMesh,
    ];
    this.managedMeshes.push(...meshes);
    this.disposables.push(
      hullGeo, hullMat, cabinGeo, cabinMat, signGeo, signTex, signMat,
      headGeo, headMat, tailGeo, tailMat, wheelGeo, wheelMat,
      busHullGeo, busHullMat, busGlassGeo, busStripeGeo, this.busStripeMat,
      busHeadGeo, busTailGeo, busWheelGeo, shadowGeo, shadowMat,
    );

    scene.add(...meshes);
  }

  /** 按车种初始化车身漆面与初始刹车灯色值 */
  public applyInitialColors(agents: AiVehicleAgent[]): void {
    const civilianPalette = ['#f1f5f9', '#94a3b8', '#2563eb', '#dc2626', '#cbd5e1', '#334155'];
    const busPalette = ['#1d63a8', '#0f766e', '#2563eb', '#0284c7'];
    const paintColor = new THREE.Color();

    for (const ag of agents) {
      if (ag.kind === 'bus') {
        paintColor.set(busPalette[ag.batchIndex % busPalette.length]);
        this.busHullMesh.setColorAt(ag.batchIndex, paintColor);
        this.busTailLightMesh.setColorAt(ag.batchIndex, this.colorBrakeDim);
      } else {
        paintColor.set(ag.isTaxi ? '#facc15' : civilianPalette[ag.batchIndex % civilianPalette.length]);
        this.hullMesh.setColorAt(ag.batchIndex, paintColor);
        this.tailLightMesh.setColorAt(ag.batchIndex, this.colorBrakeDim);
      }
    }

    for (const mesh of [this.hullMesh, this.tailLightMesh, this.busHullMesh, this.busTailLightMesh]) {
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
    }
  }

  /** 按昼夜时段同步调节头灯、刹车尾灯、出租车顶灯与公交饰条发光强度 */
  public applyLightingPreset(preset: LightingPreset): void {
    const isDusk = preset === 'dusk';
    if (this.headLightMat) {
      this.headLightMat.emissiveIntensity = isDusk ? 2.1 : 0.14;
    }
    if (this.tailLightMat) {
      this.tailLightMat.emissiveIntensity = isDusk ? 1.85 : 0.45;
    }
    if (this.taxiSignMat) {
      this.taxiSignMat.emissiveIntensity = isDusk ? 1.55 : 0.22;
    }
    if (this.busStripeMat) {
      this.busStripeMat.emissiveIntensity = isDusk ? 1.65 : 0.32;
    }
  }

  /** 刷新全体 AI 车辆实例矩阵、四轮滚动姿态、刹车尾灯色值与贴地阴影 */
  public updateBuffers(agents: AiVehicleAgent[]): void {
    for (let i = 0; i < agents.length; i += 1) {
      const ag = agents[i];
      const idx = ag.batchIndex;
      this.dummyMatrix.compose(ag.position, ag.quaternion, this.dummyScale);
      this.wheelSpinQuat.setFromAxisAngle(this.xAxis, ag.wheelAngle);
      this.wheelWorldQuat.multiplyQuaternions(ag.quaternion, this.wheelSpinQuat);
      // 单侧导出的车轮模板轮辐朝 +X（左侧外露），右侧车轮（wx < 0）需绕 Y 轴镜像 180° 并反转滚角，消除右侧轮腔背面剔除透底
      this.rightWheelSpinQuat.setFromAxisAngle(this.xAxis, -ag.wheelAngle);
      this.rightWheelWorldQuat
        .multiplyQuaternions(ag.quaternion, this.yFlipQuat)
        .multiply(this.rightWheelSpinQuat);

      if (ag.kind === 'bus') {
        this.busHullMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busGlassMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busStripeMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busHeadLightMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busTailLightMesh.setMatrixAt(idx, this.dummyMatrix);
        this.busTailLightMesh.setColorAt(
          idx,
          ag.braking ? this.colorBrakeOn : this.colorBrakeDim,
        );
        for (let w = 0; w < 4; w += 1) {
          const [wx, wy, wz] = TrafficBatchRenderer.BUS_WHEEL_OFFSETS[w];
          this.dummyPos.set(wx, wy, wz).applyQuaternion(ag.quaternion).add(ag.position);
          this.dummyMatrix.compose(
            this.dummyPos,
            wx < 0 ? this.rightWheelWorldQuat : this.wheelWorldQuat,
            this.dummyScale,
          );
          this.busWheelMesh.setMatrixAt(idx * 4 + w, this.dummyMatrix);
        }
        this.dummyPos.set(0, 0.04, 0).applyQuaternion(ag.quaternion).add(ag.position);
        this.shadowScale.set(3.2, 1, 10.6);
        this.dummyMatrix.compose(this.dummyPos, ag.quaternion, this.shadowScale);
        this.shadowMesh.setMatrixAt(this.vehicleCount + idx, this.dummyMatrix);
        continue;
      }

      this.hullMesh.setMatrixAt(idx, this.dummyMatrix);
      this.cabinMesh.setMatrixAt(idx, this.dummyMatrix);
      this.headLightMesh.setMatrixAt(idx, this.dummyMatrix);
      this.tailLightMesh.setMatrixAt(idx, this.dummyMatrix);
      if (ag.isTaxi) {
        this.taxiSignMesh.setMatrixAt(idx, this.dummyMatrix);
      } else {
        this.dummyMatrix.compose(ag.position, ag.quaternion, this.zeroScale);
        this.taxiSignMesh.setMatrixAt(idx, this.dummyMatrix);
      }

      this.dummyPos.set(0, 0.04, 0).applyQuaternion(ag.quaternion).add(ag.position);
      this.shadowScale.set(2.35, 1, 5.1);
      this.dummyMatrix.compose(this.dummyPos, ag.quaternion, this.shadowScale);
      this.shadowMesh.setMatrixAt(idx, this.dummyMatrix);

      this.tailLightMesh.setColorAt(idx, ag.braking ? this.colorBrakeOn : this.colorBrakeDim);

      for (let w = 0; w < 4; w += 1) {
        const [wx, wy, wz] = TrafficBatchRenderer.WHEEL_OFFSETS[w];
        this.dummyPos.set(wx, wy, wz).applyQuaternion(ag.quaternion).add(ag.position);
        this.dummyMatrix.compose(
          this.dummyPos,
          wx < 0 ? this.rightWheelWorldQuat : this.wheelWorldQuat,
          this.dummyScale,
        );
        this.wheelMesh.setMatrixAt(idx * 4 + w, this.dummyMatrix);
      }
    }

    for (const mesh of this.managedMeshes) {
      mesh.instanceMatrix.needsUpdate = true;
    }
    if (this.tailLightMesh.instanceColor) {
      this.tailLightMesh.instanceColor.needsUpdate = true;
    }
    if (this.busTailLightMesh.instanceColor) {
      this.busTailLightMesh.instanceColor.needsUpdate = true;
    }
  }

  public dispose(): void {
    for (const mesh of this.managedMeshes) {
      mesh.removeFromParent();
    }
    this.managedMeshes.length = 0;
    for (const item of this.disposables) {
      item.dispose();
    }
    this.disposables.length = 0;
    this.taxiSignMat = null;
    this.headLightMat = null;
    this.tailLightMat = null;
    this.busStripeMat = null;
  }

  /** 为单侧轮辐镂空的车轮网格内侧合批补入实心哑光刹车盘背板，双侧均彻底阻断黄色内翼子板透色 */
  private appendWheelBrakeBacking(wheelGeo: THREE.BufferGeometry): THREE.BufferGeometry {
    const disc = new THREE.CylinderGeometry(0.275, 0.275, 0.09, 18);
    disc.rotateZ(Math.PI * 0.5);
    disc.translate(-0.04, 0, 0);

    const wPos = wheelGeo.getAttribute('position');
    const wNorm = wheelGeo.getAttribute('normal');
    const dPos = disc.getAttribute('position');
    const dNorm = disc.getAttribute('normal');

    const totalVerts = wPos.count + dPos.count;
    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    for (let i = 0; i < wPos.count; i += 1) {
      positions[i * 3] = wPos.getX(i);
      positions[i * 3 + 1] = wPos.getY(i);
      positions[i * 3 + 2] = wPos.getZ(i);
      normals[i * 3] = wNorm.getX(i);
      normals[i * 3 + 1] = wNorm.getY(i);
      normals[i * 3 + 2] = wNorm.getZ(i);
    }
    const base = wPos.count;
    for (let i = 0; i < dPos.count; i += 1) {
      const o = (base + i) * 3;
      positions[o] = dPos.getX(i);
      positions[o + 1] = dPos.getY(i);
      positions[o + 2] = dPos.getZ(i);
      normals[o] = dNorm.getX(i);
      normals[o + 1] = dNorm.getY(i);
      normals[o + 2] = dNorm.getZ(i);
    }

    const indices: number[] = [];
    if (wheelGeo.index) {
      for (let i = 0; i < wheelGeo.index.count; i += 1) {
        indices.push(wheelGeo.index.getX(i));
      }
    } else {
      for (let i = 0; i < wPos.count; i += 1) {
        indices.push(i);
      }
    }
    if (disc.index) {
      for (let i = 0; i < disc.index.count; i += 1) {
        indices.push(base + disc.index.getX(i));
      }
    } else {
      for (let i = 0; i < dPos.count; i += 1) {
        indices.push(base + i);
      }
    }
    disc.dispose();

    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    merged.setIndex(indices);
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    return merged;
  }

  /** 构建带前后双面发光窗与深炭灰侧/顶外壳 UV 映射的出租车顶灯几何体 */
  private buildTaxiRoofSignGeometry(): THREE.BufferGeometry {
    const geo = new THREE.BoxGeometry(0.54, 0.145, 0.21);
    geo.translate(0, 1.14, 0.04);
    const uv = geo.getAttribute('uv');
    // BoxGeometry 6 个面顺序为 +X(0..3), -X(4..7), +Y(8..11), -Y(12..15), +Z(16..19), -Z(20..23)
    // 纹理上半区 [v: 0.5..1.0] 为发光字面，下半区 [v: 0.0..0.46] 为深炭灰金属外壳
    for (let v = 0; v < 16; v += 1) {
      uv.setXY(v, 0.25, 0.2);
    }
    const faceUvs: ReadonlyArray<[number, number]> = [
      [0.02, 0.98],
      [0.98, 0.98],
      [0.02, 0.52],
      [0.98, 0.52],
    ];
    for (let i = 0; i < 4; i += 1) {
      uv.setXY(16 + i, faceUvs[i][0], faceUvs[i][1]);
      uv.setXY(20 + i, faceUvs[i][0], faceUvs[i][1]);
    }
    uv.needsUpdate = true;
    return geo;
  }

  /** 生成重庆「重庆出租 · TAXI」营运灯箱与深色金属外壳双区合图 */
  private createTaxiSignTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      // 下半区：深炭灰金属外壳
      ctx.fillStyle = '#18202c';
      ctx.fillRect(0, 64, 256, 64);

      // 上半区：重庆标志性青绿营运灯箱 + 深色外框与清晰文字
      ctx.fillStyle = '#14202b';
      ctx.fillRect(0, 0, 256, 64);
      const grad = ctx.createLinearGradient(0, 6, 0, 58);
      grad.addColorStop(0, '#5eead4');
      grad.addColorStop(1, '#10b981');
      ctx.fillStyle = grad;
      ctx.fillRect(8, 6, 240, 52);

      ctx.fillStyle = '#062c22';
      ctx.font = 'bold 26px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('重庆出租  TAXI', 128, 33);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
  }

  private extractBakedGeometry(root: THREE.Object3D, nodeName: string): THREE.BufferGeometry {
    const node = root.getObjectByName(nodeName);
    if (!(node instanceof THREE.Mesh)) {
      throw new Error(`AI 车流资产缺少必需的流线车体网格: ${nodeName}`);
    }
    node.updateMatrixWorld(true);
    const src = node.geometry;
    const posAttr = src.getAttribute('position');
    if (!posAttr) {
      throw new Error(`AI 车流网格缺少顶点位置属性: ${nodeName}`);
    }

    // Meshopt/KHR_mesh_quantization 导出的 position 为归一化 Int16Array，必须反量化展开为 Float32Array 再烘焙世界矩阵
    const worldPositions = new Float32Array(posAttr.count * 3);
    const tempVec = new THREE.Vector3();
    for (let i = 0; i < posAttr.count; i += 1) {
      tempVec.fromBufferAttribute(posAttr, i).applyMatrix4(node.matrixWorld);
      worldPositions[i * 3] = tempVec.x;
      worldPositions[i * 3 + 1] = tempVec.y;
      worldPositions[i * 3 + 2] = tempVec.z;
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(worldPositions, 3));

    const normAttr = src.getAttribute('normal');
    if (normAttr) {
      const worldNormals = new Float32Array(normAttr.count * 3);
      const normalMat = new THREE.Matrix3().getNormalMatrix(node.matrixWorld);
      for (let i = 0; i < normAttr.count; i += 1) {
        tempVec.fromBufferAttribute(normAttr, i).applyMatrix3(normalMat).normalize();
        worldNormals[i * 3] = tempVec.x;
        worldNormals[i * 3 + 1] = tempVec.y;
        worldNormals[i * 3 + 2] = tempVec.z;
      }
      out.setAttribute('normal', new THREE.BufferAttribute(worldNormals, 3));
    } else {
      out.computeVertexNormals();
    }

    if (src.index) {
      out.setIndex(src.index.clone());
    }
    out.computeBoundingBox();
    out.computeBoundingSphere();
    return out;
  }
}
