"""
Blender 5.1 重庆山城硬派 4×4 越野 SUV（cq_offroad_suv_raw.glb）自动化建模脚本
具备高离地间隙、硬派方盒宽体轮眉、钢制防撞前杠、车顶探险行李架四联射灯、外挂全尺寸备胎及独立 A 柱铰链左右可开车门（Door_L / Door_R）
"""

import json
import math
import struct
from pathlib import Path
import bmesh
import bpy
from mathutils import Euler, Matrix


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_offroad_suv_raw.glb"

HINGE_LEFT_BLENDER = (0.96, -0.78, 0.22)
HINGE_RIGHT_BLENDER = (-0.96, -0.78, 0.22)


def _make_pbr_mat(
    name: str,
    rgba: tuple[float, float, float, float],
    roughness: float,
    metallic: float,
    emission: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if emission is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = emission
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def _add_box(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    size: tuple[float, float, float],
    mat_idx: int,
    bevel: float = 0.0,
    rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> None:
    res = bmesh.ops.create_cube(bm, size=1.0)
    verts = res["verts"]
    scale_m = Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m @ scale_m, verts=verts)

    vert_set = set(verts)
    faces = [f for f in bm.faces if all(v in vert_set for v in f.verts)]
    for f in faces:
        f.material_index = mat_idx
        f.smooth = False

    if bevel > 0.0:
        edges = list({e for f in faces for e in f.edges})
        bev = bmesh.ops.bevel(
            bm,
            geom=edges,
            offset=bevel,
            segments=2,
            affect="EDGES",
            clamp_overlap=True,
        )
        for f in bev.get("faces", []):
            f.material_index = mat_idx
            f.smooth = True


def _add_wheel_geom(bm: bmesh.types.BMesh, center: tuple[float, float, float], radius: float, width: float, rot_euler: tuple[float, float, float], tire_idx: int, rim_idx: int) -> None:
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)

    res_t = bmesh.ops.create_cone(
        bm, cap_ends=True, cap_tris=False, segments=22, radius1=radius, radius2=radius, depth=width
    )
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m, verts=res_t["verts"])
    tset = set(res_t["verts"])
    for f in bm.faces:
        if all(v in tset for v in f.verts):
            f.material_index = tire_idx
            f.smooth = True

    res_r = bmesh.ops.create_cone(
        bm, cap_ends=True, cap_tris=False, segments=14, radius1=radius * 0.56, radius2=radius * 0.56, depth=width + 0.025
    )
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m, verts=res_r["verts"])
    rset = set(res_r["verts"])
    for f in bm.faces:
        if all(v in rset for v in f.verts):
            f.material_index = rim_idx
            f.smooth = True


def _build_offroad_door(
    sc: bpy.types.Scene,
    name: str,
    hinge: tuple[float, float, float],
    is_left: bool,
    mats: list[bpy.types.Material],
) -> bpy.types.Object:
    bm = bmesh.new()
    sign = 1.0 if is_left else -1.0
    # 局部空间铰链位于前端 A 柱 (0,0,0)，门体沿 +Y 向后延展 1.08m
    _add_box(bm, (sign * 0.01, 0.54, 0.02), (0.09, 1.04, 0.72), 0, bevel=0.025)
    _add_box(bm, (sign * 0.03, 0.54, -0.26), (0.10, 1.05, 0.16), 1, bevel=0.02)
    # 上窗框与侧窗玻璃
    _add_box(bm, (sign * -0.02, 0.54, 0.62), (0.06, 0.96, 0.54), 2)
    _add_box(bm, (sign * -0.02, 0.04, 0.62), (0.08, 0.08, 0.56), 1)
    _add_box(bm, (sign * -0.02, 1.04, 0.62), (0.08, 0.08, 0.56), 1)
    _add_box(bm, (sign * -0.02, 0.54, 0.91), (0.08, 1.06, 0.07), 0)
    # 粗犷越野外后视镜与拉丝门把手
    _add_box(bm, (sign * 0.16, 0.20, 0.44), (0.18, 0.12, 0.16), 1, bevel=0.025)
    _add_box(bm, (sign * 0.06, 0.86, 0.24), (0.04, 0.18, 0.045), 3)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new(f"{name}_Mesh")
    bm.to_mesh(me)
    bm.free()
    for m in mats:
        me.materials.append(m)
    obj = bpy.data.objects.new(name, me)
    obj.location = hinge
    sc.collection.objects.link(obj)
    return obj


