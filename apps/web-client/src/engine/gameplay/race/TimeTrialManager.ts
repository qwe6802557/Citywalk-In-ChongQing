import type * as THREE from 'three';
import {
  buildRaceCourseFromRoadGraph,
  loadBestRaceTimes,
  RACE_COURSES,
  saveBestRaceTimes,
  type BuiltRaceCourse,
  type RaceCheckpointPose,
  type RaceCourseSpec,
} from '@/engine/gameplay/race/RaceCourseCatalog';
import { RaceCheckpointRenderer } from '@/engine/gameplay/race/RaceCheckpointRenderer';
import type { RoadGraphNavigator } from '@/engine/minimap/RoadGraphNavigator';

export type TimeTrialState = 'idle' | 'countdown' | 'racing' | 'finished';
export type RaceMedal = 'gold' | 'silver' | 'bronze' | 'none';

/** 投递给 Vue 竞速 HUD 与战术菜单的限时挑战只读快照 */
export interface TimeTrialSnapshot {
  state: TimeTrialState;
  courseId: RaceCourseSpec['id'];
  courseName: string;
  countdownDigit: number;
  elapsedSeconds: number;
  passedCount: number;
  totalCheckpoints: number;
  peakSpeedKmh: number;
  medal: RaceMedal;
  isNewBest: boolean;
  bestTimes: Record<string, number>;
  courses: Array<{
    id: RaceCourseSpec['id'];
    name: string;
    subtitle: string;
    lengthMeters: number;
    goldSeconds: number;
    bestSeconds: number | null;
  }>;
}

export interface TimeTrialCallbacks {
  onCountdownBeep: (isGo: boolean) => void;
  onCheckpointPass: (isFinish: boolean) => void;
}

/**
 * 渝中极速限时挑战主控状态机：
 * - 编译并缓存全部真实主干道赛道检查点，零每帧路径重算
 * - 管理 3-2-1 倒计时发车、12.5m 过门判定、最高时速采集、金/银/铜牌结算及本地最佳纪录持久化
 */
export class TimeTrialManager {
  private readonly builtCourses = new Map<RaceCourseSpec['id'], BuiltRaceCourse>();
  private readonly bestTimes: Record<string, number>;
  private renderer: RaceCheckpointRenderer | null = null;

  private state: TimeTrialState = 'idle';
  private activeCourse: BuiltRaceCourse | null = null;
  private countdownSec = 0;
  private lastCountdownDigit = 0;
  private elapsedSeconds = 0;
  private currentCheckpointIdx = 0;
  private peakSpeedKmh = 0;
  private medal: RaceMedal = 'none';
  private isNewBest = false;

  private static readonly CHECKPOINT_RADIUS = 13.0;
  private static readonly CHECKPOINT_MAX_DY = 6.5;

  constructor() {
    this.bestTimes = loadBestRaceTimes();
  }

  public initialize(scene: THREE.Scene, navigator: RoadGraphNavigator): void {
    this.builtCourses.clear();
    for (const spec of RACE_COURSES) {
      const built = buildRaceCourseFromRoadGraph(spec, navigator);
      if (built.buildError) {
        console.error(`[TimeTrial] ${built.buildError}`);
      }
      this.builtCourses.set(spec.id, built);
    }
    this.renderer = new RaceCheckpointRenderer(scene);
  }

  public isActive(): boolean {
    return this.state === 'countdown' || this.state === 'racing';
  }

  public isInputLocked(): boolean {
    return this.state === 'countdown';
  }

  /** 启动指定极速赛道并返回起点精准发车位姿，供主控摆放车辆并自动切入驾驶态 */
  public startCourse(courseId: RaceCourseSpec['id']): RaceCheckpointPose | null {
    const built = this.builtCourses.get(courseId);
    if (!built || built.checkpoints.length === 0) {
      return null;
    }
    this.activeCourse = built;
    this.state = 'countdown';
    this.countdownSec = 3.0;
    this.lastCountdownDigit = 4;
    this.elapsedSeconds = 0;
    this.currentCheckpointIdx = 0;
    this.peakSpeedKmh = 0;
    this.medal = 'none';
    this.isNewBest = false;
    return built.startPose;
  }

  /** 快捷循环启动默认赛道或中止正在进行的挑战 */
  public toggleDefaultCourse(): { started: boolean; startPose: RaceCheckpointPose | null } {
    if (this.state === 'countdown' || this.state === 'racing') {
      this.abort();
      return { started: false, startPose: null };
    }
    const targetId = this.activeCourse?.spec.id ?? RACE_COURSES[0].id;
    const pose = this.startCourse(targetId);
    return { started: pose !== null, startPose: pose };
  }

  public abort(): void {
    this.state = 'idle';
    this.countdownSec = 0;
    this.elapsedSeconds = 0;
    this.currentCheckpointIdx = 0;
    this.renderer?.update(0, 0, null, null);
  }

