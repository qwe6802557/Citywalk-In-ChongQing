"""
基于已精修拆门的 mountain_suv.blend 派生重庆标志性「黄色法拉利」可驾驶出租车（cq_taxi_hero_raw.glb）
保留原厂毫米级 A 柱铰链左右可开车门（Door_L / Door_R）与全车精修内饰，将漆面切换为经典山城明黄金属漆 + 车顶发光翠绿营运顶灯
"""

import json
import struct
from pathlib import Path
import bmesh
import bpy
from mathutils import Matrix


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
SOURCE_BLEND = REPO_ROOT / "blender" / "scenes" / "mountain_suv.blend"
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_taxi_hero_raw.glb"


def _add_taxi_roof_sign(chassis_obj: bpy.types.Object) -> None:
    """在车顶正上方焊装重庆标志性翠绿发光营运顶灯与黑色磁吸底座"""
    mesh = chassis_obj.data

    base_mat = bpy.data.materials.new("Mat_Taxi_SignBase")
    base_mat.use_nodes = True
    bsdf_b = next(n for n in base_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf_b.inputs["Base Color"].default_value = (0.04, 0.05, 0.06, 1.0)
    bsdf_b.inputs["Roughness"].default_value = 0.52
    bsdf_b.inputs["Metallic"].default_value = 0.2

    glow_mat = bpy.data.materials.new("Mat_Taxi_GreenSign")
    glow_mat.use_nodes = True
    bsdf_g = next(n for n in glow_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf_g.inputs["Base Color"].default_value = (0.14, 0.88, 0.56, 1.0)
    bsdf_g.inputs["Roughness"].default_value = 0.22
    bsdf_g.inputs["Metallic"].default_value = 0.08
    bsdf_g.inputs["Emission Color"].default_value = (0.08, 0.92, 0.52, 1.0)
    bsdf_g.inputs["Emission Strength"].default_value = 2.4

    mesh.materials.append(base_mat)
    base_idx = len(mesh.materials) - 1
    mesh.materials.append(glow_mat)
    glow_idx = len(mesh.materials) - 1

    roof_z = max((v.co.z for v in mesh.vertices if abs(v.co.x) < 0.45 and -0.45 < v.co.y < 0.55), default=0.52)

    bm = bmesh.new()
    bm.from_mesh(mesh)

    def add_cube(center, size, mat_idx):
        res = bmesh.ops.create_cube(bm, size=1.0)
        verts = res["verts"]
        mat = Matrix.Translation(center) @ Matrix.Diagonal((size[0], size[1], size[2], 1.0))
        bmesh.ops.transform(bm, matrix=mat, verts=verts)
        vset = set(verts)
        for f in bm.faces:
            if all(v in vset for v in f.verts):
                f.material_index = mat_idx
                f.smooth = False

    add_cube((0.0, 0.02, roof_z + 0.02), (0.58, 0.24, 0.045), base_idx)
    add_cube((0.0, 0.02, roof_z + 0.105), (0.52, 0.18, 0.135), glow_idx)

    bm.to_mesh(mesh)
    bm.free()
    mesh.update()


def build_and_export_cq_taxi_hero() -> dict:
    if not SOURCE_BLEND.exists():
        raise FileNotFoundError(f"未找到主角超跑源文件: {SOURCE_BLEND}")

    bpy.ops.wm.open_mainfile(filepath=str(SOURCE_BLEND))
    sc = bpy.data.scenes.get("HeroVehicle_Khronos_Scene") or bpy.data.scenes[0]
    if bpy.context.window:
        bpy.context.window.scene = sc

    chassis_obj = sc.objects.get("Chassis_Body")
    door_l = sc.objects.get("Door_L")
    door_r = sc.objects.get("Door_R")
    if not chassis_obj or not door_l or not door_r:
        raise RuntimeError("mountain_suv.blend 缺少 Chassis_Body / Door_L / Door_R")

    # 重绘车漆为标志性重庆「黄色法拉利」涂装（主明黄金属漆 + 副翠绿运动饰漆）
    for mat in bpy.data.materials:
        if not mat or not mat.use_nodes:
            continue
        bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        if not bsdf:
            continue
        if mat.name.startswith("Paint 1"):
            bsdf.inputs["Base Color"].default_value = (0.96, 0.66, 0.02, 1.0)
            bsdf.inputs["Metallic"].default_value = 0.42
            bsdf.inputs["Roughness"].default_value = 0.20
            if "Coat Weight" in bsdf.inputs:
                bsdf.inputs["Coat Weight"].default_value = 0.85
        elif mat.name.startswith("Paint 2"):
            bsdf.inputs["Base Color"].default_value = (0.04, 0.46, 0.30, 1.0)
            bsdf.inputs["Metallic"].default_value = 0.35
            bsdf.inputs["Roughness"].default_value = 0.24

    _add_taxi_roof_sign(chassis_obj)

    door_l.rotation_euler = (0.0, 0.0, 0.0)
    door_r.rotation_euler = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()

    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    override_kwargs = {"scene": sc, "view_layer": sc.view_layers[0], "active_object": chassis_obj, "object": chassis_obj}
    win = bpy.context.window or (bpy.context.window_manager.windows[0] if bpy.context.window_manager.windows else None)
    if win is not None:
        override_kwargs["window"] = win
        override_kwargs["screen"] = win.screen
        area = next((a for a in win.screen.areas if a.type == "VIEW_3D"), None) or (win.screen.areas[0] if win.screen.areas else None)
        if area is not None:
            override_kwargs["area"] = area
            region = next((r for r in area.regions if r.type == "WINDOW"), None)
            if region is not None:
                override_kwargs["region"] = region
    with bpy.context.temp_override(**override_kwargs):
        bpy.ops.export_scene.gltf(
            filepath=str(RAW_GLB_PATH),
            export_format="GLB",
            use_active_scene=True,
            export_yup=True,
            export_apply=False,
            export_materials="EXPORT",
            export_image_format="JPEG",
            export_image_quality=82,
            export_cameras=False,
            export_lights=False,
        )

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    return {
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "nodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
    }


if __name__ == "__main__":
    print("[cq-taxi-hero]", json.dumps(build_and_export_cq_taxi_hero(), ensure_ascii=False))
