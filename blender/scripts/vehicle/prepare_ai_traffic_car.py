"""
Phase 3 全城 48 辆 AI 重庆「黄色法拉利」出租车与都市流线车流完整外饰网格烘焙模块
采用与主角车一致的包容式外饰分组（完整保留前后保险杠、四轮翼子板、车顶与尾箱，绝不漏掉匿名 Mesh_85~88 钣金件），
温和保边减面并重算一致外法线与平滑着色，输出 5 个干净单材质组件网格供 InstancedMesh 零额外 Draw Call 实例化
"""

import json
import math
import struct
from pathlib import Path
import bmesh
import bpy
from mathutils import Matrix, Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
SOURCE_GLB = REPO_ROOT / "blender" / "external-assets" / "khronos_car_concept.glb"
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "ai_chongqing_car_raw.glb"

EXCLUDE_KEYWORDS = (
    "Engine",
    "Axles",
    "Interior",
    "BodyHoodInterior",
    "BodyHoodUnder",
    "Wipers",
    "Gasket",
    "Handle",
)

GLASS_KEYWORDS = (
    "BodyWindshield",
    "BodyRearwindow",
    "BodyWindowsRearSides",
    "BodyDoorLWindow",
    "BodyDoorRWindow",
    "BodyPillars",
    "BodyTaillightsPanels",
    "BodyHoodTopgrill",
    "BodyRoofPanel",
)


def _collect_subtree_meshes(root_obj: bpy.types.Object) -> list[bpy.types.Object]:
    meshes: list[bpy.types.Object] = []
    q = [root_obj]
    while q:
        cur = q.pop(0)
        if cur.type == "MESH":
            meshes.append(cur)
        for ch in cur.children:
            q.append(ch)
    return meshes


