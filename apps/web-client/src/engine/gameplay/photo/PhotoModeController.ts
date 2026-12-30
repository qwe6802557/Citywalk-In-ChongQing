import * as THREE from 'three';
import {
  loadUnlockedAlbumIds,
  PHOTO_ALBUM_LANDMARKS,
  PHOTO_FILTERS,
  saveUnlockedAlbumIds,
  type PhotoAlbumLandmark,
  type PhotoFilterId,
} from '@/engine/gameplay/photo/PhotoCatalog';

/** 投递给 Vue 拍照界面与战术图鉴的只读状态快照 */
export interface PhotoModeSnapshot {
  active: boolean;
  filterId: PhotoFilterId;
  filterLabel: string;
  fov: number;
  showGrid: boolean;
  includeStamp: boolean;
  framedLandmarkId: string;
  framedLandmarkName: string;
  framedLandmarkUnlocked: boolean;
  unlockedIds: string[];
  totalLandmarks: number;
  lastCaptureBanner: string;
  shutterFlashSeq: number;
}

export interface PhotoMoveInput {
  forward: number;
  right: number;
  up: number;
  sprint: boolean;
  yaw: number;
  pitch: number;
  wheelDelta: number;
}

/**
 * 自由拍照打卡模式主控器：
 * - 接管主透视相机执行无碰撞自由飞翔运镜（带绕主角半径上限与地形最小净空防穿地）
 * - 利用视锥体实时识别画面内涵盖的「山城七大名片」核心地标
 * - 驱动单帧高清 PNG 截图导出（可选重庆电影底签）并自动解锁持久化打卡图鉴
 */
export class PhotoModeController {
  private active = false;
  private filterIndex = 0;
  private fov = 56;
  private showGrid = true;
  private includeStamp = true;

  private readonly anchorPos = new THREE.Vector3();
  private readonly camPos = new THREE.Vector3();
  private readonly savedPos = new THREE.Vector3();
  private readonly savedQuat = new THREE.Quaternion();
  private savedFov = 60;

  private readonly forwardVec = new THREE.Vector3();
  private readonly rightVec = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();
  private readonly frustum = new THREE.Frustum();
  private readonly projScreenMat = new THREE.Matrix4();
  private readonly landmarkVec = new THREE.Vector3();
  private readonly ndcVec = new THREE.Vector3();
  private readonly wallRaycaster = new THREE.Raycaster();
  private readonly wallRayDir = new THREE.Vector3();
  private readonly prevCamPos = new THREE.Vector3();

  private readonly unlockedIds: Set<string>;
  private framedLandmark: PhotoAlbumLandmark | null = null;
  private lastCaptureBanner = '';
  private bannerTimerSec = 0;
  private shutterFlashSeq = 0;

  private static readonly MAX_ORBIT_RADIUS = 72;
  private static readonly MIN_FOV = 28;
  private static readonly MAX_FOV = 82;

  constructor() {
    this.unlockedIds = loadUnlockedAlbumIds();
  }

  public isActive(): boolean {
    return this.active;
  }

  public getFilterId(): PhotoFilterId {
    return PHOTO_FILTERS[this.filterIndex].id;
  }

  /** 进入自由拍照模式：以当前第三人称相机位姿无缝接管，避免画面跳切 */
  public enter(camera: THREE.PerspectiveCamera, focusPos: THREE.Vector3): void {
    if (this.active) {
      return;
    }
    this.active = true;
    this.anchorPos.copy(focusPos);
    this.camPos.copy(camera.position);
    this.savedPos.copy(camera.position);
    this.savedQuat.copy(camera.quaternion);
    this.savedFov = camera.fov;
    this.fov = THREE.MathUtils.clamp(camera.fov, PhotoModeController.MIN_FOV, PhotoModeController.MAX_FOV);
  }

  /** 退出自由拍照模式并恢复主相机原始视场角 */
  public exit(camera: THREE.PerspectiveCamera): void {
    if (!this.active) {
      return;
    }
    this.active = false;
    camera.position.copy(this.savedPos);
    camera.quaternion.copy(this.savedQuat);
    camera.fov = this.savedFov;
    camera.updateProjectionMatrix();
    this.framedLandmark = null;
  }

  public setFilterByIndex(index: number): PhotoFilterId {
    const safe = ((index % PHOTO_FILTERS.length) + PHOTO_FILTERS.length) % PHOTO_FILTERS.length;
    this.filterIndex = safe;
    return PHOTO_FILTERS[this.filterIndex].id;
  }

