"""
Phase 3 (路线 A) 全城 48 辆 AI 重庆「黄色法拉利」出租车与都市流线车流轻量化网格烘焙模块
从 Khronos 官方 CC0 流线车壳激进减面提炼为 ~2,200 三角面的 5 个单材质组件网格（AI_Car_Body/Glass/Headlights/Taillights/Wheel），
直接供 Three.js CityTrafficSystem 注入 InstancedMesh 零额外 Draw Call 替换全城方块 AI 车
"""

import json
import struct
from pathlib import Path
import bpy
from mathutils import Matrix, Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
SOURCE_GLB = REPO_ROOT / "blender" / "external-assets" / "khronos_car_concept.glb"
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "ai_chongqing_car_raw.glb"

BODY_KEYWORDS = (
    "BodyHood",
    "BodyDoorLColor",
    "BodyDoorRColor",
    "BodyRearPanels",
    "BodyPanelsColor2",
    "BodyRoofPanel",
    "BodyUnderside",
    "BodyDoorLMirror",
    "BodyDoorRMirror",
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
)


def _bake_single_mesh(
    scene: bpy.types.Scene,
    objs: list[bpy.types.Object],
    name: str,
    decimate_ratio: float,
) -> bpy.types.Object:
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

    if decimate_ratio < 0.99 and len(out_obj.data.polygons) > 120:
        mod = out_obj.modifiers.new(name="AIDecimate", type="DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = decimate_ratio
        mod.use_collapse_triangulate = True
        bpy.ops.object.modifier_apply(modifier=mod.name)

    return out_obj


def prepare_and_export_ai_traffic_car() -> dict:
    """提炼轻量化流线 AI 车流五件套并导出供 InstancedMesh 直接复用"""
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

    body_objs: list[bpy.types.Object] = []
    glass_objs: list[bpy.types.Object] = []
    head_objs: list[bpy.types.Object] = []
    tail_objs: list[bpy.types.Object] = []
    wheel_objs: list[bpy.types.Object] = []

    wheel_root = next((o for o in imported if o.name.startswith("WheelRearL")), None)
    if wheel_root:
        q = [wheel_root]
        while q:
            cur = q.pop(0)
            if cur.type == "MESH" and "BrakePad" not in cur.name:
                wheel_objs.append(cur)
            for ch in cur.children:
                q.append(ch)

    for obj in imported:
        if obj.type != "MESH" or obj in wheel_objs:
            continue
        if "Interior" in obj.name or "Engine" in obj.name or "Wheel" in obj.name or "Axles" in obj.name:
            continue
        if "BodyHeadlights" in obj.name:
            head_objs.append(obj)
        elif "BodyTaillights" in obj.name or "BodyTurnsignalsRear" in obj.name:
            tail_objs.append(obj)
        elif any(k in obj.name for k in GLASS_KEYWORDS) and "Gasket" not in obj.name and "Wipers" not in obj.name:
            glass_objs.append(obj)
        elif any(k in obj.name for k in BODY_KEYWORDS) and "Interior" not in obj.name and "Under" not in obj.name:
            body_objs.append(obj)

    bpy.context.view_layer.update()

    # 统一将 AI 车流底盘落地于 Z = 0.0m 路面基准（宽 ~1.92m × 长 ~4.16m，与 CityTrafficSystem 四轮偏移匹配）
    ai_body = _bake_single_mesh(sc, body_objs, "AI_Car_Body", decimate_ratio=0.045)
    ai_glass = _bake_single_mesh(sc, glass_objs, "AI_Car_Glass", decimate_ratio=0.055)
    ai_head = _bake_single_mesh(sc, head_objs, "AI_Car_Headlights", decimate_ratio=0.4)
    ai_tail = _bake_single_mesh(sc, tail_objs, "AI_Car_Taillights", decimate_ratio=0.4)
    ai_wheel = _bake_single_mesh(sc, wheel_objs, "AI_Car_Wheel", decimate_ratio=0.05)

    for obj in imported:
        if obj.name in bpy.data.objects:
            bpy.data.objects.remove(obj, do_unlink=True)

    # 在 CityTrafficSystem 中：车体原点在路面 Z=0，轮心在 Z=0.34m，轴距 ±1.28m
    car_xform = Matrix.Translation((0.0, 0.06, -0.02)) @ Matrix.Diagonal((0.88, 0.94, 0.94, 1.0))
    for part in (ai_body, ai_glass, ai_head, ai_tail):
        part.data.transform(car_xform)
        part.data.update()

    # AI 车轮精确归心并缩放至半径 0.34m
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    for v in ai_wheel.data.vertices:
        mn.x = min(mn.x, v.co.x); mn.y = min(mn.y, v.co.y); mn.z = min(mn.z, v.co.z)
        mx.x = max(mx.x, v.co.x); mx.y = max(mx.y, v.co.y); mx.z = max(mx.z, v.co.z)
    wc = (mn + mx) * 0.5
    rad = max(0.05, (mx.z - mn.z) * 0.5)
    rs = 0.34 / rad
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

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    if prev_scene and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)

    return {
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "nodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
        "bodyTris": len(ai_body.data.polygons) if ai_body.name in bpy.data.objects else 0,
    }


if __name__ == "__main__":
    info = prepare_and_export_ai_traffic_car()
    print("[ai-chongqing-car] Done:", json.dumps(info, ensure_ascii=False))
