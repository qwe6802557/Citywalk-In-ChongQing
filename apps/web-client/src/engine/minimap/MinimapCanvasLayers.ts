import type {
  RadarFrameState,
  RadarPackData,
  RadarRoadSegment,
  RadarZoomMode,
} from '@/engine/minimap/RadarTypes';

export interface ProjectedRadarPt {
  sx: number;
  sy: number;
}

export type RadarProjectFn = (
  wx: number,
  wy: number,
  wz: number,
  useVerticalLift?: boolean,
) => ProjectedRadarPt;

export interface RadarNavTargetPoint {
  x: number;
  y: number;
  z: number;
  label: string;
}

/** 将实体三维前进朝向转换为以屏幕正上方为 0 弧度的雷达旋转角 */
export function computeRadarScreenHeading(entityYaw: number, cameraYaw: number): number {
  const fx = Math.sin(entityYaw);
  const fz = Math.cos(entityYaw);
  const screenRight = fx * Math.cos(cameraYaw) - fz * Math.sin(cameraYaw);
  const screenUp = -fx * Math.sin(cameraYaw) - fz * Math.cos(cameraYaw);
  return Math.atan2(screenRight, screenUp);
}

/** 将屏幕外地标或标点射线吸附至雷达画布安全边距内 */
export function clampToRadarFrame(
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

/** 绘制离线烘焙的两江山城浮雕地形底图与战术经纬网格 */
export function drawReliefBaseLayer(
  ctx: CanvasRenderingContext2D,
  pack: RadarPackData,
  reliefCanvas: HTMLCanvasElement,
  cx: number,
  cy: number,
  scale: number,
  cosTilt: number,
  viewYaw: number,
  focusX: number,
  focusZ: number,
): void {
  const half = pack.halfExtent;
  const worldSpan = half * 2;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(scale, scale * cosTilt);
  ctx.rotate(viewYaw);

  ctx.drawImage(reliefCanvas, -half - focusX, -half - focusZ, worldSpan, worldSpan);

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.06)';
  ctx.lineWidth = 1 / scale;
  ctx.beginPath();
  for (let g = -900; g <= 900; g += 150) {
    ctx.moveTo(g - focusX, -half - focusZ);
    ctx.lineTo(g - focusX, half - focusZ);
    ctx.moveTo(-half - focusX, g - focusZ);
    ctx.lineTo(half - focusX, g - focusZ);
  }
  ctx.stroke();
  ctx.restore();
}

