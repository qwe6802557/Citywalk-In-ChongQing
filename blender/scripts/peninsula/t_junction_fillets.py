"""地面三岔/T 型路口真实路缘圆角规划模块（仅填路口空隙，零叠面、共边毫米级连续）"""

from dataclasses import dataclass
import math
from typing import Callable, Sequence

from .curb_elevation_sync import ArmSyncSpec, sync_road_curbs_for_fillets
from .fillet_geometry import (
    Point2,
    Point3,
    cum_lengths,
    dist_point_to_segment_2d,
    extract_subpolyline,
    find_first_curb_intersection,
    is_simple_polygon,
    point_in_polygon_2d,
    point_in_quad_2d,
    point_near_building,
    polygon_signed_area_2d,
    sample_polyline_at,
    triangulate_optimal_ccw,
)


@dataclass(frozen=True)
class SurfaceRoadCurbs:
    """单条地面道路经收窄与路口压平后的真实三维中心线与左右路缘顶点"""

    road_idx: int
    road_id: str
    kind: str
    center: list[Point3]
    left: list[Point3]
    right: list[Point3]


@dataclass(frozen=True)
class CurbAttachment:
    """圆角外弧端点与相邻道路路缘顶点的精确拓扑挂接关系"""

    road_idx: int
    side: str
    at_start: bool
    t_vertex_idx: int


@dataclass(frozen=True)
class FilletPatchPlan:
    """单个三岔路口扇区的圆角填面几何方案（与既有路面严格共边接触、零重叠）"""

    junction_xy: Point2
    road_ids: tuple[str, str]
    sector_angle_deg: float
    ring: list[Point3]
    triangles: list[tuple[int, int, int]]
    arc_indices: list[int]
    attachments: tuple[CurbAttachment, CurbAttachment]


@dataclass(frozen=True)
class _SectorCandidate:
    jx: float
    jy: float
    gap_deg: float
    tan_common: float
    effective_arc_segs: int
    arm1_road_idx: int
    arm1_road_id: str
    arm1_side: str
    arm1_at_start: bool
    s_hit: float
    s_end: float
    arm2_road_idx: int
    arm2_road_id: str
    arm2_side: str
    arm2_at_start: bool
    t_hit: float
    t_end: float
    delta1: float
    delta2: float


def _orient_arm_outgoing(
    rc: SurfaceRoadCurbs,
    at_start: bool,
) -> tuple[list[Point3], list[Point3], list[Point3]]:
    """统一将道路臂转为从路口向外延伸；反向时互换左右路缘以保持拓扑手性"""
    if at_start:
        return (rc.center, rc.left, rc.right)
    return (
        list(reversed(rc.center)),
        list(reversed(rc.right)),
        list(reversed(rc.left)),
    )


def _point_overlaps_any_ribbon(
    px: float,
    py: float,
    pz: float,
    curbs_list: Sequence[SurfaceRoadCurbs],
    inset: float = 0.08,
) -> bool:
    for rc in curbs_list:
        left, right = rc.left, rc.right
        for k in range(len(left) - 1):
            a_l, b_l = left[k], left[k + 1]
            a_r, b_r = right[k], right[k + 1]
            if px < min(a_l[0], b_l[0], a_r[0], b_r[0]) or px > max(a_l[0], b_l[0], a_r[0], b_r[0]):
                continue
            if py < min(a_l[1], b_l[1], a_r[1], b_r[1]) or py > max(a_l[1], b_l[1], a_r[1], b_r[1]):
                continue
            if abs(pz - 0.25 * (a_l[2] + b_l[2] + a_r[2] + b_r[2])) > 2.0:
                continue
            if point_in_quad_2d(px, py, a_r, b_r, b_l, a_l, inset):
                return True
    return False


