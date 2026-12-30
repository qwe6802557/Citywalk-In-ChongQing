import type * as THREE from 'three';
import type {
  PedestrianGender,
  PedestrianIdleStyle,
  PedestrianWalkStyle,
} from '@/engine/pedestrians/PedestrianGeometries';

/** 供行人随机驻足观景、逛摊或拍照打卡的兴趣点锚标 */
export interface StreetPoiAnchor {
  x: number;
  y: number;
  z: number;
  kind: 'landmark' | 'hotpot' | 'kiosk';
}

/** 单个山城行人的仿真状态与外观索引 */
export interface PedestrianAgent {
  id: number;
  gender: PedestrianGender;
  walkStyle: PedestrianWalkStyle;
  idleStyle: PedestrianIdleStyle;
  pathId: number;
  s: number;
  speedMs: number;
  baseWalkSpeedMs: number;
  speedDriftFactor: number;
  pauseTimerSec: number;
  pauseTargetYaw: number | null;
  nextBehaviorSec: number;
  companionId: number;
  companionSide: -1 | 0 | 1;
  gaitPhase: number;
  heightScale: number;
  jacketColorIndex: number;
  innerColorIndex: number;
  pantsColorIndex: number;
  hairColorIndex: number;
  lateralOffset: number;
  detourSide: -1 | 0 | 1;
  detourHoldSec: number;
  stuckTimerSec: number;
  yieldTurnCooldownSec: number;
  recycleCooldownSec: number;
  startleTimerSec: number;
  carriesUmbrella: boolean;
  position: THREE.Vector3;
  groundNormal: THREE.Vector3;
  forward: THREE.Vector3;
  yaw: number;
}

/** 行人系统每帧推进输入参数 */
export interface PedestrianUpdateParams {
  dt: number;
  focusPos: THREE.Vector3;
  cameraForward: THREE.Vector3;
  playerPos: THREE.Vector3;
  vehiclePos: THREE.Vector3;
  vehicleForward: THREE.Vector3;
  vehicleSpeedKmh: number;
  rainIntensity?: number;
  hornOrigin?: THREE.Vector3 | null;
}
