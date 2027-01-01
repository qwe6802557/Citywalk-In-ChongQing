import * as THREE from 'three';

/** 长江索道静态结构分析型盒体碰撞规格（与真实 GLB 与程序化平台尺寸 1:1 对齐） */
export interface CablewayStaticBoxCollider {
  name: string;
  halfExtents: THREE.Vector3;
  position: THREE.Vector3;
  rotationEuler: THREE.Euler;
}

/** 局部盒体几何规格（用于同步构建北站不可见高精度射线代理网格） */
export interface CablewayLocalBoxSpec {
  name: string;
  center: readonly [number, number, number];
  size: readonly [number, number, number];
}

export const CABLEWAY_START_ANCHOR = new THREE.Vector3(465, 58.1, 420);
export const CABLEWAY_MID_ANCHOR = new THREE.Vector3(585, 52.15, 485);
export const CABLEWAY_END_ANCHOR = new THREE.Vector3(845, 50.15, 650);
export const CABLEWAY_TERRACE_ORIGIN = new THREE.Vector3(457.2, 56.55, 398.6);

export const CABLEWAY_TERRACE_SPAN = 13.6;
export const CABLEWAY_TERRACE_DEPTH = 5.6;
export const CABLEWAY_TERRACE_EAST_EXT = 19.0;

/** 索道北站可步行高程代理盒（不含玻璃雨棚与拱顶，避免高程射线误命中屋顶） */
export const CABLEWAY_NORTH_WALKABLE_LOCAL_BOXES: readonly CablewayLocalBoxSpec[] = [
  { name: 'Cableway_StationCap_WalkProxy', center: [0, -0.1, -1.8], size: [18.2, 0.65, 18.8] },
  { name: 'Cableway_PlatformDeck_WalkProxy', center: [0, 0.25, 6.2], size: [16.2, 0.72, 10.6] },
];

/** 索道北站实心结构体相机防穿墙代理盒（仅覆盖不透明建筑实体与悬挑站台板，不含细薄玻璃栏杆） */
export const CABLEWAY_NORTH_OCCLUDER_LOCAL_BOXES: readonly CablewayLocalBoxSpec[] = [
  { name: 'Cableway_WaitingHall_OccluderProxy', center: [0, 4.04, -4.87], size: [16.7, 7.68, 11.82] },
];

function computeCablewayLineYaw(): number {
  const dx = CABLEWAY_END_ANCHOR.x - CABLEWAY_START_ANCHOR.x;
  const dz = CABLEWAY_END_ANCHOR.z - CABLEWAY_START_ANCHOR.z;
  return Math.atan2(dx, dz);
}

function makeRotatedWorldBox(
  name: string,
  origin: THREE.Vector3,
  yaw: number,
  localCenter: readonly [number, number, number],
  size: readonly [number, number, number],
): CablewayStaticBoxCollider {
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const [lx, ly, lz] = localCenter;
  return {
    name,
    halfExtents: new THREE.Vector3(size[0] * 0.5, size[1] * 0.5, size[2] * 0.5),
    position: new THREE.Vector3(
      origin.x + lx * cosY + lz * sinY,
      origin.y + ly,
      origin.z - lx * sinY + lz * cosY,
    ),
    rotationEuler: new THREE.Euler(0, yaw, 0),
  };
}

/**
 * 依据真实世界变换与 Blender 源模型尺寸生成长江索道北站、观景露台及跨江支塔的低成本静态盒体碰撞列表。
 * 严格按构件拆分为基座、可走平台、防护栏、立柱与实体候车厅，绝不用整站大盒封路。
 */
