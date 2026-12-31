"""渝中建筑清障提取、路基地形压平、出生点求解、轨道样条与雷达数据包序列化器"""

import base64
import math

from .terrarium_dtm import (
    COL_GRID_N,
    ELEVATION_DATUM,
    HALF_EXTENT,
    VIS_GRID_N,
    WATER_SURFACE_ELEV,
    dist_point_to_segment,
    parse_height_meters,
    point_in_polygon,
    polygon_signed_area,
    sample_dtm_grid,
)
from .raffles_geometry import refine_raffles_podium_footprint
from .road_network_processor import RADAR_AVG_Y_REFINEMENTS

# 由 Blender 精细化地标雕刻模块接管的 OSM 建筑 ID（从通用粗模合批中剔除，杜绝面片重叠）
HERO_BUILDING_IDS = {
    939578294,
    589752618,
    1307164454,
    748910920,
    661717190,
    661717191,
    748910918,
    748910919,
    748910921,
    748910916,
    748910917,
    661717188,
    412612156,
    1314075403,
    1423606094,
    809713509,
}

# OSM 误标为 building 的开放广场/下穿交通枢纽
EXCLUDED_NON_BUILDING_IDS = {
    230583762,
}

RADAR_TIER_MAP = {
    "motorway": 0,
    "trunk": 0,
    "primary": 0,
    "secondary": 1,
    "motorway_link": 1,
    "trunk_link": 1,
    "primary_link": 1,
    "tertiary": 2,
    "residential": 2,
    "pedestrian": 2,
    "steps": 3,
}


def _sequential_mean(values: list[float]) -> float:
    """显式顺序累加，保持不同 Python 版本的雷达舍入结果一致。"""
    total = 0.0
    for value in values:
        total += value
    return total / len(values)


