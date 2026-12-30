import type { RadarRoadSegment, RadarRoadTier } from '@/engine/minimap/RadarTypes';

interface GraphEdge {
  to: number;
  cost: number;
  tier: RadarRoadTier;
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

/**
 * 面向重庆立体高架与山城步道的 3D 分层路网 A* 导航器
 * 采用水平 + 垂直三维空间桶聚类节点，防止跨江大桥高架误连桥下滨江路，并支持步行梯坎与驾车路网自动分流
 */
export class RoadGraphNavigator {
  private readonly nodes: GraphNode[] = [];

  constructor(roads: RadarRoadSegment[]) {
    const bucketMap = new Map<string, number[]>();

    const getOrCreateNode = (x: number, y: number, z: number, roadName: string): number => {
      const bx = Math.floor(x / 5.5);
      const by = Math.floor(y / 4.5);
      const bz = Math.floor(z / 5.5);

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
                Math.hypot(cand.x - x, cand.z - z) <= 5.2 &&
                Math.abs(cand.y - y) <= 4.2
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

    for (const rd of roads) {
      const pts = rd.pts;
      let prevId = -1;
      for (let i = 0; i < pts.length; i += 1) {
        const [px, py, pz] = pts[i];
        const curId = getOrCreateNode(px, py, pz, rd.name);
        if (rd.tier <= 2) {
          this.nodes[curId].hasDrivableEdge = true;
        }
        if (prevId >= 0 && prevId !== curId) {
          const prevNode = this.nodes[prevId];
          const curNode = this.nodes[curId];
          const dist3d = Math.hypot(
            curNode.x - prevNode.x,
            curNode.y - prevNode.y,
            curNode.z - prevNode.z,
          );
          const weightFactor = rd.tier === 0 ? 0.88 : rd.tier === 1 ? 0.96 : rd.tier === 3 ? 1.15 : 1.05;
          const cost = dist3d * weightFactor;
          prevNode.edges.push({ to: curId, cost, tier: rd.tier });
          curNode.edges.push({ to: prevId, cost, tier: rd.tier });
        }
        prevId = curId;
      }
    }
  }

  /** 查找距离给定空间坐标最近的可通行路网节点 */
  public snapToNearestNode(
    wx: number,
    wy: number | null,
    wz: number,
    requireDrivable: boolean,
  ): { x: number; y: number; z: number; roadName: string; nodeId: number } | null {
    let bestNode: GraphNode | null = null;
    let bestScore = Infinity;

    for (const node of this.nodes) {
      if (requireDrivable && !node.hasDrivableEdge) {
        continue;
      }
      const dPlanar = Math.hypot(node.x - wx, node.z - wz);
      const dVert = wy === null ? 0 : Math.abs(node.y - wy) * 2.2;
      const score = dPlanar + dVert;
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

  /** 查找距离当前位置最近的可行驶道路中心点与道路前进切向角，供车辆脱困复位与竞速发车对齐 */
  public findNearestRoadPose(
    wx: number,
    wy: number | null,
    wz: number,
    requireDrivable = true,
    minEscapeDistMeters = 0,
  ): { x: number; y: number; z: number; yaw: number; roadName: string; tier: number } | null {
    let bestNode: GraphNode | null = null;
    let bestScore = Infinity;

    for (const node of this.nodes) {
      if (requireDrivable && !node.hasDrivableEdge) {
        continue;
      }
      const dPlanar = Math.hypot(node.x - wx, node.z - wz);
      if (minEscapeDistMeters > 0 && dPlanar < minEscapeDistMeters) {
        continue;
      }
      const hasMainEdge = node.edges.some((e) => e.tier <= 1);
      const arterialBonus = minEscapeDistMeters > 0 && hasMainEdge ? 0 : minEscapeDistMeters > 0 ? 10 : 0;
      const dVert = wy === null ? 0 : Math.abs(node.y - wy) * 2.2;
      const score = dPlanar + dVert + arterialBonus;
      if (score < bestScore) {
        bestScore = score;
        bestNode = node;
      }
    }

    const snap = bestNode
      ? {
          x: bestNode.x,
          y: bestNode.y,
          z: bestNode.z,
          roadName: bestNode.roadName,
          nodeId: bestNode.id,
        }
      : this.snapToNearestNode(wx, wy, wz, requireDrivable);
    if (!snap) {
      return null;
    }
    const node = this.nodes[snap.nodeId];
    let bestDirX = 0;
    let bestDirZ = 1;
    let bestLenSq = 0;
    let bestTier = 2;
    for (const edge of node.edges) {
      if (requireDrivable && edge.tier === 3) {
        continue;
      }
      const next = this.nodes[edge.to];
      const dx = next.x - node.x;
      const dz = next.z - node.z;
      const lenSq = dx * dx + dz * dz;
      if (lenSq > bestLenSq) {
        bestLenSq = lenSq;
        bestDirX = dx;
        bestDirZ = dz;
        bestTier = edge.tier;
      }
    }
    const yaw = bestLenSq > 1e-4 ? Math.atan2(bestDirX, bestDirZ) : 0;
    return {
      x: snap.x,
      y: snap.y,
      z: snap.z,
      yaw,
      roadName: snap.roadName,
      tier: bestTier,
    };
  }

  /** 计算从起点到目标点的三维分层最短战术路径折线（驾车时自动规避山城石阶梯坎） */
  public computeRoute(
    start: { x: number; y: number; z: number },
    goal: { x: number; y: number; z: number },
    allowStairs: boolean,
  ): Array<[number, number, number]> {
    const startSnap = this.snapToNearestNode(start.x, start.y, start.z, !allowStairs);
    const goalSnap = this.snapToNearestNode(goal.x, goal.y, goal.z, !allowStairs);
    if (!startSnap || !goalSnap) {
      return [
        [start.x, start.y, start.z],
        [goal.x, goal.y, goal.z],
      ];
    }

    const startId = startSnap.nodeId;
    const goalId = goalSnap.nodeId;
    if (startId === goalId) {
      return [
        [start.x, start.y, start.z],
        [goal.x, goal.y, goal.z],
      ];
    }

    const total = this.nodes.length;
    const gScore = new Float32Array(total).fill(Infinity);
    const fScore = new Float32Array(total).fill(Infinity);
    const cameFrom = new Int32Array(total).fill(-1);
    const closed = new Uint8Array(total);

    const goalNode = this.nodes[goalId];
    const heuristic = (nid: number): number => {
      const n = this.nodes[nid];
      return Math.hypot(n.x - goalNode.x, n.y - goalNode.y, n.z - goalNode.z) * 0.85;
    };

    gScore[startId] = 0;
    fScore[startId] = heuristic(startId);
    const openSet: number[] = [startId];

    let closestReachedId = startId;
    let closestReachedH = fScore[startId];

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

      const currentId = openSet[bestIdx];
      openSet[bestIdx] = openSet[openSet.length - 1];
      openSet.pop();

      if (currentId === goalId) {
        closestReachedId = goalId;
        break;
      }
      if (closed[currentId]) {
        continue;
      }
      closed[currentId] = 1;

      const curH = heuristic(currentId);
      if (curH < closestReachedH) {
        closestReachedH = curH;
        closestReachedId = currentId;
      }

      const curNode = this.nodes[currentId];
      for (const edge of curNode.edges) {
        if (!allowStairs && edge.tier === 3) {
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

    const path: Array<[number, number, number]> = [];
    let traceId = closestReachedId;
    while (traceId >= 0) {
      const n = this.nodes[traceId];
      path.push([n.x, n.y, n.z]);
      if (traceId === startId) {
        break;
      }
      traceId = cameFrom[traceId];
    }
    path.reverse();

    path.unshift([start.x, start.y, start.z]);
    path.push([goal.x, goal.y, goal.z]);
    return path;
  }
}
