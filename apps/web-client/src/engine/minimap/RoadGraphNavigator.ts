import type {
  RadarRoadConnection,
  RadarRoadSegment,
  RadarRoadTier,
} from '@/engine/minimap/RadarTypes';

export type RouteStatus = 'reached' | 'same_point' | 'unreachable';
export type RouteUnreachableReason = 'no_start_snap' | 'no_goal_snap' | 'disconnected';

export interface RoadSnapOptions {
  maxHorizDist?: number;
  maxVertDist?: number;
}

export interface RoadNodeSnap {
  x: number;
  y: number;
  z: number;
  roadName: string;
  nodeId: number;
}

export interface RoadEdgeSnap {
  x: number;
  y: number;
  z: number;
  roadId: number;
  roadName: string;
  segmentId: number;
  t: number;
  tier: RadarRoadTier;
  onewayDir: -1 | 0 | 1;
}

export interface ComputedRouteResult {
  status: RouteStatus;
  reason?: RouteUnreachableReason;
  points: Array<[number, number, number]>;
  distanceMeters: number | null;
}

export interface RoadPoseResult {
  x: number;
  y: number;
  z: number;
  yaw: number;
  roadName: string;
  tier: number;
  onewayDir: -1 | 0 | 1;
}

interface GraphEdge {
  to: number;
  cost: number;
  tier: RadarRoadTier;
  canDrive: boolean;
}

interface GraphSegment {
  id: number;
  a: number;
  b: number;
  cost: number;
  tier: RadarRoadTier;
  roadId: number;
  roadName: string;
  onewayDir: -1 | 0 | 1;
}

interface GraphNode {
  id: number;
  x: number;
  y: number;
  z: number;
  roadName: string;
  hasDrivableEdge: boolean;
  edges: GraphEdge[];
}

const DEFAULT_MAX_SNAP_HORIZ_METERS = 30;
const DEFAULT_MAX_SNAP_VERT_METERS = 3.2;
const CONSERVATIVE_MERGE_HORIZ_METERS = 0.5;
const CONSERVATIVE_MERGE_VERT_METERS = 0.75;
const EXPLICIT_CONN_MAX_HORIZ_METERS = 0.25;
const EXPLICIT_CONN_MAX_VERT_METERS = 1.5;
const SAME_POINT_EPS_METERS = 0.05;
const ENDPOINT_T_EPS = 1e-6;

function resolveOnewayDir(road: RadarRoadSegment): -1 | 0 | 1 {
  if (road.onewayDir !== undefined && road.onewayDir !== 1 && road.onewayDir !== -1) {
    throw new Error(`路段 ${road.id} 的 onewayDir 非法: ${String(road.onewayDir)}`);
  }
  if (!road.oneway) {
    return 0;
  }
  return road.onewayDir === -1 ? -1 : 1;
}

function resolveWeightFactor(tier: RadarRoadTier): number {
  return tier === 0 ? 0.88 : tier === 1 ? 0.96 : tier === 3 ? 1.15 : 1.05;
}

function computePolylineLength(pts: ReadonlyArray<[number, number, number]>): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    total += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  return total;
}

function pushUniquePoint(
  target: Array<[number, number, number]>,
  pt: [number, number, number],
): void {
  const prev = target[target.length - 1];
  if (
    prev &&
    Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) <= 1e-4
  ) {
    return;
  }
  target.push(pt);
}

/**
 * 面向重庆立体高架与山城步道的 3D 有向分层路网 A* 导航器
 * 生产数据优先采用显式校验后的跨路段共享节点拓扑，未提供时仅允许保守近距归并，防止跨层误连与单行逆行
 */
export class RoadGraphNavigator {
  private readonly nodes: GraphNode[] = [];
  private readonly segments: GraphSegment[] = [];

