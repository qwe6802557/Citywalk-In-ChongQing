/**
 * 前后端共享的实体控制态与空间同步二进制协议契约
 * 单机模式下由本地 Loopback 仿真器直接消费，联机模式下经 WebTransport 数据报收发
 */

/** 实体运动模式枚举 */
export const enum LocomotionMode {
  OnFoot = 0,
  Driving = 1,
  Transit = 2,
}

/** 客户端每帧采集的标准化操作输入指令 */
export interface PlayerInputCommand {
  /** 单调递增输入帧序号 */
  seq: number;
  /** 前后移动或油门/刹车轴 [-1, 1] */
  forward: number;
  /** 左右横移或转向轴 [-1, 1] */
  right: number;
  /** 相机水平朝向弧度（用于将角色移动映射至世界方向） */
  cameraYaw: number;
  /** 冲刺或氮气加速按键态 */
  sprint: boolean;
  /** 跳跃或车辆手刹按键态 */
  jumpOrHandbrake: boolean;
  /** 上下车/场景交互边沿触发标记 */
  interactPressed: boolean;
}

/** 单个动态实体的紧凑空间姿态快照（32 字节二进制帧布局） */
export interface EntityTransformPacket {
  entityId: number;
  mode: LocomotionMode;
  px: number;
  py: number;
  pz: number;
  yaw: number;
  speedKmh: number;
}

const PACKET_BYTE_LENGTH = 28;

/** 将实体空间姿态编码为紧凑二进制缓冲，消除 JSON 序列化开销 */
export function encodeTransformPacket(packet: EntityTransformPacket): Uint8Array {
  const buffer = new ArrayBuffer(PACKET_BYTE_LENGTH);
  const view = new DataView(buffer);
  view.setUint32(0, packet.entityId, true);
  view.setUint8(4, packet.mode);
  view.setFloat32(8, packet.px, true);
  view.setFloat32(12, packet.py, true);
  view.setFloat32(16, packet.pz, true);
  view.setFloat32(20, packet.yaw, true);
  view.setFloat32(24, packet.speedKmh, true);
  return new Uint8Array(buffer);
}

/** 从二进制数据报解码实体空间姿态 */
export function decodeTransformPacket(bytes: Uint8Array): EntityTransformPacket {
  if (bytes.byteLength < PACKET_BYTE_LENGTH) {
    throw new RangeError(`Invalid transform packet byte length: ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    entityId: view.getUint32(0, true),
    mode: view.getUint8(4) as LocomotionMode,
    px: view.getFloat32(8, true),
    py: view.getFloat32(12, true),
    pz: view.getFloat32(16, true),
    yaw: view.getFloat32(20, true),
    speedKmh: view.getFloat32(24, true),
  };
}
