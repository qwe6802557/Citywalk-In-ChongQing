"""
Blender 5.x 渝中半岛真实高差底图与高质感风格化写实城市区块构建主控脚本
统筹地形、立体道路桥墩、隧道洞门、430+ 建筑群、核心地标雕刻及 GLB/元数据导出
"""

import importlib.util
import json
import math
from pathlib import Path
import sys
import bmesh
import bpy

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from peninsula.cross_level_ramp import compute_ramp_side_bot_z
from peninsula.curb_skirt_writer import (
    append_citywide_road_curb_skirts,
    append_junction_curb_skirts,
)
from peninsula.fillet_geometry import cum_lengths
from peninsula.fillet_mesh_writer import append_t_junction_fillet_meshes
from peninsula.geometry_builders import (
    build_buildings_grouped,
    build_heightfield_object,
    carve_terrain_under_bridges,
    lower_terrain_under_surface_roads,
    sample_heightfield_tri_min_z,
    sample_heightfield_z,
)
from peninsula.merge_gore_patches import append_surface_merge_gore_patches
from peninsula.road_merge_blending import (
    build_bridge_fork_pairs,
    build_surface_merge_pairs,
)
from peninsula.road_ribbon_builder import (
    add_octagonal_pier,
    append_ribbon_to_bmesh,
    append_tunnel_portal,
    build_continuation_road_pairs,
    build_road_footprint_index,
    build_same_layer_road_connections,
    compute_ribbon_profile,
    emit_surface_ribbon_to_bmesh,
    prepare_surface_road_centerline,
)
from peninsula.t_junction_fillets import (
    SurfaceRoadCurbs,
    plan_and_sync_t_junction_fillets,
)
from peninsula.scene_and_materials import (
    build_web_chunk_meta,
    clear_previous_generated_scene,
    get_or_create_collection,
    make_pbr_material,
    setup_blender_lighting_and_camera,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SPEC_PATH = REPO_ROOT / "blender" / "raw-exports" / "gis-cache" / "yuzhong_3d_spec.json"
BLEND_SAVE_PATH = REPO_ROOT / "blender" / "scenes" / "yuzhong_peninsula.blend"
RAW_GLB_OUT_PATH = REPO_ROOT / "blender" / "raw-exports" / "yuzhong_0_0_raw.glb"
FILLET_PLAN_REPORT_PATH = REPO_ROOT / "blender" / "raw-exports" / "p2_fillet_plans.json"
PUBLIC_META_PATH = REPO_ROOT / "apps" / "web-client" / "public" / "chunks" / "yuzhong_0_0.meta.json"


def build_and_export(*, overwrite_meta: bool = False) -> dict:
    """重烘渝中区块，只有明确指定时才允许覆盖与生成源不一致的手调数据。"""
    spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
    meta = spec["meta"]
    half_extent = float(meta["halfExtent"])
    water_z = float(meta["waterZ"])
    web_meta = build_web_chunk_meta(meta, water_z, half_extent)

    # 在清场和保存模型前检查差异，避免元数据冲突留下半套新资产。
    write_meta = overwrite_meta or not PUBLIC_META_PATH.exists()
    if not write_meta:
        published = json.loads(PUBLIC_META_PATH.read_text(encoding="utf-8"))
        if not isinstance(published, dict):
            raise ValueError(f"{PUBLIC_META_PATH.name} 的根节点必须是 JSON 对象")
        changed = sorted(
            key for key in published.keys() | web_meta.keys()
            if key not in published or key not in web_meta or published[key] != web_meta[key]
        )
        if changed:
            raise ValueError(
                f"{PUBLIC_META_PATH.name} 的 {', '.join(changed)} 与生成源不一致。"
                "请核对 GIS 数据和 build_web_chunk_meta，确认覆盖时可追加 -- --overwrite-meta。"
            )

    clear_previous_generated_scene()

    col_terrain = get_or_create_collection("Yuzhong_01_Terrain_Water")
    col_roads = get_or_create_collection("Yuzhong_02_Roads_Bridges")
    col_bldg = get_or_create_collection("Yuzhong_03_Buildings")
    col_phys = get_or_create_collection("Yuzhong_04_Colliders", hide_render=True)
    col_stage = get_or_create_collection("Yuzhong_05_Stage")

    mat_terrain = make_pbr_material("Mat_Terrain_Yuzhong", "#6B7B6E", roughness=0.88, use_vertex_color=True)
    mat_water = make_pbr_material("Mat_TwoRivers_Water", "#1F5E6B", roughness=0.18, metallic=0.32)
    mat_road = make_pbr_material("Mat_Road_Asphalt", "#333942", roughness=0.84)
    mat_bridge = make_pbr_material("Mat_Bridge_Deck", "#2B313A", roughness=0.78)
    mat_steps = make_pbr_material("Mat_Mountain_Steps", "#8C939E", roughness=0.82)

    bldg_mats = {
        "diaojiaolou": make_pbr_material("Mat_Bldg_Diaojiaolou", "#7A4E32", roughness=0.72),
        "glass_tower": make_pbr_material("Mat_Bldg_GlassTower", "#4D6E86", roughness=0.24, metallic=0.55),
        "modern_midrise": make_pbr_material("Mat_Bldg_ModernMidrise", "#94A0AE", roughness=0.64, metallic=0.12),
        "hillside_block": make_pbr_material("Mat_Bldg_HillsideBlock", "#B5AFA4", roughness=0.78),
    }

    def is_closed_unnamed_pedestrian_area(rd: dict) -> bool:
        pts_r = rd.get("points", [])
        if rd.get("kind") != "pedestrian" or rd.get("name") or len(pts_r) < 4:
            return False
        return math.hypot(pts_r[0][0] - pts_r[-1][0], pts_r[0][1] - pts_r[-1][1]) < 0.8

    # 过滤 OSM 无名闭合步行广场多边形（含悬空无墩的封闭步行平台环），防止被误挤出为穿楼沥青高架
    active_roads = [rd for rd in spec["roads"] if not is_closed_unnamed_pedestrian_area(rd)]
    z_grid_vis, carved_vis_verts = carve_terrain_under_bridges(
        spec["terrain"]["visZ"],
        half_extent,
        active_roads,
        spec["buildings"],
    )
    z_grid_vis, lowered_surface_verts = lower_terrain_under_surface_roads(
        z_grid_vis,
        half_extent,
        active_roads,
    )
    z_grid_col, carved_col_verts = carve_terrain_under_bridges(
        spec["terrain"]["colZ"],
        half_extent,
        active_roads,
        spec["buildings"],
    )

    vis_terrain = build_heightfield_object(
        "Vis_Terrain_Yuzhong",
        z_grid_vis,
        half_extent,
        col_terrain,
        mat_terrain,
        paint_vertex_colors=True,
    )
    col_terrain_obj = build_heightfield_object(
        "Col_Terrain_Yuzhong",
        z_grid_col,
        half_extent,
        col_phys,
        None,
        paint_vertex_colors=False,
    )
    col_terrain_obj.display_type = "WIRE"
    col_terrain_obj.hide_viewport = True

    bm_water = bmesh.new()
    w_ext = half_extent * 1.25
    wv0 = bm_water.verts.new((-w_ext, -w_ext, water_z))
    wv1 = bm_water.verts.new((w_ext, -w_ext, water_z))
    wv2 = bm_water.verts.new((w_ext, w_ext, water_z))
    wv3 = bm_water.verts.new((-w_ext, w_ext, water_z))
    bm_water.faces.new((wv0, wv1, wv2, wv3))
    water_mesh = bpy.data.meshes.new("Vis_Water_TwoRivers")
    bm_water.to_mesh(water_mesh)
    bm_water.free()
    water_mesh.materials.append(mat_water)
    water_obj = bpy.data.objects.new("Vis_Water_TwoRivers", water_mesh)
    col_terrain.objects.link(water_obj)

    bm_surface_roads = bmesh.new()
    bm_bridges = bmesh.new()
    bm_steps = bmesh.new()
    bm_col_roads = bmesh.new()

    road_footprint_index = build_road_footprint_index(active_roads)
    same_layer_connections = build_same_layer_road_connections(road_footprint_index)
    continuation_pairs = build_continuation_road_pairs(road_footprint_index)
    surface_merge_pairs = build_surface_merge_pairs(road_footprint_index)
    bridge_fork_pairs = build_bridge_fork_pairs(road_footprint_index)
    road_names_by_idx = {r_idx: str(rd.get("name", "")) for r_idx, rd in enumerate(active_roads)}

    def sample_terr_z(px: float, py: float) -> float:
        return sample_heightfield_z(z_grid_vis, half_extent, px, py)

    def sample_terr_min_z(px: float, py: float) -> float:
        return sample_heightfield_tri_min_z(z_grid_vis, half_extent, px, py)

    def sample_terr_col_z(px: float, py: float) -> float:
        return sample_heightfield_z(z_grid_col, half_extent, px, py)

    bm_piers = bmesh.new()
    bm_tunnel_dark = bmesh.new()
    surface_road_curbs: list[SurfaceRoadCurbs] = []
    ramp_spans_by_idx: dict[int, tuple] = {}
    precomputed_surface_by_idx: dict[int, tuple] = {}
    # 预对齐所有地面道路中心线后再做路口边缘压平，避免邻路读取未对齐的旧高程产生跨层搭接
    for r_idx, rd in enumerate(active_roads):
        if rd["kind"] == "steps" or rd["bridge"]:
            continue
        prepared = prepare_surface_road_centerline(
            rd["points"],
            float(rd["width"]),
            r_idx,
            road_footprint_index,
            surface_merge_pairs=surface_merge_pairs,
            sample_terrain_z=sample_terr_z,
        )
        if prepared is not None:
            precomputed_surface_by_idx[r_idx] = prepared
    aligned_road_index = [
        (
            entry[0], entry[1], entry[2], entry[3],
            entry[4], entry[5], entry[6], entry[7],
            precomputed_surface_by_idx[entry[0]][0] if entry[0] in precomputed_surface_by_idx else entry[8],
        )
        for entry in road_footprint_index
    ]
    road_index_by_id = {entry[0]: entry for entry in aligned_road_index}

    for r_idx, rd in enumerate(active_roads):
        pts = rd["points"]
        w = float(rd["width"])
        if rd["kind"] == "steps":
            # 运行时隐藏原始 OSM 梯坎并统一由贴地 Vis_StepDecks_Yuzhong 提供可见踏步与物理碰撞，禁止将未贴地原始阶梯写入碰撞网格
            append_ribbon_to_bmesh(bm_steps, pts, w, 0.25, add_parapets=False)
        elif rd["bridge"]:
            append_ribbon_to_bmesh(
                bm_bridges, pts, w, 1.15, add_parapets=True,
                road_idx=r_idx, road_index=road_footprint_index,
                sample_terrain_z=sample_terr_z,
                bm_abutment=bm_piers,
                bridge_fork_pairs=bridge_fork_pairs,
            )
            append_ribbon_to_bmesh(
                bm_col_roads, pts, w, 1.15, add_parapets=True, include_bottom=True,
                road_idx=r_idx, road_index=road_footprint_index,
                sample_terrain_z=sample_terr_z,
                bridge_fork_pairs=bridge_fork_pairs,
            )
        else:
            profile = compute_ribbon_profile(
                pts,
                w,
                add_parapets=False,
                road_idx=r_idx,
                road_index=aligned_road_index,
                shared_connections=same_layer_connections,
                surface_merge_pairs=surface_merge_pairs,
                sample_terrain_z=sample_terr_z,
                continuation_pairs=continuation_pairs,
                precomputed_surface=precomputed_surface_by_idx.get(r_idx),
            )
            if profile is not None:
                if profile.ramp_spans:
                    ramp_spans_by_idx[r_idx] = profile.ramp_spans
                surface_road_curbs.append(
                    SurfaceRoadCurbs(
                        road_idx=r_idx,
                        road_id=str(rd["id"]),
                        kind=str(rd["kind"]),
                        center=profile.center,
                        left=profile.left,
                        right=profile.right,
                    )
                )

    synced_surface_curbs, fillet_plans = plan_and_sync_t_junction_fillets(
        active_roads,
        surface_road_curbs,
        spec["buildings"],
        sample_terrain_z=sample_terr_z,
    )
    for rc in synced_surface_curbs:
        r_spans = ramp_spans_by_idx.get(rc.road_idx)
        if r_spans:
            rc_cum = cum_lengths(rc.center)
            l_bot = compute_ramp_side_bot_z(r_spans, rc_cum, rc.left, road_index_by_id, sample_terr_min_z, 0.18)
            r_bot = compute_ramp_side_bot_z(r_spans, rc_cum, rc.right, road_index_by_id, sample_terr_min_z, 0.18)
            emit_surface_ribbon_to_bmesh(
                bm_surface_roads, rc.left, rc.right, 0.18, include_bottom=True, left_bot_z=l_bot, right_bot_z=r_bot
            )
            emit_surface_ribbon_to_bmesh(
                bm_col_roads, rc.left, rc.right, 0.0, include_bottom=False, left_bot_z=l_bot, right_bot_z=r_bot
            )
        else:
            emit_surface_ribbon_to_bmesh(bm_surface_roads, rc.left, rc.right, 0.18, include_bottom=True)
            emit_surface_ribbon_to_bmesh(bm_col_roads, rc.left, rc.right, 0.0, include_bottom=False)

    junction_patch_count = append_t_junction_fillet_meshes(
        bm_surface_roads,
        bm_col_roads,
        fillet_plans,
    )
    merge_gore_patch_count = append_surface_merge_gore_patches(
        bm_surface_roads,
        bm_col_roads,
        synced_surface_curbs,
        surface_merge_pairs,
        spec["buildings"],
        fillet_plans=fillet_plans,
        sample_terrain_z=sample_terr_z,
    )
    curb_skirt_chains, runtime_wall_buckets = append_junction_curb_skirts(
        bm_piers,
        fillet_plans,
        synced_surface_curbs,
        road_names_by_idx,
        road_footprint_index,
        spec["buildings"],
        sample_terr_min_z,
        sample_terr_col_z,
        water_z,
    )
    citywide_skirt_chains, citywide_skirt_segs = append_citywide_road_curb_skirts(
        bm_piers,
        fillet_plans,
        curb_skirt_chains,
        synced_surface_curbs,
        road_names_by_idx,
        road_footprint_index,
        spec["buildings"],
        sample_terr_min_z,
        sample_terr_col_z,
        water_z,
        bm_col=bm_col_roads,
        runtime_wall_buckets=runtime_wall_buckets,
    )

    unique_fillet_junctions = {(round(p.junction_xy[0], 2), round(p.junction_xy[1], 2)) for p in fillet_plans}
    if len(unique_fillet_junctions) < 12 or len(fillet_plans) < 25:
        raise RuntimeError(
            f"地面三岔路口圆角覆盖出现回退: 至少应有 12 个路口 / 25 片，实际为 {len(unique_fillet_junctions)} / {len(fillet_plans)}"
        )
    target_sectors = [p for p in fillet_plans if math.hypot(p.junction_xy[0] + 140.99, p.junction_xy[1] + 58.71) < 1.0]
    if len(target_sectors) != 3:
        raise RuntimeError(f"目标三岔路口 (-140.99,-58.71) 必须覆盖全部 3 个扇区，实际为 {len(target_sectors)}")
    zhengyang_sectors = [p for p in fillet_plans if math.hypot(p.junction_xy[0] + 147.65, p.junction_xy[1] + 207.91) < 1.0]
    if not zhengyang_sectors:
        raise RuntimeError("正阳街/八一路三岔路口 (-147.65,-207.91) 圆角扇区缺失")

    def to_three_pt(pt: tuple[float, float, float]) -> list[float]:
        return [pt[0], pt[2], -pt[1]]

    FILLET_PLAN_REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    FILLET_PLAN_REPORT_PATH.write_text(
        json.dumps(
            {
                "plans": [
                    {
                        "junctionXy": [round(p.junction_xy[0], 3), round(p.junction_xy[1], 3)],
                        "roadIds": list(p.road_ids),
                        "sectorAngleDeg": p.sector_angle_deg,
                        "ring": [to_three_pt(pt) for pt in p.ring],
                        "triangles": [list(tri) for tri in p.triangles],
                        "arcIndices": list(p.arc_indices),
                    }
                    for p in fillet_plans
                ],
                "skirtChains": [
                    {
                        "points": [to_three_pt(pt) for pt in ch.points],
                        "outNormals": [[nx, -ny] for nx, ny in ch.out_normals],
                        "botY": list(ch.bot_z),
                        "isClosed": ch.is_closed,
                    }
                    for ch in curb_skirt_chains
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    def pier_clear_of_all_roads(cur_idx: int, cx: float, cy: float) -> bool:
        for o_idx, o_half_w, _, _, min_x, max_x, min_y, max_y, o_pts in road_footprint_index:
            if o_idx == cur_idx:
                continue
            pad = o_half_w + 2.4
            if cx < min_x - 2.4 or cx > max_x + 2.4 or cy < min_y - 2.4 or cy > max_y + 2.4:
                continue
            pad_sq = pad * pad
            for k in range(len(o_pts) - 1):
                a = o_pts[k]
                b = o_pts[k + 1]
                vx, vy = b[0] - a[0], b[1] - a[1]
                lsq = vx * vx + vy * vy
                t = 0.0 if lsq < 1e-6 else max(0.0, min(1.0, ((cx - a[0]) * vx + (cy - a[1]) * vy) / lsq))
                dx = cx - (a[0] + vx * t)
                dy = cy - (a[1] + vy * t)
                if dx * dx + dy * dy < pad_sq:
                    return False
        return True

    for r_idx, rd in enumerate(active_roads):
        if not rd["bridge"] or rd["kind"] in ("steps", "pedestrian"):
            continue
        pts = rd["points"]
        if len(pts) < 2:
            continue
        is_major_cable_span = "千厮门" in rd["name"] or "东水门" in rd["name"]
        if not is_major_cable_span:
            acc = 0.0
            next_pier_dist = 14.0
            total_l = sum(math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]) for k in range(len(pts) - 1))
            for k in range(len(pts) - 1):
                a, b = pts[k], pts[k + 1]
                seg_l = math.hypot(b[0] - a[0], b[1] - a[1])
                if seg_l < 1e-3:
                    continue
                while next_pier_dist <= acc + seg_l and next_pier_dist <= total_l - 10.0:
                    frac = (next_pier_dist - acc) / seg_l
                    px = a[0] + (b[0] - a[0]) * frac
                    py = a[1] + (b[1] - a[1]) * frac
                    pz = a[2] + (b[2] - a[2]) * frac
                    gz = sample_heightfield_z(z_grid_vis, half_extent, px, py)
                    if pz - gz >= 4.5 and gz > water_z + 1.5 and pier_clear_of_all_roads(r_idx, px, py):
                        add_octagonal_pier(bm_piers, px, py, gz - 3.0, pz - 1.12, 0.72)
                    next_pier_dist += 34.0
                acc += seg_l

        for is_start in (True, False):
            pt = pts[0] if is_start else pts[-1]
            neighbor = pts[1] if is_start else pts[-2]
            gz = sample_heightfield_z(z_grid_vis, half_extent, pt[0], pt[1])
            if pt[2] - gz <= 3.5:
                continue
            connected = False
            for o_idx, _, _, _, min_x, max_x, min_y, max_y, o_pts in road_footprint_index:
                if o_idx == r_idx:
                    continue
                if pt[0] < min_x - 5.5 or pt[0] > max_x + 5.5 or pt[1] < min_y - 5.5 or pt[1] > max_y + 5.5:
                    continue
                for k in range(len(o_pts) - 1):
                    oa, ob = o_pts[k], o_pts[k + 1]
                    vx, vy = ob[0] - oa[0], ob[1] - oa[1]
                    lsq = vx * vx + vy * vy
                    t = 0.0 if lsq < 1e-6 else max(0.0, min(1.0, ((pt[0] - oa[0]) * vx + (pt[1] - oa[1]) * vy) / lsq))
                    d = math.hypot(pt[0] - (oa[0] + vx * t), pt[1] - (oa[1] + vy * t))
                    if d < 5.5 and abs(pt[2] - (oa[2] + (ob[2] - oa[2]) * t)) < 2.8:
                        connected = True
                        break
                if connected:
                    break
            if not connected:
                append_tunnel_portal(
                    bm_piers,
                    bm_tunnel_dark,
                    bm_col_roads,
                    pt,
                    (neighbor[0] - pt[0], neighbor[1] - pt[1]),
                    float(rd["width"]),
                    gz,
                    road_idx=r_idx,
                    road_index=road_footprint_index,
                )

    mat_concrete_pier = make_pbr_material("Mat_Bridge_PierConcrete", "#78808A", roughness=0.84)
    mat_tunnel_void = make_pbr_material("Mat_Tunnel_DarkVoid", "#0B0E14", roughness=0.95)

    for bm, name, mat, target_col in (
        (bm_surface_roads, "Vis_Roads_Yuzhong", mat_road, col_roads),
        (bm_bridges, "Vis_Bridges_Yuzhong", mat_bridge, col_roads),
        (bm_steps, "Vis_Steps_Yuzhong", mat_steps, col_roads),
        (bm_piers, "Vis_Bridge_Piers", mat_concrete_pier, col_roads),
        (bm_tunnel_dark, "Vis_Tunnel_Portals", mat_tunnel_void, col_roads),
    ):
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        m = bpy.data.meshes.new(name)
        bm.to_mesh(m)
        bm.free()
        m.materials.append(mat)
        o = bpy.data.objects.new(name, m)
        target_col.objects.link(o)

    # 碰撞道路网格已在挤出时逐面校验顶面朝上，严禁再对开放丝带执行 recalc_face_normals 导致桥面法线翻转
    m_col_rd = bpy.data.meshes.new("Col_Roads_Bridges")
    bm_col_roads.to_mesh(m_col_rd)
    bm_col_roads.free()
    o_col_rd = bpy.data.objects.new("Col_Roads_Bridges", m_col_rd)
    o_col_rd.display_type = "WIRE"
    o_col_rd.hide_viewport = True
    col_phys.objects.link(o_col_rd)

    bldg_count = build_buildings_grouped(spec["buildings"], col_bldg, col_phys, bldg_mats, z_grid_vis, half_extent)

    landmark_script_path = Path(__file__).resolve().parent / "sculpt_yuzhong_landmarks.py"
    lm_spec = importlib.util.spec_from_file_location("sculpt_yuzhong_landmarks", str(landmark_script_path))
    lm_mod = importlib.util.module_from_spec(lm_spec)
    lm_spec.loader.exec_module(lm_mod)
    landmark_stats = lm_mod.build_all_hero_landmarks(spec)

    setup_blender_lighting_and_camera(col_stage)
    bpy.context.view_layer.update()

    BLEND_SAVE_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_SAVE_PATH))

    hidden_colliders = [o for o in col_phys.objects if o.hide_viewport]
    for o in hidden_colliders:
        o.hide_viewport = False

    RAW_GLB_OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    valid_gltf_props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())
    desired_gltf_kwargs = {
        "filepath": str(RAW_GLB_OUT_PATH),
        "export_format": "GLB",
        "use_visible": True,
        "export_yup": True,
        "export_apply": True,
        "export_texcoords": True,
        "export_normals": True,
        "export_attributes": True,
        "export_vertex_color": "MATERIAL",
        "export_materials": "EXPORT",
        "export_cameras": False,
        "export_lights": False,
    }
    safe_gltf_kwargs = {k: v for k, v in desired_gltf_kwargs.items() if k in valid_gltf_props}
    bpy.ops.export_scene.gltf(**safe_gltf_kwargs)

    for o in hidden_colliders:
        o.hide_viewport = True
    bpy.ops.wm.save_mainfile()

    if write_meta:
        PUBLIC_META_PATH.parent.mkdir(parents=True, exist_ok=True)
        with PUBLIC_META_PATH.open("w" if overwrite_meta else "x", encoding="utf-8") as output:
            json.dump(web_meta, output, ensure_ascii=False, indent=2)

    return {
        "blendFile": str(BLEND_SAVE_PATH),
        "rawGlb": str(RAW_GLB_OUT_PATH),
        "glbSizeKb": round(RAW_GLB_OUT_PATH.stat().st_size / 1024, 1),
        "terrainVerts": len(vis_terrain.data.vertices),
        "carvedBridgeTerrainVerts": {"vis": carved_vis_verts, "col": carved_col_verts, "surfaceLoweredVis": lowered_surface_verts},
        "buildingsBuilt": bldg_count,
        "roadsBuilt": len(spec["roads"]),
        "junctionPatches": junction_patch_count,
        "mergeGorePatches": merge_gore_patch_count,
        "curbSkirtChains": len(curb_skirt_chains),
        "citywideCurbSkirtChains": citywide_skirt_chains,
        "citywideCurbSkirtSegs": citywide_skirt_segs,
        "landmarks": landmark_stats,
        "webSpawn": web_meta["spawn"],
    }


if __name__ == "__main__":
    args = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    summary = build_and_export(overwrite_meta="--overwrite-meta" in args)
    print("[blender-yuzhong] Export complete:", json.dumps(summary, ensure_ascii=False))
