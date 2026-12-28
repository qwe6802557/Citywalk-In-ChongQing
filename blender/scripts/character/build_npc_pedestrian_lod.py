"""
基于 hero_explorer.blend 烘焙轻量化山城 NPC 近距骨骼蒙皮资产（npc_pedestrian_lod.glb）
保留真实 17 骨骼动捕骨架与 Idle / Walk 双态 NLA 轨道，将网格精简至 ~2600 三角面，
并按主控骨骼权重与头顶高度自动分配 4 组独立 PBR 穿搭材质槽（外套/长裤/肤色/发鞋），
供 Three.js 运行时通过 SkeletonUtils.clone 低开销复用并动态切换 12 套重庆都市穿搭色盘
"""

import json
import math
import struct
from pathlib import Path
import bpy
from mathutils import Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
SOURCE_BLEND = REPO_ROOT / "blender" / "scenes" / "hero_explorer.blend"
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "npc_pedestrian_lod_raw.glb"

JACKET_BONES = {
    "Spine",
    "Chest",
    "LeftUpperArm",
    "LeftLowerArm",
    "RightUpperArm",
    "RightLowerArm",
}
PANTS_BONES = {
    "Hips",
    "LeftUpperLeg",
    "LeftLowerLeg",
    "RightUpperLeg",
    "RightLowerLeg",
}
HAIR_SHOES_BONES = {"LeftFoot", "RightFoot"}
SKIN_BONES = {"Neck", "Head", "LeftHand", "RightHand"}


def _build_override_kwargs(
    sc: bpy.types.Scene,
    active_obj: bpy.types.Object | None = None,
) -> dict:
    kwargs: dict = {"scene": sc, "view_layer": sc.view_layers[0]}
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        kwargs["window"] = win
        kwargs["screen"] = win.screen
        area = next((a for a in win.screen.areas if a.type == "VIEW_3D"), None)
        if area is None and win.screen.areas:
            area = win.screen.areas[0]
        if area is not None:
            kwargs["area"] = area
            region = next((r for r in area.regions if r.type == "WINDOW"), None)
            if region is not None:
                kwargs["region"] = region
    if active_obj is not None:
        kwargs["active_object"] = active_obj
        kwargs["object"] = active_obj
    return kwargs


