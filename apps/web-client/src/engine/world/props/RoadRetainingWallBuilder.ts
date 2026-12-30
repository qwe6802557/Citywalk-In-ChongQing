import * as THREE from 'three';
import type {
  RadarBuildingFootprint,
  RadarPackData,
  RadarRoadSegment,
} from '@/engine/minimap/RadarTypes';

/** 道路边沿混凝土压顶条石空间线段（供行人路径与运行时避让做零穿模检测） */
export interface CopingSegment {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  halfWidth: number;
}

interface WallGeoAcc {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

interface IndexedRoad {
  roadId: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  halfW: number;
}

interface IndexedBuildingBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  pts: Array<[number, number]>;
}

const WORLD_LIMIT = 888;
const CELL_SIZE = 28;

/** 读取路段真实渲染半宽（优先采用与 Blender 桥/路网格严格同源的 width 字段） */
export function getRoadHalfWidth(seg: RadarRoadSegment): number {
  if (seg.width !== undefined && seg.width > 0) {
    return seg.width * 0.5;
  }
  if (seg.bridge) {
    return seg.tier === 0 ? 5.5 : 4.2;
  }
  if (seg.tier === 0) return 5.8;
  if (seg.tier === 1) return 4.4;
  return 3.2;
}

function pointInPolyXZ(x: number, z: number, pts: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const zi = pts[i][1];
    const xj = pts[j][0];
    const zj = pts[j][1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** 生成重庆山城青砂岩条石堡坎挡土墙程序化漫反射贴图（暖灰错缝条石 + 砖缝阴影 + 泄水孔与底部潮湿青苔） */
function createChongqingMasonryTexture(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.fillStyle = '#737a80';
    ctx.fillRect(0, 0, size, size);

    const rows = 10;
    const rowH = size / rows;
    for (let r = 0; r < rows; r += 1) {
      const cols = 4;
      const colW = size / cols;
      const stagger = (r % 2) * (colW * 0.5);
      for (let c = -1; c <= cols; c += 1) {
        const seed = Math.sin((r * 31 + c * 17) * 12.9898) * 43758.5453;
        const frac = seed - Math.floor(seed);
        const lum = Math.round(138 + frac * 38);
        const warm = Math.round(6 + frac * 10);
        ctx.fillStyle = `rgb(${lum + warm}, ${lum + Math.round(warm * 0.65)}, ${lum - 4})`;
        const x = c * colW + stagger + 2.5;
        const y = r * rowH + 2.5;
        ctx.fillRect(x, y, colW - 5, rowH - 5);
      }
      ctx.fillStyle = 'rgba(42, 46, 52, 0.55)';
      ctx.fillRect(0, r * rowH, size, 3);
    }

    // 底部轻度潮湿青苔渐变与排水泄水孔
    const mossGrad = ctx.createLinearGradient(0, size * 0.68, 0, size);
    mossGrad.addColorStop(0, 'rgba(46, 66, 50, 0)');
    mossGrad.addColorStop(1, 'rgba(38, 56, 44, 0.36)');
    ctx.fillStyle = mossGrad;
    ctx.fillRect(0, size * 0.68, size, size * 0.32);

    ctx.fillStyle = '#2d3339';
    for (let i = 0; i < 4; i += 1) {
      ctx.beginPath();
      ctx.arc(64 + i * 128, size * 0.72, 6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function distSqToSegXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): { distSq: number; t: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  if (l2 < 1e-6) {
    const ox = px - ax;
    const oz = pz - az;
    return { distSq: ox * ox + oz * oz, t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  const ox = px - (ax + dx * t);
  const oz = pz - (az + dz * t);
  return { distSq: ox * ox + oz * oz, t };
}

/** 计算折线每个顶点的限幅斜接法向量，保证急弯与盘山发卡弯两侧边缘连续平滑且不飞尖 */
export function computeMiterOffsets(
  pts: Array<[number, number, number]>,
  side: 1 | -1,
  offsetDist: number,
): Array<[number, number, number]> {
  const n = pts.length;
  const out: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i += 1) {
    let nx: number;
    let nz: number;
    if (i === 0) {
      const dx = pts[1][0] - pts[0][0];
      const dz = pts[1][2] - pts[0][2];
      const len = Math.hypot(dx, dz) || 1;
      nx = (-dz / len) * side;
      nz = (dx / len) * side;
    } else if (i === n - 1) {
      const dx = pts[n - 1][0] - pts[n - 2][0];
      const dz = pts[n - 1][2] - pts[n - 2][2];
      const len = Math.hypot(dx, dz) || 1;
      nx = (-dz / len) * side;
      nz = (dx / len) * side;
    } else {
      const dx0 = pts[i][0] - pts[i - 1][0];
      const dz0 = pts[i][2] - pts[i - 1][2];
      const len0 = Math.hypot(dx0, dz0) || 1;
      const n0x = (-dz0 / len0) * side;
      const n0z = (dx0 / len0) * side;

      const dx1 = pts[i + 1][0] - pts[i][0];
      const dz1 = pts[i + 1][2] - pts[i][2];
      const len1 = Math.hypot(dx1, dz1) || 1;
      const n1x = (-dz1 / len1) * side;
      const n1z = (dx1 / len1) * side;

      const bx = n0x + n1x;
      const bz = n0z + n1z;
      const bLen = Math.hypot(bx, bz);
      if (bLen < 1e-4) {
        nx = n1x;
        nz = n1z;
      } else {
        const mx = bx / bLen;
        const mz = bz / bLen;
        const cosHalf = Math.max(0.45, mx * n1x + mz * n1z);
        const miterScale = Math.min(1.55, 1 / cosHalf);
        nx = mx * miterScale;
        nz = mz * miterScale;
      }
    }
    out.push([
      pts[i][0] + nx * offsetDist,
      pts[i][1],
      pts[i][2] + nz * offsetDist,
    ]);
  }
  return out;
}

/**
 * 重庆山城道路分级堡坎挡土墙与护坡封堵构建器（仅 2 次 Draw Call + 1 组 Rapier 实体碰撞网格）
 * - 为全城盘山错层马路、临崖路基与上下级折返坡道自动砌筑 1:6 收坡条石堡坎与混凝土路缘压顶
 * - 智能避让下穿车道净空（下穿路面处不落实体墙，防止封堵下层通车）
 * - 输出可注册至物理世界与相机防穿墙列表的实体碰撞体，杜绝钻入路底空隙或悬空漂浮感
 */
export class RoadRetainingWallBuilder {
  private readonly root = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private wallMesh: THREE.Mesh | null = null;
  private colliderMesh: THREE.Mesh | null = null;

  public build(
    scene: THREE.Scene,
    pack: RadarPackData,
    sampleTerrainY: (worldX: number, worldZ: number) => number,
  ): {
    colliderMesh: THREE.Mesh | null;
    occluderMesh: THREE.Mesh | null;
    copingSegments: CopingSegment[];
  } {
    const roadBuckets = this.indexAllRoads(pack.roads);
    const bldgBuckets = this.indexAllBuildings(pack.buildings);
    const masonryAcc: WallGeoAcc = { positions: [], normals: [], uvs: [], indices: [] };
    const copingAcc: WallGeoAcc = { positions: [], normals: [], uvs: [], indices: [] };
    const barrierAcc: WallGeoAcc = { positions: [], normals: [], uvs: [], indices: [] };
    const copingSegments: CopingSegment[] = [];

    for (const road of pack.roads) {
      if (road.bridge || road.tier === 3 || road.name.includes('隧道') || road.pts.length < 2) {
        continue;
      }
      const halfW = getRoadHalfWidth(road);

      for (const side of [-1, 1] as const) {
        const topEdge = computeMiterOffsets(road.pts, side, halfW - 0.08);
        const toeEdge = computeMiterOffsets(road.pts, side, halfW + 0.85);
        const copingIn = computeMiterOffsets(road.pts, side, halfW - 0.32);
        const copingOut = computeMiterOffsets(road.pts, side, halfW + 0.24);

        const segCount = road.pts.length - 1;
        const activeSeg = new Uint8Array(segCount);
        const botHeights = new Float32Array(road.pts.length);

        for (let i = 0; i < road.pts.length; i += 1) {
          const [ex, ey, ez] = topEdge[i];
          const [tx, , tz] = toeEdge[i];
          const terrEdge = sampleTerrainY(ex, ez);
          const terrToe = sampleTerrainY(tx, tz);
          const lowestGround = Math.min(terrEdge, terrToe);
          // 堡坎底部深插山坡下 2.2m（不低于水面下 2m），彻底封堵陡坡接缝
          botHeights[i] = Math.max(pack.waterY - 2.0, Math.min(ey - 0.6, lowestGround - 2.2));
        }

        for (let i = 0; i < segCount; i += 1) {
          const a = topEdge[i];
          const b = topEdge[i + 1];
          if (
            Math.abs(a[0]) > WORLD_LIMIT ||
            Math.abs(a[2]) > WORLD_LIMIT ||
            Math.abs(b[0]) > WORLD_LIMIT ||
            Math.abs(b[2]) > WORLD_LIMIT
          ) {
            continue;
          }
          const dropA = a[1] - Math.min(sampleTerrainY(a[0], a[2]), sampleTerrainY(toeEdge[i][0], toeEdge[i][2]));
          const dropB = b[1] - Math.min(sampleTerrainY(b[0], b[2]), sampleTerrainY(toeEdge[i + 1][0], toeEdge[i + 1][2]));
          const maxDrop = Math.max(dropA, dropB);
          // 仅在真正山体高差（>= 0.82m）处构建条石堡坎与防撞压顶，杜绝平地路口与三角导流岛冒出突兀截断水泥块
          if (maxDrop < 0.82) {
            continue;
          }
          // 沿整段做 5 点顶缘 + 坡脚联合校验，严禁堡坎或压顶石侵入相邻交叉道路、下穿车道或建筑立面
          let segBlocked = false;
          for (let s = 0; s <= 4; s += 1) {
            const f = s * 0.25;
            const px = a[0] + (b[0] - a[0]) * f;
            const py = a[1] + (b[1] - a[1]) * f;
            const pz = a[2] + (b[2] - a[2]) * f;
            const tx = toeEdge[i][0] + (toeEdge[i + 1][0] - toeEdge[i][0]) * f;
            const tz = toeEdge[i][2] + (toeEdge[i + 1][2] - toeEdge[i][2]) * f;
            const by = botHeights[i] + (botHeights[i + 1] - botHeights[i]) * f;
            if (
              this.blocksOtherRoad(roadBuckets, road.id, px, py, pz, by) ||
              this.blocksOtherRoad(roadBuckets, road.id, tx, py, tz, by)
            ) {
              segBlocked = true;
              break;
            }
          }
          if (segBlocked) {
            continue;
          }
          activeSeg[i] = 1;
        }

        // 平滑桥接单段小洼隙，保证盘山堡坎整片连贯不出现锯齿断口
        for (let i = 1; i < segCount - 1; i += 1) {
          if (activeSeg[i] === 0 && activeSeg[i - 1] === 1 && activeSeg[i + 1] === 1) {
            const a = topEdge[i];
            const b = topEdge[i + 1];
            const mx = (a[0] + b[0]) * 0.5;
            const my = (a[1] + b[1]) * 0.5;
            const mz = (a[2] + b[2]) * 0.5;
            const tmx = (toeEdge[i][0] + toeEdge[i + 1][0]) * 0.5;
            const tmz = (toeEdge[i][2] + toeEdge[i + 1][2]) * 0.5;
            const bmy = (botHeights[i] + botHeights[i + 1]) * 0.5;
            if (
              !this.blocksOtherRoad(roadBuckets, road.id, mx, my, mz, bmy) &&
              !this.blocksOtherRoad(roadBuckets, road.id, tmx, my, tmz, bmy)
            ) {
              activeSeg[i] = 1;
            }
          }
        }

        let uDist = 0;
        for (let i = 0; i < segCount; i += 1) {
          const a = topEdge[i];
          const b = topEdge[i + 1];
          const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
          if (activeSeg[i] === 0 || segLen < 0.4) {
            uDist += segLen;
            continue;
          }

          // 按高度比例做 1:5 重庆传统堡坎放坡；临近其他道路或建筑时自动收窄坡脚防止侵墙侵路
          const hA = Math.max(1.1, a[1] - botHeights[i]);
          const hB = Math.max(1.1, b[1] - botHeights[i + 1]);
          let batterA = Math.min(2.6, Math.max(0.45, hA * 0.22));
          let batterB = Math.min(2.6, Math.max(0.45, hB * 0.22));

          const outDirAx = toeEdge[i][0] - a[0];
          const outDirAz = toeEdge[i][2] - a[2];
          const outLenA = Math.hypot(outDirAx, outDirAz) || 1;
          const outDirBx = toeEdge[i + 1][0] - b[0];
          const outDirBz = toeEdge[i + 1][2] - b[2];
          const outLenB = Math.hypot(outDirBx, outDirBz) || 1;
          const oAx = outDirAx / outLenA;
          const oAz = outDirAz / outLenA;
          const oBx = outDirBx / outLenB;
          const oBz = outDirBz / outLenB;
          const outNx = (oAx + oBx) * 0.5;
          const outNz = (oAz + oBz) * 0.5;

          if (
            this.blocksOtherRoad(roadBuckets, road.id, a[0] + oAx * batterA, a[1], a[2] + oAz * batterA, botHeights[i], 0.45) ||
            this.isInsideBuilding(bldgBuckets, a[0] + oAx * batterA, a[2] + oAz * batterA, 0.45)
          ) {
            batterA = 0.25;
          }
          if (
            this.blocksOtherRoad(roadBuckets, road.id, b[0] + oBx * batterB, b[1], b[2] + oBz * batterB, botHeights[i + 1], 0.45) ||
            this.isInsideBuilding(bldgBuckets, b[0] + oBx * batterB, b[2] + oBz * batterB, 0.45)
          ) {
            batterB = 0.25;
          }

          const topA: [number, number, number] = [a[0], a[1] + 0.04, a[2]];
          const topB: [number, number, number] = [b[0], b[1] + 0.04, b[2]];
          const botA: [number, number, number] = [
            a[0] + oAx * batterA,
            botHeights[i],
            a[2] + oAz * batterA,
          ];
          const botB: [number, number, number] = [
            b[0] + oBx * batterB,
            botHeights[i + 1],
            b[2] + oBz * batterB,
          ];

          const u0 = uDist * 0.18;
          const u1 = (uDist + segLen) * 0.18;
          const vTop = 0;
          const vBotA = hA * 0.22;
          const vBotB = hB * 0.22;

          // 外侧条石堡坎主斜面（强制校准法线朝路外受光，彻底避免道路左侧壁面法线反转发黑）
          this.pushQuad(masonryAcc, topA, topB, botB, botA, u0, u1, vTop, vBotB, vBotA, outNx, 0.2, outNz);

          // 物理防撞面采用严格竖直挡墙（零斜坡法线分量），彻底消除擦碰背坡时将车辆压穿地面的向下挤压分力
          const colTopLift = Math.max(hA, hB) >= 3.2 ? 0.92 : 0.22;
          const colTopA: [number, number, number] = [a[0], a[1] + colTopLift, a[2]];
          const colTopB: [number, number, number] = [b[0], b[1] + colTopLift, b[2]];
          const colBotA: [number, number, number] = [a[0], botHeights[i], a[2]];
          const colBotB: [number, number, number] = [b[0], botHeights[i + 1], b[2]];
          this.pushQuad(barrierAcc, colTopA, colTopB, colBotB, colBotA, 0, 1, 0, 1, 1, outNx, 0, outNz);

          // 顶缘混凝土路缘压顶石在连续堡坎首尾段自然斜坡落平至路面，消除齐茬方头悬空感
          const isStartCap = i === 0 || activeSeg[i - 1] === 0;
          const isEndCap = i === segCount - 1 || activeSeg[i + 1] === 0;
          const liftA = isStartCap ? 0.04 : 0.17;
          const liftB = isEndCap ? 0.04 : 0.17;
          const cInA: [number, number, number] = [copingIn[i][0], a[1] + liftA, copingIn[i][2]];
          const cInB: [number, number, number] = [copingIn[i + 1][0], b[1] + liftB, copingIn[i + 1][2]];
          const cOutA: [number, number, number] = [copingOut[i][0], a[1] + liftA, copingOut[i][2]];
          const cOutB: [number, number, number] = [copingOut[i + 1][0], b[1] + liftB, copingOut[i + 1][2]];
          const cDropOutA: [number, number, number] = [copingOut[i][0], a[1] - 0.14, copingOut[i][2]];
          const cDropOutB: [number, number, number] = [copingOut[i + 1][0], b[1] - 0.14, copingOut[i + 1][2]];
          const cDropInA: [number, number, number] = [copingIn[i][0], a[1] - 0.04, copingIn[i][2]];
          const cDropInB: [number, number, number] = [copingIn[i + 1][0], b[1] - 0.04, copingIn[i + 1][2]];

          this.pushQuad(copingAcc, cInA, cInB, cOutB, cOutA, u0, u1, 0, 0.2, 0.2, 0, 1, 0);
          this.pushQuad(copingAcc, cOutA, cOutB, cDropOutB, cDropOutA, u0, u1, 0, 0.15, 0.15, outNx, 0, outNz);
          this.pushQuad(copingAcc, cDropInA, cDropInB, cInB, cInA, u0, u1, 0, 0.15, 0.15, -outNx, 0, -outNz);
          if (isStartCap) {
            this.pushQuad(copingAcc, cOutA, cInA, cDropInA, cDropOutA, 0, 0.2, 0, 0.15, 0.15, -outNz, 0, outNx);
          }
          if (isEndCap) {
            this.pushQuad(copingAcc, cInB, cOutB, cDropOutB, cDropInB, 0, 0.2, 0, 0.15, 0.15, outNz, 0, -outNx);
          }
          copingSegments.push({
            ax: (copingIn[i][0] + copingOut[i][0]) * 0.5,
            ay: a[1],
            az: (copingIn[i][2] + copingOut[i][2]) * 0.5,
            bx: (copingIn[i + 1][0] + copingOut[i + 1][0]) * 0.5,
            by: b[1],
            bz: (copingIn[i + 1][2] + copingOut[i + 1][2]) * 0.5,
            halfWidth: 0.28,
          });

          uDist += segLen;
        }
      }
    }

    if (masonryAcc.indices.length === 0) {
      return { colliderMesh: null, occluderMesh: null, copingSegments };
    }

    const masonryGeom = this.finalizeGeom(masonryAcc);
    const masonryTex = createChongqingMasonryTexture();
    const masonryMat = new THREE.MeshStandardMaterial({
      map: masonryTex,
      roughness: 0.9,
      metalness: 0.04,
      side: THREE.DoubleSide,
    });
    this.wallMesh = new THREE.Mesh(masonryGeom, masonryMat);
    this.wallMesh.name = 'Vis_RetainingWalls_Yuzhong';
    this.wallMesh.castShadow = true;
    this.wallMesh.receiveShadow = true;
    this.wallMesh.geometry.computeBoundsTree();
    this.root.add(this.wallMesh);

    const copingGeom = this.finalizeGeom(copingAcc);
    const copingMat = new THREE.MeshStandardMaterial({
      color: '#7c858f',
      roughness: 0.84,
      metalness: 0.06,
      side: THREE.DoubleSide,
    });
    const copingMesh = new THREE.Mesh(copingGeom, copingMat);
    copingMesh.name = 'Vis_RetainingWall_Coping';
    copingMesh.receiveShadow = true;
    this.root.add(copingMesh);

    // 独立不可见物理碰撞网格（融合挡土墙体与临崖护栏防撞高度，阻挡车辆与角色穿墙坠落）
    const barrierGeom = this.finalizeGeom(barrierAcc);
    this.colliderMesh = new THREE.Mesh(barrierGeom);
    this.colliderMesh.name = 'Col_RetainingWalls_Yuzhong';
    this.colliderMesh.visible = false;

    this.buildOverlandViaductPiers(pack, roadBuckets, bldgBuckets, sampleTerrainY);

    scene.add(this.root);
    this.disposables.push(
      masonryGeom,
      masonryTex,
      masonryMat,
      copingGeom,
      copingMat,
      barrierGeom,
    );
    return { colliderMesh: this.colliderMesh, occluderMesh: this.wallMesh, copingSegments };
  }

  /** 为全城非跨江主桥的陆上高架与滨江立交匝道补齐等距混凝土 T 型落地桥墩（全宽盖梁 + 柱身双向避让车行道与建筑） */
  private buildOverlandViaductPiers(
    pack: RadarPackData,
    roadBuckets: Map<string, IndexedRoad[]>,
    bldgBuckets: Map<string, IndexedBuildingBox[]>,
    sampleTerrainY: (worldX: number, worldZ: number) => number,
  ): void {
    interface PierSpec {
      x: number;
      topY: number;
      botY: number;
      z: number;
      yaw: number;
      capWidth: number;
    }
    const piers: PierSpec[] = [];
    const spacing = 22;

    for (const road of pack.roads) {
      if (
        !road.bridge ||
        road.tier === 3 ||
        road.name.includes('千厮门') ||
        road.name.includes('东水门') ||
        road.name.includes('隧道') ||
        road.pts.length < 2
      ) {
        continue;
      }
      const deckW = getRoadHalfWidth(road) * 2;
      const nominalCapWidth = Math.max(1.8, Math.min(deckW - 0.65, road.tier === 0 ? 5.2 : 4.0));
      let distAcc = 10;

      for (let i = 0; i < road.pts.length - 1; i += 1) {
        const a = road.pts[i];
        const b = road.pts[i + 1];
        if (Math.abs(a[0]) > WORLD_LIMIT || Math.abs(a[2]) > WORLD_LIMIT) {
          continue;
        }
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.8) {
          continue;
        }
        const yaw = Math.atan2(dx, dz);
        const rx = Math.cos(yaw);
        const rz = -Math.sin(yaw);
        const fx = Math.sin(yaw);
        const fz = Math.cos(yaw);
        let cursor = spacing - distAcc;
        while (cursor <= segLen) {
          const t = cursor / segLen;
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const pz = a[2] + dz * t;
          const terrY = sampleTerrainY(px, pz);
          const clearH = py - terrY;
          if (terrY > pack.waterY + 1.2 && clearH >= 2.5 && clearH <= 42) {
            const topY = py - 1.1;
            const botY = terrY - 1.6;
            // 先校验 1.15m 方形墩柱四角是否侵入下穿道路或建筑体
            let shaftBlocked = false;
            for (const sx of [-0.72, 0, 0.72]) {
              for (const sz of [-0.72, 0, 0.72]) {
                const cx = px + rx * sx + fx * sz;
                const cz = pz + rz * sx + fz * sz;
                if (
                  this.blocksOtherRoad(roadBuckets, road.id, cx, topY, cz, botY, 0.5) ||
                  this.isInsideBuilding(bldgBuckets, cx, cz, 0.85)
                ) {
                  shaftBlocked = true;
                  break;
                }
              }
              if (shaftBlocked) break;
            }

            if (!shaftBlocked) {
              // 逐档尝试全宽盖梁并做全跨度 5 点探测，严禁盖梁两端刺穿相邻并行高架护墙或侵入他路净空
              const capCandidates = [
                nominalCapWidth,
                Math.min(nominalCapWidth, 3.6),
                Math.min(nominalCapWidth, 2.4),
                1.65,
              ];
              let safeCapW = 0;
              for (const candW of capCandidates) {
                const hw = candW * 0.5;
                let capBlocked = false;
                for (const lat of [-hw, -hw * 0.5, 0, hw * 0.5, hw]) {
                  for (const fwd of [-0.75, 0.75]) {
                    const cx = px + rx * lat + fx * fwd;
                    const cz = pz + rz * lat + fz * fwd;
                    if (
                      this.blocksOtherRoad(roadBuckets, road.id, cx, topY + 0.35, cz, topY - 0.85, 0.52) ||
                      this.isInsideBuilding(bldgBuckets, cx, cz, 0.55)
                    ) {
                      capBlocked = true;
                      break;
                    }
                  }
                  if (capBlocked) break;
                }
                if (!capBlocked) {
                  safeCapW = candW;
                  break;
                }
              }

              if (safeCapW > 0) {
                piers.push({
                  x: px,
                  topY,
                  botY,
                  z: pz,
                  yaw,
                  capWidth: safeCapW,
                });
              }
            }
          }
          cursor += spacing;
        }
        distAcc = (distAcc + segLen) % spacing;
      }
    }

    if (piers.length === 0) {
      return;
    }

    const shaftGeo = new THREE.BoxGeometry(1.15, 1.0, 1.15);
    const capGeo = new THREE.BoxGeometry(1.0, 0.85, 1.45);
    const pierMat = new THREE.MeshStandardMaterial({
      color: '#88919a',
      roughness: 0.86,
      metalness: 0.06,
    });

    const shaftInst = new THREE.InstancedMesh(shaftGeo, pierMat, piers.length);
    const capInst = new THREE.InstancedMesh(capGeo, pierMat, piers.length);
    shaftInst.castShadow = true;
    shaftInst.receiveShadow = true;
    capInst.receiveShadow = true;
    shaftInst.frustumCulled = false;
    capInst.frustumCulled = false;

    const dummy = new THREE.Object3D();
    for (let i = 0; i < piers.length; i += 1) {
      const p = piers[i];
      const h = Math.max(1.2, p.topY - p.botY);
      dummy.position.set(p.x, p.botY + h * 0.5, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(1, h, 1);
      dummy.updateMatrix();
      shaftInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(p.x, p.topY - 0.15, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.set(p.capWidth, 1, 1);
      dummy.updateMatrix();
      capInst.setMatrixAt(i, dummy.matrix);
    }

    shaftInst.instanceMatrix.needsUpdate = true;
    capInst.instanceMatrix.needsUpdate = true;
    shaftInst.computeBoundingSphere();
    capInst.computeBoundingSphere();

    this.root.add(shaftInst, capInst);
    this.disposables.push(shaftGeo, capGeo, pierMat);
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }

  private indexAllRoads(roads: RadarRoadSegment[]): Map<string, IndexedRoad[]> {
    const buckets = new Map<string, IndexedRoad[]>();
    for (const rd of roads) {
      if (rd.tier === 3 || rd.pts.length < 2) {
        continue;
      }
      const hw = getRoadHalfWidth(rd);
      for (let i = 0; i < rd.pts.length - 1; i += 1) {
        const a = rd.pts[i];
        const b = rd.pts[i + 1];
        const item: IndexedRoad = {
          roadId: rd.id,
          ax: a[0],
          ay: a[1],
          az: a[2],
          bx: b[0],
          by: b[1],
          bz: b[2],
          halfW: hw,
        };
        const minCx = Math.floor((Math.min(a[0], b[0]) - hw - 2) / CELL_SIZE);
        const maxCx = Math.floor((Math.max(a[0], b[0]) + hw + 2) / CELL_SIZE);
        const minCz = Math.floor((Math.min(a[2], b[2]) - hw - 2) / CELL_SIZE);
        const maxCz = Math.floor((Math.max(a[2], b[2]) + hw + 2) / CELL_SIZE);
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          for (let cz = minCz; cz <= maxCz; cz += 1) {
            const key = `${cx},${cz}`;
            let list = buckets.get(key);
            if (!list) {
              list = [];
              buckets.set(key, list);
            }
            list.push(item);
          }
        }
      }
    }
    return buckets;
  }

  private indexAllBuildings(
    buildings: readonly RadarBuildingFootprint[],
  ): Map<string, IndexedBuildingBox[]> {
    const buckets = new Map<string, IndexedBuildingBox[]>();
    for (const b of buildings) {
      if (b.pts.length < 3) {
        continue;
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [px, pz] of b.pts) {
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }
      const box: IndexedBuildingBox = { minX, maxX, minZ, maxZ, pts: b.pts };
      const pad = 2.0;
      const minCx = Math.floor((minX - pad) / CELL_SIZE);
      const maxCx = Math.floor((maxX + pad) / CELL_SIZE);
      const minCz = Math.floor((minZ - pad) / CELL_SIZE);
      const maxCz = Math.floor((maxZ + pad) / CELL_SIZE);
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        for (let cz = minCz; cz <= maxCz; cz += 1) {
          const key = `${cx},${cz}`;
          let list = buckets.get(key);
          if (!list) {
            list = [];
            buckets.set(key, list);
          }
          list.push(box);
        }
      }
    }
    return buckets;
  }

  private isInsideBuilding(
    buckets: Map<string, IndexedBuildingBox[]>,
    x: number,
    z: number,
    margin: number,
  ): boolean {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);
    const list = buckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    const mSq = margin * margin;
    for (const b of list) {
      if (x < b.minX - margin || x > b.maxX + margin || z < b.minZ - margin || z > b.maxZ + margin) {
        continue;
      }
      if (pointInPolyXZ(x, z, b.pts)) {
        return true;
      }
      for (let i = 0; i < b.pts.length; i += 1) {
        const p0 = b.pts[i];
        const p1 = b.pts[(i + 1) % b.pts.length];
        if (distSqToSegXZ(x, z, p0[0], p0[1], p1[0], p1[1]).distSq < mSq) {
          return true;
        }
      }
    }
    return false;
  }

  /** 判断在 (x, topY..botY, z) 砌筑竖墙或桥墩是否会插入其他道路的同层车道、护墙或正下方立体下穿通道 */
  private blocksOtherRoad(
    buckets: Map<string, IndexedRoad[]>,
    selfRoadId: number,
    x: number,
    topY: number,
    z: number,
    botY: number,
    extraPad = 0.35,
  ): boolean {
    const cx = Math.floor(x / CELL_SIZE);
    const cz = Math.floor(z / CELL_SIZE);
    const list = buckets.get(`${cx},${cz}`);
    if (!list) {
      return false;
    }
    for (const seg of list) {
      if (seg.roadId === selfRoadId) {
        continue;
      }
      const { distSq, t } = distSqToSegXZ(x, z, seg.ax, seg.az, seg.bx, seg.bz);
      const lim = seg.halfW + extraPad;
      if (distSq >= lim * lim) {
        continue;
      }
      const otherY = seg.ay + (seg.by - seg.ay) * t;
      if (otherY >= botY - 1.2 && otherY <= topY + 2.8) {
        return true;
      }
    }
    return false;
  }

  private pushQuad(
    acc: WallGeoAcc,
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    u0: number,
    u1: number,
    vTop: number,
    vBot1: number,
    vBot0: number,
    prefNx: number,
    prefNy: number,
    prefNz: number,
  ): void {
    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const uz = p1[2] - p0[2];
    const vx = p3[0] - p0[0];
    const vy = p3[1] - p0[1];
    const vz = p3[2] - p0[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;

    const flip = nx * prefNx + ny * prefNy + nz * prefNz < 0;
    if (flip) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }

    const base = acc.positions.length / 3;
    acc.positions.push(
      p0[0], p0[1], p0[2],
      p1[0], p1[1], p1[2],
      p2[0], p2[1], p2[2],
      p3[0], p3[1], p3[2],
    );
    acc.normals.push(
      nx, ny, nz,
      nx, ny, nz,
      nx, ny, nz,
      nx, ny, nz,
    );
    acc.uvs.push(
      u0, vTop,
      u1, vTop,
      u1, vBot1,
      u0, vBot0,
    );
    if (flip) {
      acc.indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
    } else {
      acc.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  private finalizeGeom(acc: WallGeoAcc): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(acc.normals, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(acc.uvs, 2));
    g.setIndex(acc.indices);
    g.computeBoundingSphere();
    return g;
  }
}
