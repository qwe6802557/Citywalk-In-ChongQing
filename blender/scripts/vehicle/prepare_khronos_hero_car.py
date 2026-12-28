"""
Phase 3 (路线 A) 主角专属流线型写实座驾精修管线
导入 Khronos 官方 CC0 车展级概念跑车/跨界车（khronos_car_concept.glb），
在 Blender 5.1 中剔除不可见机舱底盘零件、精准对齐 Rapier3D 四轮轴距（2.80m，轮心 ±0.92 / -1.42 / +1.38）、
拆分原点对齐的左右独立车轮总成（半径 0.42m）与独立前后 LED 灯组、智能保边减面并导出轻量化 GLB
"""

import json
import math
import struct
from pathlib import Path
import bpy
from mathutils import Matrix, Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
SOURCE_GLB = REPO_ROOT / "blender" / "external-assets" / "khronos_car_concept.glb"
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "mountain_suv_raw.glb"
BLEND_COPY_PATH = REPO_ROOT / "blender" / "scenes" / "mountain_suv.blend"

HIDDEN_INTERNAL_KEYWORDS = (
    "Engine",
    "Axles",
    "InteriorPedal",
    "InteriorFloormats",
    "InteriorFloor",
    "InteriorCage",
    "BodyHoodInterior",
    "BodyHoodUnder",
    "InteriorDoorL0",
    "InteriorDoorR0",
)


def _collect_subtree_meshes(root_obj: bpy.types.Object) -> list[bpy.types.Object]:
    meshes: list[bpy.types.Object] = []
    queue = [root_obj]
    while queue:
        cur = queue.pop(0)
        if cur.type == "MESH":
            meshes.append(cur)
        for ch in cur.children:
            queue.append(ch)
    return meshes