def _bake_join_clean(
    scene: bpy.types.Scene,
    objs: list[bpy.types.Object],
    name: str,
    decimate_ratio: float,
) -> bpy.types.Object:
    """将同组零件烘焙至世界空间、合并、保边温和减面并统一平滑着色与外法线"""
    if not objs:
        raise RuntimeError(f"AI 车流组件网格组为空: {name}")

    bpy.ops.object.select_all(action="DESELECT")
    deps = bpy.context.evaluated_depsgraph_get()
    baked: list[bpy.types.Object] = []

    for obj in objs:
        eo = obj.evaluated_get(deps)
        me = bpy.data.meshes.new_from_object(eo)
        me.transform(obj.matrix_world)
        me.materials.clear()
        bo = bpy.data.objects.new(f"TmpAI_{name}_{obj.name}", me)
        scene.collection.objects.link(bo)
        baked.append(bo)

    for b in baked:
        b.select_set(True)
    bpy.context.view_layer.objects.active = baked[0]
    if len(baked) > 1:
        bpy.ops.object.join()

    out_obj = bpy.context.view_layer.objects.active
    out_obj.name = name
    out_obj.data.name = f"{name}_Mesh"

    if decimate_ratio < 0.99 and len(out_obj.data.polygons) > 400:
        mod = out_obj.modifiers.new(name="AIDecimate", type="DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = decimate_ratio
        mod.use_collapse_triangulate = True
        bpy.ops.object.modifier_apply(modifier=mod.name)

    bm = bmesh.new()
    bm.from_mesh(out_obj.data)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    for f in bm.faces:
        f.smooth = True
    bm.to_mesh(out_obj.data)
    bm.free()
    out_obj.data.update()
    return out_obj


def prepare_and_export_ai_traffic_car(preview_render_path: str | None = None) -> dict:
    """提炼完整无缝的流线型 AI 车流五件套，可选渲染重庆黄色法拉利校验图后导出 GLB"""
    prev_scene = bpy.context.window.scene
    old_scene = bpy.data.scenes.get("AITrafficCar_Scene")
    if old_scene is not None:
        if prev_scene == old_scene:
            prev_scene = bpy.data.scenes.get("Scene") or bpy.data.scenes[0]
            bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old_scene)

    for nm in ("AI_Car_Body", "AI_Car_Glass", "AI_Car_Headlights", "AI_Car_Taillights", "AI_Car_Wheel"):
        old_o = bpy.data.objects.get(nm)
        if old_o is not None:
            bpy.data.objects.remove(old_o, do_unlink=True)

    sc = bpy.data.scenes.new("AITrafficCar_Scene")
    bpy.context.window.scene = sc

    before_objs = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(SOURCE_GLB))
    imported = list(set(bpy.data.objects) - before_objs)

    wheel_all: set[bpy.types.Object] = set()
    wheel_template_objs: list[bpy.types.Object] = []
    for wname in ("WheelFrontL", "WheelFrontR", "WheelRearL", "WheelRearR"):
        wroot = next((o for o in imported if o.name == wname or o.name.startswith(wname + ".")), None)
        if not wroot:
            continue
        subs = _collect_subtree_meshes(wroot)
        for m in subs:
            wheel_all.add(m)
            if wname == "WheelRearL" and "BrakePad" not in m.name:
                wheel_template_objs.append(m)

    body_objs: list[bpy.types.Object] = []
    glass_objs: list[bpy.types.Object] = []
    head_objs: list[bpy.types.Object] = []
    tail_objs: list[bpy.types.Object] = []

    for obj in imported:
        if obj.type != "MESH" or obj in wheel_all:
            continue
        if any(k in obj.name for k in EXCLUDE_KEYWORDS):
            continue
        if "BodyHeadlights" in obj.name:
            head_objs.append(obj)
        elif "BodyTaillights" in obj.name or "BodyTurnsignalsRear" in obj.name:
            tail_objs.append(obj)
        elif any(k in obj.name for k in GLASS_KEYWORDS):
            glass_objs.append(obj)
        else:
            # 包容式收入所有剩余外饰钣金（含 Mesh_85~88 翼子板与前后保险杠），保证车壳 100% 完整封闭
            body_objs.append(obj)

    bpy.context.view_layer.update()

    ai_body = _bake_join_clean(sc, body_objs, "AI_Car_Body", decimate_ratio=0.14)
    ai_glass = _bake_join_clean(sc, glass_objs, "AI_Car_Glass", decimate_ratio=0.16)
    ai_head = _bake_join_clean(sc, head_objs, "AI_Car_Headlights", decimate_ratio=0.6)
    ai_tail = _bake_join_clean(sc, tail_objs, "AI_Car_Taillights", decimate_ratio=0.6)
    ai_wheel = _bake_join_clean(sc, wheel_template_objs, "AI_Car_Wheel", decimate_ratio=0.14)

    for obj in imported:
        if obj.name in bpy.data.objects:
            bpy.data.objects.remove(obj, do_unlink=True)

    # 在 CityTrafficSystem 坐标下：路面基准 Z=0.0m，轮心 Z=0.36m，轴距 -1.34/+1.29
    car_xform = Matrix.Translation((0.0, 0.06, 0.0)) @ Matrix.Diagonal((0.88, 0.94, 0.94, 1.0))
    for part in (ai_body, ai_glass, ai_head, ai_tail):
        part.data.transform(car_xform)
        part.data.update()

    # 测量真实车顶最高点供出租车顶灯精准贴合
    roof_top_z = max((v.co.z for v in ai_glass.data.vertices), default=1.08)

    # AI 车轮精准归心至 (0,0,0) 并缩放到精确 0.36m 半径
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    for v in ai_wheel.data.vertices:
        mn.x = min(mn.x, v.co.x); mn.y = min(mn.y, v.co.y); mn.z = min(mn.z, v.co.z)
        mx.x = max(mx.x, v.co.x); mx.y = max(mx.y, v.co.y); mx.z = max(mx.z, v.co.z)
    wc = (mn + mx) * 0.5
    rad = max(0.05, (mx.z - mn.z) * 0.5)
    rs = 0.36 / rad
    ai_wheel.data.transform(Matrix.Diagonal((rs, rs, rs, 1.0)) @ Matrix.Translation(-wc))
    ai_wheel.data.update()

    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_GLB_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=True,
        export_materials="NONE",
        export_cameras=False,
        export_lights=False,
    )

    if preview_render_path:
        def make_m(nm: str, rgba: tuple[float, float, float, float], rough: float, metal: float):
            m = bpy.data.materials.new(nm)
            m.use_nodes = True
            bsdf = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
            bsdf.inputs["Base Color"].default_value = rgba
            bsdf.inputs["Roughness"].default_value = rough
            bsdf.inputs["Metallic"].default_value = metal
            return m

        m_yellow = make_m("Prev_TaxiYellow", (0.95, 0.65, 0.02, 1.0), 0.24, 0.45)
        m_glass = make_m("Prev_TaxiGlass", (0.03, 0.05, 0.09, 1.0), 0.08, 0.35)
        m_wheel = make_m("Prev_TaxiWheel", (0.04, 0.045, 0.055, 1.0), 0.65, 0.25)
        ai_body.data.materials.append(m_yellow)
        ai_glass.data.materials.append(m_glass)
        ai_wheel.data.materials.append(m_wheel)
        ai_wheel.hide_render = True

        for idx, loc in enumerate(((0.84, -1.34, 0.36), (-0.84, -1.34, 0.36), (0.84, 1.29, 0.36), (-0.84, 1.29, 0.36))):
            winst = bpy.data.objects.new(f"PrevAIW_{idx}", ai_wheel.data)
            winst.location = loc
            sc.collection.objects.link(winst)

        world = bpy.data.worlds.new("PrevAI_World")
        world.use_nodes = True
        bg = next(n for n in world.node_tree.nodes if n.type == "BACKGROUND")
        bg.inputs[0].default_value = (0.12, 0.16, 0.22, 1.0)
        bg.inputs[1].default_value = 1.6
        sc.world = world

        sun_d = bpy.data.lights.new("PrevAI_Sun_D", type="SUN")
        sun_d.energy = 3.2
        sun_o = bpy.data.objects.new("PrevAI_Sun", sun_d)
        sun_o.rotation_euler = (math.radians(48), math.radians(15), math.radians(38))
        sc.collection.objects.link(sun_o)

        cam_d = bpy.data.cameras.new("PrevAI_Cam_D")
        cam_d.lens = 42.0
        cam_o = bpy.data.objects.new("PrevAI_Cam", cam_d)
        cam_o.location = Vector((3.3, -4.1, 1.8))
        cam_o.rotation_euler = (Vector((0.0, 0.0, 0.55)) - cam_o.location).to_track_quat("-Z", "Y").to_euler()
        sc.collection.objects.link(cam_o)
        sc.camera = cam_o

        sc.render.resolution_x = 960
        sc.render.resolution_y = 600
        sc.render.filepath = preview_render_path
        bpy.ops.render.render(write_still=True)

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    body_polys = len(ai_body.data.polygons)
    glass_polys = len(ai_glass.data.polygons)
    wheel_polys = len(ai_wheel.data.polygons)

    if prev_scene and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)

    return {
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "nodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
        "bodyPolys": body_polys,
        "glassPolys": glass_polys,
        "wheelPolys": wheel_polys,
        "roofTopZ": round(roof_top_z, 3),
    }


if __name__ == "__main__":
    info = prepare_and_export_ai_traffic_car()
    print("[ai-chongqing-car] Done:", json.dumps(info, ensure_ascii=False))
