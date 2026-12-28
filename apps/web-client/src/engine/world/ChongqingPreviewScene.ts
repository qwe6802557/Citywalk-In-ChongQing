import * as THREE from 'three';
import type { PhysicsWorld, WheelVisualState } from '@/engine/physics/PhysicsWorld';

/**
 * 构建重庆「渝中江畔 · 跨江斜拉桥、盘山引桥、十八梯石阶与错层吊脚楼」高质感风格化写实首发场景
 * 同时注册 BVH 相机遮挡网格与 Rapier3D 立体地形碰撞体
 */
export class ChongqingPreviewScene {
  public readonly occluders: THREE.Object3D[] = [];
  public readonly walkableMeshes: THREE.Mesh[] = [];

  public readonly characterRoot = new THREE.Group();
  public readonly vehicleRoot = new THREE.Group();
  private readonly wheelPivots: THREE.Group[] = [];
  private readonly wheelSpinMeshes: THREE.Mesh[] = [];
  private waterMesh!: THREE.Mesh;

  public build(scene: THREE.Scene, physics: PhysicsWorld): void {
    scene.background = new THREE.Color('#b9d4e9');
    scene.fog = new THREE.FogExp2('#c4dae9', 0.0028);

    this.setupLighting(scene);
    this.buildTwoRiversWater(scene);
    this.buildMultiLevelDistrict(scene, physics);
    this.buildCableStayedBridge(scene, physics);
    this.buildInstancedHillsideBuildings(scene, physics);
    this.buildCharacterVisual(scene);
    this.buildVehicleVisual(scene);
  }

  public syncCharacter(position: THREE.Vector3, yaw: number, visible: boolean): void {
    this.characterRoot.visible = visible;
    this.characterRoot.position.copy(position);
    this.characterRoot.rotation.y = yaw;
  }

  public syncVehicle(
    position: THREE.Vector3,
    quaternion: THREE.Quaternion,
    wheels: WheelVisualState[],
  ): void {
    this.vehicleRoot.position.copy(position);
    this.vehicleRoot.quaternion.copy(quaternion);

    for (let i = 0; i < wheels.length && i < this.wheelPivots.length; i += 1) {
      const w = wheels[i];
      const pivot = this.wheelPivots[i];
      pivot.position.set(
        w.connection.x,
        w.connection.y - w.suspensionLength,
        w.connection.z,
      );
      pivot.rotation.y = w.steering;
      this.wheelSpinMeshes[i].rotation.x = w.rotation;
    }
  }

  public updateAtmosphere(elapsedTime: number): void {
    this.waterMesh.position.y = -6 + Math.sin(elapsedTime * 0.9) * 0.08;
  }

  private setupLighting(scene: THREE.Scene): void {
    const hemiLight = new THREE.HemisphereLight('#e6f2ff', '#546373', 1.15);
    hemiLight.position.set(0, 120, 0);
    scene.add(hemiLight);

    const sunLight = new THREE.DirectionalLight('#fff4e0', 2.4);
    sunLight.position.set(85, 130, 65);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(2048, 2048);
    sunLight.shadow.camera.near = 10;
    sunLight.shadow.camera.far = 360;
    const d = 130;
    sunLight.shadow.camera.left = -d;
    sunLight.shadow.camera.right = d;
    sunLight.shadow.camera.top = d;
    sunLight.shadow.camera.bottom = -d;
    sunLight.shadow.bias = -0.0005;
    scene.add(sunLight);
  }

  private buildTwoRiversWater(scene: THREE.Scene): void {
    const waterGeo = new THREE.PlaneGeometry(1400, 1400);
    waterGeo.rotateX(-Math.PI / 2);
    const waterMat = new THREE.MeshStandardMaterial({
      color: '#1f5e6b',
      roughness: 0.22,
      metalness: 0.35,
    });
    this.waterMesh = new THREE.Mesh(waterGeo, waterMat);
    this.waterMesh.position.set(0, -6, -80);
    this.waterMesh.receiveShadow = true;
    scene.add(this.waterMesh);
  }