  public setFilterById(id: PhotoFilterId): PhotoFilterId {
    const idx = PHOTO_FILTERS.findIndex((f) => f.id === id);
    if (idx >= 0) {
      this.filterIndex = idx;
    }
    return PHOTO_FILTERS[this.filterIndex].id;
  }

  public toggleGrid(): void {
    this.showGrid = !this.showGrid;
  }

  public toggleStamp(): void {
    this.includeStamp = !this.includeStamp;
  }

  /** 每帧驱动自由运镜、地形防穿地保护及视锥七大地标实时取景判定 */
  public update(
    dt: number,
    camera: THREE.PerspectiveCamera,
    input: PhotoMoveInput,
    sampleGroundY: (x: number, z: number) => number,
    occluders: readonly THREE.Object3D[] = [],
  ): void {
    if (this.bannerTimerSec > 0) {
      this.bannerTimerSec = Math.max(0, this.bannerTimerSec - dt);
      if (this.bannerTimerSec === 0) {
        this.lastCaptureBanner = '';
      }
    }
    if (!this.active) {
      return;
    }

    if (Math.abs(input.wheelDelta) > 0.001) {
      this.fov = THREE.MathUtils.clamp(
        this.fov + input.wheelDelta * 0.035,
        PhotoModeController.MIN_FOV,
        PhotoModeController.MAX_FOV,
      );
    }

    const cosPitch = Math.cos(input.pitch);
    this.forwardVec.set(
      -Math.sin(input.yaw) * cosPitch,
      -Math.sin(input.pitch),
      -Math.cos(input.yaw) * cosPitch,
    ).normalize();
    this.rightVec.set(Math.cos(input.yaw), 0, -Math.sin(input.yaw)).normalize();

    const moveSpeed = input.sprint ? 28 : 13;
    this.prevCamPos.copy(this.camPos);
    this.camPos.addScaledVector(this.forwardVec, input.forward * moveSpeed * dt);
    this.camPos.addScaledVector(this.rightVec, input.right * moveSpeed * dt);
    this.camPos.y += input.up * moveSpeed * 0.78 * dt;

    // 限制自由摄影机在主角周边安全半径内并高于地表至少 0.9m
    const offset = this.lookTarget.subVectors(this.camPos, this.anchorPos);
    const dist = offset.length();
    if (dist > PhotoModeController.MAX_ORBIT_RADIUS) {
      offset.multiplyScalar(PhotoModeController.MAX_ORBIT_RADIUS / dist);
      this.camPos.copy(this.anchorPos).add(offset);
    }
    const minGroundY = sampleGroundY(this.camPos.x, this.camPos.z) + 0.9;
    if (this.camPos.y < minGroundY) {
      this.camPos.y = minGroundY;
    }

    // 检测自由镜头移动路径与建筑墙体碰撞，提前保留 1.1m 安全间距杜绝穿入楼内黑墙
    if (occluders.length > 0) {
      this.wallRayDir.subVectors(this.camPos, this.prevCamPos);
      const stepLen = this.wallRayDir.length();
      if (stepLen > 0.01) {
        this.wallRayDir.divideScalar(stepLen);
        this.wallRaycaster.firstHitOnly = true;
        this.wallRaycaster.set(this.prevCamPos, this.wallRayDir);
        this.wallRaycaster.near = 0.05;
        this.wallRaycaster.far = stepLen + 1.15;
        const hits = this.wallRaycaster.intersectObjects(occluders as THREE.Object3D[], false);
        if (hits.length > 0) {
          const safeDist = Math.max(0, hits[0].distance - 1.15);
          this.camPos.copy(this.prevCamPos).addScaledVector(this.wallRayDir, safeDist);
        }
      }
    }

    camera.position.copy(this.camPos);
    this.lookTarget.copy(this.camPos).addScaledVector(this.forwardVec, 24);
    camera.lookAt(this.lookTarget);

    if (Math.abs(camera.fov - this.fov) > 0.05) {
      camera.fov = this.fov;
      camera.updateProjectionMatrix();
    }

    camera.updateMatrixWorld(true);
    this.detectFramedLandmark(camera);
  }

