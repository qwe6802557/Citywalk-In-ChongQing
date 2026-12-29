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

  private readonly headlampMats: THREE.MeshStandardMaterial[] = [];
  private readonly brakelightMats: THREE.MeshStandardMaterial[] = [];

  private smoothedBrakeGlow = 0;

  constructor(
    chassisGroup: THREE.Group,
    headlightRoot: THREE.Object3D,
    brakelightRoot: THREE.Object3D,
    headlightOffsets: [number, number, number] = [0.58, -0.06, 2.24],
    brakeLightOffset: [number, number, number] = [0, 0.24, -1.96],
  ) {
    this.headlampMats = this.extractUniqueStandardMaterials(headlightRoot);
    this.brakelightMats = this.extractUniqueStandardMaterials(brakelightRoot);

    const [hx, hy, hz] = headlightOffsets;
    this.headSpotLeft = this.createHeadSpotLight(chassisGroup, hx, hy, hz);
    this.headSpotRight = this.createHeadSpotLight(chassisGroup, -hx, hy, hz);

    // 体积感车灯半透明光束锥：起点置于前大灯外侧避免穿出车身侧翼，沿轴向二次方衰减自然融于江雾
    const coneLength = 7.2;
    const coneGeo = new THREE.ConeGeometry(1.18, coneLength, 20, 8, true);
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
      opacity: 0.085,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.coneGeo = coneGeo;
    this.coneMat = coneMat;

    for (const sideX of [hx, -hx]) {
      const cone = new THREE.Mesh(coneGeo, coneMat);
      cone.position.set(sideX, hy, hz);
      cone.rotation.x = 0.05;
      cone.renderOrder = 4;
      chassisGroup.add(cone);
      this.beamCones.push(cone);
    }

    this.brakePointLight = new THREE.PointLight('#ff2432', 0, 7.5, 1.8);
    this.brakePointLight.position.set(
      brakeLightOffset[0],
      brakeLightOffset[1],
      brakeLightOffset[2],
    );
    this.brakePointLight.castShadow = false;
    chassisGroup.add(this.brakePointLight);
  }

  /** 根据驾驶占座、远光开关、昼夜时段、制动状态与车头健康系数调制前后灯光 */
  public update(
    dt: number,
    headlightsOn: boolean,
    isDusk: boolean,
    isBraking: boolean,
    occupied: boolean,
    headlightHealthMultiplier = 1,
  ): void {
    const health = THREE.MathUtils.clamp(headlightHealthMultiplier, 0, 1);
    const activeHighBeam = occupied && headlightsOn && health > 0.05;
    const targetSpotIntensity = activeHighBeam ? (isDusk ? 92 : 24) * health : 0;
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

    const baseTailEmissive = occupied && (headlightsOn || isDusk) ? 1.05 : isDusk ? 0.55 : 0.22;
    const brakeEmissive = THREE.MathUtils.lerp(
      baseTailEmissive,
      3.1,
      this.smoothedBrakeGlow,
    );
    for (const mat of this.brakelightMats) {
      mat.emissive.set('#e11d2e');
      mat.emissiveIntensity = brakeEmissive;
    }

    const baseTailLight = occupied && (headlightsOn || isDusk) ? 1.4 : 0;
    this.brakePointLight.intensity = THREE.MathUtils.lerp(
      baseTailLight,
      9.8,
      this.smoothedBrakeGlow,
    );
  }

  public dispose(): void {
    this.coneGeo.dispose();
    this.coneMat.dispose();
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
    const spot = new THREE.SpotLight('#fff6e4', 0, 64, 0.52, 0.72, 1.65);
    spot.position.set(xOffset, yOffset, zOffset);
    spot.castShadow = false;
    spot.visible = true;

    const target = new THREE.Object3D();
    target.position.set(xOffset * 1.1, yOffset - 1.15, zOffset + 24.0);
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
