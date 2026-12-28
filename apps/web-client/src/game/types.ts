import type { LocomotionMode } from '@chongqing/protocol';

/** 渲染器实际激活的图形后端类型 */
export type GraphicsBackend = 'WebGPU' | 'WebGL2';

/** 引擎定频向 Vue HUD 投递的只读遥测与游戏状态快照 */
export interface HudSnapshot {
  /** 当前图形渲染后端 */
  backend: GraphicsBackend;
  /** 实时平滑帧率 */
  fps: number;
  /** 当前操控运动模式 */
  mode: LocomotionMode;
  /** 当前实体在山城坐标系下的海拔高程（米） */
  elevationMeters: number;
  /** 平面坐标 X（米） */
  posX: number;
  /** 平面坐标 Z（米） */
  posZ: number;
  /** 当前水平移动或行驶速率（km/h） */
  speedKmh: number;
  /** 玩家与可驾驶载具的距离是否处于可交互半径内 */
  canToggleVehicle: boolean;
  /** 鼠标指针是否已锁定于三维视口 */
  pointerLocked: boolean;
  /** 当前所在重庆示范街区名称 */
  districtName: string;
  /** 当前已驻留空间区块数量 */
  activeChunks: number;
}
