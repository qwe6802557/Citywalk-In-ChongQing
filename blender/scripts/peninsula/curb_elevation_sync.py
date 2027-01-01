"""地面三岔路口相交道路路缘断面拆分与 C1 高程同步模块"""

from dataclasses import dataclass
import math
from typing import Sequence

from .fillet_geometry import Point3, cum_lengths, locate_polyline_segment


@dataclass(frozen=True)
class ArmSyncSpec:
    """单条道路单侧路缘在路口交点 Q 与切点 T 处的断面拆分与高程同步指令"""

    road_idx: int
    side: str
    at_start: bool
    s_hit: float
    s_end: float
    delta_z: float


def _lerp_pt3(a: Point3, b: Point3, f: float) -> Point3:
    return (a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f)


def _collinear_3d(p: Point3, a: Point3, b: Point3, xy_tol: float = 2e-3, z_tol: float = 5e-3) -> bool:
    vx, vy = b[0] - a[0], b[1] - a[1]
    lsq = vx * vx + vy * vy
    if lsq < 1e-8:
        return False
    t = ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / lsq
    if t <= 0.0 or t >= 1.0:
        return False
    px, py, pz = a[0] + vx * t, a[1] + vy * t, a[2] + (b[2] - a[2]) * t
    return math.hypot(p[0] - px, p[1] - py) <= xy_tol and abs(p[2] - pz) <= z_tol


def _smoothstep_falloff(dist: float, span: float) -> float:
    if span <= 1e-5 or dist >= span:
        return 0.0
    u = 1.0 - dist / span
    return u * u * (3.0 - 2.0 * u)


def _expand_and_prune_ribbon(
    center: Sequence[Point3],
    left: Sequence[Point3],
    right: Sequence[Point3],
    seg_splits: dict[int, list[float]],
    pinned_orig: set[int],
) -> tuple[list[Point3], list[Point3], list[Point3]]:
    new_c: list[Point3] = [center[0]]
    new_l: list[Point3] = [left[0]]
    new_r: list[Point3] = [right[0]]
    pinned: list[bool] = [True]

    for i in range(len(center) - 1):
        deduped: list[float] = []
        for f in sorted(seg_splits.get(i, [])):
            if not deduped or f - deduped[-1] > 1e-4:
                deduped.append(f)
        for f in deduped:
            new_c.append(_lerp_pt3(center[i], center[i + 1], f))
            new_l.append(_lerp_pt3(left[i], left[i + 1], f))
            new_r.append(_lerp_pt3(right[i], right[i + 1], f))
            pinned.append(True)
        new_c.append(center[i + 1])
        new_l.append(left[i + 1])
        new_r.append(right[i + 1])
        pinned.append(i + 1 == len(center) - 1 or (i + 1) in pinned_orig)

    # 移除紧邻 Q/T 断面（<0.55m）的冗余共线 4m 细分点，避免切点尖端形成极短细边
    cum_l = cum_lengths(new_l)
    cum_r = cum_lengths(new_r)
    pin_ids = [idx for idx, flag in enumerate(pinned) if flag and 0 < idx < len(new_c) - 1]
    keep = [True] * len(new_c)
    for idx in range(1, len(new_c) - 1):
        if pinned[idx]:
            continue
        if any(min(abs(cum_l[idx] - cum_l[p]), abs(cum_r[idx] - cum_r[p])) < 0.55 for p in pin_ids):
            if _collinear_3d(new_l[idx], new_l[idx - 1], new_l[idx + 1]) and _collinear_3d(
                new_r[idx], new_r[idx - 1], new_r[idx + 1]
            ):
                keep[idx] = False

    return (
        [pt for pt, k in zip(new_c, keep) if k],
        [pt for pt, k in zip(new_l, keep) if k],
        [pt for pt, k in zip(new_r, keep) if k],
    )


