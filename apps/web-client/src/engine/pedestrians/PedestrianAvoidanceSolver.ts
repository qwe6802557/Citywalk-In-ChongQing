import * as THREE from 'three';
import type { PedestrianObstacleGuard } from '@/engine/pedestrians/PedestrianGraphBuilder';

/** 参与动态避障与防穿模求解的行人最小状态契约 */
export interface AvoidableAgent {
  id: number;
  companionId?: number;
  position: THREE.Vector3;
  forward: THREE.Vector3;
  speedMs: number;
  lateralOffset: number;
  detourSide: -1 | 0 | 1;
  detourHoldSec: number;
}

export interface AvoidanceOutput {
  targetLateral: number;
  speedCapMs: number;
  detourSide: -1 | 0 | 1;
  detourHoldSec: number;
  maxPosLat: number;
  maxNegLat: number;
  mustWait: boolean;
  blockedByPlayer: boolean;
}

/** 成年人双肩硬性零穿模净距（0.48m + 0.48m），任何时刻绝不收缩侵入 */
export const PED_HARD_CLEARANCE = 0.96;
/** 结伴同行伙伴并肩零穿模硬性净距（避免肩臂与外套重叠） */
export const PED_COMPANION_CLEARANCE = 0.8;
/** 提前主动绕路的舒适错身净距 */
export const PED_COMFORT_CLEARANCE = 1.38;
/** 主动发现前方碰撞风险的前瞻距离与预测时窗（提前 6.2m 平缓转弧，无需急闪） */
const LOOKAHEAD_DIST = 6.2;
const LOOKAHEAD_TIME = 3.2;
const MAX_DETOUR_OFFSET = 1.35;
const VERTICAL_TOLERANCE = 2.2;
/** 真实人类横移/侧步的物理速率上限（m/s），彻底杜绝单帧瞬移闪现 */
export const PED_MAX_DETOUR_LAT_SPEED = 1.05;
export const PED_MAX_RETURN_LAT_SPEED = 0.62;
const HARD_PUSH_LAT_SPEED = 1.45;
const HARD_YIELD_BACK_SPEED = 0.85;

/**
 * 探测当前人行道中心线左右两侧在不侵入建筑、路缘压顶条石、护栏、灯杆、树干、机动车道与陡崖前提下的最大可用横向净宽
 */
export function probeLateralCorridor(
  baseX: number,
  baseY: number,
  baseZ: number,
  rightX: number,
  rightZ: number,
  isElevatedWalkway: boolean,
  guard: PedestrianObstacleGuard | null,
  maxLimit = MAX_DETOUR_OFFSET,
): { maxPosLat: number; maxNegLat: number } {
  if (!guard) {
    return { maxPosLat: maxLimit, maxNegLat: -maxLimit };
  }

  const isBlocked = (x: number, y: number, z: number): boolean =>
    typeof guard.isDetourBlocked === 'function'
      ? guard.isDetourBlocked(x, y, z, isElevatedWalkway)
      : guard.isStaticBlocked(x, y, z);

  let maxPosLat = 0;
  let maxNegLat = 0;
  const step = 0.22;

  for (let d = step; d <= maxLimit + 1e-4; d += step) {
    const clamped = Math.min(d, maxLimit);
    if (!isBlocked(baseX + rightX * clamped, baseY, baseZ + rightZ * clamped)) {
      maxPosLat = clamped;
    } else {
      break;
    }
  }

  for (let d = step; d <= maxLimit + 1e-4; d += step) {
    const clamped = Math.min(d, maxLimit);
    if (!isBlocked(baseX - rightX * clamped, baseY, baseZ - rightZ * clamped)) {
      maxNegLat = -clamped;
    } else {
      break;
    }
  }

  return { maxPosLat, maxNegLat };
}

/**
 * 基于最近接近点（CPA）的前瞻预测避障求解器：
 * 统一处理「行人 vs 行人」与「行人 vs 主角」的提前绕路决策、靠右错身约定、窄路礼让停步，
 * 确保在快撞到前走平滑弧线绕过，杜绝直接穿模
 */
