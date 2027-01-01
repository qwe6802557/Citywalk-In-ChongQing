"""渝中半岛立体道路网络提取、跨江高架平顺、匝道贯通与全城零缺陷高程焊缝处理器"""

import math

from .terrarium_dtm import (
    ELEVATION_DATUM,
    HALF_EXTENT,
    WATER_SURFACE_ELEV,
    sample_dtm_grid,
)

ROAD_WIDTHS = {
    "motorway": 13.0,
    "trunk": 12.0,
    "primary": 11.0,
    "secondary": 9.0,
    "tertiary": 7.2,
    "residential": 6.2,
    "motorway_link": 7.0,
    "trunk_link": 7.0,
    "primary_link": 6.8,
    "pedestrian": 5.8,
    "steps": 3.2,
}

# OSM 缺失 tunnel=yes 标签的地下车库/裙楼下穿通道（避免与来福士实心裙楼互穿）
EXCLUDED_UNDERPASS_ROAD_IDS = {
    818780576,
}

# 手调道路节点的雷达层级锚点与道路几何分别维护，避免重算覆盖精调值。
RADAR_AVG_Y_REFINEMENTS = {
    672167671: 19.4,
    831047009: 15.8,
    831047039: 23.5,
}


def apply_manual_gis_refinements(roads_out: list[dict]) -> None:
    """恢复已验收的道路宽度与李子坝入桥口精调节点。"""
    road_by_id = {road["id"]: road for road in roads_out}
    expected = {
        672167671: {"name": "嘉陵江滨江路", "kind": "primary", "bridge": False, "oneway": True},
        831047009: {"name": "嘉陵江滨江路", "kind": "primary", "bridge": True, "oneway": True},
        831047039: {"name": "嘉陵江滨江路", "kind": "primary", "bridge": False, "oneway": True},
    }
    if set(RADAR_AVG_Y_REFINEMENTS) != set(expected):
        raise ValueError("嘉陵江滨江路雷达高程精调契约与道路集合不一致")

    for road_id, contract in expected.items():
        road = road_by_id.get(road_id)
        if road is None:
            raise ValueError(f"GIS 精调道路 {road_id} 不存在")
        for key, value in contract.items():
            if road[key] != value:
                raise ValueError(f"GIS 精调道路 {road_id} 的 {key} 不符合契约")

    ground_west = road_by_id[672167671]
    ground_east = road_by_id[831047039]
    bridge_west = road_by_id[831047009]
    expected_point_counts = {672167671: 22, 831047009: 16, 831047039: 24}
    for road_id, point_count in expected_point_counts.items():
        if len(road_by_id[road_id]["points"]) != point_count:
            raise ValueError(f"GIS 精调道路 {road_id} 的节点数量不符合契约")

    source_bridge_head = [-293.19, 178.76, 13.06]
    if (
        ground_west["points"][0] != source_bridge_head
        or bridge_west["points"][-1] != source_bridge_head
    ):
        raise ValueError("嘉陵江滨江路入桥口原始共享节点不符合契约")

    bridge_head = [-292.0, 180.4, 14.1]
    ground_west["width"] = 6.4
    ground_west["points"][0] = bridge_head[:]
    ground_west["points"][1] = [-305.5, 176.9, 14.1]
    bridge_west["points"][-1] = bridge_head[:]
    ground_east["width"] = 6.4


def _seg_dir_2d(pts_list: list[list[float]], idx: int) -> tuple[float, float]:
    i0 = max(0, idx - 1)
    i1 = min(len(pts_list) - 1, idx + 1)
    dx = pts_list[i1][0] - pts_list[i0][0]
    dy = pts_list[i1][1] - pts_list[i0][1]
    seg_len = math.hypot(dx, dy) or 1.0
    return dx / seg_len, dy / seg_len


def _nearest_point_on_road(
    px: float,
    py: float,
    target_pts: list[list[float]],
) -> tuple[float, float, tuple[float, float]]:
    best_d = 1e9
    best_z = target_pts[0][2]
    best_dir = (1.0, 0.0)
    for k in range(len(target_pts) - 1):
        a = target_pts[k]
        b = target_pts[k + 1]
        vx, vy = b[0] - a[0], b[1] - a[1]
        lsq = vx * vx + vy * vy
        t = 0.0 if lsq <= 1e-8 else max(0.0, min(1.0, ((px - a[0]) * vx + (py - a[1]) * vy) / lsq))
        qx, qy = a[0] + vx * t, a[1] + vy * t
        d = math.hypot(px - qx, py - qy)
        if d < best_d:
            best_d = d
            best_z = a[2] + (b[2] - a[2]) * t
            seg_len = math.sqrt(lsq) or 1.0
            best_dir = (vx / seg_len, vy / seg_len)
    return best_d, best_z, best_dir


