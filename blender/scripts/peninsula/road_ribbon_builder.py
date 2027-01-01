"""渝中半岛道路丝带轮廓计算、同层浅角/斜交压平、桥梁桥台护墙、桥墩与隧道洞门几何构建器"""

from dataclasses import dataclass
import math
from typing import Callable, Sequence
import bmesh
from mathutils import Vector

from .cross_level_ramp import (
    CrossLevelRampSpan,
    apply_cross_level_ramp_centerline,
    detect_cross_level_ramp_spans,
    evaluate_ramp_span_height,
    smooth_ribbon_edge_elevations,
)
from .road_merge_blending import (
    BridgeForkPair,
    Point3,
    RoadFootprintEntry,
    SurfaceMergePair,
    apply_bridge_fork_centerline_transition,
    apply_surface_merge_centerline_alignment,
    clean_consecutive_points,
    compute_polyline_tangents_2d,
    project_point_to_polyline,
    project_point_to_road_plane,
    smooth_short_link_profile,
    subdivide_polyline_3d,
    unit_vec2,
)


@dataclass
class RibbonProfile:
    """道路丝带经分段、收窄与路口压平后的三维中心线与左右路缘顶点轮廓"""

    center: list[Point3]
    left: list[Point3]
    right: list[Point3]
    cum_s: list[float]
    start_meets_surface: bool
    end_meets_surface: bool
    ramp_spans: tuple[CrossLevelRampSpan, ...] = ()


def build_road_footprint_index(roads: list[dict]) -> list[RoadFootprintEntry]:
    """预构建全城非梯坎道路的 2D 包围盒、桥梁标记与折线索引，供护栏、桥墩与路口平顺过渡避让"""
    index: list[RoadFootprintEntry] = []
    for idx, rd in enumerate(roads):
        if rd["kind"] == "steps":
            continue
        pts = clean_consecutive_points(rd["points"])
        if len(pts) < 2:
            continue
        half_w = float(rd["width"]) * 0.5
        is_link = rd["kind"].endswith("_link")
        is_bridge = bool(rd.get("bridge", False))
        pad = half_w + (1.45 if is_link else 0.0)
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        index.append((idx, half_w, is_link, is_bridge, min(xs) - pad, max(xs) + pad, min(ys) - pad, max(ys) + pad, pts))
    return index


def build_same_layer_road_connections(
    road_index: list[RoadFootprintEntry],
) -> dict[tuple[int, int], list[tuple[float, float]]]:
    """预索引同层共享端点、交接点或精确内部交点的道路对（含桥路平接端），供浅角并道与坡路接缝平滑压平而不影响平行错层双幅路"""
    connections: dict[tuple[int, int], list[tuple[float, float]]] = {}
    for a_idx, _, _, _, _, _, _, _, a_pts in road_index:
        for ep in (a_pts[0], a_pts[-1]):
            ex, ey, ez = ep[0], ep[1], ep[2]
            for b_idx, _, _, _, min_x, max_x, min_y, max_y, b_pts in road_index:
                if b_idx == a_idx:
                    continue
                if ex < min_x - 1.8 or ex > max_x + 1.8 or ey < min_y - 1.8 or ey > max_y + 1.8:
                    continue
                for k in range(len(b_pts) - 1):
                    p0, p1 = b_pts[k], b_pts[k + 1]
                    vx, vy = p1[0] - p0[0], p1[1] - p0[1]
                    lsq = vx * vx + vy * vy
                    t = 0.0 if lsq < 1e-6 else max(0.0, min(1.0, ((ex - p0[0]) * vx + (ey - p0[1]) * vy) / lsq))
                    if math.hypot(ex - (p0[0] + vx * t), ey - (p0[1] + vy * t)) < 1.8:
                        bz = p0[2] + (p1[2] - p0[2]) * t
                        if abs(ez - bz) < 0.85:
                            key = (a_idx, b_idx) if a_idx < b_idx else (b_idx, a_idx)
                            pts_list = connections.setdefault(key, [])
                            if not any(math.hypot(ex - cx, ey - cy) < 1.0 for cx, cy in pts_list):
                                pts_list.append((ex, ey))
                            break
    # 补充地面道路内部共享精确顶点的同层平交对（如白象街/解放东路跨接交点）
    vert_buckets: dict[tuple[int, int, int], list[tuple[int, float, float, float]]] = {}
    for a_idx, _, _, a_br, _, _, _, _, a_pts in road_index:
        if a_br:
            continue
        for p in a_pts[1:-1]:
            bkey = (int(round(p[0] * 4.0)), int(round(p[1] * 4.0)), int(round(p[2] * 4.0)))
            vert_buckets.setdefault(bkey, []).append((a_idx, p[0], p[1], p[2]))
    for members in vert_buckets.values():
        if len(members) < 2:
            continue
        for i in range(len(members)):
            a_idx, ax, ay, az = members[i]
            for j in range(i + 1, len(members)):
                b_idx, bx, by, bz = members[j]
                if a_idx == b_idx:
                    continue
                if math.hypot(ax - bx, ay - by) < 0.25 and abs(az - bz) < 0.25:
                    key = (a_idx, b_idx) if a_idx < b_idx else (b_idx, a_idx)
                    pts_list = connections.setdefault(key, [])
                    mx, my = 0.5 * (ax + bx), 0.5 * (ay + by)
                    if not any(math.hypot(mx - cx, my - cy) < 1.0 for cx, cy in pts_list):
                        pts_list.append((mx, my))
    return connections


def build_continuation_road_pairs(
    road_index: list[RoadFootprintEntry],
) -> set[tuple[int, int]]:
    """识别首尾顺接的同层连续道路对（出射方向夹角 > 120°），防止陡坡拐弯处误判为错层双幅并互相削窄"""
    pairs: set[tuple[int, int]] = set()
    n = len(road_index)
    for i in range(n):
        a_idx, _, _, a_br, _, _, _, _, a_pts = road_index[i]
        if a_br or len(a_pts) < 2:
            continue
        for a_start in (True, False):
            ea = a_pts[0] if a_start else a_pts[-1]
            pa = a_pts[1] if a_start else a_pts[-2]
            dax, day = pa[0] - ea[0], pa[1] - ea[1]
            la = math.hypot(dax, day)
            if la < 1e-4:
                continue
            for j in range(i + 1, n):
                b_idx, _, _, b_br, _, _, _, _, b_pts = road_index[j]
                if b_br or len(b_pts) < 2:
                    continue
                for b_start in (True, False):
                    eb = b_pts[0] if b_start else b_pts[-1]
                    if math.hypot(ea[0] - eb[0], ea[1] - eb[1]) >= 1.8 or abs(ea[2] - eb[2]) >= 0.85:
                        continue
                    pb = b_pts[1] if b_start else b_pts[-2]
                    dbx, dby = pb[0] - eb[0], pb[1] - eb[1]
                    lb = math.hypot(dbx, dby)
                    if lb < 1e-4:
                        continue
                    if (dax * dbx + day * dby) / (la * lb) < -0.5:
                        pairs.add((a_idx, b_idx) if a_idx < b_idx else (b_idx, a_idx))
    return pairs


def point_in_other_road_deck(
    cur_idx: int,
    px: float,
    py: float,
    pz: float,
    road_index: list[RoadFootprintEntry],
) -> bool:
    """判断桥梁防撞护栏采样点是否侵入另一条同层机动/步行车道，对匝道汇入/分流口自动放宽开口宽度"""
    for o_idx, o_half_w, o_is_link, _, min_x, max_x, min_y, max_y, o_pts in road_index:
        if o_idx == cur_idx:
            continue
        if px < min_x or px > max_x or py < min_y or py > max_y:
            continue
        thresh = (o_half_w + 1.40) if o_is_link else max(0.5, o_half_w - 0.05)
        thresh_sq = thresh * thresh
        for k in range(len(o_pts) - 1):
            a, b = o_pts[k], o_pts[k + 1]
            vx, vy = b[0] - a[0], b[1] - a[1]
            lsq = vx * vx + vy * vy
            if lsq < 1e-6:
                continue
            u_raw = ((px - a[0]) * vx + (py - a[1]) * vy) / lsq
            if u_raw < 0.0 or u_raw > 1.0:
                continue
            dx = px - (a[0] + vx * u_raw)
            dy = py - (a[1] + vy * u_raw)
            if dx * dx + dy * dy < thresh_sq:
                oz = a[2] + (b[2] - a[2]) * u_raw
                if abs(pz - oz) < 2.2:
                    return True
    return False


