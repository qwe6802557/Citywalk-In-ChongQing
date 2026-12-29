import type { RaceCheckpointPose } from '@/engine/gameplay/race/RaceCourseCatalog';
import type { RadarTrafficDot } from '@/engine/traffic/CityTrafficSystem';
import type { RadarTrainSnapshot } from '@/engine/traffic/TransitSystem';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';

/** 雷达缩放视野模式：近距 3D 倾斜战术街区 / 渝中半岛全景鸟瞰 */
export type RadarZoomMode = 'street' | 'peninsula';

/** 雷达路网分级：0 主干道, 1 次干道与匝道, 2 街巷与步行街, 3 山城石阶梯坎 */
export type RadarRoadTier = 0 | 1 | 2 | 3;

export interface RadarRoadSegment {
  id: number;
  name: string;
  tier: RadarRoadTier;
  bridge: boolean;
  oneway?: boolean;
  width?: number;
  avgY: number;
  pts: Array<[number, number, number]>;
}

export interface RadarBuildingFootprint {
  hero: boolean;
  y: number;
  cx: number;
  cz: number;
  pts: Array<[number, number]>;
}

export interface RadarTransitTrack {
  id: string;
  color: string;
  pts: Array<[number, number, number]>;
}

/** 预处理的渝中半岛紧凑三维雷达矢量与高程数据包契约 */
export interface RadarPackData {
  halfExtent: number;
  elevationDatum: number;
  waterY: number;
  gridN: number;
  minY: number;
  maxY: number;
  heightB64: string;
  roads: RadarRoadSegment[];
  transitLines?: RadarTransitTrack[];
  buildings: RadarBuildingFootprint[];
}

/** 投递至 HUD 底栏的实时 GPS 立体导航状态摘要 */
export interface RadarNavSummary {
  active: boolean;
  targetLabel: string;
  distanceMeters: number;
  deltaElevationMeters: number;
}

/** 每帧驱动 3D 雷达渲染的即时引擎物理与相机姿态参数 */
export interface RadarFrameState {
  dt: number;
  elapsedSeconds: number;
  playerX: number;
  playerY: number;
  playerZ: number;
  playerYaw: number;
  cameraYaw: number;
  speedKmh: number;
  isDriving: boolean;
  vehicleX: number;
  vehicleY: number;
  vehicleZ: number;
  vehicleYaw: number;
  landmarks: LandmarkViewpoint[];
  trains: RadarTrainSnapshot[];
  trafficDots: RadarTrafficDot[];
  raceCheckpoints?: {
    current: RaceCheckpointPose | null;
    next: RaceCheckpointPose | null;
  };
}
