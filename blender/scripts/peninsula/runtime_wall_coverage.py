"""与运行时 RoadRetainingWallBuilder.ts 严格同源的堡坎挡土墙覆盖段镜像计算器"""

import math
from typing import Callable, Sequence

from .fillet_geometry import Point3, dist_point_to_segment_2d, point_near_building
from .road_ribbon_builder import RoadFootprintEntry

_WORLD_LIMIT = 888.0
_CELL_SIZE = 28.0
_DENSE_STEP = 3.5
_WALL_TRIGGER = 1.15
_WALL_SUSTAIN = 0.24
_WALL_MIN_RUN = 5.5

RuntimeWallSeg = tuple[float, float, float, float, float, float, float, float]


def _compute_effective_offsets_blender(
    road_idx: int,
    half_w: float,
    is_bridge: bool,
    pts: Sequence[Point3],
    all_entries: Sequence[RoadFootprintEntry],
) -> tuple[list[float], list[float]]:
    """按 Blender (x, y, z) 坐标严格镜像 RoadRetainingWallBuilder.computeEffectiveRoadEdgeOffsets"""
    n = len(pts)
    left_hw = [half_w] * n
    right_hw = [half_w] * n
    if n < 2:
        return (left_hw, right_hw)

    if is_bridge:
        forks: list[tuple[float, Sequence[Sequence[float]], float, float]] = []
        for o_idx, o_hw, _, o_br, _, _, _, _, o_pts in all_entries:
            if o_idx == road_idx or not o_br or len(o_pts) < 2:
                continue
            for my_end, my_next in ((pts[0], pts[1]), (pts[-1], pts[-2])):
                for o_end, o_next in ((o_pts[0], o_pts[1]), (o_pts[-1], o_pts[-2])):
                    if math.hypot(my_end[0] - o_end[0], my_end[1] - o_end[1]) < 1.8 and abs(my_end[2] - o_end[2]) < 1.2:
                        ax, ay = my_next[0] - my_end[0], my_next[1] - my_end[1]
                        bx, by = o_next[0] - o_end[0], o_next[1] - o_end[1]
                        al, bl = math.hypot(ax, ay), math.hypot(bx, by)
                        if al > 1e-4 and bl > 1e-4 and (ax * bx + ay * by) / (al * bl) > 0.82:
                            forks.append((o_hw, o_pts, my_end[0], my_end[1]))
        if forks:
            for i in range(n):
                cx, cy, cz = pts[i]
                dx = pts[1][0] - pts[0][0] if i == 0 else (pts[-1][0] - pts[-2][0] if i == n - 1 else pts[i + 1][0] - pts[i - 1][0])
                dy = pts[1][1] - pts[0][1] if i == 0 else (pts[-1][1] - pts[-2][1] if i == n - 1 else pts[i + 1][1] - pts[i - 1][1])
                tl = math.hypot(dx, dy)
                if tl < 1e-5:
                    continue
                rx, ry = dy / tl, -dx / tl
                for _, o_pts, fx, fy in forks:
                    if math.hypot(cx - fx, cy - fy) > 34.0:
                        continue
                    best_d, best_ox, best_oy, best_oz = float("inf"), cx, cy, cz
                    for k in range(len(o_pts) - 1):
                        a, b = o_pts[k], o_pts[k + 1]
                        d, t = dist_point_to_segment_2d(cx, cy, a, b)
                        if d < best_d:
                            best_d = d
                            best_ox = a[0] + (b[0] - a[0]) * t
                            best_oy = a[1] + (b[1] - a[1]) * t
                            best_oz = a[2] + (b[2] - a[2]) * t
                    dz_h = cz - best_oz
                    if dz_h < -0.05 or dz_h >= 4.0:
                        continue
                    to_x, to_y = best_ox - cx, best_oy - cy
                    if abs(dz_h) <= 0.02 and math.hypot(cx - fx, cy - fy) <= 3.5:
                        p_idx = min(n - 1, 2) if i < 2 else max(0, n - 3)
                        px, py, pz = pts[p_idx]
                        p_best, p_ox, p_oy, p_oz = float("inf"), px, py, pz
                        for k in range(len(o_pts) - 1):
                            a, b = o_pts[k], o_pts[k + 1]
                            d, t = dist_point_to_segment_2d(px, py, a, b)
                            if d < p_best:
                                p_best = d
                                p_ox = a[0] + (b[0] - a[0]) * t
                                p_oy = a[1] + (b[1] - a[1]) * t
                                p_oz = a[2] + (b[2] - a[2]) * t
                        if pz <= p_oz + 0.02:
                            continue
                        to_x, to_y = p_ox - px, p_oy - py
                    elif dz_h <= 0.02:
                        continue
                    side_dot = to_x * rx + to_y * ry
                    if abs(side_dot) <= 0.05:
                        continue
                    safe = max(1.25, min(half_w, best_d - 1.65))
                    if side_dot > 0.0:
                        right_hw[i] = min(right_hw[i], safe)
                    else:
                        left_hw[i] = min(left_hw[i], safe)
        return (left_hw, right_hw)

    cum_s = [0.0] * n
    for i in range(1, n):
        cum_s[i] = cum_s[i - 1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
    total_len = cum_s[-1]

    min_x = min(p[0] for p in pts)
    max_x = max(p[0] for p in pts)
    min_y = min(p[1] for p in pts)
    max_y = max(p[1] for p in pts)
    search_pad = half_w + 14.0
    nearby: list[tuple[float, bool, Sequence[Sequence[float]]]] = []
    for o_idx, o_hw, _, o_br, _, _, _, _, o_pts in all_entries:
        if o_idx == road_idx or len(o_pts) < 2:
            continue
        if any(
            min_x - search_pad - o_hw <= p[0] <= max_x + search_pad + o_hw
            and min_y - search_pad - o_hw <= p[1] <= max_y + search_pad + o_hw
            for p in o_pts
        ):
            nearby.append((o_hw, o_br, o_pts))

    def find_conn_hw(ep: Point3) -> float | None:
        best: float | None = None
        for o_hw, _, o_pts in nearby:
            for cand in (o_pts[0], o_pts[-1]):
                if math.hypot(ep[0] - cand[0], ep[1] - cand[1]) < 1.8 and abs(ep[2] - cand[2]) < 1.2:
                    if best is None or o_hw < best:
                        best = o_hw
        return best

    start_hw = find_conn_hw(pts[0])
    end_hw = find_conn_hw(pts[-1])
    has_start = start_hw is not None and start_hw < half_w - 0.45
    has_end = end_hw is not None and end_hw < half_w - 0.45
    taper_span = min(38.0, total_len * 0.45)

    def trim_side(cx: float, cy: float, cz: float, cur_s: float, ux: float, uy: float, dir_x: float, dir_y: float, base_hw: float) -> float:
        eff = base_hw
        for o_hw, o_br, o_pts in nearby:
            for k in range(len(o_pts) - 1):
                a, b = o_pts[k], o_pts[k + 1]
                vx, vy = b[0] - a[0], b[1] - a[1]
                l2 = vx * vx + vy * vy
                if l2 < 1e-6:
                    continue
                t = max(0.0, min(1.0, ((cx - a[0]) * vx + (cy - a[1]) * vy) / l2))
                ox, oy = a[0] + vx * t, a[1] + vy * t
                oz = a[2] + (b[2] - a[2]) * t
                to_x, to_y = ox - cx, oy - cy
                if to_x * dir_x + to_y * dir_y <= 0.2:
                    continue
                c_dist = math.hypot(to_x, to_y)
                dz = cz - oz
                if 0.35 < dz < 8.5 and c_dist < eff + o_hw - 0.1:
                    eff = min(eff, max(1.65, c_dist - o_hw - 0.28))
                elif not o_br and 0.35 < -dz < 3.6:
                    ol = math.sqrt(l2)
                    if abs(ux * (vx / ol) + uy * (vy / ol)) > 0.78:
                        upper_eff = max(1.65, min(o_hw, c_dist - base_hw - 0.28))
                        if c_dist < eff + upper_eff + 0.34:
                            eff = min(eff, max(1.65, c_dist - upper_eff - 0.34))
        for k in range(n - 1):
            if abs(0.5 * (cum_s[k] + cum_s[k + 1]) - cur_s) < 24.0:
                continue
            a, b = pts[k], pts[k + 1]
            vx, vy = b[0] - a[0], b[1] - a[1]
            l2 = vx * vx + vy * vy
            if l2 < 1e-6:
                continue
            t = max(0.0, min(1.0, ((cx - a[0]) * vx + (cy - a[1]) * vy) / l2))
            ox, oy = a[0] + vx * t, a[1] + vy * t
            oz = a[2] + (b[2] - a[2]) * t
            to_x, to_y = ox - cx, oy - cy
            if to_x * dir_x + to_y * dir_y <= 0.2:
                continue
            c_dist = math.hypot(to_x, to_y)
            dz = cz - oz
            if 0.35 < dz < 8.5 and c_dist < eff + half_w - 0.1:
                eff = min(eff, max(1.65, c_dist - half_w - 0.28))
            elif 0.35 < -dz < 3.6:
                ol = math.sqrt(l2)
                if abs(ux * (vx / ol) + uy * (vy / ol)) > 0.78:
                    upper_eff = max(1.65, min(half_w, c_dist - base_hw - 0.28))
                    if c_dist < eff + upper_eff + 0.34:
                        eff = min(eff, max(1.65, c_dist - upper_eff - 0.34))
        return eff

    for i in range(n):
        local_hw = half_w
        if total_len > 4.0:
            if has_start and start_hw is not None and cum_s[i] < taper_span:
                u = cum_s[i] / taper_span
                local_hw = min(local_hw, start_hw + (half_w - start_hw) * (u * u * (3.0 - 2.0 * u)))
            rem = total_len - cum_s[i]
            if has_end and end_hw is not None and rem < taper_span:
                u = rem / taper_span
                local_hw = min(local_hw, end_hw + (half_w - end_hw) * (u * u * (3.0 - 2.0 * u)))
        dx = pts[1][0] - pts[0][0] if i == 0 else (pts[-1][0] - pts[-2][0] if i == n - 1 else pts[i + 1][0] - pts[i - 1][0])
        dy = pts[1][1] - pts[0][1] if i == 0 else (pts[-1][1] - pts[-2][1] if i == n - 1 else pts[i + 1][1] - pts[i - 1][1])
        tl = math.hypot(dx, dy) or 1.0
        ux, uy = dx / tl, dy / tl
        rx, ry = uy, -ux
        right_hw[i] = trim_side(pts[i][0], pts[i][1], pts[i][2], cum_s[i], ux, uy, rx, ry, local_hw)
        left_hw[i] = trim_side(pts[i][0], pts[i][1], pts[i][2], cum_s[i], ux, uy, -rx, -ry, local_hw)
    return (left_hw, right_hw)


def _compute_miter_edge_blender(
    pts: Sequence[Point3],
    side: int,
    hws: Sequence[float],
    delta: float,
) -> list[Point3]:
    """按 RoadRetainingWallBuilder.computeMiterOffsets 在 Blender 平面计算边线（side=1 右 / -1 左）"""
    n = len(pts)
    out: list[Point3] = []
    for i in range(n):
        if i == 0:
            dx, dy = pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]
            ln = math.hypot(dx, dy) or 1.0
            nx, ny = (dy / ln) * side, (-dx / ln) * side
        elif i == n - 1:
            dx, dy = pts[-1][0] - pts[-2][0], pts[-1][1] - pts[-2][1]
            ln = math.hypot(dx, dy) or 1.0
            nx, ny = (dy / ln) * side, (-dx / ln) * side
        else:
            dx0, dy0 = pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]
            l0 = math.hypot(dx0, dy0) or 1.0
            n0x, n0y = (dy0 / l0) * side, (-dx0 / l0) * side
            dx1, dy1 = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
            l1 = math.hypot(dx1, dy1) or 1.0
            n1x, n1y = (dy1 / l1) * side, (-dx1 / l1) * side
            bx, by = n0x + n1x, n0y + n1y
            bl = math.hypot(bx, by)
            if bl < 1e-4:
                nx, ny = n1x, n1y
            else:
                mx, my = bx / bl, by / bl
                cos_half = max(0.55, mx * n1x + my * n1y)
                scale = min(1.18, 1.0 / cos_half)
                nx, ny = mx * scale, my * scale
        dist = hws[i] + delta
        out.append((pts[i][0] + nx * dist, pts[i][1] + ny * dist, pts[i][2]))
    return out