def volume_intrudes_other_road(
    cur_idx: int,
    px: float,
    py: float,
    z_bot: float,
    z_top: float,
    road_index: list[RoadFootprintEntry] | None,
    *,
    extra_pad: float = 0.25,
    headroom: float = 4.2,
    exclude_near_end: tuple[float, float, float] | None = None,
) -> bool:
    """判断竖向混凝土结构 [z_bot, z_top] 是否侵入其他道路同层车道或下穿道路净空（默认保留 4.2m 通行净高）"""
    if road_index is None or cur_idx < 0:
        return False
    for o_idx, o_half_w, _, _, min_x, max_x, min_y, max_y, o_pts in road_index:
        if o_idx == cur_idx:
            continue
        if px < min_x - extra_pad or px > max_x + extra_pad or py < min_y - extra_pad or py > max_y + extra_pad:
            continue
        if exclude_near_end is not None:
            ex, ey, ez = exclude_near_end
            if any(
                math.hypot(ep[0] - ex, ep[1] - ey) < 2.2 and abs(ep[2] - ez) < 1.2
                for ep in (o_pts[0], o_pts[-1])
            ) and math.hypot(px - ex, py - ey) < 4.5:
                continue
        lim = o_half_w + extra_pad
        lim_sq = lim * lim
        for k in range(len(o_pts) - 1):
            a, b = o_pts[k], o_pts[k + 1]
            vx, vy = b[0] - a[0], b[1] - a[1]
            lsq = vx * vx + vy * vy
            t = 0.0 if lsq < 1e-6 else max(0.0, min(1.0, ((px - a[0]) * vx + (py - a[1]) * vy) / lsq))
            dx = px - (a[0] + vx * t)
            dy = py - (a[1] + vy * t)
            if dx * dx + dy * dy < lim_sq:
                oz = a[2] + (b[2] - a[2]) * t
                if z_bot - headroom <= oz <= z_top + 0.45:
                    return True
    return False


def add_octagonal_pier(bm: bmesh.types.BMesh, cx: float, cy: float, z_bot: float, z_top: float, radius: float) -> None:
    """生成纤细八角截面混凝土高架桥墩"""
    if z_top - z_bot < 1.2:
        return
    sides = 8
    vb = []
    vt = []
    for k in range(sides):
        ang = (k + 0.5) * (2.0 * math.pi / sides)
        px = cx + math.cos(ang) * radius
        py = cy + math.sin(ang) * radius
        vb.append(bm.verts.new((px, py, z_bot)))
        vt.append(bm.verts.new((px, py, z_top)))
    for k in range(sides):
        nk = (k + 1) % sides
        bm.faces.new((vb[k], vb[nk], vt[nk], vt[k]))
    bm.faces.new(vt)


def append_tunnel_portal(
    bm_portal: bmesh.types.BMesh,
    bm_dark: bmesh.types.BMesh,
    bm_col: bmesh.types.BMesh,
    end_pt: list[float],
    inward_dir: tuple[float, float],
    width: float,
    ground_z: float,
    road_idx: int = -1,
    road_index: list[RoadFootprintEntry] | None = None,
) -> None:
    """在真实隧道口高架断头处构建重庆混凝土拱形隧道洞门、暗邃洞室背板、防坠封门及避让下穿车道的落地桥台"""
    tx, ty = unit_vec2(inward_dir[0], inward_dir[1], f"隧道洞门朝向(road_idx={road_idx})")
    ox, oy = -tx, -ty
    nx, ny = -ty, tx

    px, py, pz = end_pt[0], end_pt[1], end_pt[2]
    half_w = width * 0.5 + 0.55
    wall_t = 0.85
    portal_h = 5.4
    depth = 3.8

    def add_local_box(target_bm: bmesh.types.BMesh, u0: float, u1: float, v0: float, v1: float, z0: float, z1: float) -> None:
        corners = [
            (u0, v0, z0), (u1, v0, z0), (u1, v1, z0), (u0, v1, z0),
            (u0, v0, z1), (u1, v0, z1), (u1, v1, z1), (u0, v1, z1),
        ]
        vs = [
            target_bm.verts.new((px + nx * u + ox * v, py + ny * u + oy * v, pz + z))
            for u, v, z in corners
        ]
        quads = (
            (0, 3, 2, 1), (4, 5, 6, 7),
            (0, 1, 5, 4), (2, 3, 7, 6),
            (1, 2, 6, 5), (3, 0, 4, 7),
        )
        for q in quads:
            target_bm.faces.new((vs[q[0]], vs[q[1]], vs[q[2]], vs[q[3]]))

    add_local_box(bm_portal, -half_w - wall_t, -half_w, -0.3, depth, -1.2, portal_h)
    add_local_box(bm_portal, half_w, half_w + wall_t, -0.3, depth, -1.2, portal_h)
    add_local_box(bm_portal, -half_w - wall_t - 0.35, half_w + wall_t + 0.35, -0.45, depth + 0.25, portal_h - 1.15, portal_h + 0.65)

    foot_drop = min(-2.5, (ground_z - pz) - 3.0)
    # 若洞门正下方存在下穿机动车道，将对应桥台柱收敛为梁底悬挑托座，严禁混凝土墩柱穿入下层路面
    for u0, u1 in ((-half_w - wall_t * 0.6, -half_w + 0.6), (half_w - 0.6, half_w + wall_t * 0.6)):
        u_mid = 0.5 * (u0 + u1)
        v_mid = 0.5 * (0.2 + depth - 0.2)
        wx = px + nx * u_mid + ox * v_mid
        wy = py + ny * u_mid + oy * v_mid
        leg_drop = foot_drop
        if volume_intrudes_other_road(
            road_idx,
            wx,
            wy,
            pz + foot_drop,
            pz - 1.05,
            road_index,
            extra_pad=0.65,
            headroom=4.5,
        ):
            leg_drop = -2.2
        add_local_box(bm_portal, u0, u1, 0.2, depth - 0.2, leg_drop, -1.05)

    add_local_box(bm_dark, -half_w, half_w, depth - 0.65, depth, -0.2, portal_h - 1.15)
    add_local_box(bm_col, -half_w - 0.2, half_w + 0.2, 0.15, 0.95, 0.0, 2.2)