def _seg_cross_2d(
    a: list[float],
    b: list[float],
    c: list[float],
    d: list[float],
) -> tuple[float, float, float, float] | None:
    r1x, r1y = b[0] - a[0], b[1] - a[1]
    r2x, r2y = d[0] - c[0], d[1] - c[1]
    det = r1x * r2y - r1y * r2x
    if abs(det) < 1e-3:
        return None
    t = ((c[0] - a[0]) * r2y - (c[1] - a[1]) * r2x) / det
    u = ((c[0] - a[0]) * r1y - (c[1] - a[1]) * r1x) / det
    if not (0.02 < t < 0.98 and 0.02 < u < 0.98):
        return None
    l1 = math.hypot(r1x, r1y)
    l2 = math.hypot(r2x, r2y)
    if l1 < 1e-3 or l2 < 1e-3:
        return None
    if abs((r1x * r2x + r1y * r2y) / (l1 * l2)) > 0.92:
        return None
    za = a[2] + (b[2] - a[2]) * t
    zb = c[2] + (d[2] - c[2]) * u
    return t, u, za, zb


def extract_and_refine_roads(
    ways: dict[int, dict],
    nodes: dict[int, tuple[float, float]],
    dtm: list[list[float]],
) -> tuple[list[dict], list[dict], list[int]]:
    """提取全城立体道路并完成双幅齐平、匝道锚定、千厮门南北贯通、立交净空与 T 形路口焊缝"""
    roads_out: list[dict] = []
    road_meta: list[dict] = []
    water_rel_z = WATER_SURFACE_ELEV - ELEVATION_DATUM

    for wid, w in ways.items():
        if wid in EXCLUDED_UNDERPASS_ROAD_IDS:
            continue
        tags = w.get("tags", {})
        if (
            tags.get("tunnel") in ("yes", "building_passage")
            or int(str(tags.get("layer", "0")).split(";")[0].strip() or "0") < 0
        ):
            continue

        hw = tags.get("highway")
        if hw not in ROAD_WIDTHS:
            continue

        raw_pairs = [(nid, nodes[nid]) for nid in w.get("nodes", []) if nid in nodes]
        clipped_pairs = [
            (nid, pt) for nid, pt in raw_pairs
            if abs(pt[0]) <= HALF_EXTENT - 4.0 and abs(pt[1]) <= HALF_EXTENT - 4.0
        ]
        if len(clipped_pairs) < 2:
            continue

        clipped = [pt for _, pt in clipped_pairs]
        start_nid = clipped_pairs[0][0]
        end_nid = clipped_pairs[-1][0]

        is_bridge = tags.get("bridge") in ("yes", "viaduct")
        oneway_tag = str(tags.get("oneway", "")).strip().lower()
        is_roundabout = tags.get("junction") in ("roundabout", "circular")
        is_oneway = oneway_tag in ("yes", "1", "-1") or (is_roundabout and oneway_tag != "no")
        oneway_dir = -1 if oneway_tag == "-1" else 1
        name = tags.get("name", "")
        layer = max(0, int(str(tags.get("layer", "0")).split(";")[0].strip() or "0"))

        subdivided: list[tuple[float, float]] = [clipped[0]]
        node_pt_indices: dict[int, int] = {clipped_pairs[0][0]: 0}
        for i in range(len(clipped) - 1):
            ax, ay = clipped[i]
            bx, by = clipped[i + 1]
            seg_len = math.hypot(bx - ax, by - ay)
            n_sub = max(1, int(seg_len / 14.0))
            for s in range(1, n_sub + 1):
                t = s / n_sub
                subdivided.append((ax + (bx - ax) * t, ay + (by - ay) * t))
            node_pt_indices[clipped_pairs[i + 1][0]] = len(subdivided) - 1

        width_m = ROAD_WIDTHS[hw]
        if is_bridge and is_oneway and hw != "steps":
            if "千厮门" in name or "东水门" in name:
                width_m = 8.4
            elif hw in ("motorway", "trunk", "primary"):
                width_m = 6.4
            elif hw == "secondary":
                width_m = 5.6
            elif hw.endswith("_link"):
                width_m = 5.6

        pts_3d: list[list[float]] = []
        if is_bridge and "千厮门" in name:
            for px, py in subdivided:
                qsm_t = max(0.0, min(1.0, (py - 200.0) / 585.0))
                z_base = 42.6 * (1.0 - qsm_t) + 38.4 * qsm_t
                arch = math.sin(qsm_t * math.pi) * 2.8
                ground_z = sample_dtm_grid(dtm, px, py)
                z_val = max(ground_z + 0.45, z_base + arch)
                pts_3d.append([round(px, 2), round(py, 2), round(z_val, 2)])
        elif is_bridge and ("东水门" in name or layer >= 2):
            z_start = max(24.0, sample_dtm_grid(dtm, subdivided[0][0], subdivided[0][1]) + layer * 4.2)
            z_end = max(20.0, sample_dtm_grid(dtm, subdivided[-1][0], subdivided[-1][1]) + layer * 3.8)
            total_len = sum(
                math.hypot(subdivided[i + 1][0] - subdivided[i][0], subdivided[i + 1][1] - subdivided[i][1])
                for i in range(len(subdivided) - 1)
            )
            acc_len = 0.0
            for i, (px, py) in enumerate(subdivided):
                if i > 0:
                    acc_len += math.hypot(px - subdivided[i - 1][0], py - subdivided[i - 1][1])
                t = acc_len / max(1.0, total_len)
                arch = math.sin(t * math.pi) * 1.2
                ground_z = sample_dtm_grid(dtm, px, py)
                z_val = max(ground_z + 0.45, z_start * (1.0 - t) + z_end * t + arch)
                pts_3d.append([round(px, 2), round(py, 2), round(z_val, 2)])
        elif is_bridge and hw != "steps":
            offset_z = 0.48 + max(1, layer) * 4.5
            raw_g = [sample_dtm_grid(dtm, px, py) for px, py in subdivided]
            dry_floor = water_rel_z + 6.5
            dry_indices = [idx for idx, g in enumerate(raw_g) if g >= dry_floor]
            cleaned_g = raw_g[:]
            if dry_indices:
                for idx in range(len(cleaned_g)):
                    if cleaned_g[idx] < dry_floor:
                        left_i = max((d for d in dry_indices if d <= idx), default=dry_indices[0])
                        right_i = min((d for d in dry_indices if d >= idx), default=dry_indices[-1])
                        if left_i == right_i:
                            cleaned_g[idx] = raw_g[left_i]
                        else:
                            frac = (idx - left_i) / (right_i - left_i)
                            cleaned_g[idx] = raw_g[left_i] * (1.0 - frac) + raw_g[right_i] * frac
            else:
                cleaned_g = [max(g, water_rel_z + 8.0) for g in raw_g]

            zs = [g + offset_z for g in cleaned_g]
            n_z = len(zs)
            for _ in range(3):
                for i in range(1, n_z - 1):
                    for span in (1, 2, 3):
                        li = max(0, i - span)
                        ri = min(n_z - 1, i + span)
                        if ri > li:
                            chord = zs[li] + (zs[ri] - zs[li]) * ((i - li) / (ri - li))
                            if chord - zs[i] > 0.55:
                                zs[i] = chord
            for _ in range(8):
                nxt_z = zs[:]
                for i in range(1, n_z - 1):
                    nxt_z[i] = max(raw_g[i] + 0.65, 0.25 * zs[i - 1] + 0.5 * zs[i] + 0.25 * zs[i + 1])
                zs = nxt_z

            for (px, py), zv in zip(subdivided, zs):
                pts_3d.append([round(px, 2), round(py, 2), round(zv, 2)])
        else:
            for px, py in subdivided:
                z_val = sample_dtm_grid(dtm, px, py) + 0.55
                pts_3d.append([round(px, 2), round(py, 2), round(z_val, 2)])

        road_entry = {
            "id": wid,
            "name": name,
            "kind": hw,
            "bridge": is_bridge,
            "oneway": is_oneway,
            "width": round(width_m, 2),
            "points": pts_3d,
        }
        # 保留原始共享几何点序，仅对 OSM oneway=-1 标注反向通行方向
        if is_oneway and oneway_dir == -1:
            road_entry["onewayDir"] = -1
        roads_out.append(road_entry)
        road_meta.append({
            "layer": layer,
            "start_nid": start_nid,
            "end_nid": end_nid,
            "node_pt_indices": node_pt_indices,
        })

    _align_parallel_bridge_decks(roads_out, road_meta)
    _stitch_bridge_and_ramp_endpoints(roads_out, road_meta, dtm)
    _connect_qiansimen_approach_ramps(roads_out, dtm, road_meta)
    drivable_indices = _enforce_clearances_welds_and_slopes(roads_out, road_meta, water_rel_z)
    return roads_out, road_meta, drivable_indices