/** 绘制普通城市建筑轮廓与核心地标琥珀金高亮轮廓 */
export function drawBuildingsLayer(
  ctx: CanvasRenderingContext2D,
  pack: RadarPackData,
  project3D: RadarProjectFn,
  focusX: number,
  focusZ: number,
  cullRadius: number,
): void {
  ctx.fillStyle = 'rgba(38, 56, 80, 0.62)';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
  ctx.lineWidth = 0.75;
  ctx.beginPath();

  const heroList = [];
  for (const b of pack.buildings) {
    if (Math.hypot(b.cx - focusX, b.cz - focusZ) > cullRadius) {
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

/** 绘制高架桥与上层跨江道路投射在下层地面的视差阴影 */
export function drawElevatedBridgeShadows(
  ctx: CanvasRenderingContext2D,
  upperRoads: RadarRoadSegment[],
  project3D: RadarProjectFn,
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

/** 按下穿/平街/上层高架三个立体层级渲染分级道路与虚线山城石阶梯坎 */
export function drawRoadBatch(
  ctx: CanvasRenderingContext2D,
  roads: RadarRoadSegment[],
  project3D: RadarProjectFn,
  layer: 'lower' | 'grade' | 'upper',
  scale: number,
  zoomMode: RadarZoomMode,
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

    ctx.strokeStyle = layer === 'upper' ? '#422006' : '#09101d';
    ctx.lineWidth = corePx + 1.8;
    ctx.stroke();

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
  if (stepRoads.length > 0 && zoomMode === 'street') {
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

/** 绘制轨道交通虚线、实时 AI 车流光点与多节穿楼/跨江列车编组 */
export function drawTransitTracksAndLiveTraffic(
  ctx: CanvasRenderingContext2D,
  pack: RadarPackData,
  state: RadarFrameState,
  project3D: RadarProjectFn,
  cssWidth: number,
  cssHeight: number,
  viewYaw: number,
): void {
  if (pack.transitLines) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.6;
    for (const tl of pack.transitLines) {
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

  if (state.trafficDots.length > 0) {
    ctx.save();
    for (const dot of state.trafficDots) {
      const p = project3D(dot.x, dot.y, dot.z, true);
      if (p.sx < -6 || p.sx > cssWidth + 6 || p.sy < -6 || p.sy > cssHeight + 6) {
        continue;
      }
      ctx.fillStyle = dot.isTaxi ? '#facc15' : '#94a3b8';
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, dot.isTaxi ? 2.1 : 1.7, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  for (const tr of state.trains) {
    ctx.save();
    for (const car of tr.carriages) {
      const p = project3D(car.x, car.y, car.z, true);
      if (p.sx < -14 || p.sx > cssWidth + 14 || p.sy < -14 || p.sy > cssHeight + 14) {
        continue;
      }
      const heading = computeRadarScreenHeading(car.yaw, viewYaw);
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

/** 绘制带流动光效的立体 GPS 导航路径缎带 */
export function drawGpsRouteRibbon(
  ctx: CanvasRenderingContext2D,
  navPath: ReadonlyArray<[number, number, number]>,
  project3D: RadarProjectFn,
  elapsedSeconds: number,
): void {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  ctx.beginPath();
  for (let i = 0; i < navPath.length; i += 1) {
    const [px, py, pz] = navPath[i];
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

/** 绘制街区模式下的玩家视锥扇形 */
export function drawCameraFovCone(ctx: CanvasRenderingContext2D, cx: number, cy: number): void {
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

/** 绘制步行态停放载具标点及相对上下层高差微标 */
export function drawParkedVehicleBlip(
  ctx: CanvasRenderingContext2D,
  state: RadarFrameState,
  project3D: RadarProjectFn,
  w: number,
  h: number,
  viewYaw: number,
): void {
  const raw = project3D(state.vehicleX, state.vehicleY, state.vehicleZ, true);
  const clamped = clampToRadarFrame(raw.sx, raw.sy, w, h, 14);

  ctx.save();
  ctx.translate(clamped.x, clamped.y);

  const relHeading = computeRadarScreenHeading(state.vehicleYaw, viewYaw);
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
    drawElevationDeltaMicroChevron(ctx, 8.5, -5.5, dy > 0, '#10b981');
  }
  ctx.restore();
}

/** 绘制核心地标菱形编号徽标、GPS 脉冲终点与竞速检查点 */
export function drawLandmarkAndWaypointBlips(
  ctx: CanvasRenderingContext2D,
  state: RadarFrameState,
  navTarget: RadarNavTargetPoint | null,
  navReachable: boolean,
  project3D: RadarProjectFn,
  w: number,
  h: number,
): void {
  for (let i = 0; i < state.landmarks.length; i += 1) {
    const lm = state.landmarks[i];
    const raw = project3D(lm.x, lm.y, lm.z, true);
    const clamped = clampToRadarFrame(raw.sx, raw.sy, w, h, 13);

    ctx.save();
    ctx.translate(clamped.x, clamped.y);
    ctx.globalAlpha = clamped.clamped ? 0.82 : 1;

    const isNavGoal =
      navTarget !== null && Math.hypot(lm.x - navTarget.x, lm.z - navTarget.z) < 20;
    ctx.fillStyle = isNavGoal ? (navReachable ? '#0c4a6e' : '#450a0a') : '#0f172a';
    ctx.strokeStyle = isNavGoal ? (navReachable ? '#38bdf8' : '#f87171') : '#f59e0b';
    ctx.lineWidth = isNavGoal ? 1.8 : 1.5;
    ctx.beginPath();
    ctx.moveTo(0, -7.8);
    ctx.lineTo(7.8, 0);
    ctx.lineTo(0, 7.8);
    ctx.lineTo(-7.8, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isNavGoal ? (navReachable ? '#e0f2fe' : '#fee2e2') : '#fbbf24';
    ctx.font = '700 9.5px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(i + 1), 0, 0.5);

    if (!clamped.clamped) {
      const dy = lm.y - state.playerY;
      if (Math.abs(dy) > 8) {
        drawElevationDeltaMicroChevron(ctx, 8.5, -5, dy > 0, '#fbbf24');
      }
    }
    ctx.restore();
  }

  if (navTarget) {
    const raw = project3D(navTarget.x, navTarget.y, navTarget.z, true);
    const clamped = clampToRadarFrame(raw.sx, raw.sy, w, h, 14);
    const pulse = 5.8 + Math.sin(state.elapsedSeconds * 5.5) * 1.6;

    ctx.save();
    ctx.translate(clamped.x, clamped.y);
    ctx.strokeStyle = navReachable ? 'rgba(56, 189, 248, 0.55)' : 'rgba(248, 113, 113, 0.55)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(0, 0, pulse + 3, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = navReachable ? '#38bdf8' : '#f87171';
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
    const curPt = clampToRadarFrame(curRaw.sx, curRaw.sy, w, h, 14);
    if (raceCps.next) {
      const nextRaw = project3D(raceCps.next.x, raceCps.next.y, raceCps.next.z, true);
      const nextPt = clampToRadarFrame(nextRaw.sx, nextRaw.sy, w, h, 14);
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

/** 绘制雷达顶部暗角渐隐层与随镜头旋转的真北轨道指北针 */
export function drawRadarVignetteAndCompass(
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

  const cx = w * 0.5;
  const cy = h * 0.5;
  const nx = Math.sin(cameraYaw);
  const ny = -Math.cos(cameraYaw);
  const orbitX = cx + nx * (w * 0.5 - 15);
  const orbitY = cy + ny * (h * 0.5 - 15);
  const clamped = clampToRadarFrame(orbitX, orbitY, w, h, 13);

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

/** 绘制主角或载具方向箭头光标 */
export function drawPlayerChevron(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  entityYaw: number,
  cameraYaw: number,
  isDriving: boolean,
): void {
  const angle = computeRadarScreenHeading(entityYaw, cameraYaw);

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

function drawElevationDeltaMicroChevron(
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
