"""
Blender 5.1 重庆 414 栋建筑屋顶天台工业生态套件雕刻与导出脚本
导出单文件 rooftop_props_raw.glb，包含 5 个单材质高精节点（供前端 5 次 InstancedMesh 合批渲染全城天台）：
- Roof_WaterTank：重庆标志性不锈钢卧式储水箱（半球封头、三道箍圈、工字钢托架、检修口与进出水管）
- Roof_AcUnit：商用中央空调室外冷水机组（百叶风栅、双顶部圆形风机罩与扇叶、减振底槽钢）
- Roof_Penthouse：屋顶电梯机房/楼梯间小亭（压顶檐口、防火钢门框、侧百叶通气窗）
- Roof_BeaconMast：摩天玻璃塔楼屋顶三脚钢构通信天线桅杆与微波锅
- Roof_BeaconBulb：天线顶端航空障碍红闪灯球（独立合批支持昼夜亮度联动）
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
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "rooftop_props_raw.glb"


def _apply_box_uvs(bm: bmesh.types.BMesh, scale: float = 0.45) -> None:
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


def _paint_faces(
    bm: bmesh.types.BMesh,
    col_layer,
    faces: list[bmesh.types.BMFace],
    rgba: tuple[float, float, float, float],
    smooth: bool = False,
) -> None:
    for f in faces:
        f.smooth = smooth
        for loop in f.loops:
            loop[col_layer] = rgba


def _add_colored_box(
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
    scale_m = Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m @ scale_m, verts=verts)

    vert_set = set(verts)
    faces = [f for f in bm.faces if all(v in vert_set for v in f.verts)]
    _paint_faces(bm, col_layer, faces, rgba, smooth=False)

    if bevel > 0.0:
        edges = list({e for f in faces for e in f.edges})
        bev = bmesh.ops.bevel(bm, geom=edges, offset=bevel, segments=2, affect="EDGES", clamp_overlap=True)
        _paint_faces(bm, col_layer, bev.get("faces", []), rgba, smooth=True)


def _add_colored_cyl(
    bm: bmesh.types.BMesh,
    col_layer,
    center: tuple[float, float, float],
    radius1: float,
    radius2: float,
    depth: float,
    segments: int,
    rgba: tuple[float, float, float, float],
    rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> None:
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius1,
        radius2=radius2,
        depth=depth,
    )
    verts = res["verts"]
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m, verts=verts)
    vert_set = set(verts)
    faces = [f for f in bm.faces if all(v in vert_set for v in f.verts)]
    _paint_faces(bm, col_layer, faces, rgba, smooth=True)


def _add_colored_sphere(
    bm: bmesh.types.BMesh,
    col_layer,
    center: tuple[float, float, float],
    scale: tuple[float, float, float],
    subdivisions: int,
    rgba: tuple[float, float, float, float],
) -> None:
    res = bmesh.ops.create_icosphere(bm, subdivisions=subdivisions, radius=1.0)
    verts = res["verts"]
    mat = Matrix.Translation(center) @ Matrix.Diagonal((scale[0], scale[1], scale[2], 1.0))
    bmesh.ops.transform(bm, matrix=mat, verts=verts)
    vert_set = set(verts)
    faces = [f for f in bm.faces if all(v in vert_set for v in f.verts)]
    _paint_faces(bm, col_layer, faces, rgba, smooth=True)


def _finalize_obj(sc: bpy.types.Scene, name: str, bm: bmesh.types.BMesh, uv_scale: float = 0.45) -> bpy.types.Object:
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    _apply_box_uvs(bm, scale=uv_scale)
    me = bpy.data.meshes.new(f"{name}_Mesh")
    bm.to_mesh(me)
    bm.free()
    obj = bpy.data.objects.new(name, me)
    sc.collection.objects.link(obj)
    return obj


def _build_water_tank(sc: bpy.types.Scene) -> bpy.types.Object:
    """重庆居民楼与写字楼天台常见的不锈钢卧式储水箱"""
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")

    steel_bright = (0.78, 0.83, 0.88, 1.0)
    steel_ring = (0.58, 0.64, 0.70, 1.0)
    steel_frame = (0.28, 0.32, 0.37, 1.0)
    pipe_blue = (0.24, 0.42, 0.56, 1.0)

    # 不锈钢卧式罐体主筒 + 两端圆弧半球封头
    _add_colored_cyl(bm, col, (0.0, 0.0, 1.24), 0.68, 0.68, 2.25, 18, steel_bright, (0.0, math.pi * 0.5, 0.0))
    for sx in (-1.12, 1.12):
        _add_colored_sphere(bm, col, (sx, 0.0, 1.24), (0.26, 0.67, 0.67), 2, steel_bright)
    # 三道不锈钢加强箍圈
    for rx in (-0.72, 0.0, 0.72):
        _add_colored_cyl(bm, col, (rx, 0.0, 1.24), 0.715, 0.715, 0.09, 18, steel_ring, (0.0, math.pi * 0.5, 0.0))
    # 顶部人孔检修盖与通气弯管
    _add_colored_cyl(bm, col, (0.0, 0.0, 1.98), 0.24, 0.24, 0.16, 12, steel_ring)
    _add_colored_cyl(bm, col, (0.58, 0.0, 2.02), 0.06, 0.06, 0.30, 8, pipe_blue)
    # 侧端供水立管直插楼顶（深嵌 -0.08m 防悬空）
    _add_colored_cyl(bm, col, (-1.28, 0.28, 0.54), 0.075, 0.075, 1.26, 8, pipe_blue)

    # 焊接工字钢托架底脚（深嵌 -0.08m 确保 0 悬空）
    for sx in (-0.74, 0.74):
        _add_colored_box(bm, col, (sx, 0.0, 0.38), (0.16, 1.18, 0.92), steel_frame, bevel=0.02)
        _add_colored_box(bm, col, (sx, 0.0, 0.02), (0.30, 1.38, 0.18), steel_frame, bevel=0.02)
    _add_colored_box(bm, col, (0.0, 0.0, 0.20), (1.58, 0.12, 0.14), steel_frame)

    return _finalize_obj(sc, "Roof_WaterTank", bm)


def _build_ac_unit(sc: bpy.types.Scene) -> bpy.types.Object:
    """商用模块化天台中央空调外机（含散热百叶、双顶风机罩与防振底座）"""
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")

    body_light = (0.72, 0.75, 0.78, 1.0)
    louver_dark = (0.18, 0.22, 0.26, 1.0)
    trim_mid = (0.42, 0.46, 0.52, 1.0)

    # 防振底槽钢座（深嵌 -0.08m）
    for sy in (-0.52, 0.52):
        _add_colored_box(bm, col, (0.0, sy, 0.06), (2.48, 0.14, 0.26), trim_mid, bevel=0.02)
    # 镀锌烤漆主机箱体
    _add_colored_box(bm, col, (0.0, 0.0, 0.80), (2.36, 1.18, 1.26), body_light, bevel=0.05)
    # 侧向散热百叶凹窗与多道格栅条
    for sy in (-0.60, 0.60):
        _add_colored_box(bm, col, (0.0, sy, 0.82), (2.06, 0.04, 0.86), louver_dark)
        for gz in (0.52, 0.72, 0.92, 1.12):
            _add_colored_box(bm, col, (0.0, sy * 1.02, gz), (2.08, 0.04, 0.04), trim_mid)
    for sx in (-1.19, 1.19):
        _add_colored_box(bm, col, (sx, 0.0, 0.82), (0.04, 0.86, 0.86), louver_dark)

    # 顶部双圆形风机风筒、黑色扇井与十字护网
    for fx in (-0.56, 0.56):
        _add_colored_cyl(bm, col, (fx, 0.0, 1.48), 0.44, 0.42, 0.16, 16, trim_mid)
        _add_colored_cyl(bm, col, (fx, 0.0, 1.50), 0.37, 0.37, 0.14, 14, louver_dark)
        _add_colored_cyl(bm, col, (fx, 0.0, 1.54), 0.10, 0.10, 0.08, 10, body_light)
        _add_colored_box(bm, col, (fx, 0.0, 1.57), (0.76, 0.04, 0.03), body_light)
        _add_colored_box(bm, col, (fx, 0.0, 1.57), (0.04, 0.76, 0.03), body_light)

    return _finalize_obj(sc, "Roof_AcUnit", bm)


def _build_penthouse(sc: bpy.types.Scene) -> bpy.types.Object:
    """建筑屋顶电梯机房/楼梯间出屋面核心筒小亭"""
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")

    wall_concrete = (0.56, 0.57, 0.59, 1.0)
    coping_light = (0.72, 0.73, 0.75, 1.0)
    roof_dark = (0.30, 0.33, 0.37, 1.0)
    door_steel = (0.20, 0.24, 0.29, 1.0)

    # 主混凝土机房体量（深嵌 -0.10m 防坡面微差悬空）
    _add_colored_box(bm, col, (0.0, 0.0, 1.55), (5.0, 3.8, 3.30), wall_concrete, bevel=0.06)
    # 顶部悬挑滴水防水檐口与浅女儿墙压顶
    _add_colored_box(bm, col, (0.0, 0.0, 3.24), (5.32, 4.12, 0.24), coping_light, bevel=0.04)
    _add_colored_box(bm, col, (0.0, 0.0, 3.38), (4.86, 3.66, 0.10), roof_dark)
    # 屋顶排风帽与避雷针基座
    _add_colored_box(bm, col, (1.45, 0.85, 3.68), (0.76, 0.76, 0.54), coping_light, bevel=0.03)
    # 正面钢质防火出屋面门与雨披
    _add_colored_box(bm, col, (-0.85, 1.92, 1.12), (1.16, 0.12, 2.24), door_steel, bevel=0.02)
    _add_colored_box(bm, col, (-0.85, 2.15, 2.32), (1.46, 0.58, 0.12), coping_light, bevel=0.02)
    # 侧面百叶通风口与检修管道
    for sy in (-1.92, 1.92):
        _add_colored_box(bm, col, (1.05, sy, 2.38), (1.55, 0.08, 0.62), door_steel)
    for sx in (-2.52, 2.52):
        _add_colored_box(bm, col, (sx, 0.0, 2.38), (0.08, 1.85, 0.62), door_steel)

    return _finalize_obj(sc, "Roof_Penthouse", bm)


def _build_beacon_mast(sc: bpy.types.Scene) -> tuple[bpy.types.Object, bpy.types.Object]:
    """超高层玻璃塔楼屋顶通信天线桅杆 + 独立发光航空障碍红灯球"""
    bm_mast = bmesh.new()
    col_m = bm_mast.loops.layers.color.new("Col")
    steel_light = (0.76, 0.80, 0.85, 1.0)
    steel_red = (0.78, 0.22, 0.18, 1.0)
    steel_base = (0.34, 0.38, 0.44, 1.0)

    # 混凝土配重底座与三脚斜撑
    _add_colored_box(bm_mast, col_m, (0.0, 0.0, 0.18), (1.35, 1.35, 0.52), steel_base, bevel=0.04)
    for k in range(3):
        ang = k * (2.0 * math.pi / 3.0)
        cx, cy = math.cos(ang) * 0.42, math.sin(ang) * 0.42
        _add_colored_cyl(
            bm_mast,
            col_m,
            (cx, cy, 1.45),
            0.055,
            0.04,
            2.45,
            6,
            steel_light,
            (-math.sin(ang) * 0.24, math.cos(ang) * 0.24, 0.0),
        )
    # 红白航空涂装变径主桅杆 + 微波通信圆盘
    _add_colored_cyl(bm_mast, col_m, (0.0, 0.0, 2.10), 0.14, 0.11, 3.60, 10, steel_light)
    _add_colored_cyl(bm_mast, col_m, (0.0, 0.0, 4.90), 0.11, 0.08, 2.05, 10, steel_red)
    _add_colored_cyl(bm_mast, col_m, (0.0, 0.0, 6.65), 0.08, 0.045, 1.55, 8, steel_light)
    for ang, dz in ((0.4, 3.85), (2.5, 4.65)):
        _add_colored_cyl(
            bm_mast,
            col_m,
            (math.cos(ang) * 0.34, math.sin(ang) * 0.34, dz),
            0.34,
            0.28,
            0.14,
            12,
            steel_light,
            (math.pi * 0.5, 0.0, ang + math.pi * 0.5),
        )
    mast_obj = _finalize_obj(sc, "Roof_BeaconMast", bm_mast)

    # 独立航空障碍红灯球（顶点位置与桅杆顶部 z=7.55m 严格对齐，共用同实例矩阵即可零开销发光）
    bm_bulb = bmesh.new()
    col_b = bm_bulb.loops.layers.color.new("Col")
    _add_colored_sphere(bm_bulb, col_b, (0.0, 0.0, 7.55), (0.24, 0.24, 0.26), 2, (1.0, 0.22, 0.18, 1.0))
    bulb_obj = _finalize_obj(sc, "Roof_BeaconBulb", bm_bulb)
    return mast_obj, bulb_obj


def build_and_export_rooftop_props() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("CQ_RooftopProps_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQ_RooftopProps_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    for stale_prefix in ("Roof_WaterTank", "Roof_AcUnit", "Roof_Penthouse", "Roof_BeaconMast", "Roof_BeaconBulb"):
        for obj in [o for o in bpy.data.objects if o.name == stale_prefix or o.name.startswith(f"{stale_prefix}.")]:
            bpy.data.objects.remove(obj, do_unlink=True)
        for me in [m for m in bpy.data.meshes if m.name.startswith(stale_prefix)]:
            bpy.data.meshes.remove(me, do_unlink=True)

    tank = _build_water_tank(sc)
    ac = _build_ac_unit(sc)
    pent = _build_penthouse(sc)
    mast, bulb = _build_beacon_mast(sc)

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
            "Roof_WaterTank": len(tank.data.polygons),
            "Roof_AcUnit": len(ac.data.polygons),
            "Roof_Penthouse": len(pent.data.polygons),
            "Roof_BeaconMast": len(mast.data.polygons),
            "Roof_BeaconBulb": len(bulb.data.polygons),
        },
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[rooftop-props]", json.dumps(build_and_export_rooftop_props(), ensure_ascii=False))