  constructor(roads: RadarRoadSegment[], connections?: RadarRoadConnection[]) {
    const pointNodeIds = connections
      ? this.buildNodesFromExplicitConnections(roads, connections)
      : this.buildNodesConservatively(roads);

    for (let rIdx = 0; rIdx < roads.length; rIdx += 1) {
      const rd = roads[rIdx];
      const nodeIds = pointNodeIds[rIdx];
      const onewayDir = resolveOnewayDir(rd);
      const weightFactor = resolveWeightFactor(rd.tier);

      for (let i = 0; i < nodeIds.length; i += 1) {
        if (rd.tier <= 2) {
          this.nodes[nodeIds[i]].hasDrivableEdge = true;
        }
        if (i === 0) {
          continue;
        }
        const aId = nodeIds[i - 1];
        const bId = nodeIds[i];
        if (aId === bId) {
          continue;
        }
        const aNode = this.nodes[aId];
        const bNode = this.nodes[bId];
        const dist3d = Math.hypot(
          bNode.x - aNode.x,
          bNode.y - aNode.y,
          bNode.z - aNode.z,
        );
        if (dist3d <= 1e-5) {
          continue;
        }
        const cost = dist3d * weightFactor;
        const canDriveFwd = rd.tier <= 2 && onewayDir !== -1;
        const canDriveRev = rd.tier <= 2 && onewayDir !== 1;

        this.segments.push({
          id: this.segments.length,
          a: aId,
          b: bId,
          cost,
          tier: rd.tier,
          roadId: rd.id,
          roadName: rd.name,
          onewayDir,
        });
        aNode.edges.push({ to: bId, cost, tier: rd.tier, canDrive: canDriveFwd });
        bNode.edges.push({ to: aId, cost, tier: rd.tier, canDrive: canDriveRev });
      }
    }
  }

  /** 按有界水平与高程约束吸附至最近的可通行路网节点 */
  public snapToNearestNode(
    wx: number,
    wy: number | null,
    wz: number,
    requireDrivable: boolean,
    options?: RoadSnapOptions,
  ): RoadNodeSnap | null {
    if (!Number.isFinite(wx) || !Number.isFinite(wz) || (wy !== null && !Number.isFinite(wy))) {
      return null;
    }
    const maxHoriz = options?.maxHorizDist ?? DEFAULT_MAX_SNAP_HORIZ_METERS;
    const maxVert = options?.maxVertDist ?? DEFAULT_MAX_SNAP_VERT_METERS;

    let bestNode: GraphNode | null = null;
    let bestScore = Infinity;

    for (const node of this.nodes) {
      if (requireDrivable && !node.hasDrivableEdge) {
        continue;
      }
      const dPlanar = Math.hypot(node.x - wx, node.z - wz);
      if (dPlanar > maxHoriz) {
        continue;
      }
      const dVert = wy === null ? 0 : Math.abs(node.y - wy);
      if (wy !== null && dVert > maxVert) {
        continue;
      }
      const score = dPlanar + dVert * 2.2;
      if (score < bestScore) {
        bestScore = score;
        bestNode = node;
      }
    }

    if (!bestNode) {
      return null;
    }
    return {
      x: bestNode.x,
      y: bestNode.y,
      z: bestNode.z,
      roadName: bestNode.roadName,
      nodeId: bestNode.id,
    };
  }

  /** 按有界水平与高程约束将空间坐标正交投影至最近的可通行路段边 */
  public snapToNearestEdge(
    wx: number,
    wy: number | null,
    wz: number,
    requireDrivable: boolean,
    options?: RoadSnapOptions,
  ): RoadEdgeSnap | null {
    if (!Number.isFinite(wx) || !Number.isFinite(wz) || (wy !== null && !Number.isFinite(wy))) {
      return null;
    }
    const maxHoriz = options?.maxHorizDist ?? DEFAULT_MAX_SNAP_HORIZ_METERS;
    const maxVert = options?.maxVertDist ?? DEFAULT_MAX_SNAP_VERT_METERS;

    let bestSnap: RoadEdgeSnap | null = null;
    let bestScore = Infinity;

    for (const seg of this.segments) {
      if (requireDrivable && seg.tier === 3) {
        continue;
      }
      const a = this.nodes[seg.a];
      const b = this.nodes[seg.b];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const lenSq = vx * vx + vz * vz;
      const rawT = lenSq > 1e-8 ? ((wx - a.x) * vx + (wz - a.z) * vz) / lenSq : 0;
      const t = Math.max(0, Math.min(1, rawT));
      const px = a.x + vx * t;
      const py = a.y + (b.y - a.y) * t;
      const pz = a.z + vz * t;

      const dPlanar = Math.hypot(px - wx, pz - wz);
      if (dPlanar > maxHoriz) {
        continue;
      }
      const dVert = wy === null ? 0 : Math.abs(py - wy);
      if (wy !== null && dVert > maxVert) {
        continue;
      }
      const score = dPlanar + dVert * 2.2;
      if (score < bestScore) {
        bestScore = score;
        bestSnap = {
          x: px,
          y: py,
          z: pz,
          roadId: seg.roadId,
          roadName: seg.roadName,
          segmentId: seg.id,
          t,
          tier: seg.tier,
          onewayDir: seg.onewayDir,
        };
      }
    }

    return bestSnap;
  }