def prepare_surface_road_centerline(
    pts_3d: list[list[float]],
    width: float,
    road_idx: int,
    road_index: list[RoadFootprintEntry],
    surface_merge_pairs: Sequence[SurfaceMergePair] | None = None,
    sample_terrain_z: Callable[[float, float], float] | None = None,
) -> tuple[list[list[float]], tuple[CrossLevelRampSpan, ...]] | None:
    """预计算地面道路经细分、浅角合流对齐、短联络线平滑与跨层短坡道重塑后的真实三维中心线"""
    cleaned = clean_consecutive_points(pts_3d)
    if len(cleaned) < 2:
        return None
    half_w = width * 0.5
    road_index_by_id = {entry[0]: entry for entry in road_index}
    has_merge_branch = bool(
        surface_merge_pairs and any(mp.branch_idx == road_idx for mp in surface_merge_pairs)
    )
    ramp_spans = detect_cross_level_ramp_spans(road_idx, cleaned, road_index)
    has_steep_short_link = any(
        1.0 < math.hypot(cleaned[k + 1][0] - cleaned[k][0], cleaned[k + 1][1] - cleaned[k][1]) < 9.0
        and abs(cleaned[k + 1][2] - cleaned[k][2])
        / max(1.0, math.hypot(cleaned[k + 1][0] - cleaned[k][0], cleaned[k + 1][1] - cleaned[k][1]))
        > 0.14
        for k in range(len(cleaned) - 1)
    )
    sub_step = 0.9 if ramp_spans else (1.8 if has_steep_short_link else (2.5 if has_merge_branch else 4.0))
    work_pts = subdivide_polyline_3d(cleaned, sub_step)

    if surface_merge_pairs:
        work_pts = apply_surface_merge_centerline_alignment(
            road_idx, work_pts, half_w, surface_merge_pairs, road_index_by_id, sample_terrain_z=sample_terrain_z
        )
    if ramp_spans:
        work_pts = apply_cross_level_ramp_centerline(work_pts, ramp_spans, road_index_by_id)
    else:
        entry = road_index_by_id.get(road_idx)
        is_link = bool(entry[2]) if entry is not None else False
        if is_link:
            def end_connected(ep: list[float]) -> bool:
                for o_idx, _, _, o_br, min_x, max_x, min_y, max_y, o_pts in road_index:
                    if o_idx == road_idx or o_br:
                        continue
                    if ep[0] < min_x - 1.8 or ep[0] > max_x + 1.8 or ep[1] < min_y - 1.8 or ep[1] > max_y + 1.8:
                        continue
                    d, _, _, oz, _, _, _ = project_point_to_polyline(ep[0], ep[1], o_pts)
                    if d < 1.8 and abs(ep[2] - oz) < 0.85:
                        return True
                return False
            work_pts = smooth_short_link_profile(
                work_pts, True, end_connected(work_pts[0]) and end_connected(work_pts[-1])
            )
    return (work_pts, tuple(ramp_spans))


