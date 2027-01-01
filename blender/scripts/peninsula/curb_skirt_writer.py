"""连续落地混凝土路缘挡墙构建器（路口圆角外弧收边与全城暴露路缘补墙）"""

from dataclasses import dataclass
import math
from typing import Callable, Sequence

from .fillet_geometry import (
    Point2,
    Point3,
    dist_point_to_segment_2d,
    point_in_quad_2d,
    point_near_building,
)
from .road_ribbon_builder import RoadFootprintEntry
from .runtime_wall_coverage import build_runtime_wall_buckets
from .t_junction_fillets import FilletPatchPlan, SurfaceRoadCurbs

# 混凝土路缘挡墙截面参数：内缘缩入沥青板底避让顶面，外缘微挑 4.5cm 完整包裹 18cm 沥青侧边并带轻微收坡
_CURB_TOP_DROP = 0.025
_CURB_IN_OFFSET = 0.06
_CURB_OUT_TOP_OFFSET = 0.045
_CURB_OUT_BOT_OFFSET = 0.085
_CURB_TERRAIN_BURY = 0.35
_CURB_MIN_HEIGHT = 0.25
_CURB_MIN_CLEAR = 0.16
_CURB_MAX_CLEAR = 1.15
_CITY_CURB_MIN_CLEAR = 0.20
_CITY_CURB_MAX_CLEAR = 3.60
_CITY_CURB_MIN_RUN_LEN = 2.0
_CITY_CURB_COLLIDER_MIN_H = 0.40
_CITY_WORLD_LIMIT = 888.0
_LOWER_ROAD_HEADROOM = 4.2


@dataclass(frozen=True)
class CurbSkirtChainSummary:
    """已写入混凝土网格的连续路缘挡墙链条记录（供生产几何验收直接读取）"""

    points: list[Point3]
    bot_z: list[float]
    out_normals: list[Point2]
    is_closed: bool


def _build_synced_curb_quad_index(
    synced_curbs: Sequence[SurfaceRoadCurbs],
) -> list[tuple[int, float, float, float, float, list[tuple[Point3, Point3, Point3, Point3, float]]]]:
    """为已收窄同步的地面道路建立真实有效路面四边形索引，供裙墙精准避让实际车道而不被已退让的原始宽度误阻"""
    out = []
    for rc in synced_curbs:
        n = len(rc.left)
        if n < 2:
            continue
        quads: list[tuple[Point3, Point3, Point3, Point3, float]] = []
        min_x = float("inf")
        max_x = float("-inf")
        min_y = float("inf")
        max_y = float("-inf")
        cum = 0.0
        for k in range(n - 1):
            al, bl = rc.left[k], rc.left[k + 1]
            ar, br = rc.right[k], rc.right[k + 1]
            seg_l = math.hypot(rc.center[k + 1][0] - rc.center[k][0], rc.center[k + 1][1] - rc.center[k][1])
            mid_s = cum + 0.5 * seg_l
            cum += seg_l
            quads.append((ar, br, bl, al, mid_s))
            for pt in (al, bl, ar, br):
                if pt[0] < min_x:
                    min_x = pt[0]
                if pt[0] > max_x:
                    max_x = pt[0]
                if pt[1] < min_y:
                    min_y = pt[1]
                if pt[1] > max_y:
                    max_y = pt[1]
        out.append((rc.road_idx, min_x - 0.3, max_x + 0.3, min_y - 0.3, max_y + 0.3, quads))
    return out


def _blocks_actual_road(
    cur_road_idx: int,
    cur_s: float | None,
    px: float,
    py: float,
    pz_top: float,
    pz_bot: float,
    road_index: Sequence[RoadFootprintEntry],
    synced_quad_index: Sequence[
        tuple[int, float, float, float, float, list[tuple[Point3, Point3, Point3, Point3, float]]]
    ],
    lower_headroom: float = 0.35,
    upper_pad: float = 0.60,
) -> bool:
    """按地面道路真实内收后路面四边形与高架桥梁包络判断是否侵入实际通行车道或下穿净空"""
    for o_idx, min_x, max_x, min_y, max_y, quads in synced_quad_index:
        is_self = o_idx == cur_road_idx
        if is_self and cur_s is None:
            continue
        if px < min_x or px > max_x or py < min_y or py > max_y:
            continue
        for ar, br, bl, al, mid_s in quads:
            oz = 0.25 * (ar[2] + br[2] + bl[2] + al[2])
            if is_self and cur_s is not None and (
                abs(mid_s - cur_s) < 2.0 or (abs(mid_s - cur_s) < 24.0 and oz > pz_top - 0.28)
            ):
                continue
            if (
                px < min(ar[0], br[0], bl[0], al[0]) - 0.12
                or px > max(ar[0], br[0], bl[0], al[0]) + 0.12
                or py < min(ar[1], br[1], bl[1], al[1]) - 0.12
                or py > max(ar[1], br[1], bl[1], al[1]) + 0.12
            ):
                continue
            if point_in_quad_2d(px, py, ar, br, bl, al, inset=0.0):
                if pz_bot - lower_headroom <= oz <= pz_top + upper_pad:
                    return True
    for o_idx, o_half_w, _, o_is_bridge, min_x, max_x, min_y, max_y, o_pts in road_index:
        if not o_is_bridge or o_idx == cur_road_idx:
            continue
        if px < min_x - 0.5 or px > max_x + 0.5 or py < min_y - 0.5 or py > max_y + 0.5:
            continue
        lim = o_half_w + 0.25
        for k in range(len(o_pts) - 1):
            d, t = dist_point_to_segment_2d(px, py, o_pts[k], o_pts[k + 1])
            if d < lim:
                oz = o_pts[k][2] + (o_pts[k + 1][2] - o_pts[k][2]) * t
                if pz_bot - lower_headroom <= oz <= pz_top + 0.60:
                    return True
    return False