  /** 查找最近可行驶道路中心点与合法行车切向角，供车辆脱困复位与换车停放复用 */
  public findNearestRoadPose(
    wx: number,
    wy: number | null,
    wz: number,
    requireDrivable = true,
    minEscapeDistMeters = 0,
  ): RoadPoseResult | null {
    if (!Number.isFinite(wx) || !Number.isFinite(wz) || (wy !== null && !Number.isFinite(wy))) {
      return null;
    }

    const search = (escapeDist: number): RoadPoseResult | null => {
      let bestSeg: GraphSegment | null = null;
      let bestX = 0;
      let bestY = 0;
      let bestZ = 0;
      let bestScore = Infinity;

      for (const seg of this.segments) {
        if (requireDrivable && seg.tier === 3) {
          continue;
        }
        const a = this.nodes[seg.a];
        const b = this.nodes[seg.b];
        const vx = b.x - a.x;
        const vz = b.z - a.z;
        const lenSq = vx * vx + vz * vz;
        const rawT = lenSq > 1e-8 ? ((wx - a.x) * vx + (wz - a.z) * vz) / lenSq : 0;
        const t = Math.max(0, Math.min(1, rawT));
        const px = a.x + vx * t;
        const py = a.y + (b.y - a.y) * t;
        const pz = a.z + vz * t;

        const dPlanar = Math.hypot(px - wx, pz - wz);
        if (escapeDist > 0 && dPlanar < escapeDist) {
          continue;
        }
        const arterialBonus = escapeDist > 0 && seg.tier <= 1 ? 0 : escapeDist > 0 ? 10 : 0;
        const dVert = wy === null ? 0 : Math.abs(py - wy) * 2.2;
        const score = dPlanar + dVert + arterialBonus;
        if (score < bestScore) {
          bestScore = score;
          bestSeg = seg;
          bestX = px;
          bestY = py;
          bestZ = pz;
        }
      }

      if (!bestSeg) {
        return null;
      }
      const a = this.nodes[bestSeg.a];
      const b = this.nodes[bestSeg.b];
      const dirSign = bestSeg.onewayDir === -1 ? -1 : 1;
      const dirX = (b.x - a.x) * dirSign;
      const dirZ = (b.z - a.z) * dirSign;
      const yaw = Math.hypot(dirX, dirZ) > 1e-4 ? Math.atan2(dirX, dirZ) : 0;
      return {
        x: bestX,
        y: bestY,
        z: bestZ,
        yaw,
        roadName: bestSeg.roadName,
        tier: bestSeg.tier,
        onewayDir: bestSeg.onewayDir,
      };
    };

    const escaped = search(minEscapeDistMeters);
    if (escaped) {
      return escaped;
    }
    return minEscapeDistMeters > 0 ? search(0) : null;
  }