def build_runtime_wall_buckets(
    road_index: Sequence[RoadFootprintEntry],
    road_names_by_idx: dict[int, str],
    connected_ends_map: dict[int, list[tuple[int, float, float]]],
    buildings: Sequence[dict],
    sample_terrain_min_z: Callable[[float, float], float],
    sample_terrain_col_z: Callable[[float, float], float],
    water_z: float,
    bucket_cell: float = 12.0,
) -> dict[tuple[int, int], list[RuntimeWallSeg]]:
    """构建运行时砂岩挡土墙将生成的全部世界空间线段桶，供全城裙墙精确避让避免叠墙与穿面"""
    dense_map: dict[int, list[Point3]] = {}
    eff_map: dict[int, tuple[list[float], list[float]]] = {}
    road_buckets: dict[tuple[int, int], list[tuple[int, float, float, float, float, float, float, float]]] = {}

    for r_idx, hw, _, is_bridge, _, _, _, _, raw_pts in road_index:
        dense: list[Point3] = []
        for i in range(len(raw_pts) - 1):
            a, b = raw_pts[i], raw_pts[i + 1]
            steps = max(1, int(math.ceil(math.hypot(b[0] - a[0], b[1] - a[1]) / _DENSE_STEP)))
            for s in range(steps):
                f = s / steps
                dense.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f))
        dense.append((raw_pts[-1][0], raw_pts[-1][1], raw_pts[-1][2]))
        dense_map[r_idx] = dense
        l_hw, r_hw = _compute_effective_offsets_blender(r_idx, hw, is_bridge, dense, road_index)
        eff_map[r_idx] = (l_hw, r_hw)
        for i in range(len(dense) - 1):
            a, b = dense[i], dense[i + 1]
            seg_hw = max(l_hw[i], r_hw[i], l_hw[i + 1], r_hw[i + 1])
            item = (r_idx, a[0], a[1], a[2], b[0], b[1], b[2], seg_hw)
            cx0 = int(math.floor((min(a[0], b[0]) - seg_hw - 2.0) / _CELL_SIZE))
            cx1 = int(math.floor((max(a[0], b[0]) + seg_hw + 2.0) / _CELL_SIZE))
            cy0 = int(math.floor((min(a[1], b[1]) - seg_hw - 2.0) / _CELL_SIZE))
            cy1 = int(math.floor((max(a[1], b[1]) + seg_hw + 2.0) / _CELL_SIZE))
            for cx in range(cx0, cx1 + 1):
                for cy in range(cy0, cy1 + 1):
                    road_buckets.setdefault((cx, cy), []).append(item)

    def deepest_ground(px: float, py: float) -> float:
        return min(sample_terrain_col_z(px, py), sample_terrain_min_z(px, py))

    def blocks_other_road(
        self_idx: int,
        px: float,
        py: float,
        top_z: float,
        bot_z: float,
        conn_ends: Sequence[tuple[int, float, float]],
    ) -> bool:
        lst = road_buckets.get((int(math.floor(px / _CELL_SIZE)), int(math.floor(py / _CELL_SIZE))))
        if not lst:
            return False
        for o_idx, ax, ay, az, bx, by, bz, o_hw in lst:
            if o_idx == self_idx:
                continue
            if conn_ends and any(ce_id == o_idx and math.hypot(px - ce_x, py - ce_y) < 7.5 for ce_id, ce_x, ce_y in conn_ends):
                continue
            d, t = dist_point_to_segment_2d(px, py, (ax, ay), (bx, by))
            oz = az + (bz - az) * t
            if oz < bot_z - 1.2 or oz > top_z + 2.8:
                continue
            lim = max(0.5, o_hw - 0.15) if oz < top_z - 1.8 else max(0.5, o_hw - 0.45)
            if d < lim:
                return True
        return False

    wall_buckets: dict[tuple[int, int], list[RuntimeWallSeg]] = {}
    for r_idx, _, _, is_bridge, _, _, _, _, _ in road_index:
        if is_bridge or "隧道" in road_names_by_idx.get(r_idx, ""):
            continue
        dense = dense_map[r_idx]
        l_hw, r_hw = eff_map[r_idx]
        conn_ends = connected_ends_map.get(r_idx, ())
        xs = [p[0] for p in dense]
        ys = [p[1] for p in dense]
        min_x, max_x = min(xs) - 8.0, max(xs) + 8.0
        min_y, max_y = min(ys) - 8.0, max(ys) + 8.0
        local_bldgs = [
            b for b in buildings
            if any(min_x <= bp[0] <= max_x and min_y <= bp[1] <= max_y for bp in b["footprint"])
        ]

        for side in (-1, 1):
            side_hw = r_hw if side == 1 else l_hw
            top_edge = _compute_miter_edge_blender(dense, side, side_hw, -0.08)
            toe_edge = _compute_miter_edge_blender(dense, side, side_hw, 0.85)
            n_segs = len(dense) - 1
            bot_z = [
                min(top_edge[i][2] - 0.6, min(deepest_ground(top_edge[i][0], top_edge[i][1]), deepest_ground(toe_edge[i][0], toe_edge[i][1])) - 2.4)
                for i in range(len(dense))
            ]
            drops = [0.0] * n_segs
            safe = [False] * n_segs
            active = [False] * n_segs
            for i in range(n_segs):
                a, b = top_edge[i], top_edge[i + 1]
                if abs(a[0]) > _WORLD_LIMIT or abs(a[1]) > _WORLD_LIMIT or abs(b[0]) > _WORLD_LIMIT or abs(b[1]) > _WORLD_LIMIT:
                    continue
                if max(a[2], b[2]) <= water_z + 0.5:
                    continue
                da = a[2] - min(deepest_ground(a[0], a[1]), deepest_ground(toe_edge[i][0], toe_edge[i][1]))
                db = b[2] - min(deepest_ground(b[0], b[1]), deepest_ground(toe_edge[i + 1][0], toe_edge[i + 1][1]))
                drops[i] = max(da, db)
                blocked = False
                for frac in (0.0, 0.25, 0.5, 0.75, 1.0):
                    sx = a[0] + (b[0] - a[0]) * frac
                    sy = a[1] + (b[1] - a[1]) * frac
                    sz = a[2] + (b[2] - a[2]) * frac
                    bz = bot_z[i] + (bot_z[i + 1] - bot_z[i]) * frac
                    if blocks_other_road(r_idx, sx, sy, sz, bz, conn_ends) or point_near_building(sx, sy, local_bldgs, margin=0.06):
                        blocked = True
                        break
                if not blocked:
                    safe[i] = True
                    if drops[i] >= _WALL_TRIGGER:
                        active[i] = True
            for i in range(1, n_segs):
                if not active[i] and active[i - 1] and safe[i] and drops[i] >= _WALL_SUSTAIN:
                    active[i] = True
            for i in range(n_segs - 2, -1, -1):
                if not active[i] and active[i + 1] and safe[i] and drops[i] >= _WALL_SUSTAIN:
                    active[i] = True
            for i in range(1, n_segs - 1):
                if not active[i] and active[i - 1] and active[i + 1] and safe[i]:
                    active[i] = True
            run_start = -1
            for i in range(n_segs + 1):
                if i < n_segs and active[i]:
                    if run_start < 0:
                        run_start = i
                elif run_start >= 0:
                    run_len = sum(math.hypot(top_edge[k + 1][0] - top_edge[k][0], top_edge[k + 1][1] - top_edge[k][1]) for k in range(run_start, i))
                    if run_len < _WALL_MIN_RUN:
                        for k in range(run_start, i):
                            active[k] = False
                    run_start = -1

            for i in range(n_segs):
                if not active[i]:
                    continue
                a, b = top_edge[i], top_edge[i + 1]
                sl = math.hypot(b[0] - a[0], b[1] - a[1])
                if sl < 0.4:
                    continue
                ox = (b[1] - a[1]) / sl * side
                oy = -(b[0] - a[0]) / sl * side
                seg: RuntimeWallSeg = (a[0], a[1], a[2], b[0], b[1], b[2], ox, oy)
                gx0 = int(math.floor((min(a[0], b[0]) - 1.2) / bucket_cell))
                gx1 = int(math.floor((max(a[0], b[0]) + 1.2) / bucket_cell))
                gy0 = int(math.floor((min(a[1], b[1]) - 1.2) / bucket_cell))
                gy1 = int(math.floor((max(a[1], b[1]) + 1.2) / bucket_cell))
                for gx in range(gx0, gx1 + 1):
                    for gy in range(gy0, gy1 + 1):
                        wall_buckets.setdefault((gx, gy), []).append(seg)
    return wall_buckets
