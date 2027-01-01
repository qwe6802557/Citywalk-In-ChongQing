"""同层浅角合流高程对齐、错层双幅内收预计算与共端桥梁分叉过渡规划模块"""

from dataclasses import dataclass
import math
from typing import Callable, Sequence

Point3 = tuple[float, float, float]
RoadFootprintEntry = tuple[int, float, bool, bool, float, float, float, float, list[list[float]]]


@dataclass(frozen=True)
class SurfaceMergePair:
    """同层共享端点且小夹角合流/分流的地面道路主支关系（支路在交叠区平滑过渡至主路对应连续段高程面）"""

    branch_idx: int
    main_idx: int
    conn_xy: tuple[float, float]
    branch_at_start: bool
    main_conn_s: float
    blend_radius: float = 36.0


@dataclass(frozen=True)
class BridgeForkPair:
    """共享端点的同向小夹角高架桥梁分叉对，用于鼻端共面分流与高幅内缘退让防侵入"""

    road_a: int
    road_b: int
    conn_xy: tuple[float, float]
    a_at_start: bool
    b_at_start: bool


def unit_vec2(dx: float, dy: float, context: str) -> tuple[float, float]:
    """将二维方向向量严格归一化，显式拒绝非有限或退化零长度输入"""
    length = math.hypot(dx, dy)
    if not math.isfinite(length) or length < 1e-6:
        raise ValueError(f"{context} 出现退化二维方向向量: ({dx}, {dy})")
    return (dx / length, dy / length)


def clean_consecutive_points(pts_3d: Sequence[Sequence[float]], tol: float = 1e-4) -> list[list[float]]:
    """去除折线中平面距离过近的相邻重复点，避免后续切线与法向退化"""
    if not pts_3d:
        return []
    cleaned: list[list[float]] = [[float(pts_3d[0][0]), float(pts_3d[0][1]), float(pts_3d[0][2])]]
    for pt in pts_3d[1:]:
        px, py, pz = float(pt[0]), float(pt[1]), float(pt[2])
        if math.hypot(px - cleaned[-1][0], py - cleaned[-1][1]) > tol:
            cleaned.append([px, py, pz])
    return cleaned


def subdivide_polyline_3d(pts_3d: Sequence[Sequence[float]], max_step: float) -> list[list[float]]:
    """按给定最大水平步长均匀细分三维折线"""
    cleaned = clean_consecutive_points(pts_3d)
    if len(cleaned) < 2:
        return cleaned
    out: list[list[float]] = [cleaned[0]]
    for i in range(len(cleaned) - 1):
        a, b = cleaned[i], cleaned[i + 1]
        seg_l = math.hypot(b[0] - a[0], b[1] - a[1])
        n_sub = max(1, int(math.ceil(seg_l / max_step)))
        for s in range(1, n_sub + 1):
            f = s / n_sub
            out.append([
                a[0] + (b[0] - a[0]) * f,
                a[1] + (b[1] - a[1]) * f,
                a[2] + (b[2] - a[2]) * f,
            ])
    return out


def compute_polyline_tangents_2d(pts: Sequence[Sequence[float]], context: str) -> list[tuple[float, float]]:
    """计算已清洗折线各顶点的单位二维切线，退化折返点回退至有效相邻段，彻底杜绝合成假法向"""
    count = len(pts)
    if count < 2:
        raise ValueError(f"{context} 顶点数不足以计算切线: count={count}")
    tangents: list[tuple[float, float]] = []
    for i in range(count):
        if i == 0:
            dx, dy = pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]
            tangents.append(unit_vec2(dx, dy, f"{context}[0]"))
        elif i == count - 1:
            dx, dy = pts[-1][0] - pts[-2][0], pts[-1][1] - pts[-2][1]
            tangents.append(unit_vec2(dx, dy, f"{context}[-1]"))
        else:
            dx = pts[i + 1][0] - pts[i - 1][0]
            dy = pts[i + 1][1] - pts[i - 1][1]
            if math.hypot(dx, dy) >= 1e-5:
                tangents.append(unit_vec2(dx, dy, f"{context}[{i}]"))
            else:
                # 前后邻段近 180° 折返时改用出射段方向，严禁构造无几何依据的常量轴向
                fd_x, fd_y = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
                if math.hypot(fd_x, fd_y) >= 1e-5:
                    tangents.append(unit_vec2(fd_x, fd_y, f"{context}[{i}]_fwd"))
                else:
                    bd_x, bd_y = pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]
                    tangents.append(unit_vec2(bd_x, bd_y, f"{context}[{i}]_bwd"))
    return tangents