  /** 计算从起点到目标点的有向三维分层最短路径及显式可达状态（不可达时绝不伪造直线） */
  public computeRouteResult(
    start: { x: number; y: number; z: number },
    goal: { x: number; y: number; z: number },
    allowStairs: boolean,
    options?: RoadSnapOptions,
  ): ComputedRouteResult {
    const startSnap = this.snapToNearestEdge(start.x, start.y, start.z, !allowStairs, options);
    if (!startSnap) {
      return {
        status: 'unreachable',
        reason: 'no_start_snap',
        points: [],
        distanceMeters: null,
      };
    }
    const goalSnap = this.snapToNearestEdge(goal.x, goal.y, goal.z, !allowStairs, options);
    if (!goalSnap) {
      return {
        status: 'unreachable',
        reason: 'no_goal_snap',
        points: [],
        distanceMeters: null,
      };
    }

    if (
      Math.hypot(
        startSnap.x - goalSnap.x,
        startSnap.y - goalSnap.y,
        startSnap.z - goalSnap.z,
      ) <= SAME_POINT_EPS_METERS
    ) {
      return {
        status: 'same_point',
        points: [[startSnap.x, startSnap.y, startSnap.z]],
        distanceMeters: 0,
      };
    }

    const startSeg = this.segments[startSnap.segmentId];
    const goalSeg = this.segments[goalSnap.segmentId];
    const goalEntryCosts = new Map<number, number>();
    const addGoalEntry = (nodeId: number, entryCost: number): void => {
      const prev = goalEntryCosts.get(nodeId);
      if (prev === undefined || entryCost < prev) {
        goalEntryCosts.set(nodeId, entryCost);
      }
    };

    const goalCanEnterFromA =
      allowStairs || goalSeg.onewayDir !== -1 || goalSnap.t <= ENDPOINT_T_EPS;
    const goalCanEnterFromB =
      allowStairs || goalSeg.onewayDir !== 1 || goalSnap.t >= 1 - ENDPOINT_T_EPS;
    if (goalCanEnterFromA) {
      addGoalEntry(goalSeg.a, goalSeg.cost * goalSnap.t);
    }
    if (goalCanEnterFromB) {
      addGoalEntry(goalSeg.b, goalSeg.cost * (1 - goalSnap.t));
    }

    let bestGoalCost = Infinity;
    let bestGoalEntryNode = -1;
    let useDirectSegment = false;

    if (startSnap.segmentId === goalSnap.segmentId) {
      const dt = goalSnap.t - startSnap.t;
      const directAllowed =
        allowStairs ||
        startSeg.onewayDir === 0 ||
        (startSeg.onewayDir === 1 && dt >= 0) ||
        (startSeg.onewayDir === -1 && dt <= 0);
      if (directAllowed) {
        bestGoalCost = startSeg.cost * Math.abs(dt);
        useDirectSegment = true;
      }
    }

    const total = this.nodes.length;
    const gScore = new Float64Array(total).fill(Infinity);
    const fScore = new Float64Array(total).fill(Infinity);
    const cameFrom = new Int32Array(total).fill(-1);
    const closed = new Uint8Array(total);
    const openSet: number[] = [];

    // 0.85 严格小于最小道路权重系数 0.88，保证 A* 启发函数可采纳且同段直达可提前剪枝
    const heuristic = (nid: number): number => {
      const n = this.nodes[nid];
      return Math.hypot(n.x - goalSnap.x, n.y - goalSnap.y, n.z - goalSnap.z) * 0.85;
    };

    const seedStartNode = (nodeId: number, seedCost: number): void => {
      if (seedCost < gScore[nodeId]) {
        gScore[nodeId] = seedCost;
        fScore[nodeId] = seedCost + heuristic(nodeId);
        cameFrom[nodeId] = -1;
        openSet.push(nodeId);
      }
    };

    const startCanGoToA =
      allowStairs || startSeg.onewayDir !== 1 || startSnap.t <= ENDPOINT_T_EPS;
    const startCanGoToB =
      allowStairs || startSeg.onewayDir !== -1 || startSnap.t >= 1 - ENDPOINT_T_EPS;
    if (startCanGoToA) {
      seedStartNode(startSeg.a, startSeg.cost * startSnap.t);
    }
    if (startCanGoToB) {
      seedStartNode(startSeg.b, startSeg.cost * (1 - startSnap.t));
    }

    while (openSet.length > 0) {
      let bestIdx = 0;
      let bestF = fScore[openSet[0]];
      for (let i = 1; i < openSet.length; i += 1) {
        const candF = fScore[openSet[i]];
        if (candF < bestF) {
          bestF = candF;
          bestIdx = i;
        }
      }
      if (bestF >= bestGoalCost) {
        break;
      }

      const currentId = openSet[bestIdx];
      openSet[bestIdx] = openSet[openSet.length - 1];
      openSet.pop();
      if (closed[currentId]) {
        continue;
      }
      closed[currentId] = 1;

      const entryCost = goalEntryCosts.get(currentId);
      if (entryCost !== undefined) {
        const totalCost = gScore[currentId] + entryCost;
        if (totalCost < bestGoalCost) {
          bestGoalCost = totalCost;
          bestGoalEntryNode = currentId;
          useDirectSegment = false;
        }
      }

      const curNode = this.nodes[currentId];
      for (const edge of curNode.edges) {
        if (!allowStairs && !edge.canDrive) {
          continue;
        }
        if (closed[edge.to]) {
          continue;
        }
        const tentativeG = gScore[currentId] + edge.cost;
        if (tentativeG < gScore[edge.to]) {
          cameFrom[edge.to] = currentId;
          gScore[edge.to] = tentativeG;
          fScore[edge.to] = tentativeG + heuristic(edge.to);
          openSet.push(edge.to);
        }
      }
    }

    if (!Number.isFinite(bestGoalCost)) {
      return {
        status: 'unreachable',
        reason: 'disconnected',
        points: [],
        distanceMeters: null,
      };
    }

    const points: Array<[number, number, number]> = [];
    pushUniquePoint(points, [startSnap.x, startSnap.y, startSnap.z]);
    if (!useDirectSegment && bestGoalEntryNode >= 0) {
      const nodeTrace: number[] = [];
      let traceId = bestGoalEntryNode;
      while (traceId >= 0) {
        nodeTrace.push(traceId);
        traceId = cameFrom[traceId];
      }
      nodeTrace.reverse();
      for (const nid of nodeTrace) {
        const node = this.nodes[nid];
        pushUniquePoint(points, [node.x, node.y, node.z]);
      }
    }
    pushUniquePoint(points, [goalSnap.x, goalSnap.y, goalSnap.z]);

    if (points.length === 1) {
      return {
        status: 'same_point',
        points,
        distanceMeters: 0,
      };
    }

    return {
      status: 'reached',
      points,
      distanceMeters: computePolylineLength(points),
    };
  }

