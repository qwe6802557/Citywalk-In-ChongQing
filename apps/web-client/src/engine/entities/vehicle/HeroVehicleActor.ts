import * as THREE from 'three';
import type { AssetLoader } from '@/engine/core/AssetLoader';
import { createContactShadowDecal } from '@/engine/entities/ContactShadowDecal';
import {
  DRIVABLE_VEHICLES,
  tupleToVec3,
  type DrivableVehicleId,
  type DrivableVehicleSpec,
} from '@/engine/entities/vehicle/VehicleCatalog';
import {
  VehicleDamageSystem,
  type VehicleImpactEvent,
} from '@/engine/entities/vehicle/VehicleDamageSystem';
import {
  VehicleDoorRig,
  type VehicleDoorSide,
} from '@/engine/entities/vehicle/VehicleDoorRig';
import { VehicleDriftFx } from '@/engine/entities/vehicle/VehicleDriftFx';
import { VehicleLightingRig } from '@/engine/entities/vehicle/VehicleLightingRig';
import type { VehicleSyncPayload } from '@/engine/entities/vehicle/VehicleTypes';

interface MountedVehicleRig {
  spec: DrivableVehicleSpec;
  chassisTiltGroup: THREE.Group;
  contactShadow: THREE.Mesh;
  wheelPivots: THREE.Group[];
  wheelSpinGroups: THREE.Group[];
  lightingRig: VehicleLightingRig;
  doorRig: VehicleDoorRig;
  deformableRoots: THREE.Object3D[];
  extraDisposables: Array<() => void>;
}

/**
 * 承载主角可驾驶多车种实体管理器（山城超跑 / 黄色法拉利出租 / 硬派越野 SUV / 山城 461 路公交）
 * 集成按需缓存热切换、四轮独立悬挂转向、真实 A 柱铰链车门、双聚光车灯、漂移胎印烟尘及 GTA5 级车损变形反馈
 */
export class HeroVehicleActor {
  public readonly root = new THREE.Group();

  private readonly rigCache = new Map<string, MountedVehicleRig>();
  private activeRig: MountedVehicleRig | null = null;
  private driftFx: VehicleDriftFx | null = null;
  private damageSystem: VehicleDamageSystem | null = null;

  private prevForwardSpeedMs = 0;
  private smoothedPitch = 0;
  private smoothedRoll = 0;

  public async load(
    scene: THREE.Scene,
    assetLoader: AssetLoader,
    initialSpec: DrivableVehicleSpec = DRIVABLE_VEHICLES[0],
  ): Promise<void> {
    this.driftFx = new VehicleDriftFx(scene);
    this.damageSystem = new VehicleDamageSystem(scene);
    scene.add(this.root);
    await this.switchVehicle(initialSpec, assetLoader);
  }

  /** 热切换至指定车种（已加载车种直接复用缓存，零重复解析开销并自动重置车损与胎印） */
  public async switchVehicle(
    spec: DrivableVehicleSpec,
    assetLoader: AssetLoader,
  ): Promise<void> {
    if (this.activeRig?.spec.id === spec.id) {
      return;
    }

    if (this.activeRig) {
      this.detachRig(this.activeRig);
    }

    let rig = this.rigCache.get(spec.id);
    if (!rig) {
      rig = await this.buildRigFromGlb(spec, assetLoader);
      this.rigCache.set(spec.id, rig);
    }

    this.attachRig(rig);
    this.activeRig = rig;
    this.prevForwardSpeedMs = 0;
    this.smoothedPitch = 0;
    this.smoothedRoll = 0;
    this.driftFx?.resetTrails();
    this.damageSystem?.bindVehicleTarget(
      this.root,
      rig.deformableRoots,
      spec.durabilityFactor,
      spec.hoodSmokeLocalPos,
    );
  }

  public getActiveSpec(): DrivableVehicleSpec {
    return this.activeRig?.spec ?? DRIVABLE_VEHICLES[0];
  }

  public applyImpact(event: VehicleImpactEvent): void {
    this.damageSystem?.applyImpact(event);
  }

  public repairVehicle(): void {
    this.damageSystem?.repair();
  }

