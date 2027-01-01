"""同层浅角合流 V 形鼻端导流补面生成器（消除合流夹角露草裂隙与外露黑侧壁，视觉与碰撞严格同步）"""

import math
from typing import Callable, Sequence

from .fillet_geometry import (
    Point3,
    cum_lengths,
    find_first_curb_intersection,
    is_simple_polygon,
    point_in_quad_2d,
    point_near_building,
    polygon_signed_area_2d,
    sample_polyline_at,
    triangulate_optimal_ccw,
)
from .road_merge_blending import SurfaceMergePair
from .t_junction_fillets import SurfaceRoadCurbs


def _orient_merge_curbs_from_conn(
    rc: SurfaceRoadCurbs,
    conn_xy: tuple[float, float],
) -> tuple[list[Point3], list[Point3], list[Point3]] | None:
    """将合流端点附近的道路轮廓切片并统一定向为自合流点向外延伸"""
    n = len(rc.center)
    if n < 2:
        return None
    d_start = math.hypot(rc.center[0][0] - conn_xy[0], rc.center[0][1] - conn_xy[1])
    d_end = math.hypot(rc.center[-1][0] - conn_xy[0], rc.center[-1][1] - conn_xy[1])
    if d_start <= 2.2:
        return (list(rc.center), list(rc.left), list(rc.right))
    if d_end <= 2.2:
        return (
            list(reversed(rc.center)),
            list(reversed(rc.right)),
            list(reversed(rc.left)),
        )
    # 若合流点位于主路中段，取背向合流交叠区的对应路臂
    best_i = min(range(n), key=lambda i: math.hypot(rc.center[i][0] - conn_xy[0], rc.center[i][1] - conn_xy[1]))
    if best_i <= 0 or best_i >= n - 1:
        return None
    return None


def _select_facing_curb_pair(
    b_center: Sequence[Point3],
    b_left: Sequence[Point3],
    b_right: Sequence[Point3],
    m_rc: SurfaceRoadCurbs,
    conn_xy: tuple[float, float],
) -> tuple[list[Point3], list[Point3]] | None:
    """选出浅角合流两臂彼此相向的内侧路缘（自合流点起向外延伸的折线对）"""
    # 沿支路前探 6m 确定支路出射方向，据此定位主路同向延伸臂
    b_cum = cum_lengths(b_center)
    probe_s = min(b_cum[-1], 6.0)
    if probe_s < 1.5:
        return None
    b_probe, _ = sample_polyline_at(b_center, b_cum, probe_s)
    bdx = b_probe[0] - b_center[0][0]
    bdy = b_probe[1] - b_center[0][1]
    bl = math.hypot(bdx, bdy)
    if bl < 1e-4:
        return None
    bdx /= bl
    bdy /= bl

    # 定位主路最接近合流点的顶点及与支路同向延伸的主路臂
    m_n = len(m_rc.center)
    if m_n < 2:
        return None
    best_i = min(
        range(m_n),
        key=lambda i: math.hypot(m_rc.center[i][0] - conn_xy[0], m_rc.center[i][1] - conn_xy[1]),
    )
    cand_arms: list[tuple[list[Point3], list[Point3], list[Point3]]] = []
    if best_i < m_n - 1:
        cand_arms.append((list(m_rc.center[best_i:]), list(m_rc.left[best_i:]), list(m_rc.right[best_i:])))
    if best_i > 0:
        cand_arms.append((
            list(reversed(m_rc.center[: best_i + 1])),
            list(reversed(m_rc.right[: best_i + 1])),
            list(reversed(m_rc.left[: best_i + 1])),
        ))

    best_arm = None
    best_dot = 0.55
    for mc, ml, mr in cand_arms:
        mc_cum = cum_lengths(mc)
        if mc_cum[-1] < 2.0:
            continue
        mp_pt, _ = sample_polyline_at(mc, mc_cum, min(mc_cum[-1], 6.0))
        mdx = mp_pt[0] - mc[0][0]
        mdy = mp_pt[1] - mc[0][1]
        mlen = math.hypot(mdx, mdy)
        if mlen < 1e-4:
            continue
        dot = (bdx * mdx + bdy * mdy) / mlen
        if dot > best_dot:
            best_dot = dot
            best_arm = (mc, ml, mr)

    if best_arm is None:
        return None
    mc, ml, mr = best_arm
    mc_cum = cum_lengths(mc)
    m_probe, _ = sample_polyline_at(mc, mc_cum, min(mc_cum[-1], 6.0))
    # 判断支路位于主路左侧还是右侧（2D 叉积 > 0 表示支路在主路左侧）
    mdx = m_probe[0] - mc[0][0]
    mdy = m_probe[1] - mc[0][1]
    cross = mdx * (b_probe[1] - mc[0][1]) - mdy * (b_probe[0] - mc[0][0])
    if abs(cross) < 1e-3:
        return None
    if cross > 0.0:
        return (list(b_right), list(ml))
    return (list(b_left), list(mr))