def _polyline_length_2d(pts: Sequence[Sequence[float]]) -> float:
    return sum(math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1))


def project_point_to_polyline(
    px: float,
    py: float,
    pts: Sequence[Sequence[float]],
    s_window: tuple[float, float] | None = None,
) -> tuple[float, float, float, float, float, float, float]:
    """返回点到折线（可选弧长窗口）的 (最近距离, 投影x, 投影y, 投影z, 切线tx, 切线ty, 投影弧长s)"""
    best_d = float("inf")
    best_res = (float("inf"), 0.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    cum = 0.0
    for k in range(len(pts) - 1):
        a, b = pts[k], pts[k + 1]
        vx, vy = b[0] - a[0], b[1] - a[1]
        lsq = vx * vx + vy * vy
        if lsq < 1e-8:
            continue
        seg_l = math.sqrt(lsq)
        if s_window is not None and (cum + seg_l < s_window[0] or cum > s_window[1]):
            cum += seg_l
            continue
        t = max(0.0, min(1.0, ((px - a[0]) * vx + (py - a[1]) * vy) / lsq))
        ox = a[0] + vx * t
        oy = a[1] + vy * t
        d = math.hypot(px - ox, py - oy)
        if d < best_d:
            best_d = d
            oz = a[2] + (b[2] - a[2]) * t
            best_res = (d, ox, oy, oz, vx / seg_l, vy / seg_l, cum + seg_l * t)
        cum += seg_l
    return best_res


def project_point_to_road_plane(
    px: float,
    py: float,
    pts: Sequence[Sequence[float]],
    s_window: tuple[float, float] | None = None,
) -> tuple[float, float, float]:
    """将二维点投影至折线最近段所在的纵坡平面，返回 (平面距离, 平面高程, 投影弧长)，避免端点处强行截平"""
    best_d = float("inf")
    best_plane_z = 0.0
    best_s = 0.0
    cum = 0.0
    for k in range(len(pts) - 1):
        a, b = pts[k], pts[k + 1]
        vx, vy = b[0] - a[0], b[1] - a[1]
        lsq = vx * vx + vy * vy
        if lsq < 1e-8:
            continue
        seg_l = math.sqrt(lsq)
        if s_window is not None and (cum + seg_l < s_window[0] or cum > s_window[1]):
            cum += seg_l
            continue
        u_raw = ((px - a[0]) * vx + (py - a[1]) * vy) / lsq
        t = max(0.0, min(1.0, u_raw))
        ox = a[0] + vx * t
        oy = a[1] + vy * t
        d = math.hypot(px - ox, py - oy)
        if d < best_d:
            best_d = d
            max_ext = min(0.5, 6.0 / max(1e-4, seg_l))
            u_plane = max(-max_ext, min(1.0 + max_ext, u_raw))
            best_plane_z = a[2] + (b[2] - a[2]) * u_plane
            best_s = cum + seg_l * t
        cum += seg_l
    return (best_d, best_plane_z, best_s)


def enforce_delta_slope_limit(
    deltas: list[float],
    cum_s: Sequence[float],
    anchored: Sequence[bool],
    max_grade: float,
) -> list[float]:
    """双向坡率限幅松弛高程偏移量，确保局部对齐绝不在相邻断面间制造硬阶或断崖"""
    n = len(deltas)
    out = [0.0 if anchored[i] else deltas[i] for i in range(n)]
    if n < 2:
        return out
    for _ in range(2):
        for i in range(1, n):
            if anchored[i]:
                out[i] = 0.0
                continue
            step = max_grade * max(0.05, cum_s[i] - cum_s[i - 1])
            lo = out[i - 1] - step
            hi = out[i - 1] + step
            if out[i] < lo:
                out[i] = lo
            elif out[i] > hi:
                out[i] = hi
        for i in range(n - 2, -1, -1):
            if anchored[i]:
                out[i] = 0.0
                continue
            step = max_grade * max(0.05, cum_s[i + 1] - cum_s[i])
            lo = out[i + 1] - step
            hi = out[i + 1] + step
            if out[i] < lo:
                out[i] = lo
            elif out[i] > hi:
                out[i] = hi
    return out


def _smoothstep(u: float) -> float:
    c = max(0.0, min(1.0, u))
    return c * c * (3.0 - 2.0 * c)


def _endpoint_outgoing_dir(pts: Sequence[Sequence[float]], at_start: bool) -> tuple[float, float] | None:
    if len(pts) < 2:
        return None
    p0 = pts[0] if at_start else pts[-1]
    step = 1 if at_start else -1
    idx = 1 if at_start else len(pts) - 2
    while 0 <= idx < len(pts):
        dx = pts[idx][0] - p0[0]
        dy = pts[idx][1] - p0[1]
        if math.hypot(dx, dy) >= 1.0:
            return unit_vec2(dx, dy, "端点出射切线")
        idx += step
    p1 = pts[1] if at_start else pts[-2]
    if math.hypot(p1[0] - p0[0], p1[1] - p0[1]) < 1e-5:
        return None
    return unit_vec2(p1[0] - p0[0], p1[1] - p0[1], "端点短段切线")


def _compute_branch_other_anchor_dist(
    branch_idx: int,
    branch_pts: Sequence[Sequence[float]],
    branch_at_start: bool,
    main_idx: int,
    main_conn_s: float,
    road_index: Sequence[RoadFootprintEntry],
) -> float:
    """计算支路除当前合流端点外最近的其他同层交叉锚点弧长，避免短连杆在对齐中被拉离另一端锚点"""
    n = len(branch_pts)
    if n < 2:
        return float("inf")
    cum_s = [0.0] * n
    for i in range(1, n):
        cum_s[i] = cum_s[i - 1] + math.hypot(
            branch_pts[i][0] - branch_pts[i - 1][0],
            branch_pts[i][1] - branch_pts[i - 1][1],
        )
    total_len = cum_s[-1]
    nearest = float("inf")
    for i in range(n):
        d_conn = cum_s[i] if branch_at_start else (total_len - cum_s[i])
        if d_conn < 3.0 or d_conn >= nearest:
            continue
        px_i, py_i, pz_i = branch_pts[i][0], branch_pts[i][1], branch_pts[i][2]
        for o_idx, _, _, _, min_x, max_x, min_y, max_y, o_pts in road_index:
            if o_idx == branch_idx:
                continue
            if px_i < min_x - 1.8 or px_i > max_x + 1.8 or py_i < min_y - 1.8 or py_i > max_y + 1.8:
                continue
            if o_idx == main_idx:
                o_cum = 0.0
                for k in range(len(o_pts)):
                    if k > 0:
                        o_cum += math.hypot(o_pts[k][0] - o_pts[k - 1][0], o_pts[k][1] - o_pts[k - 1][1])
                    if abs(o_cum - main_conn_s) <= 38.0:
                        continue
                    if math.hypot(px_i - o_pts[k][0], py_i - o_pts[k][1]) < 1.5 and abs(pz_i - o_pts[k][2]) < 0.5:
                        nearest = d_conn
                        break
            elif any(
                math.hypot(px_i - op[0], py_i - op[1]) < 1.5 and abs(pz_i - op[2]) < 0.5
                for op in o_pts
            ):
                nearest = d_conn
                break
    return nearest


def build_surface_merge_pairs(road_index: Sequence[RoadFootprintEntry]) -> list[SurfaceMergePair]:
    """
    识别地面道路中的真实同层浅角合流/分流对：
    - 仅匹配非桥梁道路，且一方端点落在另一方同层端点或中间节点附近（平面 < 1.8m, 高差 < 0.85m）；
    - 两臂在接点处的夹角 < 44°（涵盖沧白路 34.5° 匝道并道、解放东路 13.5° 汇入，避开正交三岔圆角路口）。
    """
    pairs: list[SurfaceMergePair] = []
    seen_keys: set[tuple[int, int]] = set()
    surface_entries = [e for e in road_index if not e[3]]

    for a_idx, a_hw, a_link, _, _, _, _, _, a_pts in surface_entries:
        if len(a_pts) < 2:
            continue
        a_len = _polyline_length_2d(a_pts)
        for a_at_start in (True, False):
            ep = a_pts[0] if a_at_start else a_pts[-1]
            a_dir = _endpoint_outgoing_dir(a_pts, a_at_start)
            if a_dir is None:
                continue
            for b_idx, b_hw, b_link, _, min_x, max_x, min_y, max_y, b_pts in surface_entries:
                if b_idx == a_idx or len(b_pts) < 2:
                    continue
                if ep[0] < min_x - 1.8 or ep[0] > max_x + 1.8 or ep[1] < min_y - 1.8 or ep[1] > max_y + 1.8:
                    continue
                key = (min(a_idx, b_idx), max(a_idx, b_idx))
                if key in seen_keys:
                    continue
                d, ox, oy, oz, btx, bty, b_conn_s = project_point_to_polyline(ep[0], ep[1], b_pts)
                if d >= 1.8 or abs(ep[2] - oz) >= 0.85:
                    continue

                b_at_start = math.hypot(ep[0] - b_pts[0][0], ep[1] - b_pts[0][1]) < 1.8
                b_at_end = math.hypot(ep[0] - b_pts[-1][0], ep[1] - b_pts[-1][1]) < 1.8
                if b_at_start or b_at_end:
                    # 两条道路端点直接相接时接受同向发散/汇聚的 Y 形合流（夹角 < 55°，含临江路/临江支路陡坡分叉），严格排除 180° 首尾串联直路
                    b_dir = _endpoint_outgoing_dir(b_pts, b_at_start)
                    if b_dir is None or (a_dir[0] * b_dir[0] + a_dir[1] * b_dir[1]) < 0.57:
                        continue
                else:
                    # 端点落在主路内部节点上时，需小夹角并入（< 44°）且排除发卡弯大角横交
                    if abs(a_dir[0] * btx + a_dir[1] * bty) < 0.72:
                        continue

                # 优先以非 link / 更宽 / 含内部接点 / 更长的道路作为主路，支路向主路高程面过渡
                b_is_endpoint = b_at_start or b_at_end
                b_len = _polyline_length_2d(b_pts)
                if a_link != b_link:
                    a_is_branch = a_link
                elif not b_is_endpoint:
                    a_is_branch = True
                elif abs(a_hw - b_hw) > 0.2:
                    a_is_branch = a_hw < b_hw
                else:
                    a_is_branch = a_len <= b_len

                if a_is_branch:
                    anc_d = _compute_branch_other_anchor_dist(a_idx, a_pts, a_at_start, b_idx, b_conn_s, road_index)
                    rad = min(36.0, anc_d * 0.42) if anc_d < 22.0 else 36.0
                    pairs.append(SurfaceMergePair(a_idx, b_idx, (ox, oy), a_at_start, b_conn_s, rad))
                    seen_keys.add(key)
                elif b_is_endpoint:
                    a_conn_s = 0.0 if a_at_start else a_len
                    anc_d = _compute_branch_other_anchor_dist(b_idx, b_pts, b_at_start, a_idx, a_conn_s, road_index)
                    rad = min(36.0, anc_d * 0.42) if anc_d < 22.0 else 36.0
                    pairs.append(SurfaceMergePair(b_idx, a_idx, (ox, oy), b_at_start, a_conn_s, rad))
                    seen_keys.add(key)

    return pairs


def apply_surface_merge_centerline_alignment(
    road_idx: int,
    work_pts: list[list[float]],
    half_w: float,
    merge_pairs: Sequence[SurfaceMergePair],
    road_index_by_id: dict[int, RoadFootprintEntry],
    sample_terrain_z: Callable[[float, float], float] | None = None,
) -> list[list[float]]:
    """
    在同层浅角合流交叠带内，将支路中心线高程按 C1 光滑权重对齐至主路高程面，
    彻底消除合流处 0.3~1.0m 的立坎跳阶与漏底；同时严禁压穿实测地形或拉低短衔接连杆的另一端锚点。
    """
    relevant = [mp for mp in merge_pairs if mp.branch_idx == road_idx]
    if not relevant or len(work_pts) < 2:
        return work_pts

    aligned = [list(p) for p in work_pts]
    n = len(aligned)
    cum_s = [0.0] * n
    for i in range(1, n):
        cum_s[i] = cum_s[i - 1] + math.hypot(aligned[i][0] - aligned[i - 1][0], aligned[i][1] - aligned[i - 1][1])
    total_len = cum_s[-1]

    for mp in relevant:
        main_entry = road_index_by_id.get(mp.main_idx)
        if main_entry is None:
            continue
        main_hw = main_entry[1]
        main_pts = main_entry[8]
        overlap_dist = half_w + main_hw + 0.65

        # 收集本支路除当前合流端点外的其他同层交叉锚点弧长，严禁将支路从已连接的另一路口/上幅节点拉脱
        other_anchor_s: list[float] = []
        for i in range(n):
            d_conn = cum_s[i] if mp.branch_at_start else (total_len - cum_s[i])
            if d_conn < 3.0:
                continue
            px_i, py_i, pz_i = aligned[i]
            hit_other_anchor = False
            for o_idx, _, _, _, min_x, max_x, min_y, max_y, o_pts in road_index_by_id.values():
                if o_idx == road_idx:
                    continue
                if px_i < min_x - 1.8 or px_i > max_x + 1.8 or py_i < min_y - 1.8 or py_i > max_y + 1.8:
                    continue
                if o_idx == mp.main_idx:
                    # 排除主路当前合流窗口，仅检测主路折返后的另一独立分支节点（如朝东路 U 形上幅节点）
                    o_cum = 0.0
                    for k in range(len(o_pts)):
                        if k > 0:
                            o_cum += math.hypot(o_pts[k][0] - o_pts[k - 1][0], o_pts[k][1] - o_pts[k - 1][1])
                        if abs(o_cum - mp.main_conn_s) <= 38.0:
                            continue
                        if math.hypot(px_i - o_pts[k][0], py_i - o_pts[k][1]) < 1.5 and abs(pz_i - o_pts[k][2]) < 0.5:
                            hit_other_anchor = True
                            break
                else:
                    if any(
                        math.hypot(px_i - op[0], py_i - op[1]) < 1.5 and abs(pz_i - op[2]) < 0.5
                        for op in o_pts
                    ):
                        hit_other_anchor = True
                if hit_other_anchor:
                    break
            if hit_other_anchor:
                other_anchor_s.append(d_conn)

        anchor_limit = min(other_anchor_s) if other_anchor_s else float("inf")

        # 仅投影至主路共享接点弧长 ±38m 窗口内，防止在发卡折返主路上误吸至另一错层分支
        main_window = (mp.main_conn_s - 38.0, mp.main_conn_s + 38.0)
        # 若支路另一路口锚点距合流点较近或两端同时合流，收窄对齐区间避免拉塌短连杆或挤压中段纵坡
        is_short_link = anchor_limit < 22.0
        has_dual_merges = len(relevant) >= 2
        if is_short_link:
            overlap_s_cap = min(4.5, anchor_limit * 0.25)
            fade_cap = min(5.0, anchor_limit * 0.30)
        elif has_dual_merges or anchor_limit < 45.0:
            overlap_s_cap = min(14.0, anchor_limit * 0.25)
            fade_cap = min(14.0, anchor_limit * 0.22)
        else:
            overlap_s_cap = min(34.0, anchor_limit * 0.45)
            fade_cap = 14.0
        proj_cache: list[tuple[float, float]] = []
        for i in range(n):
            d_main, oz, _ = project_point_to_road_plane(
                aligned[i][0], aligned[i][1], main_pts, s_window=main_window
            )
            proj_cache.append((d_main, oz))

        # 从合流端点连续向外扩展交叠区间，遇错层或分离即止，杜绝局部阈值硬切产生台阶断崖
        walk_order = range(n) if mp.branch_at_start else range(n - 1, -1, -1)
        max_overlap_s = 0.0
        for i in walk_order:
            dist_from_conn = cum_s[i] if mp.branch_at_start else (total_len - cum_s[i])
            d_main, oz = proj_cache[i]
            if dist_from_conn > overlap_s_cap or d_main > overlap_dist or abs(aligned[i][2] - oz) > 1.35:
                break
            max_overlap_s = dist_from_conn

        if max_overlap_s < 0.5:
            continue
        fade_span = min(fade_cap, max(3.0, anchor_limit - max_overlap_s))
        blend_end_s = min(anchor_limit, max_overlap_s + fade_span)

        raw_deltas = [0.0] * n
        anchored = [False] * n
        for i in range(n):
            dist_from_conn = cum_s[i] if mp.branch_at_start else (total_len - cum_s[i])
            if dist_from_conn >= blend_end_s - 1e-3:
                anchored[i] = True
                continue
            _, oz = proj_cache[i]
            orig_z = aligned[i][2]
            if dist_from_conn <= max_overlap_s:
                weight = 1.0
            else:
                weight = 1.0 - _smoothstep((dist_from_conn - max_overlap_s) / max(1e-4, blend_end_s - max_overlap_s))
            raw_deltas[i] = (oz - orig_z) * weight

        smooth_deltas = enforce_delta_slope_limit(raw_deltas, cum_s, anchored, max_grade=0.16)
        # 限制合流对齐后的总纵坡上限，避免两端对齐共同压缩中段高差形成 >0.45 陡坡
        orig_max_grade = 0.0
        for i in range(n - 1):
            hl = max(0.05, cum_s[i + 1] - cum_s[i])
            orig_max_grade = max(orig_max_grade, abs(aligned[i + 1][2] - aligned[i][2]) / hl)
        grade_limit = max(orig_max_grade + 0.03, 0.42)

        def max_grade_with_scale(scale: float) -> float:
            worst = 0.0
            for i in range(n - 1):
                hl = max(0.05, cum_s[i + 1] - cum_s[i])
                za = aligned[i][2] + smooth_deltas[i] * scale
                zb = aligned[i + 1][2] + smooth_deltas[i + 1] * scale
                worst = max(worst, abs(zb - za) / hl)
            return worst

        delta_scale = 1.0
        if max_grade_with_scale(1.0) > grade_limit:
            lo_s, hi_s = 0.0, 1.0
            for _ in range(12):
                mid_s = 0.5 * (lo_s + hi_s)
                if max_grade_with_scale(mid_s) <= grade_limit:
                    lo_s = mid_s
                else:
                    hi_s = mid_s
            delta_scale = lo_s

        for i in range(n):
            shift = smooth_deltas[i] * delta_scale
            if abs(shift) < 1e-6:
                continue
            orig_z = aligned[i][2]
            new_z = orig_z + shift
            if sample_terrain_z is not None and new_z < orig_z:
                terr_z = sample_terrain_z(aligned[i][0], aligned[i][1])
                new_z = max(new_z, min(orig_z, terr_z + 0.18))
            aligned[i][2] = new_z

    return aligned


def build_bridge_fork_pairs(road_index: Sequence[RoadFootprintEntry]) -> list[BridgeForkPair]:
    """识别共享同层端点的近平行小夹角高架桥梁分叉对（夹角 < 35°）"""
    bridges = [e for e in road_index if e[3] and len(e[8]) >= 2]
    pairs: list[BridgeForkPair] = []
    for i in range(len(bridges)):
        a_idx, _, _, _, _, _, _, _, a_pts = bridges[i]
        for j in range(i + 1, len(bridges)):
            b_idx, _, _, _, _, _, _, _, b_pts = bridges[j]
            for a_start, ea in ((True, a_pts[0]), (False, a_pts[-1])):
                for b_start, eb in ((True, b_pts[0]), (False, b_pts[-1])):
                    if math.hypot(ea[0] - eb[0], ea[1] - eb[1]) < 1.8 and abs(ea[2] - eb[2]) < 1.2:
                        da = _endpoint_outgoing_dir(a_pts, a_start)
                        db = _endpoint_outgoing_dir(b_pts, b_start)
                        if da is None or db is None:
                            continue
                        if da[0] * db[0] + da[1] * db[1] > 0.82:
                            pairs.append(BridgeForkPair(a_idx, b_idx, (ea[0], ea[1]), a_start, b_start))
    return pairs


def apply_bridge_fork_centerline_transition(
    road_idx: int,
    work_pts: list[list[float]],
    half_w: float,
    fork_pairs: Sequence[BridgeForkPair],
    road_index_by_id: dict[int, RoadFootprintEntry],
) -> list[list[float]]:
    """
    对共端小夹角高架桥梁分叉的鼻端重合区执行对称纵向平滑过渡：
    在两幅中心线横向拉开足够行车净距前避免骤然撕裂 1m+ 高差，再平滑收敛至各自精确终点高程。
    """
    relevant = [fp for fp in fork_pairs if fp.road_a == road_idx or fp.road_b == road_idx]
    if not relevant or len(work_pts) < 2:
        return work_pts

    aligned = [list(p) for p in work_pts]
    n = len(aligned)
    cum_s = [0.0] * n
    for i in range(1, n):
        cum_s[i] = cum_s[i - 1] + math.hypot(aligned[i][0] - aligned[i - 1][0], aligned[i][1] - aligned[i - 1][1])
    total_len = cum_s[-1]
    if total_len < 6.0:
        return aligned

    for fp in relevant:
        other_idx = fp.road_b if fp.road_a == road_idx else fp.road_a
        at_start = fp.a_at_start if fp.road_a == road_idx else fp.b_at_start
        other_entry = road_index_by_id.get(other_idx)
        if other_entry is None:
            continue
        other_hw = other_entry[1]
        other_pts = other_entry[8]
        # 在两幅尚未横向拉开至 3.2m 以上的前段分流鼻端平滑共面，后段 C1 回归各自端点高程
        nose_sep_limit = (half_w + other_hw) * 0.80
        max_blend_s = min(20.0, total_len * 0.72)
        for i in range(n):
            dist_from_conn = cum_s[i] if at_start else (total_len - cum_s[i])
            if dist_from_conn <= 1e-4 or dist_from_conn >= max_blend_s:
                continue
            d_other, _, _, oz, _, _, _ = project_point_to_polyline(aligned[i][0], aligned[i][1], other_pts)
            if d_other >= nose_sep_limit or abs(aligned[i][2] - oz) > 2.4:
                continue
            w_other = other_hw / (half_w + other_hw)
            lat_w = 1.0 - _smoothstep(max(0.0, (d_other - 1.2) / max(0.5, nose_sep_limit - 1.2)))
            end_w = 1.0 - _smoothstep(dist_from_conn / max_blend_s)
            blend = min(1.0, lat_w * end_w * w_other * 1.85)
            aligned[i][2] = aligned[i][2] + (oz - aligned[i][2]) * blend

    return aligned


def smooth_short_link_profile(
    work_pts: list[list[float]],
    is_link: bool,
    shared_ends_both: bool,
) -> list[list[float]]:
    """对两端均接同层道路的短陡联络线施加 C1 平滑纵坡，避免端点硬折角撕裂相邻主路路缘"""
    if not is_link or not shared_ends_both or len(work_pts) < 3:
        return work_pts
    cum_s = [0.0] * len(work_pts)
    for i in range(1, len(work_pts)):
        cum_s[i] = cum_s[i - 1] + math.hypot(
            work_pts[i][0] - work_pts[i - 1][0],
            work_pts[i][1] - work_pts[i - 1][1],
        )
    total_len = cum_s[-1]
    z0 = work_pts[0][2]
    z1 = work_pts[-1][2]
    if total_len < 6.0 or total_len > 26.0 or abs(z1 - z0) < 0.8:
        return work_pts
    out = [list(p) for p in work_pts]
    for i in range(1, len(out) - 1):
        u = cum_s[i] / total_len
        # 两端各保留 15% 齐平过渡带，使短陡联络线在离开主路宽度后再平稳坡降
        u_eff = _smoothstep((u - 0.15) / 0.70)
        out[i][2] = z0 + (z1 - z0) * u_eff
    return out