def _rings_overlap_2d(
    ring: Sequence[Point3],
    tris: Sequence[tuple[int, int, int]],
    existing: Sequence[tuple[list[Point3], list[tuple[int, int, int]]]],
) -> bool:
    rx0, rx1 = min(p[0] for p in ring), max(p[0] for p in ring)
    ry0, ry1 = min(p[1] for p in ring), max(p[1] for p in ring)
    for other_ring, other_tris in existing:
        ox0, ox1 = min(p[0] for p in other_ring), max(p[0] for p in other_ring)
        oy0, oy1 = min(p[1] for p in other_ring), max(p[1] for p in other_ring)
        if rx1 < ox0 or ox1 < rx0 or ry1 < oy0 or oy1 < ry0:
            continue
        for i0, i1, i2 in tris:
            cx = (ring[i0][0] + ring[i1][0] + ring[i2][0]) / 3.0
            cy = (ring[i0][1] + ring[i1][1] + ring[i2][1]) / 3.0
            if point_in_polygon_2d(cx, cy, other_ring):
                return True
        for i0, i1, i2 in other_tris:
            cx = (other_ring[i0][0] + other_ring[i1][0] + other_ring[i2][0]) / 3.0
            cy = (other_ring[i0][1] + other_ring[i1][1] + other_ring[i2][1]) / 3.0
            if point_in_polygon_2d(cx, cy, ring):
                return True
    return False


def _build_rational_arc(
    q_pt: Point3,
    t1_pt: Point3,
    t2_pt: Point3,
    t1_dir: Point2,
    t2_dir: Point2,
    tan_common: float,
    arc_segments: int,
) -> list[Point3]:
    """用二次有理贝塞尔曲线构造与双侧真实路缘一阶相切的光滑圆弧"""
    ctrl_xy: Point2 = (q_pt[0], q_pt[1])
    det = (-t1_dir[0]) * (-t2_dir[1]) - (-t1_dir[1]) * (-t2_dir[0])
    if abs(det) > 1e-4:
        dx_t = t2_pt[0] - t1_pt[0]
        dy_t = t2_pt[1] - t1_pt[1]
        alpha_t = (dx_t * (-t2_dir[1]) - dy_t * (-t2_dir[0])) / det
        beta_t = (dx_t * (-t1_dir[1]) - dy_t * (-t1_dir[0])) / det
        if 0.2 < alpha_t < tan_common * 1.8 and 0.2 < beta_t < tan_common * 1.8:
            cand_cx = t1_pt[0] - t1_dir[0] * alpha_t
            cand_cy = t1_pt[1] - t1_dir[1] * alpha_t
            if math.hypot(cand_cx - q_pt[0], cand_cy - q_pt[1]) < 1.2:
                ctrl_xy = (cand_cx, cand_cy)

    dot_corner = max(-0.98, min(0.98, t1_dir[0] * t2_dir[0] + t1_dir[1] * t2_dir[1]))
    weight_mid = max(0.35, min(0.98, math.sin(math.acos(dot_corner) * 0.5)))

    arc_pts: list[Point3] = [t1_pt]
    for s in range(1, arc_segments):
        u = s / arc_segments
        b0 = (1.0 - u) * (1.0 - u)
        b1 = 2.0 * u * (1.0 - u) * weight_mid
        b2 = u * u
        denom = b0 + b1 + b2
        arc_pts.append((
            (b0 * t1_pt[0] + b1 * ctrl_xy[0] + b2 * t2_pt[0]) / denom,
            (b0 * t1_pt[1] + b1 * ctrl_xy[1] + b2 * t2_pt[1]) / denom,
            (b0 * t1_pt[2] + b1 * q_pt[2] + b2 * t2_pt[2]) / denom,
        ))
    arc_pts.append(t2_pt)
    return arc_pts