def _pt3_close(a: Point3, b: Point3, tol: float = 2e-3) -> bool:
    return math.hypot(a[0] - b[0], a[1] - b[1]) <= tol and abs(a[2] - b[2]) <= tol


def _stitch_oriented_polylines(pieces: Sequence[list[Point3]]) -> list[tuple[list[Point3], bool]]:
    """将共端点的外弧与相邻直路路缘折线头尾拼合为连续链条，消除弧端接缝与多余端盖"""
    remaining = [list(p) for p in pieces if len(p) >= 2]
    chains: list[tuple[list[Point3], bool]] = []

    while remaining:
        chain = remaining.pop(0)
        progressed = True
        while progressed:
            progressed = False
            for idx, piece in enumerate(remaining):
                if _pt3_close(chain[-1], piece[0]):
                    chain.extend(piece[1:])
                    remaining.pop(idx)
                    progressed = True
                    break
                if _pt3_close(piece[-1], chain[0]):
                    chain = piece[:-1] + chain
                    remaining.pop(idx)
                    progressed = True
                    break

        is_closed = len(chain) >= 4 and _pt3_close(chain[0], chain[-1])
        if is_closed:
            chain.pop()
        chains.append((chain, is_closed))

    return chains


def _compute_right_miter_normals(pts: Sequence[Point3], is_closed: bool) -> list[Point2]:
    """计算折线各顶点限幅右手法线（指向道路外侧），保证急弯与弧端转折平滑无尖刺"""
    n = len(pts)
    min_pts = 3 if is_closed else 2
    if n < min_pts:
        raise ValueError(f"路缘折线顶点数不足: count={n}, is_closed={is_closed}")
    seg_normals: list[Point2] = []
    seg_count = n if is_closed else n - 1
    for i in range(seg_count):
        a = pts[i]
        b = pts[(i + 1) % n]
        dx, dy = b[0] - a[0], b[1] - a[1]
        seg_l = math.hypot(dx, dy)
        if not math.isfinite(seg_l) or seg_l < 1e-6:
            raise ValueError(f"路缘折线第 {i} 条边退化: a={a}, b={b}, len={seg_l}")
        seg_normals.append((dy / seg_l, -dx / seg_l))

    out: list[Point2] = []
    for i in range(n):
        if not is_closed and i == 0:
            out.append(seg_normals[0])
            continue
        if not is_closed and i == n - 1:
            out.append(seg_normals[-1])
            continue
        n_prev = seg_normals[(i - 1) % seg_count]
        n_next = seg_normals[i % seg_count]
        bx, by = n_prev[0] + n_next[0], n_prev[1] + n_next[1]
        bl = math.hypot(bx, by)
        if bl < 1e-5:
            out.append(n_next)
        else:
            mx, my = bx / bl, by / bl
            cos_half = max(0.55, mx * n_next[0] + my * n_next[1])
            scale = min(1.25, 1.0 / cos_half)
            out.append((mx * scale, my * scale))
    return out


