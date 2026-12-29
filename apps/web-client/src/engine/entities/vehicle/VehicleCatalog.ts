import * as THREE from 'three';

/** 可驾驶主角载具唯一标识 */
export type DrivableVehicleId = 'supercar' | 'yellow_taxi' | 'offroad_suv' | 'mountain_bus';

/** 单款可驾驶山城载具的完整物理、视觉、铰链与声学配置契约 */
export interface DrivableVehicleSpec {
  id: DrivableVehicleId;
  name: string;
  shortTag: string;
  drivetrainLabel: string;
  modelUrl: string;
  massKg: number;
  colliderHalfExtents: [number, number, number];
  colliderOffset: [number, number, number];
  wheelPositions: ReadonlyArray<{ x: number; y: number; z: number }>;
  wheelRadius: number;
  suspensionRestLength: number;
  suspensionStiffness: number;
  suspensionCompression: number;
  suspensionRelaxation: number;
  maxSuspensionTravel: number;
  maxSuspensionForce: number;
  engineForceNormal: number;
  engineForceSprint: number;
  reverseForce: number;
  brakeForce: number;
  maxSteerRad: number;
  doorHingeLeft: [number, number, number];
  doorHingeRight: [number, number, number];
  doorMaxOpenDeg: number;
  exitSideOffsetMeters: number;
  headlightOffsets: [number, number, number];
  brakeLightOffset: [number, number, number];
  hoodSmokeLocalPos: [number, number, number];
  cameraArmExtra: number;
  cameraHeightOffset: number;
  enginePitchScale: number;
  durabilityFactor: number;
}