  /** 执行快门拍摄：保存高清 PNG（可选电影底签）并判定是否新解锁重庆名片图鉴 */
  public capturePhoto(
    sourceCanvas: HTMLCanvasElement,
    elevationMeters: number,
    districtName: string,
  ): { newlyUnlocked: PhotoAlbumLandmark | null } {
    this.shutterFlashSeq += 1;

    let newlyUnlocked: PhotoAlbumLandmark | null = null;
    const hit = this.framedLandmark;
    if (hit && !this.unlockedIds.has(hit.id)) {
      this.unlockedIds.add(hit.id);
      saveUnlockedAlbumIds(this.unlockedIds);
      newlyUnlocked = hit;
      this.lastCaptureBanner = `已打卡解锁「${hit.name}」(${this.unlockedIds.size}/${PHOTO_ALBUM_LANDMARKS.length})`;
    } else if (hit) {
      this.lastCaptureBanner = `已保存「${hit.name}」摄影作品`;
    } else {
      this.lastCaptureBanner = '已保存重庆山城摄影作品';
    }
    this.bannerTimerSec = 3.2;

    this.exportPngFromCanvas(sourceCanvas, elevationMeters, hit ? hit.name : districtName);
    return { newlyUnlocked };
  }

  public getSnapshot(): PhotoModeSnapshot {
    const spec = PHOTO_FILTERS[this.filterIndex];
    return {
      active: this.active,
      filterId: spec.id,
      filterLabel: spec.label,
      fov: Math.round(this.fov),
      showGrid: this.showGrid,
      includeStamp: this.includeStamp,
      framedLandmarkId: this.framedLandmark?.id ?? '',
      framedLandmarkName: this.framedLandmark?.name ?? '',
      framedLandmarkUnlocked: this.framedLandmark
        ? this.unlockedIds.has(this.framedLandmark.id)
        : false,
      unlockedIds: [...this.unlockedIds],
      totalLandmarks: PHOTO_ALBUM_LANDMARKS.length,
      lastCaptureBanner: this.lastCaptureBanner,
      shutterFlashSeq: this.shutterFlashSeq,
    };
  }

  private detectFramedLandmark(camera: THREE.PerspectiveCamera): void {
    this.projScreenMat.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreenMat);

    let best: PhotoAlbumLandmark | null = null;
    let bestScore = Infinity;

    for (const lm of PHOTO_ALBUM_LANDMARKS) {
      this.landmarkVec.set(lm.worldX, lm.worldY, lm.worldZ);
      const dist = camera.position.distanceTo(this.landmarkVec);
      if (dist > lm.maxCaptureRadius) {
        continue;
      }
      if (!this.frustum.containsPoint(this.landmarkVec)) {
        continue;
      }
      this.ndcVec.copy(this.landmarkVec).project(camera);
      if (Math.abs(this.ndcVec.x) > 0.86 || Math.abs(this.ndcVec.y) > 0.86) {
        continue;
      }
      const centerBias = Math.hypot(this.ndcVec.x, this.ndcVec.y);
      const score = centerBias * 0.65 + (dist / lm.maxCaptureRadius) * 0.35;
      if (score < bestScore) {
        bestScore = score;
        best = lm;
      }
    }
    this.framedLandmark = best;
  }

  private exportPngFromCanvas(
    sourceCanvas: HTMLCanvasElement,
    elevationMeters: number,
    titleLabel: string,
  ): void {
    const w = sourceCanvas.width;
    const h = sourceCanvas.height;
    if (w < 4 || h < 4) {
      return;
    }

    const barH = this.includeStamp ? Math.max(68, Math.round(h * 0.072)) : 0;
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h + barH;
    const ctx = out.getContext('2d');
    if (!ctx) {
      return;
    }

    ctx.drawImage(sourceCanvas, 0, 0, w, h);

    if (this.includeStamp && barH > 0) {
      ctx.fillStyle = '#090e18';
      ctx.fillRect(0, h, w, barH);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.55)';
      ctx.fillRect(0, h, w, 2);

      const padX = Math.round(w * 0.025);
      const midY = h + barH * 0.52;
      const fontLg = Math.max(18, Math.round(barH * 0.34));
      const fontSm = Math.max(13, Math.round(barH * 0.22));

      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#f8fafc';
      ctx.font = `600 ${fontLg}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.fillText(`CHONGQING · ${titleLabel}`, padX, midY);

      const filterSpec = PHOTO_FILTERS[this.filterIndex];
      const dateStr = new Date().toISOString().slice(0, 10);
      ctx.textAlign = 'right';
      ctx.fillStyle = '#cbd5e1';
      ctx.font = `500 ${fontSm}px "JetBrains Mono", Consolas, monospace`;
      ctx.fillText(
        `ALT ${Math.round(elevationMeters)}M · ${filterSpec.label} · ${Math.round(this.fov)}MM · ${dateStr}`,
        w - padX,
        midY,
      );
    }

    out.toBlob((blob) => {
      if (!blob) {
        return;
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `citywalk-chongqing-${Date.now()}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    }, 'image/png');
  }
}
