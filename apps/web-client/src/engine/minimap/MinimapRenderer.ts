import { RoadGraphNavigator } from '@/engine/minimap/RoadGraphNavigator';
import type {
  RadarFrameState,
  RadarNavSummary,
  RadarPackData,
  RadarRoadSegment,
  RadarZoomMode,
} from '@/engine/minimap/RadarTypes';

interface ProjectedPt {
  sx: number;
  sy: number;
}

/**
 * 纯 TypeScript 驱动的左下角 GTA 式重庆 8D 立体分层小地图雷达渲染器
 * 具备：
 * - 离线预烘焙的两江河道岸线、山体阴坡浮雕与 12m 等高线底图
 * - 下穿滨江层 / 当前平街层（含虚线山城梯坎）/ 高架跨江桥层的真三维视差抬升与桥底投影
 * - 随步行/驾车自动重规划的立体路网 A* 战术导航路径与边缘吸附地标信标
 */
export class MinimapRenderer {
  private pack: RadarPackData | null = null;
  private navigator: RoadGraphNavigator | null = null;
  private reliefCanvas: HTMLCanvasElement | null = null;
  private heightGrid: Float32Array | null = null;

  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private cssWidth = 292;
  private cssHeight = 192;
  private dpr = 1;

  private zoomMode: RadarZoomMode = 'street';
  private currentRangeMeters = 165;
  private currentTiltRad = 0.42;
  private currentFocusX = 0;
  private currentFocusZ = 0;
  private currentViewYaw = 0;
  private viewPrimed = false;

  private navTarget: { x: number; y: number; z: number; label: string } | null = null;
  private navPath: Array<[number, number, number]> = [];
  private navPathDrivingMode = false;
  private lastRouteOrigin = { x: Infinity, z: Infinity };

  private lastPlayerPos = { x: 0, y: 0, z: 0 };

  private static readonly RELIEF_TEX_SIZE = 720;
  private static readonly LAYER_THRESHOLD_METERS = 7.5;
  private static readonly VERTICAL_PARALLAX_GAIN = 1.45;
  // 渝中半岛全景鸟瞰居中锚点，涵盖洪崖洞、解放碑、来福士、千厮门与李子坝全部五大核心地标
  private static readonly PENINSULA_CENTER_X = 25;
  private static readonly PENINSULA_CENTER_Z = -65;