  public getIntegrity(): number {
    return this.damageSystem?.getIntegrity() ?? 100;
  }

  public getEnginePowerMultiplier(): number {
    return this.damageSystem?.getEnginePowerMultiplier() ?? 1.0;
  }

  public resetEffects(): void {
    this.driftFx?.resetTrails();
  }

  public pulseBoardingDip(side: VehicleDoorSide, strength = 1): void {
    this.activeRig?.doorRig.pulseSuspensionRoll(side, strength);
  }

  public getDoorWorldPosition(side: VehicleDoorSide, out: THREE.Vector3): THREE.Vector3 {
    if (this.activeRig) {
      return this.activeRig.doorRig.getDoorWorldPosition(side, out);
    }
    return out.copy(this.root.position);
  }

  public dispose(): void {
    for (const rig of this.rigCache.values()) {
      rig.lightingRig.dispose();
      rig.contactShadow.geometry.dispose();
      (rig.contactShadow.material as THREE.Material).dispose();
      for (const cleanup of rig.extraDisposables) {
        cleanup();
      }
    }
    this.rigCache.clear();
    this.activeRig = null;
    this.driftFx?.dispose();
    this.driftFx = null;
    this.damageSystem?.dispose();
    this.damageSystem = null;
  }

  public update(payload: VehicleSyncPayload): void {
    const rig = this.activeRig;
    if (!rig) {
      return;
    }

    this.root.position.copy(payload.position);
    this.root.quaternion.copy(payload.quaternion);

    for (let i = 0; i < payload.wheels.length && i < rig.wheelPivots.length; i += 1) {
      const w = payload.wheels[i];
      const pivot = rig.wheelPivots[i];
      pivot.position.set(
        w.connection.x,
        w.connection.y - w.suspensionLength,
        w.connection.z,
      );
      pivot.rotation.y = w.steering;
      rig.wheelSpinGroups[i].rotation.x = w.rotation;
    }

    const safeDt = Math.max(0.001, payload.dt);
    const accelMs2 =
      payload.dt > 0.0005
        ? THREE.MathUtils.clamp(
            (payload.forwardSpeedMs - this.prevForwardSpeedMs) / safeDt,
            -18,
            14,
          )
        : 0;
    this.prevForwardSpeedMs = payload.forwardSpeedMs;

    const targetPitch = THREE.MathUtils.clamp(-accelMs2 * 0.0028, -0.038, 0.042);
    const lateralFactor = payload.steering * payload.forwardSpeedMs;
    const targetRoll = THREE.MathUtils.clamp(lateralFactor * 0.0042, -0.052, 0.052);

    const smoothAlpha = 1 - Math.exp(-10 * safeDt);
    this.smoothedPitch = THREE.MathUtils.lerp(this.smoothedPitch, targetPitch, smoothAlpha);
    this.smoothedRoll = THREE.MathUtils.lerp(this.smoothedRoll, targetRoll, smoothAlpha);
    const doorDipRoll = rig.doorRig.update(
      safeDt,
      payload.doorLeftTarget,
      payload.doorRightTarget,
    );
    rig.chassisTiltGroup.rotation.set(
      this.smoothedPitch,
      0,
      this.smoothedRoll + doorDipRoll,
    );

    const headlightHealth = this.damageSystem?.getHeadlightHealthMultiplier() ?? 1;
    const isReversing = payload.occupied && payload.forwardSpeedMs < -0.55;
    rig.lightingRig.update(
      safeDt,
      payload.headlightsOn,
      payload.isDusk,
      payload.isBraking,
      payload.occupied,
      headlightHealth,
      isReversing,
    );
    this.driftFx?.update({
      dt: safeDt,
      wheels: payload.wheels,
      speedKmh: payload.speedKmh,
      lateralSlipMs: payload.lateralSlipMs,
      isBraking: payload.isBraking,
      isHandbraking: payload.isHandbraking,
      occupied: payload.occupied,
      isDusk: payload.isDusk,
      cameraQuaternion: payload.cameraQuaternion,
    });
    this.damageSystem?.update(
      safeDt,
      payload.position,
      payload.quaternion,
      payload.cameraQuaternion,
    );
  }