export function solvePedestrianDetour(params: {
  agent: AvoidableAgent;
  agents: readonly AvoidableAgent[];
  basePos: THREE.Vector3;
  fwdX: number;
  fwdZ: number;
  playerPos: THREE.Vector3;
  playerVelX: number;
  playerVelZ: number;
  baseDesiredSpeed: number;
  dt: number;
  isElevatedWalkway?: boolean;
  isStairs?: boolean;
  npcClearanceScale?: number;
  guard: PedestrianObstacleGuard | null;
}): AvoidanceOutput {
  const {
    agent,
    agents,
    basePos,
    fwdX,
    fwdZ,
    playerPos,
    playerVelX,
    playerVelZ,
    baseDesiredSpeed,
    dt,
    isElevatedWalkway = false,
    isStairs = false,
    npcClearanceScale = 1,
    guard,
  } = params;

  // 在 Three.js 右手 Y-Up 坐标系中，(-fwdZ, fwdX) 严格指向角色右手侧
  const rightX = -fwdZ;
  const rightZ = fwdX;
  // 山城梯坎两侧扶手间距约 2.9m，严格限制石阶横移上限至 ±0.45m 防止错身时越出栏杆踩上山坡草地
  const maxLimit = isStairs ? 0.45 : MAX_DETOUR_OFFSET;
  const { maxPosLat, maxNegLat } = probeLateralCorridor(
    basePos.x,
    basePos.y,
    basePos.z,
    rightX,
    rightZ,
    isElevatedWalkway,
    guard,
    maxLimit,
  );

  const agVx = fwdX * Math.max(agent.speedMs, baseDesiredSpeed * 0.65);
  const agVz = fwdZ * Math.max(agent.speedMs, baseDesiredSpeed * 0.65);

  let holdSec = Math.max(0, agent.detourHoldSec - dt);
  let detourSide = holdSec > 0 ? agent.detourSide : 0;

  let strongestUrgency = 0;
  let chosenTargetLat = 0;
  let speedCapMs = baseDesiredSpeed;
  let mustWait = false;
  let blockedByPlayer = false;
  const npcHardClear = PED_HARD_CLEARANCE * THREE.MathUtils.clamp(npcClearanceScale, 0.96, 1);
  const npcComfortClear = PED_COMFORT_CLEARANCE * THREE.MathUtils.clamp(npcClearanceScale, 0.92, 1);

  const evaluateObstacle = (
    obsX: number,
    obsY: number,
    obsZ: number,
    obsVx: number,
    obsVz: number,
    obsFwdX: number,
    obsFwdZ: number,
    isPlayer: boolean,
    isCompanion: boolean,
    obsId: number,
  ): void => {
    if (Math.abs(obsY - agent.position.y) > VERTICAL_TOLERANCE) {
      return;
    }

    const rx = obsX - agent.position.x;
    const rz = obsZ - agent.position.z;
    const distSq = rx * rx + rz * rz;
    if (distSq > LOOKAHEAD_DIST * LOOKAHEAD_DIST) {
      return;
    }

    const dist = Math.sqrt(distSq);
    const ahead = rx * fwdX + rz * fwdZ;
    // 已彻底甩在身后且脱离个人空间的障碍不再干扰归位
    if (ahead < -0.45 && dist > 1.35) {
      return;
    }

    const vrx = obsVx - agVx;
    const vrz = obsVz - agVz;
    const vrSq = vrx * vrx + vrz * vrz;
    const tCpa =
      vrSq > 1e-4 ? THREE.MathUtils.clamp(-(rx * vrx + rz * vrz) / vrSq, 0, LOOKAHEAD_TIME) : 0;

    const cpaX = rx + vrx * tCpa;
    const cpaZ = rz + vrz * tCpa;
    const cpaDist = Math.hypot(cpaX, cpaZ);

    // 结伴同行伙伴采用 0.80m 亲密并肩零穿模净距，陌生人保持舒适社交距离；预测轨迹不会接近则无需绕行
    const hardR = isPlayer ? PED_HARD_CLEARANCE : isCompanion ? PED_COMPANION_CLEARANCE : npcHardClear;
    const comfortR = isPlayer ? PED_COMFORT_CLEARANCE + 0.12 : isCompanion ? 0.94 : npcComfortClear;
    if (cpaDist >= comfortR && dist >= comfortR + 0.2) {
      return;
    }

    // 计算障碍物在碰撞时刻相对本路径中心线的横向坐标
    const predObsX = obsX + obsVx * Math.min(tCpa, 0.85);
    const predObsZ = obsZ + obsVz * Math.min(tCpa, 0.85);
    const obsLat = (predObsX - basePos.x) * rightX + (predObsZ - basePos.z) * rightZ;

    // 对向行人双方各偏半幅以上即可留足舒适净距；面对静止障碍或主角则由本行人独自完整绕开
    const sameDirDot = fwdX * obsFwdX + fwdZ * obsFwdZ;
    const isOncomingPed = !isPlayer && sameDirDot < -0.25 && Math.hypot(obsVx, obsVz) > 0.25;
    const reqPassMargin = isOncomingPed ? comfortR * 0.82 : comfortR;

    const candPos = obsLat + reqPassMargin;
    const candNeg = obsLat - reqPassMargin;
    const clampedPos = THREE.MathUtils.clamp(candPos, maxNegLat, maxPosLat);
    const clampedNeg = THREE.MathUtils.clamp(candNeg, maxNegLat, maxPosLat);

    const clearPos = clampedPos - obsLat;
    const clearNeg = obsLat - clampedNeg;
    const posFeasible = clearPos >= hardR;
    const negFeasible = clearNeg >= hardR;

    let pickSide: -1 | 1;
    if (posFeasible && !negFeasible) {
      pickSide = 1;
    } else if (negFeasible && !posFeasible) {
      pickSide = -1;
    } else if (posFeasible && negFeasible) {
      if (isOncomingPed) {
        // 对向相遇统一遵循靠右通行（+1 为角色右手侧），彻底消除双方选同侧反复对晃
        pickSide = 1;
      } else if (!isPlayer && dist < hardR) {
        // 极近距重叠时按稳定 ID 破对称分向错开，防止双人同向锁死重影
        pickSide = agent.id < obsId ? 1 : -1;
      } else if (detourSide !== 0) {
        pickSide = detourSide;
      } else {
        // 面对主角或静止行人，优先选距离当前横向位置更顺滑且余量充裕的一侧
        const costPos = Math.abs(clampedPos - agent.lateralOffset) - clearPos * 0.25;
        const costNeg = Math.abs(clampedNeg - agent.lateralOffset) - clearNeg * 0.25;
        pickSide = costPos <= costNeg ? 1 : -1;
      }
    } else {
      pickSide = clearPos >= clearNeg ? 1 : -1;
    }

    const chosenLat = pickSide === 1 ? clampedPos : clampedNeg;
    const achievedClear = pickSide === 1 ? clearPos : clearNeg;

    // 紧迫度按距离与碰撞余量加权，并对已锁定绕行侧施加迟滞护城河以杜绝多人相遇时左右高频横跳
    const proximityWeight = 1 - THREE.MathUtils.clamp(dist / LOOKAHEAD_DIST, 0, 1);
    const sideLoyalty = holdSec > 0 && detourSide === pickSide ? 1.18 : 1.0;
    const urgency = (isPlayer ? 1.45 : 1.0) * (0.45 + proximityWeight * 1.2) * sideLoyalty;

    if (urgency > strongestUrgency) {
      const prevStrongest = strongestUrgency;
      strongestUrgency = urgency;
      chosenTargetLat = chosenLat;
      if (holdSec <= 0 || detourSide === 0 || prevStrongest === 0 || urgency > prevStrongest * 1.22) {
        detourSide = pickSide;
        holdSec = Math.max(holdSec, 1.85);
      }
    }

    // 纵向跟行/阻挡窗口与 enforceHardNonPenetration 对齐，彻底禁止追尾静止或慢行前人
    const currentLatGap = Math.abs(agent.lateralOffset - obsLat);
    if (ahead > -0.15 && ahead < 2.65 && currentLatGap < hardR + 0.14) {
      if (ahead < 1.38) {
        // 横向尚未让出安全肩宽前直接刹停等待横移到位，绝不从背后穿模
        mustWait = true;
        if (isPlayer) {
          blockedByPlayer = true;
        }
        speedCapMs = 0;
      } else if (isPlayer || sameDirDot <= 0.35) {
        const slowFactor = THREE.MathUtils.clamp((ahead - 1.18) / 1.45, 0.12, 0.82);
        speedCapMs = Math.min(speedCapMs, baseDesiredSpeed * slowFactor);
      } else {
        // 同向跟行：前人静止时按剩余距离线性刹停至 0；前人缓行时未错开肩宽前限速贴合前人步速
        const obsSpeed = Math.hypot(obsVx, obsVz);
        if (obsSpeed < 0.22) {
          const gapFactor = THREE.MathUtils.clamp((ahead - 1.38) / 1.25, 0, 1);
          speedCapMs = Math.min(speedCapMs, baseDesiredSpeed * gapFactor * 0.55);
          if (gapFactor < 0.08) {
            mustWait = true;
            speedCapMs = 0;
          }
        } else if (achievedClear < hardR) {
          speedCapMs = Math.min(speedCapMs, Math.max(0.08, obsSpeed * 0.84));
        } else {
          speedCapMs = Math.min(speedCapMs, Math.max(0.2, obsSpeed * 0.94));
        }
      }
    }
  };

  evaluateObstacle(
    playerPos.x,
    playerPos.y,
    playerPos.z,
    playerVelX,
    playerVelZ,
    0,
    0,
    true,
    false,
    -1,
  );

  for (let j = 0; j < agents.length; j += 1) {
    const other = agents[j];
    if (other.id === agent.id) {
      continue;
    }
    evaluateObstacle(
      other.position.x,
      other.position.y,
      other.position.z,
      other.forward.x * other.speedMs,
      other.forward.z * other.speedMs,
      other.forward.x,
      other.forward.z,
      false,
      agent.companionId !== undefined && agent.companionId === other.id,
      other.id,
    );
  }

  return {
    targetLateral: strongestUrgency > 0 ? chosenTargetLat : 0,
    speedCapMs,
    detourSide,
    detourHoldSec: holdSec,
    maxPosLat,
    maxNegLat,
    mustWait,
    blockedByPlayer,
  };
}