def compute_ribbon_profile(
    pts_3d: list[list[float]],
    width: float,
    add_parapets: bool,
    road_idx: int = -1,
    road_index: list[RoadFootprintEntry] | None = None,
    shared_connections: dict[tuple[int, int], list[tuple[float, float]]] | None = None,
    surface_merge_pairs: Sequence[SurfaceMergePair] | None = None,
    bridge_fork_pairs: Sequence[BridgeForkPair] | None = None,
    sample_terrain_z: Callable[[float, float], float] | None = None,
    continuation_pairs: set[tuple[int, int]] | None = None,
    precomputed_surface: tuple[list[list[float]], tuple[CrossLevelRampSpan, ...]] | None = None,
) -> RibbonProfile | None:
    """计算道路/桥梁丝带细分中心线及经渐缩、错层双幅内收、同层合流对齐与共端分叉避让后的三维路缘轮廓"""
    half_w = width * 0.5
    cleaned = clean_consecutive_points(pts_3d)
    if len(cleaned) < 2:
        return None

    road_index_by_id = {entry[0]: entry for entry in road_index} if road_index is not None else {}
    merge_branch_mains: dict[int, tuple[tuple[float, float], float, float]] = {}
    merge_main_branches: dict[int, tuple[tuple[float, float], float, float]] = {}
    if surface_merge_pairs is not None and road_idx >= 0:
        for mp in surface_merge_pairs:
            if mp.branch_idx == road_idx:
                merge_branch_mains[mp.main_idx] = (mp.conn_xy, mp.main_conn_s, mp.blend_radius)
            elif mp.main_idx == road_idx:
                merge_main_branches[mp.branch_idx] = (mp.conn_xy, mp.main_conn_s, mp.blend_radius)

    bridge_fork_others: dict[int, tuple[float, float]] = {}
    if bridge_fork_pairs is not None and road_idx >= 0:
        for fp in bridge_fork_pairs:
            if fp.road_a == road_idx:
                bridge_fork_others[fp.road_b] = fp.conn_xy
            elif fp.road_b == road_idx:
                bridge_fork_others[fp.road_a] = fp.conn_xy

    ramp_spans: list[CrossLevelRampSpan] = []
    if precomputed_surface is not None and not add_parapets:
        work_pts = [list(p) for p in precomputed_surface[0]]
        ramp_spans = list(precomputed_surface[1])
    elif road_index is not None and road_idx >= 0:
        if not add_parapets:
            prepared = prepare_surface_road_centerline(
                pts_3d, width, road_idx, road_index, surface_merge_pairs, sample_terrain_z
            )
            if prepared is None:
                return None
            work_pts, ramp_tuple = prepared
            ramp_spans = list(ramp_tuple)
        else:
            sub_step = 2.5 if bridge_fork_others else 4.0
            work_pts = subdivide_polyline_3d(cleaned, sub_step)
            if bridge_fork_pairs:
                work_pts = apply_bridge_fork_centerline_transition(
                    road_idx, work_pts, half_w, bridge_fork_pairs, road_index_by_id
                )
    else:
        work_pts = cleaned

    count = len(work_pts)
    cum_s = [0.0] * count
    for i in range(1, count):
        cum_s[i] = cum_s[i - 1] + math.hypot(work_pts[i][0] - work_pts[i - 1][0], work_pts[i][1] - work_pts[i - 1][1])
    total_len = cum_s[-1]

    self_cum_s: list[float] = []
    if road_idx in road_index_by_id:
        own_pts = road_index_by_id[road_idx][8]
        self_cum_s = [0.0] * len(own_pts)
        for k in range(1, len(own_pts)):
            self_cum_s[k] = self_cum_s[k - 1] + math.hypot(
                own_pts[k][0] - own_pts[k - 1][0], own_pts[k][1] - own_pts[k - 1][1]
            )

    def find_terminal_connection(end_pt: list[float]) -> tuple[float | None, bool]:
        if road_index is None or road_idx < 0:
            return (None, False)
        ex, ey, ez = end_pt[0], end_pt[1], end_pt[2]
        best_hw: float | None = None
        meets_surface = False
        for o_idx, o_half_w, _, o_is_bridge, min_x, max_x, min_y, max_y, o_pts in road_index:
            if o_idx == road_idx:
                continue
            if ex < min_x - 2.0 or ex > max_x + 2.0 or ey < min_y - 2.0 or ey > max_y + 2.0:
                continue
            for ep in (o_pts[0], o_pts[-1]):
                if math.hypot(ex - ep[0], ey - ep[1]) < 1.8 and abs(ez - ep[2]) < 1.2:
                    if not o_is_bridge:
                        meets_surface = True
                    if best_hw is None or o_half_w < best_hw:
                        best_hw = o_half_w
        return (best_hw, meets_surface)

    start_conn_hw, start_meets_surface = find_terminal_connection(work_pts[0])
    end_conn_hw, end_meets_surface = find_terminal_connection(work_pts[-1])

    def near_merge_conn(other_idx: int, px: float, py: float) -> bool:
        item = merge_branch_mains.get(other_idx) or merge_main_branches.get(other_idx)
        return item is not None and math.hypot(px - item[0][0], py - item[0][1]) <= item[2]

    def resolve_trimmed_half_width(
        cx: float,
        cy: float,
        cz: float,
        cur_s: float,
        ux: float,
        uy: float,
        dir_x: float,
        dir_y: float,
        base_hw: float,
    ) -> float:
        """
        动态计算单侧有效半宽：
        - 地面错层并行双幅路（含同路 U 形折返段）：上幅内收避让下幅，下幅在低净空悬挑侧同步内收留出实心分幅挡墙带；
        - 共端桥梁分叉对：高幅桥内缘退让，禁止 1.15m 厚箱梁侧壁侵入低幅分流行车道；
        - 同层浅角合流与正交连接坡道在接点区豁免横切。
        """
        if road_index is None or road_idx < 0:
            return base_hw
        eff_hw = base_hw

        if add_parapets:
            if not bridge_fork_others:
                return base_hw
            for o_idx, conn_xy in bridge_fork_others.items():
                other_entry = road_index_by_id.get(o_idx)
                if other_entry is None:
                    continue
                _, o_half_w, _, _, _, _, _, _, o_pts = other_entry
                if math.hypot(cx - conn_xy[0], cy - conn_xy[1]) > 34.0:
                    continue
                for k in range(len(o_pts) - 1):
                    a, b = o_pts[k], o_pts[k + 1]
                    vx, vy = b[0] - a[0], b[1] - a[1]
                    lsq = vx * vx + vy * vy
                    if lsq < 1e-6:
                        continue
                    t = max(0.0, min(1.0, ((cx - a[0]) * vx + (cy - a[1]) * vy) / lsq))
                    ox = a[0] + vx * t
                    oy = a[1] + vy * t
                    oz = a[2] + (b[2] - a[2]) * t
                    dz = cz - oz
                    if dz <= 0.02 and math.hypot(cx - conn_xy[0], cy - conn_xy[1]) > 3.5:
                        continue
                    if dz >= 4.0 or dz < -0.05:
                        continue
                    # 在共享分叉端点 0..3.5m 处按线段投影检查下游高差，确保高幅从端点起即平滑内收而不留缺角
                    if abs(dz) <= 0.02:
                        probe_idx = min(count - 1, 2) if math.hypot(cx - work_pts[0][0], cy - work_pts[0][1]) < 2.0 else max(0, count - 3)
                        px_p, py_p, pz_p = work_pts[probe_idx]
                        _, _, _, o_probe_z, _, _, _ = project_point_to_polyline(px_p, py_p, o_pts)
                        if pz_p <= o_probe_z + 0.02:
                            continue
                        to_o_x = (o_pts[1][0] - o_pts[0][0]) if math.hypot(cx - o_pts[0][0], cy - o_pts[0][1]) < 2.0 else (o_pts[-2][0] - o_pts[-1][0])
                        to_o_y = (o_pts[1][1] - o_pts[0][1]) if math.hypot(cx - o_pts[0][0], cy - o_pts[0][1]) < 2.0 else (o_pts[-2][1] - o_pts[-1][1])
                        if to_o_x * dir_x + to_o_y * dir_y <= 0.05:
                            continue
                        safe_hw = 1.25
                        if safe_hw < eff_hw:
                            eff_hw = safe_hw
                        continue
                    to_o_x, to_o_y = ox - cx, oy - cy
                    if to_o_x * dir_x + to_o_y * dir_y <= 0.15:
                        continue
                    center_dist = math.hypot(to_o_x, to_o_y)
                    if center_dist < eff_hw + o_half_w:
                        # 为低幅分流车道保留至少 1.65m 侧向净空，消除高幅箱梁立面楔入车道
                        safe_hw = max(1.25, min(base_hw, center_dist - 1.65))
                        if safe_hw < eff_hw:
                            eff_hw = safe_hw
            return eff_hw

        ex = cx + dir_x * base_hw
        ey = cy + dir_y * base_hw
        for o_idx, o_half_w, _, o_is_bridge, min_x, max_x, min_y, max_y, o_pts in road_index:
            is_self = o_idx == road_idx
            if is_self and not self_cum_s:
                continue
            if ex < min_x - base_hw or ex > max_x + base_hw or ey < min_y - base_hw or ey > max_y + base_hw:
                continue
            pair_key = (road_idx, o_idx) if road_idx < o_idx else (o_idx, road_idx)
            conn_pts = shared_connections.get(pair_key) if (shared_connections is not None and not is_self) else None
            is_merge_pair = (not is_self) and near_merge_conn(o_idx, cx, cy)

            for k in range(len(o_pts) - 1):
                if is_self:
                    seg_s_mid = 0.5 * (self_cum_s[k] + self_cum_s[k + 1])
                    if abs(seg_s_mid - cur_s) < 24.0:
                        continue
                a, b = o_pts[k], o_pts[k + 1]
                vx, vy = b[0] - a[0], b[1] - a[1]
                lsq = vx * vx + vy * vy
                if lsq < 1e-6:
                    continue
                t = max(0.0, min(1.0, ((cx - a[0]) * vx + (cy - a[1]) * vy) / lsq))
                ox = a[0] + vx * t
                oy = a[1] + vy * t
                oz = a[2] + (b[2] - a[2]) * t
                to_o_x = ox - cx
                to_o_y = oy - cy
                if to_o_x * dir_x + to_o_y * dir_y <= 0.2:
                    continue
                ol = math.sqrt(lsq)
                dot_abs = abs(ux * (vx / ol) + uy * (vy / ol))
                # 正交/大角跨接双幅的短衔接支路、同层首尾顺接陡坡段及从共享节点反向延伸的顺接道路在接点附近保持完整宽度，绝不被误判为错层双幅切窄
                opposite_from_conn = False
                if conn_pts is not None and abs(cz - oz) < 0.85:
                    for cpx, cpy in conn_pts:
                        dc = math.hypot(cx - cpx, cy - cpy)
                        do = math.hypot(ox - cpx, oy - cpy)
                        if dc <= 5.5 and do > 0.25:
                            if dc > 0.25:
                                adx, ady = (cx - cpx) / dc, (cy - cpy) / dc
                            else:
                                sign = -1.0 if cur_s > total_len * 0.5 else 1.0
                                adx, ady = ux * sign, uy * sign
                            if (adx * (ox - cpx) + ady * (oy - cpy)) / do < -0.5:
                                opposite_from_conn = True
                                break
                if conn_pts is not None and (
                    (dot_abs < 0.72 and any(math.hypot(cx - cpx, cy - cpy) <= 10.5 for cpx, cpy in conn_pts))
                    or opposite_from_conn
                    or (
                        continuation_pairs is not None
                        and pair_key in continuation_pairs
                        and abs(cz - oz) < 2.2
                        and any(math.hypot(cx - cpx, cy - cpy) <= 12.0 for cpx, cpy in conn_pts)
                    )
                ):
                    continue

                center_dist = math.hypot(to_o_x, to_o_y)
                dz = cz - oz
                if is_merge_pair and abs(dz) < 1.35:
                    continue
                if 0.35 < dz < 8.5:
                    if center_dist < eff_hw + o_half_w - 0.1:
                        safe_hw = max(1.65, center_dist - o_half_w - 0.28)
                        if safe_hw < eff_hw:
                            eff_hw = safe_hw
                elif not o_is_bridge and 0.35 < -dz < 3.6 and dot_abs > 0.78:
                    # 错层并行下幅路在低净空上幅悬挑侧退让出 >=0.34m 实心挡墙走廊，杜绝下幅路面插入上幅板底或阻断混凝土裙墙
                    upper_eff_hw = max(1.65, min(o_half_w, center_dist - base_hw - 0.28))
                    if center_dist < eff_hw + upper_eff_hw + 0.34:
                        safe_hw = max(1.65, center_dist - upper_eff_hw - 0.34)
                        if safe_hw < eff_hw:
                            eff_hw = safe_hw
        return eff_hw

    def blend_junction_edge_z(
        cx: float,
        cy: float,
        cur_s: float,
        lx: float,
        ly: float,
        cz: float,
        dir_x: float,
        dir_y: float,
    ) -> float:
        """
        对齐同层相交/合流路缘顶点高程：
        - 错层短衔接坡段按两端道路纵坡平面线性过渡，彻底消除坡脚折角与上缘横缝；
        - 已配对的同层浅角合流支路按中心线连续权重让左右路缘整体贴合主路纵坡平面，避免半幅倾斜撕出黑阶；
        - 正交/斜交路口按连续平滑权重贴平，非相连错层道路严禁跨层硬拉产生路缘断崖。
        """
        if add_parapets or road_index is None or road_idx < 0:
            return cz

        for span in ramp_spans:
            z_ramp = evaluate_ramp_span_height(span, cur_s, lx, ly, road_index_by_id)
            if z_ramp is not None:
                return z_ramp

        def anchored_on_higher_road(exclude_idx: int, lower_z: float) -> bool:
            if shared_connections is None:
                return False
            for o_idx_h, o_hw_h, _, o_br_h, min_xh, max_xh, min_yh, max_yh, o_pts_h in road_index:
                if o_idx_h == road_idx or o_idx_h == exclude_idx or o_br_h:
                    continue
                if cx < min_xh - 2.5 or cx > max_xh + 2.5 or cy < min_yh - 2.5 or cy > max_yh + 2.5:
                    continue
                # 若两路在同一路口共享接点，则属于同一平交口而非独立上下错层台地，不应阻止路口共面衔接
                pair_he = (o_idx_h, exclude_idx) if o_idx_h < exclude_idx else (exclude_idx, o_idx_h)
                he_conns = shared_connections.get(pair_he)
                if he_conns and any(math.hypot(cx - cpx, cy - cpy) <= 16.0 for cpx, cpy in he_conns):
                    continue
                d_h, _, _, hz, _, _, _ = project_point_to_polyline(cx, cy, o_pts_h)
                if d_h <= min(o_hw_h, 2.2) and abs(cz - hz) < 0.45 and hz > lower_z + 0.35:
                    return True
            return False

        base_z = cz
        if merge_branch_mains:
            for o_idx, o_half_w, _, _, min_x, max_x, min_y, max_y, o_pts in road_index:
                if o_idx not in merge_branch_mains or not near_merge_conn(o_idx, cx, cy):
                    continue
                if lx < min_x - half_w - 1.5 or lx > max_x + half_w + 1.5 or ly < min_y - half_w - 1.5 or ly > max_y + half_w + 1.5:
                    continue
                main_conn_s = merge_branch_mains[o_idx][1]
                s_win = (main_conn_s - 38.0, main_conn_s + 38.0)
                d_c, oz_c, _ = project_point_to_road_plane(cx, cy, o_pts, s_window=s_win)
                _, oz_e, _ = project_point_to_road_plane(lx, ly, o_pts, s_window=s_win)
                center_inner_lim = o_half_w + half_w + 0.15
                center_outer_lim = o_half_w + half_w + 2.0
                dz_c = abs(cz - oz_c)
                if d_c <= center_outer_lim and dz_c < 1.35:
                    if d_c <= center_inner_lim:
                        w_d = 1.0
                    else:
                        u_f = (d_c - center_inner_lim) / max(0.5, center_outer_lim - center_inner_lim)
                        w_d = 1.0 - u_f * u_f * (3.0 - 2.0 * u_f)
                    if dz_c <= 0.90:
                        w_z = 1.0
                    else:
                        u_z = (dz_c - 0.90) / 0.45
                        w_z = 1.0 - u_z * u_z * (3.0 - 2.0 * u_z)
                    weight = w_d * w_z
                    cand_z = cz + ((oz_e + 0.004) - cz) * weight
                    if sample_terrain_z is not None and cand_z < cz:
                        terr_z = sample_terrain_z(lx, ly)
                        cand_z = max(cand_z, min(cz, terr_z + 0.08))
                    base_z = cand_z
                    break

        best_z = base_z
        lift_z = base_z
        self_is_link = bool(road_index_by_id[road_idx][2]) if road_idx in road_index_by_id else False
        for o_idx, o_half_w, o_is_link, o_is_bridge, min_x, max_x, min_y, max_y, o_pts in road_index:
            if o_idx == road_idx:
                continue
            if lx < min_x - 1.2 or lx > max_x + 1.2 or ly < min_y - 1.2 or ly > max_y + 1.2:
                continue
            # 主路与合流支路之间已由上方同层平面过渡处理，此处继续校验其余相交道路以兼容四岔路口
            if o_idx in merge_main_branches and near_merge_conn(o_idx, lx, ly):
                continue
            if o_idx in merge_branch_mains and near_merge_conn(o_idx, cx, cy):
                continue
            pair_key = (road_idx, o_idx) if road_idx < o_idx else (o_idx, road_idx)
            conn_pts = shared_connections.get(pair_key) if shared_connections is not None else None
            if o_is_bridge:
                near_bridge_conn = (
                    conn_pts is not None
                    and any((lx - cpx) * (lx - cpx) + (ly - cpy) * (ly - cpy) <= 14.0 * 14.0 for cpx, cpy in conn_pts)
                )
                if not near_bridge_conn:
                    continue
            # 同层首尾顺接陡坡段已在端点严格共点，禁止被邻段早前/随后高差误拉导致内弯扭曲
            if continuation_pairs is not None and pair_key in continuation_pairs:
                continue
            near_shared_conn = (
                conn_pts is not None
                and any((lx - cpx) * (lx - cpx) + (ly - cpy) * (ly - cpy) <= 28.0 * 28.0 for cpx, cpy in conn_pts)
            )
            near_oblique_conn = (
                conn_pts is not None
                and any((lx - cpx) * (lx - cpx) + (ly - cpy) * (ly - cpy) <= 16.0 * 16.0 for cpx, cpy in conn_pts)
            )
            lim = o_half_w + 0.85
            lim_sq = lim * lim
            shallow_lim = o_half_w + 1.15
            shallow_lim_sq = shallow_lim * shallow_lim
            last_seg = len(o_pts) - 2
            # 同一相交道路按最近线段取高程，避免坡道范围内误取更低远段将路缘压出台阶
            best_oblique_d_sq = float("inf")
            best_oblique_oz = 0.0
            best_shallow_d_sq = float("inf")
            best_shallow_oz = 0.0
            for k in range(len(o_pts) - 1):
                a, b = o_pts[k], o_pts[k + 1]
                vx, vy = b[0] - a[0], b[1] - a[1]
                lsq = vx * vx + vy * vy
                if lsq < 1e-6:
                    continue
                ol = math.sqrt(lsq)
                dot_abs = abs(dir_x * (vx / ol) + dir_y * (vy / ol))
                if dot_abs < 0.82:
                    t = max(0.0, min(1.0, ((lx - a[0]) * vx + (ly - a[1]) * vy) / lsq))
                    dx = lx - (a[0] + vx * t)
                    dy = ly - (a[1] + vy * t)
                    d_sq = dx * dx + dy * dy
                    if d_sq <= lim_sq and d_sq < best_oblique_d_sq:
                        best_oblique_d_sq = d_sq
                        best_oblique_oz = a[2] + (b[2] - a[2]) * t
                elif near_shared_conn:
                    u_raw = ((lx - a[0]) * vx + (ly - a[1]) * vy) / lsq
                    if (k == 0 and u_raw < 0.0) or (k == last_seg and u_raw > 1.0):
                        continue
                    t = max(0.0, min(1.0, u_raw))
                    dx = lx - (a[0] + vx * t)
                    dy = ly - (a[1] + vy * t)
                    d_sq = dx * dx + dy * dy
                    if d_sq <= shallow_lim_sq and d_sq < best_shallow_d_sq:
                        best_shallow_d_sq = d_sq
                        best_shallow_oz = a[2] + (b[2] - a[2]) * t

            if best_oblique_d_sq <= lim_sq:
                oz = best_oblique_oz
                dz = base_z - oz
                if not (not self_is_link and o_is_link and near_oblique_conn and dz > 0.08):
                    max_dz = (1.25 if o_is_bridge else 1.70) if near_oblique_conn else 0.65
                    if 0.08 < dz < max_dz:
                        if not anchored_on_higher_road(o_idx, oz):
                            dist = math.sqrt(best_oblique_d_sq)
                            inner_lim = o_half_w * (0.85 if near_oblique_conn else 0.65)
                            if dist <= inner_lim:
                                w_d = 1.0
                            else:
                                u_d = (dist - inner_lim) / max(0.4, lim - inner_lim)
                                w_d = 1.0 - u_d * u_d * (3.0 - 2.0 * u_d)
                            fade_start = max_dz * (0.85 if near_oblique_conn else 0.72)
                            if dz <= fade_start:
                                w_z = 1.0
                            else:
                                u_z = (dz - fade_start) / max(0.15, max_dz - fade_start)
                                w_z = 1.0 - u_z * u_z * (3.0 - 2.0 * u_z)
                            cand_z = base_z + ((oz + 0.01) - base_z) * (w_d * w_z)
                            if cand_z < best_z:
                                best_z = cand_z
                    elif self_is_link and not o_is_link and not o_is_bridge and near_oblique_conn and -0.55 < dz < -0.01:
                        # 短联络线在同层接点略低于主路时顺势抬平贴底，消除汇合口硬阶与透底缝隙
                        dist = math.sqrt(best_oblique_d_sq)
                        inner_lim = o_half_w * 0.85
                        if dist <= inner_lim:
                            w_d = 1.0
                        else:
                            u_d = (dist - inner_lim) / max(0.4, lim - inner_lim)
                            w_d = 1.0 - u_d * u_d * (3.0 - 2.0 * u_d)
                        up_dz = -dz
                        if up_dz <= 0.40:
                            w_z = 1.0
                        else:
                            u_z = (up_dz - 0.40) / 0.15
                            w_z = 1.0 - u_z * u_z * (3.0 - 2.0 * u_z)
                        cand_z = base_z + ((oz - 0.004) - base_z) * (w_d * w_z)
                        if cand_z > lift_z:
                            lift_z = cand_z

            if best_shallow_d_sq <= shallow_lim_sq:
                oz = best_shallow_oz
                dz = base_z - oz
                if 0.08 < dz < 1.50:
                    dist = math.sqrt(best_shallow_d_sq)
                    inner_lim = o_half_w + 0.15
                    if dist <= inner_lim:
                        w_d = 1.0
                    else:
                        u_f = (dist - inner_lim) / 1.0
                        w_d = 1.0 - u_f * u_f * (3.0 - 2.0 * u_f)
                    if dz <= 1.05:
                        w_z = 1.0
                    else:
                        u_z = (dz - 1.05) / 0.45
                        w_z = 1.0 - u_z * u_z * (3.0 - 2.0 * u_z)
                    cand_z = base_z + ((oz + 0.01) - base_z) * (w_d * w_z)
                    if cand_z < best_z:
                        best_z = cand_z
        return best_z if best_z < base_z - 1e-6 else lift_z

    tangents = compute_polyline_tangents_2d(work_pts, f"道路轮廓切线(road_idx={road_idx})")
    left_pts: list[Point3] = []
    right_pts: list[Point3] = []
    in_ramp_mask: list[bool] = []
    for i in range(count):
        curr = Vector(work_pts[i])
        ux, uy = tangents[i]
        nx, ny = -uy, ux

        local_hw = half_w
        if not add_parapets and total_len > 4.0:
            taper_span = min(38.0, total_len * 0.45)
            if start_conn_hw is not None and start_conn_hw < half_w - 0.45 and cum_s[i] < taper_span:
                u = cum_s[i] / taper_span
                s_blend = u * u * (3.0 - 2.0 * u)
                local_hw = min(local_hw, start_conn_hw + (half_w - start_conn_hw) * s_blend)
            rem_s = total_len - cum_s[i]
            if end_conn_hw is not None and end_conn_hw < half_w - 0.45 and rem_s < taper_span:
                u = rem_s / taper_span
                s_blend = u * u * (3.0 - 2.0 * u)
                local_hw = min(local_hw, end_conn_hw + (half_w - end_conn_hw) * s_blend)

        hw_l = resolve_trimmed_half_width(curr.x, curr.y, curr.z, cum_s[i], ux, uy, nx, ny, local_hw)
        hw_r = resolve_trimmed_half_width(curr.x, curr.y, curr.z, cum_s[i], ux, uy, -nx, -ny, local_hw)
        lx, ly = curr.x + nx * hw_l, curr.y + ny * hw_l
        rx, ry = curr.x - nx * hw_r, curr.y - ny * hw_r

        lz = blend_junction_edge_z(curr.x, curr.y, cum_s[i], lx, ly, curr.z, ux, uy)
        rz = blend_junction_edge_z(curr.x, curr.y, cum_s[i], rx, ry, curr.z, ux, uy)
        in_ramp_mask.append(any(sp.s_start - 1e-3 <= cum_s[i] <= sp.s_end + 1e-3 for sp in ramp_spans))
        if not add_parapets and sample_terrain_z is not None and hw_l + hw_r > 1e-4:
            # 地面丝带按左右路缘线性铺面，确保边沿压平后断面中心高程绝不低于原实测地形
            terr_c = sample_terrain_z(curr.x, curr.y)
            min_center_z = min(curr.z, terr_c + 0.14)
            deck_center_z = (hw_r * lz + hw_l * rz) / (hw_l + hw_r)
            if deck_center_z < min_center_z:
                deficit = min_center_z - deck_center_z
                if lz < curr.z - 1e-4 and rz < curr.z - 1e-4:
                    lz = min(curr.z, lz + deficit)
                    rz = min(curr.z, rz + deficit)
                elif lz < curr.z - 1e-4:
                    lz = min(curr.z, lz + deficit * ((hw_l + hw_r) / max(1e-4, hw_r)))
                elif rz < curr.z - 1e-4:
                    rz = min(curr.z, rz + deficit * ((hw_l + hw_r) / max(1e-4, hw_l)))
        left_pts.append((lx, ly, lz))
        right_pts.append((rx, ry, rz))

    center_pts: list[Point3] = [(p[0], p[1], p[2]) for p in work_pts]
    if not add_parapets:
        left_pts, right_pts = smooth_ribbon_edge_elevations(
            center_pts, left_pts, right_pts, cum_s, pinned_mask=in_ramp_mask, max_delta_grade=0.28
        )

    return RibbonProfile(
        center=center_pts,
        left=left_pts,
        right=right_pts,
        cum_s=cum_s,
        start_meets_surface=start_meets_surface,
        end_meets_surface=end_meets_surface,
        ramp_spans=tuple(ramp_spans),
    )