def _simplify_citywide_chain(
    pts: list[Point3],
    is_closed: bool,
    sample_terrain_min_z: Callable[[float, float], float],
) -> list[Point3]:
    """合并全城直路裙墙上的共线冗余细分节点（仅在平面、顶高与地形底高均严格线性时合并），瘦身网格且零形变"""
    if is_closed or len(pts) <= 2:
        return pts
    terr = [sample_terrain_min_z(p[0], p[1]) for p in pts]
    kept: list[Point3] = [pts[0]]
    kept_terr: list[float] = [terr[0]]
    anchor = 0

    for i in range(1, len(pts) - 1):
        a = kept[-1]
        b = pts[i + 1]
        ta = kept_terr[-1]
        tb = terr[i + 1]
        dx, dy = b[0] - a[0], b[1] - a[1]
        seg_l = math.hypot(dx, dy)
        if seg_l < 1e-4 or seg_l > 16.0:
            kept.append(pts[i])
            kept_terr.append(terr[i])
            anchor = i
            continue

        all_linear = True
        for k in range(anchor + 1, i + 1):
            p = pts[k]
            f = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (seg_l * seg_l)
            if f <= 0.0 or f >= 1.0:
                all_linear = False
                break
            px = a[0] + dx * f
            py = a[1] + dy * f
            pz = a[2] + (b[2] - a[2]) * f
            tz = ta + (tb - ta) * f
            if math.hypot(p[0] - px, p[1] - py) > 0.02 or abs(p[2] - pz) > 0.015 or abs(terr[k] - tz) > 0.06:
                all_linear = False
                break
        if not all_linear:
            kept.append(pts[i])
            kept_terr.append(terr[i])
            anchor = i

    kept.append(pts[-1])
    return kept


def _covered_by_runtime_wall(
    buckets: dict[tuple[int, int], list],
    cell: float,
    mx: float,
    my: float,
    mz: float,
    ox: float | None = None,
    oy: float | None = None,
    end_pad: float = 0.05,
    max_perp_dist: float = 0.55,
) -> bool:
    segs = buckets.get((int(math.floor(mx / cell)), int(math.floor(my / cell))))
    if not segs:
        return False
    for ax, ay, az, bx, by, bz, wnx, wny in segs:
        vx, vy = bx - ax, by - ay
        lsq = vx * vx + vy * vy
        if lsq < 1e-8:
            continue
        seg_l = math.sqrt(lsq)
        u_raw = ((mx - ax) * vx + (my - ay) * vy) / lsq
        if u_raw < -end_pad / seg_l or u_raw > 1.0 + end_pad / seg_l:
            continue
        t = max(0.0, min(1.0, u_raw))
        px, py = ax + vx * t, ay + vy * t
        if math.hypot(mx - px, my - py) < max_perp_dist:
            wz = az + (bz - az) * t
            if abs(mz - wz) < 1.35:
                if ox is None or oy is None or (ox * wnx + oy * wny) > 0.2:
                    return True
    return False


