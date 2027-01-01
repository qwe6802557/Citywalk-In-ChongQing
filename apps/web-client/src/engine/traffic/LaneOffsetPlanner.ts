import type { TrafficRoadSurfaceSampler } from '@/engine/traffic/TrafficLaneGraph';

export interface LaneFrame2D {
  rx: Float32Array;
  rz: Float32Array;
}

export interface OffsetSupportProbe {
  centerOk: boolean;
  layerMatch: boolean;
  leftWheelOk: boolean;
  rightWheelOk: boolean;
  hitY: number | null;
}

export const MAX_SUBDIV_STEP = 3.5;
export const WHEEL_TRACK_OFFSET = 0.85;
export const WHEEL_PROBE_MARGIN = 0.9;
export const MIN_DRIVABLE_NORMAL_Y = 0.8;
export const MIN_LANE_SEPARATION = 2.35;
export const SOFT_LANE_SEPARATION = 2.15;
export const GROUND_EDGE_MARGIN = 1.12;
export const BRIDGE_EDGE_MARGIN = 1.38;
export const MIN_RELAXED_EDGE_MARGIN = 0.92;

/** 清洗重合节点并按步长细分道路折线，确保收口段与弯道弧段均具备足够横向校验分辨率 */
export function subdivideAndClean(
  pts: ReadonlyArray<[number, number, number]>,
  maxStep: number,
): Array<[number, number, number]> {
  if (pts.length === 0) {
    return [];
  }
  const cleaned: Array<[number, number, number]> = [[pts[0][0], pts[0][1], pts[0][2]]];
  for (let i = 1; i < pts.length; i += 1) {
    const prev = cleaned[cleaned.length - 1];
    const curr = pts[i];
    if (Math.hypot(curr[0] - prev[0], curr[2] - prev[2]) > 0.05) {
      cleaned.push([curr[0], curr[1], curr[2]]);
    }
  }
  if (cleaned.length < 2) {
    return cleaned;
  }

  const dense: Array<[number, number, number]> = [cleaned[0]];
  for (let i = 0; i < cleaned.length - 1; i += 1) {
    const a = cleaned[i];
    const b = cleaned[i + 1];
    const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const nSub = Math.max(1, Math.ceil(segLen / maxStep));
    for (let s = 1; s <= nSub; s += 1) {
      const f = s / nSub;
      dense.push([
        a[0] + (b[0] - a[0]) * f,
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
      ]);
    }
  }
  return dense;
}

/** 计算各顶点右手法线（Three.js X=东, Z=南下前进方向 (dx,dz) 的右侧为 (-dz,dx)） */
export function computeRightNormals(pts: ReadonlyArray<[number, number, number]>): LaneFrame2D {
  const n = pts.length;
  const rx = new Float32Array(n);
  const rz = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    let dx: number;
    let dz: number;
    if (i === 0) {
      dx = pts[1][0] - pts[0][0];
      dz = pts[1][2] - pts[0][2];
    } else if (i === n - 1) {
      dx = pts[n - 1][0] - pts[n - 2][0];
      dz = pts[n - 1][2] - pts[n - 2][2];
    } else {
      dx = pts[i + 1][0] - pts[i - 1][0];
      dz = pts[i + 1][2] - pts[i - 1][2];
      if (Math.hypot(dx, dz) < 1e-4) {
        dx = pts[i + 1][0] - pts[i][0];
        dz = pts[i + 1][2] - pts[i][2];
      }
    }
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) {
      throw new Error(`车道折线第 ${i} 个节点切线退化`);
    }
    rx[i] = -dz / len;
    rz[i] = dx / len;
  }
  return { rx, rz };
}

function computeSafeCorridor(
  leftHw: number,
  rightHw: number,
  edgeMargin: number,
): { lo: number; hi: number } {
  const lo = -leftHw + edgeMargin;
  const hi = rightHw - edgeMargin;
  if (lo <= hi) {
    return { lo, hi };
  }
  const mid = (rightHw - leftHw) * 0.5;
  return { lo: mid, hi: mid };
}