def _apply_side_elevation_sync(
    road_id: str,
    side: str,
    pts: Sequence[Point3],
    specs: Sequence[tuple[bool, float, float, float]],
) -> list[Point3]:
    cum = cum_lengths(pts)
    total_l = cum[-1]
    dz_acc = [0.0] * len(pts)
    windows: list[tuple[float, float]] = []

    for at_start, orig_q, orig_t, delta in specs:
        span_out = abs(orig_t - orig_q)
        span_in = min(3.5, orig_q if at_start else total_l - orig_q)
        win_lo = orig_q - span_in if at_start else orig_t
        win_hi = orig_t if at_start else orig_q + span_in
        for prev_lo, prev_hi in windows:
            if win_lo < prev_hi - 1e-3 and prev_lo < win_hi - 1e-3:
                raise ValueError(
                    f"道路 {road_id} ({side}) 两侧路口高程同步区间重叠: [{win_lo:.2f},{win_hi:.2f}] vs [{prev_lo:.2f},{prev_hi:.2f}]"
                )
        windows.append((win_lo, win_hi))
        if abs(delta) < 1e-6:
            continue

        dir_sign = 1.0 if at_start else -1.0
        for k, s_val in enumerate(cum):
            ds_out = (s_val - orig_q) * dir_sign
            if abs(ds_out) <= 1e-4:
                w = 1.0
            elif ds_out > 0.0:
                w = _smoothstep_falloff(ds_out, span_out)
            else:
                w = _smoothstep_falloff(-ds_out, span_in)
            if w > 0.0:
                dz_acc[k] += delta * w

    return [(pts[k][0], pts[k][1], pts[k][2] + dz_acc[k]) for k in range(len(pts))]


def sync_road_curbs_for_fillets(
    surface_curbs: Sequence,
    sync_specs: Sequence[ArmSyncSpec],
    curb_cls,
) -> list:
    """按路口圆角交点 Q/切点 T 精确拆分道路断面并执行双向 C1 高程同步，确保相交路缘在 Q 处严格同高"""
    by_idx = {rc.road_idx: rc for rc in surface_curbs}
    splits_by_road: dict[int, dict[int, list[float]]] = {}
    pinned_orig_by_road: dict[int, set[int]] = {}
    syncs_by_road: dict[int, dict[str, list[tuple[bool, float, float, float]]]] = {}

    for sp in sync_specs:
        rc = by_idx[sp.road_idx]
        pts = rc.left if sp.side == "left" else rc.right
        cum = cum_lengths(pts)
        total_l = cum[-1]
        orig_q = sp.s_hit if sp.at_start else total_l - sp.s_hit
        orig_t = sp.s_end if sp.at_start else total_l - sp.s_end

        seg_map = splits_by_road.setdefault(sp.road_idx, {})
        pin_set = pinned_orig_by_road.setdefault(sp.road_idx, set())
        for s_val in (orig_q, orig_t):
            seg_i, frac = locate_polyline_segment(cum, s_val)
            if frac <= 1e-4:
                pin_set.add(seg_i)
            elif frac >= 1.0 - 1e-4:
                pin_set.add(seg_i + 1)
            else:
                seg_map.setdefault(seg_i, []).append(frac)

        syncs_by_road.setdefault(sp.road_idx, {}).setdefault(sp.side, []).append(
            (sp.at_start, orig_q, orig_t, sp.delta_z)
        )

    synced = []
    for rc in surface_curbs:
        if rc.road_idx not in splits_by_road and rc.road_idx not in syncs_by_road:
            synced.append(rc)
            continue

        new_c, new_l, new_r = _expand_and_prune_ribbon(
            rc.center,
            rc.left,
            rc.right,
            splits_by_road.get(rc.road_idx, {}),
            pinned_orig_by_road.get(rc.road_idx, set()),
        )
        side_map = syncs_by_road.get(rc.road_idx, {})
        if "left" in side_map:
            new_l = _apply_side_elevation_sync(rc.road_id, "left", new_l, side_map["left"])
        if "right" in side_map:
            new_r = _apply_side_elevation_sync(rc.road_id, "right", new_r, side_map["right"])

        synced.append(
            curb_cls(
                road_idx=rc.road_idx,
                road_id=rc.road_id,
                kind=rc.kind,
                center=new_c,
                left=new_l,
                right=new_r,
            )
        )
    return synced