def _align_parallel_bridge_decks(roads_out: list[dict], road_meta: list[dict]) -> None:
    bridge_indices = [
        idx for idx, rd in enumerate(roads_out)
        if rd["bridge"] and rd["kind"] != "steps" and "千厮门" not in rd["name"] and len(rd["points"]) >= 2
    ]
    for _ in range(2):
        target_z_acc: dict[int, list[float]] = {
            idx: [p[2] for p in roads_out[idx]["points"]] for idx in bridge_indices
        }
        for ai in range(len(bridge_indices)):
            idx_a = bridge_indices[ai]
            rd_a = roads_out[idx_a]
            lay_a = road_meta[idx_a]["layer"]
            for bi in range(ai + 1, len(bridge_indices)):
                idx_b = bridge_indices[bi]
                rd_b = roads_out[idx_b]
                if lay_a != road_meta[idx_b]["layer"]:
                    continue
                same_corridor = (rd_a["name"] != "" and rd_a["name"] == rd_b["name"])
                if not same_corridor and not (rd_a["oneway"] and rd_b["oneway"]):
                    continue
                matched_a: list[tuple[int, float]] = []
                matched_b: list[tuple[int, float]] = []
                for pi, p in enumerate(rd_a["points"]):
                    d, zb, dvec = _nearest_point_on_road(p[0], p[1], rd_b["points"])
                    if d <= 12.5:
                        da = _seg_dir_2d(rd_a["points"], pi)
                        if abs(da[0] * dvec[0] + da[1] * dvec[1]) >= 0.72:
                            matched_a.append((pi, max(p[2], zb)))
                for pi, p in enumerate(rd_b["points"]):
                    d, za, dvec = _nearest_point_on_road(p[0], p[1], rd_a["points"])
                    if d <= 12.5:
                        db = _seg_dir_2d(rd_b["points"], pi)
                        if abs(db[0] * dvec[0] + db[1] * dvec[1]) >= 0.72:
                            matched_b.append((pi, max(p[2], za)))
                if len(matched_a) >= 2 and len(matched_b) >= 2:
                    for pi, z_hi in matched_a:
                        target_z_acc[idx_a][pi] = max(target_z_acc[idx_a][pi], z_hi)
                    for pi, z_hi in matched_b:
                        target_z_acc[idx_b][pi] = max(target_z_acc[idx_b][pi], z_hi)

        for idx in bridge_indices:
            zs = target_z_acc[idx]
            n_z = len(zs)
            for _ in range(6):
                nxt = zs[:]
                for i in range(1, n_z - 1):
                    nxt[i] = 0.25 * zs[i - 1] + 0.5 * zs[i] + 0.25 * zs[i + 1]
                zs = nxt
            for i, zv in enumerate(zs):
                roads_out[idx]["points"][i][2] = round(zv, 2)


