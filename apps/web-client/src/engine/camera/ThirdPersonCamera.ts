import * as THREE from 'three';

/**
 * 基于 BVH 快速射线遮挡裁剪的 GTA 式第三人称弹簧臂跟随相机
 * 支持步行近距观察与高速驾驶动态拉远及 FOV 扩张
 */
export class ThirdPersonCamera {
  public readonly camera: THREE.PerspectiveCamera;

  private readonly currentLookAt = new THREE.Vector3(0, 4, 0);
  private readonly desiredPosition = new THREE.Vector3();
  private readonly pivotTarget = new THREE.Vector3();
  private readonly rayDirection = new THREE.Vector3();
  private readonly raycaster = new THREE.Raycaster();
  private smoothedDriveBlend = 0;

  /** 相机与遮挡墙面保持的最小安全净距，防止近裁剪面穿墙看到吊脚楼或桥体内部 */
  private static readonly WALL_CLEARANCE_METERS = 0.42;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(60, aspect, 0.25, 3600);
    this.camera.position.set(0, 80, 14);
    this.raycaster.firstHitOnly = true;
  }

  public resize(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  /** 每帧平滑更新弹簧臂目标位置、BVH 碰撞收缩与高速动态视场角（轨道模式自动切入车头无遮挡全景观景） */
  public update(params: {
    dt: number;
    targetPosition: THREE.Vector3;
    yaw: number;
    pitch: number;
    isDriving: boolean;
    driveBlend?: number;
    isTransit?: boolean;
    speedKmh: number;
    occluders: THREE.Object3D[];
  }): void {
    const {
      dt,
      targetPosition,
      yaw,
      pitch,
      isDriving,
      driveBlend = isDriving ? 1 : 0,
      isTransit = false,
      speedKmh,
      occluders,
    } = params;

    if (isTransit) {
      // 轨道乘行使用车头前方无遮挡全景观景位，彻底规避穿楼门洞顶板与桥体上层箱梁遮挡
      const posLerp = 1 - Math.exp(-18 * dt);
      this.camera.position.lerp(targetPosition, posLerp);

      const cosPitch = Math.cos(pitch);
      const lookX = -Math.sin(yaw) * cosPitch;
      const lookY = -Math.sin(pitch);
      const lookZ = -Math.cos(yaw) * cosPitch;
      this.pivotTarget.set(
        this.camera.position.x + lookX * 32,
        this.camera.position.y + lookY * 32,
        this.camera.position.z + lookZ * 32,
      );
      this.currentLookAt.copy(this.pivotTarget);
      this.camera.lookAt(this.currentLookAt);

      const transitFov = 68;
      if (Math.abs(this.camera.fov - transitFov) > 0.05) {
        this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, transitFov, 1 - Math.exp(-8 * dt));
        this.camera.updateProjectionMatrix();
      }
      return;
    }

    this.smoothedDriveBlend = THREE.MathUtils.lerp(
      this.smoothedDriveBlend,
      THREE.MathUtils.clamp(driveBlend, 0, 1),
      1 - Math.exp(-8.5 * Math.max(0.001, dt)),
    );
    const blend = this.smoothedDriveBlend;

    const verticalOffset = THREE.MathUtils.lerp(1.55, 1.75, blend);
    const baseArmLength = THREE.MathUtils.lerp(4.6, 7.6, blend);
    const speedPullback = blend * Math.min(2.4, speedKmh * 0.025);
    const maxArmLength = baseArmLength + speedPullback;

    this.pivotTarget.set(
      targetPosition.x,
      targetPosition.y + verticalOffset,
      targetPosition.z,
    );

    const horizontalDist = maxArmLength * Math.cos(pitch);
    const offsetX = Math.sin(yaw) * horizontalDist;
    const offsetZ = Math.cos(yaw) * horizontalDist;
    const offsetY = maxArmLength * Math.sin(pitch);

    this.rayDirection.set(offsetX, offsetY, offsetZ).normalize();
    let effectiveDistance = maxArmLength;

    if (occluders.length > 0) {
      this.raycaster.set(this.pivotTarget, this.rayDirection);
      this.raycaster.far = maxArmLength;
      const hits = this.raycaster.intersectObjects(occluders, false);
      if (hits.length > 0) {
        effectiveDistance = Math.max(
          1.1,
          hits[0].distance - ThirdPersonCamera.WALL_CLEARANCE_METERS,
        );
      }
    }

    this.desiredPosition
      .copy(this.pivotTarget)
      .addScaledVector(this.rayDirection, effectiveDistance);

    const posLerp = 1 - Math.exp(-16 * dt);
    const lookLerp = 1 - Math.exp(-22 * dt);

    this.camera.position.lerp(this.desiredPosition, posLerp);
    this.currentLookAt.lerp(this.pivotTarget, lookLerp);
    this.camera.lookAt(this.currentLookAt);

    const targetFov = THREE.MathUtils.lerp(58, 62 + Math.min(14, speedKmh * 0.14), blend);
    if (Math.abs(this.camera.fov - targetFov) > 0.05) {
      this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, targetFov, 1 - Math.exp(-8 * dt));
      this.camera.updateProjectionMatrix();
    }
  }
}
