"""
Blender 5.1 重庆山城街头烟火气高精道具套件雕刻与导出脚本
导出单文件 street_life_props_raw.glb（含 8 个单材质 InstancedMesh 就绪节点，全网格带连续 UV 与烘焙顶点色）：
- Street_BusShelter / Street_BusShelterGlow：重庆现代公交候车亭（弧形雨棚、候车长椅、玻璃背板与发光站牌灯箱）
- Street_HotpotTable / Street_HotpotGlow：山城露天火锅/茶摊（红金八角遮阳伞、木桌、红汤鸳鸯锅、4 张塑料矮凳与伞下暖灯）
- Street_Kiosk / Street_KioskGlow：重庆街头便民报刊/冷饮亭（绿白钢构亭体、挑檐、售货窗与发光门头灯箱）
- Street_TrashBin：蓝绿双分类市政果皮箱
- Street_Bollard：解放碑/花岗岩广场石材防撞球
所有节点底部均向下微延 -0.15m~-0.22m，确保在山城微坡人行道上 100% 扎实落地、零悬空。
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
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "street_life_props_raw.glb"


def _apply_box_uvs(bm: bmesh.types.BMesh, scale: float = 0.5) -> None:
    uv_layer = bm.loops.layers.uv.verify()
    for f in bm.faces:
        nx, ny, nz = abs(f.normal.x), abs(f.normal.y), abs(f.normal.z)
        for loop in f.loops:
            co = loop.vert.co
            if nz >= nx and nz >= ny:
                u, v = co.x * scale, co.y * scale
            elif nx >= ny:
                u, v = co.y * scale, co.z * scale
            else:
                u, v = co.x * scale, co.z * scale
            loop[uv_layer].uv = (u, v)


def _paint(
    col_layer,
    faces: list[bmesh.types.BMFace],
    rgba: tuple[float, float, float, float],
    smooth: bool = False,
) -> None:
    for f in faces:
        f.smooth = smooth
        for loop in f.loops:
            loop[col_layer] = rgba


def _add_box(
    bm: bmesh.types.BMesh,
    col_layer,
    center: tuple[float, float, float],
    size: tuple[float, float, float],
    rgba: tuple[float, float, float, float],
    bevel: float = 0.0,
    rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> None:
    res = bmesh.ops.create_cube(bm, size=1.0)
    verts = res["verts"]
    mat = Matrix.Translation(center) @ Euler(rot_euler, "XYZ").to_matrix().to_4x4() @ Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    bmesh.ops.transform(bm, matrix=mat, verts=verts)
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    _paint(col_layer, faces, rgba, smooth=False)
    if bevel > 0.0:
        edges = list({e for f in faces for e in f.edges})
        bev = bmesh.ops.bevel(bm, geom=edges, offset=bevel, segments=2, affect="EDGES", clamp_overlap=True)
        _paint(col_layer, bev.get("faces", []), rgba, smooth=True)


def _add_cyl(
    bm: bmesh.types.BMesh,
    col_layer,
    center: tuple[float, float, float],
    r1: float,
    r2: float,
    depth: float,
    segs: int,
    rgba: tuple[float, float, float, float],
    rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> None:
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segs,
        radius1=r1,
        radius2=r2,
        depth=depth,
    )
    verts = res["verts"]
    mat = Matrix.Translation(center) @ Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    bmesh.ops.transform(bm, matrix=mat, verts=verts)
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    _paint(col_layer, faces, rgba, smooth=True)


def _add_sphere(
    bm: bmesh.types.BMesh,
    col_layer,
    center: tuple[float, float, float],
    scale: tuple[float, float, float],
    subdiv: int,
    rgba: tuple[float, float, float, float],
) -> None:
    res = bmesh.ops.create_icosphere(bm, subdivisions=subdiv, radius=1.0)
    verts = res["verts"]
    mat = Matrix.Translation(center) @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0))
    bmesh.ops.transform(bm, matrix=mat, verts=verts)
    vset = set(verts)
    faces = [f for f in bm.faces if all(v in vset for v in f.verts)]
    _paint(col_layer, faces, rgba, smooth=True)


def _finalize(sc: bpy.types.Scene, name: str, bm: bmesh.types.BMesh) -> bpy.types.Object:
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    _apply_box_uvs(bm, scale=0.55)
    me = bpy.data.meshes.new(f"{name}_Mesh")
    bm.to_mesh(me)
    bm.free()
    obj = bpy.data.objects.new(name, me)
    sc.collection.objects.link(obj)
    return obj


def _build_bus_shelter(sc: bpy.types.Scene) -> tuple[bpy.types.Object, bpy.types.Object]:
    """重庆现代山城公交候车亭（正面朝向 Blender -Y，即 Three.js +Z 朝向车道）"""
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")
    bm_glow = bmesh.new()
    col_g = bm_glow.loops.layers.color.new("Col")

    frame_dark = (0.16, 0.21, 0.27, 1.0)
    roof_silver = (0.68, 0.74, 0.80, 1.0)
    accent_blue = (0.09, 0.44, 0.72, 1.0)
    bench_steel = (0.58, 0.63, 0.69, 1.0)
    glass_tint = (0.28, 0.40, 0.50, 1.0)

    # 三根主立柱（深嵌 -0.22m 适应微坡人行道）与底座法兰
    for px in (-2.35, 0.55, 2.35):
        _add_box(bm, col, (px, 0.55, 1.24), (0.14, 0.16, 2.92), frame_dark, bevel=0.02)
        _add_box(bm, col, (px, 0.55, -0.02), (0.28, 0.28, 0.24), frame_dark, bevel=0.02)
        # 向前悬挑的弧形斜撑臂
        _add_box(bm, col, (px, -0.05, 2.58), (0.11, 1.55, 0.12), frame_dark, bevel=0.02, rot_euler=(0.08, 0.0, 0.0))

    # 微倾弧形金属雨棚顶盖与重庆公交标志蓝白饰条
    _add_box(bm, col, (0.0, -0.05, 2.74), (5.35, 1.88, 0.12), roof_silver, bevel=0.04, rot_euler=(0.06, 0.0, 0.0))
    _add_box(bm, col, (0.0, -0.96, 2.66), (5.38, 0.12, 0.22), accent_blue, bevel=0.02)

    # 后侧挡风背板（左半部玻璃框 + 右侧广告与公交线路灯箱）
    _add_box(bm, col, (-0.90, 0.55, 1.48), (2.78, 0.06, 1.72), glass_tint)
    _add_box(bm, col, (-0.90, 0.55, 2.34), (2.86, 0.10, 0.08), frame_dark)
    _add_box(bm, col, (-0.90, 0.55, 0.62), (2.86, 0.10, 0.08), frame_dark)

    # 右侧立式公交站牌与广告灯箱外框
    _add_box(bm, col, (1.45, 0.55, 1.38), (1.72, 0.22, 2.10), frame_dark, bevel=0.03)
    # 独立发光灯箱双面面板（公交线路表与暖白广告灯箱）
    _add_box(bm_glow, col_g, (1.45, 0.42, 1.42), (1.48, 0.04, 1.76), (0.88, 0.95, 1.0, 1.0))
    _add_box(bm_glow, col_g, (1.45, 0.68, 1.42), (1.48, 0.04, 1.76), (0.88, 0.95, 1.0, 1.0))
    # 顶檐下方暖白候车照明灯条
    _add_box(bm_glow, col_g, (-0.75, 0.10, 2.64), (2.95, 0.14, 0.05), (1.0, 0.92, 0.72, 1.0))

    # 不锈钢候车长椅
    _add_box(bm, col, (-0.90, 0.18, 0.48), (2.35, 0.44, 0.07), bench_steel, bevel=0.02)
    _add_box(bm, col, (-0.90, 0.38, 0.76), (2.35, 0.06, 0.34), bench_steel, bevel=0.02, rot_euler=(-0.15, 0.0, 0.0))
    for bx in (-1.85, 0.05):
        _add_box(bm, col, (bx, 0.18, 0.16), (0.08, 0.38, 0.64), frame_dark)

    return _finalize(sc, "Street_BusShelter", bm), _finalize(sc, "Street_BusShelterGlow", bm_glow)


def _build_hotpot_table(sc: bpy.types.Scene) -> tuple[bpy.types.Object, bpy.types.Object]:
    """最具重庆街头烟火气的露天红伞火锅/茶摊桌椅组（含八角红金伞、木桌、红汤锅具、4 矮凳与伞下暖灯）"""
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")
    bm_glow = bmesh.new()
    col_g = bm_glow.loops.layers.color.new("Col")

    umbrella_red = (0.76, 0.14, 0.11, 1.0)
    umbrella_gold = (0.88, 0.66, 0.22, 1.0)
    wood_warm = (0.44, 0.27, 0.16, 1.0)
    steel_pole = (0.28, 0.31, 0.36, 1.0)
    pot_brass = (0.76, 0.68, 0.50, 1.0)
    broth_red = (0.66, 0.11, 0.06, 1.0)
    stool_red = (0.78, 0.18, 0.15, 1.0)
    stool_blue = (0.14, 0.38, 0.68, 1.0)

    # 中心立杆与铸铁配重底座（深嵌 -0.18m）
    _add_cyl(bm, col, (0.0, 0.0, 0.01), 0.26, 0.22, 0.38, 12, steel_pole)
    _add_cyl(bm, col, (0.0, 0.0, 1.32), 0.032, 0.032, 2.58, 10, steel_pole)

    # 标志性八角红金遮阳伞盖（顶冠圆锥 + 外垂围裙檐边）
    _add_cyl(bm, col, (0.0, 0.0, 2.40), 1.48, 0.08, 0.56, 8, umbrella_red)
    _add_cyl(bm, col, (0.0, 0.0, 2.08), 1.48, 1.46, 0.14, 8, umbrella_gold)
    _add_sphere(bm, col, (0.0, 0.0, 2.71), (0.07, 0.07, 0.07), 1, umbrella_gold)

    # 伞骨下暖黄氛围串灯环（夜色火锅摊灵魂暖光）
    _add_cyl(bm_glow, col_g, (0.0, 0.0, 2.10), 0.58, 0.58, 0.07, 10, (1.0, 0.78, 0.36, 1.0))

    # 重庆露天木质方桌 + 四角桌腿（深嵌 -0.18m）
    _add_box(bm, col, (0.0, 0.0, 0.76), (1.14, 1.14, 0.07), wood_warm, bevel=0.02)
    for sx in (-0.46, 0.46):
        for sy in (-0.46, 0.46):
            _add_box(bm, col, (sx, sy, 0.29), (0.07, 0.07, 0.94), wood_warm)

    # 桌上九宫格红油火锅与双耳锅盖/蘸料碟
    _add_cyl(bm, col, (0.0, 0.0, 0.86), 0.25, 0.23, 0.14, 14, pot_brass)
    _add_cyl(bm, col, (0.0, 0.0, 0.92), 0.21, 0.21, 0.03, 14, broth_red)
    for ang in (0.6, 2.2, 3.8, 5.4):
        _add_cyl(bm, col, (math.cos(ang) * 0.42, math.sin(ang) * 0.42, 0.82), 0.085, 0.07, 0.04, 10, (0.86, 0.86, 0.82, 1.0))

    # 四周 4 张经典重庆红/蓝塑料方矮凳
    stool_specs = [
        (0.0, -0.82, stool_red),
        (0.0, 0.82, stool_blue),
        (-0.82, 0.0, stool_blue),
        (0.82, 0.0, stool_red),
    ]
    for sx, sy, scol in stool_specs:
        _add_box(bm, col, (sx, sy, 0.45), (0.34, 0.34, 0.05), scol, bevel=0.015)
        for lx in (-0.12, 0.12):
            for ly in (-0.12, 0.12):
                _add_box(bm, col, (sx + lx, sy + ly, 0.14), (0.045, 0.045, 0.62), scol)

    return _finalize(sc, "Street_HotpotTable", bm), _finalize(sc, "Street_HotpotGlow", bm_glow)


def _build_kiosk(sc: bpy.types.Scene) -> tuple[bpy.types.Object, bpy.types.Object]:
    """重庆老城便民报刊/冷饮小卖亭（绿白钢构、斜挑遮阳檐、发光售货窗与顶部灯箱）"""
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")
    bm_glow = bmesh.new()
    col_g = bm_glow.loops.layers.color.new("Col")

    kiosk_green = (0.11, 0.38, 0.27, 1.0)
    kiosk_cream = (0.88, 0.85, 0.78, 1.0)
    trim_dark = (0.16, 0.20, 0.24, 1.0)
    awning_red = (0.72, 0.18, 0.14, 1.0)

    # 基座与下部绿漆钢板墙体（深嵌 -0.22m）
    _add_box(bm, col, (0.0, 0.0, 0.42), (3.10, 2.02, 1.28), kiosk_green, bevel=0.04)
    # 上部框架立柱与背墙
    _add_box(bm, col, (0.0, 0.90, 1.65), (3.10, 0.22, 1.26), kiosk_cream, bevel=0.03)
    for sx in (-1.46, 1.46):
        _add_box(bm, col, (sx, 0.0, 1.65), (0.18, 2.02, 1.26), kiosk_green, bevel=0.02)

    # 前售货台板与斜挑雨棚（正面 -Y 朝向步行街）
    _add_box(bm, col, (0.0, -1.16, 1.02), (2.72, 0.36, 0.08), kiosk_cream, bevel=0.02)
    _add_box(bm, col, (0.0, -1.36, 2.18), (3.24, 0.88, 0.12), awning_red, bevel=0.03, rot_euler=(-0.22, 0.0, 0.0))

    # 顶盖、装饰檐带与顶部广告灯箱框
    _add_box(bm, col, (0.0, 0.0, 2.38), (3.34, 2.26, 0.24), trim_dark, bevel=0.05)
    _add_box(bm, col, (0.0, -0.78, 2.74), (2.68, 0.28, 0.56), kiosk_green, bevel=0.03)

    # 发光内部售货窗（暖黄灯光）与顶部招牌灯箱
    _add_box(bm_glow, col_g, (0.0, -0.92, 1.62), (2.56, 0.08, 1.04), (1.0, 0.88, 0.58, 1.0))
    _add_box(bm_glow, col_g, (0.0, -0.94, 2.74), (2.46, 0.04, 0.42), (0.98, 0.92, 0.72, 1.0))

    return _finalize(sc, "Street_Kiosk", bm), _finalize(sc, "Street_KioskGlow", bm_glow)


def _build_trash_bin(sc: bpy.types.Scene) -> bpy.types.Object:
    """重庆市政蓝绿双分类不锈钢果皮箱"""
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")

    steel_body = (0.34, 0.38, 0.44, 1.0)
    bin_blue = (0.12, 0.45, 0.76, 1.0)
    bin_green = (0.14, 0.52, 0.34, 1.0)
    slot_dark = (0.10, 0.12, 0.15, 1.0)

    _add_box(bm, col, (0.0, 0.0, 0.40), (1.00, 0.46, 1.10), steel_body, bevel=0.03)
    _add_box(bm, col, (-0.24, -0.24, 0.52), (0.42, 0.04, 0.68), bin_blue, bevel=0.01)
    _add_box(bm, col, (0.24, -0.24, 0.52), (0.42, 0.04, 0.68), bin_green, bevel=0.01)
    for bx in (-0.24, 0.24):
        _add_box(bm, col, (bx, -0.25, 0.82), (0.32, 0.05, 0.14), slot_dark)
    _add_box(bm, col, (0.0, 0.0, 1.04), (1.08, 0.54, 0.12), steel_body, bevel=0.04)

    return _finalize(sc, "Street_TrashBin", bm)


def _build_bollard(sc: bpy.types.Scene) -> bpy.types.Object:
    """花岗岩步行街石材防撞球（带深灰石座与反光装饰环）"""
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")

    granite_light = (0.76, 0.75, 0.72, 1.0)
    granite_base = (0.34, 0.36, 0.39, 1.0)
    ring_gold = (0.82, 0.66, 0.28, 1.0)

    _add_cyl(bm, col, (0.0, 0.0, 0.02), 0.28, 0.25, 0.36, 14, granite_base)
    _add_cyl(bm, col, (0.0, 0.0, 0.21), 0.24, 0.24, 0.04, 14, ring_gold)
    _add_sphere(bm, col, (0.0, 0.0, 0.44), (0.27, 0.27, 0.26), 2, granite_light)

    return _finalize(sc, "Street_Bollard", bm)


def build_and_export_street_life_props() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("CQ_StreetLifeProps_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQ_StreetLifeProps_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    prefixes = (
        "Street_BusShelter",
        "Street_HotpotTable",
        "Street_HotpotGlow",
        "Street_Kiosk",
        "Street_TrashBin",
        "Street_Bollard",
    )
    for pref in prefixes:
        for obj in [o for o in bpy.data.objects if o.name.startswith(pref)]:
            bpy.data.objects.remove(obj, do_unlink=True)
        for me in [m for m in bpy.data.meshes if m.name.startswith(pref)]:
            bpy.data.meshes.remove(me, do_unlink=True)

    shelter, shelter_glow = _build_bus_shelter(sc)
    hotpot, hotpot_glow = _build_hotpot_table(sc)
    kiosk, kiosk_glow = _build_kiosk(sc)
    trash = _build_trash_bin(sc)
    bollard = _build_bollard(sc)

    bpy.context.view_layer.update()
    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_GLB_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_attributes=True,
        export_materials="NONE",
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
        "polys": {
            "Street_BusShelter": len(shelter.data.polygons),
            "Street_BusShelterGlow": len(shelter_glow.data.polygons),
            "Street_HotpotTable": len(hotpot.data.polygons),
            "Street_HotpotGlow": len(hotpot_glow.data.polygons),
            "Street_Kiosk": len(kiosk.data.polygons),
            "Street_KioskGlow": len(kiosk_glow.data.polygons),
            "Street_TrashBin": len(trash.data.polygons),
            "Street_Bollard": len(bollard.data.polygons),
        },
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[street-life-props]", json.dumps(build_and_export_street_life_props(), ensure_ascii=False))
