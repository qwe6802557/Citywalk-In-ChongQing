import * as THREE from 'three';

/**
 * 山城越野 SUV 真实车灯光影系统
 * 管理车头双聚光灯（夜间真实照亮山城坡道与前方 AI 车辆）、薄雾体积光锥与动态贯穿式刹车尾灯
 */
export class VehicleLightingRig {
  private readonly headSpotLeft: THREE.SpotLight;
  private readonly headSpotRight: THREE.SpotLight;
  private readonly beamCones: THREE.Mesh[] = [];
  private readonly brakePointLight: THREE.PointLight;

  private readonly headlampMats: THREE.MeshStandardMaterial[] = [];
  private readonly brakelightMats: THREE.MeshStandardMaterial[] = [];

  private smoothedBrakeGlow = 0;

  constructor(
    chassisGroup: THREE.Group,
    headlightRoot: THREE.Object3D,
    brakelightRoot: THREE.Object3D,
  ) {
    this.headlampMats = this.extractUniqueStandardMaterials(headlightRoot);
    this.brakelightMats = this.extractUniqueStandardMaterials(brakelightRoot);

    // 真实双车头聚光灯（精准对齐 Khronos 细长 LED 前大灯透镜坐标，向山城坡道微倾投射 72m 远光）
    this.headSpotLeft = this.createHeadSpotLight(chassisGroup, 0.62);
    this.headSpotRight = this.createHeadSpotLight(chassisGroup, -0.62);

    // 江雾暮色体积感车灯半透明光束锥：沿光束轴向做顶点色二次方衰减，在 AdditiveBlending 下自然融于夜雾无硬边
    const coneLength = 8.4;
    const coneGeo = new THREE.ConeGeometry(1.38, coneLength, 20, 8, true);
    coneGeo.translate(0, -coneLength * 0.5, 0);
    coneGeo.rotateX(-Math.PI / 2);

    const posAttr = coneGeo.getAttribute('position');
    const colors = new Float32Array(posAttr.count * 3);
    for (let i = 0; i < posAttr.count; i += 1) {
      const z = posAttr.getZ(i);
      const t = THREE.MathUtils.clamp(z / coneLength, 0, 1);
      // 紧贴灯罩处平滑起晕、末端呈二次方衰减归零
      const fade = Math.pow(1 - t, 2.2) * Math.min(1, t * 7.5 + 0.18);
      colors[i * 3] = fade;
      colors[i * 3 + 1] = fade * 0.96;
      colors[i * 3 + 2] = fade * 0.84;
    }
    coneGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const coneMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      vertexColors: true,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });

    for (const sideX of [0.62, -0.62]) {
      const cone = new THREE.Mesh(coneGeo, coneMat);
      cone.position.set(sideX, -0.07, 2.18);
      cone.rotation.x = 0.045;
      cone.renderOrder = 4;
      chassisGroup.add(cone);
      this.beamCones.push(cone);
    }

    // 车尾动态刹车红光漫射点光源（制动时染红后方沥青路面与紧随车头）
    this.brakePointLight = new THREE.PointLight('#ff1e2d', 0, 9.5, 1.55);
    this.brakePointLight.position.set(0, 0.24, -1.96);
    this.brakePointLight.castShadow = false;
    chassisGroup.add(this.brakePointLight);
  }

  /** 根据远近光开关、昼夜暮色时段及制动信号实时调制聚光灯与前后灯组自发光 */
  public update(
    dt: number,
    headlightsOn: boolean,
    isDusk: boolean,
    isBraking: boolean,
  ): void {
    const targetSpotIntensity = headlightsOn ? (isDusk ? 235 : 85) : 0;
    this.headSpotLeft.intensity = targetSpotIntensity;
    this.headSpotRight.intensity = targetSpotIntensity;
    this.headSpotLeft.visible = headlightsOn;
    this.headSpotRight.visible = headlightsOn;

    const showFogBeam = headlightsOn && isDusk;
    for (const cone of this.beamCones) {
      cone.visible = showFogBeam;
    }

    const headEmissive = headlightsOn ? (isDusk ? 4.4 : 2.5) : 0.18;
    for (const mat of this.headlampMats) {
      mat.emissive.set('#fff5de');
      mat.emissiveIntensity = headEmissive;
    }

    const targetBrake = isBraking ? 1 : 0;
    this.smoothedBrakeGlow = THREE.MathUtils.lerp(
      this.smoothedBrakeGlow,
      targetBrake,
      1 - Math.exp(-18 * Math.max(0.001, dt)),
    );

    const baseTailEmissive = headlightsOn || isDusk ? 1.35 : 0.28;
    const brakeEmissive = THREE.MathUtils.lerp(
      baseTailEmissive,
      5.8,
      this.smoothedBrakeGlow,
    );
    for (const mat of this.brakelightMats) {
      mat.emissive.set('#ff1e2d');
      mat.emissiveIntensity = brakeEmissive;
    }

    const baseTailLight = headlightsOn || isDusk ? 2.2 : 0;
    this.brakePointLight.intensity = THREE.MathUtils.lerp(
      baseTailLight,
      19.5,
      this.smoothedBrakeGlow,
    );
  }

  private createHeadSpotLight(chassisGroup: THREE.Group, xOffset: number): THREE.SpotLight {
    const spot = new THREE.SpotLight('#fff6e4', 235, 72, 0.56, 0.52, 1.45);
    spot.position.set(xOffset, -0.07, 2.18);
    spot.castShadow = false;

    const target = new THREE.Object3D();
    target.position.set(xOffset * 1.12, -1.05, 27.5);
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
