import * as THREE from 'three';
import type { WheelVisualState } from '@/engine/physics/PhysicsWorld';

interface SkidTrackState {
  hasPrev: boolean;
  prevPos: THREE.Vector3;
  prevLeft: THREE.Vector3;
  prevRight: THREE.Vector3;
}

interface SmokeParticle {
  active: boolean;
  age: number;
  maxAge: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  roll: number;
  rollSpeed: number;
  startScale: number;
  endScale: number;
  peakAlpha: number;
}

/** 生成柔边多瓣轮胎烟尘 Alpha 纹理，杜绝硬圆斑与过曝白点 */
function createTireSmokeTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    const puffs: ReadonlyArray<[number, number, number, number]> = [
      [64, 64, 54, 0.42],
      [48, 58, 38, 0.34],
      [79, 60, 36, 0.32],
      [62, 48, 34, 0.28],
      [60, 78, 36, 0.26],
    ];
    for (const [cx, cy, r, a] of puffs) {
      const grad = ctx.createRadialGradient(cx, cy, r * 0.08, cx, cy, r);
      grad.addColorStop(0, `rgba(226, 232, 240, ${a})`);
      grad.addColorStop(0.5, `rgba(203, 213, 225, ${a * 0.45})`);
      grad.addColorStop(1, 'rgba(203, 213, 225, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** 生成柔边双纹轮胎印 Alpha 纹理，杜绝硬边黑色方块感 */
function createSkidMarkTexture(): THREE.CanvasTexture {
  const w = 64;
  const h = 64;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, w, h);
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0.0, 'rgba(10, 12, 16, 0)');
    grad.addColorStop(0.18, 'rgba(10, 12, 16, 0.85)');
    grad.addColorStop(0.38, 'rgba(10, 12, 16, 0.45)');
    grad.addColorStop(0.5, 'rgba(10, 12, 16, 0.72)');
    grad.addColorStop(0.62, 'rgba(10, 12, 16, 0.45)');
    grad.addColorStop(0.82, 'rgba(10, 12, 16, 0.85)');
    grad.addColorStop(1.0, 'rgba(10, 12, 16, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 主角超跑手刹漂移与急刹视效系统（固定 2 次 Draw Call，运行期零动态内存分配）
 * - 环形缓冲双后轮贴地黑色磨胎印带（自带断带保护，瞬移或腾空不拉丝）
 * - 柔边公告板轻量轮胎烟尘粒子池（NormalBlending 防 WebGPU Bloom 过曝）
 */
export class VehicleDriftFx {
  private static readonly MAX_SKID_SEGMENTS = 360;
  private static readonly SKID_HALF_WIDTH = 0.165;
  private static readonly SKID_LIFT_Y = 0.025;
  private static readonly MIN_SKID_STEP = 0.22;
  private static readonly MAX_SKID_STEP = 2.4;

  private static readonly MAX_SMOKE_PARTICLES = 72;

  private readonly skidPositions: Float32Array;
  private readonly skidPosAttr: THREE.BufferAttribute;
  private readonly skidTex: THREE.CanvasTexture;
  private readonly skidMesh: THREE.Mesh;
  private readonly skidMat: THREE.MeshBasicMaterial;
  private skidCursor = 0;
  private readonly rearTracks: [SkidTrackState, SkidTrackState] = [
    {
      hasPrev: false,
      prevPos: new THREE.Vector3(),
      prevLeft: new THREE.Vector3(),
      prevRight: new THREE.Vector3(),
    },
    {
      hasPrev: false,
      prevPos: new THREE.Vector3(),
      prevLeft: new THREE.Vector3(),
      prevRight: new THREE.Vector3(),
    },
  ];

  private readonly smokeParticles: SmokeParticle[] = [];
  private readonly smokeTex: THREE.CanvasTexture;
  private readonly smokeMat: THREE.MeshBasicMaterial;
  private readonly smokeMesh: THREE.InstancedMesh;
  private readonly smokeTintColor = new THREE.Color();
  private smokeCursor = 0;
  private smokeEmitAccum = 0;

  private readonly tempSegDir = new THREE.Vector3();
  private readonly tempRight = new THREE.Vector3();
  private readonly tempCurrPos = new THREE.Vector3();
  private readonly tempCurrLeft = new THREE.Vector3();
  private readonly tempCurrRight = new THREE.Vector3();
  private readonly upVec = new THREE.Vector3(0, 1, 0);
  private readonly zAxis = new THREE.Vector3(0, 0, 1);
  private readonly rollQuat = new THREE.Quaternion();
  private readonly billboardQuat = new THREE.Quaternion();
  private readonly dummyScale = new THREE.Vector3();
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly dummyMatrix = new THREE.Matrix4();

  constructor(scene: THREE.Scene) {
    const segCount = VehicleDriftFx.MAX_SKID_SEGMENTS;
    this.skidPositions = new Float32Array(segCount * 4 * 3);
    const skidUvs = new Float32Array(segCount * 4 * 2);
    const indices = new Uint16Array(segCount * 6);
    for (let i = 0; i < segCount; i += 1) {
      const v = i * 4;
      const uvOff = v * 2;
      skidUvs[uvOff] = 0;
      skidUvs[uvOff + 1] = 0;
      skidUvs[uvOff + 2] = 1;
      skidUvs[uvOff + 3] = 0;
      skidUvs[uvOff + 4] = 1;
      skidUvs[uvOff + 5] = 1;
      skidUvs[uvOff + 6] = 0;
      skidUvs[uvOff + 7] = 1;
      const idx = i * 6;
      indices[idx] = v;
      indices[idx + 1] = v + 1;
      indices[idx + 2] = v + 2;
      indices[idx + 3] = v;
      indices[idx + 4] = v + 2;
      indices[idx + 5] = v + 3;
    }

    const skidGeom = new THREE.BufferGeometry();
    this.skidPosAttr = new THREE.BufferAttribute(this.skidPositions, 3);
    this.skidPosAttr.setUsage(THREE.DynamicDrawUsage);
    skidGeom.setAttribute('position', this.skidPosAttr);
    skidGeom.setAttribute('uv', new THREE.BufferAttribute(skidUvs, 2));
    skidGeom.setIndex(new THREE.BufferAttribute(indices, 1));

    this.skidTex = createSkidMarkTexture();
    this.skidMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      map: this.skidTex,
      transparent: true,
      opacity: 0.52,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      side: THREE.DoubleSide,
    });

    this.skidMesh = new THREE.Mesh(skidGeom, this.skidMat);
    this.skidMesh.frustumCulled = false;
    this.skidMesh.renderOrder = 2;
    scene.add(this.skidMesh);

    this.smokeTex = createTireSmokeTexture();
    const smokeGeom = new THREE.PlaneGeometry(1, 1);

    this.smokeMat = new THREE.MeshBasicMaterial({
      map: this.smokeTex,
      color: '#dce4ee',
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.smokeMesh = new THREE.InstancedMesh(
      smokeGeom,
      this.smokeMat,
      VehicleDriftFx.MAX_SMOKE_PARTICLES,
    );
    this.smokeMesh.frustumCulled = false;
    this.smokeMesh.renderOrder = 5;

    for (let i = 0; i < VehicleDriftFx.MAX_SMOKE_PARTICLES; i += 1) {
      this.smokeParticles.push({
        active: false,
        age: 0,
        maxAge: 0.9,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        roll: 0,
        rollSpeed: 0,
        startScale: 0.45,
        endScale: 2.2,
        peakAlpha: 0.38,
      });
      this.smokeMesh.setMatrixAt(i, this.zeroMatrix);
      this.smokeMesh.setColorAt(i, this.smokeTintColor.set('#dbe3ee'));
    }
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    if (this.smokeMesh.instanceColor) {
      this.smokeMesh.instanceColor.needsUpdate = true;
    }
    scene.add(this.smokeMesh);
  }

  /** 瞬移切换地标或救援脱困时清空双后轮胎印带，杜绝拉丝或残留孤立黑块 */
  public resetTrails(): void {
    this.rearTracks[0].hasPrev = false;
    this.rearTracks[1].hasPrev = false;
    this.skidPositions.fill(0);
    this.skidCursor = 0;
    this.skidPosAttr.needsUpdate = true;
  }

  public update(params: {
    dt: number;
    wheels: WheelVisualState[];
    speedKmh: number;
    lateralSlipMs: number;
    isBraking: boolean;
    isHandbraking: boolean;
    occupied: boolean;
    isDusk: boolean;
    cameraQuaternion: THREE.Quaternion;
  }): void {
    const {
      dt,
      wheels,
      speedKmh,
      lateralSlipMs,
      isBraking,
      isHandbraking,
      occupied,
      isDusk,
      cameraQuaternion,
    } = params;

    const slipIntensity = this.computeSlipIntensity(
      occupied,
      speedKmh,
      lateralSlipMs,
      isBraking,
      isHandbraking,
    );

    let skidDirty = false;
    if (wheels.length >= 4) {
      for (let rearIdx = 0; rearIdx < 2; rearIdx += 1) {
        const wheel = wheels[rearIdx + 2];
        const track = this.rearTracks[rearIdx];
        if (!wheel.isInContact || slipIntensity <= 0.05) {
          track.hasPrev = false;
          continue;
        }
        if (this.recordSkidPoint(track, wheel.contactPoint, slipIntensity)) {
          skidDirty = true;
        }
      }
    }

    if (skidDirty) {
      this.skidPosAttr.needsUpdate = true;
    }

    if (slipIntensity > 0.22 && wheels.length >= 4) {
      const emitRate = 10 + slipIntensity * 28;
      this.smokeEmitAccum += dt * emitRate;
      while (this.smokeEmitAccum >= 1) {
        this.smokeEmitAccum -= 1;
        for (let rearIdx = 0; rearIdx < 2; rearIdx += 1) {
          const wheel = wheels[rearIdx + 2];
          if (wheel.isInContact) {
            this.spawnSmokePuff(wheel.contactPoint, slipIntensity, isDusk);
          }
        }
      }
    } else {
      this.smokeEmitAccum = Math.min(this.smokeEmitAccum, 0.5);
    }

    this.updateSmokeParticles(dt, cameraQuaternion);
  }

  public dispose(): void {
    this.skidMesh.geometry.dispose();
    this.skidMat.dispose();
    this.skidTex.dispose();
    this.smokeMesh.geometry.dispose();
    this.smokeMat.dispose();
    this.smokeTex.dispose();
  }

  private computeSlipIntensity(
    occupied: boolean,
    speedKmh: number,
    lateralSlipMs: number,
    isBraking: boolean,
    isHandbraking: boolean,
  ): number {
    if (!occupied || speedKmh < 10) {
      return 0;
    }
    let intensity = 0;
    if (isHandbraking && speedKmh > 12) {
      intensity = Math.max(intensity, THREE.MathUtils.clamp((speedKmh - 10) / 36, 0.35, 1.0));
    }
    if (lateralSlipMs > 2.8) {
      intensity = Math.max(intensity, THREE.MathUtils.clamp((lateralSlipMs - 2.6) / 6.2, 0.25, 0.95));
    }
    if (isBraking && speedKmh > 34) {
      intensity = Math.max(intensity, THREE.MathUtils.clamp((speedKmh - 32) / 55, 0.2, 0.58));
    }
    return intensity;
  }

  private recordSkidPoint(
    track: SkidTrackState,
    contactPoint: THREE.Vector3,
    intensity: number,
  ): boolean {
    this.tempCurrPos.set(
      contactPoint.x,
      contactPoint.y + VehicleDriftFx.SKID_LIFT_Y,
      contactPoint.z,
    );

    if (!track.hasPrev) {
      track.prevPos.copy(this.tempCurrPos);
      track.prevLeft.copy(this.tempCurrPos);
      track.prevRight.copy(this.tempCurrPos);
      track.hasPrev = true;
      return false;
    }

    this.tempSegDir.subVectors(this.tempCurrPos, track.prevPos);
    const dist = this.tempSegDir.length();
    if (dist > VehicleDriftFx.MAX_SKID_STEP) {
      track.prevPos.copy(this.tempCurrPos);
      track.prevLeft.copy(this.tempCurrPos);
      track.prevRight.copy(this.tempCurrPos);
      return false;
    }
    if (dist < VehicleDriftFx.MIN_SKID_STEP) {
      return false;
    }

    this.tempSegDir.divideScalar(dist);
    this.tempRight.crossVectors(this.tempSegDir, this.upVec);
    if (this.tempRight.lengthSq() < 1e-4) {
      return false;
    }
    this.tempRight.normalize().multiplyScalar(VehicleDriftFx.SKID_HALF_WIDTH);

    // 首次成段时顺带初始化起点左右边缘，保证贴地胎印首端宽度连贯
    if (track.prevLeft.distanceToSquared(track.prevRight) < 1e-5) {
      track.prevLeft.copy(track.prevPos).sub(this.tempRight);
      track.prevRight.copy(track.prevPos).add(this.tempRight);
    }

    this.tempCurrLeft.copy(this.tempCurrPos).sub(this.tempRight);
    this.tempCurrRight.copy(this.tempCurrPos).add(this.tempRight);

    const slot = this.skidCursor;
    this.skidCursor = (this.skidCursor + 1) % VehicleDriftFx.MAX_SKID_SEGMENTS;
    const baseVert = slot * 4;
    const pOff = baseVert * 3;
    const widthScale = THREE.MathUtils.clamp(0.72 + intensity * 0.35, 0.72, 1.08);
    if (widthScale !== 1) {
      this.tempRight.multiplyScalar(widthScale);
      this.tempCurrLeft.copy(this.tempCurrPos).sub(this.tempRight);
      this.tempCurrRight.copy(this.tempCurrPos).add(this.tempRight);
    }

    this.skidPositions[pOff] = track.prevLeft.x;
    this.skidPositions[pOff + 1] = track.prevLeft.y;
    this.skidPositions[pOff + 2] = track.prevLeft.z;

    this.skidPositions[pOff + 3] = track.prevRight.x;
    this.skidPositions[pOff + 4] = track.prevRight.y;
    this.skidPositions[pOff + 5] = track.prevRight.z;

    this.skidPositions[pOff + 6] = this.tempCurrRight.x;
    this.skidPositions[pOff + 7] = this.tempCurrRight.y;
    this.skidPositions[pOff + 8] = this.tempCurrRight.z;

    this.skidPositions[pOff + 9] = this.tempCurrLeft.x;
    this.skidPositions[pOff + 10] = this.tempCurrLeft.y;
    this.skidPositions[pOff + 11] = this.tempCurrLeft.z;

    track.prevPos.copy(this.tempCurrPos);
    track.prevLeft.copy(this.tempCurrLeft);
    track.prevRight.copy(this.tempCurrRight);
    return true;
  }

  private spawnSmokePuff(
    contactPoint: THREE.Vector3,
    intensity: number,
    isDusk: boolean,
  ): void {
    const p = this.smokeParticles[this.smokeCursor];
    this.smokeCursor = (this.smokeCursor + 1) % VehicleDriftFx.MAX_SMOKE_PARTICLES;

    p.active = true;
    p.age = 0;
    p.maxAge = 0.65 + Math.random() * 0.48;
    p.pos.set(
      contactPoint.x + (Math.random() - 0.5) * 0.24,
      contactPoint.y + 0.22,
      contactPoint.z + (Math.random() - 0.5) * 0.24,
    );
    p.vel.set(
      (Math.random() - 0.5) * 1.15,
      0.55 + Math.random() * 0.55,
      (Math.random() - 0.5) * 1.15,
    );
    p.roll = Math.random() * Math.PI * 2;
    p.rollSpeed = (Math.random() - 0.5) * 1.6;
    p.startScale = 0.42 + intensity * 0.18;
    p.endScale = 1.65 + intensity * 0.95;
    p.peakAlpha = (isDusk ? 0.34 : 0.46) * THREE.MathUtils.clamp(intensity, 0.4, 1.0);
  }

  private updateSmokeParticles(dt: number, cameraQuat: THREE.Quaternion): void {
    let anyChanged = false;
    const drag = Math.exp(-1.9 * dt);

    for (let i = 0; i < this.smokeParticles.length; i += 1) {
      const p = this.smokeParticles[i];
      if (!p.active) {
        continue;
      }

      anyChanged = true;
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.active = false;
        this.smokeMesh.setMatrixAt(i, this.zeroMatrix);
        continue;
      }

      const t = p.age / p.maxAge;
      p.pos.addScaledVector(p.vel, dt);
      p.vel.x *= drag;
      p.vel.z *= drag;
      p.roll += p.rollSpeed * dt;

      // 柔边烟团平滑膨胀并在末段柔和收散，避免原生材质硬消失闪烁
      const envelope = Math.sin(t * Math.PI);
      const scale = Math.max(
        0.04,
        THREE.MathUtils.lerp(p.startScale, p.endScale, Math.pow(t, 0.65)) *
          Math.pow(envelope, 0.45),
      );

      this.rollQuat.setFromAxisAngle(this.zAxis, p.roll);
      this.billboardQuat.multiplyQuaternions(cameraQuat, this.rollQuat);
      this.dummyScale.set(scale, scale, 1);
      this.dummyMatrix.compose(p.pos, this.billboardQuat, this.dummyScale);
      this.smokeMesh.setMatrixAt(i, this.dummyMatrix);
    }

    if (anyChanged) {
      this.smokeMesh.instanceMatrix.needsUpdate = true;
    }
  }
}