function smoothClamped(
  vals: Float32Array,
  minB: Float32Array,
  maxB: Float32Array,
  passes: number,
): void {
  const n = vals.length;
  if (n < 3) {
    return;
  }
  const tmp = new Float32Array(n);
  for (let p = 0; p < passes; p += 1) {
    tmp[0] = vals[0];
    tmp[n - 1] = vals[n - 1];
    for (let i = 1; i < n - 1; i += 1) {
      const avg = vals[i - 1] * 0.25 + vals[i] * 0.5 + vals[i + 1] * 0.25;
      tmp[i] = Math.max(minB[i], Math.min(maxB[i], avg));
    }
    vals.set(tmp);
  }
}

export function scoreSupport(probe: OffsetSupportProbe): number {
  if (!probe.centerOk) return 0;
  let score = probe.layerMatch ? 2 : 1;
  if (probe.leftWheelOk) score += 2;
  if (probe.rightWheelOk) score += 2;
  return score;
}

export function probeSupport(
  pt: readonly [number, number, number],
  rx: number,
  rz: number,
  lat: number,
  refY: number,
  isBridge: boolean,
  isNearEnd: boolean,
  maxLayerDiff: number,
  sampleRoadSurface: TrafficRoadSurfaceSampler,
): OffsetSupportProbe {
  const x = pt[0] + rx * lat;
  const z = pt[2] + rz * lat;
  const centerHit = sampleRoadSurface(x, z, refY);
  if (
    !centerHit ||
    centerHit.blockedByTerrain ||
    centerHit.normalY < MIN_DRIVABLE_NORMAL_Y ||
    Math.abs(centerHit.y - refY) > maxLayerDiff
  ) {
    return {
      centerOk: false,
      layerMatch: false,
      leftWheelOk: false,
      rightWheelOk: false,
      hitY: null,
    };
  }

  const layerMatch =
    centerHit.isBridge === isBridge || isNearEnd || Math.abs(centerHit.y - refY) <= 0.45;
  const lx = x - rx * WHEEL_PROBE_MARGIN;
  const lz = z - rz * WHEEL_PROBE_MARGIN;
  const rxW = x + rx * WHEEL_PROBE_MARGIN;
  const rzW = z + rz * WHEEL_PROBE_MARGIN;
  const leftHit = sampleRoadSurface(lx, lz, centerHit.y);
  const rightHit = sampleRoadSurface(rxW, rzW, centerHit.y);

  const leftWheelOk = Boolean(
    leftHit &&
      !leftHit.blockedByTerrain &&
      leftHit.normalY >= MIN_DRIVABLE_NORMAL_Y &&
      Math.abs(leftHit.y - centerHit.y) <= 0.2,
  );
  const rightWheelOk = Boolean(
    rightHit &&
      !rightHit.blockedByTerrain &&
      rightHit.normalY >= MIN_DRIVABLE_NORMAL_Y &&
      Math.abs(rightHit.y - centerHit.y) <= 0.2,
  );

  return {
    centerOk: true,
    layerMatch,
    leftWheelOk,
    rightWheelOk,
    hitY: centerHit.y,
  };
}

/**
 * 在道路自身有效路幅内搜寻最近的双轮全支承合法位置；
 * 严格约束搜索包络不越界跳转至邻近平行高架或下层重叠道路。
 */
