"""
基于已精修的 mountain_suv.blend 实施原厂接缝级实车拆门脚本
利用 Chassis_Body 内部保留的独立拓扑连通岛，分离左右车门外蒙皮、侧窗玻璃与外后视镜为独立对象 Door_L / Door_R，
将局部旋转轴心精确锚定至前端 A 柱铰链，保留原厂门框门槛与座舱双座椅，并导出带可动双门的原始 GLB
"""

import json
import math
import struct
from collections import deque
from pathlib import Path
import bpy
import bmesh
from mathutils import Matrix, Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
BLEND_PATH = REPO_ROOT / "blender" / "scenes" / "mountain_suv.blend"
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "mountain_suv_raw.glb"

HINGE_LEFT_BLENDER = Vector((0.915, -0.885, -0.180))
HINGE_RIGHT_BLENDER = Vector((-0.915, -0.885, -0.180))

# 保持留在车身本体的门框、门槛、座椅与底盘材质前缀
KEEP_ON_CHASSIS_MAT_PREFIXES = (
    "Panel Sides",
    "Interior 2",
    "Interior 3",
    "Dashboard",
    "Mechanical",
    "License",
)

DOOR_CANDIDATE_MAT_PREFIXES = (
    "Paint 1 Carmine",
    "Paint 2 Carmine",
    "Glass",
    "Mirror",
    "Interior 1",
    "Material_2",
)


def _classify_door_island(
    mn: Vector,
    mx: Vector,
    mat_names: set[str],
) -> str | None:
    """判断单个拓扑连通岛是否归属左车门（+X）或右车门（-X）总成"""
    if any(m.startswith(KEEP_ON_CHASSIS_MAT_PREFIXES) for m in mat_names):
        return None
    if not any(m.startswith(DOOR_CANDIDATE_MAT_PREFIXES) for m in mat_names):
        return None

    # 排除跨中心对称件、前后轮眉及底边护裙
    if mn.x < 0.0 and mx.x > 0.0:
        return None
    if mx.z < -0.59:
        return None
    if mn.y < -0.98 or mx.y > 0.78:
        return None

    is_left = mn.x >= 0.66
    is_right = mx.x <= -0.66
    if not is_left and not is_right:
        return None

    side = "L" if is_left else "R"
    abs_min_x = mn.x if is_left else -mx.x
    abs_max_x = mx.x if is_left else -mn.x

    # 仅捕获紧贴门窗下缘的水平压条（Material_2，避免带走 A/B 柱窗框）
    if any(m.startswith("Material_2") for m in mat_names):
        if (
            abs_min_x >= 0.83
            and abs_max_x <= 0.90
            and mn.y >= -0.78
            and mx.y <= 0.64
            and mn.z >= 0.14
            and mx.z <= 0.25
        ):
            return side
        return None

    # 门侧窗玻璃（位于门体正上方 y ∈ [-0.78, 0.62], z ∈ [0.14, 0.40]）
    if any(m.startswith("Glass") for m in mat_names):
        if mn.y >= -0.78 and mx.y <= 0.62 and mn.z >= 0.14 and mx.z <= 0.41:
            return side
        return None

    # 外后视镜与镜壳组件（附着于车门前上缘 y ∈ [-0.56, -0.17], z ∈ [0.12, 0.30]）
    if any(m.startswith("Mirror") for m in mat_names):
        if mn.y >= -0.56 and mx.y <= -0.17 and mn.z >= 0.12 and mx.z <= 0.30:
            return side
        return None

    # 车门后侧内饰衬片
    if any(m.startswith("Interior 1") for m in mat_names):
        if abs_min_x >= 0.76 and mn.y >= -0.92 and mx.y <= 0.74 and mn.z >= -0.56 and mx.z <= 0.24:
            return side
        return None

    # 车门主外蒙皮与后视镜烤漆壳体（排除前端翼子板与后侧围板）
    if abs_max_x >= 0.85 and mn.y >= -0.95 and mx.y <= 0.76 and mn.z >= -0.59 and mx.z <= 0.30:
        return side

    return None


