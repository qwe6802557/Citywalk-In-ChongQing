"""错层短衔接坡道共面过渡规划与路缘纵坡平滑工具（消除坡脚折角卡车、上缘透缝与路缘突变断崖）"""

from dataclasses import dataclass
import math
from typing import Callable, Sequence

from .road_merge_blending import (
    Point3,
    RoadFootprintEntry,
    enforce_delta_slope_limit,
    project_point_to_polyline,
    project_point_to_road_plane,
)


@dataclass(frozen=True)
class CrossLevelRampSpan:
    """单段连接高低错层道路的短衔接坡道弧长与两端对齐目标"""

    s_start: float
    s_end: float
    lo_road_idx: int
    hi_road_idx: int
    climb_end_dist: float
    lo_flat_dist: float = 0.0


def _find_connecting_cross_road(
    road_idx: int,
    ep: Sequence[float],
    seg_dir: tuple[float, float],
    road_index: Sequence[RoadFootprintEntry],
) -> tuple[int, float] | None:
    """查找与坡道端点同层相交的大角/正交地面道路及其有效半宽"""
    ex, ey, ez = ep[0], ep[1], ep[2]
    best: tuple[int, float, float] | None = None
    for o_idx, o_hw, _, o_is_bridge, min_x, max_x, min_y, max_y, o_pts in road_index:
        if o_idx == road_idx or o_is_bridge:
            continue
        if ex < min_x - 2.0 or ex > max_x + 2.0 or ey < min_y - 2.0 or ey > max_y + 2.0:
            continue
        d, _, _, oz, tx, ty, _ = project_point_to_polyline(ex, ey, o_pts)
        if d >= 1.8 or abs(ez - oz) >= 0.55:
            continue
        dot_abs = abs(seg_dir[0] * tx + seg_dir[1] * ty)
        if dot_abs >= 0.72:
            continue
        if best is None or d < best[2]:
            best = (o_idx, o_hw, d)
    if best is None:
        return None
    return (best[0], best[1])


def detect_cross_level_ramp_spans(
    road_idx: int,
    cleaned_pts: Sequence[Sequence[float]],
    road_index: Sequence[RoadFootprintEntry] | None,
) -> list[CrossLevelRampSpan]:
    """识别连接两条错层地面道路的短跨接坡段（3.5~6.8m、高差 0.55~2.4m），避免被路口压平逻辑折断成陡坎且不影响 >6.8m 的常规坡面街区"""
    if road_index is None or road_idx < 0 or len(cleaned_pts) < 2:
        return []

    spans: list[CrossLevelRampSpan] = []
    cum_s = 0.0
    for k in range(len(cleaned_pts) - 1):
        a, b = cleaned_pts[k], cleaned_pts[k + 1]
        dx, dy = b[0] - a[0], b[1] - a[1]
        seg_l = math.hypot(dx, dy)
        s0, s1 = cum_s, cum_s + seg_l
        cum_s = s1
        if seg_l < 3.5 or seg_l > 6.8:
            continue
        dz = b[2] - a[2]
        if abs(dz) < 0.55 or abs(dz) > 2.4 or abs(dz) / seg_l < 0.14:
            continue
        ux, uy = dx / seg_l, dy / seg_l
        conn_a = _find_connecting_cross_road(road_idx, a, (ux, uy), road_index)
        conn_b = _find_connecting_cross_road(road_idx, b, (ux, uy), road_index)
        if conn_a is None or conn_b is None or conn_a[0] == conn_b[0]:
            continue

        lo_at_start = dz > 0.0
        lo_idx, lo_hw = conn_a if lo_at_start else conn_b
        hi_idx, hi_hw = conn_b if lo_at_start else conn_a
        # 高幅面向下幅侧通常已按错层退让收窄，计算其朝向坡道的实际缘宽，确保坡顶在进入高幅缘线前即已平顺齐平
        hi_facing = max(1.65, min(hi_hw, seg_l - lo_hw - 0.28))
        # 上坡终点略微越过上幅缘线 0.18m，且在低幅车行道内尽量保持齐平过渡段（上限坡率 0.44），避免坡脚楔入主路车道
        climb_end_dist = max(seg_l * 0.65, min(seg_l - 0.6, seg_l - hi_facing + 0.18))
        lo_flat_dist = min(lo_hw * 0.62, max(0.0, climb_end_dist - max(1.8, abs(dz) / 0.44)))
        spans.append(
            CrossLevelRampSpan(
                s_start=s0,
                s_end=s1,
                lo_road_idx=lo_idx,
                hi_road_idx=hi_idx,
                climb_end_dist=climb_end_dist,
                lo_flat_dist=lo_flat_dist,
            )
        )
    return spans