def _emit_curb_skirt_chains(
    bm_concrete,
    pieces: Sequence[list[Point3]],
    sample_terrain_min_z: Callable[[float, float], float],
    simplify_collinear: bool = False,
    bm_col=None,
) -> list[CurbSkirtChainSummary]:
    """将已定向的路缘折线片段拼合为连续闭合三棱柱混凝土挡墙并写入目标 BMesh，高坎段同步写入碰撞外立面防穿"""
    stitched = _stitch_oriented_polylines(pieces)
    summaries: list[CurbSkirtChainSummary] = []

    for raw_pts, is_closed in stitched:
        pts: list[Point3] = [raw_pts[0]]
        for pt in raw_pts[1:]:
            if math.hypot(pt[0] - pts[-1][0], pt[1] - pts[-1][1]) > 1e-4:
                pts.append(pt)
        if is_closed and len(pts) >= 2 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) <= 1e-4:
            pts.pop()
        if len(pts) < (3 if is_closed else 2):
            continue
        if simplify_collinear:
            pts = _simplify_citywide_chain(pts, is_closed, sample_terrain_min_z)

        normals = _compute_right_miter_normals(pts, is_closed)
        in_top_v = []
        out_top_v = []
        out_bot_v = []
        col_top_pts: list[Point3] = []
        col_bot_pts: list[Point3] = []
        bot_z_list: list[float] = []

        for pt, (ox, oy) in zip(pts, normals):
            top_z = pt[2] - _CURB_TOP_DROP
            out_tx = pt[0] + ox * _CURB_OUT_TOP_OFFSET
            out_ty = pt[1] + oy * _CURB_OUT_TOP_OFFSET
            out_bx = pt[0] + ox * _CURB_OUT_BOT_OFFSET
            out_by = pt[1] + oy * _CURB_OUT_BOT_OFFSET
            terr_z = min(sample_terrain_min_z(pt[0], pt[1]), sample_terrain_min_z(out_bx, out_by))
            z_bot = min(pt[2] - _CURB_MIN_HEIGHT, terr_z - _CURB_TERRAIN_BURY)
            bot_z_list.append(z_bot)

            in_top_v.append(bm_concrete.verts.new((pt[0] - ox * _CURB_IN_OFFSET, pt[1] - oy * _CURB_IN_OFFSET, top_z)))
            out_top_v.append(bm_concrete.verts.new((out_tx, out_ty, top_z)))
            out_bot_v.append(bm_concrete.verts.new((out_bx, out_by, z_bot)))
            col_top_pts.append((out_tx, out_ty, top_z))
            col_bot_pts.append((out_bx, out_by, z_bot))

        n = len(pts)
        seg_count = n if is_closed else n - 1
        for i in range(seg_count):
            ni = (i + 1) % n
            bm_concrete.faces.new((in_top_v[i], out_top_v[i], out_top_v[ni], in_top_v[ni]))
            f_out = bm_concrete.faces.new((out_top_v[i], out_bot_v[i], out_bot_v[ni], out_top_v[ni]))
            f_out.normal_update()
            ox_m = 0.5 * (normals[i][0] + normals[ni][0])
            oy_m = 0.5 * (normals[i][1] + normals[ni][1])
            if f_out.normal.x * ox_m + f_out.normal.y * oy_m < 0.0:
                f_out.normal_flip()
            bm_concrete.faces.new((out_bot_v[i], in_top_v[i], in_top_v[ni], out_bot_v[ni]))

            if bm_col is not None and max(
                col_top_pts[i][2] - col_bot_pts[i][2],
                col_top_pts[ni][2] - col_bot_pts[ni][2],
            ) >= _CITY_CURB_COLLIDER_MIN_H + _CURB_TERRAIN_BURY:
                cv0 = bm_col.verts.new(col_top_pts[i])
                cv1 = bm_col.verts.new(col_bot_pts[i])
                cv2 = bm_col.verts.new(col_bot_pts[ni])
                cv3 = bm_col.verts.new(col_top_pts[ni])
                cf = bm_col.faces.new((cv0, cv1, cv2, cv3))
                cf.normal_update()
                if cf.normal.x * ox_m + cf.normal.y * oy_m < 0.0:
                    cf.normal_flip()

        if not is_closed:
            bm_concrete.faces.new((in_top_v[0], out_bot_v[0], out_top_v[0]))
            bm_concrete.faces.new((in_top_v[-1], out_top_v[-1], out_bot_v[-1]))

        summaries.append(
            CurbSkirtChainSummary(
                points=pts,
                bot_z=bot_z_list,
                out_normals=normals,
                is_closed=is_closed,
            )
        )

    return summaries


