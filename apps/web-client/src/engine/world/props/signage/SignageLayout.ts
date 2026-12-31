import type { RadarPackData } from '@/engine/minimap/RadarTypes';

/** 单块发光中文招牌的世界空间挂载姿态契约 */
export interface SignPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  width: number;
  height: number;
  depth: number;
  slotIndex: number;
  doubleSided: boolean;
}

function deterministicPick(seed: number, length: number): number {
  const n = Math.sin(seed * 91.3458) * 47453.5453;
  const frac = n - Math.floor(n);
  return Math.floor(frac * length) % length;
}

/** 构造精准对齐洪崖洞、李子坝穿楼站、解放碑核心商圈与出生点街区的招牌与商业大屏点位 */
export function computeChongqingSignageLayout(
  pack: RadarPackData,
  sampleTerrainY?: (worldX: number, worldZ: number) => number,
): SignPlacement[] {
  const signs: SignPlacement[] = [];

  // 洪崖洞 11 层吊脚楼临江面精装招牌（严格对齐 sculpt_yuzhong_landmarks.py 5F/8F 护栏外缘与 4:1 字体比例）
  const hydOriginX = -168.0;
  const hydOriginZ = -173.0;
  const hydAng = (20 * Math.PI) / 180;
  const hydUx = Math.cos(hydAng);
  const hydUz = -Math.sin(hydAng);
  const hydVx = -Math.sin(hydAng);
  const hydVz = -Math.cos(hydAng);
  const hydFrontYaw = Math.atan2(hydVx, hydVz);
  const hydBladeYaw = Math.atan2(hydUx, hydUz);

  const pushHydSign = (
    u: number,
    v: number,
    y: number,
    width: number,
    height: number,
    slotIndex: number,
    blade = false,
  ): void => {
    signs.push({
      x: hydOriginX + u * hydUx + v * hydVx,
      y,
      z: hydOriginZ + u * hydUz + v * hydVz,
      yaw: blade ? hydBladeYaw : hydFrontYaw,
      width,
      height,
      depth: blade ? 0.28 : 0.34,
      slotIndex,
      doubleSided: blade,
    });
  };

  // 主立面横排招牌严格贴合各跨 5F/8F 吊脚楼实际退台栏杆外缘（零悬空外漂、零触檐穿插）
  pushHydSign(0, 28.5, 22.9, 13.6, 3.1, 0);
  pushHydSign(-35.5, 25.3, 22.2, 9.4, 2.3, 1);
  pushHydSign(36.0, 25.1, 22.2, 9.4, 2.3, 2);
  pushHydSign(-68.0, 23.1, 22.2, 8.6, 2.1, 4);
  pushHydSign(69.0, 26.7, 22.2, 8.6, 2.1, 5);

  pushHydSign(0, 22.0, 31.2, 10.6, 2.5, 3);
  pushHydSign(-35.5, 18.8, 30.9, 8.6, 2.1, 6);
  pushHydSign(36.0, 18.6, 30.9, 8.6, 2.1, 7);

  // 竖排外挑酒招紧贴 7F 各跨真实木柱立面挂载（v=v_front+0.7），彻底消除侧视悬空脱体竖牌
  pushHydSign(-16.8, 21.0, 26.3, 1.40, 3.3, 20, true);
  pushHydSign(16.8, 21.0, 26.3, 1.40, 3.3, 16, true);
  pushHydSign(-48.5, 17.8, 26.8, 1.32, 3.1, 18, true);
  pushHydSign(54.8, 19.2, 26.0, 1.38, 3.3, 19, true);

  // 李子坝轻轨穿楼大楼站厅与观景台规范灯箱（对齐 stationCenter = [-328, 35, -136.5]）
  const lzbOriginX = -328.0;
  const lzbOriginZ = -136.5;
  const lzbAng = (1.12 * Math.PI) / 180;
  const lzbUx = Math.cos(lzbAng);
  const lzbUz = -Math.sin(lzbAng);
  const lzbVx = -Math.sin(lzbAng);
  const lzbVz = -Math.cos(lzbAng);
  const lzbFrontYaw = Math.atan2(lzbVx, lzbVz);
  const lzbBladeYaw = Math.atan2(lzbUx, lzbUz);

  const pushLzbSign = (
    u: number,
    v: number,
    y: number,
    width: number,
    height: number,
    slotIndex: number,
    blade = false,
  ): void => {
    signs.push({
      x: lzbOriginX + u * lzbUx + v * lzbVx,
      y,
      z: lzbOriginZ + u * lzbUz + v * lzbVz,
      yaw: blade ? lzbBladeYaw : lzbFrontYaw,
      width,
      height,
      depth: blade ? 0.28 : 0.36,
      slotIndex,
      doubleSided: blade,
    });
  };

  pushLzbSign(0, 10.85, 32.0, 13.6, 3.4, 8);
  pushLzbSign(0, 10.82, 22.6, 10.0, 2.5, 9);
  pushLzbSign(17.5, 10.8, 22.6, 8.0, 2.0, 6);
  pushLzbSign(-17.5, 10.8, 22.6, 8.0, 2.0, 2);
  pushLzbSign(-25.5, 11.6, 25.4, 1.6, 5.0, 17, true);
  pushLzbSign(25.5, 11.6, 25.4, 1.6, 5.0, 21, true);
  // 西侧穿楼洞门正上方增设面向 3/4 打卡观景台的 CRT 2 号线规范绿牌，确保默认机位一眼清晰可读
  signs.push({
    x: lzbOriginX - 27.9 * lzbUx,
    y: 44.8,
    z: lzbOriginZ - 27.9 * lzbUz,
    yaw: Math.atan2(-lzbUx, -lzbUz),
    width: 11.6,
    height: 2.9,
    depth: 0.36,
    slotIndex: 8,
    doubleSided: false,
  });

  // 解放碑步行街核心广场周边三栋大型商厦面向广场立面的标志性 CBD 现代商业巨幕与底商门头
  const jfbBoards: Array<{
    x: number;
    y: number;
    z: number;
    nx: number;
    nz: number;
    w: number;
    h: number;
    slot: number;
  }> = [
    { x: -360.6, y: 92.8, z: 319.3, nx: 0.131, nz: 0.991, w: 18.0, h: 10.7, slot: 24 },
    { x: -360.6, y: 81.4, z: 319.3, nx: 0.131, nz: 0.991, w: 11.2, h: 2.8, slot: 10 },
    { x: -431.3, y: 94.5, z: 389.6, nx: 0.809, nz: 0.587, w: 18.0, h: 10.7, slot: 27 },
    { x: -431.3, y: 83.0, z: 389.6, nx: 0.809, nz: 0.587, w: 10.8, h: 2.7, slot: 11 },
    { x: -403.3, y: 91.7, z: 421.1, nx: 0.806, nz: 0.592, w: 14.5, h: 8.6, slot: 26 },
    { x: -403.3, y: 82.5, z: 421.1, nx: 0.806, nz: 0.592, w: 9.6, h: 2.4, slot: 14 },
  ];
  for (const jb of jfbBoards) {
    signs.push({
      x: jb.x + jb.nx * 0.52,
      y: jb.y,
      z: jb.z + jb.nz * 0.52,
      yaw: Math.atan2(jb.nx, jb.nz),
      width: jb.w,
      height: jb.h,
      depth: 0.42,
      slotIndex: jb.slot,
      doubleSided: false,
    });
  }

  const streetPts: Array<{ x: number; y: number; z: number; tier: number }> = [];
  for (const road of pack.roads) {
    if (road.bridge || road.tier === 3) {
      continue;
    }
    for (const p of road.pts) {
      streetPts.push({ x: p[0], y: p[1], z: p[2], tier: road.tier });
    }
  }

  const commercialHubs: Array<{ x: number; z: number; radius: number; isCbd: boolean }> = [
    { x: -353, z: 377, radius: 260, isCbd: true }, // 解放碑步行街核心商圈
    { x: -310, z: 120, radius: 210, isCbd: true }, // 国泰艺术中心与 WFC 商圈
    { x: -168, z: -173, radius: 200, isCbd: false }, // 沧白路与洪崖洞周边老街
    { x: 54, z: -25, radius: 200, isCbd: false }, // 初始出生街区与棉花街沿线
  ];

  const horizPool = [10, 11, 12, 13, 14, 15, 1, 2, 3, 6];
  const vertPool = [16, 17, 18, 19, 21, 22, 23];
  const boardPool = [24, 25, 26, 27];
  const placedCells = new Set<string>();
  const spacingCell = 12;
  const maxTotalSigns = 164;

  const tryPushSign = (cand: SignPlacement): void => {
    for (let i = 0; i < signs.length; i += 1) {
      const s = signs[i];
      const yGap = (cand.height + s.height) * 0.5 + 0.55;
      if (Math.abs(cand.y - s.y) >= yGap) {
        continue;
      }
      const horizGap = Math.max(cand.width, s.width) * 0.58 + 0.9;
      const dx = cand.x - s.x;
      const dz = cand.z - s.z;
      if (dx * dx + dz * dz < horizGap * horizGap) {
        return;
      }
    }
    signs.push(cand);
  };

  for (let bi = 0; bi < pack.buildings.length && signs.length < maxTotalSigns; bi += 1) {
    const b = pack.buildings[bi];
    if (b.hero || b.pts.length < 3) {
      continue;
    }
    // 避让洪崖洞精装临江主立面，防止程序化商铺招牌与手工对齐的洪崖洞竖招重叠穿模
    if (Math.hypot(b.cx - hydOriginX, b.cz - hydOriginZ) < 98) {
      continue;
    }

    let matchedHub: { isCbd: boolean } | null = null;
    for (const hub of commercialHubs) {
      const dx = b.cx - hub.x;
      const dz = b.cz - hub.z;
      if (dx * dx + dz * dz <= hub.radius * hub.radius) {
        matchedHub = hub;
        break;
      }
    }
    if (!matchedHub) {
      continue;
    }

    let bestEdge: {
      mx: number;
      mz: number;
      nx: number;
      nz: number;
      tx: number;
      tz: number;
      edgeLen: number;
      roadY: number;
      score: number;
    } | null = null;

    for (let i = 0; i < b.pts.length; i += 1) {
      const p0 = b.pts[i];
      const p1 = b.pts[(i + 1) % b.pts.length];
      const ex = p1[0] - p0[0];
      const ez = p1[1] - p0[1];
      const edgeLen = Math.hypot(ex, ez);
      if (edgeLen < 6.8 || edgeLen > 95) {
        continue;
      }
      const tx = ex / edgeLen;
      const tz = ez / edgeLen;
      const mx = (p0[0] + p1[0]) * 0.5;
      const mz = (p0[1] + p1[1]) * 0.5;

      let nx = -tz;
      let nz = tx;
      if (nx * (mx - b.cx) + nz * (mz - b.cz) < 0) {
        nx = -nx;
        nz = -nz;
      }

      const probeX = mx + nx * 9.5;
      const probeZ = mz + nz * 9.5;
      const maxSearchDist = matchedHub.isCbd ? 40 : 28;
      let nearestDistSq = maxSearchDist * maxSearchDist;
      let nearestRoadY = 0;
      let found = false;

      for (let si = 0; si < streetPts.length; si += 1) {
        const sp = streetPts[si];
        const dx = sp.x - probeX;
        const dz = sp.z - probeZ;
        const dSq = dx * dx + dz * dz;
        if (dSq < nearestDistSq) {
          nearestDistSq = dSq;
          nearestRoadY = sp.y;
          found = true;
        }
      }

      if (!found) {
        continue;
      }

      // b.y 在预处理包中即为建筑真实基底地面高程（baseZ + 5.0）
      const bldgBaseY = b.y;
      if (Math.abs(bldgBaseY - nearestRoadY) > 16.0) {
        continue;
      }

      const score = edgeLen - Math.sqrt(nearestDistSq) * 0.75;
      if (!bestEdge || score > bestEdge.score) {
        bestEdge = {
          mx,
          mz,
          nx,
          nz,
          tx,
          tz,
          edgeLen,
          roadY: Math.max(nearestRoadY, bldgBaseY),
          score,
        };
      }
    }

    if (!bestEdge) {
      continue;
    }

    const cellKey = `${Math.floor(bestEdge.mx / spacingCell)},${Math.floor(bestEdge.mz / spacingCell)}`;
    if (placedCells.has(cellKey)) {
      continue;
    }
    placedCells.add(cellKey);

    const roll = deterministicPick(bi * 1.37 + bestEdge.mx, 10);
    const localGroundY = sampleTerrainY
      ? Math.max(bestEdge.roadY, sampleTerrainY(bestEdge.mx + bestEdge.nx * 0.5, bestEdge.mz + bestEdge.nz * 0.5))
      : bestEdge.roadY;

    // 若建筑外墙边实测地面明显高于道路，按局部真实地面抬升挂装基线，彻底避免坡地招牌埋入山体
    if (localGroundY - bestEdge.roadY > 14.0) {
      continue;
    }

    // 解放碑与国泰核心商圈大面宽临街建筑额外挂载现代商业灯箱大屏（1.68:1）
    if (matchedHub.isCbd && bestEdge.edgeLen >= 13 && roll < 5) {
      const boardW = Math.min(15.5, Math.max(9.5, bestEdge.edgeLen * 0.56));
      const boardH = boardW / 1.68;
      const sx = bestEdge.mx + bestEdge.nx * 0.48;
      const sz = bestEdge.mz + bestEdge.nz * 0.48;
      const minCenterY = sampleTerrainY ? sampleTerrainY(sx, sz) + boardH * 0.5 + 2.4 : -Infinity;
      const slotIndex = boardPool[deterministicPick(bi * 7.13 + bestEdge.mz, boardPool.length)];
      tryPushSign({
        x: sx,
        y: Math.max(localGroundY + 12.6, minCenterY),
        z: sz,
        yaw: Math.atan2(bestEdge.nx, bestEdge.nz),
        width: boardW,
        height: boardH,
        depth: 0.4,
        slotIndex,
        doubleSided: false,
      });
    }

    if (roll >= 6) {
      const signH = 4.9 + deterministicPick(bi * 5.7, 5) * 0.28;
      const signW = signH / 3.25;
      const sx = bestEdge.mx + bestEdge.nx * (signW * 0.5 + 0.55);
      const sz = bestEdge.mz + bestEdge.nz * (signW * 0.5 + 0.55);
      const minCenterY = sampleTerrainY ? sampleTerrainY(sx, sz) + signH * 0.5 + 2.2 : -Infinity;
      const mountY = Math.max(localGroundY + 7.6, minCenterY);
      const slotIndex = vertPool[deterministicPick(bi * 3.11 + bestEdge.mz, vertPool.length)];
      tryPushSign({
        x: sx,
        y: mountY,
        z: sz,
        yaw: Math.atan2(bestEdge.tx, bestEdge.tz),
        width: signW,
        height: signH,
        depth: 0.26,
        slotIndex,
        doubleSided: true,
      });
    } else {
      const signW = Math.min(10.0, Math.max(5.8, bestEdge.edgeLen * 0.5));
      const signH = signW / 4.0;
      const sx = bestEdge.mx + bestEdge.nx * 0.42;
      const sz = bestEdge.mz + bestEdge.nz * 0.42;
      const minCenterY = sampleTerrainY ? sampleTerrainY(sx, sz) + signH * 0.5 + 2.2 : -Infinity;
      const mountY = Math.max(localGroundY + 4.8, minCenterY);
      const slotIndex = horizPool[deterministicPick(bi * 2.19 + bestEdge.mx, horizPool.length)];
      tryPushSign({
        x: sx,
        y: mountY,
        z: sz,
        yaw: Math.atan2(bestEdge.nx, bestEdge.nz),
        width: signW,
        height: signH,
        depth: 0.32,
        slotIndex,
        doubleSided: false,
      });
    }
  }

  return signs;
}
