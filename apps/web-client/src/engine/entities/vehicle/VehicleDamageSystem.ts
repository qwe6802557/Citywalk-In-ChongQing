import * as THREE from 'three';

/** 物理撞击方向区域 */
export type VehicleDamageZone = 'front' | 'rear' | 'left' | 'right';

/** Rapier3D 物理引擎单帧检出的剧烈碰撞冲击事件 */
export interface VehicleImpactEvent {
  /** 归一化碰撞冲击强度（0.15 轻擦 .. 1.0 高速猛撞） */
  intensity: number;
  /** 世界空间撞击接触估算坐标 */
  worldPoint: THREE.Vector3;
  /** 车体局部空间撞击坐标（供定点钣金凹陷与火花发射定位） */
  localPoint: THREE.Vector3;
  /** 碰撞所属车身结构区 */
  zone: VehicleDamageZone;
}

interface DeformableMeshRecord {
  geometry: THREE.BufferGeometry;
  basePositions: Float32Array;
  workingPositions: Float32Array;
  baseNormals: Float32Array;
  workingNormals: Float32Array;
  localToRootMatrix: THREE.Matrix4;
  rootToLocalMatrix: THREE.Matrix4;
}

interface UnpackedGeometrySnapshot {
  basePositions: Float32Array;
  workingPositions: Float32Array;
  baseNormals: Float32Array;
  workingNormals: Float32Array;
}

interface SparkSlot {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  life: number;
  scale: number;
}

interface SmokeSlot {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  life: number;
  startScale: number;
}

/**
 * GTA5 级载具结构损伤、局部钣金凹陷变形、碰撞金属火花与受损引擎烟雾系统（总计仅 2 次 Draw Call）
 * - 首次绑定时对 Meshopt 量化 Int16 顶点安全展开为可写 Float32Array 快照，支持局部径向凹陷且按 [K] 一键无损复原
 * - 碰撞瞬间喷射弹跳金属火花粒子；耐久 < 55% 引擎盖冒白烟，< 25% 转为浓黑故障烟并触发前灯频闪与轻微动力衰减
 */
export class VehicleDamageSystem {
  private integrity = 100;
  private readonly zoneDamage: Record<VehicleDamageZone, number> = {
    front: 0,
    rear: 0,
    left: 0,
    right: 0,
  };
  private durabilityFactor = 1.0;
  private hoodSmokeLocal = new THREE.Vector3(0, 0.42, 1.52);

  private deformableMeshes: DeformableMeshRecord[] = [];
  private readonly unpackedSnapshots = new WeakMap<THREE.BufferGeometry, UnpackedGeometrySnapshot>();
  private readonly sparkMesh: THREE.InstancedMesh;
  private readonly smokeMesh: THREE.InstancedMesh;
  private readonly smokeMat: THREE.MeshBasicMaterial;

  private readonly sparks: SparkSlot[] = [];
  private readonly smokes: SmokeSlot[] = [];
  private smokeEmitAccum = 0;
  private elapsedSeconds = 0;

  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly dummyScale = new THREE.Vector3();
  private readonly zeroScale = new THREE.Vector3(0, 0, 0);
  private readonly dummyQuat = new THREE.Quaternion();
  private readonly tempVec = new THREE.Vector3();
  private readonly tempLocal = new THREE.Vector3();
  private readonly tempWorld = new THREE.Vector3();
  private readonly upAxis = new THREE.Vector3(0, 1, 0);
  private readonly smokeColorLight = new THREE.Color('#cbd5e1');
  private readonly smokeColorDark = new THREE.Color('#333842');
  private readonly smokeColorTmp = new THREE.Color();

  private static readonly SPARK_COUNT = 96;
  private static readonly SMOKE_COUNT = 48;

