import * as THREE from 'three';
import type { DrivableVehicleSpec } from '@/engine/entities/vehicle/VehicleCatalog';
import type { LandmarkViewpoint } from '@/engine/world/YuzhongWorldScene';
import type { InputController } from '@/game/InputController';

export type VisualGroundSamplerFn = (x: number, z: number) => { y: number } | null;

/** 地标巡礼瞬移方案（含坡道净空校验与长轴距车型外推） */
export interface LandmarkTeleportPlan {
  charPosition: THREE.Vector3;
  vehiclePosition: THREE.Vector3;
  charYaw: number;
  vehicleYaw: number;
  cameraYaw: number;
  cameraPitch: number;
}

/** 竞速赛道发车位姿方案 */
export interface RaceStartPlan {
  startPosition: THREE.Vector3;
  yaw: number;
  cameraYaw: number;
  cameraPitch: number;
}

/** 每帧单次触发热键回调集合 */
export interface FrameHotkeyHandlers {
  onMenuToggle: () => void;
  onLightingToggle: () => void;
  onHeadlightToggle: () => void;
  onRadarZoomToggle: () => void;
  onTransitCycle: () => void;
  onAudioMuteToggle: () => void;
  onTelemetryToggle: () => void;
  onWeatherToggle: () => void;
  onVehicleCycle: () => void;
  onVehicleRepair: () => void;
  onVehicleRescue: () => void;
  onPhotoModeToggle: () => void;
  onPhotoCapture: () => void;
  onPhotoFilterIndex: (index: number) => void;
  onRadioCycle: () => void;
  onTimeTrialToggle: () => void;
  onLandmarkJumpIndex: (index: number) => void;
}

const LANDMARK_CAMERA_PITCH: Record<string, number> = {
  hongyadong: -0.16,
  jiefangbei: -0.25,
  raffles: -0.27,
  qiansimen: -0.1,
  liziba_pierce: -0.26,
  yangtze_cableway: -0.06,
};

/** 消费输入控制器全部单次按键事件并分发至对应引擎动作 */
export function dispatchFrameHotkeys(
  input: InputController,
  handlers: FrameHotkeyHandlers,
): void {
  if (input.consumeMenuToggle()) {
    handlers.onMenuToggle();
  }
  if (input.consumeLightingToggle()) {
    handlers.onLightingToggle();
  }
  if (input.consumeHeadlightToggle()) {
    handlers.onHeadlightToggle();
  }
  if (input.consumeRadarZoomToggle()) {
    handlers.onRadarZoomToggle();
  }
  if (input.consumeTransitCycle()) {
    handlers.onTransitCycle();
  }
  if (input.consumeAudioMuteToggle()) {
    handlers.onAudioMuteToggle();
  }
  if (input.consumeTelemetryToggle()) {
    handlers.onTelemetryToggle();
  }
  if (input.consumeWeatherToggle()) {
    handlers.onWeatherToggle();
  }
  if (input.consumeVehicleCycle()) {
    handlers.onVehicleCycle();
  }
  if (input.consumeVehicleRepair()) {
    handlers.onVehicleRepair();
  }
  if (input.consumeVehicleRescue()) {
    handlers.onVehicleRescue();
  }
  if (input.consumePhotoModeToggle()) {
    handlers.onPhotoModeToggle();
  }
  if (input.consumePhotoCapture()) {
    handlers.onPhotoCapture();
  }
  const photoFilterIdx = input.consumePhotoFilterIndex();
  if (photoFilterIdx >= 0) {
    handlers.onPhotoFilterIndex(photoFilterIdx);
  }
  if (input.consumeRadioCycle()) {
    handlers.onRadioCycle();
  }
  if (input.consumeTimeTrialToggle()) {
    handlers.onTimeTrialToggle();
  }
  const jumpIdx = input.consumeLandmarkJumpIndex();
  if (jumpIdx >= 0) {
    handlers.onLandmarkJumpIndex(jumpIdx);
  }
}

