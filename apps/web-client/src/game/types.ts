import type { LocomotionMode } from '@chongqing/protocol';
import type { RadioStationSpec } from '@/engine/audio/CarRadioSynth';
import type { CharacterAnimState } from '@/engine/entities/character/CharacterTypes';
import type { DrivableVehicleId } from '@/engine/entities/vehicle/VehicleCatalog';
import type { PhotoModeSnapshot } from '@/engine/gameplay/photo/PhotoModeController';
import type { TimeTrialSnapshot } from '@/engine/gameplay/race/TimeTrialManager';
import type { RadarNavSummary, RadarZoomMode } from '@/engine/minimap/RadarTypes';

/** 渲染器实际激活的图形后端类型 */
export type GraphicsBackend = 'WebGPU' | 'WebGL2';

/** 山城大气光照时段预设（晴朗日光 / 渝中鎏金暮色） */
export type LightingPreset = 'day' | 'dusk';

/** 山城动态天气预设（晴朗微雾 / 动态细雨与湿滑反光路面） */
export type WeatherPreset = 'clear' | 'rain';

/** 车库可选可驾驶载具摘要 */
export interface VehicleOptionSummary {
  id: DrivableVehicleId;
  name: string;
  shortTag: string;
}

/** 核心地标快捷巡礼锚点摘要 */
export interface LandmarkShortcut {
  id: string;
  label: string;
}

/** 引擎定频向 Vue HUD 投递的只读遥测与游戏状态快照 */
export interface HudSnapshot {
  /** 当前图形渲染后端 */
  backend: GraphicsBackend;
  /** 实时平滑帧率 */
  fps: number;
  /** 当前操控运动模式 */
  mode: LocomotionMode;
  /** 当前大气光照时段 */
  lightingPreset: LightingPreset;
  /** 当前实体在山城坐标系下的海拔高程（米） */
  elevationMeters: number;
  /** 平面坐标 X（米） */
  posX: number;
  /** 平面坐标 Z（米） */
  posZ: number;
  /** 当前水平移动或行驶速率（km/h） */
  speedKmh: number;
  /** 载具沿车头方向的带符号纵速（m/s，用于驾驶挡位 D/N/R 展示） */
  vehicleForwardSpeedMs: number;
  /** 玩家与可驾驶载具的距离是否处于可交互半径内 */
  canToggleVehicle: boolean;
  /** 鼠标指针是否已锁定于三维视口 */
  pointerLocked: boolean;
  /** 当前所在重庆示范街区名称 */
  districtName: string;
  /** 当前已驻留空间区块数量 */
  activeChunks: number;
  /** 可一键巡礼跳转的精雕核心地标列表 */
  landmarks: LandmarkShortcut[];
  /** 左下角 3D 雷达当前缩放模式 */
  radarZoomMode: RadarZoomMode;
  /** 左下角 3D 雷达当前 GPS 立体导航路径摘要 */
  radarNav: RadarNavSummary;
  /** 当前轨道交通乘车观景状态文案（未乘车时为空字符串） */
  transitRideLabel: string;
  /** 当前观光乘行载具大类（用于区分轨道、空中索道与江面夜游角标） */
  transitKind: 'rail' | 'cableway' | 'ferry' | '';
  /** 第三人称主角当前骨骼动画状态 */
  characterAnimState: CharacterAnimState;
  /** 主角座驾远光聚光大灯是否开启 */
  headlightsOn: boolean;
  /** [Tab] 山城战术导览与系统菜单是否展开 */
  menuOpen: boolean;
  /** Web Audio 3D 空间环境音效是否处于静音状态 */
  audioMuted: boolean;
  /** 浏览器 AudioContext 是否已随用户手势解锁激活 */
  audioUnlocked: boolean;
  /** 右上角 WebGPU / FPS 性能遥测角标是否显示 */
  showTelemetry: boolean;
  /** 当前动态天气预设 */
  weatherPreset: WeatherPreset;
  /** 当前激活可驾驶载具标识 */
  vehicleId: DrivableVehicleId;
  /** 当前激活可驾驶载具完整中文名称 */
  vehicleName: string;
  /** 车库切车提示气泡递增序列号 */
  vehicleSwitchToastSeq: number;
  /** 当前载具仪表驱动/类型角标 */
  vehicleDrivetrainLabel: string;
  /** 当前载具结构完整度（0..100） */
  vehicleIntegrity: number;
  /** 玩家当前是否在驾车或位于主角载具 15m 范围内（用于条件显示车体损伤与翻车救援提示） */
  nearHeroVehicle: boolean;
  /** 车库可一键热切换的山城载具列表 */
  availableVehicles: VehicleOptionSummary[];
  /** 当前载具是否处于侧翻/倒扣需要 [U] 扶正救援状态 */
  vehicleFlipped: boolean;
  /** 当前是否正按住 [E] 汽车鸣笛 */
  hornActive: boolean;
  /** 自由拍照打卡模式与七大地标收集图鉴快照 */
  photoMode: PhotoModeSnapshot;
  /** 渝中极速限时挑战状态快照 */
  timeTrial: TimeTrialSnapshot;
  /** 山城车载电台当前频段与切台气泡序列号 */
  radio: {
    stationId: RadioStationSpec['id'];
    freq: string;
    name: string;
    toastSeq: number;
  };
}