def emit_surface_ribbon_to_bmesh(
    bm: bmesh.types.BMesh,
    left_pts: list[Point3],
    right_pts: list[Point3],
    thickness: float,
    include_bottom: bool = True,
    left_bot_z: Sequence[float] | None = None,
    right_bot_z: Sequence[float] | None = None,
) -> None:
    """将已同步路缘高程的地面道路轮廓写入视觉或碰撞 BMesh，支持错层衔接坡侧翼墙视碰同步封堵"""
    count = len(left_pts)
    if count < 2 or len(right_pts) != count:
        raise ValueError(f"道路轮廓顶点数异常: left={count}, right={len(right_pts)}")

    filtered_idx = [0]
    for i in range(1, count):
        prev = filtered_idx[-1]
        dl = math.hypot(left_pts[i][0] - left_pts[prev][0], left_pts[i][1] - left_pts[prev][1])
        dr = math.hypot(right_pts[i][0] - right_pts[prev][0], right_pts[i][1] - right_pts[prev][1])
        if max(dl, dr) > 1e-5:
            filtered_idx.append(i)
    if len(filtered_idx) < 2:
        return

    top_left = [bm.verts.new(left_pts[i]) for i in filtered_idx]
    top_right = [bm.verts.new(right_pts[i]) for i in filtered_idx]
    has_slab = thickness > 0.05
    has_deep_cheeks = left_bot_z is not None and right_bot_z is not None

    bot_left: list[bmesh.types.BMVert] = []
    bot_right: list[bmesh.types.BMVert] = []
    if has_slab or has_deep_cheeks:
        for i in filtered_idx:
            lz_b = left_bot_z[i] if left_bot_z is not None else (left_pts[i][2] - thickness)
            rz_b = right_bot_z[i] if right_bot_z is not None else (right_pts[i][2] - thickness)
            bot_left.append(bm.verts.new((left_pts[i][0], left_pts[i][1], lz_b)))
            bot_right.append(bm.verts.new((right_pts[i][0], right_pts[i][1], rz_b)))

    for i in range(len(filtered_idx) - 1):
        # 显式拆分为两个顶面三角形并逐一校验朝上法向，确保扭曲坡面在未执行 recalc_face_normals 的碰撞网格中同样严格朝上
        for tri in (
            (top_right[i], top_right[i + 1], top_left[i + 1]),
            (top_right[i], top_left[i + 1], top_left[i]),
        ):
            top_f = bm.faces.new(tri)
            top_f.normal_update()
            if top_f.normal.z < 0.0:
                top_f.normal_flip()
        if has_slab:
            if include_bottom:
                bot_f = bm.faces.new((bot_left[i], bot_left[i + 1], bot_right[i + 1], bot_right[i]))
                bot_f.normal_update()
                if bot_f.normal.z > 0.0:
                    bot_f.normal_flip()
            bm.faces.new((top_left[i], top_left[i + 1], bot_left[i + 1], bot_left[i]))
            bm.faces.new((bot_right[i], bot_right[i + 1], top_right[i + 1], top_right[i]))
        elif has_deep_cheeks:
            # 碰撞网格仅在坡侧翼墙落差超过 0.25m 时同步写入竖向封堵面，防止侧透空与钻坡底
            fi0, fi1 = filtered_idx[i], filtered_idx[i + 1]
            if max(left_pts[fi0][2] - left_bot_z[fi0], left_pts[fi1][2] - left_bot_z[fi1]) > 0.25:
                bm.faces.new((top_left[i], top_left[i + 1], bot_left[i + 1], bot_left[i]))
            if max(right_pts[fi0][2] - right_bot_z[fi0], right_pts[fi1][2] - right_bot_z[fi1]) > 0.25:
                bm.faces.new((bot_right[i], bot_right[i + 1], top_right[i + 1], top_right[i]))

    if has_slab and include_bottom:
        bm.faces.new((top_left[0], bot_left[0], bot_right[0], top_right[0]))
        bm.faces.new((top_right[-1], bot_right[-1], bot_left[-1], top_left[-1]))