def _collect_exposed_straight_curb_pieces(
    plans: Sequence[FilletPatchPlan],
    synced_curbs: Sequence[SurfaceRoadCurbs],
    road_index: Sequence[RoadFootprintEntry],
    buildings: Sequence[dict],
    sample_terrain_min_z: Callable[[float, float], float],
    runtime_wall_buckets: dict[tuple[int, int], list] | None = None,
    wall_cell: float = 12.0,
) -> list[list[Point3]]:
    """沿已处理三岔路口的各圆角弧端向外搜寻相邻直路实际悬空缺口段，自动避让路口、建筑、接地段与既有高挡墙"""
    by_idx = {rc.road_idx: rc for rc in synced_curbs}
    synced_quad_index = _build_synced_curb_quad_index(synced_curbs)
    by_road_side: dict[tuple[int, str], list[tuple[bool, int]]] = {}
    for plan in plans:
        for att in plan.attachments:
            by_road_side.setdefault((att.road_idx, att.side), []).append((att.at_start, att.t_vertex_idx))

    pieces: list[list[Point3]] = []
    for (road_idx, side), att_list in by_road_side.items():
        rc = by_idx[road_idx]
        pts = rc.left if side == "left" else rc.right
        n_segs = len(pts) - 1
        if n_segs < 1:
            continue

        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        min_x, max_x = min(xs) - 6.0, max(xs) + 6.0
        min_y, max_y = min(ys) - 6.0, max(ys) + 6.0
        local_buildings = [
            b for b in buildings
            if any(min_x <= bp[0] <= max_x and min_y <= bp[1] <= max_y for bp in b["footprint"])
        ]

        protected = [False] * n_segs
        for at_start, t_idx in att_list:
            if at_start:
                for i in range(0, min(n_segs, t_idx)):
                    protected[i] = True
            else:
                for i in range(max(0, t_idx), n_segs):
                    protected[i] = True

        active = [False] * n_segs
        for at_start, t_idx in att_list:
            seg_iter = range(t_idx, n_segs) if at_start else range(t_idx - 1, -1, -1)
            walled_len = 0.0
            for seg_i in seg_iter:
                if protected[seg_i]:
                    break
                a, b = pts[seg_i], pts[seg_i + 1]
                mx, my, mz = 0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]), 0.5 * (a[2] + b[2])
                dx, dy = b[0] - a[0], b[1] - a[1]
                sl = math.hypot(dx, dy)
                if sl < 1e-5:
                    continue
                ox, oy = (-dy / sl, dx / sl) if side == "left" else (dy / sl, -dx / sl)
                ox_pt, oy_pt = mx + ox * _CURB_OUT_BOT_OFFSET, my + oy * _CURB_OUT_BOT_OFFSET
                if runtime_wall_buckets is not None and _covered_by_runtime_wall(
                    runtime_wall_buckets, wall_cell, mx, my, mz, ox, oy
                ):
                    # 接入运行时砂岩堡坎后仅保留最短衔接过渡段（<=1.1m），保证弧端闭合且不沿长直路叠墙穿面
                    active[seg_i] = True
                    walled_len += sl
                    if walled_len >= 1.1:
                        break
                    continue
                terr_z = min(sample_terrain_min_z(mx, my), sample_terrain_min_z(ox_pt, oy_pt))
                clear = mz - terr_z
                if clear <= _CURB_MIN_CLEAR or clear >= _CURB_MAX_CLEAR:
                    break
                z_bot = min(mz - _CURB_MIN_HEIGHT, terr_z - _CURB_TERRAIN_BURY)
                if _blocks_actual_road(
                    road_idx,
                    None,
                    ox_pt,
                    oy_pt,
                    mz,
                    z_bot,
                    road_index,
                    synced_quad_index,
                    lower_headroom=_LOWER_ROAD_HEADROOM,
                ):
                    # 若整段中点侵入邻路但起端仍悬空暴露，沿段长二分裁切至邻路边缘以封堵弧端旁空隙
                    p_from = a if at_start else b
                    p_to = b if at_start else a
                    lo_f, hi_f = 0.0, 1.0
                    for _ in range(8):
                        mid_f = 0.5 * (lo_f + hi_f)
                        fx = p_from[0] + (p_to[0] - p_from[0]) * mid_f
                        fy = p_from[1] + (p_to[1] - p_from[1]) * mid_f
                        fz = p_from[2] + (p_to[2] - p_from[2]) * mid_f
                        fx_out, fy_out = fx + ox * _CURB_OUT_BOT_OFFSET, fy + oy * _CURB_OUT_BOT_OFFSET
                        ft_z = min(sample_terrain_min_z(fx, fy), sample_terrain_min_z(fx_out, fy_out))
                        f_bot = min(fz - _CURB_MIN_HEIGHT, ft_z - _CURB_TERRAIN_BURY)
                        if _blocks_actual_road(
                            road_idx,
                            None,
                            fx_out,
                            fy_out,
                            fz,
                            f_bot,
                            road_index,
                            synced_quad_index,
                            lower_headroom=_LOWER_ROAD_HEADROOM,
                            upper_pad=0.22,
                        ):
                            hi_f = mid_f
                        else:
                            lo_f = mid_f
                    if lo_f * sl >= 0.35:
                        p_end: Point3 = (
                            p_from[0] + (p_to[0] - p_from[0]) * lo_f,
                            p_from[1] + (p_to[1] - p_from[1]) * lo_f,
                            p_from[2] + (p_to[2] - p_from[2]) * lo_f,
                        )
                        if not point_near_building(
                            p_end[0] + ox * _CURB_OUT_BOT_OFFSET,
                            p_end[1] + oy * _CURB_OUT_BOT_OFFSET,
                            local_buildings,
                            margin=0.05,
                        ):
                            stub = [p_from, p_end] if at_start else [p_end, p_from]
                            if side == "left":
                                stub.reverse()
                            pieces.append(stub)
                    break
                if point_near_building(ox_pt, oy_pt, local_buildings, margin=0.05):
                    break
                active[seg_i] = True

        run_start = -1
        for i in range(n_segs + 1):
            if i < n_segs and active[i]:
                if run_start < 0:
                    run_start = i
            elif run_start >= 0:
                seg_pts = list(pts[run_start : i + 1])
                if side == "left":
                    seg_pts.reverse()
                pieces.append(seg_pts)
                run_start = -1

    return pieces


