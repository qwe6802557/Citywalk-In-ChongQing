"""抗战胜利纪功碑暨人民解放纪念碑精细雕刻器"""

import math
import bmesh
import bpy
from mathutils import Vector

from .mesh_primitives import (
    MultiMatMeshBuilder,
    make_hero_material,
    regular_ngon_xy,
)


def sculpt_jiefangbei_monument(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻抗战胜利纪功碑暨人民解放纪念碑（way 589752618）：
    正八角花坛护栏、四向台阶、八角碑座隅柱、正八面体碑身与题字铜匾、四面夜光标准钟及瞭望台顶冠
    """
    hf = spec.get("heroFootprints", {}).get("589752618")
    if hf:
        fp = hf["footprint"]
        cx = sum(p[0] for p in fp) / len(fp)
        cy = sum(p[1] for p in fp) / len(fp)
        gz = float(hf["medGroundZ"]) + 0.35
    else:
        cx, cy, gz = -352.67, -376.78, 77.55

    mat_stone = make_hero_material("Mat_JFB_MonumentStone", "#ECE5D5", roughness=0.50)
    mat_bronze = make_hero_material("Mat_JFB_DarkBronze", "#2C231C", roughness=0.34, metallic=0.80)
    mat_clock = make_hero_material(
        "Mat_JFB_ClockGlow",
        "#FFF6DA",
        roughness=0.18,
        emission_hex="#FFE79E",
        emission_strength=2.4,
    )
    mat_marble = make_hero_material("Mat_JFB_MarblePlinth", "#D6DCE4", roughness=0.45)
    mat_foliage = make_hero_material("Mat_JFB_GardenFoliage", "#2E5F3E", roughness=0.84)

    # 默认 UV 落入铭文/钟面图集右上角纯白区，牌面与四面表盘分别写入精确 UV（复用单一材质批次）
    builder = MultiMatMeshBuilder(
        [mat_stone, mat_bronze, mat_clock, mat_marble, mat_foliage],
        default_uv=(0.75, 0.85),
    )
    IDX_STONE, IDX_BRONZE, IDX_CLOCK, IDX_MARBLE, IDX_FOLIAGE = 0, 1, 2, 3, 4

    oct_phase = math.pi / 8.0

    outer_plinth = regular_ngon_xy(cx, cy, 11.4, 8, oct_phase)
    builder.add_extruded_polygon(outer_plinth, gz - 2.2, gz + 0.45, IDX_MARBLE, IDX_MARBLE)

    garden_ring = regular_ngon_xy(cx, cy, 9.6, 8, oct_phase)
    builder.add_extruded_polygon(garden_ring, gz + 0.45, gz + 0.92, IDX_MARBLE, IDX_FOLIAGE)
    inner_terrace = regular_ngon_xy(cx, cy, 6.8, 8, oct_phase)
    builder.add_extruded_polygon(inner_terrace, gz + 0.45, gz + 1.02, IDX_MARBLE, IDX_MARBLE)

    for i, (px, py) in enumerate(outer_plinth):
        post_poly = regular_ngon_xy(px * 0.96 + cx * 0.04, py * 0.96 + cy * 0.04, 0.34, 8, oct_phase)
        builder.add_extruded_polygon(post_poly, gz + 0.45, gz + 1.55, IDX_MARBLE, IDX_MARBLE)
        cap_poly = regular_ngon_xy(px * 0.96 + cx * 0.04, py * 0.96 + cy * 0.04, 0.24, 8, oct_phase)
        builder.add_extruded_polygon(cap_poly, gz + 1.55, gz + 1.82, IDX_MARBLE, IDX_MARBLE, scale_top=0.4)

        nx, ny = outer_plinth[(i + 1) % 8]
        mx, my = 0.5 * (px + nx), 0.5 * (py + ny)
        dx, dy = nx - px, ny - py
        seg_len = math.hypot(dx, dy)
        u_ax = (dx / seg_len, dy / seg_len)
        v_ax = (-u_ax[1], u_ax[0])
        if i % 2 == 1:
            builder.add_local_box((mx, my), u_ax, v_ax, 0.0, -0.35, gz + 0.45, seg_len * 0.82, 0.22, 0.88, IDX_MARBLE)
        else:
            for st in range(3):
                builder.add_local_box(
                    (mx, my), u_ax, v_ax,
                    0.0, 0.35 - st * 0.36, gz + 0.12 * st,
                    3.6, 0.42, 0.46,
                    IDX_MARBLE,
                )

    for r_tier, z0, z1 in (
        (5.5, gz + 1.02, gz + 2.10),
        (4.2, gz + 2.10, gz + 3.45),
        (3.2, gz + 3.45, gz + 5.65),
    ):
        p_tier = regular_ngon_xy(cx, cy, r_tier, 8, oct_phase)
        builder.add_extruded_polygon(p_tier, z0, z1, IDX_STONE, IDX_STONE)

    stele_corners = regular_ngon_xy(cx, cy, 3.35, 8, oct_phase)
    for idx, (bx, by) in enumerate(stele_corners):
        pier_poly = regular_ngon_xy(bx, by, 0.42, 8, oct_phase)
        builder.add_extruded_polygon(pier_poly, gz + 2.10, gz + 5.85, IDX_STONE, IDX_STONE)
        nx, ny = stele_corners[(idx + 1) % 8]
        mx, my = 0.5 * (bx + nx), 0.5 * (by + ny)
        dx, dy = nx - bx, ny - by
        slen = math.hypot(dx, dy)
        u_ax = (dx / slen, dy / slen)
        v_ax = (-u_ax[1], u_ax[0])
        builder.add_local_box((mx, my), u_ax, v_ax, 0.0, -0.18, gz + 3.75, slen * 0.62, 0.16, 1.45, IDX_BRONZE)

    shaft_bands = [
        (gz + 5.65, gz + 9.60, 2.24),
        (gz + 9.60, gz + 13.55, 2.16),
        (gz + 13.55, gz + 17.50, 2.08),
        (gz + 17.50, gz + 21.30, 2.02),
    ]
    for z0, z1, rad in shaft_bands:
        s_poly = regular_ngon_xy(cx, cy, rad, 8, oct_phase)
        builder.add_extruded_polygon(s_poly, z0, z1, IDX_STONE, IDX_STONE)
        cornice_poly = regular_ngon_xy(cx, cy, rad + 0.16, 8, oct_phase)
        builder.add_extruded_polygon(cornice_poly, z1 - 0.22, z1, IDX_STONE, IDX_STONE)
        sub_mold = regular_ngon_xy(cx, cy, rad + 0.08, 8, oct_phase)
        builder.add_extruded_polygon(sub_mold, z1 - 0.36, z1 - 0.22, IDX_STONE, IDX_STONE)

    for px, py in regular_ngon_xy(cx, cy, 2.14, 8, oct_phase):
        pilaster = regular_ngon_xy(px, py, 0.18, 4, oct_phase)
        builder.add_extruded_polygon(pilaster, gz + 5.65, gz + 21.30, IDX_STONE, IDX_STONE)

    # 碑身正南铭文竖匾：背框深嵌碑身柱面（1.88m < 1.922m）防悬空，正面与牌面整体前凸越过 2.143m 石腰线杜绝穿插遮字
    plaque_ang = -math.pi * 0.5
    p_dir = (math.cos(plaque_ang), math.sin(plaque_ang))
    p_tan = (-p_dir[1], p_dir[0])
    monument_origin = (cx, cy)
    builder.add_local_box(monument_origin, p_tan, p_dir, 0.0, 2.05, gz + 10.25, 1.32, 0.34, 6.86, IDX_BRONZE, cap_bottom=True)
    builder.add_local_box(monument_origin, p_tan, p_dir, 0.0, 2.08, gz + 17.08, 1.46, 0.40, 0.22, IDX_BRONZE, cap_bottom=True)
    builder.add_local_box(monument_origin, p_tan, p_dir, 0.0, 2.07, gz + 10.06, 1.42, 0.38, 0.20, IDX_BRONZE, cap_bottom=True)
    builder.add_local_box(monument_origin, p_tan, p_dir, 0.0, 2.205, gz + 10.48, 1.12, 0.09, 6.40, IDX_STONE, cap_bottom=True)

    plaque_w = 1.04
    plaque_z0 = gz + 10.56
    plaque_z1 = plaque_z0 + 6.24
    plaque_dist = 2.275
    hw_p = plaque_w * 0.5

    def plaque_pt(u_off: float, z_val: float) -> tuple[float, float, float]:
        return (
            cx + p_tan[0] * u_off + p_dir[0] * plaque_dist,
            cy + p_tan[1] * u_off + p_dir[1] * plaque_dist,
            z_val,
        )

    builder.add_uv_quad(
        plaque_pt(-hw_p, plaque_z0),
        plaque_pt(hw_p, plaque_z0),
        plaque_pt(hw_p, plaque_z1),
        plaque_pt(-hw_p, plaque_z1),
        [(0.04, 0.02), (0.20, 0.02), (0.20, 0.98), (0.04, 0.98)],
        IDX_CLOCK,
        expected_normal=(p_dir[0], p_dir[1], 0.0),
    )

    clock_stage_poly = regular_ngon_xy(cx, cy, 2.18, 8, oct_phase)
    builder.add_extruded_polygon(clock_stage_poly, gz + 21.30, gz + 24.35, IDX_STONE, IDX_STONE)
    upper_eave = regular_ngon_xy(cx, cy, 2.52, 8, oct_phase)
    builder.add_extruded_polygon(upper_eave, gz + 24.15, gz + 24.50, IDX_STONE, IDX_STONE)

    clock_z = gz + 22.85
    clock_r = 0.94
    dial_sides = 24
    dial_uv_cx, dial_uv_cy, dial_uv_r = 0.66, 0.34, 0.28
    for c_ang in (0.0, math.pi * 0.5, math.pi, math.pi * 1.5):
        n_vec = (math.cos(c_ang), math.sin(c_ang))
        t_vec = (-n_vec[1], n_vec[0])
        face_dist = 2.04

        mount_bezel_pts = []
        outer_bezel_pts = []
        inner_bezel_pts = []
        dial_pts = []
        dial_uvs = []
        for s in range(dial_sides):
            th = (2.0 * math.pi * s) / dial_sides
            cth, sth = math.cos(th), math.sin(th)
            mount_bezel_pts.append((
                cx + n_vec[0] * (face_dist - 0.06) + t_vec[0] * (cth * clock_r),
                cy + n_vec[1] * (face_dist - 0.06) + t_vec[1] * (cth * clock_r),
                clock_z + sth * clock_r,
            ))
            outer_bezel_pts.append((
                cx + n_vec[0] * (face_dist + 0.07) + t_vec[0] * (cth * clock_r),
                cy + n_vec[1] * (face_dist + 0.07) + t_vec[1] * (cth * clock_r),
                clock_z + sth * clock_r,
            ))
            inner_bezel_pts.append((
                cx + n_vec[0] * (face_dist + 0.115) + t_vec[0] * (cth * clock_r * 0.91),
                cy + n_vec[1] * (face_dist + 0.115) + t_vec[1] * (cth * clock_r * 0.91),
                clock_z + sth * clock_r * 0.91,
            ))
            dial_pts.append((
                cx + n_vec[0] * (face_dist + 0.135) + t_vec[0] * (cth * clock_r * 0.85),
                cy + n_vec[1] * (face_dist + 0.135) + t_vec[1] * (cth * clock_r * 0.85),
                clock_z + sth * clock_r * 0.85,
            ))
            dial_uvs.append((dial_uv_cx + dial_uv_r * cth, dial_uv_cy + dial_uv_r * sth))

        # 阶梯式外青铜表框（背缘深嵌钟楼墙面防悬空）+ 石质内嵌圈 + 24 边带刻度 UV 夜光表盘
        for s in range(dial_sides):
            ns = (s + 1) % dial_sides
            builder.add_quad(
                mount_bezel_pts[s],
                mount_bezel_pts[ns],
                outer_bezel_pts[ns],
                outer_bezel_pts[s],
                IDX_BRONZE,
            )
            builder.add_quad(
                outer_bezel_pts[s],
                outer_bezel_pts[ns],
                inner_bezel_pts[ns],
                inner_bezel_pts[s],
                IDX_BRONZE,
            )
            builder.add_quad(
                inner_bezel_pts[s],
                inner_bezel_pts[ns],
                dial_pts[ns],
                dial_pts[s],
                IDX_STONE,
            )
        builder.add_ngon(
            outer_bezel_pts,
            IDX_BRONZE,
            triangulate=True,
            expected_normal=(n_vec[0], n_vec[1], 0.0),
        )
        builder.add_uv_ngon(
            dial_pts,
            dial_uvs,
            IDX_CLOCK,
            triangulate=True,
            expected_normal=(n_vec[0], n_vec[1], 0.0),
        )

        # 12 个立体整点青铜刻度（12/3/6/9 四向主刻度加宽加长，其余 8 点修长精致）
        tick_plane = face_dist + 0.155
        for h_idx in range(12):
            ang_h = (math.pi * 0.5) - (2.0 * math.pi * h_idx) / 12.0
            ca, sa = math.cos(ang_h), math.sin(ang_h)
            is_cardinal = (h_idx % 3) == 0
            r_in = clock_r * (0.61 if is_cardinal else 0.68)
            r_out = clock_r * 0.79
            tick_r = 0.032 if is_cardinal else 0.020
            p_in = Vector((
                cx + n_vec[0] * tick_plane + t_vec[0] * (ca * r_in),
                cy + n_vec[1] * tick_plane + t_vec[1] * (ca * r_in),
                clock_z + sa * r_in,
            ))
            p_out = Vector((
                cx + n_vec[0] * tick_plane + t_vec[0] * (ca * r_out),
                cy + n_vec[1] * tick_plane + t_vec[1] * (ca * r_out),
                clock_z + sa * r_out,
            ))
            builder.add_strut_beam(p_in, p_out, tick_r, IDX_BRONZE)

        # 时针、分针与中心立体青铜轴帽分层错开深度，避免共面闪烁
        hub_hour = Vector((cx + n_vec[0] * (face_dist + 0.185), cy + n_vec[1] * (face_dist + 0.185), clock_z))
        hub_min = Vector((cx + n_vec[0] * (face_dist + 0.210), cy + n_vec[1] * (face_dist + 0.210), clock_z))
        hour_tip = hub_hour + Vector((-t_vec[0] * 0.39, -t_vec[1] * 0.39, 0.24))
        min_tip = hub_min + Vector((t_vec[0] * 0.54, t_vec[1] * 0.54, 0.35))
        builder.add_strut_beam(hub_hour, hour_tip, 0.044, IDX_BRONZE)
        builder.add_strut_beam(hub_min, min_tip, 0.032, IDX_BRONZE)

        cap_back_pts = []
        cap_front_pts = []
        cap_r = 0.085
        for s in range(10):
            th = (2.0 * math.pi * s) / 10.0
            cth, sth = math.cos(th), math.sin(th)
            cap_back_pts.append((
                cx + n_vec[0] * (face_dist + 0.165) + t_vec[0] * (cth * cap_r),
                cy + n_vec[1] * (face_dist + 0.165) + t_vec[1] * (cth * cap_r),
                clock_z + sth * cap_r,
            ))
            cap_front_pts.append((
                cx + n_vec[0] * (face_dist + 0.252) + t_vec[0] * (cth * cap_r),
                cy + n_vec[1] * (face_dist + 0.252) + t_vec[1] * (cth * cap_r),
                clock_z + sth * cap_r,
            ))
        for s in range(10):
            ns = (s + 1) % 10
            builder.add_quad(
                cap_back_pts[s],
                cap_back_pts[ns],
                cap_front_pts[ns],
                cap_front_pts[s],
                IDX_BRONZE,
            )
        builder.add_ngon(
            cap_front_pts,
            IDX_BRONZE,
            triangulate=True,
            expected_normal=(n_vec[0], n_vec[1], 0.0),
        )

    gallery_deck = regular_ngon_xy(cx, cy, 2.72, 8, oct_phase)
    builder.add_extruded_polygon(gallery_deck, gz + 24.50, gz + 24.85, IDX_MARBLE, IDX_MARBLE)
    gallery_posts = regular_ngon_xy(cx, cy, 2.55, 8, oct_phase)
    for idx_g, (gx, gy) in enumerate(gallery_posts):
        g_post = regular_ngon_xy(gx, gy, 0.12, 6)
        builder.add_extruded_polygon(g_post, gz + 24.85, gz + 25.75, IDX_MARBLE, IDX_MARBLE)
        ngx, ngy = gallery_posts[(idx_g + 1) % 8]
        for sub in (0.25, 0.5, 0.75):
            bx = gx + (ngx - gx) * sub
            by = gy + (ngy - gy) * sub
            baluster = regular_ngon_xy(bx, by, 0.055, 6)
            builder.add_extruded_polygon(baluster, gz + 24.85, gz + 25.60, IDX_MARBLE, IDX_MARBLE)
    gallery_rail = regular_ngon_xy(cx, cy, 2.58, 8, oct_phase)
    builder.add_extruded_polygon(gallery_rail, gz + 25.58, gz + 25.75, IDX_MARBLE, IDX_MARBLE)

    cupola_1 = regular_ngon_xy(cx, cy, 1.58, 8, oct_phase)
    builder.add_extruded_polygon(cupola_1, gz + 24.85, gz + 26.75, IDX_STONE, IDX_STONE, scale_top=0.78)
    cupola_2 = regular_ngon_xy(cx, cy, 0.92, 8, oct_phase)
    builder.add_extruded_polygon(cupola_2, gz + 26.75, gz + 27.95, IDX_STONE, IDX_STONE, scale_top=0.35)

    builder.add_strut_beam(
        Vector((cx, cy, gz + 27.9)),
        Vector((cx, cy, gz + 30.8)),
        0.06,
        IDX_BRONZE,
    )
    beacon_poly = regular_ngon_xy(cx, cy, 0.22, 8)
    builder.add_extruded_polygon(beacon_poly, gz + 30.75, gz + 31.15, IDX_CLOCK, IDX_CLOCK, scale_top=0.4)

    col_poly = regular_ngon_xy(cx, cy, 10.2, 8, oct_phase)
    cb = [col_bm.verts.new((x, y, gz - 2.0)) for x, y in col_poly]
    ct = [col_bm.verts.new((x, y, gz + 28.0)) for x, y in col_poly]
    for i in range(8):
        ni = (i + 1) % 8
        col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))

    return builder.to_object("Vis_Hero_Jiefangbei", vis_col)