def _emit_bridge_abutments(
    bm_abutment: bmesh.types.BMesh,
    profile: RibbonProfile,
    thickness: float,
    road_idx: int,
    road_index: list[RoadFootprintEntry] | None,
    sample_terrain_z: Callable[[float, float], float],
) -> None:
    """高架桥平接地面主路时在桥头低净空段构建落地混凝土桥台，自动截停避让相邻分叉匝道净空"""
    work_pts = profile.center
    count = len(work_pts)
    cum_s = profile.cum_s
    total_len = cum_s[-1]
    if total_len <= 2.0:
        return

    abut_span = min(14.0, total_len * 0.4)
    for is_start_end in (True, False):
        if is_start_end and not profile.start_meets_surface:
            continue
        if not is_start_end and not profile.end_meets_surface:
            continue

        cand_indices = [
            i for i in range(count)
            if (cum_s[i] <= abut_span + 4.0 if is_start_end else (total_len - cum_s[i]) <= abut_span + 4.0)
        ]
        if not is_start_end:
            cand_indices.reverse()

        end_pt = work_pts[0] if is_start_end else work_pts[-1]
        safe_indices: list[int] = []
        for idx_p in cand_indices:
            p_l = profile.left[idx_p]
            p_r = profile.right[idx_p]
            c_pt = work_pts[idx_p]
            gz_here = sample_terrain_z(c_pt[0], c_pt[1])
            clear_h = c_pt[2] - gz_here
            d_end = cum_s[idx_p] if is_start_end else (total_len - cum_s[idx_p])
            u = max(0.0, min(1.0, d_end / abut_span))
            s_blend = u * u * (3.0 - 2.0 * u)
            full_drop = max(thickness, min(5.5, clear_h + 2.0))
            ab_thick = full_drop + (thickness - full_drop) * s_blend
            top_z = c_pt[2] - 0.03
            bot_z = c_pt[2] - ab_thick
            if any(
                volume_intrudes_other_road(
                    road_idx,
                    sx,
                    sy,
                    bot_z,
                    top_z,
                    road_index,
                    extra_pad=0.35,
                    headroom=4.2,
                    exclude_near_end=(end_pt[0], end_pt[1], end_pt[2]),
                )
                for sx, sy in ((p_l[0], p_l[1]), (c_pt[0], c_pt[1]), (p_r[0], p_r[1]))
            ):
                break
            safe_indices.append(idx_p)

        if not is_start_end:
            safe_indices.reverse()
        if len(safe_indices) < 2:
            continue

        ab_tl: list[bmesh.types.BMVert] = []
        ab_tr: list[bmesh.types.BMVert] = []
        ab_bl: list[bmesh.types.BMVert] = []
        ab_br: list[bmesh.types.BMVert] = []
        for idx_p in safe_indices:
            p_l = profile.left[idx_p]
            p_r = profile.right[idx_p]
            c_pt = work_pts[idx_p]
            gz_here = sample_terrain_z(c_pt[0], c_pt[1])
            clear_h = c_pt[2] - gz_here
            d_end = cum_s[idx_p] if is_start_end else (total_len - cum_s[idx_p])
            u = max(0.0, min(1.0, d_end / abut_span))
            s_blend = u * u * (3.0 - 2.0 * u)
            full_drop = max(thickness, min(5.5, clear_h + 2.0))
            ab_thick = full_drop + (thickness - full_drop) * s_blend
            top_z = c_pt[2] - 0.03
            bot_z = c_pt[2] - ab_thick
            ux_lr, uy_lr = unit_vec2(p_l[0] - p_r[0], p_l[1] - p_r[1], f"桥台断面宽度(road_idx={road_idx})")
            ox_ab = ux_lr * 0.03
            oy_ab = uy_lr * 0.03
            ab_tl.append(bm_abutment.verts.new((p_l[0] + ox_ab, p_l[1] + oy_ab, top_z)))
            ab_tr.append(bm_abutment.verts.new((p_r[0] - ox_ab, p_r[1] - oy_ab, top_z)))
            ab_bl.append(bm_abutment.verts.new((p_l[0] + ox_ab, p_l[1] + oy_ab, bot_z)))
            ab_br.append(bm_abutment.verts.new((p_r[0] - ox_ab, p_r[1] - oy_ab, bot_z)))

        for k in range(len(safe_indices) - 1):
            bm_abutment.faces.new((ab_tl[k], ab_tl[k + 1], ab_bl[k + 1], ab_bl[k]))
            bm_abutment.faces.new((ab_br[k], ab_br[k + 1], ab_tr[k + 1], ab_tr[k]))
            bm_abutment.faces.new((ab_bl[k], ab_bl[k + 1], ab_br[k + 1], ab_br[k]))
        bm_abutment.faces.new((ab_tl[0], ab_bl[0], ab_br[0], ab_tr[0]))
        bm_abutment.faces.new((ab_tr[-1], ab_br[-1], ab_bl[-1], ab_tl[-1]))