def _stitch_bridge_and_ramp_endpoints(
    roads_out: list[dict],
    road_meta: list[dict],
    dtm: list[list[float]],
) -> None:
    node_endpoints: dict[int, list[tuple[int, int]]] = {}
    for idx, meta in enumerate(road_meta):
        if roads_out[idx]["kind"] == "steps":
            continue
        node_endpoints.setdefault(meta["start_nid"], []).append((idx, 0))
        node_endpoints.setdefault(meta["end_nid"], []).append((idx, len(roads_out[idx]["points"]) - 1))

    for refs in node_endpoints.values():
        if len(refs) < 2:
            continue
        bridge_refs = [r for r in refs if roads_out[r[0]]["bridge"] and not roads_out[r[0]]["kind"].endswith("_link")]
        if len(bridge_refs) >= 2:
            z_vals = [roads_out[r[0]]["points"][r[1]][2] for r in bridge_refs]
            if max(z_vals) - min(z_vals) <= 9.0:
                z_join = round(sum(z_vals) / len(z_vals), 2)
                for r_idx, p_idx in bridge_refs:
                    pts = roads_out[r_idx]["points"]
                    delta = z_join - pts[p_idx][2]
                    n_p = len(pts)
                    blend_span = min(4, n_p - 1)
                    for k in range(blend_span + 1):
                        ti = p_idx + k if p_idx == 0 else p_idx - k
                        if 0 <= ti < n_p:
                            w_fade = 1.0 - (k / max(1, blend_span + 1))
                            pts[ti][2] = round(pts[ti][2] + delta * w_fade, 2)
        elif len(bridge_refs) == 1:
            b_idx, b_pi = bridge_refs[0]
            b_name = roads_out[b_idx]["name"]
            if b_name:
                surf_ref = next(
                    (
                        r for r in refs
                        if r[0] != b_idx and not roads_out[r[0]]["bridge"] and roads_out[r[0]]["name"] == b_name
                    ),
                    None,
                )
                if surf_ref is not None:
                    s_idx, s_pi = surf_ref
                    z_surf = roads_out[s_idx]["points"][s_pi][2]
                    pts = roads_out[b_idx]["points"]
                    delta = z_surf - pts[b_pi][2]
                    if abs(delta) <= 7.5:
                        n_p = len(pts)
                        blend_span = min(4, n_p - 1)
                        for k in range(blend_span + 1):
                            ti = b_pi + k if b_pi == 0 else b_pi - k
                            if 0 <= ti < n_p:
                                w_fade = 1.0 - (k / max(1, blend_span + 1))
                                pts[ti][2] = round(pts[ti][2] + delta * w_fade, 2)

    node_all_refs: dict[int, list[tuple[int, int]]] = {}
    for idx, meta in enumerate(road_meta):
        if roads_out[idx]["kind"] == "steps":
            continue
        for nid, p_idx in meta["node_pt_indices"].items():
            node_all_refs.setdefault(nid, []).append((idx, p_idx))

    def find_topology_anchor(nid: int, cur_idx: int, cur_layer: int) -> tuple[bool, float]:
        candidates: list[tuple[tuple[int, int, int], float]] = []
        for o_idx, o_pi in node_all_refs.get(nid, []):
            if o_idx == cur_idx:
                continue
            o_rd = roads_out[o_idx]
            is_link = o_rd["kind"].endswith("_link")
            if is_link and o_rd["bridge"]:
                continue
            layer_diff = abs(road_meta[o_idx]["layer"] - cur_layer)
            rank = (1 if is_link else 0, layer_diff, 0 if o_rd["bridge"] else 1)
            candidates.append((rank, o_rd["points"][o_pi][2]))
        if not candidates:
            return False, 0.0
        candidates.sort(key=lambda item: item[0])
        return True, candidates[0][1]

    def pick_best_link_anchor(
        px: float,
        py: float,
        cur_idx: int,
        cur_layer: int,
        ref_z: float,
        prefer_bridge: bool,
    ) -> tuple[bool, float]:
        best_score = 1e9
        best_z = ref_z
        found = False
        for o_idx, o_rd in enumerate(roads_out):
            if o_idx == cur_idx or o_rd["kind"] == "steps" or o_rd["kind"].endswith("_link"):
                continue
            d, oz, _ = _nearest_point_on_road(px, py, o_rd["points"])
            if d > 6.5:
                continue
            dz = abs(oz - ref_z)
            if dz > 14.0:
                continue
            layer_penalty = abs(road_meta[o_idx]["layer"] - cur_layer) * 4.0
            bridge_bonus = -3.0 if (prefer_bridge and o_rd["bridge"]) else 0.0
            score = d * 1.4 + dz * 0.85 + layer_penalty + bridge_bonus
            if score < best_score:
                best_score = score
                best_z = oz
                found = True
        return found, best_z

    for idx, rd in enumerate(roads_out):
        if not (rd["bridge"] and rd["kind"].endswith("_link")):
            continue
        pts = rd["points"]
        if len(pts) < 2:
            continue
        meta = road_meta[idx]
        cur_layer = meta["layer"]
        z0 = pts[0][2]
        z1 = pts[-1][2]
        anchor0, topo_z0 = find_topology_anchor(meta["start_nid"], idx, cur_layer)
        if anchor0:
            z0 = topo_z0
        anchor1, topo_z1 = find_topology_anchor(meta["end_nid"], idx, cur_layer)
        if anchor1:
            z1 = topo_z1
        if not anchor0:
            ref0 = z1 if anchor1 else z0
            ok0, cand0 = pick_best_link_anchor(pts[0][0], pts[0][1], idx, cur_layer, ref0, True)
            if ok0:
                z0 = cand0
                anchor0 = True
        if not anchor1:
            ref1 = z0 if anchor0 else z1
            ok1, cand1 = pick_best_link_anchor(pts[-1][0], pts[-1][1], idx, cur_layer, ref1, True)
            if ok1:
                z1 = cand1
                anchor1 = True
        if anchor0 or anchor1:
            tot_len = sum(
                math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1])
                for k in range(len(pts) - 1)
            )
            acc = 0.0
            for k in range(len(pts)):
                if k > 0:
                    acc += math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1])
                frac = acc / max(1.0, tot_len)
                gz = sample_dtm_grid(dtm, pts[k][0], pts[k][1])
                pts[k][2] = round(max(gz + 0.55, z0 * (1.0 - frac) + z1 * frac), 2)