def append_junction_curb_skirts(
    bm_concrete,
    plans: Sequence[FilletPatchPlan],
    synced_curbs: Sequence[SurfaceRoadCurbs],
    road_names_by_idx: dict[int, str],
    road_index: Sequence[RoadFootprintEntry],
    buildings: Sequence[dict],
    sample_terrain_min_z: Callable[[float, float], float],
    sample_terrain_col_z: Callable[[float, float], float],
    water_z: float,
) -> tuple[list[CurbSkirtChainSummary], dict[tuple[int, int], list]]:
    """
    为已处理地面三岔路口的外弧及相邻悬空直路暴露边生成连续闭合三棱柱混凝土路缘挡墙：
    - 复用现有 Vis_Bridge_Piers 混凝土合批（0 额外 Draw Call、三轴盒投影 UV 零纵向拉丝）
    - 底边扎入实际可见三角地形最低高程以下 0.35m，接入运行时堡坎时及时收边杜绝叠墙与穿面
    """
    connected_ends_map = _build_connected_endpoints(road_index)
    runtime_wall_buckets = build_runtime_wall_buckets(
        road_index,
        road_names_by_idx,
        connected_ends_map,
        buildings,
        sample_terrain_min_z,
        sample_terrain_col_z,
        water_z,
        bucket_cell=12.0,
    )
    pieces: list[list[Point3]] = []
    for plan in plans:
        arc_pts = [plan.ring[i] for i in plan.arc_indices]
        if len(arc_pts) >= 2:
            pieces.append(arc_pts)

    pieces.extend(
        _collect_exposed_straight_curb_pieces(
            plans,
            synced_curbs,
            road_index,
            buildings,
            sample_terrain_min_z,
            runtime_wall_buckets=runtime_wall_buckets,
            wall_cell=12.0,
        )
    )
    chains = _emit_curb_skirt_chains(
        bm_concrete,
        pieces,
        sample_terrain_min_z,
        simplify_collinear=False,
    )
    return (chains, runtime_wall_buckets)


def _endpoint_outgoing_dir_2d(pts: Sequence[Sequence[float]], at_start: bool) -> tuple[float, float] | None:
    p0 = pts[0] if at_start else pts[-1]
    step = 1 if at_start else -1
    idx = 1 if at_start else len(pts) - 2
    while 0 <= idx < len(pts):
        dx = pts[idx][0] - p0[0]
        dy = pts[idx][1] - p0[1]
        l = math.hypot(dx, dy)
        if l >= 0.5:
            return (dx / l, dy / l)
        idx += step
    return None


def _build_connected_endpoints(
    road_index: Sequence[RoadFootprintEntry],
) -> dict[int, list[tuple[int, float, float]]]:
    """复现 RoadRetainingWallBuilder.ts 的同走廊顺直首尾衔接表（仅豁免近似 180° 顺接，不放行岔口交叉臂）"""
    connected: dict[int, list[tuple[int, float, float]]] = {}
    n = len(road_index)
    for i in range(n):
        a_idx, _, _, _, _, _, _, _, a_pts = road_index[i]
        a_ends = ((True, a_pts[0]), (False, a_pts[-1]))
        for j in range(i + 1, n):
            b_idx, _, _, _, _, _, _, _, b_pts = road_index[j]
            b_ends = ((True, b_pts[0]), (False, b_pts[-1]))
            for a_start, ea in a_ends:
                da = _endpoint_outgoing_dir_2d(a_pts, a_start)
                if da is None:
                    continue
                for b_start, eb in b_ends:
                    if math.hypot(ea[0] - eb[0], ea[1] - eb[1]) < 2.0 and abs(ea[2] - eb[2]) < 1.2:
                        db = _endpoint_outgoing_dir_2d(b_pts, b_start)
                        if db is None or (da[0] * db[0] + da[1] * db[1]) > -0.78:
                            continue
                        connected.setdefault(a_idx, []).append((b_idx, ea[0], ea[1]))
                        connected.setdefault(b_idx, []).append((a_idx, eb[0], eb[1]))
    return connected