def _build_mesh_object_from_faces(
    scene: bpy.types.Scene,
    source_obj: bpy.types.Object,
    face_indices: set[int],
    target_name: str,
    hinge_world: Vector,
) -> bpy.types.Object:
    """从源车身网格精确提取指定面集，并将局部原点迁移至 A 柱铰链轴心"""
    src_mesh = source_obj.data
    new_mesh = src_mesh.copy()
    new_mesh.name = f"{target_name}_Mesh"

    bm = bmesh.new()
    bm.from_mesh(new_mesh)
    bm.faces.ensure_lookup_table()
    to_delete = [f for f in bm.faces if f.index not in face_indices]
    if to_delete:
        bmesh.ops.delete(bm, geom=to_delete, context="FACES")

    loose_verts = [v for v in bm.verts if not v.link_faces]
    if loose_verts:
        bmesh.ops.delete(bm, geom=loose_verts, context="VERTS")

    bmesh.ops.translate(bm, verts=bm.verts, vec=-hinge_world)
    bm.to_mesh(new_mesh)
    bm.free()
    new_mesh.update()

    door_obj = bpy.data.objects.new(target_name, new_mesh)
    door_obj.location = hinge_world.copy()
    scene.collection.objects.link(door_obj)
    return door_obj


def _add_door_inner_backing(
    door_obj: bpy.types.Object,
    is_left: bool,
) -> None:
    """在分离后的车门内侧补齐一层暗色门板内衬，避免开门 56° 时从车后看透单面门皮"""
    mesh = door_obj.data
    dark_mat = bpy.data.materials.get("Mat_Door_InnerTrim")
    if dark_mat is None:
        dark_mat = bpy.data.materials.new("Mat_Door_InnerTrim")
    dark_mat.use_nodes = True
    bsdf = next((n for n in dark_mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (0.038, 0.041, 0.048, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.68
        bsdf.inputs["Metallic"].default_value = 0.08

    if dark_mat.name not in [m.name for m in mesh.materials if m]:
        mesh.materials.append(dark_mat)
    mat_idx = [m.name if m else "" for m in mesh.materials].index(dark_mat.name)

    bm = bmesh.new()
    bm.from_mesh(mesh)

    # 在门板局部空间内收布置薄型深炭内衬，严格避开跑车后下翼子板弧线防止外露
    inner_x = -0.025 if is_left else 0.025
    thick = 0.024
    x0 = inner_x - (thick if is_left else 0.0)
    x1 = inner_x + (0.0 if is_left else thick)
    y0, y1 = 0.16, 1.24
    z0, z1 = -0.22, 0.26

    res = bmesh.ops.create_cube(bm, size=1.0)
    verts = res["verts"]
    scale_mat = Matrix.Diagonal((abs(x1 - x0), y1 - y0, z1 - z0, 1.0))
    trans_mat = Matrix.Translation(((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5))
    bmesh.ops.transform(bm, matrix=trans_mat @ scale_mat, verts=verts)

    vert_set = set(verts)
    for f in bm.faces:
        if all(v in vert_set for v in f.verts):
            f.material_index = mat_idx

    bm.to_mesh(mesh)
    bm.free()
    mesh.update()


def _build_override_kwargs(
    sc: bpy.types.Scene,
    active_obj: bpy.types.Object | None = None,
) -> dict:
    """构造兼容 Blender 5.3 MCP 异步上下文的 temp_override 参数"""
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


def split_hero_car_doors(
    preview_render_path: str | None = None,
    save_blend: bool = True,
) -> dict:
    """执行山城超跑实车拆门、导出带 Door_L / Door_R 节点的原始 GLB 并可选渲染开门校验图"""
    if not BLEND_PATH.exists():
        raise FileNotFoundError(f"未找到主角超跑源文件: {BLEND_PATH}")

    bpy.ops.wm.open_mainfile(filepath=str(BLEND_PATH))
    sc = bpy.data.scenes.get("HeroVehicle_Khronos_Scene") or bpy.data.scenes[0]
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        win.scene = sc

    # 若历史已存在拆门节点则避免重复切分
    chassis_obj = sc.objects.get("Chassis_Body")
    if chassis_obj is None:
        raise RuntimeError("HeroVehicle_Khronos_Scene 缺少 Chassis_Body 对象")

    if sc.objects.get("Door_L") is not None or sc.objects.get("Door_R") is not None:
        raise RuntimeError("当前 mountain_suv.blend 已包含 Door_L/Door_R，请从原始备份重跑")

    bm = bmesh.new()
    bm.from_mesh(chassis_obj.data)
    bm.faces.ensure_lookup_table()
    mat_names = [m.name if m else "" for m in chassis_obj.data.materials]

    visited: set[int] = set()
    left_face_indices: set[int] = set()
    right_face_indices: set[int] = set()
    left_islands = 0
    right_islands = 0

    for f in bm.faces:
        if f.index in visited:
            continue
        q = deque([f])
        visited.add(f.index)
        island_faces = []
        while q:
            cur = q.popleft()
            island_faces.append(cur)
            for v in cur.verts:
                for lf in v.link_faces:
                    if lf.index not in visited:
                        visited.add(lf.index)
                        q.append(lf)

        mn = Vector((1e9, 1e9, 1e9))
        mx = Vector((-1e9, -1e9, -1e9))
        island_mats: set[str] = set()
        for fc in island_faces:
            if fc.material_index < len(mat_names):
                island_mats.add(mat_names[fc.material_index])
            for v in fc.verts:
                mn.x = min(mn.x, v.co.x)
                mn.y = min(mn.y, v.co.y)
                mn.z = min(mn.z, v.co.z)
                mx.x = max(mx.x, v.co.x)
                mx.y = max(mx.y, v.co.y)
                mx.z = max(mx.z, v.co.z)

        side = _classify_door_island(mn, mx, island_mats)
        if side == "L":
            left_islands += 1
            for fc in island_faces:
                left_face_indices.add(fc.index)
        elif side == "R":
            right_islands += 1
            for fc in island_faces:
                right_face_indices.add(fc.index)

    bm.free()

    if len(left_face_indices) < 120 or len(right_face_indices) < 120:
        raise RuntimeError(
            f"拆门筛选面数异常: left={len(left_face_indices)}, right={len(right_face_indices)}"
        )

    door_l = _build_mesh_object_from_faces(
        sc, chassis_obj, left_face_indices, "Door_L", HINGE_LEFT_BLENDER
    )
    door_r = _build_mesh_object_from_faces(
        sc, chassis_obj, right_face_indices, "Door_R", HINGE_RIGHT_BLENDER
    )
    _add_door_inner_backing(door_l, True)
    _add_door_inner_backing(door_r, False)

    # 从车身本体删除已迁移至左右车门的面与孤立顶点
    bm_body = bmesh.new()
    bm_body.from_mesh(chassis_obj.data)
    bm_body.faces.ensure_lookup_table()
    moved = left_face_indices | right_face_indices
    remove_faces = [f for f in bm_body.faces if f.index in moved]
    bmesh.ops.delete(bm_body, geom=remove_faces, context="FACES")
    loose = [v for v in bm_body.verts if not v.link_faces]
    if loose:
        bmesh.ops.delete(bm_body, geom=loose, context="VERTS")
    bm_body.to_mesh(chassis_obj.data)
    bm_body.free()
    chassis_obj.data.update()

    # 将无贴图发白的门框、雨刮、窗压条与内饰饰件统一精修为深炭哑光碳纤/橡胶质感
    for part in (chassis_obj, door_l, door_r):
        for mat in part.data.materials:
            if not mat or not mat.use_nodes:
                continue
            if mat.name.startswith(("Panel Sides", "Material_2", "Interior 1")):
                m_nodes = mat.node_tree.nodes
                m_nodes.clear()
                out_n = m_nodes.new("ShaderNodeOutputMaterial")
                bsdf_n = m_nodes.new("ShaderNodeBsdfPrincipled")
                bsdf_n.inputs["Base Color"].default_value = (0.042, 0.046, 0.054, 1.0)
                bsdf_n.inputs["Roughness"].default_value = 0.56
                bsdf_n.inputs["Metallic"].default_value = 0.14
                mat.node_tree.links.new(bsdf_n.outputs["BSDF"], out_n.inputs["Surface"])

    # 导出闭合基态 GLB（运行时由 Three.js VehicleDoorRig 实时驱动旋转）
    door_l.rotation_euler = (0.0, 0.0, 0.0)
    door_r.rotation_euler = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()

    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with bpy.context.temp_override(**_build_override_kwargs(sc, chassis_obj)):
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

    if preview_render_path:
        wheel_l = sc.objects.get("Wheel_Unit_L")
        wheel_r = sc.objects.get("Wheel_Unit_R")
        temp_objs: list[bpy.types.Object] = []
        if wheel_l and wheel_r:
            wheel_l.hide_render = True
            wheel_r.hide_render = True
            mounts = [
                ("Prev_W_FL", wheel_l.data, (0.92, -1.42, -0.35), math.radians(-14)),
                ("Prev_W_FR", wheel_r.data, (-0.92, -1.42, -0.35), math.radians(-14)),
                ("Prev_W_RL", wheel_l.data, (0.92, 1.38, -0.35), 0.0),
                ("Prev_W_RR", wheel_r.data, (-0.92, 1.38, -0.35), 0.0),
            ]
            for mn_name, wmesh, wloc, steer_z in mounts:
                inst = bpy.data.objects.new(mn_name, wmesh)
                inst.location = wloc
                inst.rotation_euler = (0.0, 0.0, steer_z)
                sc.collection.objects.link(inst)
                temp_objs.append(inst)

        # 左驾驶门实景展开 56° 渲染，验证铰链位置、后视镜/侧窗随动与座舱内饰完整性
        door_l.rotation_euler = (0.0, 0.0, math.radians(-56.0))
        door_r.rotation_euler = (0.0, 0.0, math.radians(24.0))

        world = bpy.data.worlds.get("SUVStudio_World") or bpy.data.worlds.new("SUVStudio_World")
        world.use_nodes = True
        bg = world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.12, 0.16, 0.23, 1.0)
            bg.inputs[1].default_value = 1.8
        sc.world = world

        sun_data = bpy.data.lights.new("Sun_DoorPreview_Data", type="SUN")
        sun_data.energy = 3.8
        sun_obj = bpy.data.objects.new("Sun_DoorPreview", sun_data)
        sun_obj.rotation_euler = (math.radians(46), math.radians(14), math.radians(42))
        sc.collection.objects.link(sun_obj)
        temp_objs.append(sun_obj)

        cam_data = bpy.data.cameras.new("Cam_DoorPreview_Data")
        cam_data.lens = 40.0
        cam_obj = bpy.data.objects.new("Cam_DoorPreview", cam_data)
        cam_obj.location = Vector((3.85, -3.55, 1.15))
        cam_obj.rotation_euler = (
            Vector((0.2, -0.15, -0.1)) - cam_obj.location
        ).to_track_quat("-Z", "Y").to_euler()
        sc.collection.objects.link(cam_obj)
        sc.camera = cam_obj
        temp_objs.append(cam_obj)

        sc.render.resolution_x = 1080
        sc.render.resolution_y = 640
        sc.render.filepath = preview_render_path
        with bpy.context.temp_override(**_build_override_kwargs(sc, chassis_obj)):
            bpy.ops.render.render(write_still=True)

        door_l.rotation_euler = (0.0, 0.0, 0.0)
        door_r.rotation_euler = (0.0, 0.0, 0.0)
        if wheel_l and wheel_r:
            wheel_l.hide_render = False
            wheel_r.hide_render = False
        for t_obj in temp_objs:
            bpy.data.objects.remove(t_obj, do_unlink=True)

    if save_blend:
        bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_PATH))

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    return {
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "exportedNodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
        "leftIslands": left_islands,
        "leftFaces": len(left_face_indices),
        "rightIslands": right_islands,
        "rightFaces": len(right_face_indices),
        "remainingChassisFaces": len(chassis_obj.data.polygons),
    }


if __name__ == "__main__":
    info = split_hero_car_doors()
    print("[split-hero-doors] Done:", json.dumps(info, ensure_ascii=False))