  public async loadPack(url = '/chunks/yuzhong_0_0.radar.json'): Promise<void> {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`加载渝中立体小地图雷达数据包失败: HTTP ${res.status}`);
    }
    const data = (await res.json()) as RadarPackData;
    this.pack = data;
    this.heightGrid = this.decodeHeightGrid(data);
    this.reliefCanvas = this.bakeTopographicReliefCanvas(data, this.heightGrid);
    this.navigator = new RoadGraphNavigator(data.roads);
  }

  public attachCanvas(canvas: HTMLCanvasElement | null): void {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.syncCanvasResolution();
  }

  public getZoomMode(): RadarZoomMode {
    return this.zoomMode;
  }

  /** 共享已加载的三维分级路网数据，供城市 AI 车流系统直接构建有向车道拓扑 */
  public getRoads(): RadarRoadSegment[] {
    return this.pack ? this.pack.roads : [];
  }

  /** 暴露已解析的完整雷达空间包，供街景道具、中文招牌与空间环境音效共享地理底座 */
  public getRadarPack(): RadarPackData | null {
    return this.pack;
  }

  /** 暴露三维分层路网导航器，供车辆脱困道路对齐与极速挑战赛道检查点生成复用 */
  public getRoadNavigator(): RoadGraphNavigator | null {
    return this.navigator;
  }

  /** 按世界坐标双线性采样渝中半岛地形高程（米） */
  public sampleTerrainHeight(worldX: number, worldZ: number): number {
    return this.sampleTerrainY(worldX, worldZ);
  }

  public toggleZoomMode(): RadarZoomMode {
    this.zoomMode = this.zoomMode === 'street' ? 'peninsula' : 'street';
    return this.zoomMode;
  }

  /** 预置玩家初始三维坐标，确保首帧前规划导航路线即从真实出生点起算 */
  public primePlayerPosition(x: number, y: number, z: number): void {
    this.lastPlayerPos = { x, y, z };
  }

  /** 设置或更新三维路网 GPS 战术导航终点 */
  public setWaypoint(x: number, y: number, z: number, label: string, isDriving: boolean): void {
    this.navTarget = { x, y, z, label };
    this.recomputeNavRoute(isDriving);
  }

  public clearWaypoint(): void {
    this.navTarget = null;
    this.navPath = [];
  }

  /** 将雷达画布上的鼠标点击像素反投影回三维世界坐标，吸附最近道路并建立 GPS 导航 */
  public setWaypointFromCanvasClick(offsetX: number, offsetY: number, isDriving: boolean): void {
    if (!this.pack || !this.navigator) {
      return;
    }
    const cx = this.cssWidth * 0.5;
    const cy = this.getFocusCenterY();
    const scale = (this.cssWidth * 0.5) / this.currentRangeMeters;
    const cosTilt = Math.max(0.35, Math.cos(this.currentTiltRad));

    const rx = (offsetX - cx) / scale;
    const ryDown = (offsetY - cy) / (scale * cosTilt);

    const cosYaw = Math.cos(this.currentViewYaw);
    const sinYaw = Math.sin(this.currentViewYaw);
    const dx = rx * cosYaw + ryDown * sinYaw;
    const dz = -rx * sinYaw + ryDown * cosYaw;

    const half = this.pack.halfExtent - 12;
    const worldX = Math.max(-half, Math.min(half, this.currentFocusX + dx));
    const worldZ = Math.max(-half, Math.min(half, this.currentFocusZ + dz));
    const terrainY = this.sampleTerrainY(worldX, worldZ);

    const snapped = this.navigator.snapToNearestNode(worldX, terrainY, worldZ, isDriving);
    if (snapped) {
      const roadTitle = snapped.roadName ? `导航 · ${snapped.roadName}` : '战术导航标点';
      this.setWaypoint(snapped.x, snapped.y, snapped.z, roadTitle, isDriving);
    } else {
      this.setWaypoint(worldX, terrainY, worldZ, '战术导航标点', isDriving);
    }
  }

  /** 导出当前 GPS 导航终点与三维路径点序列，供 3D 实景导引光柱与雷达同步渲染 */
  public getNavRouteSnapshot(): {
    target: { x: number; y: number; z: number } | null;
    path: ReadonlyArray<[number, number, number]>;
  } {
    return {
      target: this.navTarget,
      path: this.navPath,
    };
  }

  /** 读取当前 GPS 导航剩余路径距离与相对目标海拔高差摘要 */
  public getNavSummary(): RadarNavSummary {
    if (!this.navTarget) {
      return {
        active: false,
        targetLabel: '',
        distanceMeters: 0,
        deltaElevationMeters: 0,
      };
    }

    let totalDist = 0;
    if (this.navPath.length >= 2) {
      for (let i = 0; i < this.navPath.length - 1; i += 1) {
        const a = this.navPath[i];
        const b = this.navPath[i + 1];
        totalDist += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      }
    } else {
      totalDist = Math.hypot(
        this.navTarget.x - this.lastPlayerPos.x,
        this.navTarget.z - this.lastPlayerPos.z,
      );
    }

    return {
      active: true,
      targetLabel: this.navTarget.label,
      distanceMeters: Math.round(totalDist),
      deltaElevationMeters: Math.round(this.navTarget.y - this.lastPlayerPos.y),
    };
  }

  /** 在主渲染循环中以 60/120 FPS 直接绘制三维分层小地图画面 */
  public renderFrame(state: RadarFrameState): void {
    if (!this.canvas || !this.ctx || !this.pack || !this.reliefCanvas) {
      return;
    }
    this.syncCanvasResolution();

    this.lastPlayerPos = { x: state.playerX, y: state.playerY, z: state.playerZ };

    const isPeninsula = this.zoomMode === 'peninsula';
    const targetRange = isPeninsula
      ? 795
      : state.isDriving
        ? 215 + Math.min(130, state.speedKmh * 1.15)
        : 150;
    const targetTilt = isPeninsula ? 0.12 : state.isDriving ? 0.62 : 0.4;
    const targetFocusX = isPeninsula ? MinimapRenderer.PENINSULA_CENTER_X : state.playerX;
    const targetFocusZ = isPeninsula ? MinimapRenderer.PENINSULA_CENTER_Z : state.playerZ;
    const targetYaw = isPeninsula ? 0 : state.cameraYaw;

    if (!this.viewPrimed) {
      this.currentFocusX = targetFocusX;
      this.currentFocusZ = targetFocusZ;
      this.currentViewYaw = targetYaw;
      this.viewPrimed = true;
    }

    const smooth = 1 - Math.exp(-8.5 * state.dt);
    this.currentRangeMeters += (targetRange - this.currentRangeMeters) * smooth;
    this.currentTiltRad += (targetTilt - this.currentTiltRad) * smooth;
    this.currentFocusX += (targetFocusX - this.currentFocusX) * smooth;
    this.currentFocusZ += (targetFocusZ - this.currentFocusZ) * smooth;
    const yawDiff = Math.atan2(
      Math.sin(targetYaw - this.currentViewYaw),
      Math.cos(targetYaw - this.currentViewYaw),
    );
    this.currentViewYaw += yawDiff * smooth;

    if (this.navTarget) {
      const distToGoal = Math.hypot(
        this.navTarget.x - state.playerX,
        this.navTarget.z - state.playerZ,
      );
      if (distToGoal < 16 && Math.abs(this.navTarget.y - state.playerY) < 12) {
        this.clearWaypoint();
      } else if (
        this.navPathDrivingMode !== state.isDriving ||
        Math.hypot(
          state.playerX - this.lastRouteOrigin.x,
          state.playerZ - this.lastRouteOrigin.z,
        ) > 26
      ) {
        this.recomputeNavRoute(state.isDriving);
      }
    }

    const ctx = this.ctx;
    const w = this.cssWidth;
    const h = this.cssHeight;
    const cx = w * 0.5;
    const cy = this.getFocusCenterY();
    const scale = (w * 0.5) / this.currentRangeMeters;
    const cosTilt = Math.cos(this.currentTiltRad);
    const sinTilt = Math.sin(this.currentTiltRad);
    const cosYaw = Math.cos(this.currentViewYaw);
    const sinYaw = Math.sin(this.currentViewYaw);

    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    ctx.fillStyle = '#081b28';
    ctx.fillRect(0, 0, w, h);

    this.drawReliefBaseLayer(ctx, cx, cy, scale, cosTilt);

    const project3D = (wx: number, wy: number, wz: number, useVerticalLift = true): ProjectedPt => {
      const dx = wx - this.currentFocusX;
      const dz = wz - this.currentFocusZ;
      const dy = useVerticalLift ? wy - state.playerY : 0;
      const rx = dx * cosYaw - dz * sinYaw;
      const rzForward = -dx * sinYaw - dz * cosYaw;
      return {
        sx: cx + rx * scale,
        sy:
          cy -
          (rzForward * cosTilt + dy * MinimapRenderer.VERTICAL_PARALLAX_GAIN * sinTilt) * scale,
      };
    };

    const cullRadius = this.currentRangeMeters * 1.75;
    const lowerRoads: RadarRoadSegment[] = [];
    const gradeRoads: RadarRoadSegment[] = [];
    const upperRoads: RadarRoadSegment[] = [];

    for (const rd of this.pack.roads) {
      const midPt = rd.pts[rd.pts.length >> 1];
      if (
        Math.hypot(midPt[0] - this.currentFocusX, midPt[2] - this.currentFocusZ) >
        cullRadius + 240
      ) {
        continue;
      }
      const dy = rd.avgY - state.playerY;
      if (rd.bridge || dy > MinimapRenderer.LAYER_THRESHOLD_METERS) {
        upperRoads.push(rd);
      } else if (dy < -MinimapRenderer.LAYER_THRESHOLD_METERS) {
        lowerRoads.push(rd);
      } else {
        gradeRoads.push(rd);
      }
    }

    this.drawRoadBatch(ctx, lowerRoads, project3D, 'lower', scale);
    this.drawBuildingsLayer(ctx, project3D, cullRadius);
    this.drawRoadBatch(ctx, gradeRoads, project3D, 'grade', scale);
    this.drawElevatedBridgeShadows(ctx, upperRoads, project3D, scale);
    this.drawRoadBatch(ctx, upperRoads, project3D, 'upper', scale);
    this.drawTransitTracksAndLiveTraffic(ctx, state, project3D);

    if (this.navTarget && this.navPath.length >= 2) {
      this.drawGpsRouteRibbon(ctx, project3D, state.elapsedSeconds);
    }

    const playerPt = project3D(state.playerX, state.playerY, state.playerZ, true);
    if (!isPeninsula) {
      this.drawCameraFovCone(ctx, playerPt.sx, playerPt.sy);
    }

    if (!state.isDriving) {
      this.drawParkedVehicleBlip(ctx, state, project3D, w, h);
    }

    this.drawLandmarkAndWaypointBlips(ctx, state, project3D, w, h);
    this.drawRadarVignetteAndCompass(ctx, w, h, this.currentViewYaw);
    this.drawPlayerChevron(
      ctx,
      playerPt.sx,
      playerPt.sy,
      state.playerYaw,
      this.currentViewYaw,
      state.isDriving,
    );

    ctx.restore();
  }

  private getFocusCenterY(): number {
    return this.zoomMode === 'peninsula' ? this.cssHeight * 0.5 : this.cssHeight * 0.65;
  }

  private recomputeNavRoute(isDriving: boolean): void {
    if (!this.navTarget || !this.navigator) {
      return;
    }
    this.navPathDrivingMode = isDriving;
    this.lastRouteOrigin = { x: this.lastPlayerPos.x, z: this.lastPlayerPos.z };
    this.navPath = this.navigator.computeRoute(
      this.lastPlayerPos,
      this.navTarget,
      !isDriving,
    );
  }

  private syncCanvasResolution(): void {
    if (!this.canvas) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const nextW = Math.max(180, Math.round(rect.width || 292));
    const nextH = Math.max(120, Math.round(rect.height || 192));
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);

    const targetPixelW = Math.round(nextW * nextDpr);
    const targetPixelH = Math.round(nextH * nextDpr);

    if (this.canvas.width !== targetPixelW || this.canvas.height !== targetPixelH) {
      this.canvas.width = targetPixelW;
      this.canvas.height = targetPixelH;
    }
    this.cssWidth = nextW;
    this.cssHeight = nextH;
    this.dpr = nextDpr;
  }

  private decodeHeightGrid(data: RadarPackData): Float32Array {
    const binary = atob(data.heightB64);
    const len = binary.length;
    const out = new Float32Array(len);
    const span = data.maxY - data.minY;
    for (let i = 0; i < len; i += 1) {
      out[i] = data.minY + (binary.charCodeAt(i) / 255) * span;
    }
    return out;
  }

  private sampleTerrainY(worldX: number, worldZ: number): number {
    if (!this.pack || !this.heightGrid) {
      return 0;
    }
    const n = this.pack.gridN;
    const half = this.pack.halfExtent;
    const step = (2 * half) / (n - 1);
    const fx = Math.max(0, Math.min(n - 1.001, (worldX + half) / step));
    const fz = Math.max(0, Math.min(n - 1.001, (worldZ + half) / step));
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const tx = fx - ix;
    const tz = fz - iz;
    const g = this.heightGrid;
    const v00 = g[iz * n + ix];
    const v10 = g[iz * n + ix + 1];
    const v01 = g[(iz + 1) * n + ix];
    const v11 = g[(iz + 1) * n + ix + 1];
    return (v00 * (1 - tx) + v10 * tx) * (1 - tz) + (v01 * (1 - tx) + v11 * tx) * tz;
  }

  /** 离线烘焙 720×720 两江岸线、西北向山体浮雕阴影与 12m 等高线战术地形底图 */
  private bakeTopographicReliefCanvas(
    data: RadarPackData,
    grid: Float32Array,
  ): HTMLCanvasElement {
    const size = MinimapRenderer.RELIEF_TEX_SIZE;
    const offscreen = document.createElement('canvas');
    offscreen.width = size;
    offscreen.height = size;
    const octx = offscreen.getContext('2d');
    if (!octx) {
      return offscreen;
    }

    const img = octx.createImageData(size, size);
    const pixels = img.data;
    const n = data.gridN;
    const waterThreshold = data.waterY + 0.85;

    const sampleAt = (uNorm: number, vNorm: number): number => {
      const fx = Math.max(0, Math.min(n - 1.001, uNorm * (n - 1)));
      const fz = Math.max(0, Math.min(n - 1.001, vNorm * (n - 1)));
      const ix = Math.floor(fx);
      const iz = Math.floor(fz);
      const tx = fx - ix;
      const tz = fz - iz;
      const v00 = grid[iz * n + ix];
      const v10 = grid[iz * n + ix + 1];
      const v01 = grid[(iz + 1) * n + ix];
      const v11 = grid[(iz + 1) * n + ix + 1];
      return (v00 * (1 - tx) + v10 * tx) * (1 - tz) + (v01 * (1 - tx) + v11 * tx) * tz;
    };

    const eps = 1 / size;
    for (let py = 0; py < size; py += 1) {
      const vNorm = py / (size - 1);
      for (let px = 0; px < size; px += 1) {
        const uNorm = px / (size - 1);
        const h = sampleAt(uNorm, vNorm);
        const pIdx = (py * size + px) * 4;

        if (h <= waterThreshold) {
          const depthRatio = Math.max(0, Math.min(1, (waterThreshold - h) / 6.5));
          const hRight = sampleAt(Math.min(1, uNorm + eps * 2), vNorm);
          const hDown = sampleAt(uNorm, Math.min(1, vNorm + eps * 2));
          const isShoreline = hRight > waterThreshold || hDown > waterThreshold;

          if (isShoreline) {
            pixels[pIdx] = 48;
            pixels[pIdx + 1] = 104;
            pixels[pIdx + 2] = 138;
          } else {
            pixels[pIdx] = Math.round(14 - depthRatio * 6);
            pixels[pIdx + 1] = Math.round(44 - depthRatio * 15);
            pixels[pIdx + 2] = Math.round(64 - depthRatio * 18);
          }
          pixels[pIdx + 3] = 255;
          continue;
        }

        const hx = sampleAt(Math.min(1, uNorm + eps), vNorm) - h;
        const hz = sampleAt(uNorm, Math.min(1, vNorm + eps)) - h;
        const shade = Math.max(-0.22, Math.min(0.24, (-hx * 0.7 - hz * 0.7) * 0.28));
        const elevNorm = Math.max(0, Math.min(1, (h - waterThreshold) / 82));

        // 每 12m 海拔绘制一条精密山城地形等高线
        const contourPhase = ((h + data.elevationDatum) % 12 + 12) % 12;
        const gradMag = Math.hypot(hx, hz);
        const isContour = gradMag > 0.08 && contourPhase < Math.min(0.95, gradMag * 1.45);

        let r = 22 + elevNorm * 16 + shade * 36;
        let g = 34 + elevNorm * 20 + shade * 42;
        let b = 50 + elevNorm * 22 + shade * 48;

        if (isContour) {
          r += 16;
          g += 24;
          b += 32;
        }

        pixels[pIdx] = Math.max(12, Math.min(96, Math.round(r)));
        pixels[pIdx + 1] = Math.max(20, Math.min(118, Math.round(g)));
        pixels[pIdx + 2] = Math.max(32, Math.min(142, Math.round(b)));
        pixels[pIdx + 3] = 255;
      }
    }

    octx.putImageData(img, 0, 0);
    return offscreen;
  }

  private drawReliefBaseLayer(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    scale: number,
    cosTilt: number,
  ): void {
    if (!this.pack || !this.reliefCanvas) {
      return;
    }
    const half = this.pack.halfExtent;
    const worldSpan = half * 2;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(scale, scale * cosTilt);
    ctx.rotate(this.currentViewYaw);

    ctx.drawImage(
      this.reliefCanvas,
      -half - this.currentFocusX,
      -half - this.currentFocusZ,
      worldSpan,
      worldSpan,
    );

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.06)';
    ctx.lineWidth = 1 / scale;
    ctx.beginPath();
    for (let g = -900; g <= 900; g += 150) {
      ctx.moveTo(g - this.currentFocusX, -half - this.currentFocusZ);
      ctx.lineTo(g - this.currentFocusX, half - this.currentFocusZ);
      ctx.moveTo(-half - this.currentFocusX, g - this.currentFocusZ);
      ctx.lineTo(half - this.currentFocusX, g - this.currentFocusZ);
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawBuildingsLayer(
    ctx: CanvasRenderingContext2D,
    project3D: (wx: number, wy: number, wz: number, lift?: boolean) => ProjectedPt,
    cullRadius: number,
  ): void {
    if (!this.pack) {
      return;
    }

    ctx.fillStyle = 'rgba(38, 56, 80, 0.62)';
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
    ctx.lineWidth = 0.75;
    ctx.beginPath();

    const heroList = [];
    for (const b of this.pack.buildings) {
      if (Math.hypot(b.cx - this.currentFocusX, b.cz - this.currentFocusZ) > cullRadius) {
        continue;
      }
      if (b.hero) {
        heroList.push(b);
        continue;
      }
      const pts = b.pts;
      for (let i = 0; i < pts.length; i += 1) {
        const p = project3D(pts[i][0], b.y, pts[i][1], true);
        if (i === 0) {
          ctx.moveTo(p.sx, p.sy);
        } else {
          ctx.lineTo(p.sx, p.sy);
        }
      }
      ctx.closePath();
    }
    ctx.fill();
    ctx.stroke();

    // 精雕核心地标琥珀金高亮建筑轮廓（洪崖洞、解放碑、来福士8塔与裙楼、国泰、WFC）
    if (heroList.length > 0) {
      ctx.fillStyle = 'rgba(245, 158, 11, 0.28)';
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.78)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      for (const hb of heroList) {
        const pts = hb.pts;
        for (let i = 0; i < pts.length; i += 1) {
          const p = project3D(pts[i][0], hb.y, pts[i][1], true);
          if (i === 0) {
            ctx.moveTo(p.sx, p.sy);
          } else {
            ctx.lineTo(p.sx, p.sy);
          }
        }
        ctx.closePath();
      }
      ctx.fill();
      ctx.stroke();
    }
  }

  private drawElevatedBridgeShadows(
    ctx: CanvasRenderingContext2D,
    upperRoads: RadarRoadSegment[],
    project3D: (wx: number, wy: number, wz: number, lift?: boolean) => ProjectedPt,
    scale: number,
  ): void {
    if (upperRoads.length === 0) {
      return;
    }
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(2, 6, 23, 0.46)';
    ctx.lineWidth = Math.max(2.2, 8.5 * scale);
    ctx.beginPath();
    for (const rd of upperRoads) {
      const pts = rd.pts;
      for (let i = 0; i < pts.length; i += 1) {
        const p = project3D(pts[i][0], pts[i][1], pts[i][2], false);
        if (i === 0) {
          ctx.moveTo(p.sx, p.sy);
        } else {
          ctx.lineTo(p.sx, p.sy);
        }
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawRoadBatch(
    ctx: CanvasRenderingContext2D,
    roads: RadarRoadSegment[],
    project3D: (wx: number, wy: number, wz: number, lift?: boolean) => ProjectedPt,
    layer: 'lower' | 'grade' | 'upper',
    scale: number,
  ): void {
    if (roads.length === 0) {
      return;
    }
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (layer === 'lower') {
      ctx.globalAlpha = 0.56;
    }

    for (const tier of [2, 1, 0] as const) {
      const tierRoads = roads.filter((r) => r.tier === tier);
      if (tierRoads.length === 0) {
        continue;
      }

      const worldW = tier === 0 ? 10.5 : tier === 1 ? 7.8 : 5.4;
      const corePx = Math.max(tier === 0 ? 2.6 : 1.7, Math.min(7.5, worldW * scale * 0.72));

      ctx.beginPath();
      for (const rd of tierRoads) {
        const pts = rd.pts;
        for (let i = 0; i < pts.length; i += 1) {
          const p = project3D(pts[i][0], pts[i][1], pts[i][2], true);
          if (i === 0) {
            ctx.moveTo(p.sx, p.sy);
          } else {
            ctx.lineTo(p.sx, p.sy);
          }
        }
      }

      // 道路深色描边壳
      ctx.strokeStyle = layer === 'upper' ? '#422006' : '#09101d';
      ctx.lineWidth = corePx + 1.8;
      ctx.stroke();

      // 道路分层语义内芯色（下层冷青灰 / 同层战术银白 / 上层跨江桥高架琥珀金）
      if (layer === 'lower') {
        ctx.strokeStyle = '#3b516b';
      } else if (layer === 'upper') {
        ctx.strokeStyle = tier === 0 ? '#fbbf24' : '#e2b659';
      } else {
        ctx.strokeStyle = tier === 0 ? '#cbd5e1' : tier === 1 ? '#94a3b8' : '#64748b';
      }
      ctx.lineWidth = corePx;
      ctx.stroke();
    }

    // 重庆特色山城石阶梯坎（虚线暖琥珀石阶标识）
    const stepRoads = roads.filter((r) => r.tier === 3);
    if (stepRoads.length > 0 && this.zoomMode === 'street') {
      ctx.setLineDash([2.5, 2.8]);
      ctx.strokeStyle = layer === 'lower' ? '#64748b' : '#f59e0b';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (const rd of stepRoads) {
        const pts = rd.pts;
        for (let i = 0; i < pts.length; i += 1) {
          const p = project3D(pts[i][0], pts[i][1], pts[i][2], true);
          if (i === 0) {
            ctx.moveTo(p.sx, p.sy);
          } else {
            ctx.lineTo(p.sx, p.sy);
          }
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }

  private drawTransitTracksAndLiveTraffic(
    ctx: CanvasRenderingContext2D,
    state: RadarFrameState,
    project3D: (wx: number, wy: number, wz: number, lift?: boolean) => ProjectedPt,
  ): void {
    if (this.pack?.transitLines) {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1.6;
      for (const tl of this.pack.transitLines) {
        ctx.strokeStyle = tl.color;
        ctx.globalAlpha = 0.68;
        ctx.beginPath();
        for (let i = 0; i < tl.pts.length; i += 1) {
          const p = project3D(tl.pts[i][0], tl.pts[i][1], tl.pts[i][2], true);
          if (i === 0) {
            ctx.moveTo(p.sx, p.sy);
          } else {
            ctx.lineTo(p.sx, p.sy);
          }
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // 绘制周边动态行驶中的重庆「黄色法拉利」出租车与社会车辆光点
    if (state.trafficDots.length > 0) {
      ctx.save();
      for (const dot of state.trafficDots) {
        const p = project3D(dot.x, dot.y, dot.z, true);
        if (p.sx < -6 || p.sx > this.cssWidth + 6 || p.sy < -6 || p.sy > this.cssHeight + 6) {
          continue;
        }
        ctx.fillStyle = dot.isTaxi ? '#facc15' : '#94a3b8';
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, dot.isTaxi ? 2.1 : 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 绘制实时穿楼与跨江行驶的多节轨道列车编组矩形光标
    for (const tr of state.trains) {
      ctx.save();
      for (const car of tr.carriages) {
        const p = project3D(car.x, car.y, car.z, true);
        if (p.sx < -14 || p.sx > this.cssWidth + 14 || p.sy < -14 || p.sy > this.cssHeight + 14) {
          continue;
        }
        const heading = this.computeRadarScreenHeading(car.yaw, this.currentViewYaw);
        ctx.save();
        ctx.translate(p.sx, p.sy);
        ctx.rotate(heading);
        ctx.fillStyle = tr.color;
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.roundRect(-2.4, -4.6, 4.8, 9.2, 1.4);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }
  }

  private drawGpsRouteRibbon(
    ctx: CanvasRenderingContext2D,
    project3D: (wx: number, wy: number, wz: number, lift?: boolean) => ProjectedPt,
    elapsedSeconds: number,
  ): void {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();
    for (let i = 0; i < this.navPath.length; i += 1) {
      const [px, py, pz] = this.navPath[i];
      const p = project3D(px, py, pz, true);
      if (i === 0) {
        ctx.moveTo(p.sx, p.sy);
      } else {
        ctx.lineTo(p.sx, p.sy);
      }
    }

    ctx.strokeStyle = 'rgba(8, 47, 73, 0.92)';
    ctx.lineWidth = 6.2;
    ctx.stroke();

    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 3.6;
    ctx.stroke();

    ctx.setLineDash([6, 8]);
    ctx.lineDashOffset = -(elapsedSeconds * 24) % 14;
    ctx.strokeStyle = '#e0f2fe';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    ctx.restore();
  }

  private drawCameraFovCone(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
    const coneLen = 62;
    const halfSpread = 0.52;
    const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, coneLen);
    grad.addColorStop(0, 'rgba(248, 250, 252, 0.18)');
    grad.addColorStop(1, 'rgba(248, 250, 252, 0)');

    ctx.save();
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, coneLen, -Math.PI * 0.5 - halfSpread, -Math.PI * 0.5 + halfSpread);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  private drawParkedVehicleBlip(
    ctx: CanvasRenderingContext2D,
    state: RadarFrameState,
    project3D: (wx: number, wy: number, wz: number, lift?: boolean) => ProjectedPt,
    w: number,
    h: number,
  ): void {
    const raw = project3D(state.vehicleX, state.vehicleY, state.vehicleZ, true);
    const clamped = this.clampToRadarFrame(raw.sx, raw.sy, w, h, 14);

    ctx.save();
    ctx.translate(clamped.x, clamped.y);

    const relHeading = this.computeRadarScreenHeading(state.vehicleYaw, this.currentViewYaw);
    ctx.save();
    ctx.rotate(relHeading);
    ctx.fillStyle = '#0f172a';
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(-4.2, -6.5, 8.4, 13, 2.2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#34d399';
    ctx.fillRect(-2.6, -4.2, 5.2, 3.2);
    ctx.restore();

    const dy = state.vehicleY - state.playerY;
    if (Math.abs(dy) > 5.5) {
      this.drawElevationDeltaMicroChevron(ctx, 8.5, -5.5, dy > 0, '#10b981');
    }
    ctx.restore();
  }

  private drawLandmarkAndWaypointBlips(
    ctx: CanvasRenderingContext2D,
    state: RadarFrameState,
    project3D: (wx: number, wy: number, wz: number, lift?: boolean) => ProjectedPt,
    w: number,
    h: number,
  ): void {
    for (let i = 0; i < state.landmarks.length; i += 1) {
      const lm = state.landmarks[i];
      const raw = project3D(lm.x, lm.y, lm.z, true);
      const clamped = this.clampToRadarFrame(raw.sx, raw.sy, w, h, 13);

      ctx.save();
      ctx.translate(clamped.x, clamped.y);
      ctx.globalAlpha = clamped.clamped ? 0.82 : 1;

      // 放大菱形战术地标徽标提升可读性，导航激活地标自动切换青蓝描边高亮
      const isNavGoal =
        this.navTarget !== null &&
        Math.hypot(lm.x - this.navTarget.x, lm.z - this.navTarget.z) < 20;
      ctx.fillStyle = isNavGoal ? '#0c4a6e' : '#0f172a';
      ctx.strokeStyle = isNavGoal ? '#38bdf8' : '#f59e0b';
      ctx.lineWidth = isNavGoal ? 1.8 : 1.5;
      ctx.beginPath();
      ctx.moveTo(0, -7.8);
      ctx.lineTo(7.8, 0);
      ctx.lineTo(0, 7.8);
      ctx.lineTo(-7.8, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isNavGoal ? '#e0f2fe' : '#fbbf24';
      ctx.font = '700 9.5px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), 0, 0.5);

      if (!clamped.clamped) {
        const dy = lm.y - state.playerY;
        if (Math.abs(dy) > 8) {
          this.drawElevationDeltaMicroChevron(ctx, 8.5, -5, dy > 0, '#fbbf24');
        }
      }
      ctx.restore();
    }

    if (this.navTarget) {
      const raw = project3D(this.navTarget.x, this.navTarget.y, this.navTarget.z, true);
      const clamped = this.clampToRadarFrame(raw.sx, raw.sy, w, h, 14);
      const pulse = 5.8 + Math.sin(state.elapsedSeconds * 5.5) * 1.6;

      ctx.save();
      ctx.translate(clamped.x, clamped.y);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(0, 0, pulse + 3, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = '#38bdf8';
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 0, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    const raceCps = state.raceCheckpoints;
    if (raceCps?.current) {
      const curRaw = project3D(raceCps.current.x, raceCps.current.y, raceCps.current.z, true);
      const curPt = this.clampToRadarFrame(curRaw.sx, curRaw.sy, w, h, 14);
      if (raceCps.next) {
        const nextRaw = project3D(raceCps.next.x, raceCps.next.y, raceCps.next.z, true);
        const nextPt = this.clampToRadarFrame(nextRaw.sx, nextRaw.sy, w, h, 14);
        ctx.save();
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.55)';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(curPt.x, curPt.y);
        ctx.lineTo(nextPt.x, nextPt.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(nextPt.x, nextPt.y, 3.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      const rPulse = 6.2 + Math.sin(state.elapsedSeconds * 7.0) * 2.0;
      ctx.save();
      ctx.translate(curPt.x, curPt.y);
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      ctx.arc(0, 0, rPulse + 2.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#fbbf24';
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 0, 5.0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawElevationDeltaMicroChevron(
    ctx: CanvasRenderingContext2D,
    ox: number,
    oy: number,
    isAbove: boolean,
    color: string,
  ): void {
    ctx.fillStyle = color;
    ctx.beginPath();
    if (isAbove) {
      ctx.moveTo(ox, oy - 3);
      ctx.lineTo(ox + 2.8, oy + 1.8);
      ctx.lineTo(ox - 2.8, oy + 1.8);
    } else {
      ctx.moveTo(ox, oy + 3);
      ctx.lineTo(ox + 2.8, oy - 1.8);
      ctx.lineTo(ox - 2.8, oy - 1.8);
    }
    ctx.closePath();
    ctx.fill();
  }

  private drawRadarVignetteAndCompass(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    cameraYaw: number,
  ): void {
    const topGrad = ctx.createLinearGradient(0, 0, 0, 26);
    topGrad.addColorStop(0, 'rgba(8, 15, 28, 0.72)');
    topGrad.addColorStop(1, 'rgba(8, 15, 28, 0)');
    ctx.fillStyle = topGrad;
    ctx.fillRect(0, 0, w, 26);

    // 真北方向 (dx=0, dz=-1) 在当前相机旋转下的雷达边缘轨道坐标
    const cx = w * 0.5;
    const cy = h * 0.5;
    const nx = Math.sin(cameraYaw);
    const ny = -Math.cos(cameraYaw);
    const orbitX = cx + nx * (w * 0.5 - 15);
    const orbitY = cy + ny * (h * 0.5 - 15);
    const clamped = this.clampToRadarFrame(orbitX, orbitY, w, h, 13);

    ctx.save();
    ctx.translate(clamped.x, clamped.y);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.28)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(0, 0, 8.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 9px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', 0, 0.5);
    ctx.restore();
  }

  private drawPlayerChevron(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    entityYaw: number,
    cameraYaw: number,
    isDriving: boolean,
  ): void {
    const angle = this.computeRadarScreenHeading(entityYaw, cameraYaw);

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);

    ctx.fillStyle = isDriving ? '#f59e0b' : '#f8fafc';
    ctx.strokeStyle = '#090f1a';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';

    ctx.beginPath();
    ctx.moveTo(0, -9.2);
    ctx.lineTo(6.6, 7.2);
    ctx.lineTo(0, 3.6);
    ctx.lineTo(-6.6, 7.2);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  /** 将实体三维前进朝向转换为以屏幕正上方为 0 弧度的雷达旋转角 */
  private computeRadarScreenHeading(entityYaw: number, cameraYaw: number): number {
    const fx = Math.sin(entityYaw);
    const fz = Math.cos(entityYaw);
    const screenRight = fx * Math.cos(cameraYaw) - fz * Math.sin(cameraYaw);
    const screenUp = -fx * Math.sin(cameraYaw) - fz * Math.cos(cameraYaw);
    return Math.atan2(screenRight, screenUp);
  }

  private clampToRadarFrame(
    sx: number,
    sy: number,
    w: number,
    h: number,
    pad: number,
  ): { x: number; y: number; clamped: boolean } {
    const minX = pad;
    const maxX = w - pad;
    const minY = pad;
    const maxY = h - pad;
    if (sx >= minX && sx <= maxX && sy >= minY && sy <= maxY) {
      return { x: sx, y: sy, clamped: false };
    }
    const cx = w * 0.5;
    const cy = h * 0.5;
    const dx = sx - cx;
    const dy = sy - cy;
    const tx = dx === 0 ? Infinity : ((dx > 0 ? maxX : minX) - cx) / dx;
    const ty = dy === 0 ? Infinity : ((dy > 0 ? maxY : minY) - cy) / dy;
    const t = Math.min(tx, ty);
    return {
      x: cx + dx * t,
      y: cy + dy * t,
      clamped: true,
    };
  }
}