  /** 返回合法路网折线点序列（不可达时返回空数组，同点时返回单点数组） */
  public computeRoute(
    start: { x: number; y: number; z: number },
    goal: { x: number; y: number; z: number },
    allowStairs: boolean,
    options?: RoadSnapOptions,
  ): Array<[number, number, number]> {
    return this.computeRouteResult(start, goal, allowStairs, options).points;
  }

  private buildNodesFromExplicitConnections(
    roads: RadarRoadSegment[],
    connections: RadarRoadConnection[],
  ): number[][] {
    const roadOffsets = new Map<number, { offset: number; length: number; name: string }>();
    const rawPts: Array<[number, number, number]> = [];
    const rawNames: string[] = [];

    for (const rd of roads) {
      if (roadOffsets.has(rd.id)) {
        throw new Error(`雷达路网存在重复道路 ID: ${rd.id}`);
      }
      roadOffsets.set(rd.id, { offset: rawPts.length, length: rd.pts.length, name: rd.name });
      for (const pt of rd.pts) {
        rawPts.push(pt);
        rawNames.push(rd.name);
      }
    }

    const parent = new Int32Array(rawPts.length);
    for (let i = 0; i < parent.length; i += 1) {
      parent[i] = i;
    }
    const find = (idx: number): number => {
      let root = idx;
      while (parent[root] !== root) {
        root = parent[root];
      }
      let cur = idx;
      while (parent[cur] !== root) {
        const next = parent[cur];
        parent[cur] = root;
        cur = next;
      }
      return root;
    };
    const union = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) {
        parent[rb] = ra;
      }
    };

    for (const [widA, idxA, widB, idxB] of connections) {
      const metaA = roadOffsets.get(widA);
      const metaB = roadOffsets.get(widB);
      if (!metaA || !metaB) {
        throw new Error(`显式道路连接引用了不存在的路段 ID: ${widA}, ${widB}`);
      }
      if (idxA < 0 || idxA >= metaA.length || idxB < 0 || idxB >= metaB.length) {
        throw new Error(`显式道路连接索引越界: (${widA}, ${idxA}) <-> (${widB}, ${idxB})`);
      }
      const vA = metaA.offset + idxA;
      const vB = metaB.offset + idxB;
      const pA = rawPts[vA];
      const pB = rawPts[vB];
      const dh = Math.hypot(pA[0] - pB[0], pA[2] - pB[2]);
      const dv = Math.abs(pA[1] - pB[1]);
      if (dh > EXPLICIT_CONN_MAX_HORIZ_METERS || dv > EXPLICIT_CONN_MAX_VERT_METERS) {
        throw new Error(
          `显式道路连接坐标不一致 (dh=${dh.toFixed(3)}m, dv=${dv.toFixed(3)}m): (${widA}, ${idxA}) <-> (${widB}, ${idxB})`,
        );
      }
      union(vA, vB);
    }

    const rootToNodeId = new Map<number, number>();
    const pointNodeIds: number[][] = [];
    for (const rd of roads) {
      const meta = roadOffsets.get(rd.id);
      if (!meta) {
        continue;
      }
      const ids: number[] = [];
      for (let i = 0; i < meta.length; i += 1) {
        const vIdx = meta.offset + i;
        const root = find(vIdx);
        let nodeId = rootToNodeId.get(root);
        if (nodeId === undefined) {
          nodeId = this.nodes.length;
          const pt = rawPts[root];
          this.nodes.push({
            id: nodeId,
            x: pt[0],
            y: pt[1],
            z: pt[2],
            roadName: rawNames[root],
            hasDrivableEdge: false,
            edges: [],
          });
          rootToNodeId.set(root, nodeId);
        } else if (!this.nodes[nodeId].roadName && rawNames[vIdx]) {
          this.nodes[nodeId].roadName = rawNames[vIdx];
        }
        ids.push(nodeId);
      }
      pointNodeIds.push(ids);
    }

    return pointNodeIds;
  }

  private buildNodesConservatively(roads: RadarRoadSegment[]): number[][] {
    const bucketMap = new Map<string, number[]>();

    const getOrCreateNode = (x: number, y: number, z: number, roadName: string): number => {
      const bx = Math.floor(x);
      const by = Math.floor(y);
      const bz = Math.floor(z);

      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            const list = bucketMap.get(`${bx + dx}_${by + dy}_${bz + dz}`);
            if (!list) {
              continue;
            }
            for (const nid of list) {
              const cand = this.nodes[nid];
              if (
                Math.hypot(cand.x - x, cand.z - z) <= CONSERVATIVE_MERGE_HORIZ_METERS &&
                Math.abs(cand.y - y) <= CONSERVATIVE_MERGE_VERT_METERS
              ) {
                if (!cand.roadName && roadName) {
                  cand.roadName = roadName;
                }
                return nid;
              }
            }
          }
        }
      }

      const newId = this.nodes.length;
      this.nodes.push({
        id: newId,
        x,
        y,
        z,
        roadName,
        hasDrivableEdge: false,
        edges: [],
      });
      const key = `${bx}_${by}_${bz}`;
      const arr = bucketMap.get(key);
      if (arr) {
        arr.push(newId);
      } else {
        bucketMap.set(key, [newId]);
      }
      return newId;
    };

    const pointNodeIds: number[][] = [];
    for (const rd of roads) {
      const ids: number[] = [];
      for (const [px, py, pz] of rd.pts) {
        ids.push(getOrCreateNode(px, py, pz, rd.name));
      }
      pointNodeIds.push(ids);
    }
    return pointNodeIds;
  }
}