def build_and_export_cq_offroad_suv() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("CQOffroadSUV_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
            bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQOffroadSUV_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    for stale_name in (
        "Chassis_Body",
        "Door_L",
        "Door_R",
        "Lamp_Headlights",
        "Lamp_Brakelights",
        "Wheel_Unit_L",
        "Wheel_Unit_R",
    ):
        stale = bpy.data.objects.get(stale_name)
        if stale is not None:
            bpy.data.objects.remove(stale, do_unlink=True)

    # 材质表: 0=paint_olive_slate, 1=cladding, 2=glass, 3=alloy, 4=amber, 5=tire
    mats_dict = {
        "paint": _make_pbr_mat("Mat_Offroad_OliveSlate", (0.20, 0.27, 0.24, 1.0), 0.28, 0.46),
        "cladding": _make_pbr_mat("Mat_Offroad_Cladding", (0.06, 0.065, 0.072, 1.0), 0.72, 0.14),
        "glass": _make_pbr_mat("Mat_Offroad_Glass", (0.04, 0.06, 0.09, 1.0), 0.08, 0.52),
        "alloy": _make_pbr_mat("Mat_Offroad_Alloy", (0.68, 0.71, 0.75, 1.0), 0.28, 0.85),
        "amber": _make_pbr_mat("Mat_Offroad_Amber", (0.94, 0.56, 0.06, 1.0), 0.34, 0.32),
        "tire": _make_pbr_mat("Mat_Offroad_Tire", (0.045, 0.048, 0.055, 1.0), 0.78, 0.06),
        "headlamp": _make_pbr_mat(
            "Mat_Offroad_Headlamp",
            (1.0, 0.98, 0.90, 1.0),
            0.12,
            0.1,
            emission=(1.0, 0.94, 0.80, 1.0),
            emission_strength=2.6,
        ),
        "taillamp": _make_pbr_mat(
            "Mat_Offroad_Taillamp",
            (0.95, 0.12, 0.14, 1.0),
            0.16,
            0.1,
            emission=(1.0, 0.14, 0.14, 1.0),
            emission_strength=2.1,
        ),
    }
    body_mats = [
        mats_dict["paint"],
        mats_dict["cladding"],
        mats_dict["glass"],
        mats_dict["alloy"],
        mats_dict["amber"],
        mats_dict["tire"],
    ]

    bm = bmesh.new()
    # 高底盘硬派车体（轮心 z=-0.54，车底 z=-0.26 留出硬派越野高离地间隙）
    _add_box(bm, (0.0, 0.02, 0.16), (1.88, 4.46, 0.80), 0, bevel=0.09)
    # 引擎盖筋线与涉水喉
    _add_box(bm, (0.0, -1.48, 0.58), (1.36, 1.32, 0.08), 0, bevel=0.03)
    _add_box(bm, (-0.98, -0.78, 0.84), (0.11, 0.14, 0.64), 1, bevel=0.02, rot_euler=(0.24, 0.0, 0.0))

    # 方正硬派座舱温室（后半段 + 悬浮硬顶 + 前后倾风挡）
    _add_box(bm, (0.0, 0.44, 0.88), (1.76, 2.72, 0.68), 0, bevel=0.07)
    _add_box(bm, (0.0, -0.82, 0.86), (1.66, 0.22, 0.62), 2, rot_euler=(0.26, 0.0, 0.0))
    _add_box(bm, (0.0, 1.08, 0.88), (1.81, 1.34, 0.50), 2)
    _add_box(bm, (0.0, 1.80, 0.88), (1.56, 0.12, 0.50), 2)

    # 钢制越野防撞前杠、蜂窝进气中网、绞盘护架与琥珀双拖车钩
    _add_box(bm, (0.0, -2.26, -0.04), (1.96, 0.26, 0.34), 1, bevel=0.04)
    _add_box(bm, (0.0, -2.28, 0.30), (1.24, 0.14, 0.34), 1, bevel=0.03)
    _add_box(bm, (0.0, -2.35, 0.32), (0.86, 0.08, 0.06), 3)
    _add_box(bm, (0.0, 2.26, -0.02), (1.94, 0.24, 0.32), 1, bevel=0.04)
    for sx in (-0.54, 0.54):
        _add_box(bm, (sx, -2.38, -0.10), (0.10, 0.14, 0.08), 4)
        _add_box(bm, (sx, 2.36, -0.08), (0.10, 0.12, 0.08), 4)

    # 宽体梯形轮眉与重型侧踏杠
    for sx in (-1.01, 1.01):
        _add_box(bm, (sx, 0.02, -0.22), (0.14, 1.86, 0.10), 1, bevel=0.02)
        for ay in (-1.48, 1.42):
            _add_box(bm, (sx, ay, 0.12), (0.16, 1.08, 0.22), 1, bevel=0.03)

    # 车顶探险重型行李架（纵梁 + 横杆）
    for sx in (-0.68, 0.68):
        _add_box(bm, (sx, 0.52, 1.28), (0.07, 2.25, 0.07), 1)
    for ry in (-0.42, 0.22, 0.86, 1.50):
        _add_box(bm, (0.0, ry, 1.30), (1.42, 0.07, 0.05), 1)

    # 尾门外挂全尺寸备胎（硬派越野标志性剪影）
    _add_wheel_geom(bm, (0.0, 2.34, 0.42), 0.44, 0.26, (math.pi * 0.5, 0.0, 0.0), 5, 3)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    chassis_me = bpy.data.meshes.new("Chassis_Body_Mesh")
    bm.to_mesh(chassis_me)
    bm.free()
    for m in body_mats:
        chassis_me.materials.append(m)
    sc.collection.objects.link(bpy.data.objects.new("Chassis_Body", chassis_me))

    # 独立可开车门
    _build_offroad_door(sc, "Door_L", HINGE_LEFT_BLENDER, True, body_mats)
    _build_offroad_door(sc, "Door_R", HINGE_RIGHT_BLENDER, False, body_mats)

    # 经典圆形复古越野前大灯 + 车顶四联探险射灯条
    bm_head = bmesh.new()
    for sx in (-0.74, 0.74):
        _add_box(bm_head, (sx, -2.26, 0.30), (0.28, 0.10, 0.24), 0, bevel=0.06)
    for lx in (-0.48, -0.16, 0.16, 0.48):
        _add_box(bm_head, (lx, -0.52, 1.36), (0.20, 0.12, 0.12), 0, bevel=0.02)
    bmesh.ops.recalc_face_normals(bm_head, faces=bm_head.faces)
    head_me = bpy.data.meshes.new("Lamp_Headlights_Mesh")
    bm_head.to_mesh(head_me)
    bm_head.free()
    head_me.materials.append(mats_dict["headlamp"])
    sc.collection.objects.link(bpy.data.objects.new("Lamp_Headlights", head_me))

    # 竖列式硬派越野尾灯
    bm_tail = bmesh.new()
    for sx in (-0.86, 0.86):
        _add_box(bm_tail, (sx, 2.26, 0.32), (0.16, 0.10, 0.42), 0, bevel=0.02)
    bmesh.ops.recalc_face_normals(bm_tail, faces=bm_tail.faces)
    tail_me = bpy.data.meshes.new("Lamp_Brakelights_Mesh")
    bm_tail.to_mesh(tail_me)
    bm_tail.free()
    tail_me.materials.append(mats_dict["taillamp"])
    sc.collection.objects.link(bpy.data.objects.new("Lamp_Brakelights", tail_me))

    # 0.48m 宽胎深纹全地形车轮
    bm_w = bmesh.new()
    _add_wheel_geom(bm_w, (0.0, 0.0, 0.0), 0.48, 0.32, (0.0, math.pi * 0.5, 0.0), 0, 1)
    bmesh.ops.recalc_face_normals(bm_w, faces=bm_w.faces)
    wheel_l_me = bpy.data.meshes.new("Wheel_Unit_L_Mesh")
    bm_w.to_mesh(wheel_l_me)
    bm_w.free()
    wheel_l_me.materials.append(mats_dict["tire"])
    wheel_l_me.materials.append(mats_dict["alloy"])
    wheel_r_me = wheel_l_me.copy()
    wheel_r_me.name = "Wheel_Unit_R_Mesh"
    sc.collection.objects.link(bpy.data.objects.new("Wheel_Unit_L", wheel_l_me))
    sc.collection.objects.link(bpy.data.objects.new("Wheel_Unit_R", wheel_r_me))

    bpy.context.view_layer.update()
    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_GLB_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=False,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
    )

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    info = {
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "nodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[cq-offroad-suv]", json.dumps(build_and_export_cq_offroad_suv(), ensure_ascii=False))
