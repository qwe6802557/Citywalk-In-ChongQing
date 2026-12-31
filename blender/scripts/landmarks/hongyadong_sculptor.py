"""洪崖洞 11 层依山悬挑巴渝吊脚楼群精细雕刻器"""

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


def sculpt_hongyadong_complex(
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻洪崖洞 11 层依山悬挑吊脚楼群：
    严格对齐 OSM way 939578294 崖壁坐标，北接嘉陵江滨江路（1F），南通沧白路观景阳台（11F）
    """
    mat_timber = make_hero_material("Mat_HYD_DarkTimber", "#472916", roughness=0.74)
    mat_tile = make_hero_material("Mat_HYD_GrayTileRoof", "#262B34", roughness=0.60, metallic=0.08)
    mat_window = make_hero_material(
        "Mat_HYD_WarmWindowGlow",
        "#FFB44C",
        roughness=0.24,
        emission_hex="#FFA028",
        emission_strength=2.8,
    )
    mat_lantern = make_hero_material(
        "Mat_HYD_CrimsonLantern",
        "#DC3324",
        roughness=0.35,
        emission_hex="#F03E26",
        emission_strength=2.5,
    )
    mat_stone = make_hero_material("Mat_HYD_CliffStone", "#5A606A", roughness=0.86)

    builder = MultiMatMeshBuilder([mat_timber, mat_tile, mat_window, mat_lantern, mat_stone])
    IDX_TIMBER, IDX_TILE, IDX_WINDOW, IDX_LANTERN, IDX_STONE = 0, 1, 2, 3, 4

    origin_xy = (-168.0, 173.0)
    ang = math.radians(20.0)
    u_axis = (math.cos(ang), math.sin(ang))
    v_axis = (-math.sin(ang), math.cos(ang))

    def to_world_vec(u: float, v: float, z: float) -> Vector:
        return Vector((
            origin_xy[0] + u * u_axis[0] + v * v_axis[0],
            origin_xy[1] + u * u_axis[1] + v * v_axis[1],
            z,
        ))

    builder.add_local_box(
        origin_xy, u_axis, v_axis,
        0.0, 10.5, 1.0,
        174.0, 23.0, 12.6,
        IDX_STONE,
    )
    for u_arcade in range(-80, 84, 8):
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            float(u_arcade), 22.1, 4.5,
            1.8, 1.4, 9.1,
            IDX_STONE,
        )
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            float(u_arcade + 4), 21.8, 5.5,
            4.6, 0.45, 6.2,
            IDX_WINDOW,
        )

    pavilion_bays = [
        (-84.0, -52.0, 10, 0.0, False),
        (-50.0, -21.0, 11, 2.2, False),
        (-19.0, 19.0, 11, 5.4, True),
        (21.0, 51.0, 10, 2.0, False),
        (53.0, 85.0, 11, 3.6, False),
    ]

    floor_h = 3.15
    base_3f_z = 13.6

    for u0, u1, max_lv, v_protrude, is_center in pavilion_bays:
        u_mid = 0.5 * (u0 + u1)
        bay_w = u1 - u0

        stilt_step = max(5.5, bay_w / 5.0)
        u_cursor = u0 + 2.2
        while u_cursor <= u1 - 1.8:
            for v_stilt in (15.5 + v_protrude, 20.8 + v_protrude):
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    u_cursor, v_stilt, 3.5,
                    0.72, 0.72, 14.5,
                    IDX_TIMBER,
                )
                p_bot = to_world_vec(u_cursor, v_stilt - 3.6, 8.2)
                p_top = to_world_vec(u_cursor, v_stilt + 0.9, 16.8)
                builder.add_strut_beam(p_bot, p_top, 0.24, IDX_TIMBER)
            u_cursor += stilt_step

        for lv in range(3, max_lv + 1):
            rel_idx = lv - 3
            tier_group = rel_idx // 3
            in_tier_step = rel_idx % 3

            fz = base_3f_z + rel_idx * floor_h
            v_front = 21.0 + v_protrude - tier_group * 6.8 + in_tier_step * 0.68
            v_back = -5.5 - tier_group * 6.8
            depth_v = max(11.0, v_front - v_back)
            v_center = 0.5 * (v_front + v_back)

            builder.add_local_box(
                origin_xy, u_axis, v_axis,
                u_mid, v_center, fz,
                bay_w - 0.5, depth_v, floor_h - 0.12,
                IDX_TIMBER,
            )

            balcony_v = v_front + 0.85
            builder.add_local_box(
                origin_xy, u_axis, v_axis,
                u_mid, balcony_v - 0.35, fz - 0.18,
                bay_w + 0.3, 1.5, 0.24,
                IDX_TIMBER,
            )
            builder.add_local_box(
                origin_xy, u_axis, v_axis,
                u_mid, balcony_v + 0.32, fz + 0.82,
                bay_w + 0.3, 0.18, 0.16,
                IDX_TIMBER,
            )

            n_win = max(3, int(bay_w // 3.8))
            win_span = (bay_w - 2.4) / n_win
            for wi in range(n_win):
                wu = (u0 + 1.2) + (wi + 0.5) * win_span
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    wu, v_front + 0.45, fz - 0.68,
                    0.32, 1.25, 0.52,
                    IDX_TIMBER,
                )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    wu - win_span * 0.45, balcony_v + 0.32, fz + 0.05,
                    0.18, 0.18, 0.80,
                    IDX_TIMBER,
                )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    wu, v_front + 0.08, fz + 0.42,
                    win_span * 0.76, 0.22, floor_h * 0.68,
                    IDX_WINDOW,
                )
                for bar_off in (-0.24, 0.0, 0.24):
                    builder.add_local_box(
                        origin_xy, u_axis, v_axis,
                        wu + bar_off * win_span, v_front + 0.16, fz + 0.40,
                        0.12, 0.16, floor_h * 0.70,
                        IDX_TIMBER,
                    )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    wu, v_front + 0.16, fz + floor_h * 0.52,
                    win_span * 0.78, 0.16, 0.12,
                    IDX_TIMBER,
                )

            if in_tier_step == 2 or lv == max_lv:
                add_chuan_yu_flying_eave_roof(
                    builder,
                    origin_xy, u_axis, v_axis,
                    u_mid, v_center + 0.9, fz + floor_h - 0.15,
                    bay_w + 1.2, depth_v + 0.8,
                    roof_h=3.6 if lv == max_lv else 2.2,
                    overhang=1.8 if lv == max_lv else 1.35,
                    corner_lift=1.05 if lv == max_lv else 0.68,
                    mat_tile=IDX_TILE,
                    mat_timber=IDX_TIMBER,
                    mat_glow=IDX_WINDOW,
                    mat_lantern=IDX_LANTERN,
                    hang_lanterns=True,
                    hang_back_lanterns=False,
                    emit_soffit_glow=(tier_group >= 1),
                )

        if is_center:
            crown_base_z = base_3f_z + (max_lv - 2) * floor_h + 1.2
            for ct in range(3):
                cw = 24.0 - ct * 5.2
                cd = 16.5 - ct * 3.4
                cz = crown_base_z + ct * 4.2
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    u_mid, -7.5, cz,
                    cw, cd, 3.8,
                    IDX_TIMBER,
                )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    u_mid, -7.5 + cd * 0.5 + 0.08, cz + 0.55,
                    cw * 0.78, 0.22, 2.3,
                    IDX_WINDOW,
                )
                n_crown_bars = max(4, int(cw // 2.4))
                for cb_i in range(n_crown_bars + 1):
                    bar_u = u_mid - cw * 0.39 + (cw * 0.78) * (cb_i / n_crown_bars)
                    builder.add_local_box(
                        origin_xy, u_axis, v_axis,
                        bar_u, -7.5 + cd * 0.5 + 0.16, cz + 0.52,
                        0.15, 0.18, 2.38,
                        IDX_TIMBER,
                    )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    u_mid, -7.5 + cd * 0.5 + 0.16, cz + 1.65,
                    cw * 0.80, 0.18, 0.14,
                    IDX_TIMBER,
                )
                add_chuan_yu_flying_eave_roof(
                    builder,
                    origin_xy, u_axis, v_axis,
                    u_mid, -7.5, cz + 3.65,
                    cw + 1.0, cd + 1.0,
                    roof_h=3.4 - ct * 0.35,
                    overhang=2.2 - ct * 0.25,
                    corner_lift=1.15 - ct * 0.15,
                    mat_tile=IDX_TILE,
                    mat_timber=IDX_TIMBER,
                    mat_glow=IDX_WINDOW,
                    mat_lantern=IDX_LANTERN,
                    hang_lanterns=True,
                )

    tower_z0 = base_3f_z + 8 * floor_h
    for oct_lv in range(2):
        oz = tower_z0 + oct_lv * 4.2
        rad = 6.8 - oct_lv * 1.4
        tc = to_world_vec(74.0, -9.0, oz)
        oct_pts = regular_ngon_xy(tc.x, tc.y, rad, sides=8, phase_rad=math.radians(20.0))
        builder.add_extruded_polygon(oct_pts, oz, oz + 3.6, IDX_TIMBER, IDX_TIMBER)
        glow_pts = regular_ngon_xy(tc.x, tc.y, rad + 0.08, sides=8, phase_rad=math.radians(20.0))
        builder.add_extruded_polygon(glow_pts, oz + 0.8, oz + 2.7, IDX_WINDOW, None)
        eave_pts = regular_ngon_xy(tc.x, tc.y, rad + 2.2, sides=8, phase_rad=math.radians(20.0))
        builder.add_extruded_polygon(eave_pts, oz + 3.5, oz + 5.6, IDX_TILE, IDX_TILE, scale_top=0.12)

    terrace_z = 38.6
    # 沧白路侧 11F 观景平台改为退居吊脚楼背檐之外（v∈[-32.2,-22.6]）的直扎崖壁石砌台基与扶壁柱，彻底消除悬空与飞檐穿墙
    builder.add_local_box(
        origin_xy, u_axis, v_axis,
        0.0, -27.5, 14.0,
        171.2, 10.4, 13.8,
        IDX_STONE,
    )
    builder.add_local_box(
        origin_xy, u_axis, v_axis,
        0.0, -27.4, 27.6,
        170.0, 9.4, terrace_z + 0.1 - 27.6,
        IDX_STONE,
    )
    builder.add_local_box(
        origin_xy, u_axis, v_axis,
        0.0, -27.4, terrace_z - 0.45,
        170.6, 10.0, 0.55,
        IDX_STONE,
    )
    for u_buttress in range(-80, 84, 16):
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            float(u_buttress), -32.3, 14.0,
            2.2, 1.3, terrace_z - 14.2,
            IDX_STONE,
        )
    for gate_u in (-9.0, -3.2, 3.2, 9.0):
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            gate_u, -29.5, terrace_z,
            0.85, 0.85, 8.6 if abs(gate_u) < 5.0 else 6.8,
            IDX_TIMBER,
        )
    add_chuan_yu_flying_eave_roof(
        builder,
        origin_xy, u_axis, v_axis,
        0.0, -29.5, terrace_z + 8.4,
        9.2, 3.2,
        roof_h=2.8, overhang=1.8, corner_lift=0.95,
        mat_tile=IDX_TILE, mat_timber=IDX_TIMBER,
        mat_glow=IDX_WINDOW, mat_lantern=IDX_LANTERN,
        hang_back_lanterns=False,
    )

    for col_v, col_z0, col_d, col_h in (
        (11.0, 1.0, 24.0, 26.0),
        (-6.5, 14.0, 22.0, 29.0),
        (-27.4, 14.0, 10.2, 24.7),
    ):
        hu, hv = 86.0, col_d * 0.5
        c_uv = [(-hu, col_v - hv), (hu, col_v - hv), (hu, col_v + hv), (-hu, col_v + hv)]
        cb = [col_bm.verts.new(to_world_vec(u, v, col_z0)) for u, v in c_uv]
        ct = [col_bm.verts.new(to_world_vec(u, v, col_z0 + col_h)) for u, v in c_uv]
        for i in range(4):
            ni = (i + 1) % 4
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))
        col_bm.faces.new(ct)

    return builder.to_object("Vis_Hero_Hongyadong", vis_col)