def _perp_dist_to_road_axis(px: float, py: float, pts: Sequence[Sequence[float]]) -> float:
    """计算点到道路最近段（含端段切线外推）的垂直距离，防止跨越尽头路端的坡道边缘被误算为沿坡抬升"""
    best_d = float("inf")
    best_perp = float("inf")
    for k in range(len(pts) - 1):
        a, b = pts[k], pts[k + 1]
        vx, vy = b[0] - a[0], b[1] - a[1]
        lsq = vx * vx + vy * vy
        if lsq < 1e-8:
            continue
        u_raw = ((px - a[0]) * vx + (py - a[1]) * vy) / lsq
        t = max(0.0, min(1.0, u_raw))
        ox = a[0] + vx * t
        oy = a[1] + vy * t
        d = math.hypot(px - ox, py - oy)
        if d < best_d:
            best_d = d
            best_perp = abs((px - a[0]) * vy - (py - a[1]) * vx) / math.sqrt(lsq)
    return best_perp


def evaluate_ramp_span_height(
    span: CrossLevelRampSpan,
    cur_s: float,
    px: float,
    py: float,
    road_index_by_id: dict[int, RoadFootprintEntry],
) -> float | None:
    """按两端错层道路纵坡平面线性插值计算衔接坡道指定平面点高程，保证两端全宽平顺齐平且坡率恒定"""
    if cur_s < span.s_start - 1e-3 or cur_s > span.s_end + 1e-3:
        return None
    lo_entry = road_index_by_id.get(span.lo_road_idx)
    hi_entry = road_index_by_id.get(span.hi_road_idx)
    if lo_entry is None or hi_entry is None:
        return None

    d_from_lo = _perp_dist_to_road_axis(px, py, lo_entry[8])
    u = max(0.0, min(1.0, (d_from_lo - span.lo_flat_dist) / max(0.5, span.climb_end_dist - span.lo_flat_dist)))
    _, z_lo, _ = project_point_to_road_plane(px, py, lo_entry[8])
    _, z_hi, _ = project_point_to_road_plane(px, py, hi_entry[8])
    return z_lo + (z_hi - z_lo) * u


def apply_cross_level_ramp_centerline(
    work_pts: list[list[float]],
    spans: Sequence[CrossLevelRampSpan],
    road_index_by_id: dict[int, RoadFootprintEntry],
) -> list[list[float]]:
    """将跨接错层短坡道的细分中心线更新为恒定平滑坡面，使坡顶在上幅路缘处即达到齐平高程"""
    if not spans or len(work_pts) < 2:
        return work_pts
    out = [list(p) for p in work_pts]
    cum_s = [0.0] * len(out)
    for i in range(1, len(out)):
        cum_s[i] = cum_s[i - 1] + math.hypot(out[i][0] - out[i - 1][0], out[i][1] - out[i - 1][1])
    for i, pt in enumerate(out):
        for span in spans:
            z_ramp = evaluate_ramp_span_height(span, cum_s[i], pt[0], pt[1], road_index_by_id)
            if z_ramp is not None:
                pt[2] = z_ramp
                break
    return out


def compute_ramp_side_bot_z(
    spans: Sequence[CrossLevelRampSpan],
    cum_s: Sequence[float],
    edge_pts: Sequence[Point3],
    road_index_by_id: dict[int, RoadFootprintEntry],
    sample_terrain_min_z: Callable[[float, float], float] | None,
    base_thickness: float,
) -> list[float]:
    """为错层短衔接坡道的斜向两侧计算深扎下幅路面/地表的实心翼墙底高，彻底封堵坡侧三角透空"""
    n = len(edge_pts)
    bot_z = [pt[2] - base_thickness for pt in edge_pts]
    if not spans:
        return bot_z

    for i in range(n):
        s_i = cum_s[i]
        pt = edge_pts[i]
        for span in spans:
            if span.s_start - 0.15 <= s_i <= span.s_end + 0.15:
                lo_entry = road_index_by_id.get(span.lo_road_idx)
                ground_floor = pt[2] - base_thickness
                if lo_entry is not None:
                    _, z_lo, _ = project_point_to_road_plane(pt[0], pt[1], lo_entry[8])
                    ground_floor = min(ground_floor, z_lo - 0.22)
                if sample_terrain_min_z is not None:
                    ground_floor = min(ground_floor, sample_terrain_min_z(pt[0], pt[1]) - 0.35)
                # 仅封堵真实落差（<= 2.6m），避免深穿不存在的低层结构
                bot_z[i] = max(pt[2] - 2.6, ground_floor)
                break
    return bot_z