export function resolveSupportedOffset(
  pt: readonly [number, number, number],
  rx: number,
  rz: number,
  desiredLat: number,
  refY: number,
  leftHw: number,
  rightHw: number,
  isBridge: boolean,
  isNearEnd: boolean,
  partnerLat: number | null,
  sampleRoadSurface: TrafficRoadSurfaceSampler,
): { lat: number; hitY: number | null } {
  const ownMin = -leftHw + (isBridge ? 0.35 : 0.25);
  const ownMax = rightHw - (isBridge ? 0.35 : 0.25);
  const clampedDesired =
    ownMin <= ownMax ? Math.max(ownMin, Math.min(ownMax, desiredLat)) : (rightHw - leftHw) * 0.5;

  const initial = probeSupport(
    pt,
    rx,
    rz,
    clampedDesired,
    refY,
    isBridge,
    isNearEnd,
    1.25,
    sampleRoadSurface,
  );
  if (initial.centerOk && initial.layerMatch && initial.leftWheelOk && initial.rightWheelOk) {
    return { lat: clampedDesired, hitY: initial.hitY };
  }

  let bestLat = clampedDesired;
  let bestScore = scoreSupport(initial);
  let bestHitY = initial.hitY;
  let bestCost = Infinity;

  // 优先严守自身路幅包络，避免东水门等双幅平行桥或错层路越缝跳幅
  const bounds: ReadonlyArray<readonly [number, number]> = isBridge
    ? [[Math.min(ownMin, clampedDesired), Math.max(ownMax, clampedDesired)]]
    : [
        [Math.min(ownMin, clampedDesired), Math.max(ownMax, clampedDesired)],
        [-leftHw - 0.35, rightHw + 0.35],
      ];

  for (const [searchMin, searchMax] of bounds) {
    const maxSpan = Math.max(Math.abs(searchMax - clampedDesired), Math.abs(clampedDesired - searchMin));
    for (const maxDiff of [1.25, 1.8]) {
      for (let d = 0.0; d <= maxSpan + 1e-4; d += 0.2) {
        const signs = d === 0 ? [0] : [-1, 1];
        for (const sign of signs) {
          const cand = clampedDesired + sign * d;
          if (cand < searchMin || cand > searchMax) {
            continue;
          }
          const probe = probeSupport(
            pt,
            rx,
            rz,
            cand,
            refY,
            isBridge,
            isNearEnd,
            maxDiff,
            sampleRoadSurface,
          );
          const score = scoreSupport(probe);
          if (score < 2) {
            continue;
          }
          const sepPenalty =
            partnerLat !== null && Math.abs(cand - partnerLat) < SOFT_LANE_SEPARATION
              ? (SOFT_LANE_SEPARATION - Math.abs(cand - partnerLat)) * 2.5
              : 0;
          const cost = d + sepPenalty;
          if (score > bestScore || (score === bestScore && cost < bestCost)) {
            bestScore = score;
            bestCost = cost;
            bestLat = cand;
            bestHitY = probe.hitY;
          }
        }
        if (bestScore >= 6 && d >= bestCost) {
          break;
        }
      }
      if (bestScore >= 6) {
        return { lat: bestLat, hitY: bestHitY };
      }
    }
    if (bestScore >= 2) {
      return { lat: bestLat, hitY: bestHitY };
    }
  }

  return { lat: bestLat, hitY: bestHitY };
}

function advanceCoherentRefY(
  prevY: number | null,
  currRawY: number,
  prevRawY: number,
): number {
  if (prevY === null) {
    return currRawY;
  }
  const rawDelta = Math.max(-1.25, Math.min(1.25, currRawY - prevRawY));
  return prevY + rawDelta;
}

/** 对经路面校验后的偏移做保支持平滑，确保平滑结果绝不将车轮重新拉出沥青边缘 */
function smoothSupported(
  pts: ReadonlyArray<[number, number, number]>,
  frame: LaneFrame2D,
  lats: Float32Array,
  refYs: Float32Array,
  isBridge: boolean,
  sampleRoadSurface: TrafficRoadSurfaceSampler,
): void {
  const n = lats.length;
  if (n < 3) {
    return;
  }
  const next = new Float32Array(n);
  const cachedScore = new Int8Array(n);
  cachedScore.fill(-1);

  for (let pass = 0; pass < 2; pass += 1) {
    next[0] = lats[0];
    next[n - 1] = lats[n - 1];
    for (let i = 1; i < n - 1; i += 1) {
      const cand = lats[i - 1] * 0.25 + lats[i] * 0.5 + lats[i + 1] * 0.25;
      if (Math.abs(cand - lats[i]) < 0.03) {
        next[i] = lats[i];
        continue;
      }
      const isNearEnd = i <= 2 || i >= n - 3;
      if (cachedScore[i] < 0) {
        cachedScore[i] = scoreSupport(
          probeSupport(
            pts[i],
            frame.rx[i],
            frame.rz[i],
            lats[i],
            refYs[i],
            isBridge,
            isNearEnd,
            1.25,
            sampleRoadSurface,
          ),
        );
      }
      const candScore = scoreSupport(
        probeSupport(
          pts[i],
          frame.rx[i],
          frame.rz[i],
          cand,
          refYs[i],
          isBridge,
          isNearEnd,
          1.25,
          sampleRoadSurface,
        ),
      );
      if (candScore >= cachedScore[i]) {
        next[i] = cand;
        cachedScore[i] = candScore;
      } else {
        next[i] = lats[i];
      }
    }
    lats.set(next);
  }
}