def append_citywide_road_curb_skirts(
    bm_concrete,
    plans: Sequence[FilletPatchPlan],
    existing_chains: Sequence[CurbSkirtChainSummary],
    synced_curbs: Sequence[SurfaceRoadCurbs],
    road_names_by_idx: dict[int, str],
    road_index: Sequence[RoadFootprintEntry],
    buildings: Sequence[dict],
    sample_terrain_min_z: Callable[[float, float], float],
    sample_terrain_col_z: Callable[[float, float], float],
    water_z: float,
    bm_col=None,
    runtime_wall_buckets: dict[tuple[int, int], list] | None = None,
) -> tuple[int, int]:
    """
    为全城其余暴露在 0.20~3.60m 悬空区间、未被路口圆角链条与运行时砂岩挡土墙覆盖的地面道路外缘补齐混凝土路缘裙墙：
    - 避让圆角保护段、既有路口裙墙链、运行时堡坎同源线段桶、建筑轮廓、同层与下穿 4.2m 净空实际车道及水域
    - 复用 Vis_Bridge_Piers 单一混凝土批次，高坎段同步写入碰撞外立面实现视觉与物理防穿闭环
    """
    by_road_side: dict[tuple[int, str], list[tuple[bool, int]]] = {}
    for plan in plans:
        for att in plan.attachments:
            by_road_side.setdefault((att.road_idx, att.side), []).append((att.at_start, att.t_vertex_idx))
    synced_quad_index = _build_synced_curb_quad_index(synced_curbs)

    existing_buckets: dict[tuple[int, int], list[tuple[Point3, Point3]]] = {}
    cell = 12.0
    for ch in existing_chains:
        n_pts = len(ch.points)
        seg_cnt = n_pts if ch.is_closed else n_pts - 1
        for i in range(seg_cnt):
            a = ch.points[i]
            b = ch.points[(i + 1) % n_pts]
            gx0 = int(math.floor((min(a[0], b[0]) - 0.5) / cell))
            gx1 = int(math.floor((max(a[0], b[0]) + 0.5) / cell))
            gy0 = int(math.floor((min(a[1], b[1]) - 0.5) / cell))
            gy1 = int(math.floor((max(a[1], b[1]) + 0.5) / cell))
            for gx in range(gx0, gx1 + 1):
                for gy in range(gy0, gy1 + 1):
                    existing_buckets.setdefault((gx, gy), []).append((a, b))

    def covered_by_existing(mx: float, my: float, mz: float) -> bool:
        segs = existing_buckets.get((int(math.floor(mx / cell)), int(math.floor(my / cell))))
        if not segs:
            return False
        for sa, sb in segs:
            d, t = dist_point_to_segment_2d(mx, my, sa, sb)
            if d < 0.22:
                sz = sa[2] + (sb[2] - sa[2]) * t
                if abs(mz - sz) < 0.45:
                    return True
        return False

    if runtime_wall_buckets is None:
        connected_ends_map = _build_connected_endpoints(road_index)
        runtime_wall_buckets = build_runtime_wall_buckets(
            road_index,
            road_names_by_idx,
            connected_ends_map,
            buildings,
            sample_terrain_min_z,
            sample_terrain_col_z,
            water_z,
            bucket_cell=cell,
        )

    pieces: list[list[Point3]] = []
    for rc in synced_curbs:
        for side in ("left", "right"):
            pts = rc.left if side == "left" else rc.right
            n_segs = len(pts) - 1
            if n_segs < 1:
                continue

            xs = [p[0] for p in pts]
            ys = [p[1] for p in pts]
            min_x, max_x = min(xs) - 6.0, max(xs) + 6.0
            min_y, max_y = min(ys) - 6.0, max(ys) + 6.0
            local_buildings = [
                b for b in buildings
                if any(min_x <= bp[0] <= max_x and min_y <= bp[1] <= max_y for bp in b["footprint"])
            ]

            protected = [False] * n_segs
            for at_start, t_idx in by_road_side.get((rc.road_idx, side), ()):
                if at_start:
                    for i in range(0, min(n_segs, t_idx)):
                        protected[i] = True
                else:
                    for i in range(max(0, t_idx), n_segs):
                        protected[i] = True

            center_cum = [0.0] * len(rc.center)
            for k in range(1, len(rc.center)):
                center_cum[k] = center_cum[k - 1] + math.hypot(
                    rc.center[k][0] - rc.center[k - 1][0],
                    rc.center[k][1] - rc.center[k - 1][1],
                )

            def is_subseg_valid(
                pa: Point3,
                pb: Point3,
                seg_mid_s: float,
            ) -> bool:
                if (
                    abs(pa[0]) > _CITY_WORLD_LIMIT
                    or abs(pa[1]) > _CITY_WORLD_LIMIT
                    or abs(pb[0]) > _CITY_WORLD_LIMIT
                    or abs(pb[1]) > _CITY_WORLD_LIMIT
                ):
                    return False
                mx, my, mz = 0.5 * (pa[0] + pb[0]), 0.5 * (pa[1] + pb[1]), 0.5 * (pa[2] + pb[2])
                if mz <= water_z + 0.5:
                    return False
                dx, dy = pb[0] - pa[0], pb[1] - pa[1]
                sl = math.hypot(dx, dy)
                if sl < 1e-4 or covered_by_existing(mx, my, mz):
                    return False
                ox, oy = (-dy / sl, dx / sl) if side == "left" else (dy / sl, -dx / sl)
                if _covered_by_runtime_wall(runtime_wall_buckets, cell, mx, my, mz, ox, oy):
                    return False
                ox_pt, oy_pt = mx + ox * _CURB_OUT_BOT_OFFSET, my + oy * _CURB_OUT_BOT_OFFSET
                if _covered_by_runtime_wall(runtime_wall_buckets, cell, ox_pt, oy_pt, mz, ox, oy):
                    return False
                terr_z = min(sample_terrain_min_z(mx, my), sample_terrain_min_z(ox_pt, oy_pt))
                clear = mz - terr_z
                if clear < _CITY_CURB_MIN_CLEAR or clear > _CITY_CURB_MAX_CLEAR:
                    return False
                z_bot = min(mz - _CURB_MIN_HEIGHT, terr_z - _CURB_TERRAIN_BURY)
                for frac in (0.0, 0.25, 0.5, 0.75, 1.0):
                    sx = pa[0] + dx * frac + ox * _CURB_OUT_BOT_OFFSET
                    sy = pa[1] + dy * frac + oy * _CURB_OUT_BOT_OFFSET
                    sz = pa[2] + (pb[2] - pa[2]) * frac
                    if (
                        (0.0 < frac < 1.0 and _covered_by_runtime_wall(runtime_wall_buckets, cell, sx, sy, sz, ox, oy))
                        or _blocks_actual_road(
                            rc.road_idx,
                            seg_mid_s,
                            sx,
                            sy,
                            sz,
                            z_bot,
                            road_index,
                            synced_quad_index,
                            lower_headroom=_LOWER_ROAD_HEADROOM,
                        )
                        or point_near_building(sx, sy, local_buildings, margin=0.05)
                    ):
                        return False
                return True

            # 对仅局部被垂直/斜交坡道或路口阻断的 4m 粗段按 0.25m 细切，使封边严丝合缝贴齐坡道外缘且绝不侵入通行坡面
            fine_pts: list[Point3] = [pts[0]]
            fine_active: list[bool] = []
            for seg_i in range(n_segs):
                a, b = pts[seg_i], pts[seg_i + 1]
                seg_mid_s = 0.5 * (center_cum[seg_i] + center_cum[seg_i + 1])
                if protected[seg_i]:
                    fine_pts.append(b)
                    fine_active.append(False)
                    continue
                if is_subseg_valid(a, b, seg_mid_s):
                    fine_pts.append(b)
                    fine_active.append(True)
                    continue
                dx, dy = b[0] - a[0], b[1] - a[1]
                sl = math.hypot(dx, dy)
                mx, my, mz = 0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]), 0.5 * (a[2] + b[2])
                if (
                    sl <= 0.4
                    or abs(mx) > _CITY_WORLD_LIMIT
                    or abs(my) > _CITY_WORLD_LIMIT
                    or mz <= water_z + 0.5
                ):
                    fine_pts.append(b)
                    fine_active.append(False)
                    continue
                # 仅在粗段任一端点附近仍存在真实悬空落差时细分，避免对普通平地段做无谓细切
                ox, oy = (-dy / sl, dx / sl) if side == "left" else (dy / sl, -dx / sl)
                end_exposed = False
                for ep in (a, b):
                    tz_e = min(
                        sample_terrain_min_z(ep[0], ep[1]),
                        sample_terrain_min_z(ep[0] + ox * _CURB_OUT_BOT_OFFSET, ep[1] + oy * _CURB_OUT_BOT_OFFSET),
                    )
                    if _CITY_CURB_MIN_CLEAR <= ep[2] - tz_e <= _CITY_CURB_MAX_CLEAR:
                        end_exposed = True
                        break
                if not end_exposed:
                    fine_pts.append(b)
                    fine_active.append(False)
                    continue

                n_sub = max(2, int(math.ceil(sl / 0.25)))
                prev_pt = a
                for sub_k in range(1, n_sub + 1):
                    f = sub_k / n_sub
                    cur_pt: Point3 = (
                        a[0] + dx * f,
                        a[1] + dy * f,
                        a[2] + (b[2] - a[2]) * f,
                    )
                    ok = is_subseg_valid(prev_pt, cur_pt, seg_mid_s)
                    fine_pts.append(cur_pt)
                    fine_active.append(ok)
                    prev_pt = cur_pt

            n_fine = len(fine_active)
            run_start = -1
            for i in range(n_fine + 1):
                if i < n_fine and fine_active[i]:
                    if run_start < 0:
                        run_start = i
                elif run_start >= 0:
                    run_len = sum(
                        math.hypot(fine_pts[k + 1][0] - fine_pts[k][0], fine_pts[k + 1][1] - fine_pts[k][1])
                        for k in range(run_start, i)
                    )
                    if run_len >= _CITY_CURB_MIN_RUN_LEN:
                        seg_pts = list(fine_pts[run_start : i + 1])
                        if side == "left":
                            seg_pts.reverse()
                        pieces.append(seg_pts)
                    run_start = -1

    summaries = _emit_curb_skirt_chains(
        bm_concrete,
        pieces,
        sample_terrain_min_z,
        simplify_collinear=True,
        bm_col=bm_col,
    )
    seg_total = sum(len(ch.points) if ch.is_closed else len(ch.points) - 1 for ch in summaries)
    return (len(summaries), seg_total)