  constructor(scene: THREE.Scene) {
    // 撞击火花：细长高亮金橙短条，受重力抛射
    const sparkGeo = new THREE.BoxGeometry(0.032, 0.032, 0.28);
    const sparkMat = new THREE.MeshBasicMaterial({
      color: '#ffba42',
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.sparkMesh = new THREE.InstancedMesh(
      sparkGeo,
      sparkMat,
      VehicleDamageSystem.SPARK_COUNT,
    );
    this.sparkMesh.frustumCulled = false;
    this.sparkMesh.renderOrder = 6;

    // 引擎盖受损烟雾公告板（柔边径向梯度）
    const smokeGeo = new THREE.PlaneGeometry(0.95, 0.95);
    this.smokeMat = new THREE.MeshBasicMaterial({
      map: this.buildSoftSmokeTexture(),
      color: '#cbd5e1',
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
    });
    this.smokeMesh = new THREE.InstancedMesh(
      smokeGeo,
      this.smokeMat,
      VehicleDamageSystem.SMOKE_COUNT,
    );
    this.smokeMesh.frustumCulled = false;
    this.smokeMesh.renderOrder = 5;

    for (let i = 0; i < VehicleDamageSystem.SPARK_COUNT; i += 1) {
      this.sparks.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        age: 0,
        life: 0.4,
        scale: 1,
      });
      this.dummyMatrix.compose(this.tempVec, this.dummyQuat, this.zeroScale);
      this.sparkMesh.setMatrixAt(i, this.dummyMatrix);
    }
    this.sparkMesh.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < VehicleDamageSystem.SMOKE_COUNT; i += 1) {
      this.smokes.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        age: 0,
        life: 1.4,
        startScale: 0.4,
      });
      this.dummyMatrix.compose(this.tempVec, this.dummyQuat, this.zeroScale);
      this.smokeMesh.setMatrixAt(i, this.dummyMatrix);
    }
    this.smokeMesh.instanceMatrix.needsUpdate = true;

    scene.add(this.sparkMesh, this.smokeMesh);
  }

  /** 绑定当前激活载具的车身与门体网格快照，建立可无损恢复的凹陷变形缓冲 */
  public bindVehicleTarget(
    vehicleRoot: THREE.Object3D,
    deformableRoots: THREE.Object3D[],
    durabilityFactor: number,
    hoodSmokeLocalPos: [number, number, number],
  ): void {
    this.durabilityFactor = Math.max(0.5, durabilityFactor);
    this.hoodSmokeLocal.set(hoodSmokeLocalPos[0], hoodSmokeLocalPos[1], hoodSmokeLocalPos[2]);
    this.deformableMeshes = [];

    vehicleRoot.updateMatrixWorld(true);
    const invRoot = new THREE.Matrix4().copy(vehicleRoot.matrixWorld).invert();

    for (const part of deformableRoots) {
      part.traverse((node) => {
        if (!(node instanceof THREE.Mesh)) {
          return;
        }
        const geom = node.geometry;
        const posAttr = geom.getAttribute('position');
        if (!posAttr || posAttr.count < 12) {
          return;
        }

        // 首次绑定时将 Meshopt 量化 Int16 顶点与 Int8 法线一次性反量化展开为 Float32Array，
        // 避免 computeVertexNormals() 将归一化 Int8 法线写零导致车身渲染纯黑，且热切换缓存载具时不重复替换 GPU 缓冲
        let snapshot = this.unpackedSnapshots.get(geom);
        if (!snapshot) {
          const basePositions = new Float32Array(posAttr.count * 3);
          const workingPositions = new Float32Array(posAttr.count * 3);
          const v = new THREE.Vector3();
          for (let i = 0; i < posAttr.count; i += 1) {
            v.fromBufferAttribute(posAttr, i);
            basePositions[i * 3] = v.x;
            basePositions[i * 3 + 1] = v.y;
            basePositions[i * 3 + 2] = v.z;
            workingPositions[i * 3] = v.x;
            workingPositions[i * 3 + 1] = v.y;
            workingPositions[i * 3 + 2] = v.z;
          }
          const floatPosAttr = new THREE.BufferAttribute(workingPositions, 3);
          floatPosAttr.setUsage(THREE.DynamicDrawUsage);
          geom.setAttribute('position', floatPosAttr);

          const baseNormals = new Float32Array(posAttr.count * 3);
          const workingNormals = new Float32Array(posAttr.count * 3);
          const existingNorm = geom.getAttribute('normal');
          if (existingNorm && existingNorm.count === posAttr.count) {
            for (let i = 0; i < posAttr.count; i += 1) {
              v.fromBufferAttribute(existingNorm, i);
              if (v.lengthSq() > 1e-6) {
                v.normalize();
              } else {
                v.set(0, 1, 0);
              }
              baseNormals[i * 3] = v.x;
              baseNormals[i * 3 + 1] = v.y;
              baseNormals[i * 3 + 2] = v.z;
              workingNormals[i * 3] = v.x;
              workingNormals[i * 3 + 1] = v.y;
              workingNormals[i * 3 + 2] = v.z;
            }
            const floatNormAttr = new THREE.BufferAttribute(workingNormals, 3);
            floatNormAttr.setUsage(THREE.DynamicDrawUsage);
            geom.setAttribute('normal', floatNormAttr);
          } else {
            const floatNormAttr = new THREE.BufferAttribute(workingNormals, 3);
            floatNormAttr.setUsage(THREE.DynamicDrawUsage);
            geom.setAttribute('normal', floatNormAttr);
            geom.computeVertexNormals();
            baseNormals.set(workingNormals);
          }

          snapshot = {
            basePositions,
            workingPositions,
            baseNormals,
            workingNormals,
          };
          this.unpackedSnapshots.set(geom, snapshot);
        } else {
          snapshot.workingPositions.set(snapshot.basePositions);
          snapshot.workingNormals.set(snapshot.baseNormals);
          geom.getAttribute('position').needsUpdate = true;
          const normAttr = geom.getAttribute('normal');
          if (normAttr) {
            normAttr.needsUpdate = true;
          }
        }

        const localToRoot = new THREE.Matrix4().multiplyMatrices(invRoot, node.matrixWorld);
        const rootToLocal = new THREE.Matrix4().copy(localToRoot).invert();
        this.deformableMeshes.push({
          geometry: geom,
          basePositions: snapshot.basePositions,
          workingPositions: snapshot.workingPositions,
          baseNormals: snapshot.baseNormals,
          workingNormals: snapshot.workingNormals,
          localToRootMatrix: localToRoot,
          rootToLocalMatrix: rootToLocal,
        });
      });
    }

    this.resetDamageState();
  }

  /** 应用一次物理撞击事件：扣减耐久、定点压陷邻近钣金顶点并爆发碰撞火花 */
  public applyImpact(event: VehicleImpactEvent): void {
    const scaledIntensity = THREE.MathUtils.clamp(
      event.intensity / this.durabilityFactor,
      0.08,
      1.0,
    );
    const loss = scaledIntensity * 22.0;
    this.integrity = Math.max(0, this.integrity - loss);
    this.zoneDamage[event.zone] = Math.min(
      1,
      this.zoneDamage[event.zone] + scaledIntensity * 0.42,
    );

    this.applyVertexDent(event.localPoint, scaledIntensity);
    this.emitSparks(event.worldPoint, scaledIntensity);
  }

  /** 按 [K] 键或换车时一键满血修复车身，所有钣金顶点与原厂平滑法线瞬间无损还原 */
  public repair(): void {
    this.resetDamageState();
    for (const rec of this.deformableMeshes) {
      rec.workingPositions.set(rec.basePositions);
      rec.workingNormals.set(rec.baseNormals);
      rec.geometry.getAttribute('position').needsUpdate = true;
      const normAttr = rec.geometry.getAttribute('normal');
      if (normAttr) {
        normAttr.needsUpdate = true;
      }
    }
  }

  public getIntegrity(): number {
    return Math.round(this.integrity);
  }

  /** 前部重创后返回车灯闪烁系数（1 正常，0.15..1 随机闪烁） */
  public getHeadlightHealthMultiplier(): number {
    const front = this.zoneDamage.front;
    if (front < 0.62) {
      return 1.0;
    }
    if (this.integrity <= 8) {
      return 0.0;
    }
    const flicker = Math.sin(this.elapsedSeconds * 34) * Math.sin(this.elapsedSeconds * 13.7);
    return flicker > 0.35 ? 0.12 : 0.82;
  }

  /** 车身严重受损时轻微衰减引擎最大输出（最低保底 70%，保持山城爬坡可脱困） */
  public getEnginePowerMultiplier(): number {
    if (this.integrity >= 50) {
      return 1.0;
    }
    return 0.7 + (this.integrity / 50) * 0.3;
  }

  public update(
    dt: number,
    vehiclePos: THREE.Vector3,
    vehicleQuat: THREE.Quaternion,
    cameraQuat: THREE.Quaternion,
  ): void {
    this.elapsedSeconds += dt;
    const safeDt = Math.min(0.05, Math.max(0.001, dt));

    // 推进金属撞击火花弹道
    let sparkDirty = false;
    for (let i = 0; i < this.sparks.length; i += 1) {
      const s = this.sparks[i];
      if (!s.active) {
        continue;
      }
      sparkDirty = true;
      s.age += safeDt;
      if (s.age >= s.life) {
        s.active = false;
        this.dummyMatrix.compose(s.pos, this.dummyQuat, this.zeroScale);
        this.sparkMesh.setMatrixAt(i, this.dummyMatrix);
        continue;
      }

      s.vel.y -= 18.5 * safeDt;
      s.pos.addScaledVector(s.vel, safeDt);
      if (s.pos.y < vehiclePos.y - 0.72) {
        s.pos.y = vehiclePos.y - 0.72;
        s.vel.y = Math.abs(s.vel.y) * 0.42;
        s.vel.x *= 0.72;
        s.vel.z *= 0.72;
      }

      const lifeRatio = 1 - s.age / s.life;
      this.tempVec.copy(s.vel);
      if (this.tempVec.lengthSq() > 0.01) {
        this.tempVec.normalize();
        this.dummyQuat.setFromUnitVectors(new THREE.Vector3(0, 0, 1), this.tempVec);
      }
      this.dummyScale.set(
        s.scale * lifeRatio,
        s.scale * lifeRatio,
        s.scale * (0.6 + lifeRatio * 1.3),
      );
      this.dummyMatrix.compose(s.pos, this.dummyQuat, this.dummyScale);
      this.sparkMesh.setMatrixAt(i, this.dummyMatrix);
    }
    if (sparkDirty) {
      this.sparkMesh.instanceMatrix.needsUpdate = true;
    }

    // 耐久低于 72% 时从前机盖散热格栅升腾水箱蒸汽，低于 42% 逐步转为深灰故障黑烟
    if (this.integrity < 72) {
      const severity = THREE.MathUtils.clamp((72 - this.integrity) / 72, 0, 1);
      const emitRate = 6 + severity * 14;
      this.smokeEmitAccum += safeDt * emitRate;
      const darkMix = THREE.MathUtils.smoothstep(severity, 0.35, 0.9);
      this.smokeColorTmp.lerpColors(this.smokeColorLight, this.smokeColorDark, darkMix);
      this.smokeMat.color.copy(this.smokeColorTmp);

      while (this.smokeEmitAccum >= 1) {
        this.smokeEmitAccum -= 1;
        this.spawnHoodSmoke(vehiclePos, vehicleQuat, severity);
      }
    }

    let smokeDirty = false;
    for (let i = 0; i < this.smokes.length; i += 1) {
      const sm = this.smokes[i];
      if (!sm.active) {
        continue;
      }
      smokeDirty = true;
      sm.age += safeDt;
      if (sm.age >= sm.life) {
        sm.active = false;
        this.dummyMatrix.compose(sm.pos, cameraQuat, this.zeroScale);
        this.smokeMesh.setMatrixAt(i, this.dummyMatrix);
        continue;
      }

      sm.pos.addScaledVector(sm.vel, safeDt);
      sm.vel.y += 0.95 * safeDt;
      sm.vel.multiplyScalar(1 - 1.2 * safeDt);

      const t = sm.age / sm.life;
      const sc = sm.startScale * (0.65 + t * 2.1) * (1 - t * 0.45);
      this.dummyScale.set(sc, sc, sc);
      this.dummyMatrix.compose(sm.pos, cameraQuat, this.dummyScale);
      this.smokeMesh.setMatrixAt(i, this.dummyMatrix);
    }
    if (smokeDirty) {
      this.smokeMesh.instanceMatrix.needsUpdate = true;
    }
  }

  public dispose(): void {
    this.sparkMesh.geometry.dispose();
    (this.sparkMesh.material as THREE.Material).dispose();
    this.smokeMesh.geometry.dispose();
    this.smokeMat.map?.dispose();
    this.smokeMat.dispose();
    this.sparkMesh.removeFromParent();
    this.smokeMesh.removeFromParent();
  }

  private resetDamageState(): void {
    this.integrity = 100;
    this.zoneDamage.front = 0;
    this.zoneDamage.rear = 0;
    this.zoneDamage.left = 0;
    this.zoneDamage.right = 0;
    this.smokeEmitAccum = 0;
    for (let i = 0; i < this.smokes.length; i += 1) {
      this.smokes[i].active = false;
      this.dummyMatrix.compose(this.tempVec, this.dummyQuat, this.zeroScale);
      this.smokeMesh.setMatrixAt(i, this.dummyMatrix);
    }
    this.smokeMesh.instanceMatrix.needsUpdate = true;
  }

  private applyVertexDent(impactLocalRoot: THREE.Vector3, intensity: number): void {
    const dentRadius = 0.85 + intensity * 0.55;
    const dentRadiusSq = dentRadius * dentRadius;
    const maxDentDepth = 0.055 + intensity * 0.13;
    const inwardDir = impactLocalRoot.clone().multiplyScalar(-1);
    inwardDir.y *= 0.25;
    if (inwardDir.lengthSq() < 1e-4) {
      inwardDir.set(0, 0, -1);
    } else {
      inwardDir.normalize();
    }

    for (const rec of this.deformableMeshes) {
      const work = rec.workingPositions;
      const base = rec.basePositions;
      const count = work.length / 3;
      let modified = false;

      for (let i = 0; i < count; i += 1) {
        const i3 = i * 3;
        this.tempLocal.set(work[i3], work[i3 + 1], work[i3 + 2]);
        this.tempWorld.copy(this.tempLocal).applyMatrix4(rec.localToRootMatrix);

        const dSq = this.tempWorld.distanceToSquared(impactLocalRoot);
        if (dSq >= dentRadiusSq) {
          continue;
        }
        const falloff = 1 - Math.sqrt(dSq) / dentRadius;
        const smoothFalloff = falloff * falloff * (3 - 2 * falloff);
        const jitter = 0.85 + (((i * 19.37) % 1) * 0.3);
        const shift = maxDentDepth * smoothFalloff * jitter;

        this.tempWorld.addScaledVector(inwardDir, shift);
        this.tempLocal.copy(this.tempWorld).applyMatrix4(rec.rootToLocalMatrix);

        // 限制最大累计凹陷幅度不超 0.22m，防止穿破底盘或露出车内空洞
        const dx = this.tempLocal.x - base[i3];
        const dy = this.tempLocal.y - base[i3 + 1];
        const dz = this.tempLocal.z - base[i3 + 2];
        const totalDisp = Math.hypot(dx, dy, dz);
        if (totalDisp > 0.22) {
          const clampRatio = 0.22 / totalDisp;
          work[i3] = base[i3] + dx * clampRatio;
          work[i3 + 1] = base[i3 + 1] + dy * clampRatio;
          work[i3 + 2] = base[i3 + 2] + dz * clampRatio;
        } else {
          work[i3] = this.tempLocal.x;
          work[i3 + 1] = this.tempLocal.y;
          work[i3 + 2] = this.tempLocal.z;
        }
        modified = true;
      }

      if (modified) {
        rec.geometry.getAttribute('position').needsUpdate = true;
        rec.geometry.computeVertexNormals();
      }
    }
  }

  private emitSparks(worldPoint: THREE.Vector3, intensity: number): void {
    const burstCount = Math.round(14 + intensity * 30);
    let spawned = 0;
    for (let i = 0; i < this.sparks.length && spawned < burstCount; i += 1) {
      const s = this.sparks[i];
      if (s.active) {
        continue;
      }
      s.active = true;
      s.age = 0;
      s.life = 0.22 + Math.random() * 0.34;
      s.scale = 0.7 + intensity * 0.75;
      s.pos.copy(worldPoint);
      const ang = Math.random() * Math.PI * 2;
      const spd = 3.5 + Math.random() * (6.5 + intensity * 7.5);
      s.vel.set(
        Math.cos(ang) * spd,
        2.2 + Math.random() * (4.2 + intensity * 4.5),
        Math.sin(ang) * spd,
      );
      spawned += 1;
    }
  }

  private spawnHoodSmoke(
    vehiclePos: THREE.Vector3,
    vehicleQuat: THREE.Quaternion,
    severity: number,
  ): void {
    const slot = this.smokes.find((s) => !s.active);
    if (!slot) {
      return;
    }
    slot.active = true;
    slot.age = 0;
    slot.life = 1.05 + Math.random() * 0.65;
    slot.startScale = 0.35 + severity * 0.45;
    this.tempVec
      .copy(this.hoodSmokeLocal)
      .add(new THREE.Vector3((Math.random() - 0.5) * 0.34, 0.14, (Math.random() - 0.5) * 0.28))
      .applyQuaternion(vehicleQuat)
      .add(vehiclePos);
    slot.pos.copy(this.tempVec);
    slot.vel
      .copy(this.upAxis)
      .multiplyScalar(1.4 + severity * 1.4)
      .add(new THREE.Vector3((Math.random() - 0.5) * 0.8, 0, (Math.random() - 0.5) * 0.8));
  }

  private buildSoftSmokeTexture(): THREE.CanvasTexture {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const grad = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
    grad.addColorStop(0, 'rgba(255,255,255,0.85)');
    grad.addColorStop(0.5, 'rgba(255,255,255,0.38)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }
}