def _bake_and_join(
    scene: bpy.types.Scene,
    mesh_objs: list[bpy.types.Object],
    target_name: str,
    decimate_ratio: float | None = None,
) -> bpy.types.Object:
    """将多个带父子层级的网格烘焙至世界空间并合并为单一干净网格对象"""
    if not mesh_objs:
        raise RuntimeError(f"无法合并空网格组: {target_name}")

    bpy.ops.object.select_all(action="DESELECT")
    baked_objs: list[bpy.types.Object] = []
    deps = bpy.context.evaluated_depsgraph_get()

    for obj in mesh_objs:
        eo = obj.evaluated_get(deps)
        new_mesh = bpy.data.meshes.new_from_object(eo)
        new_mesh.transform(obj.matrix_world)
        baked = bpy.data.objects.new(f"Tmp_{target_name}_{obj.name}", new_mesh)
        scene.collection.objects.link(baked)
        baked_objs.append(baked)

    for b in baked_objs:
        b.select_set(True)
    bpy.context.view_layer.objects.active = baked_objs[0]
    if len(baked_objs) > 1:
        bpy.ops.object.join()

    joined = bpy.context.view_layer.objects.active
    joined.name = target_name
    joined.data.name = f"{target_name}_Mesh"

    if decimate_ratio is not None and decimate_ratio < 0.99 and len(joined.data.polygons) > 1200:
        mod = joined.modifiers.new(name="SmartDecimate", type="DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = decimate_ratio
        mod.use_collapse_triangulate = True
        bpy.ops.object.modifier_apply(modifier=mod.name)

    return joined


def _world_bbox_of_mesh(obj: bpy.types.Object) -> tuple[Vector, Vector]:
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    for v in obj.data.vertices:
        co = obj.matrix_world @ v.co
        mn.x = min(mn.x, co.x); mn.y = min(mn.y, co.y); mn.z = min(mn.z, co.z)
        mx.x = max(mx.x, co.x); mx.y = max(mx.y, co.y); mx.z = max(mx.z, co.z)
    return mn, mx


def _make_emissive_lamp_material(
    name: str,
    base_rgba: tuple[float, float, float, float],
    em_rgba: tuple[float, float, float, float],
    strength: float,
) -> bpy.types.Material:
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    nodes.clear()
    out = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = base_rgba
    bsdf.inputs["Roughness"].default_value = 0.12
    bsdf.inputs["Emission Color"].default_value = em_rgba
    bsdf.inputs["Emission Strength"].default_value = strength
    links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def prepare_and_export_khronos_hero_car(preview_render_path: str | None = None) -> dict:
    """精修 Khronos 车展级座驾并导出符合 HeroVehicleActor 节点契约的轻量化 GLB"""
    if not SOURCE_GLB.exists():
        raise FileNotFoundError(f"缺少 Khronos 座驾源资产: {SOURCE_GLB}")

    prev_scene = bpy.context.window.scene
    for stale_scene_name in ("HeroVehicle_Khronos_Scene", "MountainSUV_Scene"):
        old_scene = bpy.data.scenes.get(stale_scene_name)
        if old_scene is not None:
            if prev_scene == old_scene:
                prev_scene = bpy.data.scenes.get("Scene") or bpy.data.scenes[0]
                bpy.context.window.scene = prev_scene
            bpy.data.scenes.remove(old_scene)

    for stale_obj_name in (
        "Chassis_Body",
        "Lamp_Headlights",
        "Lamp_Brakelights",
        "Wheel_Unit_L",
        "Wheel_Unit_R",
    ):
        stale = bpy.data.objects.get(stale_obj_name)
        if stale is not None:
            bpy.data.objects.remove(stale, do_unlink=True)

    sc = bpy.data.scenes.new("HeroVehicle_Khronos_Scene")
    bpy.context.window.scene = sc

    before_objs = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(SOURCE_GLB))
    imported = list(set(bpy.data.objects) - before_objs)

    # 定位四个轮组根节点及内部滚动子网格（排除固定刹车卡钳，以直行后轮为左右标准车轮母版）
    wheel_root_names = ("WheelFrontL", "WheelFrontR", "WheelRearL", "WheelRearR")
    wheel_all_meshes: set[bpy.types.Object] = set()
    wheel_left_spin: list[bpy.types.Object] = []
    wheel_right_spin: list[bpy.types.Object] = []

    for wname in wheel_root_names:
        wroot = next((o for o in imported if o.name == wname or o.name.startswith(wname + ".")), None)
        if wroot is None:
            continue
        sub_meshes = _collect_subtree_meshes(wroot)
        for m in sub_meshes:
            wheel_all_meshes.add(m)
            if wname == "WheelRearL" and "BrakePad" not in m.name:
                wheel_left_spin.append(m)
            elif wname == "WheelRearR" and "BrakePad" not in m.name:
                wheel_right_spin.append(m)

    headlamp_meshes: list[bpy.types.Object] = []
    taillamp_meshes: list[bpy.types.Object] = []
    chassis_meshes: list[bpy.types.Object] = []

    for obj in imported:
        if obj.type != "MESH" or obj in wheel_all_meshes:
            continue
        if any(k in obj.name for k in HIDDEN_INTERNAL_KEYWORDS):
            continue
        if "BodyHeadlights" in obj.name:
            headlamp_meshes.append(obj)
        elif "BodyTaillights" in obj.name or "BodyTurnsignalsRear" in obj.name:
            taillamp_meshes.append(obj)
        else:
            chassis_meshes.append(obj)

    bpy.context.view_layer.update()

    # 合并并保边减面：车身保真 ~0.24 比例，车轮保真 ~0.26 比例
    chassis_obj = _bake_and_join(sc, chassis_meshes, "Chassis_Body", decimate_ratio=0.24)
    head_obj = _bake_and_join(sc, headlamp_meshes, "Lamp_Headlights", decimate_ratio=None)
    tail_obj = _bake_and_join(sc, taillamp_meshes, "Lamp_Brakelights", decimate_ratio=None)
    wheel_l_obj = _bake_and_join(sc, wheel_left_spin, "Wheel_Unit_L", decimate_ratio=0.26)
    wheel_r_obj = _bake_and_join(sc, wheel_right_spin, "Wheel_Unit_R", decimate_ratio=0.26)

    # 清理全部导入原始对象，只留下 5 个规范化的运行时组件对象
    for obj in imported:
        if obj.name in bpy.data.objects:
            bpy.data.objects.remove(obj, do_unlink=True)

    # 统一将车身与前后车灯校准至 Rapier3D 坐标契约：
    # X 缩 0.935 适配 1.96m 车宽与 ±0.92m 轮距，Y 沿轴向偏移 +0.065m 精准对准 -1.42 / +1.38 轴距，Z 偏移使轮拱包裹 -0.35m 轮心
    chassis_xform = Matrix.Translation((0.0, 0.065, -0.734)) @ Matrix.Diagonal((0.935, 1.0, 1.0, 1.0))
    for part in (chassis_obj, head_obj, tail_obj):
        part.data.transform(chassis_xform)
        part.data.update()

    # 将左右车轮精确归心至局部原点 (0, 0, 0) 并缩放到精确 0.42m 物理轮胎半径
    for w_obj in (wheel_l_obj, wheel_r_obj):
        wmn, wmx = _world_bbox_of_mesh(w_obj)
        wcenter = (wmn + wmx) * 0.5
        raw_radius = max(0.05, (wmx.z - wmn.z) * 0.5)
        rad_scale = 0.42 / raw_radius
        w_xform = Matrix.Diagonal((rad_scale, rad_scale, rad_scale, 1.0)) @ Matrix.Translation(-wcenter)
        w_obj.data.transform(w_xform)
        w_obj.data.update()

    # 为独立前后灯组配置纯净高亮 LED 自发光材质，便于 Three.js VehicleLightingRig 独立实时调光
    head_mat = _make_emissive_lamp_material(
        "Mat_Khronos_HeadlampLED",
        (0.96, 0.98, 1.0, 1.0),
        (1.0, 0.96, 0.88, 1.0),
        3.6,
    )
    tail_mat = _make_emissive_lamp_material(
        "Mat_Khronos_TaillampLED",
        (0.45, 0.04, 0.05, 1.0),
        (1.0, 0.06, 0.09, 1.0),
        2.2,
    )
    head_obj.data.materials.clear()
    head_obj.data.materials.append(head_mat)
    tail_obj.data.materials.clear()
    tail_obj.data.materials.append(tail_mat)

    # 按材质语义重塑高质量汽车 PBR（零坏图依赖、零折射帧率损耗，且彻底消除胎壁/刹车盘缺图发白）
    def rebuild_clean_pbr(
        material: bpy.types.Material,
        base_rgba: tuple[float, float, float, float],
        roughness: float,
        metallic: float,
        coat_weight: float = 0.0,
        coat_roughness: float = 0.04,
    ) -> None:
        m_nodes = material.node_tree.nodes
        m_nodes.clear()
        out_n = m_nodes.new("ShaderNodeOutputMaterial")
        bsdf_n = m_nodes.new("ShaderNodeBsdfPrincipled")
        bsdf_n.inputs["Base Color"].default_value = base_rgba
        bsdf_n.inputs["Roughness"].default_value = roughness
        bsdf_n.inputs["Metallic"].default_value = metallic
        if coat_weight > 0.0 and "Coat Weight" in bsdf_n.inputs:
            bsdf_n.inputs["Coat Weight"].default_value = coat_weight
            bsdf_n.inputs["Coat Roughness"].default_value = coat_roughness
        material.node_tree.links.new(bsdf_n.outputs["BSDF"], out_n.inputs["Surface"])

    for part in (chassis_obj, wheel_l_obj, wheel_r_obj):
        for mat in part.data.materials:
            if not mat or not mat.use_nodes:
                continue
            mname = mat.name
            if mname.startswith("Glass"):
                rebuild_clean_pbr(mat, (0.022, 0.038, 0.068, 1.0), 0.06, 0.28, 1.0, 0.03)
            elif mname.startswith("Tireside") or mname.startswith("Tiretread"):
                rebuild_clean_pbr(mat, (0.016, 0.018, 0.022, 1.0), 0.84, 0.02)
            elif mname.startswith("Disc"):
                rebuild_clean_pbr(mat, (0.34, 0.37, 0.42, 1.0), 0.28, 0.88)
            elif mname.startswith("Rim") or mname.startswith("Hardware") or mname.startswith("Mechanical"):
                rebuild_clean_pbr(mat, (0.09, 0.11, 0.14, 1.0), 0.22, 0.90, 0.35, 0.08)
            elif mname.startswith("License"):
                rebuild_clean_pbr(mat, (0.03, 0.16, 0.54, 1.0), 0.32, 0.20, 0.4, 0.08)
            else:
                nodes = mat.node_tree.nodes
                for node in list(nodes):
                    if node.type == "TEX_IMAGE":
                        img = node.image
                        has_pixels = bool(img and img.has_data and img.size[0] > 0 and img.size[1] > 0)
                        if not has_pixels:
                            nodes.remove(node)

    # 记录精修后前后灯组真实包围盒中心（用于核对 Three.js SpotLight 精确挂点）
    h_mn, h_mx = _world_bbox_of_mesh(head_obj)
    t_mn, t_mx = _world_bbox_of_mesh(tail_obj)
    c_mn, c_mx = _world_bbox_of_mesh(chassis_obj)

    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_GLB_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=True,
        export_materials="EXPORT",
        export_image_format="JPEG",
        export_image_quality=82,
        export_cameras=False,
        export_lights=False,
    )

    # 临时装配四轮并渲染实车 3/4 校验图
    temp_objs: list[bpy.types.Object] = []
    if preview_render_path:
        wheel_l_obj.hide_render = True
        wheel_r_obj.hide_render = True
        mounts = [
            ("Prev_W_FL", wheel_l_obj.data, (0.92, -1.42, -0.35), math.radians(-16)),
            ("Prev_W_FR", wheel_r_obj.data, (-0.92, -1.42, -0.35), math.radians(-16)),
            ("Prev_W_RL", wheel_l_obj.data, (0.92, 1.38, -0.35), 0.0),
            ("Prev_W_RR", wheel_r_obj.data, (-0.92, 1.38, -0.35), 0.0),
        ]
        for mn_name, wmesh, wloc, steer_z in mounts:
            inst = bpy.data.objects.new(mn_name, wmesh)
            inst.location = wloc
            inst.rotation_euler = (0.0, 0.0, steer_z)
            sc.collection.objects.link(inst)
            temp_objs.append(inst)

        world = bpy.data.worlds.get("SUVStudio_World") or bpy.data.worlds.new("SUVStudio_World")
        world.use_nodes = True
        bg = world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs[0].default_value = (0.08, 0.12, 0.19, 1.0)
            bg.inputs[1].default_value = 1.6
        sc.world = world

        sun_data = bpy.data.lights.new("Sun_Khronos_Data", type="SUN")
        sun_data.energy = 3.4
        sun_obj = bpy.data.objects.new("Sun_Khronos", sun_data)
        sun_obj.rotation_euler = (math.radians(48), math.radians(15), math.radians(38))
        sc.collection.objects.link(sun_obj)
        temp_objs.append(sun_obj)

        cam_data = bpy.data.cameras.new("Cam_Khronos_Data")
        cam_data.lens = 42.0
        cam_obj = bpy.data.objects.new("Cam_Khronos", cam_data)
        cam_obj.location = Vector((3.55, -4.35, 1.15))
        cam_obj.rotation_euler = (Vector((0.0, -0.1, -0.18)) - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
        sc.collection.objects.link(cam_obj)
        sc.camera = cam_obj
        temp_objs.append(cam_obj)

        sc.render.resolution_x = 1080
        sc.render.resolution_y = 640
        sc.render.filepath = preview_render_path
        bpy.ops.render.render(write_still=True)

        wheel_l_obj.hide_render = False
        wheel_r_obj.hide_render = False

    BLEND_COPY_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_COPY_PATH), copy=True)

    for obj in temp_objs:
        bpy.data.objects.remove(obj, do_unlink=True)

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    if prev_scene and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene

    return {
        "blendCopy": str(BLEND_COPY_PATH),
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "exportedNodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
        "chassisVerts": len(chassis_obj.data.vertices),
        "chassisPolys": len(chassis_obj.data.polygons),
        "wheelVertsEach": len(wheel_l_obj.data.vertices),
        "chassisBoundsBlender": [[round(v, 3) for v in c_mn], [round(v, 3) for v in c_mx]],
        "headlampBoundsBlender": [[round(v, 3) for v in h_mn], [round(v, 3) for v in h_mx]],
        "taillampBoundsBlender": [[round(v, 3) for v in t_mn], [round(v, 3) for v in t_mx]],
    }


if __name__ == "__main__":
    info = prepare_and_export_khronos_hero_car()
    print("[khronos-hero-car] Done:", json.dumps(info, ensure_ascii=False))
