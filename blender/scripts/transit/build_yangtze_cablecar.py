"""
Blender 5.1 重庆长江索道（空中客车红白轿厢、跨江门架支塔与北岸观景站台）自动化建模与 GLB 导出脚本
坐标系约定：Blender +Z 向上、-Y 为车体/轿厢前进方向（导出 export_yup=True 后对应 Three.js +Z 前进、+Y 向上）
"""

import json
import math
import struct
from pathlib import Path
import bmesh
import bpy
from mathutils import Euler, Matrix, Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "yangtze_cablecar_raw.glb"


def _make_pbr_mat(
    name: str,
    base_color: tuple[float, float, float, float],
    roughness: float,
    metallic: float,
    emission: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = base_color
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


def _add_cylinder(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    radius: float,
    depth: float,
    segments: int,
    mat_idx: int,
    rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> None:
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius,
        depth=depth,
    )
    verts = res["verts"]
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m, verts=verts)
    vert_set = set(verts)
    for f in bm.faces:
        if all(v in vert_set for v in f.verts):
            f.material_index = mat_idx
            f.smooth = True


def _build_cablecar_cabin(sc: bpy.types.Scene, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """
    构建重庆长江索道标志性红白复古全景轿厢
    原点 (0,0,0) 精准置于顶部承载索滑轮组中心，轿厢向下垂吊（z ∈ [-4.45, 0.25]），便于索道运行时绕索心自然摆动
    """
    bm = bmesh.new()
    # 材质索引: 0=red, 1=ivory, 2=steel, 3=glass, 4=warm_glow, 5=gold, 6=beacon
    # 承载索顶部 8 轮行走小车（Trolley）与双承载索导向轮
    _add_box(bm, (0.0, 0.0, 0.14), (0.58, 3.6, 0.24), 2, bevel=0.03)
    for sy in (-1.35, -0.55, 0.55, 1.35):
        for sx in (-0.26, 0.26):
            _add_cylinder(bm, (sx, sy, 0.02), 0.14, 0.08, 12, 2, (0.0, math.pi * 0.5, 0.0))

    # 鹅颈型双钢桁吊臂（连接滑轮组与轿厢顶梁）
    _add_box(bm, (0.0, 0.0, -0.22), (0.36, 0.44, 0.48), 2, bevel=0.02)
    for sy in (-0.92, 0.92):
        _add_box(bm, (0.0, sy * 0.48, -0.92), (0.18, 0.18, 1.45), 2, rot_euler=(sy * 0.42, 0.0, 0.0))
    _add_box(bm, (0.0, 0.0, -1.62), (0.34, 2.35, 0.22), 2, bevel=0.02)
    _add_box(bm, (0.0, 0.0, -1.78), (2.25, 5.4, 0.16), 1, bevel=0.04)

    # 轿厢主车顶盖与空调罩（象牙白 + 朱红边条）
    _add_box(bm, (0.0, 0.0, -1.94), (2.78, 6.45, 0.24), 1, bevel=0.08)
    _add_box(bm, (0.0, 0.0, -1.76), (1.35, 2.4, 0.18), 1, bevel=0.04)

    # 轿厢下半部标志性长江索道朱红裙围与鎏金腰线
    _add_box(bm, (0.0, 0.0, -3.72), (2.82, 6.55, 1.18), 0, bevel=0.09)
    _add_box(bm, (0.0, 0.0, -3.14), (2.87, 6.6, 0.11), 5, bevel=0.02)
    _add_box(bm, (0.0, 0.0, -4.34), (2.56, 6.18, 0.14), 2, bevel=0.03)

    # 360° 全景观景玻璃幕墙与细腻金属窗柱
    _add_box(bm, (0.0, 0.0, -2.56), (2.72, 6.32, 1.12), 3, bevel=0.04)
    # 内部温暖灯光箱体（暮色下透过玻璃与窗柱形成温暖通透的车厢灯火）
    _add_box(bm, (0.0, 0.0, -2.56), (2.42, 5.9, 0.94), 4)
    # 四角立柱与两侧门窗竖框
    for sx in (-1.37, 1.37):
        for sy in (-3.14, -1.55, 0.0, 1.55, 3.14):
            _add_box(bm, (sx, sy, -2.56), (0.12, 0.14, 1.18), 0 if abs(sy) > 2.5 else 1)
    # 前后端面中柱与车头照明灯
    for sy in (-3.22, 3.22):
        _add_box(bm, (0.0, sy, -2.56), (0.14, 0.12, 1.18), 1)
        for sx in (-0.82, 0.82):
            _add_box(bm, (sx, sy * 1.02, -3.38), (0.34, 0.08, 0.16), 4)

    # 轿厢底部防撞缓冲梁与防风稳定尾翼饰件
    _add_box(bm, (0.0, -3.32, -3.95), (2.2, 0.12, 0.16), 2, bevel=0.02)
    _add_box(bm, (0.0, 3.32, -3.95), (2.2, 0.12, 0.16), 2, bevel=0.02)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("CableCar_Cabin_Mesh")
    bm.to_mesh(me)
    bm.free()

    for key in ("red", "ivory", "steel", "glass", "warm_glow", "gold", "beacon"):
        me.materials.append(mats[key])

    obj = bpy.data.objects.new("CableCar_Cabin", me)
    sc.collection.objects.link(obj)
    return obj


def _build_cableway_pylon(sc: bpy.types.Scene, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """
    构建长江索道江岸门式钢混支塔（底部 z=0 落地，鞍座顶部 z=34.0m，双向索道间距 ±3.6m）
    """
    bm = bmesh.new()
    # 材质索引: 0=concrete, 1=steel, 2=red, 3=beacon
    # 宽厚混凝土基座承台（向下延伸至 z=-8m 防止重庆江岸陡坡悬空）
    _add_box(bm, (0.0, 0.0, -3.0), (12.8, 5.4, 10.0), 0, bevel=0.18)

    # 左右斜倾变截面钢混主塔腿（底部宽 ±4.8m，顶部收拢至 ±3.2m）
    for sx in (-1.0, 1.0):
        _add_box(
            bm,
            (sx * 4.0, 0.0, 17.0),
            (1.65, 2.35, 34.5),
            0,
            bevel=0.12,
            rot_euler=(0.0, sx * -0.048, 0.0),
        )
        # 外侧钢结构检修爬梯护笼
        _add_box(bm, (sx * 4.95, 0.0, 16.0), (0.28, 0.72, 31.0), 1)

    # 三道水平混凝土联系横梁与 X 型钢斜撑
    for hz in (10.5, 21.5, 32.8):
        span_w = 10.6 - hz * 0.08
        _add_box(bm, (0.0, 0.0, hz), (span_w, 1.9, 1.45), 0, bevel=0.08)

    for z_mid in (16.0, 27.0):
        _add_box(bm, (0.0, 0.0, z_mid), (0.38, 0.38, 12.2), 1, rot_euler=(0.0, 0.64, 0.0))
        _add_box(bm, (0.0, 0.0, z_mid), (0.38, 0.38, 12.2), 1, rot_euler=(0.0, -0.64, 0.0))

    # 顶部悬挑钢箱索道鞍座横臂（左右 ±3.6m 精确承托往返两条主索）
    _add_box(bm, (0.0, 0.0, 34.15), (12.4, 3.1, 1.15), 1, bevel=0.08)
    _add_box(bm, (0.0, 0.0, 34.82), (12.6, 0.55, 0.32), 2)
    for sx in (-3.6, 3.6):
        _add_box(bm, (sx, 0.0, 34.95), (0.85, 5.2, 0.65), 1, bevel=0.06)
        # 顶翼航空红闪障碍灯
        _add_cylinder(bm, (sx * 1.55, 0.0, 35.8), 0.24, 0.45, 10, 3)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("Cableway_Pylon_Mesh")
    bm.to_mesh(me)
    bm.free()
    for key in ("concrete", "steel", "red", "beacon"):
        me.materials.append(mats[key])

    obj = bpy.data.objects.new("Cableway_Pylon", me)
    sc.collection.objects.link(obj)
    return obj


def _build_cableway_station(sc: bpy.types.Scene, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """
    构建重庆长江索道站房（承台向下延伸 -10m 稳固扎入山坡，顶部设有大跨度拱形遮雨棚与朱红檐口）
    """
    bm = bmesh.new()
    # 材质索引: 0=concrete, 1=steel, 2=red, 3=glass, 4=warm_glow, 5=gold
    # 阶梯式站房底座与候车大厅主体
    _add_box(bm, (0.0, 2.2, -5.0), (16.2, 16.8, 10.0), 0, bevel=0.14)
    _add_box(bm, (0.0, 4.6, 3.4), (15.6, 11.2, 6.8), 0, bevel=0.12)
    # 临江全景落地窗与暖色站厅室内照明
    _add_box(bm, (0.0, -0.8, 3.4), (13.4, 0.6, 4.6), 3)
    _add_box(bm, (0.0, -0.2, 3.4), (12.8, 1.0, 4.1), 4)

    # 标志性朱红鎏金门楣匾额梁与悬挑站台钢雨棚（伸出江岸接驳轿厢）
    _add_box(bm, (0.0, -1.2, 6.95), (16.4, 2.2, 1.25), 2, bevel=0.06)
    _add_box(bm, (0.0, -1.2, 7.62), (16.6, 2.3, 0.22), 5)
    _add_box(bm, (0.0, -3.5, 8.2), (15.4, 15.8, 0.45), 1, bevel=0.06)

    # 左右站台立柱与索道驱动机房锚固架
    for sx in (-6.8, 6.8):
        for sy in (-9.6, -4.2, 1.2):
            _add_box(bm, (sx, sy, 4.1), (0.65, 0.65, 8.2), 1)
    for sx in (-3.6, 3.6):
        _add_box(bm, (sx, -8.5, 7.1), (1.15, 3.6, 0.9), 1, bevel=0.05)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("Cableway_Station_Mesh")
    bm.to_mesh(me)
    bm.free()
    for key in ("concrete", "steel", "red", "glass", "warm_glow", "gold"):
        me.materials.append(mats[key])

    obj = bpy.data.objects.new("Cableway_Station", me)
    sc.collection.objects.link(obj)
    return obj


def build_and_export_yangtze_cablecar() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("YangtzeCableway_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("YangtzeCableway_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    mats = {
        "red": _make_pbr_mat("Mat_CableCar_Crimson", (0.76, 0.13, 0.11, 1.0), 0.28, 0.24),
        "ivory": _make_pbr_mat("Mat_CableCar_Ivory", (0.91, 0.89, 0.84, 1.0), 0.34, 0.12),
        "steel": _make_pbr_mat("Mat_Cableway_Steel", (0.20, 0.24, 0.29, 1.0), 0.44, 0.72),
        "concrete": _make_pbr_mat("Mat_Cableway_Concrete", (0.48, 0.49, 0.51, 1.0), 0.86, 0.05),
        "glass": _make_pbr_mat("Mat_CableCar_Glass", (0.05, 0.09, 0.14, 1.0), 0.08, 0.48),
        "warm_glow": _make_pbr_mat(
            "Mat_CableCar_WarmGlow",
            (0.98, 0.84, 0.55, 1.0),
            0.25,
            0.05,
            emission=(1.0, 0.76, 0.36, 1.0),
            emission_strength=1.45,
        ),
        "gold": _make_pbr_mat("Mat_CableCar_Gold", (0.86, 0.66, 0.24, 1.0), 0.28, 0.78),
        "beacon": _make_pbr_mat(
            "Mat_Cableway_Beacon",
            (0.96, 0.18, 0.14, 1.0),
            0.2,
            0.1,
            emission=(1.0, 0.16, 0.12, 1.0),
            emission_strength=3.2,
        ),
    }

    cabin = _build_cablecar_cabin(sc, mats)
    pylon = _build_cableway_pylon(sc, mats)
    station = _build_cableway_station(sc, mats)

    bpy.context.view_layer.update()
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

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    info = {
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "nodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
        "cabinPolys": len(cabin.data.polygons),
        "pylonPolys": len(pylon.data.polygons),
        "stationPolys": len(station.data.polygons),
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[yangtze-cablecar]", json.dumps(build_and_export_yangtze_cablecar(), ensure_ascii=False))