def _collect_three_way_clusters(
    active_roads: Sequence[dict],
    surface_curbs: Sequence[SurfaceRoadCurbs],
) -> list[tuple[float, float, list[dict]]]:
    """聚合共享端点的干净三岔地面机动车路口，过滤桥梁、错层、非三岔与近平行分叉"""
    eligible = [
        rc for rc in surface_curbs
        if not rc.kind.endswith("_link") and rc.kind not in ("steps", "pedestrian") and len(rc.center) >= 2
    ]

    clusters: list[dict] = []
    for rc in eligible:
        for at_start in (True, False):
            center, left, right = _orient_arm_outgoing(rc, at_start)
            p0, p1 = center[0], center[1]
            dx, dy = p1[0] - p0[0], p1[1] - p0[1]
            if math.hypot(dx, dy) < 1e-4:
                continue
            matched = next(
                (
                    c for c in clusters
                    if math.hypot(c["x"] - p0[0], c["y"] - p0[1]) <= 0.6 and abs(c["z"] - p0[2]) <= 0.5
                ),
                None,
            )
            if matched is None:
                matched = {"x": p0[0], "y": p0[1], "z": p0[2], "arms": []}
                clusters.append(matched)
            matched["arms"].append({
                "rc": rc,
                "at_start": at_start,
                "angle": math.atan2(dy, dx),
                "left": left,
                "right": right,
            })

    valid: list[tuple[float, float, list[dict]]] = []
    for cluster in clusters:
        arms = cluster["arms"]
        arm_indices = {arm["rc"].road_idx for arm in arms}
        if len(arms) != 3 or len(arm_indices) != 3:
            continue

        jx, jy = float(cluster["x"]), float(cluster["y"])
        if any(
            dist_point_to_segment_2d(jx, jy, rd["points"][k], rd["points"][k + 1])[0] < 12.0
            for o_idx, rd in enumerate(active_roads)
            if o_idx not in arm_indices
            for k in range(len(rd["points"]) - 1)
        ):
            continue

        arms.sort(key=lambda item: item["angle"])
        gaps_deg = [
            math.degrees((arms[(k + 1) % 3]["angle"] - arms[k]["angle"]) % (2.0 * math.pi))
            for k in range(3)
        ]
        if min(gaps_deg) < 40.0 or max(gaps_deg) > 188.0:
            continue
        valid.append((jx, jy, arms))

    return valid


def _assemble_ccw_ring(
    edge1: Sequence[Point3],
    arc_pts: Sequence[Point3],
    edge2: Sequence[Point3],
    dedup_tol: float,
) -> tuple[list[Point3], list[int], bool] | None:
    raw_ring: list[Point3] = list(edge1[:-1]) + list(arc_pts) + list(reversed(edge2[1:-1]))
    arc_start_idx = len(edge1) - 1
    arc_end_idx = arc_start_idx + len(arc_pts) - 1

    ring: list[Point3] = []
    arc_indices: list[int] = []
    for idx_r, pt in enumerate(raw_ring):
        if ring and math.hypot(pt[0] - ring[-1][0], pt[1] - ring[-1][1]) < dedup_tol:
            if arc_start_idx <= idx_r <= arc_end_idx and (not arc_indices or arc_indices[-1] != len(ring) - 1):
                arc_indices.append(len(ring) - 1)
            continue
        new_idx = len(ring)
        ring.append(pt)
        if arc_start_idx <= idx_r <= arc_end_idx:
            arc_indices.append(new_idx)

    if len(ring) >= 3 and math.hypot(ring[0][0] - ring[-1][0], ring[0][1] - ring[-1][1]) < dedup_tol:
        ring.pop()
        arc_indices = [i for i in arc_indices if i < len(ring)]

    if len(ring) < 3 or len(arc_indices) < 2:
        return None

    signed_area = polygon_signed_area_2d(ring)
    if abs(signed_area) < 0.18 or abs(signed_area) > 22.0:
        return None

    reversed_flag = False
    if signed_area < 0.0:
        n_r = len(ring)
        ring.reverse()
        arc_indices = [n_r - 1 - i for i in reversed(arc_indices)]
        reversed_flag = True

    return (ring, arc_indices, reversed_flag)


