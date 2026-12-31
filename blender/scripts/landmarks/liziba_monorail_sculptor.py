"""李子坝轻轨穿楼 15 层商住大楼与 480m 跨座式单轨高架梁精细雕刻器"""

import math
import bmesh
import bpy
from mathutils import Vector

from .mesh_primitives import (
    MultiMatMeshBuilder,
    add_chuan_yu_flying_eave_roof,
    make_hero_material,
    regular_ngon_xy,
)


def sculpt_monorail_pierce_complex(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻李子坝/临江崖壁式「轻轨穿楼」15 层商住大楼与 480m 跨座式单轨 PC 轨道梁高架：
    - 1F~5F 商业住宅基座与临江仰拍观景平台
    - 6F~8F 贯通式镂空穿楼站厅（保留中间净空供 2 号线列车真实穿楼）
    - 9F~15F 退台公寓主塔楼、跨座式单轨 PC 轨道梁、独柱桥墩与东西两端山体隧道洞门
    """
    monorails = spec.get("monorails", [])
    l2_data = next((m for m in monorails if m.get("id") == "line2_pierce"), None)

    mat_cream_wall = make_hero_material("Mat_LZB_CreamFacade", "#DDD3C2", roughness=0.68)
    mat_terracotta = make_hero_material("Mat_LZB_TerracottaTrim", "#B84A32", roughness=0.58)
    mat_beam_conc = make_hero_material("Mat_LZB_MonorailGirder", "#9AA3AE", roughness=0.76, metallic=0.06)
    mat_dark_frame = make_hero_material("Mat_LZB_PortalDark", "#1F2630", roughness=0.64, metallic=0.22)
    mat_warm_station = make_hero_material(
        "Mat_LZB_StationWarmGlow",
        "#FFD07A",
        roughness=0.24,
        emission_hex="#FFB84A",
        emission_strength=2.5,
    )

    builder = MultiMatMeshBuilder([
        mat_cream_wall,
        mat_terracotta,
        mat_beam_conc,
        mat_dark_frame,
        mat_warm_station,
    ])
    IDX_WALL, IDX_TERRA, IDX_CONC, IDX_DARK, IDX_GLOW = 0, 1, 2, 3, 4

    if not l2_data:
        return builder.to_object("Vis_Hero_MonorailPierce", vis_col)

    sc_x, sc_y, rail_z = l2_data.get("stationCenter", [-328.0, 136.5, 35.0])
    ang = float(l2_data.get("stationAngleRad", math.radians(1.12)))
    u_ax = (math.cos(ang), math.sin(ang))
    v_ax = (-u_ax[1], u_ax[0])
    origin_xy = (float(sc_x), float(sc_y))

    def to_w_vec(u: float, v: float, z: float) -> Vector:
        return Vector((
            origin_xy[0] + u * u_ax[0] + v * v_ax[0],
            origin_xy[1] + u * u_ax[1] + v * v_ax[1],
            z,
        ))

    bldg_w = 54.0
    bldg_d = 20.4
    base_z = 12.5
    tunnel_bot_z = rail_z - 1.6
    tunnel_top_z = rail_z + 8.4
    tunnel_half_v = 5.2

    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, base_z, bldg_w, bldg_d, tunnel_bot_z - base_z, IDX_WALL)
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, tunnel_bot_z - 1.1, bldg_w + 0.8, bldg_d + 0.8, 1.1, IDX_TERRA)
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 13.0, base_z, 36.0, 5.6, 7.7, IDX_CONC)
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 15.65, 20.2, 36.0, 0.34, 0.92, IDX_CONC)
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 15.65, 21.12, 36.0, 0.42, 0.16, IDX_TERRA)

    for lv_low in range(1, 5):
        band_z = base_z + lv_low * ((tunnel_bot_z - base_z) / 5.0)
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, band_z, bldg_w + 0.4, bldg_d + 0.4, 0.34, IDX_CONC)
    for pu in range(-24, 25, 8):
        for side_v in (-1.0, 1.0):
            builder.add_local_box(
                origin_xy, u_ax, v_ax,
                float(pu), side_v * (bldg_d * 0.5 + 0.16), base_z,
                0.72, 0.36, tunnel_bot_z - base_z,
                IDX_CONC,
            )

    wing_thickness = (bldg_d * 0.5) - tunnel_half_v
    wing_center_v = tunnel_half_v + wing_thickness * 0.5
    tunnel_h = tunnel_top_z - tunnel_bot_z

    for side_sign in (-1.0, 1.0):
        builder.add_local_box(
            origin_xy, u_ax, v_ax,
            0.0, side_sign * wing_center_v, tunnel_bot_z,
            bldg_w, wing_thickness, tunnel_h,
            IDX_WALL,
        )
        builder.add_local_box(
            origin_xy, u_ax, v_ax,
            0.0, side_sign * 3.55, rail_z - 1.5,
            bldg_w - 2.0, 3.1, 1.85,
            IDX_CONC,
        )
        builder.add_local_box(
            origin_xy, u_ax, v_ax,
            0.0, side_sign * 2.08, rail_z + 0.32,
            bldg_w - 2.4, 0.22, 0.12,
            IDX_GLOW,
        )
        outer_v = side_sign * (bldg_d * 0.5 + 0.14)
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, outer_v, tunnel_bot_z + 1.8, bldg_w + 0.4, 0.32, 0.42, IDX_DARK)
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, outer_v, tunnel_top_z - 1.5, bldg_w + 0.4, 0.32, 0.42, IDX_DARK)
        for col_u in range(-24, 25, 6):
            builder.add_local_box(
                origin_xy, u_ax, v_ax,
                float(col_u), outer_v, tunnel_bot_z,
                0.78, 0.44, tunnel_h,
                IDX_CONC,
            )

    builder.add_local_box(
        origin_xy, u_ax, v_ax,
        0.0, 0.0, tunnel_top_z - 0.35,
        bldg_w - 1.0, 6.2, 0.26,
        IDX_GLOW,
        cap_bottom=True,
    )
    for end_sign in (-1.0, 1.0):
        eu = end_sign * (bldg_w * 0.5 + 0.35)
        builder.add_local_box(origin_xy, u_ax, v_ax, eu, 0.0, tunnel_top_z - 0.4, 1.1, 12.8, 1.8, IDX_TERRA, cap_bottom=True)
        for p_side in (-1.0, 1.0):
            builder.add_local_box(origin_xy, u_ax, v_ax, eu, p_side * 5.7, tunnel_bot_z, 1.1, 1.3, tunnel_h + 1.4, IDX_TERRA)

    upper_floors = 7
    uf_h = 3.25
    for uf in range(upper_floors):
        fz = tunnel_top_z + uf * uf_h
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, fz, bldg_w - 1.2, bldg_d - 0.8, uf_h - 0.12, IDX_WALL)
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, fz + uf_h - 0.24, bldg_w + 0.2, bldg_d + 0.4, 0.24, IDX_CONC)

        for wu in range(-21, 25, 6):
            for side_v in (-1.0, 1.0):
                builder.add_local_box(
                    origin_xy, u_ax, v_ax,
                    float(wu), side_v * (bldg_d * 0.5 + 0.22), fz,
                    4.0, 0.65, 0.88,
                    IDX_TERRA if uf == upper_floors - 1 else IDX_CONC,
                )

    roof_z = tunnel_top_z + upper_floors * uf_h
    add_chuan_yu_flying_eave_roof(
        builder,
        origin_xy, u_ax, v_ax,
        0.0, 0.0, roof_z,
        bldg_w, bldg_d,
        roof_h=3.4, overhang=1.8, corner_lift=0.85,
        mat_tile=IDX_DARK, mat_timber=IDX_TERRA,
        mat_glow=IDX_GLOW, mat_lantern=IDX_TERRA,
        hang_lanterns=False,
    )

    pts = l2_data["points"]
    beam_hw = 0.44
    beam_h = 1.55
    top_l, top_r, bot_l, bot_r = [], [], [], []

    # 预提取单轨廊道沿线全部道路与梯坎包络，严禁单轨八角立柱落入车行道或步行梯道造成穿透
    corridor_roads = []
    for rd in spec.get("roads", []):
        rpts = rd.get("points", [])
        if len(rpts) < 2:
            continue
        hw = float(rd.get("width", 5.0)) * 0.5 + 1.55
        xs = [p[0] for p in rpts]
        ys = [p[1] for p in rpts]
        if max(xs) < -680.0 or min(xs) > -40.0 or max(ys) < 40.0 or min(ys) > 260.0:
            continue
        corridor_roads.append((hw, min(xs) - hw, max(xs) + hw, min(ys) - hw, max(ys) + hw, rpts))

    def is_pier_clear_of_roads(cx: float, cy: float) -> bool:
        for hw, min_x, max_x, min_y, max_y, rpts in corridor_roads:
            if cx < min_x or cx > max_x or cy < min_y or cy > max_y:
                continue
            hw_sq = hw * hw
            for k in range(len(rpts) - 1):
                a, b = rpts[k], rpts[k + 1]
                vx, vy = b[0] - a[0], b[1] - a[1]
                lsq = vx * vx + vy * vy
                t = 0.0 if lsq < 1e-6 else max(0.0, min(1.0, ((cx - a[0]) * vx + (cy - a[1]) * vy) / lsq))
                dx = cx - (a[0] + vx * t)
                dy = cy - (a[1] + vy * t)
                if dx * dx + dy * dy < hw_sq:
                    return False
        return True

    placed_piers_xy: list[tuple[float, float]] = []

    for i, pt in enumerate(pts):
        curr = Vector((float(pt[0]), float(pt[1]), float(pt[2])))
        if i == 0:
            tan = Vector(pts[1]) - curr
        elif i == len(pts) - 1:
            tan = curr - Vector(pts[i - 1])
        else:
            tan = Vector(pts[i + 1]) - Vector(pts[i - 1])

        tlen = math.hypot(tan.x, tan.y) or 1.0
        tx, ty = tan.x / tlen, tan.y / tlen
        nx, ny = -ty, tx

        tl = builder.bm.verts.new((curr.x + nx * beam_hw, curr.y + ny * beam_hw, curr.z))
        tr = builder.bm.verts.new((curr.x - nx * beam_hw, curr.y - ny * beam_hw, curr.z))
        bl = builder.bm.verts.new((curr.x + nx * beam_hw, curr.y + ny * beam_hw, curr.z - beam_h))
        br = builder.bm.verts.new((curr.x - nx * beam_hw, curr.y - ny * beam_hw, curr.z - beam_h))
        top_l.append(tl)
        top_r.append(tr)
        bot_l.append(bl)
        bot_r.append(br)

        rel_u = (curr.x - origin_xy[0]) * u_ax[0] + (curr.y - origin_xy[1]) * u_ax[1]
        if abs(rel_u) > (bldg_w * 0.5 + 4.5) and 0 < i < len(pts) - 1:
            too_close = any(math.hypot(curr.x - px, curr.y - py) < 20.0 for px, py in placed_piers_xy)
            if not too_close:
                chosen_xy = None
                for shift in (0.0, 2.5, -2.5, 5.0, -5.0):
                    cand_x = curr.x + tx * shift
                    cand_y = curr.y + ty * shift
                    if is_pier_clear_of_roads(cand_x, cand_y):
                        chosen_xy = (cand_x, cand_y)
                        break
                if chosen_xy is not None:
                    px, py = chosen_xy
                    placed_piers_xy.append((px, py))
                    pier_poly = regular_ngon_xy(px, py, 1.05, 8)
                    builder.add_extruded_polygon(pier_poly, 2.0, curr.z - beam_h - 1.2, IDX_CONC, IDX_CONC)
                    cap_poly = regular_ngon_xy(px, py, 1.65, 8)
                    builder.add_extruded_polygon(cap_poly, curr.z - beam_h - 1.2, curr.z - beam_h + 0.1, IDX_CONC, IDX_CONC)

    for i in range(len(pts) - 1):
        try:
            for quad in (
                (top_r[i], top_r[i + 1], top_l[i + 1], top_l[i]),
                (bot_l[i], bot_l[i + 1], bot_r[i + 1], bot_r[i]),
                (top_l[i], top_l[i + 1], bot_l[i + 1], bot_l[i]),
                (bot_r[i], bot_r[i + 1], top_r[i + 1], top_r[i]),
            ):
                f = builder.bm.faces.new(quad)
                f.material_index = IDX_CONC
        except ValueError:
            continue

    for end_idx, dir_sign in ((0, -1.0), (len(pts) - 1, 1.0)):
        ep = Vector(pts[end_idx])
        adj = Vector(pts[1 if end_idx == 0 else len(pts) - 2])
        d_xy = (ep - adj).xy.normalized()
        pu = (d_xy.x, d_xy.y)
        pv = (-pu[1], pu[0])
        p_orig = (ep.x, ep.y)
        builder.add_local_box(p_orig, pu, pv, 1.5, 0.0, ep.z - 2.2, 6.0, 9.2, 8.2, IDX_CONC)
        builder.add_local_box(p_orig, pu, pv, -1.2 * dir_sign if dir_sign < 0 else -1.2, 0.0, ep.z - 1.6, 0.8, 5.4, 6.2, IDX_DARK)

    hu, hv = bldg_w * 0.5, bldg_d * 0.5
    c_uv = [(-hu, -hv), (hu, -hv), (hu, hv), (-hu, hv)]
    for z0_c, z1_c in ((base_z, tunnel_bot_z), (tunnel_top_z, roof_z)):
        cb = [col_bm.verts.new(to_w_vec(u, v, z0_c)) for u, v in c_uv]
        ct = [col_bm.verts.new(to_w_vec(u, v, z1_c)) for u, v in c_uv]
        for i in range(4):
            ni = (i + 1) % 4
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))
        col_bm.faces.new(ct)

    return builder.to_object("Vis_Hero_MonorailPierce", vis_col)