  private buildMultiLevelDistrict(scene: THREE.Scene, physics: PhysicsWorld): void {
    const asphaltMat = new THREE.MeshStandardMaterial({
      color: '#343b46',
      roughness: 0.84,
      metalness: 0.06,
    });
    const plazaStoneMat = new THREE.MeshStandardMaterial({
      color: '#7e8794',
      roughness: 0.76,
      metalness: 0.05,
    });
    const cliffConcreteMat = new THREE.MeshStandardMaterial({
      color: '#646d7a',
      roughness: 0.88,
      metalness: 0.04,
    });

    // 滨江下层平街道路（海拔基准层）
    this.createStaticBoxMesh(
      scene,
      physics,
      new THREE.Vector3(65, 1, 45),
      new THREE.Vector3(0, -1, 15),
      asphaltMat,
      true,
    );

    // 魁星楼式上层山城平街广场（高差 +10m）
    this.createStaticBoxMesh(
      scene,
      physics,
      new THREE.Vector3(65, 6, 40),
      new THREE.Vector3(0, 4, 102),
      plazaStoneMat,
      true,
    );

    // 连接下层滨江路与上层山城广场的盘山引桥坡道
    const rampLength = 46;
    const rampAngle = -Math.asin(10 / rampLength);
    const rampGeo = new THREE.BoxGeometry(14, 1.2, rampLength);
    const rampMesh = new THREE.Mesh(rampGeo, asphaltMat);
    rampMesh.position.set(22, 4.4, 58);
    rampMesh.rotation.x = rampAngle;
    rampMesh.castShadow = true;
    rampMesh.receiveShadow = true;
    rampMesh.geometry.computeBoundsTree();
    scene.add(rampMesh);
    physics.addStaticTrimeshFromMesh(rampMesh);
    this.occluders.push(rampMesh);
    this.walkableMeshes.push(rampMesh);

    // 十八梯式山城步行石阶（专用于验证角色自动跨步攀爬）
    const stepCount = 32;
    const stepRise = 10 / stepCount;
    const stepRun = 0.82;
    for (let i = 0; i < stepCount; i += 1) {
      this.createStaticBoxMesh(
        scene,
        physics,
        new THREE.Vector3(3.6, stepRise * 0.5 + 0.3, stepRun * 0.55),
        new THREE.Vector3(-22, i * stepRise - 0.15, 36 + i * stepRun),
        cliffConcreteMat,
        true,
      );
    }

    // 滨江防撞护栏
    this.createStaticBoxMesh(
      scene,
      physics,
      new THREE.Vector3(24, 0.55, 0.35),
      new THREE.Vector3(-36, 0.55, -29.5),
      cliffConcreteMat,
      false,
    );
    this.createStaticBoxMesh(
      scene,
      physics,
      new THREE.Vector3(24, 0.55, 0.35),
      new THREE.Vector3(36, 0.55, -29.5),
      cliffConcreteMat,
      false,
    );
  }