/**
 * 运动更新后的速度限幅零穿模守护：
 * 严格按物理侧步速率（<= 1.45 m/s）平滑让位，彻底禁止单帧瞬移闪现；
 * 若前方尚在硬间距内则柔和刹停等待横移到位，杜绝任何穿透
 */
export function enforceHardNonPenetration(params: {
  agent: AvoidableAgent;
  agents: readonly AvoidableAgent[];
  prevS: number;
  candS: number;
  basePos: THREE.Vector3;
  fwdX: number;
  fwdZ: number;
  maxPosLat: number;
  maxNegLat: number;
  playerPos: THREE.Vector3;
  dt: number;
  isElevatedWalkway?: boolean;
  npcClearanceScale?: number;
  guard: PedestrianObstacleGuard | null;
}): { finalS: number; finalLat: number; blockedForward: boolean; blockedByPlayer: boolean } {
  const {
    agent,
    agents,
    prevS,
    candS,
    basePos,
    fwdX,
    fwdZ,
    maxPosLat,
    maxNegLat,
    playerPos,
    dt,
    isElevatedWalkway = false,
    npcClearanceScale = 1,
    guard,
  } = params;

  const rightX = -fwdZ;
  const rightZ = fwdX;
  const maxLatPush = HARD_PUSH_LAT_SPEED * dt;
  const maxBackStep = HARD_YIELD_BACK_SPEED * dt;
  const npcMinDist = PED_HARD_CLEARANCE * THREE.MathUtils.clamp(npcClearanceScale, 0.96, 1);

  let finalS = candS;
  let finalLat = THREE.MathUtils.clamp(agent.lateralOffset, maxNegLat, maxPosLat);
  let blockedForward = false;
  let blockedByPlayer = false;

  const resolveAgainst = (
    obsX: number,
    obsY: number,
    obsZ: number,
    isPlayer: boolean,
    isCompanion: boolean,
    obsId: number,
  ): void => {
    if (Math.abs(obsY - basePos.y) > VERTICAL_TOLERANCE) {
      return;
    }

    const px = basePos.x + rightX * finalLat;
    const pz = basePos.z + rightZ * finalLat;
    const dx = px - obsX;
    const dz = pz - obsZ;
    const distSq = dx * dx + dz * dz;
    const minDist = isPlayer
      ? PED_HARD_CLEARANCE + 0.04
      : isCompanion
        ? PED_COMPANION_CLEARANCE
        : npcMinDist;
    if (distSq >= minDist * minDist) {
      return;
    }

    const obsLat = (obsX - basePos.x) * rightX + (obsZ - basePos.z) * rightZ;
    const obsAhead = (obsX - px) * fwdX + (obsZ - pz) * fwdZ;

    // 选择当前净空允许的安全侧，并严格按物理侧步速度平滑递增（绝不单帧跳变）
    const needLatPos = obsLat + minDist;
    const needLatNeg = obsLat - minDist;
    const tryPos = THREE.MathUtils.clamp(needLatPos, maxNegLat, maxPosLat);
    const tryNeg = THREE.MathUtils.clamp(needLatNeg, maxNegLat, maxPosLat);
    const gapPos = Math.abs(tryPos - obsLat);
    const gapNeg = Math.abs(tryNeg - obsLat);

    let desiredLat = finalLat;
    if (!isPlayer && Math.abs(finalLat - obsLat) < 0.14) {
      desiredLat = agent.id < obsId ? (gapPos >= gapNeg * 0.7 ? tryPos : tryNeg) : (gapNeg >= gapPos * 0.7 ? tryNeg : tryPos);
    } else if (agent.detourSide === 1 && gapPos >= PED_HARD_CLEARANCE * 0.85) {
      desiredLat = tryPos;
    } else if (agent.detourSide === -1 && gapNeg >= PED_HARD_CLEARANCE * 0.85) {
      desiredLat = tryNeg;
    } else if (gapPos >= gapNeg && gapPos > Math.abs(finalLat - obsLat)) {
      desiredLat = tryPos;
    } else if (gapNeg > Math.abs(finalLat - obsLat)) {
      desiredLat = tryNeg;
    }

    const stepLat = THREE.MathUtils.clamp(desiredLat - finalLat, -maxLatPush, maxLatPush);
    const nextLat = THREE.MathUtils.clamp(finalLat + stepLat, maxNegLat, maxPosLat);
    const testX = basePos.x + rightX * nextLat;
    const testZ = basePos.z + rightZ * nextLat;
    const blocked = guard
      ? typeof guard.isDetourBlocked === 'function'
        ? guard.isDetourBlocked(testX, basePos.y, testZ, isElevatedWalkway)
        : guard.isStaticBlocked(testX, basePos.y, testZ)
      : false;
    if (!blocked) {
      finalLat = nextLat;
    }

    // 未完全脱离安全圈前禁止继续向前迈入，主角或重合 NPC 贴身顶近时按步行节奏平稳错位退让消除躯干穿模
    const nx = basePos.x + rightX * finalLat;
    const nz = basePos.z + rightZ * finalLat;
    const remDist = Math.hypot(nx - obsX, nz - obsZ);
    if (remDist < minDist) {
      if (obsAhead > -0.15) {
        finalS = Math.min(finalS, prevS);
        blockedForward = true;
        if (isPlayer) {
          blockedByPlayer = true;
        }
      }
      if (isPlayer) {
        const stepBack = Math.min(maxBackStep, minDist - remDist);
        const dirSign = obsAhead >= 0 ? -1 : 1;
        finalS = Math.max(0.05, finalS + dirSign * stepBack);
      } else {
        const stepBack = Math.min(maxBackStep * 1.15, (minDist - remDist) * 0.85);
        const dirSign = Math.abs(obsAhead) > 0.04 ? (obsAhead >= 0 ? -1 : 1) : agent.id > obsId ? -1 : 1;
        finalS = Math.max(0.05, finalS + dirSign * stepBack);
      }
    }
  };

  resolveAgainst(playerPos.x, playerPos.y, playerPos.z, true, false, -1);

  for (let j = 0; j < agents.length; j += 1) {
    const other = agents[j];
    if (other.id === agent.id) {
      continue;
    }
    resolveAgainst(
      other.position.x,
      other.position.y,
      other.position.z,
      false,
      agent.companionId !== undefined && agent.companionId === other.id,
      other.id,
    );
  }

  return { finalS, finalLat, blockedForward, blockedByPlayer };
}
