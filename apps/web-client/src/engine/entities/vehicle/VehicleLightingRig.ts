import * as THREE from 'three';

/**
 * 山城超跑真实车灯光影系统
 * 管理车头双聚光灯、克制薄雾体积光锥与动态刹车尾灯；离车驻车时自动降为柔和示宽灯防止过曝烤白场景
 */
export class VehicleLightingRig {
  private readonly headSpotLeft: THREE.SpotLight;
  private readonly headSpotRight: THREE.SpotLight;
  private readonly beamCones: THREE.Mesh[] = [];
  private readonly coneGeo: THREE.BufferGeometry;
  private readonly coneMat: THREE.MeshBasicMaterial;
  private readonly brakePointLight: THREE.PointLight;
  private readonly reverseLampGeo: THREE.BoxGeometry;
  private readonly reverseLampMat: THREE.MeshStandardMaterial;
  private readonly reverseLampMeshes: THREE.Mesh[] = [];

  private readonly headlampMats: THREE.MeshStandardMaterial[] = [];
  private readonly brakelightMats: THREE.MeshStandardMaterial[] = [];

  private smoothedBrakeGlow = 0;
  private smoothedReverseGlow = 0;

  constructor(
    chassisGroup: THREE.Group,
    headlightRoot: THREE.Object3D,
    brakelightRoot: THREE.Object3D,
    headlightOffsets: [number, number, number] = [0.58, -0.06, 2.24],
    brakeLightOffset: [number, number, number] = [0, 0.24, -1.96],
    reverseLampMount?: [number, number, number],
  ) {
    this.headlampMats = this.extractUniqueStandardMaterials(headlightRoot);
    this.brakelightMats = this.extractUniqueStandardMaterials(brakelightRoot);

    const [hx, hy, hz] = headlightOffsets;
    this.headSpotLeft = this.createHeadSpotLight(chassisGroup, hx, hy, hz);
    this.headSpotRight = this.createHeadSpotLight(chassisGroup, -hx, hy, hz);

    // 柔和贴地车灯薄雾光束锥：收窄锥径并轻微下倾，自然铺洒于前方沥青路面
    const coneLength = 6.4;
    const coneGeo = new THREE.ConeGeometry(0.84, coneLength, 20, 8, true);
    coneGeo.translate(0, -coneLength * 0.5, 0);
    coneGeo.rotateX(-Math.PI / 2);

    const posAttr = coneGeo.getAttribute('position');
    const colors = new Float32Array(posAttr.count * 3);
    for (let i = 0; i < posAttr.count; i += 1) {
      const z = posAttr.getZ(i);
      const t = THREE.MathUtils.clamp(z / coneLength, 0, 1);
      const fade = Math.pow(1 - t, 2.4) * Math.min(1, t * 6.5);
      colors[i * 3] = fade;
      colors[i * 3 + 1] = fade * 0.96;
      colors[i * 3 + 2] = fade * 0.86;
    }
    coneGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const coneMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      vertexColors: true,
      transparent: true,
      opacity: 0.055,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.coneGeo = coneGeo;
    this.coneMat = coneMat;

    for (const sideX of [hx, -hx]) {
      const cone = new THREE.Mesh(coneGeo, coneMat);
      cone.position.set(sideX, hy, hz);
      cone.rotation.x = 0.085;
      cone.renderOrder = 4;
      chassisGroup.add(cone);
      this.beamCones.push(cone);
    }

    // 将刹车红光点光源下移至后扩散器下方照射后方沥青路面，杜绝向上直照蓝牌导致牌面泛粉
    this.brakePointLight = new THREE.PointLight('#ff2432', 0, 5.8, 1.85);
    this.brakePointLight.position.set(
      brakeLightOffset[0],
      brakeLightOffset[1] - 0.34,
      brakeLightOffset[2] - 0.28,
    );
    this.brakePointLight.castShadow = false;
    chassisGroup.add(this.brakePointLight);

    // 紧贴尾牌两侧的实体倒车白灯灯组，仅在挂入倒挡后退时点亮
    const [rx, ry, rz] = reverseLampMount ?? [
      0.34,
      brakeLightOffset[1] - 0.13,
      brakeLightOffset[2] - 0.02,
    ];
    this.reverseLampGeo = new THREE.BoxGeometry(0.11, 0.055, 0.018);
    this.reverseLampMat = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      emissive: '#f8fafc',
      emissiveIntensity: 0,
      roughness: 0.18,
      metalness: 0.25,
    });
    for (const sideSign of [-1, 1]) {
      const lamp = new THREE.Mesh(this.reverseLampGeo, this.reverseLampMat);
      lamp.position.set(sideSign * rx, ry, rz);
      chassisGroup.add(lamp);
      this.reverseLampMeshes.push(lamp);
    }
  }

  /** 根据驾驶占座、远光开关、昼夜时段、制动、倒车状态与车头健康系数调制前后灯光 */
  public update(
    dt: number,
    headlightsOn: boolean,
    isDusk: boolean,
    isBraking: boolean,
    occupied: boolean,
    headlightHealthMultiplier = 1,
    isReversing = false,
  ): void {
    const health = THREE.MathUtils.clamp(headlightHealthMultiplier, 0, 1);
    const activeHighBeam = occupied && headlightsOn && health > 0.05;
    const targetSpotIntensity = activeHighBeam ? (isDusk ? 290 : 42) * health : 0;
    // 永久保持 SpotLight.visible = true，仅通过 intensity=0 熄灭，杜绝 WebGPU LightsNode 拓扑变动触发全城管线重编译卡顿
    this.headSpotLeft.intensity = targetSpotIntensity;
    this.headSpotRight.intensity =
      activeHighBeam && health > 0.25 ? targetSpotIntensity * (health < 0.95 ? 0.35 : 1) : 0;

    const showFogBeam = activeHighBeam && isDusk;
    for (let i = 0; i < this.beamCones.length; i += 1) {
      this.beamCones[i].visible = showFogBeam && (i === 0 || health > 0.25);
    }

    const headEmissive =
      (activeHighBeam ? (isDusk ? 2.8 : 1.4) : isDusk && headlightsOn ? 1.05 : 0.16) *
      Math.max(0.15, health);
    for (const mat of this.headlampMats) {
      mat.emissive.set('#fff5de');
      mat.emissiveIntensity = headEmissive;
    }

    const targetBrake = occupied && isBraking ? 1 : 0;
    this.smoothedBrakeGlow = THREE.MathUtils.lerp(
      this.smoothedBrakeGlow,
      targetBrake,
      1 - Math.exp(-18 * Math.max(0.001, dt)),
    );

    const baseTailEmissive = occupied && (headlightsOn || isDusk) ? 0.85 : isDusk ? 0.50 : 0.36;
    const brakeEmissive = THREE.MathUtils.lerp(
      baseTailEmissive,
      1.32,
      this.smoothedBrakeGlow,
    );
    for (const mat of this.brakelightMats) {
      mat.emissive.set('#e11d2e');
      mat.emissiveIntensity = brakeEmissive;
    }

    const baseTailLight = occupied && (headlightsOn || isDusk) ? 1.0 : 0;
    this.brakePointLight.intensity = THREE.MathUtils.lerp(
      baseTailLight,
      3.8,
      this.smoothedBrakeGlow,
    );

    const targetReverse = occupied && isReversing ? 1 : 0;
    this.smoothedReverseGlow = THREE.MathUtils.lerp(
      this.smoothedReverseGlow,
      targetReverse,
      1 - Math.exp(-20 * Math.max(0.001, dt)),
    );
    // 严格控制倒车白灯贴近 1.05 阈值边缘，呈现高亮纯白灯体同时避免屏幕空间 Bloom 晕染污染紧邻的蓝底车牌
    this.reverseLampMat.emissiveIntensity = this.smoothedReverseGlow * (isDusk ? 1.05 : 0.95);
  }

  public dispose(): void {
    this.coneGeo.dispose();
    this.coneMat.dispose();
    this.reverseLampGeo.dispose();
    this.reverseLampMat.dispose();
    for (const lamp of this.reverseLampMeshes) {
      lamp.removeFromParent();
    }
    this.reverseLampMeshes.length = 0;
    for (const cone of this.beamCones) {
      cone.removeFromParent();
    }
    this.beamCones.length = 0;
    this.headSpotLeft.target.removeFromParent();
    this.headSpotLeft.removeFromParent();
    this.headSpotRight.target.removeFromParent();
    this.headSpotRight.removeFromParent();
    this.brakePointLight.removeFromParent();
    for (const mat of this.headlampMats) {
      mat.dispose();
    }
    for (const mat of this.brakelightMats) {
      mat.dispose();
    }
    this.headlampMats.length = 0;
    this.brakelightMats.length = 0;
  }

  private createHeadSpotLight(
    chassisGroup: THREE.Group,
    xOffset: number,
    yOffset: number,
    zOffset: number,
  ): THREE.SpotLight {
    // 适度抬高光源起点并拉近路面落点以增大漫反射入射角，使暗色玄武岩沥青清晰呈现双束远光光斑
    const spot = new THREE.SpotLight('#fff6e4', 0, 82, 0.68, 0.74, 1.22);
    spot.position.set(xOffset, yOffset + 0.34, zOffset);
    spot.castShadow = false;
    spot.visible = true;

    const target = new THREE.Object3D();
    target.position.set(xOffset * 1.15, yOffset - 1.38, zOffset + 13.0);
    chassisGroup.add(target);
    spot.target = target;
    chassisGroup.add(spot);

    return spot;
  }

  private extractUniqueStandardMaterials(root: THREE.Object3D): THREE.MeshStandardMaterial[] {
    const collected: THREE.MeshStandardMaterial[] = [];
    root.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) {
        return;
      }
      const rawList = Array.isArray(node.material) ? node.material : [node.material];
      const clonedList = rawList.map((mat) =>
        mat instanceof THREE.MeshStandardMaterial ? mat.clone() : mat,
      );
      node.material = Array.isArray(node.material) ? clonedList : clonedList[0];
      for (const mat of clonedList) {
        if (mat instanceof THREE.MeshStandardMaterial) {
          collected.push(mat);
        }
      }
    });
    return collected;
  }
}