def _emit_bridge_parapets(
    bm: bmesh.types.BMesh,
    profile: RibbonProfile,
    road_idx: int,
    road_index: list[RoadFootprintEntry] | None,
) -> None:
    """沿桥梁真实左右路缘挤出自动避让汇入/分流匝道、并于平接桥头平滑渐降的防撞护墙"""
    work_pts = profile.center
    count = len(work_pts)
    wall_h = 1.05
    wall_w = 0.42
    tangents = compute_polyline_tangents_2d(work_pts, f"桥梁护墙切线(road_idx={road_idx})")

    for side_sign, edge_pts in ((-1.0, profile.right), (1.0, profile.left)):
        base_edge: list[tuple[float, float, float, float, float]] = []
        for i in range(count):
            ux, uy = tangents[i]
            nx, ny = (-uy) * side_sign, ux * side_sign
            ep = edge_pts[i]
            base_edge.append((ep[0], ep[1], ep[2], nx, ny))

        dense_edge: list[tuple[float, float, float, float, float]] = [base_edge[0]]
        for i in range(count - 1):
            x0, y0, z0, nx0, ny0 = base_edge[i]
            x1, y1, z1, nx1, ny1 = base_edge[i + 1]
            seg_len = math.hypot(x1 - x0, y1 - y0)
            n_sub = max(1, int(math.ceil(seg_len / 4.0)))
            for s in range(1, n_sub + 1):
                t = s / n_sub
                nx_i = nx0 + (nx1 - nx0) * t
                ny_i = ny0 + (ny1 - ny0) * t
                if math.hypot(nx_i, ny_i) < 1e-5:
                    ux_n, uy_n = nx0, ny0
                else:
                    ux_n, uy_n = unit_vec2(nx_i, ny_i, f"桥梁护墙法向插值(road_idx={road_idx})")
                dense_edge.append((
                    x0 + (x1 - x0) * t,
                    y0 + (y1 - y0) * t,
                    z0 + (z1 - z0) * t,
                    ux_n,
                    uy_n,
                ))

        m_cnt = len(dense_edge)
        dense_s = [0.0] * m_cnt
        for i in range(1, m_cnt):
            dense_s[i] = dense_s[i - 1] + math.hypot(
                dense_edge[i][0] - dense_edge[i - 1][0],
                dense_edge[i][1] - dense_edge[i - 1][1],
            )
        dense_total = dense_s[-1]

        keep_seg: list[bool] = []
        for i in range(m_cnt - 1):
            if road_index is None or road_idx < 0:
                keep_seg.append(True)
                continue
            x0, y0, z0, nx0, ny0 = dense_edge[i]
            x1, y1, z1, nx1, ny1 = dense_edge[i + 1]
            mx0, my0 = x0 - nx0 * (wall_w * 0.5), y0 - ny0 * (wall_w * 0.5)
            mx1, my1 = x1 - nx1 * (wall_w * 0.5), y1 - ny1 * (wall_w * 0.5)
            blocked = any(
                point_in_other_road_deck(
                    road_idx,
                    mx0 + (mx1 - mx0) * frac,
                    my0 + (my1 - my0) * frac,
                    z0 + (z1 - z0) * frac,
                    road_index,
                )
                for frac in (0.2, 0.5, 0.8)
            )
            keep_seg.append(not blocked)

        if not any(keep_seg):
            continue

        inner_bot: list[bmesh.types.BMVert | None] = [None] * m_cnt
        outer_bot: list[bmesh.types.BMVert | None] = [None] * m_cnt
        inner_top: list[bmesh.types.BMVert | None] = [None] * m_cnt
        outer_top: list[bmesh.types.BMVert | None] = [None] * m_cnt

        def ensure_profile(idx_v: int) -> None:
            if inner_bot[idx_v] is not None:
                return
            ex, ey, ez, nx, ny = dense_edge[idx_v]
            local_wh = wall_h
            if dense_total > 2.0:
                taper_p = min(6.0, dense_total * 0.35)
                if profile.start_meets_surface and dense_s[idx_v] < taper_p:
                    local_wh = min(local_wh, 0.17 + (wall_h - 0.17) * (dense_s[idx_v] / taper_p))
                rem_p = dense_total - dense_s[idx_v]
                if profile.end_meets_surface and rem_p < taper_p:
                    local_wh = min(local_wh, 0.17 + (wall_h - 0.17) * (rem_p / taper_p))
            inner_bot[idx_v] = bm.verts.new((ex - nx * wall_w, ey - ny * wall_w, ez))
            outer_bot[idx_v] = bm.verts.new((ex, ey, ez))
            inner_top[idx_v] = bm.verts.new((ex - nx * wall_w, ey - ny * wall_w, ez + local_wh))
            outer_top[idx_v] = bm.verts.new((ex, ey, ez + local_wh))

        for i in range(m_cnt - 1):
            if not keep_seg[i]:
                continue
            x0, y0, _, _, _ = dense_edge[i]
            x1, y1, _, _, _ = dense_edge[i + 1]
            if math.hypot(x1 - x0, y1 - y0) < 1e-5:
                continue
            ensure_profile(i)
            ensure_profile(i + 1)
            bm.faces.new((inner_bot[i], inner_bot[i + 1], inner_top[i + 1], inner_top[i]))
            bm.faces.new((outer_top[i], outer_top[i + 1], outer_bot[i + 1], outer_bot[i]))
            p_top = bm.faces.new((inner_top[i], inner_top[i + 1], outer_top[i + 1], outer_top[i]))
            p_top.normal_update()
            if p_top.normal.z < 0.0:
                p_top.normal_flip()
            if i == 0 or not keep_seg[i - 1]:
                bm.faces.new((inner_bot[i], inner_top[i], outer_top[i], outer_bot[i]))
            if i == m_cnt - 2 or not keep_seg[i + 1]:
                bm.faces.new((outer_bot[i + 1], outer_top[i + 1], inner_top[i + 1], inner_bot[i + 1]))


