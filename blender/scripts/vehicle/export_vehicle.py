"""
Blender 5.1 山城全地形越野 SUV 独立工程组装、暮色聚光灯影棚渲染核验与 GLB 导出主入口
"""

import importlib
import json
import math
import struct
import sys
from pathlib import Path
import bmesh
import bpy
from mathutils import Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "mountain_suv_raw.glb"
BLEND_COPY_PATH = REPO_ROOT / "blender" / "scenes" / "mountain_suv.blend"

if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import materials as veh_materials
import chassis_builder as veh_chassis
import wheel_builder as veh_wheels

importlib.reload(veh_materials)
importlib.reload(veh_chassis)
importlib.reload(veh_wheels)


def build_and_export_mountain_suv(preview_render_path: str | None = None) -> dict:
    """在独立 Scene 中构建山城越野 SUV，导出原点干净的组件化 GLB，并渲染带真实车头聚光灯的夜景预览图"""
    prev_scene = bpy.context.window.scene

    old_scene = bpy.data.scenes.get("MountainSUV_Scene")
    if old_scene is not None:
        if prev_scene == old_scene:
            fallback = bpy.data.scenes.get("Scene") or bpy.data.scenes[0]
            bpy.context.window.scene = fallback
            prev_scene = fallback
        bpy.data.scenes.remove(old_scene)

    managed_names = (
        "Chassis_Body",
        "Lamp_Headlights",
        "Lamp_Brakelights",
        "Wheel_Unit_L",
        "Wheel_Unit_R",
        "Preview_Tarmac",
        "Cam_SUV_Studio",
        "Sun_SUV_Rim",
        "Area_SUV_Key",
        "Spot_Head_L",
        "Spot_Head_R",
    )
    for name in managed_names:
        old_obj = bpy.data.objects.get(name)
        if old_obj is not None:
            bpy.data.objects.remove(old_obj, do_unlink=True)

    suv_scene = bpy.data.scenes.new("MountainSUV_Scene")
    bpy.context.window.scene = suv_scene

    mats = veh_materials.create_vehicle_materials()
    chassis_parts = veh_chassis.build_suv_chassis_and_lamps(mats, suv_scene.collection)
    wheel_units = veh_wheels.build_suv_wheel_units(mats, suv_scene.collection)

    # 先导出纯净的运行时组件化 GLB（车轮保持局部原点 (0,0,0) 便于 Three.js 悬挂枢轴直接挂载）
    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_GLB_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=True,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
    )

    # 布置装配态四轮实例、沥青路面与真实车头双聚光灯，渲染山城暮色光影实车预览图并保存独立 .blend
    temp_objs: list[bpy.types.Object] = []
    wheel_mounts = [
        ("Preview_Wheel_FL", wheel_units["left"].data, (0.92, -1.42, -0.30), math.radians(-16)),
        ("Preview_Wheel_FR", wheel_units["right"].data, (-0.92, -1.42, -0.30), math.radians(-16)),
        ("Preview_Wheel_RL", wheel_units["left"].data, (0.92, 1.38, -0.30), 0.0),
        ("Preview_Wheel_RR", wheel_units["right"].data, (-0.92, 1.38, -0.30), 0.0),
    ]
    wheel_units["left"].hide_render = True
    wheel_units["right"].hide_render = True

    for w_name, w_mesh, w_loc, steer_z in wheel_mounts:
        inst = bpy.data.objects.new(w_name, w_mesh)
        inst.location = w_loc
        inst.rotation_euler = (0.0, 0.0, steer_z)
        suv_scene.collection.objects.link(inst)
        temp_objs.append(inst)

    if preview_render_path:
        world = bpy.data.worlds.get("SUVStudio_World") or bpy.data.worlds.new("SUVStudio_World")
        world.use_nodes = True
        bg = world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.045, 0.075, 0.135, 1.0)
            bg.inputs[1].default_value = 1.15
        suv_scene.world = world

        bm_floor = bmesh.new()
        bmesh.ops.create_grid(bm_floor, x_segments=2, y_segments=2, size=18.0)
        floor_mesh = bpy.data.meshes.new("Preview_Tarmac_Mesh")
        bm_floor.to_mesh(floor_mesh)
        bm_floor.free()
        floor_mesh.materials.append(mats["cladding"])
        floor_obj = bpy.data.objects.new("Preview_Tarmac", floor_mesh)
        floor_obj.location = (0.0, -2.5, -0.72)
        suv_scene.collection.objects.link(floor_obj)
        temp_objs.append(floor_obj)

        key_data = bpy.data.lights.new("Area_SUV_Key_Data", type="SUN")
        key_data.energy = 2.6
        key_data.color = (0.95, 0.88, 0.80)
        key_obj = bpy.data.objects.new("Area_SUV_Key", key_data)
        key_obj.rotation_euler = (math.radians(54), math.radians(10), math.radians(42))
        suv_scene.collection.objects.link(key_obj)

        rim_data = bpy.data.lights.new("Sun_SUV_Rim_Data", type="SUN")
        rim_data.energy = 2.1
        rim_data.color = (0.55, 0.76, 1.0)
        rim_obj = bpy.data.objects.new("Sun_SUV_Rim", rim_data)
        rim_obj.rotation_euler = (math.radians(64), 0.0, math.radians(-138))
        suv_scene.collection.objects.link(rim_obj)

        for s_name, sx in (("Spot_Head_L", 0.69), ("Spot_Head_R", -0.69)):
            sp_data = bpy.data.lights.new(f"{s_name}_Data", type="SPOT")
            sp_data.energy = 1600.0
            sp_data.color = (1.0, 0.96, 0.86)
            sp_data.spot_size = math.radians(46)
            sp_data.spot_blend = 0.45
            sp_obj = bpy.data.objects.new(s_name, sp_data)
            sp_obj.location = Vector((sx, -2.20, 0.29))
            sp_obj.rotation_euler = (Vector((sx * 0.9, -9.5, -0.72)) - sp_obj.location).to_track_quat("-Z", "Y").to_euler()
            suv_scene.collection.objects.link(sp_obj)

        cam_data = bpy.data.cameras.new("Cam_SUV_Studio_Data")
        cam_data.lens = 42.0
        cam_obj = bpy.data.objects.new("Cam_SUV_Studio", cam_data)
        cam_obj.location = Vector((3.45, -4.45, 1.38))
        cam_obj.rotation_euler = (Vector((-0.15, -0.25, 0.22)) - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
        suv_scene.collection.objects.link(cam_obj)
        suv_scene.camera = cam_obj

        suv_scene.render.resolution_x = 1080
        suv_scene.render.resolution_y = 680
        suv_scene.render.filepath = preview_render_path
        bpy.ops.render.render(write_still=True)

    BLEND_COPY_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_COPY_PATH), copy=True)

    for obj in temp_objs:
        bpy.data.objects.remove(obj, do_unlink=True)
    wheel_units["left"].hide_render = False
    wheel_units["right"].hide_render = False

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))
    node_names = [n.get("name") for n in gltf_doc.get("nodes", [])]

    if prev_scene and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
        bpy.ops.wm.save_mainfile()

    return {
        "blendCopy": str(BLEND_COPY_PATH),
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "exportedNodes": node_names,
        "chassisVerts": len(chassis_parts["chassis"].data.vertices),
        "chassisFaces": len(chassis_parts["chassis"].data.polygons),
        "wheelVertsEach": len(wheel_units["left"].data.vertices),
    }


if __name__ == "__main__":
    res = build_and_export_mountain_suv()
    print("[mountain-suv] Done:", json.dumps(res, ensure_ascii=False))