/** 计算单车道在有效收口路幅与连贯视觉路面约束下的平滑横向偏移序列 */
export function planSingleLaneOffsets(
  pts: ReadonlyArray<[number, number, number]>,
  frame: LaneFrame2D,
  leftHw: Float32Array,
  rightHw: Float32Array,
  desiredOff: number,
  edgeMargin: number,
  isBridge: boolean,
  sampleRoadSurface: TrafficRoadSurfaceSampler,
): Float32Array {
  const n = pts.length;
  const minB = new Float32Array(n);
  const maxB = new Float32Array(n);
  const planned = new Float32Array(n);
  const refYs = new Float32Array(n);

  for (let i = 0; i < n; i += 1) {
    const { lo, hi } = computeSafeCorridor(leftHw[i], rightHw[i], edgeMargin);
    minB[i] = lo;
    maxB[i] = hi;
    planned[i] = Math.max(lo, Math.min(hi, desiredOff));
  }
  smoothClamped(planned, minB, maxB, 3);

  let prevY: number | null = null;
  for (let i = 0; i < n; i += 1) {
    const isNearEnd = i <= 2 || i >= n - 3;
    const refY = advanceCoherentRefY(prevY, pts[i][1], i > 0 ? pts[i - 1][1] : pts[i][1]);
    const res = resolveSupportedOffset(
      pts[i],
      frame.rx[i],
      frame.rz[i],
      planned[i],
      refY,
      leftHw[i],
      rightHw[i],
      isBridge,
      isNearEnd,
      null,
      sampleRoadSurface,
    );
    planned[i] = res.lat;
    refYs[i] = res.hitY ?? refY;
    if (res.hitY !== null) {
      prevY = res.hitY;
    }
  }
  smoothSupported(pts, frame, planned, refYs, isBridge, sampleRoadSurface);
  return planned;
}

