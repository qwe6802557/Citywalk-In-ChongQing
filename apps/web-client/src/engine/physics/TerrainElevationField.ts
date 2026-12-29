/**
 * 基于 Vis_Terrain_Yuzhong 精确世界顶点的 O(1) 实体地层高程场
 * 与渲染网格共享同一套 145×145 顶点和三角对角剖分，用于在每个物理子步执行实体地层半空间约束，
 * 杜绝高速撞击、翻滚或夹挤导致载具/角色穿透零厚度三角网格坠入地下
 */
export class TerrainElevationField {
  private readonly gridN: number;
  private readonly minX: number;
  private readonly minZ: number;
  private readonly cellStepX: number;
  private readonly cellStepZ: number;
  private readonly heights: Float32Array;

  private constructor(
    gridN: number,
    minX: number,
    minZ: number,
    cellStepX: number,
    cellStepZ: number,
    heights: Float32Array,
  ) {
    this.gridN = gridN;
    this.minX = minX;
    this.minZ = minZ;
    this.cellStepX = cellStepX;
    this.cellStepZ = cellStepZ;
    this.heights = heights;
  }

  /** 从已应用世界矩阵的规则地形网格顶点数组构建精确高程矩阵 */
  public static fromWorldVertices(vertices: Float32Array): TerrainElevationField {
    const vertCount = Math.floor(vertices.length / 3);
    const gridN = Math.round(Math.sqrt(vertCount));
    if (gridN < 2 || gridN * gridN !== vertCount) {
      throw new Error(`地形网格顶点数 (${vertCount}) 非规则方阵，无法构建实体地层高程场`);
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < vertCount; i += 1) {
      const x = vertices[i * 3];
      const z = vertices[i * 3 + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }

    const cellStepX = (maxX - minX) / (gridN - 1);
    const cellStepZ = (maxZ - minZ) / (gridN - 1);
    if (cellStepX <= 1e-4 || cellStepZ <= 1e-4) {
      throw new Error('地形网格空间跨度异常，无法构建实体地层高程场');
    }

    const heights = new Float32Array(gridN * gridN);
    for (let i = 0; i < vertCount; i += 1) {
      const x = vertices[i * 3];
      const y = vertices[i * 3 + 1];
      const z = vertices[i * 3 + 2];
      const ix = Math.max(0, Math.min(gridN - 1, Math.round((x - minX) / cellStepX)));
      const iz = Math.max(0, Math.min(gridN - 1, Math.round((z - minZ) / cellStepZ)));
      heights[iz * gridN + ix] = y;
    }

    return new TerrainElevationField(gridN, minX, minZ, cellStepX, cellStepZ, heights);
  }

  /** O(1) 重心插值采样精确地形表面高度（与 Vis_Terrain_Yuzhong 三角对角剖分严格一致） */
  public sampleY(worldX: number, worldZ: number): number {
    const maxIdx = this.gridN - 2;
    const fx = (worldX - this.minX) / this.cellStepX;
    const fz = (worldZ - this.minZ) / this.cellStepZ;
    const ix = Math.max(0, Math.min(maxIdx, Math.floor(fx)));
    const iz = Math.max(0, Math.min(maxIdx, Math.floor(fz)));
    const u = Math.max(0, Math.min(1, fx - ix));
    const v = Math.max(0, Math.min(1, fz - iz));

    const row0 = iz * this.gridN;
    const row1 = row0 + this.gridN;
    const h00 = this.heights[row0 + ix];
    const h10 = this.heights[row0 + ix + 1];
    const h01 = this.heights[row1 + ix];
    const h11 = this.heights[row1 + ix + 1];

    // 对角线沿 (ix, iz+1)-(ix+1, iz) 切分，与 Blender build_heightfield_object 导出的三角面完全对齐
    if (u + v <= 1) {
      return h00 + u * (h10 - h00) + v * (h01 - h00);
    }
    return h11 + (1 - u) * (h01 - h11) + (1 - v) * (h10 - h11);
  }
}