/** 计算地标巡礼瞬移的角色/载具安全坐标与取景相机角度 */
export function computeLandmarkTeleportPlan(
  vp: LandmarkViewpoint,
  activeSpec: DrivableVehicleSpec,
  sampleVisualGround: VisualGroundSamplerFn,
): LandmarkTeleportPlan {
  // vp.yaw 为相机偏航角，相机看向 (-sin(yaw), -cos(yaw))，故实体朝向取 vp.yaw + PI 即可面朝核心地标
  const facingLandmarkYaw = vp.yaw + Math.PI;
  // 长轴距车型（如 9.6m 山城公交）按半车长差值顺沿车位向量外推，防止车尾覆盖主角与相机臂
  const extraHalfLen = Math.max(0, activeSpec.colliderHalfExtents[2] - 2.24);
  let vx = vp.vehicleX;
  let vz = vp.vehicleZ;
  if (extraHalfLen > 0.1) {
    const dx = vp.vehicleX - vp.x;
    const dz = vp.vehicleZ - vp.z;
    const len = Math.hypot(dx, dz) || 1;
    const push = extraHalfLen + 1.4;
    vx += (dx / len) * push;
    vz += (dz / len) * push;
  }
  // 洪崖洞单幅滨江高架桥面较窄，载具按道路切向顺向停放避免起步擦碰两侧护栏
  const vehicleYaw =
    vp.id === 'hongyadong'
      ? Math.atan2(vp.vehicleX - vp.x, vp.vehicleZ - vp.z)
      : facingLandmarkYaw;
  // 坡道地标及长轴距外推车位按实时视觉地形抬升净空，防止载具或主角生成于地表下方
  const charGround = sampleVisualGround(vp.x, vp.z);
  const vehGround = sampleVisualGround(vx, vz);
  const safeCharY = charGround ? Math.max(vp.y, charGround.y + 1.15) : vp.y;
  const baseVehY = vp.vehicleY + (extraHalfLen > 0.5 ? 0.35 : 0);
  const safeVehY = vehGround ? Math.max(baseVehY, vehGround.y + 1.25) : baseVehY;

  return {
    charPosition: new THREE.Vector3(vp.x, safeCharY, vp.z),
    vehiclePosition: new THREE.Vector3(vx, safeVehY, vz),
    charYaw: facingLandmarkYaw,
    vehicleYaw,
    cameraYaw: vp.yaw,
    cameraPitch: LANDMARK_CAMERA_PITCH[vp.id] ?? 0.04,
  };
}

/** 计算竞速计时赛起跑点安全接地坐标与追尾机位 */
export function computeRaceStartPlan(
  pose: { x: number; y: number; z: number; yaw: number },
  sampleVisualGround: VisualGroundSamplerFn,
): RaceStartPlan {
  const ground = sampleVisualGround(pose.x, pose.z);
  const safeY = ground ? Math.max(pose.y + 0.5, ground.y + 1.15) : pose.y + 1.1;
  return {
    startPosition: new THREE.Vector3(pose.x, safeY, pose.z),
    yaw: pose.yaw,
    cameraYaw: pose.yaw + Math.PI,
    cameraPitch: 0.14,
  };
}

/** 根据重庆立体公交线路类型计算最佳观景机位偏航与俯仰角 */
export function computeTransitCameraAngles(
  lineId: string,
  forward: THREE.Vector3,
): { yaw: number; pitch: number } {
  const baseYaw = Math.atan2(-forward.x, -forward.z);
  const isLine2 = lineId === 'line2_pierce';
  const isLine6 = lineId === 'line6_qiansimen';
  const isCableway = lineId === 'yangtze_cableway';
  const isFerry = lineId.startsWith('ferry_');
  const line2Inward = forward.x >= 0 ? -0.5 : 0.5;
  const yawOffset = isLine2
    ? line2Inward
    : isLine6
      ? Math.PI - 0.09
      : isCableway
        ? 0.34
        : isFerry
          ? 0.34
          : 0;
  const pitch = isLine2 ? 0.11 : isLine6 ? 0.04 : isCableway ? 0.1 : isFerry ? 0.22 : 0.04;
  return { yaw: baseYaw + yawOffset, pitch };
}
