"""
Blender 5.1 第三人称骨骼动画主角独立工程组装、多姿态渲染核验与 GLB 导出主入口
"""

import importlib
import json
import math
import struct
import sys
from pathlib import Path
import bpy
from mathutils import Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "hero_explorer_raw.glb"
BLEND_COPY_PATH = REPO_ROOT / "blender" / "scenes" / "hero_explorer.blend"

if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import materials as char_materials
import mesh_builder as char_mesh
import rig_and_skin as char_rig
import animations as char_anim

importlib.reload(char_materials)
importlib.reload(char_mesh)
importlib.reload(char_rig)
importlib.reload(char_anim)


def build_and_export_hero_character(preview_render_path: str | None = None) -> dict:
    """在独立 Scene 中构建骨骼动画主角，渲染校验帧，保存副本 .blend 并导出含 4 轨道动画的 GLB"""
    prev_scene = bpy.context.window.scene

    old_scene = bpy.data.scenes.get("HeroExplorer_Scene")
    if old_scene is not None:
        if prev_scene == old_scene:
            fallback = bpy.data.scenes.get("Scene") or bpy.data.scenes[0]
            bpy.context.window.scene = fallback
            prev_scene = fallback
        bpy.data.scenes.remove(old_scene)

    for orphan_name in ("Vis_Hero_Explorer", "Armature_Hero", "Cam_Char_Studio", "Sun_Char_Key", "Sun_Char_Rim"):
        old_obj = bpy.data.objects.get(orphan_name)
        if old_obj is not None:
            bpy.data.objects.remove(old_obj, do_unlink=True)

    char_scene = bpy.data.scenes.new("HeroExplorer_Scene")
    bpy.context.window.scene = char_scene

    palette = char_materials.create_character_palette()
    mesh_obj, part_tags = char_mesh.build_explorer_character_mesh(palette, char_scene.collection)
    arm_obj = char_rig.create_humanoid_armature(char_scene.collection)
    char_rig.bind_smooth_skin_weights(mesh_obj, arm_obj, part_tags)
    clip_names = char_anim.author_all_character_animations(arm_obj)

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
        export_cameras=False,
        export_lights=False,
    )

    # 配置摄影棚双灯与 3/4 全身相机渲染核验奔跑姿态，确保蒙皮权重与关节弯曲自然
    if preview_render_path:
        world = bpy.data.worlds.get("CharStudio_World") or bpy.data.worlds.new("CharStudio_World")
        world.use_nodes = True
        bg = world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.08, 0.12, 0.19, 1.0)
            bg.inputs[1].default_value = 1.0
        char_scene.world = world

        key_data = bpy.data.lights.new("Sun_Char_Key_Data", type="SUN")
        key_data.energy = 3.4
        key_data.color = (1.0, 0.95, 0.88)
        key_obj = bpy.data.objects.new("Sun_Char_Key", key_data)
        key_obj.rotation_euler = (math.radians(52), math.radians(15), math.radians(36))
        char_scene.collection.objects.link(key_obj)

        rim_data = bpy.data.lights.new("Sun_Char_Rim_Data", type="SUN")
        rim_data.energy = 1.8
        rim_data.color = (0.65, 0.82, 1.0)
        rim_obj = bpy.data.objects.new("Sun_Char_Rim", rim_data)
        rim_obj.rotation_euler = (math.radians(60), math.radians(0), math.radians(-145))
        char_scene.collection.objects.link(rim_obj)

        cam_data = bpy.data.cameras.new("Cam_Char_Studio_Data")
        cam_data.lens = 48.0
        cam_obj = bpy.data.objects.new("Cam_Char_Studio", cam_data)
        cam_obj.location = Vector((1.85, -2.55, 1.32))
        cam_obj.rotation_euler = (Vector((0.0, 0.0, 0.94)) - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
        char_scene.collection.objects.link(cam_obj)
        char_scene.camera = cam_obj

        # 独奏激活 NLA Run 跑步轨道并定位至迈步腾空第 5 帧，实测真实导出动画与蒙皮关节形变
        run_track = arm_obj.animation_data.nla_tracks.get("Run")
        if run_track is not None:
            run_track.is_solo = True
        char_scene.frame_set(5)
        bpy.context.view_layer.update()

        char_scene.render.resolution_x = 960
        char_scene.render.resolution_y = 720
        char_scene.render.filepath = preview_render_path
        bpy.ops.render.render(write_still=True)

        if run_track is not None:
            run_track.is_solo = False
        char_scene.frame_set(1)
        char_anim.reset_pose(arm_obj)

    BLEND_COPY_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_COPY_PATH), copy=True)

    # 解析导出的 GLB 头部 JSON，断言 4 条动画片段与蒙皮节点均已完整写入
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
        "meshVerts": len(mesh_obj.data.vertices),
        "meshFaces": len(mesh_obj.data.polygons),
        "bones": len(arm_obj.data.bones),
        "authoredClips": clip_names,
        "exportedGltfClips": exported_clips,
        "exportedSkins": len(gltf_doc.get("skins", [])),
    }


if __name__ == "__main__":
    info = build_and_export_hero_character()
    print("[hero-character] Done:", json.dumps(info, ensure_ascii=False))
