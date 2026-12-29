"""
Blender 5.1 重庆山城 461 路双色公交车自动化建模脚本
同步产出：
- 主角可驾驶高精度公交车（cq_mountain_bus_raw.glb，含可开合前后乘客门 Door_L/Door_R、橙色 LED 路牌、双透镜大灯与 4 轮）
- AI 车流合批轻量公交车（ai_cq_bus_raw.glb，严格以路面 Z=0 为底、输出 4 个单材质网格供 InstancedMesh 合批）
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
RAW_HERO_BUS_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_mountain_bus_raw.glb"
RAW_AI_BUS_PATH = REPO_ROOT / "blender" / "raw-exports" / "ai_cq_bus_raw.glb"

HINGE_LEFT_BLENDER = (1.22, -3.72, 0.45)
HINGE_RIGHT_BLENDER = (-1.22, -3.72, 0.45)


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


def _build_bus_wheel_mesh(name: str, mats: dict[str, bpy.types.Material], radius: float = 0.50) -> bpy.types.Mesh:
    bm = bmesh.new()
    # 0=tire, 1=rim
    width = 0.30
    res_tire = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=20,
        radius1=radius,
        radius2=radius,
        depth=width,
    )
    bmesh.ops.transform(
        bm,
        matrix=Matrix.Rotation(math.pi * 0.5, 4, "Y"),
        verts=res_tire["verts"],
    )
    tire_set = set(res_tire["verts"])
    for f in bm.faces:
        if all(v in tire_set for v in f.verts):
            f.material_index = 0
            f.smooth = True

    res_rim = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=16,
        radius1=radius * 0.62,
        radius2=radius * 0.62,
        depth=width + 0.02,
    )
    bmesh.ops.transform(
        bm,
        matrix=Matrix.Rotation(math.pi * 0.5, 4, "Y"),
        verts=res_rim["verts"],
    )
    rim_set = set(res_rim["verts"])
    for f in bm.faces:
        if all(v in rim_set for v in f.verts):
            f.material_index = 1
            f.smooth = True

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    me.materials.append(mats["tire"])
    me.materials.append(mats["rim"])
    return me


def _build_door_object(
    sc: bpy.types.Scene,
    name: str,
    hinge: tuple[float, float, float],
    is_left: bool,
    mats: list[bpy.types.Material],
) -> bpy.types.Object:
    bm = bmesh.new()
    # 局部空间下铰链在 (0,0,0)，门叶向车尾 +Y 延伸 0.92m
    sign = 1.0 if is_left else -1.0
    _add_box(bm, (sign * 0.015, 0.46, 0.0), (0.06, 0.88, 1.92), 1, bevel=0.015)
    _add_box(bm, (sign * 0.032, 0.46, 0.24), (0.04, 0.72, 1.18), 3)
    _add_box(bm, (sign * 0.032, 0.46, -0.58), (0.045, 0.86, 0.26), 2)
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


def build_and_export_cq_mountain_bus() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    for sname in ("CQBus_Hero_Scene", "CQBus_AI_Scene"):
        old = bpy.data.scenes.get(sname)
        if old is not None:
            if prev_scene == old:
                prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
                if bpy.context.window:
                    bpy.context.window.scene = prev_scene
            bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQBus_Hero_Scene")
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
        "AI_Bus_Body",
        "AI_Bus_Glass",
        "AI_Bus_Stripe",
        "AI_Bus_Headlights",
        "AI_Bus_Taillights",
        "AI_Bus_Wheel",
    ):
        stale = bpy.data.objects.get(stale_name)
        if stale is not None:
            bpy.data.objects.remove(stale, do_unlink=True)

    # 材质表: 0=pearl_white, 1=cq_blue, 2=amber_stripe, 3=glass, 4=dark_trim, 5=led_route, 6=cabin_glow
    mats_dict = {
        "white": _make_pbr_mat("Mat_Bus_PearlWhite", (0.91, 0.93, 0.95, 1.0), 0.26, 0.24),
        "blue": _make_pbr_mat("Mat_Bus_CQBlue", (0.08, 0.34, 0.64, 1.0), 0.28, 0.32),
        "amber": _make_pbr_mat("Mat_Bus_AmberStripe", (0.92, 0.52, 0.06, 1.0), 0.30, 0.22),
        "glass": _make_pbr_mat("Mat_Bus_Glass", (0.04, 0.07, 0.11, 1.0), 0.08, 0.55),
        "trim": _make_pbr_mat("Mat_Bus_DarkTrim", (0.07, 0.08, 0.10, 1.0), 0.62, 0.18),
        "led": _make_pbr_mat(
            "Mat_Bus_LedDisplay",
            (1.0, 0.62, 0.12, 1.0),
            0.2,
            0.05,
            emission=(1.0, 0.56, 0.08, 1.0),
            emission_strength=2.4,
        ),
        "cabin": _make_pbr_mat(
            "Mat_Bus_CabinGlow",
            (0.95, 0.92, 0.82, 1.0),
            0.3,
            0.05,
            emission=(0.98, 0.90, 0.72, 1.0),
            emission_strength=0.95,
        ),
        "headlamp": _make_pbr_mat(
            "Mat_Bus_Headlamp",
            (1.0, 0.98, 0.92, 1.0),
            0.12,
            0.1,
            emission=(1.0, 0.96, 0.85, 1.0),
            emission_strength=2.2,
        ),
        "taillamp": _make_pbr_mat(
            "Mat_Bus_Taillamp",
            (0.92, 0.12, 0.12, 1.0),
            0.16,
            0.1,
            emission=(1.0, 0.14, 0.12, 1.0),
            emission_strength=1.9,
        ),
        "tire": _make_pbr_mat("Mat_Bus_Tire", (0.05, 0.055, 0.062, 1.0), 0.72, 0.08),
        "rim": _make_pbr_mat("Mat_Bus_Rim", (0.72, 0.75, 0.78, 1.0), 0.28, 0.82),
    }
    body_mats = [
        mats_dict["white"],
        mats_dict["blue"],
        mats_dict["amber"],
        mats_dict["glass"],
        mats_dict["trim"],
        mats_dict["led"],
        mats_dict["cabin"],
    ]

    bm = bmesh.new()
    # 主体下裙围（山城蓝，底部 z=-0.52 避让四轮轮拱）与上车厢（珍珠白）
    _add_box(bm, (0.0, 0.0, -0.04), (2.42, 9.48, 0.96), 1, bevel=0.11)
    _add_box(bm, (0.0, 0.0, 1.18), (2.40, 9.42, 1.54), 0, bevel=0.12)
    # 经典重庆公交山城暖橙贯穿腰线与前后防撞黑杠
    _add_box(bm, (0.0, 0.0, 0.44), (2.46, 9.46, 0.18), 2, bevel=0.02)
    _add_box(bm, (0.0, -4.74, -0.30), (2.36, 0.20, 0.34), 4, bevel=0.05)
    _add_box(bm, (0.0, 4.74, -0.30), (2.36, 0.20, 0.34), 4, bevel=0.05)

    # 前后黑色轮眉拱罩
    for sx in (-1.22, 1.22):
        for ay in (-2.85, 2.85):
            _add_box(bm, (sx, ay, -0.34), (0.08, 1.24, 0.56), 4, bevel=0.03)

    # 环绕全景大面积观光窗带与内透车厢亮光核心
    _add_box(bm, (0.0, 0.18, 1.16), (2.45, 7.65, 1.08), 3)
    _add_box(bm, (0.0, 0.18, 1.16), (2.16, 7.25, 0.92), 6)
    # 车窗立柱分格
    for sx in (-1.23, 1.23):
        for py in (-2.4, -0.9, 0.6, 2.1, 3.6):
            _add_box(bm, (sx, py, 1.16), (0.07, 0.12, 1.12), 4)

    # 巨幅前挡风玻璃、后风挡与标志性发光橙色「461 路」LED 电子路牌
    _add_box(bm, (0.0, -4.68, 1.06), (2.22, 0.16, 1.32), 3, rot_euler=(0.06, 0.0, 0.0))
    _add_box(bm, (0.0, -4.75, 1.66), (1.56, 0.08, 0.26), 5)
    _add_box(bm, (0.0, 4.70, 1.28), (2.06, 0.14, 0.88), 3)
    _add_box(bm, (0.0, 4.74, 0.58), (1.10, 0.08, 0.22), 5)

    # 车顶流线空调与新能源电池包整流罩
    _add_box(bm, (0.0, -0.6, 2.10), (1.76, 5.4, 0.34), 0, bevel=0.10)
    _add_box(bm, (0.0, -0.6, 2.10), (1.82, 4.6, 0.14), 1, bevel=0.03)
    # 兔耳式公交外后视镜
    for sx in (-1.36, 1.36):
        _add_box(bm, (sx, -4.62, 1.38), (0.14, 0.12, 0.42), 4, bevel=0.02)
        _add_box(bm, (sx * 0.93, -4.55, 1.56), (0.28, 0.08, 0.06), 4)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    chassis_me = bpy.data.meshes.new("Chassis_Body_Mesh")
    bm.to_mesh(chassis_me)
    bm.free()
    for m in body_mats:
        chassis_me.materials.append(m)
    chassis_obj = bpy.data.objects.new("Chassis_Body", chassis_me)
    sc.collection.objects.link(chassis_obj)

    # 可开合前部双侧车门
    _build_door_object(sc, "Door_L", HINGE_LEFT_BLENDER, True, body_mats)
    _build_door_object(sc, "Door_R", HINGE_RIGHT_BLENDER, False, body_mats)

    # 独立前大灯与贯穿尾灯组
    bm_head = bmesh.new()
    for sx in (-0.92, 0.92):
        _add_box(bm_head, (sx, -4.77, -0.06), (0.38, 0.10, 0.18), 0, bevel=0.02)
    bmesh.ops.recalc_face_normals(bm_head, faces=bm_head.faces)
    head_me = bpy.data.meshes.new("Lamp_Headlights_Mesh")
    bm_head.to_mesh(head_me)
    bm_head.free()
    head_me.materials.append(mats_dict["headlamp"])
    sc.collection.objects.link(bpy.data.objects.new("Lamp_Headlights", head_me))

    bm_tail = bmesh.new()
    for sx in (-0.98, 0.98):
        _add_box(bm_tail, (sx, 4.77, 0.12), (0.24, 0.10, 0.56), 0, bevel=0.02)
    _add_box(bm_tail, (0.0, 4.76, 1.82), (0.78, 0.08, 0.10), 0)
    bmesh.ops.recalc_face_normals(bm_tail, faces=bm_tail.faces)
    tail_me = bpy.data.meshes.new("Lamp_Brakelights_Mesh")
    bm_tail.to_mesh(tail_me)
    bm_tail.free()
    tail_me.materials.append(mats_dict["taillamp"])
    sc.collection.objects.link(bpy.data.objects.new("Lamp_Brakelights", tail_me))

    wheel_l_me = _build_bus_wheel_mesh("Wheel_Unit_L_Mesh", mats_dict, 0.50)
    wheel_r_me = wheel_l_me.copy()
    wheel_r_me.name = "Wheel_Unit_R_Mesh"
    sc.collection.objects.link(bpy.data.objects.new("Wheel_Unit_L", wheel_l_me))
    sc.collection.objects.link(bpy.data.objects.new("Wheel_Unit_R", wheel_r_me))

    bpy.context.view_layer.update()
    RAW_HERO_BUS_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_HERO_BUS_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=False,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
    )

    # 同步导出轻量单材质四件套 AI 公交资产（轮胎底面严格落地 Z=0，供 CityTrafficSystem 合批）
    sc_ai = bpy.data.scenes.new("CQBus_AI_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc_ai

    def make_ai_part(name: str, builder) -> bpy.types.Object:
        bm_p = bmesh.new()
        builder(bm_p)
        bmesh.ops.recalc_face_normals(bm_p, faces=bm_p.faces)
        me_p = bpy.data.meshes.new(f"{name}_Mesh")
        bm_p.to_mesh(me_p)
        bm_p.free()
        obj_p = bpy.data.objects.new(name, me_p)
        sc_ai.collection.objects.link(obj_p)
        return obj_p

    # Z 基准 +1.00m 使轮胎底面精确接触路面 Z=0
    z_off = 1.00
    make_ai_part("AI_Bus_Body", lambda b: (
        _add_box(b, (0.0, 0.0, -0.04 + z_off), (2.42, 9.48, 0.96), 0, bevel=0.10),
        _add_box(b, (0.0, 0.0, 1.18 + z_off), (2.40, 9.42, 1.54), 0, bevel=0.10),
        _add_box(b, (0.0, -0.6, 2.10 + z_off), (1.76, 5.4, 0.34), 0, bevel=0.08),
    ))
    make_ai_part("AI_Bus_Glass", lambda b: (
        _add_box(b, (0.0, 0.18, 1.16 + z_off), (2.45, 7.65, 1.08), 0),
        _add_box(b, (0.0, -4.68, 1.06 + z_off), (2.22, 0.16, 1.32), 0),
        _add_box(b, (0.0, 4.70, 1.28 + z_off), (2.06, 0.14, 0.88), 0),
    ))
    make_ai_part("AI_Bus_Stripe", lambda b: (
        _add_box(b, (0.0, 0.0, 0.44 + z_off), (2.46, 9.46, 0.20), 0),
        _add_box(b, (0.0, -4.76, 1.66 + z_off), (1.56, 0.08, 0.26), 0),
    ))
    make_ai_part("AI_Bus_Headlights", lambda b: (
        _add_box(b, (-0.92, -4.77, -0.06 + z_off), (0.38, 0.10, 0.18), 0),
        _add_box(b, (0.92, -4.77, -0.06 + z_off), (0.38, 0.10, 0.18), 0),
    ))
    make_ai_part("AI_Bus_Taillights", lambda b: (
        _add_box(b, (-0.98, 4.77, 0.12 + z_off), (0.24, 0.10, 0.56), 0),
        _add_box(b, (0.98, 4.77, 0.12 + z_off), (0.24, 0.10, 0.56), 0),
    ))
    ai_wheel_me = _build_bus_wheel_mesh("AI_Bus_Wheel_Mesh", mats_dict, 0.50)
    ai_wheel_me.materials.clear()
    sc_ai.collection.objects.link(bpy.data.objects.new("AI_Bus_Wheel", ai_wheel_me))

    bpy.context.view_layer.update()
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_AI_BUS_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=True,
        export_materials="NONE",
        export_cameras=False,
        export_lights=False,
    )

    def read_nodes(p: Path) -> list[str]:
        raw = p.read_bytes()
        jlen = struct.unpack("<I", raw[12:16])[0]
        doc = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
        return [n.get("name") for n in doc.get("nodes", [])]

    info = {
        "heroGlb": str(RAW_HERO_BUS_PATH),
        "heroKb": round(RAW_HERO_BUS_PATH.stat().st_size / 1024, 1),
        "heroNodes": read_nodes(RAW_HERO_BUS_PATH),
        "aiGlb": str(RAW_AI_BUS_PATH),
        "aiKb": round(RAW_AI_BUS_PATH.stat().st_size / 1024, 1),
        "aiNodes": read_nodes(RAW_AI_BUS_PATH),
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    bpy.data.scenes.remove(sc_ai)
    return info


if __name__ == "__main__":
    print("[cq-mountain-bus]", json.dumps(build_and_export_cq_mountain_bus(), ensure_ascii=False))