def _overlaps_any_road(
    px: float,
    py: float,
    pz: float,
    curbs_list: Sequence[SurfaceRoadCurbs],
) -> bool:
    for rc in curbs_list:
        for k in range(len(rc.left) - 1):
            al, bl = rc.left[k], rc.left[k + 1]
            ar, br = rc.right[k], rc.right[k + 1]
            if px < min(al[0], bl[0], ar[0], br[0]) or px > max(al[0], bl[0], ar[0], br[0]):
                continue
            if py < min(al[1], bl[1], ar[1], br[1]) or py > max(al[1], bl[1], ar[1], br[1]):
                continue
            if abs(pz - 0.25 * (al[2] + bl[2] + ar[2] + br[2])) > 1.8:
                continue
            if point_in_quad_2d(px, py, ar, br, bl, al, inset=0.06):
                return True
    return False


def _overlaps_any_fillet(
    px: float,
    py: float,
    fillet_plans: Sequence,
) -> bool:
    for plan in fillet_plans:
        ring = plan.ring
        if (
            px < min(p[0] for p in ring) - 0.05
            or px > max(p[0] for p in ring) + 0.05
            or py < min(p[1] for p in ring) - 0.05
            or py > max(p[1] for p in ring) + 0.05
        ):
            continue
        for i0, i1, i2 in plan.triangles:
            a, b, c = ring[i0], ring[i1], ring[i2]
            d1 = (px - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (py - b[1])
            d2 = (px - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (py - c[1])
            d3 = (px - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (py - a[1])
            has_neg = (d1 < -1e-5) or (d2 < -1e-5) or (d3 < -1e-5)
            has_pos = (d1 > 1e-5) or (d2 > 1e-5) or (d3 > 1e-5)
            if not (has_neg and has_pos):
                return True
    return False


def append_surface_merge_gore_patches(
    bm_surface,
    bm_collision,
    synced_curbs: Sequence[SurfaceRoadCurbs],
    merge_pairs: Sequence[SurfaceMergePair],
    buildings: Sequence[dict],
    fillet_plans: Sequence = (),
    sample_terrain_z: Callable[[float, float], float] | None = None,
    slab_thickness: float = 0.18,
) -> int:
    """
    为同层浅角合流的 V 形夹角鼻端填补齐平共面沥青导流三角面（视觉+碰撞双写入）：
    - 仅在两内侧路缘存在清晰共面交点且夹角口宽 <= 2.4m 时封补窄 V 缝，严禁吞并独立分幅草带或侵占建筑。
    """
    by_idx = {rc.road_idx: rc for rc in synced_curbs}
    written = 0

    for mp in merge_pairs:
        b_rc = by_idx.get(mp.branch_idx)
        m_rc = by_idx.get(mp.main_idx)
        if b_rc is None or m_rc is None:
            continue
        if b_rc.kind in ("steps", "pedestrian") or m_rc.kind in ("steps", "pedestrian"):
            continue
        oriented = _orient_merge_curbs_from_conn(b_rc, mp.conn_xy)
        if oriented is None:
            continue
        b_c, b_l, b_r = oriented
        pair = _select_facing_curb_pair(b_c, b_l, b_r, m_rc, mp.conn_xy)
        if pair is None:
            continue
        curb_b, curb_m = pair
        cum_b = cum_lengths(curb_b)
        cum_m = cum_lengths(curb_m)
        hit = find_first_curb_intersection(curb_b, cum_b, curb_m, cum_m, max_search_dist=26.0)
        if hit is None:
            continue
        sb_hit, sm_hit, pb_hit, pm_hit = hit
        if abs(pb_hit[2] - pm_hit[2]) > 0.25:
            continue

        # 从内缘交点 Q 向外沿两缘推进至鼻端开口达到 2.2m（最多 9.5m），定位实际露草 V 缝范围
        q_pt: Point3 = (pb_hit[0], pb_hit[1], 0.5 * (pb_hit[2] + pm_hit[2]))
        max_ext = min(9.5, cum_b[-1] - sb_hit - 0.2, cum_m[-1] - sm_hit - 0.2)
        if max_ext < 1.2:
            continue

        best_ext = 0.0
        for step_k in range(1, 32):
            ext = max_ext * (step_k / 31.0)
            p_b, _ = sample_polyline_at(curb_b, cum_b, sb_hit + ext)
            p_m, _ = sample_polyline_at(curb_m, cum_m, sm_hit + ext)
            gap_w = math.hypot(p_b[0] - p_m[0], p_b[1] - p_m[1])
            if abs(p_b[2] - p_m[2]) > 0.35 or gap_w > 2.2:
                break
            best_ext = ext
        if best_ext < 1.0:
            continue

        local_ribbons = [
            rc for rc in synced_curbs
            if any(math.hypot(p[0] - q_pt[0], p[1] - q_pt[1]) < 30.0 for p in rc.center)
        ]
        local_buildings = [
            b for b in buildings
            if any(math.hypot(p[0] - q_pt[0], p[1] - q_pt[1]) < 24.0 for p in b["footprint"])
        ]

        # 严格复用两路缘原始折线顶点构成闭环，消除折角弦切导致的高程微缝
        def trace_curb_span(curb: Sequence[Point3], cum: Sequence[float], s0: float, s1: float) -> list[Point3]:
            pts_out: list[Point3] = [q_pt]
            for idx_v, s_v in enumerate(cum):
                if s0 + 0.08 < s_v < s1 - 0.08:
                    pts_out.append(curb[idx_v])
            end_pt, _ = sample_polyline_at(curb, cum, s1)
            pts_out.append(end_pt)
            return pts_out

        side_b = trace_curb_span(curb_b, cum_b, sb_hit, sb_hit + best_ext)
        side_m = trace_curb_span(curb_m, cum_m, sm_hit, sm_hit + best_ext)
        ring: list[Point3] = side_b + list(reversed(side_m[1:]))
        if len(ring) < 3:
            continue
        area = polygon_signed_area_2d(ring)
        if abs(area) < 0.25 or abs(area) > 16.0:
            continue
        if area < 0.0:
            ring.reverse()
        if not is_simple_polygon(ring):
            continue
        tris = triangulate_optimal_ccw(ring, min_tri_area=0.005, max_tri_slope=0.60)
        if not tris:
            continue

        local_fillets = [
            fp for fp in fillet_plans
            if math.hypot(fp.junction_xy[0] - q_pt[0], fp.junction_xy[1] - q_pt[1]) < 30.0
        ]
        valid = True
        for i0, i1, i2 in tris:
            a, b, c = ring[i0], ring[i1], ring[i2]
            cx = (a[0] + b[0] + c[0]) / 3.0
            cy = (a[1] + b[1] + c[1]) / 3.0
            cz = (a[2] + b[2] + c[2]) / 3.0
            if (
                _overlaps_any_road(cx, cy, cz, local_ribbons)
                or _overlaps_any_fillet(cx, cy, local_fillets)
                or point_near_building(cx, cy, local_buildings, margin=0.25)
            ):
                valid = False
                break
            if sample_terrain_z is not None and cz < sample_terrain_z(cx, cy) - 0.12:
                valid = False
                break
        if not valid:
            continue

        surf_top = [bm_surface.verts.new(pt) for pt in ring]
        col_top = [bm_collision.verts.new(pt) for pt in ring]
        for i0, i1, i2 in tris:
            fv = bm_surface.faces.new((surf_top[i0], surf_top[i1], surf_top[i2]))
            fv.normal_update()
            if fv.normal.z < 0.0:
                fv.normal_flip()
            fc = bm_collision.faces.new((col_top[i0], col_top[i1], col_top[i2]))
            fc.normal_update()
            if fc.normal.z < 0.0:
                fc.normal_flip()

        bot_verts = [bm_surface.verts.new((pt[0], pt[1], pt[2] - slab_thickness)) for pt in ring]
        n_ring = len(ring)
        for i in range(n_ring):
            ni = (i + 1) % n_ring
            bm_surface.faces.new((surf_top[i], bot_verts[i], bot_verts[ni], surf_top[ni]))
        for i0, i1, i2 in tris:
            fb = bm_surface.faces.new((bot_verts[i0], bot_verts[i2], bot_verts[i1]))
            fb.normal_update()
            if fb.normal.z > 0.0:
                fb.normal_flip()
        written += 1

    return written
