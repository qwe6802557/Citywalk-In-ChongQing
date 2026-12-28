"""
Phase 3 (路线 A) 第三人称高精写实骨骼动画主角精修管线
导入开源 CC0-1.0 都市潮酷探险者模型（14,494 顶点 + 3 套 PBR 纹理 + 真实动捕骨骼），
在 Blender 5.1 中剔除冗余舞蹈轨道、校准 1.73m 真实身高与贴地基准，标准化导出 Idle / Walk / Run / Jump 四态 GLB
"""

import json
import math
import struct
from pathlib import Path
import bpy
from mathutils import Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
SOURCE_GLB = REPO_ROOT / "blender" / "external-assets" / "cc0_urban_girl.glb"
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "hero_explorer_raw.glb"
BLEND_COPY_PATH = REPO_ROOT / "blender" / "scenes" / "hero_explorer.blend"

CLIP_RENAME_MAP = {
    "idle-a": "Idle",
    "walk": "Walk",
    "jog": "Run",
    "jump-2": "Jump",
}


def prepare_and_export_cc0_hero(preview_render_path: str | None = None) -> dict:
    """在独立 Scene 中精修 CC0 主角资产、清理多余动画轨道、缩放纹理并导出标准四态骨骼 GLB"""
    if not SOURCE_GLB.exists():
        raise FileNotFoundError(f"缺少 CC0 主角源资产: {SOURCE_GLB}")

    prev_scene = bpy.context.window.scene
    old_scene = bpy.data.scenes.get("HeroExplorer_CC0_Scene")
    if old_scene is not None:
        if prev_scene == old_scene:
            prev_scene = bpy.data.scenes.get("Scene") or bpy.data.scenes[0]
            bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old_scene)

    sc = bpy.data.scenes.new("HeroExplorer_CC0_Scene")
    bpy.context.window.scene = sc

    before_objs = set(bpy.data.objects)
    before_acts = set(bpy.data.actions)
    bpy.ops.import_scene.gltf(filepath=str(SOURCE_GLB))
    imported_objs = list(set(bpy.data.objects) - before_objs)
    imported_acts = list(set(bpy.data.actions) - before_acts)

    # 移除 glTF 导入时生成的骨骼自定义展示辅助球体（仅保留真实 Armature 与角色蒙皮网格）
    arm_obj = None
    body_meshes: list[bpy.types.Object] = []
    for obj in list(imported_objs):
        if obj.type == "ARMATURE":
            arm_obj = obj
        elif obj.type == "MESH" and obj.parent is not None:
            body_meshes.append(obj)
        else:
            bpy.data.objects.remove(obj, do_unlink=True)

    if arm_obj is None or not body_meshes:
        raise RuntimeError("导入 CC0 主角失败：未找到有效骨架或蒙皮网格")

    arm_obj.name = "Armature_Hero"
    for idx, bm_obj in enumerate(body_meshes):
        bm_obj.name = "Vis_Hero_Explorer" if idx == 0 else f"Vis_Hero_Part_{idx}"

    # 筛选保留并重命名核心四态 NLA 动作轨道（Idle / Walk / Run / Jump），彻底剔除 16 条冗余表情与舞蹈轨
    kept_actions: set[bpy.types.Action] = set()
    if arm_obj.animation_data:
        arm_obj.animation_data.action = None
        for track in list(arm_obj.animation_data.nla_tracks):
            matched_target = None
            for src_key, dst_name in CLIP_RENAME_MAP.items():
                if track.name == src_key or any(s.name.startswith(src_key) for s in track.strips):
                    matched_target = dst_name
                    break
            if matched_target is None:
                arm_obj.animation_data.nla_tracks.remove(track)
                continue

            track.name = matched_target
            track.mute = False
            track.is_solo = False
            for strip in track.strips:
                strip.name = matched_target
                if strip.action is not None:
                    old_same = bpy.data.actions.get(matched_target)
                    if old_same is not None and old_same != strip.action:
                        bpy.data.actions.remove(old_same)
                    strip.action.name = matched_target
                    kept_actions.add(strip.action)

    for act in imported_acts:
        if act not in kept_actions and act.name in bpy.data.actions:
            bpy.data.actions.remove(act)

    # 按 Idle 第 1 帧评估角色真实净身高并精确缩放至 1.74m，同时将鞋底校准至 Z = 0.000m
    idle_track = arm_obj.animation_data.nla_tracks.get("Idle") if arm_obj.animation_data else None
    if idle_track:
        idle_track.is_solo = True
    sc.frame_set(1)
    bpy.context.view_layer.update()

    deps = bpy.context.evaluated_depsgraph_get()
    min_z, max_z = 1e9, -1e9
    for bm_obj in body_meshes:
        eo = bm_obj.evaluated_get(deps)
        me = eo.to_mesh()
        for v in me.vertices:
            wz = (eo.matrix_world @ v.co).z
            min_z = min(min_z, wz)
            max_z = max(max_z, wz)
        eo.to_mesh_clear()

    raw_height = max(0.2, max_z - min_z)
    scale_factor = 1.74 / raw_height
    arm_obj.scale = (scale_factor, scale_factor, scale_factor)
    arm_obj.location = (0.0, 0.0, -min_z * scale_factor)
    bpy.context.view_layer.update()

    if idle_track:
        idle_track.is_solo = False

    # 适度优化内嵌 PBR 纹理分辨率（上限 1024px）以兼顾高质感清晰度与极速网页加载
    for bm_obj in body_meshes:
        for mat in bm_obj.data.materials:
            if not mat or not mat.use_nodes:
                continue
            for node in mat.node_tree.nodes:
                if node.type == "TEX_IMAGE" and node.image is not None:
                    img = node.image
                    w, h = img.size[0], img.size[1]
                    if max(w, h) > 1024:
                        ratio = 1024.0 / max(w, h)
                        img.scale(max(64, int(w * ratio)), max(64, int(h * ratio)))
                        img.pack()

    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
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
        export_image_format="WEBP",
        export_image_quality=85,
        export_cameras=False,
        export_lights=False,
    )

    if preview_render_path:
        world = bpy.data.worlds.get("CharStudio_World") or bpy.data.worlds.new("CharStudio_World")
        world.use_nodes = True
        bg = world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.09, 0.13, 0.20, 1.0)
            bg.inputs[1].default_value = 1.3
        sc.world = world

        sun_data = bpy.data.lights.new("Sun_CC0Hero_Data", type="SUN")
        sun_data.energy = 3.2
        sun_obj = bpy.data.objects.new("Sun_CC0Hero", sun_data)
        sun_obj.rotation_euler = (math.radians(50), math.radians(15), math.radians(34))
        sc.collection.objects.link(sun_obj)

        cam_data = bpy.data.cameras.new("Cam_CC0Hero_Data")
        cam_data.lens = 50.0
        cam_obj = bpy.data.objects.new("Cam_CC0Hero", cam_data)
        cam_obj.location = Vector((1.45, -2.55, 1.25))
        cam_obj.rotation_euler = (Vector((0.0, 0.0, 0.88)) - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
        sc.collection.objects.link(cam_obj)
        sc.camera = cam_obj

        run_track = arm_obj.animation_data.nla_tracks.get("Run") if arm_obj.animation_data else None
        if run_track:
            run_track.is_solo = True
        sc.frame_set(8)
        bpy.context.view_layer.update()

        sc.render.resolution_x = 960
        sc.render.resolution_y = 720
        sc.render.filepath = preview_render_path
        bpy.ops.render.render(write_still=True)

        if run_track:
            run_track.is_solo = False
        sc.frame_set(1)

    BLEND_COPY_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_COPY_PATH), copy=True)

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))
    exported_clips = [a.get("name") for a in gltf_doc.get("animations", [])]

    if prev_scene and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene

    return {
        "blendCopy": str(BLEND_COPY_PATH),
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "rawHeight": round(raw_height, 4),
        "appliedScale": round(scale_factor, 4),
        "exportedClips": exported_clips,
        "exportedSkins": len(gltf_doc.get("skins", [])),
        "verts": sum(len(o.data.vertices) for o in body_meshes),
    }


if __name__ == "__main__":
    info = prepare_and_export_cc0_hero()
    print("[cc0-hero] Done:", json.dumps(info, ensure_ascii=False))
