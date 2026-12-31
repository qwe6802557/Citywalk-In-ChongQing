"""重庆来福士广场与 300m 横向水晶连廊精细雕刻器"""

import math
import bmesh
import bpy
from mathutils import Vector

from .mesh_primitives import (
    MultiMatMeshBuilder,
    catmull_rom_point,
    make_hero_material,
    regular_ngon_xy,
)


def sculpt_raffles_city_crystal(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻重庆来福士广场与 300m 横向水晶连廊（The Crystal）：
    - 朝天门流线阶梯裙楼（way 1307164454）
    - 8 座朝天扬帆弧形曲面外骨骼摩天塔楼（T1..T6 250m + T3N/T4N 350m）
    - 横跨 T2-T3S-T4S-T5 塔顶的 300 米横向水晶连廊与双高空连桥
    """
    hfs = spec.get("heroFootprints", {})

    mat_sail_glass = make_hero_material(
        "Mat_RFC_SailCurtainGlass",
        "#4B7A9C",
        roughness=0.16,
        metallic=0.68,
        coat_weight=0.45,
    )
    mat_white_exo = make_hero_material(
        "Mat_RFC_WhiteExoskeleton",
        "#EEF3F8",
        roughness=0.32,
        metallic=0.18,
    )
    mat_crystal_glass = make_hero_material(
        "Mat_RFC_CrystalSkyGlass",
        "#7BCBEB",
        roughness=0.10,
        metallic=0.22,
        alpha=0.64,
        coat_weight=0.60,
    )
    mat_sky_glow = make_hero_material(
        "Mat_RFC_SkyGardenGlow",
        "#FFD282",
        roughness=0.28,
        emission_hex="#FFBC4C",
        emission_strength=2.3,
    )

    builder = MultiMatMeshBuilder([mat_sail_glass, mat_white_exo, mat_crystal_glass, mat_sky_glow])
    IDX_SAIL, IDX_EXO, IDX_CRYSTAL, IDX_GLOW = 0, 1, 2, 3

    podium_hf = hfs.get("1307164454")
    podium_top_z = 58.0
    if podium_hf and len(podium_hf["footprint"]) >= 4:
        raw_pod_fp = [(float(p[0]), float(p[1])) for p in podium_hf["footprint"]]
        pod_cx = sum(p[0] for p in raw_pod_fp) / len(raw_pod_fp)
        pod_cy = sum(p[1] for p in raw_pod_fp) / len(raw_pod_fp)
        xinyi_pts: list[list[float]] = []
        for rd in spec.get("roads", []):
            if rd.get("id") == 831047014:
                xinyi_pts = rd.get("points", [])
                break

        def closest_on_xinyi(px: float, py: float) -> tuple[float, float, float]:
            best_d = 1e9
            best_x = px
            best_y = py
            for k in range(len(xinyi_pts) - 1):
                a, b = xinyi_pts[k], xinyi_pts[k + 1]
                vx, vy = b[0] - a[0], b[1] - a[1]
                l2 = vx * vx + vy * vy
                t = 0.0 if l2 < 1e-6 else max(0.0, min(1.0, ((px - a[0]) * vx + (py - a[1]) * vy) / l2))
                cx_r = a[0] + vx * t
                cy_r = a[1] + vy * t
                d = math.hypot(px - cx_r, py - cy_r)
                if d < best_d:
                    best_d = d
                    best_x = cx_r
                    best_y = cy_r
            return (best_d, best_x, best_y)

        # 西侧裙楼角点紧贴信义街弯道时，沿垂直路中线法线方向严格外推至 8.2m 净距，避免沥青切窗并确保外弯挡土墙全线贯通
        pod_fp: list[tuple[float, float]] = []
        for px, py in raw_pod_fp:
            if xinyi_pts:
                d_road, rx, ry = closest_on_xinyi(px, py)
                if d_road < 8.2:
                    nx = px - rx
                    ny = py - ry
                    nl = math.hypot(nx, ny)
                    if nl < 1e-4:
                        nx, ny = pod_cx - px, pod_cy - py
                        nl = math.hypot(nx, ny) or 1.0
                    shift = 8.2 - d_road
                    pod_fp.append((px + (nx / nl) * shift, py + (ny / nl) * shift))
                    continue
            pod_fp.append((px, py))

        # 朝天门两江交汇岸坡低至水面 -3m，裙楼基座直扎水下岩层 -8m 杜绝临江东端悬空
        builder.add_extruded_polygon(pod_fp, -8.0, podium_top_z, IDX_EXO, IDX_EXO)
        builder.add_extruded_polygon(pod_fp, podium_top_z, podium_top_z + 4.4, IDX_SAIL, IDX_EXO, scale_top=0.90)
        builder.add_extruded_polygon(pod_fp, podium_top_z + 4.4, podium_top_z + 8.2, IDX_EXO, IDX_GLOW, scale_top=0.76)

        cb = [col_bm.verts.new((x, y, -8.0)) for x, y in pod_fp]
        ct = [col_bm.verts.new((x, y, podium_top_z + 4.0)) for x, y in pod_fp]
        n_pod = len(pod_fp)
        for i in range(n_pod):
            ni = (i + 1) % n_pod
            try:
                col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))
            except ValueError:
                pass
        try:
            rf = col_bm.faces.new(ct)
            bmesh.ops.triangulate(col_bm, faces=[rf])
        except ValueError:
            pass

    bow_vec = Vector((0.46, 0.888, 0.0)).normalized()
    crystal_saddle_z = 274.0

    tower_configs = [
        ("748910920", 271.0, False),
        ("661717190", crystal_saddle_z, True),
        ("661717191", crystal_saddle_z, True),
        ("748910918", crystal_saddle_z, True),
        ("748910919", crystal_saddle_z, True),
        ("748910921", 271.0, False),
        ("748910916", 372.0, False),
        ("748910917", 372.0, False),
    ]

    tower_summit_centers: dict[str, Vector] = {}

    for wid_str, z_top, bears_crystal in tower_configs:
        thf = hfs.get(wid_str)
        if not thf or len(thf["footprint"]) < 4:
            continue
        fp = [(float(p[0]), float(p[1])) for p in thf["footprint"]]
        cx = sum(p[0] for p in fp) / len(fp)
        cy = sum(p[1] for p in fp) / len(fp)
        z_base = -4.0
        n_slices = 28
        n_corners = len(fp)

        rings_verts: list[list[bmesh.types.BMVert]] = []
        top_cx, top_cy = cx, cy

        for s in range(n_slices + 1):
            t = s / n_slices
            z_cur = z_base + t * (z_top - z_base)
            sail_bow = math.sin(t * math.pi * 0.86) * (11.2 if z_top > 300 else 8.6)
            taper = 1.0 - 0.14 * (t ** 1.35)
            scx = cx + bow_vec.x * sail_bow
            scy = cy + bow_vec.y * sail_bow
            if s == n_slices:
                top_cx, top_cy = scx, scy

            ring = []
            for px, py in fp:
                vx = scx + (px - cx) * taper
                vy = scy + (py - cy) * taper
                ring.append(builder.bm.verts.new((vx, vy, z_cur)))
            rings_verts.append(ring)

        refuge_slices = {8, 17, 24}
        for s in range(n_slices):
            r0 = rings_verts[s]
            r1 = rings_verts[s + 1]
            mat_band = IDX_GLOW if s in refuge_slices else IDX_SAIL
            for i in range(n_corners):
                ni = (i + 1) % n_corners
                try:
                    f = builder.bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))
                    f.material_index = mat_band
                except ValueError:
                    pass

            if s > 0 and s % 4 == 0:
                for i in range(n_corners):
                    ni = (i + 1) % n_corners
                    builder.add_strut_beam(r0[i].co.copy(), r0[ni].co.copy(), 0.28, IDX_EXO)

        try:
            ft = builder.bm.faces.new(rings_verts[-1])
            ft.material_index = IDX_EXO
        except ValueError:
            pass

        for corner_i in range(n_corners):
            for s in range(n_slices):
                p_a = rings_verts[s][corner_i].co.copy()
                p_b = rings_verts[s + 1][corner_i].co.copy()
                builder.add_strut_beam(p_a, p_b, 0.72, IDX_EXO)

        if not bears_crystal:
            crown_pts = [(v.co.x, v.co.y) for v in rings_verts[-1]]
            builder.add_extruded_polygon(crown_pts, z_top, z_top + 6.5, IDX_EXO, IDX_EXO, scale_top=0.72)

        tower_summit_centers[wid_str] = Vector((top_cx, top_cy, z_top))

        c_bot = [col_bm.verts.new((x, y, z_base)) for x, y in fp]
        c_top = [col_bm.verts.new((x, y, z_top)) for x, y in fp]
        for i in range(n_corners):
            ni = (i + 1) % n_corners
            col_bm.faces.new((c_bot[i], c_bot[ni], c_top[ni], c_top[i]))

    support_keys = ["661717190", "661717191", "748910918", "748910919"]
    if all(k in tower_summit_centers for k in support_keys):
        p_t2 = tower_summit_centers["661717190"]
        p_t3s = tower_summit_centers["661717191"]
        p_t4s = tower_summit_centers["748910918"]
        p_t5 = tower_summit_centers["748910919"]

        west_dir = (p_t2 - p_t3s).normalized()
        east_dir = (p_t5 - p_t4s).normalized()
        p_west_tip = p_t2 + west_dir * 32.0
        p_east_tip = p_t5 + east_dir * 32.0

        for sp_pt in (p_t2, p_t3s, p_t4s, p_t5):
            saddle_poly = regular_ngon_xy(sp_pt.x, sp_pt.y, 13.5, 8)
            builder.add_extruded_polygon(
                saddle_poly,
                crystal_saddle_z - 2.5,
                crystal_saddle_z + 2.2,
                IDX_EXO,
                IDX_EXO,
            )

        ctrl_pts = [
            p_west_tip + west_dir * 15.0,
            p_west_tip,
            p_t2,
            p_t3s,
            p_t4s,
            p_t5,
            p_east_tip,
            p_east_tip + east_dir * 15.0,
        ]

        spine_samples: list[Vector] = []
        n_segs = len(ctrl_pts) - 3
        samples_per_seg = 9
        for seg_i in range(n_segs):
            for k in range(samples_per_seg):
                if seg_i > 0 and k == 0:
                    continue
                u_t = k / samples_per_seg
                pt = catmull_rom_point(
                    ctrl_pts[seg_i],
                    ctrl_pts[seg_i + 1],
                    ctrl_pts[seg_i + 2],
                    ctrl_pts[seg_i + 3],
                    u_t,
                )
                pt.z = crystal_saddle_z + 11.8
                spine_samples.append(pt)

        half_w = 16.2
        half_h = 11.2
        n_prof = 16
        tube_rings: list[list[bmesh.types.BMVert]] = []
        outer_rib_rings: list[list[Vector]] = []
        ring_frames: list[tuple[Vector, Vector]] = []

        total_s = len(spine_samples)
        for idx, center_pt in enumerate(spine_samples):
            if idx == 0:
                tan = (spine_samples[1] - center_pt).normalized()
            elif idx == total_s - 1:
                tan = (center_pt - spine_samples[idx - 1]).normalized()
            else:
                tan = (spine_samples[idx + 1] - spine_samples[idx - 1]).normalized()

            lat = Vector((-tan.y, tan.x, 0.0)).normalized()
            ring_frames.append((center_pt, lat))

            end_factor = 1.0
            if idx < 3:
                end_factor = 0.74 + 0.26 * (idx / 3.0)
            elif idx > total_s - 4:
                end_factor = 0.74 + 0.26 * ((total_s - 1 - idx) / 3.0)

            ring_v = []
            rib_pts = []
            for pi in range(n_prof):
                ang = (2.0 * math.pi * pi) / n_prof
                lx = math.cos(ang) * half_w * end_factor
                lz = math.sin(ang) * half_h * (0.92 if math.sin(ang) < 0 else 1.0)
                w_pos = center_pt + lat * lx + Vector((0.0, 0.0, lz))
                ring_v.append(builder.bm.verts.new(w_pos))

                rlx = math.cos(ang) * (half_w * end_factor + 0.56)
                rlz = math.sin(ang) * (half_h * (0.92 if math.sin(ang) < 0 else 1.0) + 0.56)
                rib_pts.append(center_pt + lat * rlx + Vector((0.0, 0.0, rlz)))

            tube_rings.append(ring_v)
            outer_rib_rings.append(rib_pts)

            for pi in range(n_prof):
                npi = (pi + 1) % n_prof
                builder.add_strut_beam(rib_pts[pi], rib_pts[npi], 0.32, IDX_EXO)

        for idx in range(total_s - 1):
            ra = outer_rib_rings[idx]
            rb = outer_rib_rings[idx + 1]
            builder.add_strut_beam(ra[4], rb[4], 0.30, IDX_EXO)
            for pi in (0, 2, 6, 8):
                npi = (pi + 1) % n_prof
                builder.add_strut_beam(ra[pi], rb[npi], 0.18, IDX_EXO)
                builder.add_strut_beam(ra[npi], rb[pi], 0.18, IDX_EXO)

        for idx in range(total_s - 1):
            r0 = tube_rings[idx]
            r1 = tube_rings[idx + 1]
            is_cantilever_glass_floor = idx < 6 or idx > total_s - 8
            for pi in range(n_prof):
                npi = (pi + 1) % n_prof
                ang_mid = (2.0 * math.pi * (pi + 0.5)) / n_prof
                is_bottom = math.sin(ang_mid) < -0.38
                if is_bottom:
                    mat_choice = IDX_CRYSTAL if is_cantilever_glass_floor else IDX_EXO
                else:
                    mat_choice = IDX_CRYSTAL
                try:
                    f = builder.bm.faces.new((r0[pi], r0[npi], r1[npi], r1[pi]))
                    f.material_index = mat_choice
                except ValueError:
                    pass

        try:
            f_west = builder.bm.faces.new(list(reversed(tube_rings[0])))
            f_west.material_index = IDX_CRYSTAL
            bmesh.ops.triangulate(builder.bm, faces=[f_west])
            f_east = builder.bm.faces.new(tube_rings[-1])
            f_east.material_index = IDX_CRYSTAL
            bmesh.ops.triangulate(builder.bm, faces=[f_east])
        except ValueError:
            pass

        deck_left_top = []
        deck_right_top = []
        for idx in range(2, total_s - 2):
            cpt, lat = ring_frames[idx]
            dl = builder.bm.verts.new(cpt - lat * 10.5 + Vector((0.0, 0.0, -3.2)))
            dr = builder.bm.verts.new(cpt + lat * 10.5 + Vector((0.0, 0.0, -3.2)))
            deck_left_top.append(dl)
            deck_right_top.append(dr)
        for i in range(len(deck_left_top) - 1):
            try:
                fg = builder.bm.faces.new((
                    deck_left_top[i],
                    deck_right_top[i],
                    deck_right_top[i + 1],
                    deck_left_top[i + 1],
                ))
                fg.material_index = IDX_GLOW
            except ValueError:
                pass

        for south_key, north_key in (("661717191", "748910916"), ("748910918", "748910917")):
            if north_key not in tower_summit_centers:
                continue
            p_s = tower_summit_centers[south_key].copy()
            p_n = tower_summit_centers[north_key].copy()
            p_s.z = crystal_saddle_z + 9.0
            p_n.z = crystal_saddle_z + 9.0
            diff_xy = Vector((p_n.x - p_s.x, p_n.y - p_s.y))
            blen = diff_xy.length
            u_ax = (diff_xy.x / blen, diff_xy.y / blen)
            v_ax = (-u_ax[1], u_ax[0])
            mid_xy = (0.5 * (p_s.x + p_n.x), 0.5 * (p_s.y + p_n.y))
            builder.add_local_box(mid_xy, u_ax, v_ax, 0.0, 0.0, crystal_saddle_z + 4.5, blen, 10.2, 1.4, IDX_EXO)
            builder.add_local_box(mid_xy, u_ax, v_ax, 0.0, 0.0, crystal_saddle_z + 5.9, blen, 9.6, 5.8, IDX_CRYSTAL)
            builder.add_local_box(mid_xy, u_ax, v_ax, 0.0, 0.0, crystal_saddle_z + 6.2, blen * 0.9, 5.4, 1.2, IDX_GLOW)

    return builder.to_object("Vis_Hero_RafflesCity", vis_col)