def _connect_qiansimen_approach_ramps(
    roads_out: list[dict],
    dtm: list[list[float]],
    road_meta: list[dict] | None = None,
) -> None:
    """贯通千厮门大桥南北引道，同步维护 OSM 节点索引并记录显式人工衔接关系"""
    road_by_id = {rd["id"]: rd for rd in roads_out}
    meta_by_id = (
        {rd["id"]: meta for rd, meta in zip(roads_out, road_meta)}
        if road_meta is not None
        else {}
    )
    if 345984423 in road_by_id and 345984422 in road_by_id:
        r_s = road_by_id[345984423]
        r_target = road_by_id[345984422]
        tx, ty, tz = r_target["points"][-1]
        sx, sy, _ = r_s["points"][0]
        bridge_prefix = [
            [round(tx + (sx - tx) * (k / 3.0), 2), round(ty + (sy - ty) * (k / 3.0), 2), tz]
            for k in range(3)
        ]
        r_s["points"] = bridge_prefix + r_s["points"]
        if 345984423 in meta_by_id:
            prefix_len = len(bridge_prefix)
            meta_s = meta_by_id[345984423]
            meta_s["node_pt_indices"] = {
                nid: pi + prefix_len for nid, pi in meta_s["node_pt_indices"].items()
            }
            meta_s.setdefault("explicit_joins", []).append(
                (345984422, len(r_target["points"]) - 1, 0)
            )
        pts_s = r_s["points"]
        z_end = pts_s[-1][2]
        tot_s = sum(
            math.hypot(pts_s[k + 1][0] - pts_s[k][0], pts_s[k + 1][1] - pts_s[k][1])
            for k in range(len(pts_s) - 1)
        )
        climb_len = max(1.0, tot_s - 32.0)
        acc_s = 0.0
        for k in range(len(pts_s)):
            if k > 0:
                acc_s += math.hypot(pts_s[k][0] - pts_s[k - 1][0], pts_s[k][1] - pts_s[k - 1][1])
            frac = min(1.0, acc_s / climb_len)
            gz = sample_dtm_grid(dtm, pts_s[k][0], pts_s[k][1])
            pts_s[k][2] = round(max(gz + 0.55, tz * (1.0 - frac) + z_end * frac), 2)

    if 345984418 in road_by_id and 819801616 in road_by_id:
        r_nl = road_by_id[345984418]
        pts_nl = r_nl["points"]
        pts_616 = road_by_id[819801616]["points"]
        sx, sy, _ = pts_nl[0]
        best_idx = min(
            range(len(pts_616)),
            key=lambda i: math.hypot(pts_616[i][0] - sx, pts_616[i][1] - sy),
        )
        best_pt = pts_616[best_idx]
        pts_nl[0] = [best_pt[0], best_pt[1], best_pt[2]]
        if 345984418 in meta_by_id:
            meta_nl = meta_by_id[345984418]
            # 起点已吸附至北滨一路既有节点，移除失效的原 OSM 节点索引并改为显式衔接
            meta_nl["node_pt_indices"] = {
                nid: pi for nid, pi in meta_nl["node_pt_indices"].items() if pi != 0
            }
            meta_nl.setdefault("explicit_joins", []).append((819801616, best_idx, 0))
        z_land = best_pt[2]
        z_hi = pts_nl[-1][2]
        tot_nl = sum(
            math.hypot(pts_nl[k + 1][0] - pts_nl[k][0], pts_nl[k + 1][1] - pts_nl[k][1])
            for k in range(len(pts_nl) - 1)
        )
        slope_len_nl = max(1.0, tot_nl - 52.0)
        acc_nl = 0.0
        for k in range(len(pts_nl)):
            if k > 0:
                acc_nl += math.hypot(pts_nl[k][0] - pts_nl[k - 1][0], pts_nl[k][1] - pts_nl[k - 1][1])
            frac = min(1.0, acc_nl / slope_len_nl)
            gz = sample_dtm_grid(dtm, pts_nl[k][0], pts_nl[k][1])
            pts_nl[k][2] = round(max(gz + 0.45, z_land * (1.0 - frac) + z_hi * frac), 2)

    if 345984424 in road_by_id and 819801616 in road_by_id:
        r_nr = road_by_id[345984424]
        pts_nr = r_nr["points"]
        pts_616 = road_by_id[819801616]["points"]
        ex, ey, _ = pts_nr[-1]
        best_idx = min(
            range(len(pts_616)),
            key=lambda i: math.hypot(pts_616[i][0] - ex, pts_616[i][1] - ey),
        )
        best_pt = pts_616[best_idx]
        pts_nr.append([best_pt[0], best_pt[1], best_pt[2]])
        if 345984424 in meta_by_id:
            meta_by_id[345984424].setdefault("explicit_joins", []).append(
                (819801616, best_idx, len(pts_nr) - 1)
            )
        z_hi = pts_nr[0][2]
        z_land = best_pt[2]
        tot_nr = sum(
            math.hypot(pts_nr[k + 1][0] - pts_nr[k][0], pts_nr[k + 1][1] - pts_nr[k][1])
            for k in range(len(pts_nr) - 1)
        )
        gore_nr = 52.0
        slope_len_nr = max(1.0, tot_nr - gore_nr)
        acc_nr = 0.0
        for k in range(len(pts_nr)):
            if k > 0:
                acc_nr += math.hypot(pts_nr[k][0] - pts_nr[k - 1][0], pts_nr[k][1] - pts_nr[k - 1][1])
            frac = max(0.0, (acc_nr - gore_nr) / slope_len_nr)
            gz = sample_dtm_grid(dtm, pts_nr[k][0], pts_nr[k][1])
            pts_nr[k][2] = round(max(gz + 0.45, z_hi * (1.0 - frac) + z_land * frac), 2)


