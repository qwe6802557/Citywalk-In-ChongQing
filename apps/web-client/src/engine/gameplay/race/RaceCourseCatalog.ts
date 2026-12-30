import type { RoadGraphNavigator } from '@/engine/minimap/RoadGraphNavigator';

/** 渝中极速限时挑战赛道配置契约 */
export interface RaceCourseSpec {
  id: 'jialing_sprint' | 'yuzhong_ridge_loop';
  name: string;
  subtitle: string;
  /** 按真实渝中可行驶主干道规划的有序途经锚点 [x, y, z] */
  viaAnchors: ReadonlyArray<[number, number, number]>;
  /** 沿 A* 路网折线等距布设检查点的间隔（米） */
  checkpointSpacingMeters: number;
  goldSeconds: number;
  silverSeconds: number;
  bronzeSeconds: number;
}

/** 经真实主干道路网采样生成后的精确三维检查点 */
export interface RaceCheckpointPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

/** 赛道编译结果：包含起跑朝向、有序检查点阵列及估算全长 */
export interface BuiltRaceCourse {
  spec: RaceCourseSpec;
  startPose: RaceCheckpointPose;
  checkpoints: RaceCheckpointPose[];
  totalLengthMeters: number;
}

export const RACE_COURSES: readonly RaceCourseSpec[] = [
  {
    id: 'jialing_sprint',
    name: '嘉陵江滨江极速冲刺',
    subtitle: '洪崖洞滨江发车 → 千厮门桥下 → 朝天门嘉滨路 → 朝千路来福士八塔冲线',
    viaAnchors: [
      [-219, 19.4, -196.8],
      [-101, 15.0, -239],
      [359, 29.0, -386],
      [427, 18.0, -495],
      [673, 21.0, -620],
    ],
    checkpointSpacingMeters: 155,
    goldSeconds: 68,
    silverSeconds: 86,
    bronzeSeconds: 110,
  },
  {
    id: 'yuzhong_ridge_loop',
    name: '山城 8D 魔幻立体环线',
    subtitle: '民族路百米直道发车 → 新华路 CBD → 陕西路弯道 → 65m 俯冲长江滨江路索道冲线',
    viaAnchors: [
      [99.4, 74.0, -20.4],
      [205.3, 73.4, 22.7],
      [201, 78.0, 246],
      [444, 68.0, 207],
      [553, 68.0, -226],
      [809, 14.0, -297],
      [741, 19.0, 146],
    ],
    checkpointSpacingMeters: 185,
    goldSeconds: 84,
    silverSeconds: 105,
    bronzeSeconds: 132,
  },
];

const RECORDS_STORAGE_KEY = 'cq_timetrial_records_v1';

/** 从本地存储加载各赛道历史最佳圈速（秒） */
export function loadBestRaceTimes(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(RECORDS_STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 1) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function saveBestRaceTimes(records: Record<string, number>): void {
  try {
    window.localStorage.setItem(RECORDS_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // 浏览器存储不可用时保留运行期内存记录
  }
}

/**
 * 利用 RoadGraphNavigator 沿真实可行驶机动车道自动串接途经锚点并等距提取检查点，
 * 彻底保证所有检查点严格落在平坦车道中心且法向迎对行车方向
 */
export function buildRaceCourseFromRoadGraph(
  spec: RaceCourseSpec,
  navigator: RoadGraphNavigator,
): BuiltRaceCourse {
  const poly: Array<[number, number, number]> = [];
  for (let i = 0; i < spec.viaAnchors.length - 1; i += 1) {
    const a = spec.viaAnchors[i];
    const b = spec.viaAnchors[i + 1];
    const seg = navigator.computeRoute(
      { x: a[0], y: a[1], z: a[2] },
      { x: b[0], y: b[1], z: b[2] },
      false,
    );
    for (let j = 0; j < seg.length; j += 1) {
      const pt = seg[j];
      const prev = poly[poly.length - 1];
      if (!prev || Math.hypot(pt[0] - prev[0], pt[2] - prev[2]) > 2.5) {
        poly.push(pt);
      }
    }
  }

  const cumLen: number[] = [0];
  for (let i = 1; i < poly.length; i += 1) {
    const p0 = poly[i - 1];
    const p1 = poly[i];
    cumLen.push(cumLen[i - 1] + Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]));
  }
  const totalLen = cumLen[cumLen.length - 1];

  const sampleAt = (dist: number): RaceCheckpointPose => {
    const clamped = Math.max(0, Math.min(totalLen, dist));
    let idx = 0;
    while (idx < cumLen.length - 2 && cumLen[idx + 1] < clamped) {
      idx += 1;
    }
    const p0 = poly[idx];
    const p1 = poly[Math.min(poly.length - 1, idx + 1)];
    const span = Math.max(1e-4, cumLen[idx + 1] - cumLen[idx]);
    const t = (clamped - cumLen[idx]) / span;
    const dx = p1[0] - p0[0];
    const dz = p1[2] - p0[2];
    const yaw = Math.hypot(dx, dz) > 1e-4 ? Math.atan2(dx, dz) : 0;
    return {
      x: p0[0] + dx * t,
      y: p0[1] + (p1[1] - p0[1]) * t,
      z: p0[2] + dz * t,
      yaw,
    };
  };

  const startPose = sampleAt(0);
  const checkpoints: RaceCheckpointPose[] = [];
  // 在发车直道 55m 处强制布设首个起跑光门，确保两条赛道倒计时阶段均可在视野正前方一眼锁定 1 号门
  const launchGateDist = totalLen > 140 ? 55 : 0;
  if (launchGateDist > 0) {
    checkpoints.push(sampleAt(launchGateDist));
  }
  const remainLen = Math.max(1, totalLen - launchGateDist);
  const stepCount = Math.max(4, Math.min(11, Math.round(remainLen / spec.checkpointSpacingMeters)));
  for (let k = 1; k <= stepCount; k += 1) {
    checkpoints.push(sampleAt(launchGateDist + (remainLen * k) / stepCount));
  }

  return {
    spec,
    startPose,
    checkpoints,
    totalLengthMeters: Math.round(totalLen),
  };
}