/** 沿山城急弯陡坡将双车道同步向坡度更缓的外侧略微偏置（严守自身路幅与最小车距），消除贴内缘行驶引发的 >0.45 陡坡 */
function biasSteepBendTowardGentlerSide(
  pts: ReadonlyArray<[number, number, number]>,
  frame: LaneFrame2D,
  leftHw: Float32Array,
  rightHw: Float32Array,
  latR: Float32Array,
  latL: Float32Array,
  refYsR: Float32Array,
  refYsL: Float32Array,
  isBridge: boolean,
  sampleRoadSurface: TrafficRoadSurfaceSampler,
): void {
  const n = pts.length;
  if (n < 3) {
    return;
  }
  const edgePad = isBridge ? 0.95 : 1.05;
  const shift = new Float32Array(n);

  const probeSegSlope = (i0: number, i1: number, off0: number, off1: number): number => {
    const x0 = pts[i0][0] + frame.rx[i0] * off0;
    const z0 = pts[i0][2] + frame.rz[i0] * off0;
    const x1 = pts[i1][0] + frame.rx[i1] * off1;
    const z1 = pts[i1][2] + frame.rz[i1] * off1;
    const hl = Math.hypot(x1 - x0, z1 - z0);
    if (hl < 0.25) return Infinity;
    const h0 = sampleRoadSurface(x0, z0, pts[i0][1]);
    const h1 = sampleRoadSurface(x1, z1, pts[i1][1]);
    if (!h0 || !h1 || h0.blockedByTerrain || h1.blockedByTerrain) return Infinity;
    return Math.abs(h1.y - h0.y) / hl;
  };

  for (let i = 1; i < n - 1; i += 1) {
    const maxR = Math.max(
      probeSegSlope(i - 1, i, latR[i - 1], latR[i]),
      probeSegSlope(i, i + 1, latR[i], latR[i + 1]),
    );
    const maxL = Math.max(
      probeSegSlope(i - 1, i, latL[i - 1], latL[i]),
      probeSegSlope(i, i + 1, latL[i], latL[i + 1]),
    );
    if (!Number.isFinite(maxR) || !Number.isFinite(maxL) || Math.max(maxR, maxL) <= 0.42) {
      continue;
    }
    const loBound = -leftHw[i] + edgePad;
    const hiBound = rightHw[i] - edgePad;
    const roomPos = hiBound - latR[i];
    const roomNeg = latL[i] - loBound;
    if (maxL > maxR + 0.04 && roomPos > 0.2) {
      shift[i] = Math.min(roomPos, 2.2);
    } else if (maxR > maxL + 0.04 && roomNeg > 0.2) {
      shift[i] = -Math.min(roomNeg, 2.2);
    }
  }

  let hasShift = false;
  for (let i = 1; i < n - 1; i += 1) {
    if (Math.abs(shift[i]) > 0.05) {
      hasShift = true;
      break;
    }
  }
  if (!hasShift) {
    return;
  }

  // 对偏移量做平滑展开，确保急弯前后切入顺畅且不产生横向折角
  const tmp = new Float32Array(n);
  for (let pass = 0; pass < 3; pass += 1) {
    tmp[0] = shift[0];
    tmp[n - 1] = shift[n - 1];
    for (let i = 1; i < n - 1; i += 1) {
      tmp[i] = shift[i - 1] * 0.25 + shift[i] * 0.5 + shift[i + 1] * 0.25;
    }
    shift.set(tmp);
  }

  for (let i = 0; i < n; i += 1) {
    if (Math.abs(shift[i]) < 0.03) continue;
    const loBound = -leftHw[i] + edgePad;
    const hiBound = rightHw[i] - edgePad;
    const candR = Math.max(loBound, Math.min(hiBound, latR[i] + shift[i]));
    const candL = Math.max(loBound, Math.min(hiBound, latL[i] + shift[i]));
    if (candR - candL < MIN_LANE_SEPARATION) continue;
    const isNearEnd = i <= 2 || i >= n - 3;
    const pR = probeSupport(pts[i], frame.rx[i], frame.rz[i], candR, refYsR[i], isBridge, isNearEnd, 1.25, sampleRoadSurface);
    const pL = probeSupport(pts[i], frame.rx[i], frame.rz[i], candL, refYsL[i], isBridge, isNearEnd, 1.25, sampleRoadSurface);
    if (pR.centerOk && pR.leftWheelOk && pR.rightWheelOk && pL.centerOk && pL.leftWheelOk && pL.rightWheelOk) {
      latR[i] = candR;
      latL[i] = candL;
      refYsR[i] = pR.hitY ?? refYsR[i];
      refYsL[i] = pL.hitY ?? refYsL[i];
    }
  }
}