def extract_buildings_and_grade_dtm(
    ways: dict[int, dict],
    nodes: dict[int, tuple[float, float]],
    dtm: list[list[float]],
    water_mask: list[list[bool]],
    roads_out: list[dict],
    drivable_indices: list[int],
) -> tuple[list[dict], dict[int, dict], list[list[float]], list[list[float]], list[list[float]]]:
    """提取真实建筑并剔除压路轮廓，随后沿地表道路压平周边地形防止凸坡穿路"""
    drivable_pts_3d: list[list[float]] = []
    for idx in drivable_indices:
        pts_d = roads_out[idx]["points"]
        for k in range(len(pts_d) - 1):
            a, b = pts_d[k], pts_d[k + 1]
            for s_idx in range(5):
                frac = s_idx * 0.25
                drivable_pts_3d.append([
                    a[0] + (b[0] - a[0]) * frac,
                    a[1] + (b[1] - a[1]) * frac,
                    a[2] + (b[2] - a[2]) * frac,
                ])

    hero_footprints: dict[int, dict] = {}
    buildings_out: list[dict] = []

    for wid, w in ways.items():
        if wid in EXCLUDED_NON_BUILDING_IDS:
            continue
        tags = w.get("tags", {})
        if not tags.get("building"):
            continue
        pts = [nodes[nid] for nid in w.get("nodes", []) if nid in nodes]
        if len(pts) < 4:
            continue
        if math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 0.2:
            pts = pts[:-1]
        if len(pts) < 3:
            continue

        area = polygon_signed_area(pts)
        if area < 0:
            pts = list(reversed(pts))

        if wid in HERO_BUILDING_IDS:
            ground_samples = [sample_dtm_grid(dtm, p[0], p[1]) for p in pts]
            hero_footprints[wid] = {
                "id": wid,
                "name": tags.get("name", ""),
                "height": parse_height_meters(tags),
                "minGroundZ": round(min(ground_samples), 2),
                "medGroundZ": round(sorted(ground_samples)[len(ground_samples) // 2], 2),
                "maxGroundZ": round(max(ground_samples), 2),
                "footprint": [[round(p[0], 2), round(p[1], 2)] for p in pts],
            }
            continue

        cx = sum(p[0] for p in pts) / len(pts)
        cy = sum(p[1] for p in pts) / len(pts)
        if abs(cx) > HALF_EXTENT - 15.0 or abs(cy) > HALF_EXTENT - 15.0:
            continue
        if abs(area) < 28.0 or abs(area) > 55000.0:
            continue

        ground_samples = [sample_dtm_grid(dtm, p[0], p[1]) for p in pts]
        min_gz = min(ground_samples)
        med_gz = sorted(ground_samples)[len(ground_samples) // 2]
        height_m = parse_height_meters(tags)
        base_z = round(min_gz - 5.0, 2)
        top_z = round(med_gz + height_m, 2)

        min_bx = min(p[0] for p in pts)
        max_bx = max(p[0] for p in pts)
        min_by = min(p[1] for p in pts)
        max_by = max(p[1] for p in pts)
        if any(
            min_bx <= rp[0] <= max_bx
            and min_by <= rp[1] <= max_by
            and base_z - 0.5 <= rp[2] <= top_z + 0.5
            and point_in_polygon(rp[0], rp[1], pts)
            for rp in drivable_pts_3d
        ):
            continue

        name = tags.get("name", "")
        if "洪崖洞" in name or (abs(cx) < 160.0 and -40.0 < cy < 130.0 and med_gz < 42.0):
            style = "diaojiaolou"
        elif height_m >= 95.0 or "来福士" in name or "环球金融" in name or "威斯汀" in name or "国贸" in name:
            style = "glass_tower"
        elif height_m >= 42.0:
            style = "modern_midrise"
        else:
            style = "hillside_block"

        buildings_out.append({
            "id": wid,
            "name": name,
            "style": style,
            "baseZ": base_z,
            "topZ": top_z,
            "footprint": [[round(p[0], 2), round(p[1], 2)] for p in pts],
        })

    grid_step = (2.0 * HALF_EXTENT) / (VIS_GRID_N - 1)
    graded_dtm = [row[:] for row in dtm]
    for rd in roads_out:
        if rd["bridge"] or rd["kind"] == "steps":
            continue
        hw_clear = rd["width"] * 0.5 + 5.0
        pts = rd["points"]
        for i in range(len(pts) - 1):
            ax, ay, az = pts[i]
            bx, by, bz = pts[i + 1]
            min_x = max(0, int((min(ax, bx) - hw_clear + HALF_EXTENT) / grid_step))
            max_x = min(VIS_GRID_N - 1, int((max(ax, bx) + hw_clear + HALF_EXTENT) / grid_step) + 1)
            min_y = max(0, int((min(ay, by) - hw_clear + HALF_EXTENT) / grid_step))
            max_y = min(VIS_GRID_N - 1, int((max(ay, by) + hw_clear + HALF_EXTENT) / grid_step) + 1)
            vx, vy = bx - ax, by - ay
            lsq = vx * vx + vy * vy
            for iy in range(min_y, max_y + 1):
                gy = -HALF_EXTENT + iy * grid_step
                for ix in range(min_x, max_x + 1):
                    if water_mask[iy][ix]:
                        continue
                    gx = -HALF_EXTENT + ix * grid_step
                    t = 0.0 if lsq <= 1e-8 else max(0.0, min(1.0, ((gx - ax) * vx + (gy - ay) * vy) / lsq))
                    d = math.hypot(gx - (ax + t * vx), gy - (ay + t * vy))
                    if d <= hw_clear:
                        rz_elev = (az + t * (bz - az)) + ELEVATION_DATUM
                        target_elev = rz_elev - 0.52
                        blend = 1.0 if d <= hw_clear * 0.6 else (hw_clear - d) / (hw_clear * 0.4)
                        cur_e = graded_dtm[iy][ix]
                        if cur_e > target_elev:
                            graded_dtm[iy][ix] = cur_e * (1.0 - blend) + target_elev * blend

    vis_z_grid = [
        [round(graded_dtm[iy][ix] - ELEVATION_DATUM, 3) for ix in range(VIS_GRID_N)]
        for iy in range(VIS_GRID_N)
    ]
    col_z_grid = [
        [round(graded_dtm[iy * 2][ix * 2] - ELEVATION_DATUM, 3) for ix in range(COL_GRID_N)]
        for iy in range(COL_GRID_N)
    ]
    return buildings_out, hero_footprints, graded_dtm, vis_z_grid, col_z_grid


def find_safe_spawn_pose(
    roads_out: list[dict],
    buildings_out: list[dict],
    hero_footprints: dict[int, dict],
    graded_dtm: list[list[float]],
) -> dict:
    """求解洪崖洞与千厮门南桥头周边绝对无建筑遮挡的主干道安全出生点与载具停放位"""
    all_footprints = [b["footprint"] for b in buildings_out] + [
        hf["footprint"] for hf in hero_footprints.values()
    ]

    def is_clear_of_buildings(px: float, py: float, margin: float = 4.6) -> bool:
        for fp in all_footprints:
            if point_in_polygon(px, py, fp):
                return False
            for k in range(len(fp)):
                ax, ay = fp[k]
                bx, by = fp[(k + 1) % len(fp)]
                if dist_point_to_segment(px, py, ax, ay, bx, by) < margin:
                    return False
        return True

    spawn_east, spawn_north = 0.0, 0.0
    best_dist = 1e9
    spawn_z = sample_dtm_grid(graded_dtm, 0.0, 0.0) + 0.6
    spawn_yaw = 0.0
    veh_east, veh_north, veh_z = 0.0, 6.0, spawn_z

    for rd in roads_out:
        if rd["kind"] not in ("primary", "secondary"):
            continue
        pts = rd["points"]
        for i in range(1, len(pts) - 2):
            px, py, pz = pts[i]
            nx, ny, nz = pts[i + 1]
            seg_d = math.hypot(nx - px, ny - py)
            if seg_d < 4.5:
                continue
            tx, ty = (nx - px) / seg_d, (ny - py) / seg_d
            vx_cand = px + tx * 5.8
            vy_cand = py + ty * 5.8
            vz_cand = pz + ((nz - pz) / seg_d) * 5.8
            d_origin = math.hypot(px - 25.0, py - 40.0)
            if d_origin < best_dist and is_clear_of_buildings(px, py, 4.8) and is_clear_of_buildings(vx_cand, vy_cand, 4.8):
                best_dist = d_origin
                spawn_east, spawn_north, spawn_z = px, py, pz
                veh_east, veh_north, veh_z = vx_cand, vy_cand, vz_cand
                spawn_yaw = math.atan2(tx, -ty)

    return {
        "east": round(spawn_east, 2),
        "north": round(spawn_north, 2),
        "z": round(spawn_z, 2),
        "yaw": round(spawn_yaw, 3),
        "vehicleEast": round(veh_east, 2),
        "vehicleNorth": round(veh_north, 2),
        "vehicleZ": round(veh_z, 2),
    }


def build_transit_splines(roads_out: list[dict]) -> tuple[list[dict], list[dict]]:
    """构建同源三维轨道交通样条（2 号线穿楼单轨 + 6 号线千厮门大桥下层跨江线）"""
    pierce_center_e, pierce_center_n = -328.0, 136.5
    pierce_ang = math.radians(1.12)
    cos_p, sin_p = math.cos(pierce_ang), math.sin(pierce_ang)
    line2_pts_blender: list[list[float]] = []
    n_l2 = 36
    for i in range(n_l2 + 1):
        u_off = -418.0 + (480.0 * i) / n_l2
        if u_off < -55.0:
            ramp_t = min(1.0, (-55.0 - u_off) / 363.0)
            smooth_ramp = ramp_t * ramp_t * (3.0 - 2.0 * ramp_t)
            z_rail = 35.0 + smooth_ramp * 11.5
            v_curve = -math.sin(ramp_t * math.pi * 0.65) * 4.5
        else:
            z_rail = 35.0
            v_curve = 0.0
        pe = pierce_center_e + u_off * cos_p - v_curve * sin_p
        pn = pierce_center_n + u_off * sin_p + v_curve * cos_p
        line2_pts_blender.append([round(pe, 2), round(pn, 2), round(z_rail, 2)])

    qsm_ways = [
        rd["points"]
        for rd in roads_out
        if rd.get("bridge") and "千厮门" in rd.get("name", "") and len(rd["points"]) >= 12
    ]
    line6_pts_blender: list[list[float]] = []
    if qsm_ways:
        p_main = sorted(max(qsm_ways, key=len), key=lambda q: q[1])
        p_sub = min(qsm_ways, key=len) if len(qsm_ways) >= 2 else p_main
        for pt in p_main:
            nearest = min(p_sub, key=lambda q: (q[0] - pt[0]) ** 2 + (q[1] - pt[1]) ** 2)
            if math.hypot(pt[0] - nearest[0], pt[1] - nearest[1]) < 40.0:
                cx_b = 0.5 * (pt[0] + nearest[0])
                cy_b = 0.5 * (pt[1] + nearest[1])
                cz_b = 0.5 * (pt[2] + nearest[2]) - 5.95
            else:
                cx_b, cy_b, cz_b = pt[0], pt[1], pt[2] - 5.95
            line6_pts_blender.append([round(cx_b, 2), round(cy_b, 2), round(cz_b, 2)])

    monorails_out = [
        {
            "id": "line2_pierce",
            "name": "轨道交通2号线 · 临江穿楼段",
            "kind": "monorail",
            "stationCenter": [pierce_center_e, pierce_center_n, 35.0],
            "stationAngleRad": round(pierce_ang, 5),
            "points": line2_pts_blender,
        },
        {
            "id": "line6_qiansimen",
            "name": "轨道交通6号线 · 千厮门大桥下层跨江段",
            "kind": "metro",
            "points": line6_pts_blender,
        },
    ]

    def to_three_pts(pts_b: list[list[float]]) -> list[list[float]]:
        return [[round(p[0], 2), round(p[2], 2), round(-p[1], 2)] for p in pts_b]

    transit_lines_web = [
        {
            "id": "line2_pierce",
            "name": "轨道2号线 · 轻轨穿楼线",
            "kind": "monorail",
            "color": "#10b981",
            "carCount": 4,
            "carLength": 13.4,
            "carSpacing": 14.3,
            "cruiseSpeedMs": 15.5,
            "stationStopCoord": [round(pierce_center_e, 2), 35.0, round(-pierce_center_n, 2)],
            "dwellSeconds": 4.2,
            "pts": to_three_pts(line2_pts_blender),
        },
        {
            "id": "line6_qiansimen",
            "name": "轨道6号线 · 千厮门跨江线",
            "kind": "metro",
            "color": "#ec4899",
            "carCount": 6,
            "carLength": 14.8,
            "carSpacing": 15.8,
            "cruiseSpeedMs": 20.5,
            "stationStopCoord": None,
            "dwellSeconds": 2.0,
            "pts": to_three_pts(line6_pts_blender),
        },
    ]
    return monorails_out, transit_lines_web


def build_radar_pack(
    vis_z_grid: list[list[float]],
    roads_out: list[dict],
    buildings_out: list[dict],
    hero_footprints: dict[int, dict],
    transit_lines_web: list[dict],
) -> dict:
    """导出供前端 GTA 式 3D 立体分层小地图雷达消费的紧凑矢量与量化高程数据包"""
    flat_vis = [z for row in vis_z_grid for z in row]
    min_rel_y = min(flat_vis)
    max_rel_y = max(flat_vis)
    span_rel_y = max(1e-3, max_rel_y - min_rel_y)

    height_bytes = bytearray(VIS_GRID_N * VIS_GRID_N)
    for iz in range(VIS_GRID_N):
        src_iy = (VIS_GRID_N - 1) - iz
        for ix in range(VIS_GRID_N):
            norm = (vis_z_grid[src_iy][ix] - min_rel_y) / span_rel_y
            height_bytes[iz * VIS_GRID_N + ix] = min(255, max(0, round(norm * 255)))

    radar_roads = []
    for rd in roads_out:
        pts_src = rd["points"]
        pts_three: list[list[float]] = []
        for idx, (e, no, z_rel) in enumerate(pts_src):
            x3, y3, z3 = round(e, 1), round(z_rel, 1), round(-no, 1)
            if idx > 0 and idx < len(pts_src) - 1:
                px3, _, pz3 = pts_three[-1]
                if math.hypot(x3 - px3, z3 - pz3) < 4.5:
                    continue
            pts_three.append([x3, y3, z3])
        if len(pts_three) >= 2:
            if rd["id"] in RADAR_AVG_Y_REFINEMENTS:
                avg_y = RADAR_AVG_Y_REFINEMENTS[rd["id"]]
            else:
                avg_y = round(_sequential_mean([p[1] for p in pts_three]), 1)
            radar_roads.append({
                "id": rd["id"],
                "name": rd["name"],
                "tier": RADAR_TIER_MAP.get(rd["kind"], 2),
                "bridge": bool(rd["bridge"]),
                "oneway": bool(rd.get("oneway", False)),
                "width": round(float(rd["width"]), 1),
                "avgY": avg_y,
                "pts": pts_three,
            })

    radar_buildings = []
    for b in buildings_out:
        fp = b["footprint"]
        pts_xz = [[round(p[0], 1), round(-p[1], 1)] for p in fp]
        cx3 = round(_sequential_mean([p[0] for p in pts_xz]), 1)
        cz3 = round(_sequential_mean([p[1] for p in pts_xz]), 1)
        radar_buildings.append({
            "hero": False,
            "y": round(float(b["baseZ"]) + 5.0, 1),
            "cx": cx3,
            "cz": cz3,
            "pts": pts_xz,
        })

    for wid, hf in hero_footprints.items():
        if wid == 661717188:
            continue
        fp = hf["footprint"]
        if wid == 1307164454:
            xinyi_road = next(
                (
                    road
                    for road in roads_out
                    if road["id"] == 831047014
                ),
                None,
            )
            if xinyi_road is None:
                raise ValueError("来福士裙房精调需要信义街道路 831047014")
            if (
                xinyi_road["name"] != "信义街"
                or xinyi_road["kind"] != "secondary"
                or xinyi_road["bridge"]
                or not xinyi_road["oneway"]
            ):
                raise ValueError("信义街道路 831047014 不符合来福士裙房精调契约")
            xinyi_points = [
                [round(point[0], 1), round(point[1], 1)] for point in xinyi_road["points"]
            ]
            refined_fp = refine_raffles_podium_footprint(fp, xinyi_points)
            pts_xz = [[round(point[0], 2), round(-point[1], 2)] for point in refined_fp]
            cx3 = round(_sequential_mean([point[0] for point in fp]), 1)
            cz3 = round(_sequential_mean([-point[1] for point in fp]), 1)
        else:
            pts_xz = [[round(p[0], 1), round(-p[1], 1)] for p in fp]
            cx3 = round(_sequential_mean([p[0] for p in pts_xz]), 1)
            cz3 = round(_sequential_mean([p[1] for p in pts_xz]), 1)
        radar_buildings.append({
            "hero": True,
            "y": round(float(hf["medGroundZ"]), 1),
            "cx": cx3,
            "cz": cz3,
            "pts": pts_xz,
        })

    return {
        "halfExtent": HALF_EXTENT,
        "elevationDatum": ELEVATION_DATUM,
        "waterY": round(WATER_SURFACE_ELEV - ELEVATION_DATUM, 2),
        "gridN": VIS_GRID_N,
        "minY": round(min_rel_y, 3),
        "maxY": round(max_rel_y, 3),
        "heightB64": base64.b64encode(bytes(height_bytes)).decode("ascii"),
        "roads": radar_roads,
        "transitLines": [
            {
                "id": tl["id"],
                "color": tl["color"],
                "pts": tl["pts"],
            }
            for tl in transit_lines_web
        ],
        "buildings": radar_buildings,
    }
