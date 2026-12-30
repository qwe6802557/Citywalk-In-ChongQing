"""解放碑天际线双地标（国泰艺术中心筷子楼与重庆环球金融中心 WFC）精细雕刻器"""

import math
import bmesh
import bpy
from mathutils import Vector

from .mesh_primitives import (
    MultiMatMeshBuilder,
    make_hero_material,
    regular_ngon_xy,
)


def sculpt_guotai_and_wfc_skyline(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻解放碑天际线双地标：
    - 重庆国泰艺术中心（way 412612156，红黑题凑筷子楼）
    - 重庆环球金融中心 WFC（way 1314075403，339m 深蓝切角幕墙与鎏金皇冠双尖塔）
    """
    hfs = spec.get("heroFootprints", {})

    mat_crimson = bpy.data.materials.get("Mat_QSM_ShuttleCrimson") or make_hero_material(
        "Mat_QSM_ShuttleCrimson", "#C93B29", roughness=0.42, metallic=0.16
    )
    mat_charcoal = make_hero_material("Mat_GT_CharcoalBeam", "#1E232B", roughness=0.55, metallic=0.25)
    mat_sapphire = make_hero_material(
        "Mat_WFC_SapphireGlass",
        "#1E344E",
        roughness=0.14,
        metallic=0.76,
        coat_weight=0.5,
    )
    mat_silver = bpy.data.materials.get("Mat_QSM_StayCable") or make_hero_material(
        "Mat_QSM_StayCable", "#E4EAF2", roughness=0.26, metallic=0.78
    )
    mat_gold_glow = bpy.data.materials.get("Mat_Skyline_AmberGlow") or make_hero_material(
        "Mat_Skyline_AmberGlow",
        "#FFC96B",
        roughness=0.22,
        emission_hex="#FFB745",
        emission_strength=2.5,
    )

    builder = MultiMatMeshBuilder([mat_crimson, mat_charcoal, mat_sapphire, mat_silver, mat_gold_glow])
    IDX_RED, IDX_DARK, IDX_WFC_GLASS, IDX_SILVER, IDX_GOLD = 0, 1, 2, 3, 4

    gt = hfs.get("412612156")
    if gt and len(gt["footprint"]) >= 4:
        fp = [(float(p[0]), float(p[1])) for p in gt["footprint"]]
        cx = sum(p[0] for p in fp) / len(fp)
        cy = sum(p[1] for p in fp) / len(fp)
        gz = float(gt["medGroundZ"])

        builder.add_extruded_polygon(fp, gz - 5.0, gz + 9.5, IDX_DARK, IDX_DARK)
        core_poly = regular_ngon_xy(cx, cy, 24.0, 4, math.radians(22.0))
        builder.add_extruded_polygon(core_poly, gz + 9.5, gz + 31.0, IDX_DARK, IDX_DARK, scale_top=1.12)
        glow_core = regular_ngon_xy(cx, cy, 24.4, 4, math.radians(22.0))
        builder.add_extruded_polygon(glow_core, gz + 13.0, gz + 16.0, IDX_GOLD, None)
        builder.add_extruded_polygon(glow_core, gz + 22.0, gz + 25.0, IDX_GOLD, None)

        ang_base = math.radians(22.0)
        u_ax = (math.cos(ang_base), math.sin(ang_base))
        v_ax = (-u_ax[1], u_ax[0])

        for tier in range(7):
            bz = gz + 11.2 + tier * 3.2
            span = 46.0 + tier * 6.5
            is_u_dir = (tier % 2 == 0)
            for b_i in range(-4, 5):
                offset = b_i * 5.2
                mat_beam = IDX_RED if (b_i + tier) % 2 == 0 else IDX_DARK
                if is_u_dir:
                    builder.add_local_box(
                        (cx, cy), u_ax, v_ax,
                        0.0, offset, bz,
                        span, 1.55, 1.55,
                        mat_beam, cap_bottom=True,
                    )
                else:
                    builder.add_local_box(
                        (cx, cy), u_ax, v_ax,
                        offset, 0.0, bz,
                        1.55, span, 1.55,
                        mat_beam, cap_bottom=True,
                    )

        cb = [col_bm.verts.new((x, y, gz - 5.0)) for x, y in fp]
        ct = [col_bm.verts.new((x, y, gz + 34.0)) for x, y in fp]
        for i in range(len(fp)):
            ni = (i + 1) % len(fp)
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))

    wfc = hfs.get("1314075403")
    if wfc and len(wfc["footprint"]) >= 4:
        fp = [(float(p[0]), float(p[1])) for p in wfc["footprint"]]
        cx = sum(p[0] for p in fp) / len(fp)
        cy = sum(p[1] for p in fp) / len(fp)
        gz = float(wfc["medGroundZ"])
        top_main = gz + 318.0

        builder.add_extruded_polygon(fp, gz - 5.0, gz + 26.0, IDX_WFC_GLASS, IDX_SILVER, scale_top=1.02)
        n_bands = 10
        z_start = gz + 26.0
        for bi in range(n_bands):
            t0, t1 = bi / n_bands, (bi + 1) / n_bands
            bz0 = z_start + t0 * (top_main - z_start)
            bz1 = z_start + t1 * (top_main - z_start)
            s0 = 0.92 - 0.08 * t0
            s1 = 0.92 - 0.08 * t1
            band_fp = [(cx + (x - cx) * s0, cy + (y - cy) * s0) for x, y in fp]
            builder.add_extruded_polygon(band_fp, bz0, bz1 - 1.8, IDX_WFC_GLASS, None, scale_top=s1 / s0)
            if bi in (2, 5, 7, 9):
                ring_fp = [(cx + (x - cx) * s1 * 1.008, cy + (y - cy) * s1 * 1.008) for x, y in fp]
                builder.add_extruded_polygon(ring_fp, bz1 - 2.4, bz1, IDX_GOLD, IDX_SILVER)
            else:
                builder.add_extruded_polygon(band_fp, bz1 - 1.8, bz1, IDX_WFC_GLASS, None, scale_top=s1 / s0)

        for x, y in fp:
            p_bot = Vector((cx + (x - cx) * 0.92, cy + (y - cy) * 0.92, z_start))
            p_top = Vector((cx + (x - cx) * 0.84, cy + (y - cy) * 0.84, top_main))
            builder.add_strut_beam(p_bot, p_top, 0.55, IDX_SILVER)

        for ci, (sc, h_tier) in enumerate(((0.72, 8.5), (0.54, 7.5), (0.36, 6.0))):
            cz0 = top_main + sum((8.5, 7.5, 6.0)[:ci])
            c_fp = [(cx + (x - cx) * sc, cy + (y - cy) * sc) for x, y in fp]
            builder.add_extruded_polygon(c_fp, cz0, cz0 + h_tier, IDX_GOLD, IDX_SILVER, scale_top=0.88)

        crown_top = top_main + 22.0
        for sp_off in (-5.5, 5.5):
            builder.add_strut_beam(
                Vector((cx + sp_off, cy + sp_off * 0.6, crown_top)),
                Vector((cx + sp_off, cy + sp_off * 0.6, crown_top + 16.0)),
                0.28,
                IDX_SILVER,
            )

        cb = [col_bm.verts.new((x, y, gz - 5.0)) for x, y in fp]
        ct = [col_bm.verts.new((x, y, top_main)) for x, y in fp]
        for i in range(len(fp)):
            ni = (i + 1) % len(fp)
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))

    return builder.to_object("Vis_Hero_JiefangbeiSkyline", vis_col)