/** 全城 4 款可驾驶载具规格表（严格对齐 Blender 5.1 导出的 GLB 节点尺度与轴距） */
export const DRIVABLE_VEHICLES: readonly DrivableVehicleSpec[] = [
  {
    id: 'supercar',
    name: '山城超跑 GT',
    shortTag: 'GT 超跑',
    drivetrainLabel: '4WD',
    modelUrl: '/models/mountain_suv.glb',
    massKg: 1380,
    colliderHalfExtents: [1.04, 0.42, 2.24],
    colliderOffset: [0, 0.02, 0.14],
    wheelPositions: [
      { x: -0.92, y: -0.05, z: 1.42 },
      { x: 0.92, y: -0.05, z: 1.42 },
      { x: -0.92, y: -0.05, z: -1.38 },
      { x: 0.92, y: -0.05, z: -1.38 },
    ],
    wheelRadius: 0.42,
    suspensionRestLength: 0.36,
    suspensionStiffness: 36,
    suspensionCompression: 4.2,
    suspensionRelaxation: 4.8,
    maxSuspensionTravel: 0.26,
    maxSuspensionForce: 18000,
    engineForceNormal: 4200,
    engineForceSprint: 5600,
    reverseForce: 2600,
    brakeForce: 48,
    maxSteerRad: 0.52,
    doorHingeLeft: [0.915, -0.18, 0.885],
    doorHingeRight: [-0.915, -0.18, 0.885],
    doorMaxOpenDeg: 56,
    exitSideOffsetMeters: 2.15,
    headlightOffsets: [0.58, -0.06, 2.24],
    brakeLightOffset: [0, 0.24, -1.96],
    hoodSmokeLocalPos: [0, 0.42, 1.52],
    cameraArmExtra: 0,
    cameraHeightOffset: 1.75,
    enginePitchScale: 1.0,
    durabilityFactor: 1.0,
  },
  {
    id: 'yellow_taxi',
    name: '重庆「黄色法拉利」出租',
    shortTag: '黄的出租',
    drivetrainLabel: 'TAXI',
    modelUrl: '/models/cq_taxi_hero.glb',
    massKg: 1480,
    colliderHalfExtents: [1.04, 0.44, 2.24],
    colliderOffset: [0, 0.04, 0.14],
    wheelPositions: [
      { x: -0.92, y: -0.05, z: 1.42 },
      { x: 0.92, y: -0.05, z: 1.42 },
      { x: -0.92, y: -0.05, z: -1.38 },
      { x: 0.92, y: -0.05, z: -1.38 },
    ],
    wheelRadius: 0.42,
    suspensionRestLength: 0.36,
    suspensionStiffness: 38,
    suspensionCompression: 4.4,
    suspensionRelaxation: 5.0,
    maxSuspensionTravel: 0.26,
    maxSuspensionForce: 19500,
    engineForceNormal: 4550,
    engineForceSprint: 6050,
    reverseForce: 2800,
    brakeForce: 52,
    maxSteerRad: 0.56,
    doorHingeLeft: [0.915, -0.18, 0.885],
    doorHingeRight: [-0.915, -0.18, 0.885],
    doorMaxOpenDeg: 56,
    exitSideOffsetMeters: 2.15,
    headlightOffsets: [0.58, -0.06, 2.24],
    brakeLightOffset: [0, 0.24, -1.96],
    hoodSmokeLocalPos: [0, 0.42, 1.52],
    cameraArmExtra: 0.15,
    cameraHeightOffset: 1.85,
    enginePitchScale: 0.93,
    durabilityFactor: 1.2,
  },
  {
    id: 'offroad_suv',
    name: '山城硬派 4×4 越野 SUV',
    shortTag: '硬派越野',
    drivetrainLabel: '4×4',
    modelUrl: '/models/cq_offroad_suv.glb',
    massKg: 2150,
    colliderHalfExtents: [1.06, 0.56, 2.34],
    colliderOffset: [0, 0.24, 0.02],
    wheelPositions: [
      { x: -0.98, y: -0.1, z: 1.48 },
      { x: 0.98, y: -0.1, z: 1.48 },
      { x: -0.98, y: -0.1, z: -1.42 },
      { x: 0.98, y: -0.1, z: -1.42 },
    ],
    wheelRadius: 0.48,
    suspensionRestLength: 0.44,
    suspensionStiffness: 46,
    suspensionCompression: 5.2,
    suspensionRelaxation: 5.8,
    maxSuspensionTravel: 0.34,
    maxSuspensionForce: 29000,
    engineForceNormal: 6200,
    engineForceSprint: 8100,
    reverseForce: 3800,
    brakeForce: 64,
    maxSteerRad: 0.5,
    doorHingeLeft: [0.96, 0.22, 0.78],
    doorHingeRight: [-0.96, 0.22, 0.78],
    doorMaxOpenDeg: 58,
    exitSideOffsetMeters: 2.25,
    headlightOffsets: [0.74, 0.3, 2.3],
    brakeLightOffset: [0, 0.36, -2.3],
    hoodSmokeLocalPos: [0, 0.72, 1.65],
    cameraArmExtra: 1.15,
    cameraHeightOffset: 2.2,
    enginePitchScale: 0.76,
    durabilityFactor: 1.85,
  },
  {
    id: 'mountain_bus',
    name: '山城 461 路观光公交',
    shortTag: '461 公交',
    drivetrainLabel: 'BUS',
    modelUrl: '/models/cq_mountain_bus.glb',
    massKg: 6800,
    colliderHalfExtents: [1.24, 0.85, 4.78],
    colliderOffset: [0, 0.72, 0],
    wheelPositions: [
      { x: -1.08, y: -0.12, z: 2.85 },
      { x: 1.08, y: -0.12, z: 2.85 },
      { x: -1.08, y: -0.12, z: -2.85 },
      { x: 1.08, y: -0.12, z: -2.85 },
    ],
    wheelRadius: 0.5,
    suspensionRestLength: 0.38,
    suspensionStiffness: 128,
    suspensionCompression: 11.5,
    suspensionRelaxation: 12.8,
    maxSuspensionTravel: 0.24,
    maxSuspensionForce: 72000,
    engineForceNormal: 14500,
    engineForceSprint: 18500,
    reverseForce: 8200,
    brakeForce: 115,
    maxSteerRad: 0.44,
    doorHingeLeft: [1.22, 0.45, 3.72],
    doorHingeRight: [-1.22, 0.45, 3.72],
    doorMaxOpenDeg: 64,
    exitSideOffsetMeters: 2.48,
    headlightOffsets: [0.92, -0.06, 4.82],
    brakeLightOffset: [0, 0.32, -4.82],
    hoodSmokeLocalPos: [0, 0.65, 4.4],
    cameraArmExtra: 4.5,
    cameraHeightOffset: 3.1,
    enginePitchScale: 0.54,
    durabilityFactor: 2.6,
  },
];

export function getVehicleSpec(id: DrivableVehicleId): DrivableVehicleSpec {
  const found = DRIVABLE_VEHICLES.find((v) => v.id === id);
  if (!found) {
    throw new Error(`未找到可驾驶载具规格: ${id}`);
  }
  return found;
}

export function getNextVehicleSpec(currentId: DrivableVehicleId): DrivableVehicleSpec {
  const idx = DRIVABLE_VEHICLES.findIndex((v) => v.id === currentId);
  const nextIdx = (idx + 1) % DRIVABLE_VEHICLES.length;
  return DRIVABLE_VEHICLES[nextIdx];
}

/** 构造与车种匹配的三维向量辅助工具 */
export function tupleToVec3(t: [number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(t[0], t[1], t[2]);
}
