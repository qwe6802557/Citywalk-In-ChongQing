/** 单个 256m 城市空间区块的网格索引坐标 */
export interface ChunkCoord {
  cx: number;
  cz: number;
  key: string;
}

/**
 * 基于平面切块（256m × 256m）的空间流式驻留调度器
 * 根据玩家实时位置计算应驻留与应卸载的区块集合，控制大地图显存与刚体数量恒定
 */
export class ChunkStreamer {
  /** 标准区块边长（米） */
  public readonly chunkSizeMeters: number;
  /** 激活半径（以区块为单位，1 对应九宫格 9 个区块） */
  public readonly activeRadiusChunks: number;

  private readonly loadedChunkKeys = new Set<string>();
  private lastCenterKey = '';

  constructor(chunkSizeMeters = 256, activeRadiusChunks = 1) {
    this.chunkSizeMeters = chunkSizeMeters;
    this.activeRadiusChunks = activeRadiusChunks;
  }

  /** 根据世界坐标更新驻留窗口，返回本次新增进入与离开视野的区块列表 */
  public updateFocusPosition(worldX: number, worldZ: number): {
    entered: ChunkCoord[];
    exited: string[];
  } {
    const centerCx = Math.floor(worldX / this.chunkSizeMeters);
    const centerCz = Math.floor(worldZ / this.chunkSizeMeters);
    const centerKey = `${centerCx}_${centerCz}`;

    if (centerKey === this.lastCenterKey && this.loadedChunkKeys.size > 0) {
      return { entered: [], exited: [] };
    }
    this.lastCenterKey = centerKey;

    const desiredMap = new Map<string, ChunkCoord>();
    for (let dx = -this.activeRadiusChunks; dx <= this.activeRadiusChunks; dx += 1) {
      for (let dz = -this.activeRadiusChunks; dz <= this.activeRadiusChunks; dz += 1) {
        const cx = centerCx + dx;
        const cz = centerCz + dz;
        const key = `${cx}_${cz}`;
        desiredMap.set(key, { cx, cz, key });
      }
    }

    const entered: ChunkCoord[] = [];
    for (const [key, coord] of desiredMap.entries()) {
      if (!this.loadedChunkKeys.has(key)) {
        this.loadedChunkKeys.add(key);
        entered.push(coord);
      }
    }

    const exited: string[] = [];
    for (const existingKey of this.loadedChunkKeys) {
      if (!desiredMap.has(existingKey)) {
        this.loadedChunkKeys.delete(existingKey);
        exited.push(existingKey);
      }
    }

    return { entered, exited };
  }

  public getActiveChunkCount(): number {
    return this.loadedChunkKeys.size;
  }
}