  public update(
    dt: number,
    worldElapsed: number,
    vehiclePos: THREE.Vector3,
    vehicleSpeedKmh: number,
    callbacks: TimeTrialCallbacks,
  ): void {
    const course = this.activeCourse;
    if (!course) {
      this.renderer?.update(dt, worldElapsed, null, null);
      return;
    }

    if (this.state === 'countdown') {
      this.countdownSec = Math.max(0, this.countdownSec - dt);
      const digit = Math.ceil(this.countdownSec);
      if (digit < this.lastCountdownDigit && digit > 0) {
        this.lastCountdownDigit = digit;
        callbacks.onCountdownBeep(false);
      }
      if (this.countdownSec <= 0) {
        this.state = 'racing';
        callbacks.onCountdownBeep(true);
      }
    } else if (this.state === 'racing') {
      this.elapsedSeconds += dt;
      if (vehicleSpeedKmh > this.peakSpeedKmh) {
        this.peakSpeedKmh = vehicleSpeedKmh;
      }

      const cp = course.checkpoints[this.currentCheckpointIdx];
      if (cp) {
        const dx = vehiclePos.x - cp.x;
        const dz = vehiclePos.z - cp.z;
        const dy = Math.abs(vehiclePos.y - cp.y);
        if (
          dy <= TimeTrialManager.CHECKPOINT_MAX_DY &&
          dx * dx + dz * dz <= TimeTrialManager.CHECKPOINT_RADIUS * TimeTrialManager.CHECKPOINT_RADIUS
        ) {
          this.renderer?.triggerPassBurst(cp);
          this.currentCheckpointIdx += 1;
          const isFinish = this.currentCheckpointIdx >= course.checkpoints.length;
          callbacks.onCheckpointPass(isFinish);
          if (isFinish) {
            this.finishCourse(course.spec);
          }
        }
      }
    }

    const currentCp =
      this.state === 'countdown' || this.state === 'racing'
        ? (course.checkpoints[this.currentCheckpointIdx] ?? null)
        : null;
    const nextCp =
      this.state === 'countdown' || this.state === 'racing'
        ? (course.checkpoints[this.currentCheckpointIdx + 1] ?? null)
        : null;
    this.renderer?.update(dt, worldElapsed, currentCp, nextCp);
  }

  /** 返回供小地图渲染器高亮绘制的当前与下一检查点坐标 */
  public getRadarCheckpoints(): {
    current: RaceCheckpointPose | null;
    next: RaceCheckpointPose | null;
  } {
    if (!this.activeCourse || (this.state !== 'countdown' && this.state !== 'racing')) {
      return { current: null, next: null };
    }
    return {
      current: this.activeCourse.checkpoints[this.currentCheckpointIdx] ?? null,
      next: this.activeCourse.checkpoints[this.currentCheckpointIdx + 1] ?? null,
    };
  }

  public getSnapshot(): TimeTrialSnapshot {
    const activeSpec = this.activeCourse?.spec ?? RACE_COURSES[0];
    return {
      state: this.state,
      courseId: activeSpec.id,
      courseName: activeSpec.name,
      countdownDigit: Math.ceil(this.countdownSec),
      elapsedSeconds: this.elapsedSeconds,
      passedCount: this.currentCheckpointIdx,
      totalCheckpoints: this.activeCourse?.checkpoints.length ?? 0,
      peakSpeedKmh: Math.round(this.peakSpeedKmh),
      medal: this.medal,
      isNewBest: this.isNewBest,
      bestTimes: { ...this.bestTimes },
      courses: RACE_COURSES.map((spec) => {
        const built = this.builtCourses.get(spec.id);
        return {
          id: spec.id,
          name: spec.name,
          subtitle: spec.subtitle,
          lengthMeters: built?.totalLengthMeters ?? 0,
          goldSeconds: spec.goldSeconds,
          bestSeconds: this.bestTimes[spec.id] ?? null,
        };
      }),
    };
  }

  public dispose(): void {
    this.renderer?.dispose();
    this.renderer = null;
  }

  private finishCourse(spec: RaceCourseSpec): void {
    this.state = 'finished';
    if (this.elapsedSeconds <= spec.goldSeconds) {
      this.medal = 'gold';
    } else if (this.elapsedSeconds <= spec.silverSeconds) {
      this.medal = 'silver';
    } else if (this.elapsedSeconds <= spec.bronzeSeconds) {
      this.medal = 'bronze';
    } else {
      this.medal = 'none';
    }

    const prevBest = this.bestTimes[spec.id];
    if (prevBest === undefined || this.elapsedSeconds < prevBest) {
      this.bestTimes[spec.id] = Number(this.elapsedSeconds.toFixed(2));
      this.isNewBest = true;
      saveBestRaceTimes(this.bestTimes);
    }
  }
}