def append_ribbon_to_bmesh(
    bm: bmesh.types.BMesh,
    pts_3d: list[list[float]],
    width: float,
    thickness: float,
    add_parapets: bool,
    include_bottom: bool = True,
    road_idx: int = -1,
    road_index: list[RoadFootprintEntry] | None = None,
    sample_terrain_z: Callable[[float, float], float] | None = None,
    bm_abutment: bmesh.types.BMesh | None = None,
    bridge_fork_pairs: Sequence[BridgeForkPair] | None = None,
) -> None:
    """沿三维中心折线挤出带厚度路面/桥面，自动处理共端分叉避让、桥头桥台避让与防坠护栏"""
    profile = compute_ribbon_profile(
        pts_3d,
        width,
        add_parapets,
        road_idx,
        road_index,
        bridge_fork_pairs=bridge_fork_pairs,
    )
    if profile is None:
        return

    filtered_idx = [0]
    for i in range(1, len(profile.left)):
        prev = filtered_idx[-1]
        dl = math.hypot(profile.left[i][0] - profile.left[prev][0], profile.left[i][1] - profile.left[prev][1])
        dr = math.hypot(profile.right[i][0] - profile.right[prev][0], profile.right[i][1] - profile.right[prev][1])
        if max(dl, dr) > 1e-5:
            filtered_idx.append(i)
    if len(filtered_idx) < 2:
        return

    top_left = [bm.verts.new(profile.left[i]) for i in filtered_idx]
    top_right = [bm.verts.new(profile.right[i]) for i in filtered_idx]
    has_slab = thickness > 0.05
    bot_left = [bm.verts.new((profile.left[i][0], profile.left[i][1], profile.left[i][2] - thickness)) for i in filtered_idx] if has_slab else []
    bot_right = [bm.verts.new((profile.right[i][0], profile.right[i][1], profile.right[i][2] - thickness)) for i in filtered_idx] if has_slab else []

    for i in range(len(filtered_idx) - 1):
        top_f = bm.faces.new((top_right[i], top_right[i + 1], top_left[i + 1], top_left[i]))
        top_f.normal_update()
        if top_f.normal.z < 0.0:
            top_f.normal_flip()
        if has_slab:
            if include_bottom:
                bot_f = bm.faces.new((bot_left[i], bot_left[i + 1], bot_right[i + 1], bot_right[i]))
                bot_f.normal_update()
                if bot_f.normal.z > 0.0:
                    bot_f.normal_flip()
            bm.faces.new((top_left[i], top_left[i + 1], bot_left[i + 1], bot_left[i]))
            bm.faces.new((bot_right[i], bot_right[i + 1], top_right[i + 1], top_right[i]))

    if has_slab and include_bottom:
        if not (add_parapets and profile.start_meets_surface):
            bm.faces.new((top_left[0], bot_left[0], bot_right[0], top_right[0]))
        if not (add_parapets and profile.end_meets_surface):
            bm.faces.new((top_right[-1], bot_right[-1], bot_left[-1], top_left[-1]))

    if add_parapets and bm_abutment is not None and sample_terrain_z is not None:
        _emit_bridge_abutments(bm_abutment, profile, thickness, road_idx, road_index, sample_terrain_z)

    if add_parapets:
        _emit_bridge_parapets(bm, profile, road_idx, road_index)