export function buildYangtzeCablewayColliderSpecs(
  lineYaw = computeCablewayLineYaw(),
): CablewayStaticBoxCollider[] {
  const boxes: CablewayStaticBoxCollider[] = [];
  const stationOrigin = new THREE.Vector3(
    CABLEWAY_START_ANCHOR.x,
    CABLEWAY_START_ANCHOR.y - 7.1,
    CABLEWAY_START_ANCHOR.z,
  );
  const pushStationBox = (
    name: string,
    center: readonly [number, number, number],
    size: readonly [number, number, number],
  ): void => {
    boxes.push(makeRotatedWorldBox(name, stationOrigin, lineYaw, center, size));
  };

  // 北站混凝土基座、条石台帽与临江悬挑站台板（保留站台临江端下方 2.75~4.08m 真实净空）
  pushStationBox('Col_Cableway_NorthPlinth', [0, -4.3, 0], [19.5, 9.0, 15.0]);
  pushStationBox('Col_Cableway_StationCap', [0, -0.1, -1.8], [18.2, 0.65, 18.8]);
  pushStationBox('Col_Cableway_PlatformDeck', [0, 0.25, 6.2], [16.2, 0.72, 10.6]);

  // 临江站台双侧玻璃观景护栏与 6 根外露钢结构立柱
  pushStationBox('Col_Cableway_PlatformRail_L', [-7.95, 1.205, 6.2], [0.16, 1.19, 10.5]);
  pushStationBox('Col_Cableway_PlatformRail_R', [7.95, 1.205, 6.2], [0.16, 1.19, 10.5]);
  for (const sx of [-7.25, 7.25] as const) {
    const sideTag = sx < 0 ? 'L' : 'R';
    for (const lz of [3.6, 7.2, 10.8] as const) {
      pushStationBox(`Col_Cableway_PlatformCol_${sideTag}_${lz}`, [sx, 4.1, lz], [0.76, 7.9, 0.76]);
    }
  }

  // 实心封闭候车大厅主体及临街低位/高位入口雨棚（防角色穿入室内或头顶穿入低矮门檐）
  pushStationBox('Col_Cableway_WaitingHall', [0, 4.04, -4.87], [16.7, 7.68, 11.82]);
  pushStationBox('Col_Cableway_StreetLowCanopy', [0, 4.65, -11.75], [14.4, 0.24, 2.2]);
  pushStationBox('Col_Cableway_StreetUpperCanopy', [0, 7.01, -11.35], [16.8, 1.3, 3.1]);

  // 新华路北站观景露台（主台板 + 东侧延伸石板 + 承重裙梁/护崖墙 + 三面护栏 + 6 根承重柱 + 3 张长椅）
  const pushTerraceBox = (
    name: string,
    center: readonly [number, number, number],
    size: readonly [number, number, number],
  ): void => {
    boxes.push(makeRotatedWorldBox(name, CABLEWAY_TERRACE_ORIGIN, lineYaw, center, size));
  };
  const halfSpan = CABLEWAY_TERRACE_SPAN * 0.5;
  const eastEndX = halfSpan + CABLEWAY_TERRACE_EAST_EXT;
  const sideLen = CABLEWAY_TERRACE_DEPTH - 0.55;
  const totalDeckW = CABLEWAY_TERRACE_SPAN + 0.6 + (CABLEWAY_TERRACE_EAST_EXT - 0.3);
  const deckMinX = -(halfSpan + 0.3);

  pushTerraceBox(
    'Col_Cableway_TerraceDeck',
    [deckMinX + totalDeckW * 0.5, -0.22, -CABLEWAY_TERRACE_DEPTH * 0.5 + 0.25],
    [totalDeckW, 0.48, CABLEWAY_TERRACE_DEPTH],
  );
  pushTerraceBox('Col_Cableway_TerraceApron', [0, -0.78, 0.04], [CABLEWAY_TERRACE_SPAN + 0.6, 1.45, 0.42]);
  pushTerraceBox(
    'Col_Cableway_TerraceCliffWall_Front',
    [halfSpan + CABLEWAY_TERRACE_EAST_EXT * 0.5, -2.28, 0],
    [CABLEWAY_TERRACE_EAST_EXT + 0.14, 4.6, 0.46],
  );
  pushTerraceBox(
    'Col_Cableway_TerraceCliffWall_East',
    [eastEndX, -2.28, -sideLen * 0.5],
    [0.46, 4.6, sideLen + 0.14],
  );
  pushTerraceBox(
    'Col_Cableway_TerraceRail_Front',
    [(-halfSpan + eastEndX) * 0.5, 0.56, 0],
    [eastEndX + halfSpan + 0.12, 1.12, 0.24],
  );
  pushTerraceBox('Col_Cableway_TerraceRail_West', [-halfSpan, 0.56, -sideLen * 0.5], [0.24, 1.12, sideLen + 0.1]);
  pushTerraceBox('Col_Cableway_TerraceRail_East', [eastEndX, 0.56, -sideLen * 0.5], [0.24, 1.12, sideLen + 0.1]);

  const terracePierXs = [
    -CABLEWAY_TERRACE_SPAN * 0.42,
    0,
    CABLEWAY_TERRACE_SPAN * 0.42,
    halfSpan + 6.0,
    halfSpan + 12.5,
    eastEndX - 0.6,
  ];
  for (let i = 0; i < terracePierXs.length; i += 1) {
    pushTerraceBox(`Col_Cableway_TerracePier_${i}`, [terracePierXs[i], -5.5, -0.35], [0.9, 10.5, 0.9]);
  }
  for (let i = 0; i < 3; i += 1) {
    const bx = [-3.2, 3.2, 11.2][i];
    pushTerraceBox(`Col_Cableway_TerraceBench_${i}`, [bx, 0.255, -4.4], [2.2, 0.51, 0.52]);
  }

  // 北岸滨江支塔承台/塔腿（紧邻长江滨江路 9.7m）与南岸深水支塔承台
  const midPylonOrigin = new THREE.Vector3(
    CABLEWAY_MID_ANCHOR.x,
    CABLEWAY_MID_ANCHOR.y - 34.15,
    CABLEWAY_MID_ANCHOR.z,
  );
  boxes.push(makeRotatedWorldBox('Col_Cableway_MidCaisson', midPylonOrigin, lineYaw, [0, -8.6, 0], [12.6, 18.0, 5.8]));
  boxes.push(makeRotatedWorldBox('Col_Cableway_MidPylonBase', midPylonOrigin, lineYaw, [0, 1.35, 0], [11.8, 1.1, 4.6]));
  boxes.push(makeRotatedWorldBox('Col_Cableway_MidPylonLeg_L', midPylonOrigin, lineYaw, [-4.0, 17.2, 0], [1.72, 34.4, 2.42]));
  boxes.push(makeRotatedWorldBox('Col_Cableway_MidPylonLeg_R', midPylonOrigin, lineYaw, [4.0, 17.2, 0], [1.72, 34.4, 2.42]));

  const endPylonOrigin = new THREE.Vector3(
    CABLEWAY_END_ANCHOR.x,
    CABLEWAY_END_ANCHOR.y - 34.15,
    CABLEWAY_END_ANCHOR.z,
  );
  boxes.push(makeRotatedWorldBox('Col_Cableway_EndCaisson', endPylonOrigin, lineYaw, [0, -15.5, 0], [13.6, 28.0, 6.4]));

  return boxes;
}