  private async buildRigFromGlb(
    spec: DrivableVehicleSpec,
    assetLoader: AssetLoader,
  ): Promise<MountedVehicleRig> {
    const gltf = await assetLoader.loadModelGlb(spec.modelUrl);

    const hsl = { h: 0, s: 0, l: 0 };
    gltf.scene.traverse((node) => {
      if (node instanceof THREE.Mesh) {
        node.castShadow = true;
        node.receiveShadow = true;
        // 增强车漆与金属件环境反射并轻抬暗碳纤维车身亮度下限，兼顾夜景立体轮廓与正午背光细节
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for (const m of mats) {
          if (m instanceof THREE.MeshStandardMaterial) {
            m.envMapIntensity = Math.max(m.envMapIntensity, 1.65);
            const matName = m.name.toLowerCase();
            // 提升硬派越野车、黄的出租与 461 观光公交玻璃的深色隐私反光质感，消除灰哑或发白透底观感
            if (spec.id === 'offroad_suv' && matName.includes('glass')) {
              m.color.set('#0e2236');
              m.opacity = 0.86;
              m.roughness = 0.04;
              m.metalness = 0.88;
              m.envMapIntensity = 2.4;
            }
            if (spec.id === 'yellow_taxi' && matName.includes('glass')) {
              m.color.set('#0d1e30');
              m.roughness = 0.04;
              m.metalness = 0.86;
              m.envMapIntensity = 2.3;
            }
            if (spec.id === 'mountain_bus' && matName.includes('glass')) {
              m.color.set('#0c1e32');
              m.opacity = 0.78;
              m.roughness = 0.05;
              m.metalness = 0.82;
              m.envMapIntensity = 2.2;
            }
            // 压暗黄的出租车 GLB 原生顶灯底壳自发光，避免其过曝糊白遮盖高清「TAXI · 重庆出租」贴花
            if (spec.id === 'yellow_taxi' && m.name.includes('Taxi_GreenSign')) {
              m.color.set('#04543e');
              m.emissive.set('#059669');
              m.emissiveIntensity = 0.16;
              m.roughness = 0.5;
              m.envMapIntensity = 0.35;
            }
            // 消除出租车 GLB 残留纯蓝空牌位(License.007)与纯白发光翼镜(Mirror.007)，以及公交车旧空白绿牌槽
            if (spec.id === 'yellow_taxi' && m.name.startsWith('License')) {
              m.color.set('#14181f');
              m.roughness = 0.72;
              m.metalness = 0.14;
            }
            if (spec.id === 'yellow_taxi' && m.name.startsWith('Mirror')) {
              m.emissive.set('#000000');
              m.emissiveIntensity = 0;
              m.color.set('#181e28');
              m.roughness = 0.56;
              m.metalness = 0.14;
              m.envMapIntensity = 0.45;
            }
            if (spec.id === 'mountain_bus' && m.name.includes('NEVPlate')) {
              m.color.set('#14181f');
              m.roughness = 0.68;
              m.metalness = 0.18;
            }
            if (!matName.includes('tire') && !matName.includes('rubber') && !matName.includes('glass')) {
              m.color.getHSL(hsl);
              if (hsl.l < 0.11) {
                m.color.setHSL(hsl.h, hsl.s, 0.13);
              }
              // 关闭超跑翼镜自带纯白自发光(PaletteMaterial008)，压暗后扩散器残留空白车牌槽(PaletteMaterial007)并收敛过度清漆反光
              if (spec.id === 'supercar' && m.name === 'PaletteMaterial008') {
                m.emissive.set('#000000');
                m.emissiveIntensity = 0;
                m.color.set('#202733');
                m.roughness = 0.34;
                m.metalness = 0.45;
              }
              if (spec.id === 'supercar' && m.name === 'PaletteMaterial007') {
                m.map = null;
                m.color.set('#14181f');
                m.roughness = 0.72;
                m.metalness = 0.15;
                if (m instanceof THREE.MeshPhysicalMaterial) {
                  m.clearcoat = 0;
                }
                m.needsUpdate = true;
              }
              if (spec.id === 'supercar' && m instanceof THREE.MeshPhysicalMaterial && m.clearcoat > 0.2) {
                m.clearcoat = Math.min(m.clearcoat, 0.28);
                m.clearcoatRoughness = Math.max(m.clearcoatRoughness, 0.22);
                m.envMapIntensity = 1.05;
              }
            }
          }
        }
      }
    });

    const chassisNode = gltf.scene.getObjectByName('Chassis_Body');
    const doorLeftNode = gltf.scene.getObjectByName('Door_L');
    const doorRightNode = gltf.scene.getObjectByName('Door_R');
    const headlightNode = gltf.scene.getObjectByName('Lamp_Headlights');
    const brakelightNode = gltf.scene.getObjectByName('Lamp_Brakelights');
    const wheelTemplateL = gltf.scene.getObjectByName('Wheel_Unit_L');
    const wheelTemplateR = gltf.scene.getObjectByName('Wheel_Unit_R');

    if (
      !chassisNode ||
      !doorLeftNode ||
      !doorRightNode ||
      !headlightNode ||
      !brakelightNode ||
      !wheelTemplateL ||
      !wheelTemplateR
    ) {
      throw new Error(`载具 GLB (${spec.modelUrl}) 缺少必需的车身、左右车门、车灯或独立车轮节点`);
    }

    const chassisTiltGroup = new THREE.Group();
    chassisTiltGroup.add(chassisNode, headlightNode, brakelightNode);
    const extraDisposables: Array<() => void> = [];
    if (spec.id === 'yellow_taxi') {
      this.mountTaxiRoofSignDecals(chassisTiltGroup, chassisNode, extraDisposables);
    }
    const plateMount = this.mountRearLicensePlate(
      chassisTiltGroup,
      chassisNode,
      spec,
      extraDisposables,
    );
    if (spec.id === 'mountain_bus') {
      this.mountBusRearDetails(
        chassisTiltGroup,
        plateMount ? plateMount.rearZ : -4.82,
        extraDisposables,
      );
    }

    const doorRig = new VehicleDoorRig(
      chassisTiltGroup,
      doorLeftNode,
      doorRightNode,
      tupleToVec3(spec.doorHingeLeft),
      tupleToVec3(spec.doorHingeRight),
      spec.doorMaxOpenDeg,
    );

    const lightingRig = new VehicleLightingRig(
      chassisTiltGroup,
      headlightNode,
      brakelightNode,
      spec.headlightOffsets,
      spec.brakeLightOffset,
      plateMount
        ? [spec.id === 'mountain_bus' ? 0.52 : 0.42, plateMount.plateY, plateMount.rearZ - 0.004]
        : undefined,
    );

    const wheelPivots: THREE.Group[] = [];
    const wheelSpinGroups: THREE.Group[] = [];
    const wheelSides: Array<'R' | 'L'> = ['R', 'L', 'R', 'L'];
    for (const side of wheelSides) {
      const pivot = new THREE.Group();
      const spinGroup = new THREE.Group();
      const wheelClone = (side === 'L' ? wheelTemplateL : wheelTemplateR).clone(true);
      wheelClone.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
        }
      });
      spinGroup.add(wheelClone);
      pivot.add(spinGroup);
      wheelPivots.push(pivot);
      wheelSpinGroups.push(spinGroup);
    }

    const contactShadow = createContactShadowDecal(
      spec.colliderHalfExtents[0] * 2.55,
      spec.colliderHalfExtents[2] * 2.35,
      0.84,
    );
    contactShadow.position.y = -(spec.colliderHalfExtents[1] + spec.wheelRadius * 0.55) + 0.05;

    return {
      spec,
      chassisTiltGroup,
      contactShadow,
      wheelPivots,
      wheelSpinGroups,
      lightingRig,
      doorRig,
      deformableRoots: [chassisNode, doorLeftNode, doorRightNode],
      extraDisposables,
    };
  }

  /** 为重庆「黄色法拉利」出租车顶灯前后立面叠加高清「重庆出租 · TAXI」自发光标识牌 */
  private mountTaxiRoofSignDecals(
    chassisTiltGroup: THREE.Group,
    chassisNode: THREE.Object3D,
    disposables: Array<() => void>,
  ): void {
    chassisTiltGroup.updateMatrixWorld(true);
    const invChassis = new THREE.Matrix4().copy(chassisTiltGroup.matrixWorld).invert();
    const box = new THREE.Box3();
    let foundRoofSign = false;
    chassisNode.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const hasTaxiMat = mats.some((m) => m?.name?.includes('Taxi_GreenSign'));
      if (!hasTaxiMat) {
        return;
      }
      node.geometry.computeBoundingBox();
      if (!node.geometry.boundingBox) {
        return;
      }
      const localToChassis = new THREE.Matrix4().multiplyMatrices(invChassis, node.matrixWorld);
      const meshBox = node.geometry.boundingBox.clone().applyMatrix4(localToChassis);
      box.union(meshBox);
      foundRoofSign = true;
    });
    if (!foundRoofSign || box.isEmpty()) {
      return;
    }

    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 144;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
    grad.addColorStop(0, '#024c38');
    grad.addColorStop(1, '#013224');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 9;
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(1, 24, 18, 0.95)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 62px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillText('TAXI · 重庆出租', canvas.width * 0.5, canvas.height * 0.53);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    const mat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: tex,
      emissive: '#34d399',
      emissiveMap: tex,
      // 严控贴花自发光与环境反射远低于 1.1 Bloom 阈值，确保晴朗正午与暮色下文字均锐利高对比
      emissiveIntensity: 0.28,
      roughness: 0.52,
      metalness: 0.04,
      envMapIntensity: 0.26,
    });
    const planeW = Math.max(0.46, size.x * 0.94);
    const planeH = Math.max(0.11, size.y * 0.88);
    const geo = new THREE.PlaneGeometry(planeW, planeH);

    const frontMesh = new THREE.Mesh(geo, mat);
    frontMesh.position.set(center.x, center.y, center.z + size.z * 0.5 + 0.008);
    const backMesh = new THREE.Mesh(geo, mat);
    backMesh.position.set(center.x, center.y, center.z - size.z * 0.5 - 0.008);
    backMesh.rotation.y = Math.PI;
    chassisTiltGroup.add(frontMesh, backMesh);

    disposables.push(() => {
      geo.dispose();
      mat.dispose();
      tex.dispose();
    });
  }

  /** 为 461 路山城观光公交补全尾窗路牌 LED、天光反光隐私后窗、深灰发动机散热百叶格栅与重庆公交金属铭牌 */
  private mountBusRearDetails(
    chassisTiltGroup: THREE.Group,
    rearSurfaceZ: number,
    disposables: Array<() => void>,
  ): void {
    const flushZ = Math.min(-4.812, rearSurfaceZ - 0.006);

    const ledCanvas = document.createElement('canvas');
    ledCanvas.width = 512;
    ledCanvas.height = 96;
    const ledCtx = ledCanvas.getContext('2d');
    if (ledCtx) {
      ledCtx.fillStyle = '#090d14';
      ledCtx.fillRect(0, 0, ledCanvas.width, ledCanvas.height);
      ledCtx.strokeStyle = '#1e293b';
      ledCtx.lineWidth = 5;
      ledCtx.strokeRect(4, 4, ledCanvas.width - 8, ledCanvas.height - 8);
      ledCtx.fillStyle = '#fbbf24';
      ledCtx.textAlign = 'center';
      ledCtx.textBaseline = 'middle';
      ledCtx.font = '800 44px "Microsoft YaHei", "PingFang SC", sans-serif';
      ledCtx.fillText('461  解放碑 ⇄ 朝天门', ledCanvas.width * 0.5, ledCanvas.height * 0.52);
    }
    const ledTex = new THREE.CanvasTexture(ledCanvas);
    ledTex.colorSpace = THREE.SRGBColorSpace;
    ledTex.anisotropy = 8;
    const ledGeo = new THREE.PlaneGeometry(1.52, 0.24);
    const ledMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: ledTex,
      emissive: '#f59e0b',
      emissiveMap: ledTex,
      emissiveIntensity: 0.65,
      roughness: 0.32,
      metalness: 0.15,
    });
    const ledMesh = new THREE.Mesh(ledGeo, ledMat);
    ledMesh.position.set(0, 1.69, flushZ);
    ledMesh.rotation.y = Math.PI;

    // 垂直后挡风玻璃绘制晴空天际渐变反光与斜向高光带，避免纯垂直镜面仅反射暗路面而发黑
    const glassCanvas = document.createElement('canvas');
    glassCanvas.width = 512;
    glassCanvas.height = 256;
    const glassCtx = glassCanvas.getContext('2d');
    if (glassCtx) {
      const skyGrad = glassCtx.createLinearGradient(0, 0, 0, glassCanvas.height);
      skyGrad.addColorStop(0.0, '#4f83ad');
      skyGrad.addColorStop(0.32, '#284c70');
      skyGrad.addColorStop(0.66, '#13273d');
      skyGrad.addColorStop(1.0, '#0a1626');
      glassCtx.fillStyle = skyGrad;
      glassCtx.fillRect(0, 0, glassCanvas.width, glassCanvas.height);

      // 柔和斜向玻璃掠射反光条纹，模拟高光曲面车窗质感
      glassCtx.save();
      glassCtx.fillStyle = 'rgba(219, 234, 254, 0.20)';
      glassCtx.beginPath();
      glassCtx.moveTo(72, 0);
      glassCtx.lineTo(156, 0);
      glassCtx.lineTo(54, glassCanvas.height);
      glassCtx.lineTo(-10, glassCanvas.height);
      glassCtx.closePath();
      glassCtx.fill();
      glassCtx.fillStyle = 'rgba(186, 230, 253, 0.11)';
      glassCtx.beginPath();
      glassCtx.moveTo(180, 0);
      glassCtx.lineTo(222, 0);
      glassCtx.lineTo(126, glassCanvas.height);
      glassCtx.lineTo(94, glassCanvas.height);
      glassCtx.closePath();
      glassCtx.fill();
      glassCtx.restore();

      // 清晰高对比银灰后雨刮臂与刮片
      glassCtx.strokeStyle = '#cbd5e1';
      glassCtx.lineWidth = 7;
      glassCtx.lineCap = 'round';
      glassCtx.beginPath();
      glassCtx.moveTo(256, 240);
      glassCtx.lineTo(352, 168);
      glassCtx.stroke();
      glassCtx.strokeStyle = '#1e293b';
      glassCtx.lineWidth = 4;
      glassCtx.beginPath();
      glassCtx.moveTo(314, 196);
      glassCtx.lineTo(384, 144);
      glassCtx.stroke();
      glassCtx.fillStyle = '#94a3b8';
      glassCtx.beginPath();
      glassCtx.arc(256, 240, 10, 0, Math.PI * 2);
      glassCtx.fill();
    }
    const rearGlassTex = new THREE.CanvasTexture(glassCanvas);
    rearGlassTex.colorSpace = THREE.SRGBColorSpace;
    rearGlassTex.anisotropy = 8;

    const glassFrameGeo = new THREE.BoxGeometry(2.08, 0.98, 0.018);
    const glassFrameMat = new THREE.MeshStandardMaterial({
      color: '#111827',
      roughness: 0.52,
      metalness: 0.35,
    });
    const glassFrameMesh = new THREE.Mesh(glassFrameGeo, glassFrameMat);
    glassFrameMesh.position.set(0, 1.06, flushZ + 0.008);

    const rearGlassGeo = new THREE.PlaneGeometry(1.98, 0.88);
    const rearGlassMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: rearGlassTex,
      roughness: 0.08,
      metalness: 0.38,
      envMapIntensity: 1.85,
    });
    const rearGlassMesh = new THREE.Mesh(rearGlassGeo, rearGlassMat);
    rearGlassMesh.position.set(0, 1.06, flushZ - 0.004);
    rearGlassMesh.rotation.y = Math.PI;

    const louverCanvas = document.createElement('canvas');
    louverCanvas.width = 512;
    louverCanvas.height = 160;
    const louverCtx = louverCanvas.getContext('2d');
    if (louverCtx) {
      louverCtx.fillStyle = '#0f172a';
      louverCtx.fillRect(0, 0, louverCanvas.width, louverCanvas.height);
      louverCtx.strokeStyle = '#64748b';
      louverCtx.lineWidth = 8;
      louverCtx.strokeRect(4, 4, louverCanvas.width - 8, louverCanvas.height - 8);
      for (let y = 18; y < louverCanvas.height - 16; y += 18) {
        louverCtx.fillStyle = '#020617';
        louverCtx.fillRect(20, y, louverCanvas.width - 40, 8);
        louverCtx.fillStyle = '#94a3b8';
        louverCtx.fillRect(20, y + 8, louverCanvas.width - 40, 5);
      }
    }
    const louverTex = new THREE.CanvasTexture(louverCanvas);
    louverTex.colorSpace = THREE.SRGBColorSpace;
    louverTex.anisotropy = 8;
    const louverGeo = new THREE.PlaneGeometry(1.72, 0.28);
    const louverMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: louverTex,
      roughness: 0.44,
      metalness: 0.48,
    });
    // 紧贴实测尾门最外表面前方 14mm，杜绝被下方蓝色保险杠或 NEVPlate 槽遮挡
    const louverMesh = new THREE.Mesh(louverGeo, louverMat);
    louverMesh.position.set(0, -0.12, rearSurfaceZ - 0.015);
    louverMesh.rotation.y = Math.PI;

    const badgeCanvas = document.createElement('canvas');
    badgeCanvas.width = 384;
    badgeCanvas.height = 72;
    const badgeCtx = badgeCanvas.getContext('2d');
    if (badgeCtx) {
      badgeCtx.fillStyle = '#0f2847';
      badgeCtx.fillRect(0, 0, badgeCanvas.width, badgeCanvas.height);
      badgeCtx.strokeStyle = '#f59e0b';
      badgeCtx.lineWidth = 4;
      badgeCtx.strokeRect(3, 3, badgeCanvas.width - 6, badgeCanvas.height - 6);
      badgeCtx.fillStyle = '#f8fafc';
      badgeCtx.textAlign = 'center';
      badgeCtx.textBaseline = 'middle';
      badgeCtx.font = '800 32px "Microsoft YaHei", "PingFang SC", sans-serif';
      badgeCtx.fillText('重庆公交 · 461 路', badgeCanvas.width * 0.5, badgeCanvas.height * 0.52);
    }
    const badgeTex = new THREE.CanvasTexture(badgeCanvas);
    badgeTex.colorSpace = THREE.SRGBColorSpace;
    badgeTex.anisotropy = 8;
    const badgeGeo = new THREE.PlaneGeometry(0.76, 0.14);
    const badgeMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: badgeTex,
      roughness: 0.42,
      metalness: 0.35,
    });
    const badgeMesh = new THREE.Mesh(badgeGeo, badgeMat);
    badgeMesh.position.set(0, 0.42, flushZ - 0.004);
    badgeMesh.rotation.y = Math.PI;

    chassisTiltGroup.add(
      ledMesh,
      glassFrameMesh,
      rearGlassMesh,
      louverMesh,
      badgeMesh,
    );
    disposables.push(() => {
      ledGeo.dispose();
      ledMat.dispose();
      ledTex.dispose();
      glassFrameGeo.dispose();
      glassFrameMat.dispose();
      rearGlassGeo.dispose();
      rearGlassMat.dispose();
      rearGlassTex.dispose();
      louverGeo.dispose();
      louverMat.dispose();
      louverTex.dispose();
      badgeGeo.dispose();
      badgeMat.dispose();
      badgeTex.dispose();
    });
  }

  /** 为 4 款重庆可驾驶载具精准贴合实尺寸「渝A」蓝色金属车牌（按尾门表面点云采样 Z 值杜绝穿模或悬空） */
  private mountRearLicensePlate(
    chassisTiltGroup: THREE.Group,
    chassisNode: THREE.Object3D,
    spec: DrivableVehicleSpec,
    disposables: Array<() => void>,
  ): { plateY: number; rearZ: number } | null {
    const plateNumbers: Record<DrivableVehicleId, string> = {
      supercar: '渝A·88888',
      yellow_taxi: '渝A·T6688',
      offroad_suv: '渝A·99999',
      mountain_bus: '渝A·00461',
    };
    const plateY =
      spec.id === 'supercar'
        ? -0.12
        : spec.id === 'offroad_suv'
          ? -0.06
          : spec.id === 'mountain_bus'
            ? spec.brakeLightOffset[1] - 0.14
            : spec.brakeLightOffset[1] - 0.13;

    chassisTiltGroup.updateMatrixWorld(true);
    const invChassis = new THREE.Matrix4().copy(chassisTiltGroup.matrixWorld).invert();
    const localToChassis = new THREE.Matrix4();
    const v = new THREE.Vector3();
    let minRearZ = Infinity;

    const sampleRearZ = (yTolerance: number): void => {
      chassisNode.traverse((node) => {
        if (!(node instanceof THREE.Mesh)) {
          return;
        }
        const pos = node.geometry.getAttribute('position');
        if (!pos) {
          return;
        }
        localToChassis.multiplyMatrices(invChassis, node.matrixWorld);
        for (let i = 0; i < pos.count; i += 1) {
          v.fromBufferAttribute(pos, i).applyMatrix4(localToChassis);
          if (Math.abs(v.x) <= 0.28 && Math.abs(v.y - plateY) <= yTolerance && v.z < minRearZ) {
            minRearZ = v.z;
          }
        }
      });
    };

    sampleRearZ(0.16);
    if (!Number.isFinite(minRearZ)) {
      sampleRearZ(0.4);
    }
    const rearZ = Number.isFinite(minRearZ) ? minRearZ - 0.014 : spec.brakeLightOffset[2] - 0.04;

    const canvas = document.createElement('canvas');
    canvas.width = 440;
    canvas.height = 140;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return null;
    }

    const plateBg = ctx.createLinearGradient(0, 0, 0, canvas.height);
    plateBg.addColorStop(0, '#153e9b');
    plateBg.addColorStop(1, '#0f2c73');
    ctx.fillStyle = plateBg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 7;
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '800 66px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillText(plateNumbers[spec.id], canvas.width * 0.5, canvas.height * 0.54);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;

    const plateGeo = new THREE.PlaneGeometry(0.44, 0.14);
    // 使用低增益无受光基础材质彻底免疫紧邻后扩散器刹车红光点光源的 1/r² 泛粉溢色，同时严格低于 1.1 Bloom 阈值保持锐利纯正钴蓝白字
    const plateMat = new THREE.MeshBasicMaterial({
      color: '#cfdcf2',
      map: tex,
    });
    const plateMesh = new THREE.Mesh(plateGeo, plateMat);
    plateMesh.position.set(0, plateY, rearZ - 0.008);
    plateMesh.rotation.y = Math.PI;

    const frameGeo = new THREE.BoxGeometry(0.46, 0.16, 0.012);
    const frameMat = new THREE.MeshStandardMaterial({
      color: '#111827',
      roughness: 0.45,
      metalness: 0.5,
    });
    const frameMesh = new THREE.Mesh(frameGeo, frameMat);
    frameMesh.position.set(0, plateY, rearZ);

    chassisTiltGroup.add(frameMesh, plateMesh);
    disposables.push(() => {
      plateGeo.dispose();
      plateMat.dispose();
      tex.dispose();
      frameGeo.dispose();
      frameMat.dispose();
    });
    return { plateY, rearZ };
  }

  private attachRig(rig: MountedVehicleRig): void {
    this.root.add(rig.chassisTiltGroup, rig.contactShadow);
    for (const pivot of rig.wheelPivots) {
      this.root.add(pivot);
    }
  }

  private detachRig(rig: MountedVehicleRig): void {
    this.root.remove(rig.chassisTiltGroup, rig.contactShadow);
    for (const pivot of rig.wheelPivots) {
      this.root.remove(pivot);
    }
  }
}
