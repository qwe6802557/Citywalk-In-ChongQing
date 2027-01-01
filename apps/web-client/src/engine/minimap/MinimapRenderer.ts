import {
  drawBuildingsLayer,
  drawCameraFovCone,
  drawElevatedBridgeShadows,
  drawGpsRouteRibbon,
  drawLandmarkAndWaypointBlips,
  drawParkedVehicleBlip,
  drawPlayerChevron,
  drawRadarVignetteAndCompass,
  drawReliefBaseLayer,
  drawRoadBatch,
  drawTransitTracksAndLiveTraffic,
  type ProjectedRadarPt,
  type RadarNavTargetPoint,
} from '@/engine/minimap/MinimapCanvasLayers';
import {
  bakeTopographicReliefCanvas,
  decodeHeightGrid,
  sampleHeightGrid,
} from '@/engine/minimap/MinimapTerrainRelief';
import { RoadGraphNavigator } from '@/engine/minimap/RoadGraphNavigator';
import type {
  RadarFrameState,
  RadarNavSummary,
  RadarPackData,
  RadarRoadSegment,
  RadarZoomMode,
} from '@/engine/minimap/RadarTypes';

/**
 * 纯 TypeScript 驱动的左下角 GTA 式重庆 8D 立体分层小地图雷达控制器
 * 统筹离线地形浮雕、视口平滑缩放、三维路网 A* 导航重算与分层 Canvas2D 绘制编排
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

  private navTarget: RadarNavTargetPoint | null = null;
  private navPath: Array<[number, number, number]> = [];
  private navReachable = false;
  private navDistanceMeters: number | null = null;
  private navPathDrivingMode = false;
  private lastRouteOrigin = { x: Infinity, y: Infinity, z: Infinity };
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
    this.heightGrid = decodeHeightGrid(data);
    this.reliefCanvas = bakeTopographicReliefCanvas(
      data,
      this.heightGrid,
      MinimapRenderer.RELIEF_TEX_SIZE,
    );
    this.navigator = new RoadGraphNavigator(data.roads, data.roadConnections);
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
    return sampleHeightGrid(this.pack, this.heightGrid, worldX, worldZ);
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
    this.navReachable = false;
    this.navDistanceMeters = null;
    this.lastRouteOrigin = { x: Infinity, y: Infinity, z: Infinity };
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
    const terrainY = this.sampleTerrainHeight(worldX, worldZ);

    const snapped = this.navigator.snapToNearestEdge(worldX, terrainY, worldZ, isDriving);
    if (snapped) {
      const roadTitle = snapped.roadName ? `导航 · ${snapped.roadName}` : '战术导航标点';
      this.setWaypoint(snapped.x, snapped.y, snapped.z, roadTitle, isDriving);
    } else {
      this.setWaypoint(worldX, terrainY, worldZ, '战术导航标点', isDriving);
    }
  }

  /** 导出当前 GPS 导航终点、可达性与三维路径点序列，供 3D 实景信标与雷达同步渲染 */
  public getNavRouteSnapshot(): {
    target: { x: number; y: number; z: number } | null;
    path: ReadonlyArray<[number, number, number]>;
    reachable: boolean;
  } {
    return {
      target: this.navTarget,
      path: this.navPath,
      reachable: this.navReachable,
    };
  }

  /** 读取当前 GPS 导航可达性、剩余道路距离与相对目标海拔高差摘要 */
  public getNavSummary(): RadarNavSummary {
    if (!this.navTarget) {
      return {
        active: false,
        reachable: false,
        targetLabel: '',
        distanceMeters: null,
        deltaElevationMeters: 0,
      };
    }

    return {
      active: true,
      reachable: this.navReachable,
      targetLabel: this.navTarget.label,
      distanceMeters:
        this.navReachable && this.navDistanceMeters !== null
          ? Math.round(this.navDistanceMeters)
          : null,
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
      if (
        this.navReachable &&
        distToGoal < 16 &&
        Math.abs(this.navTarget.y - state.playerY) < 12
      ) {
        this.clearWaypoint();
      } else if (
        this.navPathDrivingMode !== state.isDriving ||
        Math.hypot(
          state.playerX - this.lastRouteOrigin.x,
          state.playerZ - this.lastRouteOrigin.z,
        ) > 26 ||
        Math.abs(state.playerY - this.lastRouteOrigin.y) > 2.5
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
    // 严格裁切至雷达视口矩形，防止 GPS 霓虹辉光向顶部图例与层级标题区溢出
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();

    ctx.fillStyle = '#081b28';
    ctx.fillRect(0, 0, w, h);

    drawReliefBaseLayer(
      ctx,
      this.pack,
      this.reliefCanvas,
      cx,
      cy,
      scale,
      cosTilt,
      this.currentViewYaw,
      this.currentFocusX,
      this.currentFocusZ,
    );

    const project3D = (
      wx: number,
      wy: number,
      wz: number,
      useVerticalLift = true,
    ): ProjectedRadarPt => {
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

    drawRoadBatch(ctx, lowerRoads, project3D, 'lower', scale, this.zoomMode);
    drawBuildingsLayer(
      ctx,
      this.pack,
      project3D,
      this.currentFocusX,
      this.currentFocusZ,
      cullRadius,
    );
    drawRoadBatch(ctx, gradeRoads, project3D, 'grade', scale, this.zoomMode);
    drawElevatedBridgeShadows(ctx, upperRoads, project3D, scale);
    drawRoadBatch(ctx, upperRoads, project3D, 'upper', scale, this.zoomMode);
    drawTransitTracksAndLiveTraffic(
      ctx,
      this.pack,
      state,
      project3D,
      w,
      h,
      this.currentViewYaw,
    );

    if (this.navTarget && this.navReachable && this.navPath.length >= 2) {
      drawGpsRouteRibbon(ctx, this.navPath, project3D, state.elapsedSeconds);
    }

    const playerPt = project3D(state.playerX, state.playerY, state.playerZ, true);
    if (!isPeninsula) {
      drawCameraFovCone(ctx, playerPt.sx, playerPt.sy);
    }
    if (!state.isDriving) {
      drawParkedVehicleBlip(ctx, state, project3D, w, h, this.currentViewYaw);
    }

    drawLandmarkAndWaypointBlips(
      ctx,
      state,
      this.navTarget,
      this.navReachable,
      project3D,
      w,
      h,
    );
    drawRadarVignetteAndCompass(ctx, w, h, this.currentViewYaw);
    drawPlayerChevron(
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
      this.navPath = [];
      this.navReachable = false;
      this.navDistanceMeters = null;
      return;
    }
    this.navPathDrivingMode = isDriving;
    this.lastRouteOrigin = {
      x: this.lastPlayerPos.x,
      y: this.lastPlayerPos.y,
      z: this.lastPlayerPos.z,
    };
    const result = this.navigator.computeRouteResult(
      this.lastPlayerPos,
      this.navTarget,
      !isDriving,
    );
    this.navPath = result.points;
    this.navReachable = result.status !== 'unreachable';
    this.navDistanceMeters = result.distanceMeters;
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
}
