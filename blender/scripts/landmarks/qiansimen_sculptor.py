"""千厮门嘉陵江大桥天梭形中空公轨斜拉桥精细雕刻器"""

import math
import bmesh
import bpy
from mathutils import Vector

from .mesh_primitives import (
    MultiMatMeshBuilder,
    make_hero_material,
    regular_ngon_xy,
)


def sculpt_qiansimen_hollow_shuttle_bridge(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精修千厮门嘉陵江大桥：
    - 152m 高天梭形中空钻石朱红主桥塔（中空拱门净宽 18m）
    - 下层轨道交通 6 号线双层钢桁架箱梁、江心混凝土承台墩柱、双索面扇形斜拉钢索与两端山体穿山洞门
    """
    for legacy_name in ("Vis_Qiansimen_Pylon", "Vis_Qiansimen_Cables"):
        old_obj = bpy.data.objects.get(legacy_name)
        if old_obj is not None:
            old_mesh = old_obj.data
            bpy.data.objects.remove(old_obj, do_unlink=True)
            if old_mesh and old_mesh.users == 0:
                bpy.data.meshes.remove(old_mesh)

    mat_crimson = make_hero_material("Mat_QSM_ShuttleCrimson", "#C93B29", roughness=0.42, metallic=0.16)
    mat_truss = make_hero_material("Mat_QSM_SteelTruss", "#37404C", roughness=0.50, metallic=0.65)
    mat_cable = make_hero_material("Mat_QSM_StayCable", "#E4EAF2", roughness=0.26, metallic=0.78)
    mat_light = make_hero_material(
        "Mat_Skyline_AmberGlow",
        "#FFC96B",
        roughness=0.22,
        emission_hex="#FFB745",
        emission_strength=2.5,
    )

    builder = MultiMatMeshBuilder([mat_crimson, mat_truss, mat_cable, mat_light])
    IDX_CRIMSON, IDX_TRUSS, IDX_CABLE, IDX_LIGHT = 0, 1, 2, 3

    qsm_road_objs = [
        rd
        for rd in spec.get("roads", [])
        if rd.get("bridge") and "千厮门" in rd.get("name", "") and len(rd["points"]) >= 12
    ]
    qsm_ways = [rd["points"] for rd in qsm_road_objs]
    qsm_deck_half_w = max((float(rd.get("width", 11.0)) * 0.5 for rd in qsm_road_objs), default=4.2)
    if not qsm_ways:
        return builder.to_object("Vis_Hero_QiansimenBridge", vis_col)

    primary_pts = sorted(max(qsm_ways, key=len), key=lambda q: q[1])
    secondary_pts = min(qsm_ways, key=len) if len(qsm_ways) >= 2 else primary_pts

    centerline: list[Vector] = []
    outer_half_widths: list[float] = []
    for pt in primary_pts:
        p_vec = Vector(pt)
        nearest = min(secondary_pts, key=lambda q: (q[0] - pt[0]) ** 2 + (q[1] - pt[1]) ** 2)
        n_vec = Vector(nearest)
        sep = (p_vec.xy - n_vec.xy).length
        if sep < 36.0:
            centerline.append(0.5 * (p_vec + n_vec))
            outer_half_widths.append(min(12.2, max(7.2, sep * 0.5 + qsm_deck_half_w + 0.12)))
        else:
            centerline.append(p_vec)
            outer_half_widths.append(qsm_deck_half_w + 0.18)

    mid_i = len(centerline) // 2
    p_mid = centerline[mid_i]
    mid_outer_w = outer_half_widths[mid_i]
    tan_xy = (centerline[min(len(centerline) - 1, mid_i + 2)] - centerline[max(0, mid_i - 2)]).xy.normalized()
    u_along = (tan_xy.x, tan_xy.y)
    v_cross = (-tan_xy.y, tan_xy.x)
    deck_z = p_mid.z

    pier_poly = regular_ngon_xy(p_mid.x, p_mid.y, mid_outer_w + 2.8, 12)
    builder.add_extruded_polygon(pier_poly, -6.5, 3.5, IDX_TRUSS, IDX_TRUSS)
    tower_leg_lat = mid_outer_w + 1.4
    builder.add_local_box((p_mid.x, p_mid.y), u_along, v_cross, 0.0, -tower_leg_lat, 3.5, 6.8, 3.8, deck_z - 4.85, IDX_CRIMSON)
    builder.add_local_box((p_mid.x, p_mid.y), u_along, v_cross, 0.0, tower_leg_lat, 3.5, 6.8, 3.8, deck_z - 4.85, IDX_CRIMSON)

    tower_top_z = deck_z + 112.0
    split_height = deck_z + 64.0
    n_seg = 12
    for side in (-1.0, 1.0):
        for s in range(n_seg):
            t0 = s / n_seg
            t1 = (s + 1) / n_seg
            z0 = (deck_z - 1.2) + t0 * (split_height - (deck_z - 1.2))
            z1 = (deck_z - 1.2) + t1 * (split_height - (deck_z - 1.2))
            lat0 = side * (tower_leg_lat + math.sin(t0 * math.pi * 0.65) * 2.0) * (1.0 - 0.85 * (t0 ** 1.45))
            lat1 = side * (tower_leg_lat + math.sin(t1 * math.pi * 0.65) * 2.0) * (1.0 - 0.85 * (t1 ** 1.45))
            p_a = Vector((
                p_mid.x + v_cross[0] * lat0,
                p_mid.y + v_cross[1] * lat0,
                z0,
            ))
            p_b = Vector((
                p_mid.x + v_cross[0] * lat1,
                p_mid.y + v_cross[1] * lat1,
                z1,
            ))
            builder.add_strut_beam(p_a, p_b, 2.25 - 0.5 * t0, IDX_CRIMSON)

            if s < 3:
                builder.add_local_box(
                    (p_mid.x, p_mid.y), u_along, v_cross,
                    0.0, lat0, z0, 4.8, 3.4, z1 - z0, IDX_CRIMSON,
                )

    for side in (-1.0, 1.0):
        hu, hv = 2.8, 2.0
        vc = side * tower_leg_lat
        c_pts = [
            Vector((p_mid.x + u_along[0] * du + v_cross[0] * (vc + dv), p_mid.y + u_along[1] * du + v_cross[1] * (vc + dv), deck_z - 1.0))
            for du, dv in ((-hu, -hv), (hu, -hv), (hu, hv), (-hu, hv))
        ]
        cb = [col_bm.verts.new(p) for p in c_pts]
        ct = [col_bm.verts.new(p + Vector((0, 0, 18.0))) for p in c_pts]
        for i in range(4):
            ni = (i + 1) % 4
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))

    for s in range(8):
        t0, t1 = s / 8.0, (s + 1) / 8.0
        z0 = split_height + t0 * (tower_top_z - split_height)
        z1 = split_height + t1 * (tower_top_z - split_height)
        w0 = 4.2 * (1.0 - 0.72 * t0)
        builder.add_local_box(
            (p_mid.x, p_mid.y), u_along, v_cross,
            0.0, 0.0, z0,
            w0 * 1.35, w0, z1 - z0 + 0.1,
            IDX_CRIMSON,
        )

    truss_top_offset = 1.42
    truss_depth = 6.85
    for i in range(len(centerline) - 1):
        pa = centerline[i]
        pb = centerline[i + 1]
        seg = pb - pa
        slen = seg.xy.length
        if slen < 1.0:
            continue
        ua = (seg.x / slen, seg.y / slen)
        va = (-ua[1], ua[0])
        mid_xy = (0.5 * (pa.x + pb.x), 0.5 * (pa.y + pb.y))
        z_avg = 0.5 * (pa.z + pb.z)
        seg_outer_w = 0.5 * (outer_half_widths[i] + outer_half_widths[i + 1])
        truss_w = max(5.2, min(9.4, seg_outer_w - 1.15))

        builder.add_local_box(mid_xy, ua, va, 0.0, 0.0, z_avg - truss_depth, slen + 0.25, truss_w * 2.0, 0.80, IDX_TRUSS)

        for side in (-1.0, 1.0):
            p1 = Vector((pa.x + va[0] * side * truss_w, pa.y + va[1] * side * truss_w, pa.z - truss_top_offset))
            p2 = Vector((pb.x + va[0] * side * truss_w, pb.y + va[1] * side * truss_w, pb.z - truss_depth + 0.45))
            p3 = Vector((pa.x + va[0] * side * truss_w, pa.y + va[1] * side * truss_w, pa.z - truss_depth + 0.45))
            p4 = Vector((pb.x + va[0] * side * truss_w, pb.y + va[1] * side * truss_w, pb.z - truss_top_offset))
            builder.add_strut_beam(p1, p2, 0.22, IDX_TRUSS)
            builder.add_strut_beam(p3, p4, 0.22, IDX_TRUSS)
            builder.add_local_box(mid_xy, ua, va, 0.0, side * (seg_outer_w + 0.04), z_avg - 0.62, slen + 0.14, 0.16, 0.22, IDX_LIGHT)

    stride = max(1, len(centerline) // 18)
    for idx in range(2, len(centerline) - 2, stride):
        if abs(idx - mid_i) <= 2:
            continue
        pt = centerline[idx]
        prev_pt = centerline[idx - 1]
        next_pt = centerline[idx + 1]
        seg_tan = (next_pt - prev_pt).xy.normalized()
        seg_v = (-seg_tan.y, seg_tan.x)
        anchor_lat = max(5.6, outer_half_widths[idx] - 0.22)
        dist_ratio = min(1.0, abs(idx - mid_i) / (len(centerline) * 0.5))
        anchor_z = split_height + 6.0 + dist_ratio * (tower_top_z - split_height - 10.0)
        p_top = Vector((p_mid.x, p_mid.y, anchor_z))
        for side in (-1.0, 1.0):
            p_deck = Vector((
                pt.x + seg_v[0] * side * anchor_lat,
                pt.y + seg_v[1] * side * anchor_lat,
                pt.z + 0.15,
            ))
            if (p_deck - p_top).length < 360.0:
                builder.add_strut_beam(p_top, p_deck, 0.11, IDX_CABLE)

    for end_idx in (0, len(centerline) - 1):
        ep = centerline[end_idx]
        adj = centerline[1 if end_idx == 0 else len(centerline) - 2]
        out_xy = (ep - adj).xy.normalized()
        pu = (out_xy.x, out_xy.y)
        pv = (-pu[1], pu[0])
        rail_floor_z = ep.z - truss_depth
        rail_w = max(5.8, min(9.6, outer_half_widths[end_idx] - 0.9))
        p_orig = (ep.x, ep.y)
        builder.add_local_box(p_orig, pu, pv, 2.2, 0.0, rail_floor_z - 0.6, 5.4, rail_w * 2.0 + 2.4, 7.2, IDX_TRUSS)
        builder.add_local_box(p_orig, pu, pv, -0.35, 0.0, rail_floor_z + 0.4, 0.9, rail_w * 1.72, 5.2, IDX_CABLE)
        builder.add_local_box(p_orig, pu, pv, 2.2, -rail_w * 0.78, -6.0, 4.6, 2.2, rail_floor_z + 5.6, IDX_TRUSS)
        builder.add_local_box(p_orig, pu, pv, 2.2, rail_w * 0.78, -6.0, 4.6, 2.2, rail_floor_z + 5.6, IDX_TRUSS)

    return builder.to_object("Vis_Hero_QiansimenBridge", vis_col)