def smooth_ribbon_edge_elevations(
    center: Sequence[Point3],
    left: list[Point3],
    right: list[Point3],
    cum_s: Sequence[float],
    pinned_mask: Sequence[bool] | None = None,
    max_delta_grade: float = 0.20,
    max_abs_grade: float = 0.48,
) -> tuple[list[Point3], list[Point3]]:
    """对路口边角压平后的左右路缘偏移量做双向坡率限幅，并限制非固定路缘的总纵坡防止斜向扭面导致法向过陡"""
    n = len(center)
    if n < 2:
        return (left, right)

    out_sides: list[list[Point3]] = []
    for side_pts in (left, right):
        deltas = [side_pts[i][2] - center[i][2] for i in range(n)]
        # 未被路口压平修改且非固定坡段的顶点保持零偏置锚定，但深压平接点（<-1.0m）外侧 2 顶点允许平滑过渡淡出，避免硬拉抬高产生 overhang 台阶
        strong_drop = [deltas[i] < -1.0 for i in range(n)]
        anchored = [
            (abs(deltas[i]) < 1e-4)
            and not (pinned_mask is not None and pinned_mask[i])
            and not any(strong_drop[j] for j in range(max(0, i - 2), min(n, i + 3)))
            for i in range(n)
        ]
        # 若顶点属于跨层坡道固定段则保留其精确共面偏置
        if pinned_mask is not None:
            for i in range(n):
                if pinned_mask[i]:
                    anchored[i] = False
        smoothed = enforce_delta_slope_limit(deltas, cum_s, anchored, max_delta_grade)
        edge_z = [center[i][2] + smoothed[i] for i in range(n)]
        # 对被路口压平偏置的路缘施加总纵坡上限约束，避免坡路叠加扭偏将三角面法向压低至不可行驶阈值以下
        for _ in range(2):
            for i in range(1, n):
                if anchored[i] or (pinned_mask is not None and pinned_mask[i]):
                    continue
                ds = max(0.05, cum_s[i] - cum_s[i - 1])
                c_grade = abs(center[i][2] - center[i - 1][2]) / ds
                step = max(max_abs_grade, c_grade) * ds
                lo, hi = edge_z[i - 1] - step, edge_z[i - 1] + step
                if edge_z[i] < lo:
                    edge_z[i] = lo
                elif edge_z[i] > hi:
                    edge_z[i] = hi
            for i in range(n - 2, -1, -1):
                if anchored[i] or (pinned_mask is not None and pinned_mask[i]):
                    continue
                ds = max(0.05, cum_s[i + 1] - cum_s[i])
                c_grade = abs(center[i + 1][2] - center[i][2]) / ds
                step = max(max_abs_grade, c_grade) * ds
                lo, hi = edge_z[i + 1] - step, edge_z[i + 1] + step
                if edge_z[i] < lo:
                    edge_z[i] = lo
                elif edge_z[i] > hi:
                    edge_z[i] = hi
        # 对急弯内缘水平弧长被大幅压缩导致局部纵坡 >0.45 的非固定边沿，按真实边长在局部窗口内重新线性分配高程
        edge_s = [0.0] * n
        for i in range(1, n):
            edge_s[i] = edge_s[i - 1] + math.hypot(
                side_pts[i][0] - side_pts[i - 1][0],
                side_pts[i][1] - side_pts[i - 1][1],
            )
        for _ in range(3):
            adjusted = False
            for i in range(n - 1):
                ds_e = edge_s[i + 1] - edge_s[i]
                if ds_e <= 0.02 or abs(edge_z[i + 1] - edge_z[i]) / ds_e <= 0.45:
                    continue
                if pinned_mask is not None and (pinned_mask[i] or pinned_mask[i + 1]):
                    continue
                lo_i, hi_i = i, i + 1
                while lo_i > 0 and (pinned_mask is None or not pinned_mask[lo_i]):
                    lo_i -= 1
                    span_s = edge_s[hi_i] - edge_s[lo_i]
                    if span_s > 0.05 and abs(edge_z[hi_i] - edge_z[lo_i]) / span_s <= 0.45:
                        break
                    if i - lo_i >= 4:
                        break
                while hi_i < n - 1 and (pinned_mask is None or not pinned_mask[hi_i]):
                    hi_i += 1
                    span_s = edge_s[hi_i] - edge_s[lo_i]
                    if span_s > 0.05 and abs(edge_z[hi_i] - edge_z[lo_i]) / span_s <= 0.45:
                        break
                    if hi_i - (i + 1) >= 4:
                        break
                total_span = edge_s[hi_i] - edge_s[lo_i]
                if total_span <= 0.05:
                    continue
                za, zb = edge_z[lo_i], edge_z[hi_i]
                for m in range(lo_i + 1, hi_i):
                    if pinned_mask is not None and pinned_mask[m]:
                        continue
                    edge_z[m] = za + (zb - za) * ((edge_s[m] - edge_s[lo_i]) / total_span)
                adjusted = True
            if not adjusted:
                break
        if pinned_mask is not None:
            for i in range(n):
                if pinned_mask[i]:
                    edge_z[i] = center[i][2] + deltas[i]
        out_sides.append([(side_pts[i][0], side_pts[i][1], edge_z[i]) for i in range(n)])
    return (out_sides[0], out_sides[1])