def _enforce_clearances_welds_and_slopes(
    roads_out: list[dict],
    road_meta: list[dict],
    water_rel_z: float,
) -> list[int]:
    bridge_over_indices = [
        i for i, rd in enumerate(roads_out)
        if rd["bridge"] and rd["kind"] != "steps" and len(rd["points"]) >= 2
    ]
    drivable_indices = [
        i for i, rd in enumerate(roads_out)
        if rd["kind"] not in ("steps", "pedestrian") and len(rd["points"]) >= 2
    ]

    for _ in range(2):
        for idx_a in bridge_over_indices:
            pts_a = roads_out[idx_a]["points"]
            for idx_b in drivable_indices:
                if idx_b == idx_a:
                    continue
                pts_b = roads_out[idx_b]["points"]
                for ka in range(len(pts_a) - 1):
                    for kb in range(len(pts_b) - 1):
                        hit = _seg_cross_2d(pts_a[ka], pts_a[ka + 1], pts_b[kb], pts_b[kb + 1])
                        if hit is None:
                            continue
                        _, _, za, zb = hit
                        dy = za - zb
                        if 0.7 < dy < 6.4:
                            lift = 6.4 - dy
                            for off, w_lift in ((-1, 0.5), (0, 1.0), (1, 1.0), (2, 0.5)):
                                ti = ka + off
                                if 0 <= ti < len(pts_a):
                                    pts_a[ti][2] = round(pts_a[ti][2] + lift * w_lift, 2)
    for idx_a in bridge_over_indices:
        pts_a = roads_out[idx_a]["points"]
        if len(pts_a) >= 3 and math.hypot(pts_a[0][0] - pts_a[-1][0], pts_a[0][1] - pts_a[-1][1]) < 0.2:
            z_loop = max(pts_a[0][2], pts_a[-1][2])
            pts_a[0][2] = z_loop
            pts_a[-1][2] = z_loop

    for _ in range(2):
        end_clusters: list[list[tuple[int, int]]] = []
        for idx in drivable_indices:
            pts = roads_out[idx]["points"]
            for p_idx in (0, len(pts) - 1):
                px, py, pz = pts[p_idx]
                placed = False
                for cluster in end_clusters:
                    c_idx, c_pi = cluster[0]
                    cx, cy, cz = roads_out[c_idx]["points"][c_pi]
                    if math.hypot(px - cx, py - cy) < 1.2 and abs(pz - cz) <= 5.2:
                        cluster.append((idx, p_idx))
                        placed = True
                        break
                if not placed:
                    end_clusters.append([(idx, p_idx)])

        for cluster in end_clusters:
            if len(cluster) < 2:
                continue
            z_vals = [roads_out[i]["points"][pi][2] for i, pi in cluster]
            if max(z_vals) - min(z_vals) <= 0.12:
                continue
            surf_zs = [roads_out[i]["points"][pi][2] for i, pi in cluster if not roads_out[i]["bridge"]]
            z_weld = round(sum(surf_zs) / len(surf_zs), 2) if surf_zs else round(sum(z_vals) / len(z_vals), 2)
            for r_idx, p_idx in cluster:
                pts = roads_out[r_idx]["points"]
                delta = z_weld - pts[p_idx][2]
                if abs(delta) < 0.02:
                    continue
                n_p = len(pts)
                blend_span = min(5, n_p - 1)
                for k in range(blend_span + 1):
                    ti = p_idx + k if p_idx == 0 else p_idx - k
                    if 0 <= ti < n_p:
                        w_fade = 1.0 - (k / max(1, blend_span + 1))
                        pts[ti][2] = round(pts[ti][2] + delta * w_fade, 2)

    for idx in drivable_indices:
        rd = roads_out[idx]
        if rd["bridge"]:
            continue
        pts = rd["points"]
        n_p = len(pts)
        if n_p < 3:
            continue
        for _ in range(4):
            nxt = [p[2] for p in pts]
            for k in range(1, n_p - 1):
                d_prev = max(1.0, math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]))
                d_next = max(1.0, math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]))
                s_prev = abs(pts[k][2] - pts[k - 1][2]) / d_prev
                s_next = abs(pts[k + 1][2] - pts[k][2]) / d_next
                if s_prev > 0.22 or s_next > 0.22:
                    w_prev = d_next / (d_prev + d_next)
                    interp_z = pts[k - 1][2] * w_prev + pts[k + 1][2] * (1.0 - w_prev)
                    nxt[k] = round(pts[k][2] * 0.45 + interp_z * 0.55, 2)
            for k in range(1, n_p - 1):
                pts[k][2] = nxt[k]

    dry_road_floor = round(water_rel_z + 1.45, 2)
    for idx in drivable_indices:
        for p in roads_out[idx]["points"]:
            if p[2] < dry_road_floor:
                p[2] = dry_road_floor

    for idx in drivable_indices:
        pts = roads_out[idx]["points"]
        lay_a = road_meta[idx]["layer"]
        for p_idx in (0, len(pts) - 1):
            px, py, pz = pts[p_idx]
            best_d = 2.2
            best_oz = pz
            found_t = False
            for o_idx in drivable_indices:
                if o_idx == idx or abs(road_meta[o_idx]["layer"] - lay_a) > 1:
                    continue
                d, oz, _ = _nearest_point_on_road(px, py, roads_out[o_idx]["points"])
                if d < best_d and 0.08 < abs(oz - pz) <= 3.5:
                    best_d = d
                    best_oz = oz
                    found_t = True
            if found_t:
                delta = best_oz - pz
                n_p = len(pts)
                blend_span = min(5, n_p - 1)
                for k in range(blend_span + 1):
                    ti = p_idx + k if p_idx == 0 else p_idx - k
                    if 0 <= ti < n_p:
                        w_fade = 1.0 - (k / max(1, blend_span + 1))
                        pts[ti][2] = round(max(dry_road_floor, pts[ti][2] + delta * w_fade), 2)

    for rd in roads_out:
        if rd["kind"] != "steps":
            continue
        pts = rd["points"]
        for _ in range(4):
            for k in range(len(pts) - 1):
                dh = max(0.5, math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]))
                dz = pts[k + 1][2] - pts[k][2]
                max_dz = dh * 0.72
                if abs(dz) > max_dz:
                    mid_z = 0.5 * (pts[k][2] + pts[k + 1][2])
                    half_step = 0.5 * max_dz * (1.0 if dz > 0 else -1.0)
                    pts[k][2] = round(mid_z - half_step, 2)
                    pts[k + 1][2] = round(mid_z + half_step, 2)

    for idx, rd in enumerate(roads_out):
        if rd["bridge"] and rd["kind"] == "pedestrian":
            pts = rd["points"]
            for p in pts:
                for o_idx, o_rd in enumerate(roads_out):
                    if o_idx == idx or o_rd["bridge"] or o_rd["kind"] == "steps":
                        continue
                    d, oz, _ = _nearest_point_on_road(p[0], p[1], o_rd["points"])
                    if d < 4.0 and -4.0 < (p[2] - oz) < 5.2:
                        p[2] = round(oz + 5.2, 2)
            z_max_ped = max(p[2] for p in pts)
            z_min_ped = min(p[2] for p in pts)
            if z_max_ped - z_min_ped > 2.0 and len(pts) >= 3:
                for i in range(1, len(pts) - 1):
                    frac = i / (len(pts) - 1)
                    chord = pts[0][2] * (1.0 - frac) + pts[-1][2] * frac
                    pts[i][2] = round(max(pts[i][2], chord), 2)

    non_step_indices = [idx for idx, rd in enumerate(roads_out) if rd["kind"] != "steps" and len(rd["points"]) >= 2]
    for ai in range(len(non_step_indices)):
        idx_a = non_step_indices[ai]
        rd_a = roads_out[idx_a]
        for bi in range(ai + 1, len(non_step_indices)):
            idx_b = non_step_indices[bi]
            rd_b = roads_out[idx_b]
            if not rd_a["bridge"] and not rd_b["bridge"]:
                continue
            min_d = 1e9
            parallel_hits = 0
            for pi, p in enumerate(rd_a["points"]):
                d, zb, dvec = _nearest_point_on_road(p[0], p[1], rd_b["points"])
                if d < 0.5 * (rd_a["width"] + rd_b["width"]) and abs(p[2] - zb) < 4.6:
                    da = _seg_dir_2d(rd_a["points"], pi)
                    if abs(da[0] * dvec[0] + da[1] * dvec[1]) >= 0.72:
                        parallel_hits += 1
                        if d < min_d:
                            min_d = d
            if parallel_hits >= 2 and min_d > 2.2:
                max_sum_half = min_d - 0.25
                cur_sum_half = 0.5 * (rd_a["width"] + rd_b["width"])
                if cur_sum_half > max_sum_half:
                    scale = max_sum_half / cur_sum_half
                    min_a = 3.4 if rd_a["kind"] == "pedestrian" else 4.4
                    min_b = 3.4 if rd_b["kind"] == "pedestrian" else 4.4
                    rd_a["width"] = round(max(min_a, rd_a["width"] * scale), 2)
                    rd_b["width"] = round(max(min_b, rd_b["width"] * scale), 2)

    return drivable_indices