/** 计算同路双车道的耦合安全横向偏移，兼顾有效路缘、有方向车距防重叠、连贯高程与双轮支撑 */
export function planDualLaneOffsets(
  pts: ReadonlyArray<[number, number, number]>,
  frame: LaneFrame2D,
  leftHw: Float32Array,
  rightHw: Float32Array,
  desiredRight: number,
  desiredLeft: number,
  edgeMargin: number,
  isBridge: boolean,
  sampleRoadSurface: TrafficRoadSurfaceSampler,
): [Float32Array, Float32Array] {
  const n = pts.length;
  const minRelax = new Float32Array(n);
  const maxRelax = new Float32Array(n);
  const latR = new Float32Array(n);
  const latL = new Float32Array(n);
  const refYsR = new Float32Array(n);
  const refYsL = new Float32Array(n);

  for (let i = 0; i < n; i += 1) {
    const tight = computeSafeCorridor(leftHw[i], rightHw[i], edgeMargin);
    const relax = computeSafeCorridor(leftHw[i], rightHw[i], MIN_RELAXED_EDGE_MARGIN);
    minRelax[i] = relax.lo;
    maxRelax[i] = relax.hi;

    let r = Math.max(tight.lo, Math.min(tight.hi, desiredRight));
    let l = Math.max(tight.lo, Math.min(tight.hi, desiredLeft));
    if (r - l < MIN_LANE_SEPARATION) {
      const tightSpan = tight.hi - tight.lo;
      if (tightSpan >= MIN_LANE_SEPARATION) {
        const mid = Math.max(
          tight.lo + MIN_LANE_SEPARATION * 0.5,
          Math.min(tight.hi - MIN_LANE_SEPARATION * 0.5, (r + l) * 0.5),
        );
        r = mid + MIN_LANE_SEPARATION * 0.5;
        l = mid - MIN_LANE_SEPARATION * 0.5;
      } else {
        const relaxSpan = relax.hi - relax.lo;
        const sep = Math.min(MIN_LANE_SEPARATION, Math.max(0, relaxSpan));
        const mid = (relax.lo + relax.hi) * 0.5;
        r = mid + sep * 0.5;
        l = mid - sep * 0.5;
      }
    }
    latR[i] = r;
    latL[i] = l;
  }

  smoothClamped(latR, minRelax, maxRelax, 3);
  smoothClamped(latL, minRelax, maxRelax, 3);

  let prevYR: number | null = null;
  let prevYL: number | null = null;
  for (let i = 0; i < n; i += 1) {
    const isNearEnd = i <= 2 || i >= n - 3;
    const prevRawY = i > 0 ? pts[i - 1][1] : pts[i][1];
    const refYR = advanceCoherentRefY(prevYR, pts[i][1], prevRawY);
    const refYL = advanceCoherentRefY(prevYL, pts[i][1], prevRawY);

    const rRes = resolveSupportedOffset(
      pts[i],
      frame.rx[i],
      frame.rz[i],
      latR[i],
      refYR,
      leftHw[i],
      rightHw[i],
      isBridge,
      isNearEnd,
      latL[i],
      sampleRoadSurface,
    );
    const lRes = resolveSupportedOffset(
      pts[i],
      frame.rx[i],
      frame.rz[i],
      latL[i],
      refYL,
      leftHw[i],
      rightHw[i],
      isBridge,
      isNearEnd,
      rRes.lat,
      sampleRoadSurface,
    );
    latR[i] = rRes.lat;
    latL[i] = lRes.lat;
    refYsR[i] = rRes.hitY ?? refYR;
    refYsL[i] = lRes.hitY ?? refYL;
    if (rRes.hitY !== null) prevYR = rRes.hitY;
    if (lRes.hitY !== null) prevYL = lRes.hitY;

    // 仅在自身有效路幅内拉开被同侧边界挤近的双车道，严禁越过桥缘借用相邻并行桥面
    if (latR[i] - latL[i] < SOFT_LANE_SEPARATION) {
      const targetR = latL[i] + MIN_LANE_SEPARATION;
      if (targetR <= rightHw[i] - 0.35) {
        const probeR = probeSupport(
          pts[i],
          frame.rx[i],
          frame.rz[i],
          targetR,
          refYsR[i],
          isBridge,
          isNearEnd,
          1.25,
          sampleRoadSurface,
        );
        if (probeR.centerOk && probeR.layerMatch && probeR.leftWheelOk && probeR.rightWheelOk) {
          latR[i] = targetR;
          refYsR[i] = probeR.hitY ?? refYsR[i];
          continue;
        }
      }
      const targetL = latR[i] - MIN_LANE_SEPARATION;
      if (targetL >= -leftHw[i] + 0.35) {
        const probeL = probeSupport(
          pts[i],
          frame.rx[i],
          frame.rz[i],
          targetL,
          refYsL[i],
          isBridge,
          isNearEnd,
          1.25,
          sampleRoadSurface,
        );
        if (probeL.centerOk && probeL.layerMatch && probeL.leftWheelOk && probeL.rightWheelOk) {
          latL[i] = targetL;
          refYsL[i] = probeL.hitY ?? refYsL[i];
        }
      }
    }
  }

  smoothSupported(pts, frame, latR, refYsR, isBridge, sampleRoadSurface);
  smoothSupported(pts, frame, latL, refYsL, isBridge, sampleRoadSurface);
  biasSteepBendTowardGentlerSide(
    pts,
    frame,
    leftHw,
    rightHw,
    latR,
    latL,
    refYsR,
    refYsL,
    isBridge,
    sampleRoadSurface,
  );
  return [latR, latL];
}