  private buildCableStayedBridge(scene: THREE.Scene, physics: PhysicsWorld): void {
    const deckMat = new THREE.MeshStandardMaterial({
      color: '#2e343e',
      roughness: 0.82,
    });
    const crimsonPylonMat = new THREE.MeshStandardMaterial({
      color: '#c84332',
      roughness: 0.48,
      metalness: 0.22,
    });
    const cableMat = new THREE.MeshStandardMaterial({
      color: '#dce4ee',
      roughness: 0.35,
      metalness: 0.6,
    });

    // 千厮门式跨江大桥主桥面
    this.createStaticBoxMesh(
      scene,
      physics,
      new THREE.Vector3(10, 0.9, 95),
      new THREE.Vector3(0, -0.9, -124),
      deckMat,
      true,
    );

    // 桥侧防坠护栏
    this.createStaticBoxMesh(
      scene,
      physics,
      new THREE.Vector3(0.4, 0.65, 95),
      new THREE.Vector3(-9.6, 0.65, -124),
      crimsonPylonMat,
      false,
    );
    this.createStaticBoxMesh(
      scene,
      physics,
      new THREE.Vector3(0.4, 0.65, 95),
      new THREE.Vector3(9.6, 0.65, -124),
      crimsonPylonMat,
      false,
    );

    // 标志性朱红天梭形主桥塔
    this.createStaticBoxMesh(
      scene,
      physics,
      new THREE.Vector3(1.8, 34, 2.2),
      new THREE.Vector3(0, 28, -120),
      crimsonPylonMat,
      false,
    );

    // 对称扇形斜拉钢索视觉组件
    const cableOffsets = [-64, -48, -32, -16, 16, 32, 48, 64];
    for (const dz of cableOffsets) {
      const start = new THREE.Vector3(0, 56, -120);
      const end = new THREE.Vector3(0, 0.4, -120 + dz);
      const dist = start.distanceTo(end);
      const cableGeo = new THREE.CylinderGeometry(0.11, 0.11, dist, 6);
      const cableMesh = new THREE.Mesh(cableGeo, cableMat);
      cableMesh.position.copy(start).add(end).multiplyScalar(0.5);
      cableMesh.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        end.clone().sub(start).normalize(),
      );
      scene.add(cableMesh);
    }
  }

  private buildInstancedHillsideBuildings(scene: THREE.Scene, physics: PhysicsWorld): void {
    const towerSpecs = [
      { pos: new THREE.Vector3(-44, 22, 95), scale: new THREE.Vector3(16, 24, 16), color: '#8d99a6' },
      { pos: new THREE.Vector3(-20, 28, 124), scale: new THREE.Vector3(18, 36, 16), color: '#9aa5b1' },
      { pos: new THREE.Vector3(16, 32, 128), scale: new THREE.Vector3(20, 44, 18), color: '#7d8896' },
      { pos: new THREE.Vector3(46, 24, 104), scale: new THREE.Vector3(16, 28, 16), color: '#919ba8' },
      { pos: new THREE.Vector3(-46, 10, 48), scale: new THREE.Vector3(14, 20, 14), color: '#7a4e32' },
      { pos: new THREE.Vector3(-46, 8, 22), scale: new THREE.Vector3(14, 16, 12), color: '#845538' },
    ];

    const unitBox = new THREE.BoxGeometry(1, 1, 1);
    const towerMat = new THREE.MeshStandardMaterial({
      roughness: 0.72,
      metalness: 0.12,
    });

    const instanced = new THREE.InstancedMesh(unitBox, towerMat, towerSpecs.length);
    instanced.castShadow = true;
    instanced.receiveShadow = true;

    const matrix = new THREE.Matrix4();
    const color = new THREE.Color();

    towerSpecs.forEach((spec, idx) => {
      matrix.compose(spec.pos, new THREE.Quaternion(), spec.scale);
      instanced.setMatrixAt(idx, matrix);
      instanced.setColorAt(idx, color.set(spec.color));

      physics.addStaticBox(
        new THREE.Vector3(spec.scale.x * 0.5, spec.scale.y * 0.5, spec.scale.z * 0.5),
        spec.pos,
      );
    });

    instanced.instanceMatrix.needsUpdate = true;
    if (instanced.instanceColor) {
      instanced.instanceColor.needsUpdate = true;
    }
    scene.add(instanced);
  }

  private buildCharacterVisual(scene: THREE.Scene): void {
    const jacketMat = new THREE.MeshStandardMaterial({ color: '#d97706', roughness: 0.55 });
    const darkMat = new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.75 });
    const skinMat = new THREE.MeshStandardMaterial({ color: '#f1c29b', roughness: 0.65 });

    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 0.65, 8, 16), jacketMat);
    torso.position.y = 0.05;
    torso.castShadow = true;

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 16), skinMat);
    head.position.y = 0.72;
    head.castShadow = true;

    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.08, 0.12), darkMat);
    visor.position.set(0, 0.74, 0.18);

    this.characterRoot.add(torso, head, visor);
    scene.add(this.characterRoot);
  }

  private buildVehicleVisual(scene: THREE.Scene): void {
    const bodyPaintMat = new THREE.MeshStandardMaterial({
      color: '#e2e8f0',
      roughness: 0.28,
      metalness: 0.55,
    });
    const cabinGlassMat = new THREE.MeshStandardMaterial({
      color: '#0f172a',
      roughness: 0.15,
      metalness: 0.8,
    });
    const accentTrimMat = new THREE.MeshStandardMaterial({
      color: '#f59e0b',
      roughness: 0.4,
    });
    const tireMat = new THREE.MeshStandardMaterial({
      color: '#18181b',
      roughness: 0.88,
    });
    const rimMat = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.3,
      metalness: 0.75,
    });

    const lowerHull = new THREE.Mesh(new THREE.BoxGeometry(1.94, 0.62, 4.28), bodyPaintMat);
    lowerHull.position.y = 0.24;
    lowerHull.castShadow = true;
    lowerHull.receiveShadow = true;

    const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.64, 0.54, 2.1), cabinGlassMat);
    cabin.position.set(0, 0.76, -0.18);
    cabin.castShadow = true;

    const tailBar = new THREE.Mesh(new THREE.BoxGeometry(1.76, 0.1, 0.08), accentTrimMat);
    tailBar.position.set(0, 0.42, -2.14);

    this.vehicleRoot.add(lowerHull, cabin, tailBar);

    const wheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.3, 20);
    wheelGeo.rotateZ(Math.PI / 2);
    const rimGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.31, 12);
    rimGeo.rotateZ(Math.PI / 2);

    for (let i = 0; i < 4; i += 1) {
      const pivot = new THREE.Group();
      const tireMesh = new THREE.Mesh(wheelGeo, tireMat);
      tireMesh.castShadow = true;
      const rimMesh = new THREE.Mesh(rimGeo, rimMat);
      tireMesh.add(rimMesh);

      pivot.add(tireMesh);
      this.vehicleRoot.add(pivot);
      this.wheelPivots.push(pivot);
      this.wheelSpinMeshes.push(tireMesh);
    }

    scene.add(this.vehicleRoot);
  }

  private createStaticBoxMesh(
    scene: THREE.Scene,
    physics: PhysicsWorld,
    halfExtents: THREE.Vector3,
    position: THREE.Vector3,
    material: THREE.Material,
    isWalkable: boolean,
  ): THREE.Mesh {
    const geo = new THREE.BoxGeometry(
      halfExtents.x * 2,
      halfExtents.y * 2,
      halfExtents.z * 2,
    );
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.copy(position);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.geometry.computeBoundsTree();
    scene.add(mesh);

    physics.addStaticBox(halfExtents, position);
    this.occluders.push(mesh);
    if (isWalkable) {
      this.walkableMeshes.push(mesh);
    }
    return mesh;
  }
}