def _make_pbr_mat(
    name: str,
    rgba: tuple[float, float, float, float],
    roughness: float,
    metallic: float = 0.02,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    nodes.clear()
    out_n = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    mat.node_tree.links.new(bsdf.outputs["BSDF"], out_n.inputs["Surface"])
    return mat


def build_npc_pedestrian_lod(preview_render_path: str | None = None) -> dict:
    """烘焙低面轻量 NPC 骨骼模型并导出 GLB（严格不覆写 hero_explorer.blend）"""
    if not SOURCE_BLEND.exists():
        raise FileNotFoundError(f"未找到主角骨架源文件: {SOURCE_BLEND}")

    bpy.ops.wm.open_mainfile(filepath=str(SOURCE_BLEND))
    sc = bpy.data.scenes.get("HeroExplorer_CC0_Scene") or bpy.data.scenes[0]
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        win.scene = sc

    arm_obj = next((o for o in sc.objects if o.type == "ARMATURE"), None)
    mesh_obj = next((o for o in sc.objects if o.type == "MESH"), None)
    if arm_obj is None or mesh_obj is None:
        raise RuntimeError("hero_explorer.blend 缺少骨骼或角色网格")

    arm_obj.name = "Armature_NPC"
    mesh_obj.name = "Vis_NPC_Pedestrian"

    # 仅保留 Idle 与 Walk 两条高频行人动捕轨，减小资产体积与解码耗时
    if arm_obj.animation_data:
        arm_obj.animation_data.action = None
        for track in list(arm_obj.animation_data.nla_tracks):
            if track.name not in ("Idle", "Walk"):
                arm_obj.animation_data.nla_tracks.remove(track)
            else:
                track.mute = False
                track.is_solo = False

    # 将 Decimate 置顶至 Armature 之前保权重减面（~4800 面兼顾轮廓圆润与 10 人同屏蒙皮流畅）
    decimate = mesh_obj.modifiers.new(name="NPC_Decimate", type="DECIMATE")
    decimate.decimate_type = "COLLAPSE"
    decimate.ratio = 0.26
    decimate.use_collapse_triangulate = True
    with bpy.context.temp_override(**_build_override_kwargs(sc, mesh_obj)):
        bpy.ops.object.modifier_move_to_index(modifier=decimate.name, index=0)
        bpy.ops.object.modifier_apply(modifier=decimate.name)

    # 配置 4 套无外链贴图的可染色 PBR 材质槽（外套/长裤采用高亮度中性底色供运行时色盘染色）
    mat_jacket = _make_pbr_mat("Mat_NPC_Jacket", (0.92, 0.92, 0.92, 1.0), 0.78)
    mat_pants = _make_pbr_mat("Mat_NPC_Pants", (0.86, 0.86, 0.88, 1.0), 0.84)
    mat_skin = _make_pbr_mat("Mat_NPC_Skin", (0.82, 0.61, 0.48, 1.0), 0.62)
    mat_hair_shoes = _make_pbr_mat("Mat_NPC_HairShoes", (0.075, 0.078, 0.092, 1.0), 0.66)

    mesh_data = mesh_obj.data
    mesh_data.materials.clear()
    mesh_data.materials.append(mat_jacket)      # 0
    mesh_data.materials.append(mat_pants)       # 1
    mesh_data.materials.append(mat_skin)        # 2
    mesh_data.materials.append(mat_hair_shoes)  # 3

    vg_names = {g.index: g.name for g in mesh_obj.vertex_groups}
    all_zs = [v.co.z for v in mesh_data.vertices]
    min_local_z = min(all_zs)
    max_local_z = max(all_zs)
    local_h = max(0.1, max_local_z - min_local_z)

    vert_dom_bone: list[str] = []
    for v in mesh_data.vertices:
        best_name = "Spine"
        best_w = -1.0
        for grp in v.groups:
            if grp.weight > best_w:
                best_w = grp.weight
                best_name = vg_names.get(grp.group, "Spine")
        vert_dom_bone.append(best_name)

    for poly in mesh_data.polygons:
        poly.use_smooth = True
        counts: dict[str, int] = {}
        avg_z = 0.0
        avg_y = 0.0
        for vi in poly.vertices:
            bname = vert_dom_bone[vi]
            counts[bname] = counts.get(bname, 0) + 1
            avg_z += mesh_data.vertices[vi].co.z
            avg_y += mesh_data.vertices[vi].co.y
        vlen = max(1, len(poly.vertices))
        avg_z /= vlen
        avg_y /= vlen
        norm_h = (avg_z - min_local_z) / local_h
        dom = max(counts.items(), key=lambda kv: kv[1])[0]

        if dom in HAIR_SHOES_BONES or norm_h < 0.065:
            poly.material_index = 3
        elif dom in PANTS_BONES:
            # 卫衣下摆自然覆盖至身高 44% 处，避免 Hips 权重把外套底缘切灰
            poly.material_index = 0 if norm_h >= 0.445 else 1
        elif dom in JACKET_BONES:
            poly.material_index = 0
        elif dom == "Head":
            # 头顶发冠（>93% 身高）与耳后/披肩长发区域统一深色发丝，避免发梢残留肤色边
            if norm_h >= 0.93 or avg_y > -0.055:
                poly.material_index = 3
            else:
                poly.material_index = 2
        elif dom in SKIN_BONES:
            poly.material_index = 2
        else:
            poly.material_index = 0

    mesh_data.update()
    bpy.context.view_layer.update()

    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with bpy.context.temp_override(**_build_override_kwargs(sc, arm_obj)):
        bpy.ops.export_scene.gltf(
            filepath=str(RAW_GLB_PATH),
            export_format="GLB",
            use_active_scene=True,
            export_yup=True,
            export_apply=False,
            export_animations=True,
            export_animation_mode="NLA_TRACKS",
            export_skins=True,
            export_materials="EXPORT",
            export_cameras=False,
            export_lights=False,
        )

    if preview_render_path:
        # 预览着色模拟都市雾霾蓝外套 + 深炭长裤效果（按节点 type 查找兼容中英文 Blender UI）
        bsdf_j = next((n for n in mat_jacket.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        bsdf_p = next((n for n in mat_pants.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        if bsdf_j:
            bsdf_j.inputs["Base Color"].default_value = (0.22, 0.38, 0.56, 1.0)
        if bsdf_p:
            bsdf_p.inputs["Base Color"].default_value = (0.14, 0.16, 0.20, 1.0)
        walk_track = arm_obj.animation_data.nla_tracks.get("Walk") if arm_obj.animation_data else None
        if walk_track:
            walk_track.is_solo = True
        sc.frame_set(6)
        sc.render.resolution_x = 768
        sc.render.resolution_y = 640
        sc.render.filepath = preview_render_path
        with bpy.context.temp_override(**_build_override_kwargs(sc, arm_obj)):
            bpy.ops.render.render(write_still=True)

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    return {
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "verts": len(mesh_data.vertices),
        "polys": len(mesh_data.polygons),
        "clips": [a.get("name") for a in gltf_doc.get("animations", [])],
        "materials": [m.get("name") for m in gltf_doc.get("materials", [])],
    }


if __name__ == "__main__":
    info = build_npc_pedestrian_lod()
    print("[npc-pedestrian-lod] Done:", json.dumps(info, ensure_ascii=False))