def _evaluate_sector_candidate(
    jx: float,
    jy: float,
    arm1: dict,
    arm2: dict,
    gap_rad: float,
    local_ribbons: Sequence[SurfaceRoadCurbs],
    local_buildings: Sequence[dict],
    existing_geom: Sequence[tuple[list[Point3], list[tuple[int, int, int]]]],
    arc_segments: int,
    sample_terrain_z: Callable[[float, float], float] | None,
    max_terrain_drop: float,
) -> tuple[_SectorCandidate, list[Point3], list[tuple[int, int, int]]] | None:
    gap_deg = math.degrees(gap_rad)
    if gap_deg < 40.0 or gap_deg > 165.0:
        return None

    curb1: list[Point3] = arm1["left"]
    curb2: list[Point3] = arm2["right"]
    cum1, cum2 = cum_lengths(curb1), cum_lengths(curb2)

    hit = find_first_curb_intersection(curb1, cum1, curb2, cum2)
    if hit is None:
        return None
    s_hit, t_hit, p1_hit, p2_hit = hit
    if abs(p1_hit[2] - p2_hit[2]) > 0.35:
        return None

    desired_tan = min(4.8, max(2.4, 3.4 / max(0.25, math.tan(gap_rad * 0.5))))
    if gap_deg > 110.0:
        desired_tan = min(desired_tan, 3.4)
    base_tan = min(desired_tan, (cum1[-1] - s_hit) * 0.42, (cum2[-1] - t_hit) * 0.42)
    if base_tan < 1.35:
        return None

    z_q = 0.5 * (p1_hit[2] + p2_hit[2])
    q_pt: Point3 = (p1_hit[0], p1_hit[1], z_q)
    effective_arc_segs = min(arc_segments, 4) if gap_deg >= 120.0 else arc_segments

    def build_sector_geom(tan_val: float) -> tuple[float, float, list[Point3], list[int], list[tuple[int, int, int]]] | None:
        if tan_val < 1.35:
            return None
        s_end_v, t_end_v = s_hit + tan_val, t_hit + tan_val
        edge1 = extract_subpolyline(curb1, cum1, s_hit, s_end_v)
        edge2 = extract_subpolyline(curb2, cum2, t_hit, t_end_v)
        if len(edge1) < 2 or len(edge2) < 2:
            return None
        edge1[0] = q_pt
        edge2[0] = q_pt

        _, t1_dir = sample_polyline_at(curb1, cum1, s_end_v)
        _, t2_dir = sample_polyline_at(curb2, cum2, t_end_v)
        t1_pt, t2_pt = edge1[-1], edge2[-1]
        if abs(t1_pt[2] - t2_pt[2]) > 0.95:
            return None

        arc_pts = _build_rational_arc(q_pt, t1_pt, t2_pt, t1_dir, t2_dir, tan_val, effective_arc_segs)
        mid_arc = arc_pts[effective_arc_segs // 2]
        if math.hypot(mid_arc[0] - q_pt[0], mid_arc[1] - q_pt[1]) < 0.18:
            return None

        assembled = _assemble_ccw_ring(edge1, arc_pts, edge2, dedup_tol=0.03)
        if assembled is None:
            return None
        ring_v, arc_idx_v, _ = assembled
        if not is_simple_polygon(ring_v):
            return None
        tris_v = triangulate_optimal_ccw(ring_v)
        if not tris_v:
            return None
        return (s_end_v, t_end_v, ring_v, arc_idx_v, tris_v)

    # 优先使用原始切线长度避免在正常路口引入短碎边；仅当默认剖分因狭长陡坡碎三角失败时才回退至最近路缘内点
    tan_common = base_tan
    geom = build_sector_geom(tan_common)
    if geom is None:
        snapped_tan = base_tan
        for _ in range(3):
            prev_tan = snapped_tan
            for s_v in cum1:
                if s_hit + 1.35 <= s_v < s_hit + snapped_tan and (s_hit + snapped_tan) - s_v < 0.55:
                    snapped_tan = min(snapped_tan, s_v - s_hit)
            for s_v in cum2:
                if t_hit + 1.35 <= s_v < t_hit + snapped_tan and (t_hit + snapped_tan) - s_v < 0.55:
                    snapped_tan = min(snapped_tan, s_v - t_hit)
            if abs(snapped_tan - prev_tan) < 1e-6:
                break
        if snapped_tan < base_tan - 1e-6:
            tan_common = snapped_tan
            geom = build_sector_geom(tan_common)
    if geom is None:
        return None
    s_end, t_end, ring, arc_indices, tris = geom

    if sample_terrain_z is not None:
        if any(ring[ai][2] - sample_terrain_z(ring[ai][0], ring[ai][1]) > max_terrain_drop for ai in arc_indices):
            return None

    for ai in arc_indices[1:-1]:
        ap = ring[ai]
        if _point_overlaps_any_ribbon(ap[0], ap[1], ap[2], local_ribbons) or point_near_building(
            ap[0], ap[1], local_buildings
        ):
            return None

    for i0, i1, i2 in tris:
        p0, p1, p2 = ring[i0], ring[i1], ring[i2]
        cx = (p0[0] + p1[0] + p2[0]) / 3.0
        cy = (p0[1] + p1[1] + p2[1]) / 3.0
        cz = (p0[2] + p1[2] + p2[2]) / 3.0
        if _point_overlaps_any_ribbon(cx, cy, cz, local_ribbons) or point_near_building(
            cx, cy, local_buildings
        ):
            return None

    if _rings_overlap_2d(ring, tris, existing_geom):
        return None

    cand = _SectorCandidate(
        jx=jx,
        jy=jy,
        gap_deg=gap_deg,
        tan_common=tan_common,
        effective_arc_segs=effective_arc_segs,
        arm1_road_idx=arm1["rc"].road_idx,
        arm1_road_id=arm1["rc"].road_id,
        arm1_side="left" if arm1["at_start"] else "right",
        arm1_at_start=arm1["at_start"],
        s_hit=s_hit,
        s_end=s_end,
        arm2_road_idx=arm2["rc"].road_idx,
        arm2_road_id=arm2["rc"].road_id,
        arm2_side="right" if arm2["at_start"] else "left",
        arm2_at_start=arm2["at_start"],
        t_hit=t_hit,
        t_end=t_end,
        delta1=z_q - p1_hit[2],
        delta2=z_q - p2_hit[2],
    )
    return (cand, ring, tris)


def _find_exact_station_idx(cum: Sequence[float], target_s: float, label: str) -> int:
    best_i = min(range(len(cum)), key=lambda i: abs(cum[i] - target_s))
    if abs(cum[best_i] - target_s) > 2e-3:
        raise ValueError(f"{label} 未找到精确插入的路缘断面: target={target_s:.4f}, nearest={cum[best_i]:.4f}")
    return best_i


def _build_synced_fillet_plan(
    cand: _SectorCandidate,
    synced_by_idx: dict[int, SurfaceRoadCurbs],
) -> FilletPatchPlan:
    rc1 = synced_by_idx[cand.arm1_road_idx]
    rc2 = synced_by_idx[cand.arm2_road_idx]
    _, curb1, _ = _orient_arm_outgoing(rc1, cand.arm1_at_start)
    _, _, curb2 = _orient_arm_outgoing(rc2, cand.arm2_at_start)
    cum1, cum2 = cum_lengths(curb1), cum_lengths(curb2)

    idx_q1 = _find_exact_station_idx(cum1, cand.s_hit, f"{cand.arm1_road_id} Q")
    idx_t1 = _find_exact_station_idx(cum1, cand.s_end, f"{cand.arm1_road_id} T1")
    idx_q2 = _find_exact_station_idx(cum2, cand.t_hit, f"{cand.arm2_road_id} Q")
    idx_t2 = _find_exact_station_idx(cum2, cand.t_end, f"{cand.arm2_road_id} T2")

    q1, q2 = curb1[idx_q1], curb2[idx_q2]
    if math.hypot(q1[0] - q2[0], q1[1] - q2[1]) > 2e-3 or abs(q1[2] - q2[2]) > 2e-4:
        raise ValueError(f"路口 ({cand.jx:.2f}, {cand.jy:.2f}) 同步后交点 Q 未闭合: q1={q1}, q2={q2}")

    edge1 = list(curb1[idx_q1 : idx_t1 + 1])
    edge2 = list(curb2[idx_q2 : idx_t2 + 1])
    edge2[0] = edge1[0]

    _, t1_dir = sample_polyline_at(curb1, cum1, cand.s_end)
    _, t2_dir = sample_polyline_at(curb2, cum2, cand.t_end)
    arc_pts = _build_rational_arc(
        edge1[0], edge1[-1], edge2[-1], t1_dir, t2_dir, cand.tan_common, cand.effective_arc_segs
    )

    assembled = _assemble_ccw_ring(edge1, arc_pts, edge2, dedup_tol=0.005)
    if assembled is None:
        raise ValueError(f"同步后圆角轮廓构建失败: ({cand.jx:.2f}, {cand.jy:.2f}) {cand.arm1_road_id}+{cand.arm2_road_id}")
    ring, arc_indices, reversed_flag = assembled

    if not is_simple_polygon(ring):
        raise ValueError(f"同步后圆角轮廓非简单多边形: ({cand.jx:.2f}, {cand.jy:.2f}) {cand.arm1_road_id}+{cand.arm2_road_id}")
    # 相邻侧路口同步断面可能在本侧切点前引入 <0.08m 的共线细分点，保留该共享顶点并放宽最小面积下限以保住共边零缝
    tris = triangulate_optimal_ccw(ring, min_tri_area=0.0002)
    if not tris:
        raise ValueError(f"同步后圆角三角剖分失败: ({cand.jx:.2f}, {cand.jy:.2f}) {cand.arm1_road_id}+{cand.arm2_road_id}")

    orig_t1 = idx_t1 if cand.arm1_at_start else (len(rc1.left) - 1 - idx_t1)
    orig_t2 = idx_t2 if cand.arm2_at_start else (len(rc2.left) - 1 - idx_t2)
    attach1 = CurbAttachment(cand.arm1_road_idx, cand.arm1_side, cand.arm1_at_start, orig_t1)
    attach2 = CurbAttachment(cand.arm2_road_idx, cand.arm2_side, cand.arm2_at_start, orig_t2)
    attachments = (attach2, attach1) if reversed_flag else (attach1, attach2)

    for arc_idx, att in ((arc_indices[0], attachments[0]), (arc_indices[-1], attachments[1])):
        att_rc = synced_by_idx[att.road_idx]
        ap = (att_rc.left if att.side == "left" else att_rc.right)[att.t_vertex_idx]
        rp = ring[arc_idx]
        if math.hypot(ap[0] - rp[0], ap[1] - rp[1]) > 1e-3 or abs(ap[2] - rp[2]) > 1e-4:
            raise ValueError(f"圆角外弧端点与道路路缘挂接失配: arc={rp}, curb={ap}")

    return FilletPatchPlan(
        junction_xy=(cand.jx, cand.jy),
        road_ids=(cand.arm1_road_id, cand.arm2_road_id),
        sector_angle_deg=round(cand.gap_deg, 1),
        ring=ring,
        triangles=tris,
        arc_indices=arc_indices,
        attachments=attachments,
    )


def plan_and_sync_t_junction_fillets(
    active_roads: Sequence[dict],
    surface_curbs: Sequence[SurfaceRoadCurbs],
    buildings: Sequence[dict],
    arc_segments: int = 6,
    sample_terrain_z: Callable[[float, float], float] | None = None,
    max_terrain_drop: float = 1.6,
) -> tuple[list[SurfaceRoadCurbs], list[FilletPatchPlan]]:
    """
    先筛选全城干净地面三岔路口安全扇区，再同步相交路缘断面与高程，
    最终基于同步后的真实路缘生成零错台、共边完全重合的圆角方案。
    """
    candidates: list[_SectorCandidate] = []
    accepted_geom: list[tuple[list[Point3], list[tuple[int, int, int]]]] = []

    for jx, jy, arms in _collect_three_way_clusters(active_roads, surface_curbs):
        local_ribbons = [
            rc for rc in surface_curbs
            if any(math.hypot(p[0] - jx, p[1] - jy) < 32.0 for p in rc.center)
        ]
        local_buildings = [
            b for b in buildings
            if any(math.hypot(p[0] - jx, p[1] - jy) < 28.0 for p in b["footprint"])
        ]
        for k in range(3):
            gap_rad = (arms[(k + 1) % 3]["angle"] - arms[k]["angle"]) % (2.0 * math.pi)
            res = _evaluate_sector_candidate(
                jx,
                jy,
                arms[k],
                arms[(k + 1) % 3],
                gap_rad,
                local_ribbons,
                local_buildings,
                accepted_geom,
                arc_segments,
                sample_terrain_z,
                max_terrain_drop,
            )
            if res is not None:
                cand, ring, tris = res
                candidates.append(cand)
                accepted_geom.append((ring, tris))

    sync_specs = [
        spec
        for c in candidates
        for spec in (
            ArmSyncSpec(c.arm1_road_idx, c.arm1_side, c.arm1_at_start, c.s_hit, c.s_end, c.delta1),
            ArmSyncSpec(c.arm2_road_idx, c.arm2_side, c.arm2_at_start, c.t_hit, c.t_end, c.delta2),
        )
    ]
    synced_curbs = sync_road_curbs_for_fillets(surface_curbs, sync_specs, SurfaceRoadCurbs)
    synced_by_idx = {rc.road_idx: rc for rc in synced_curbs}
    plans = [_build_synced_fillet_plan(cand, synced_by_idx) for cand in candidates]
    return (synced_curbs, plans)
