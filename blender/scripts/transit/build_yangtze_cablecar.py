"""
Blender 5.1 重庆长江索道（高精全景红白轿厢、门式钢混支塔与新华路弧顶玻璃钢结构站房）建模与 GLB 导出脚本
坐标系约定：Blender +Z 向上、-Y 为面向长江/索道出站正向（export_yup=True 导出后对应 Three.js +Y 向上、+Z 前进）
保留精准节点与挂载契约：
- CableCar_Cabin：原点 (0,0,0) 精准位于承载索滑轮小车中心，轿厢向下垂挂至 z=-4.45m
- Cableway_Pylon：塔脚落地 z=0，双承载索鞍座顶高 z=34.15m，横向间距 ±3.6m
- Cableway_Station：四面精装（+Y 临街巴渝拱廊正门入口与发光招牌位 / -Y 临江 7 榀弧形玻璃钢桁架站台雨棚与驱动大轮）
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
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "yangtze_cablecar_raw.glb"


def _make_pbr_mat(
    name: str,
    base_color: tuple[float, float, float, float],
    roughness: float,
    metallic: float,
    emission: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if alpha < 0.99:
        bsdf.inputs["Alpha"].default_value = alpha
        mat.blend_method = "BLEND"
    if emission is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = emission
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def _apply_box_uvs(bm: bmesh.types.BMesh, scale: float = 0.32) -> None:
    """为所有面投影连续三轴盒式 UV，杜绝 WebGPU uv 属性告警"""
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


def _add_box(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    size: tuple[float, float, float],
    mat_idx: int,
    bevel: float = 0.0,
    rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
    segments: int = 2,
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
            segments=segments,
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


def _add_arch_rib(
    bm: bmesh.types.BMesh,
    y_pos: float,
    half_span: float,
    z_spring: float,
    rise: float,
    tube_w: float,
    tube_h: float,
    segs: int,
    mat_idx: int,
) -> None:
    """构建横跨站台的优雅圆弧钢拱桁架肋条"""
    pts: list[tuple[float, float]] = []
    for i in range(segs + 1):
        t = i / segs
        ang = math.pi * t
        px = -math.cos(ang) * half_span
        pz = z_spring + math.sin(ang) * rise
        pts.append((px, pz))

    for i in range(segs):
        x0, z0 = pts[i]
        x1, z1 = pts[i + 1]
        mx, mz = (x0 + x1) * 0.5, (z0 + z1) * 0.5
        dx, dz = x1 - x0, z1 - z0
        seg_len = math.hypot(dx, dz) + 0.06
        pitch_y = -math.atan2(dz, dx)
        _add_box(bm, (mx, y_pos, mz), (seg_len, tube_w, tube_h), mat_idx, bevel=0.02, rot_euler=(0.0, pitch_y, 0.0))


def _build_cablecar_cabin(sc: bpy.types.Scene, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """
    高精重庆长江索道“空中客车”复古全景轿厢
    - 12 轮双排滑轮行走小车 + 液压减震油缸 + 双桁架鹅颈吊臂 + 车顶维修护栏与双空调罩
    - 圆润倒角梯形复古朱红/象牙白车体 + 鎏金双腰线 + 可见内构扶手杆/顶灯带 + 复古双圆头灯
    """
    bm = bmesh.new()
    # 材质索引: 0=red, 1=ivory, 2=steel, 3=glass, 4=warm_glow, 5=gold, 6=beacon, 7=chrome, 8=dark_frame

    # 12 轮双排承载索行走小车（Trolley）与防脱轨夹板
    _add_box(bm, (0.0, 0.0, 0.16), (0.64, 4.10, 0.24), 2, bevel=0.04)
    _add_box(bm, (0.0, 0.0, 0.30), (0.34, 4.25, 0.10), 8, bevel=0.02)
    for sy in (-1.68, -1.02, -0.34, 0.34, 1.02, 1.68):
        for sx in (-0.28, 0.28):
            _add_cylinder(bm, (sx, sy, 0.02), 0.15, 0.08, 12, 7, (0.0, math.pi * 0.5, 0.0))
            _add_cylinder(bm, (sx * 1.18, sy, 0.02), 0.06, 0.10, 8, 2, (0.0, math.pi * 0.5, 0.0))

    # 中心铰接减震器与双桁架镂空鹅颈吊臂
    _add_box(bm, (0.0, 0.0, -0.22), (0.44, 0.62, 0.50), 2, bevel=0.03)
    for sy in (-0.36, 0.36):
        _add_cylinder(bm, (0.0, sy, -0.42), 0.055, 0.56, 8, 7, (sy * 0.75, 0.0, 0.0))
    for sy in (-1.05, 1.05):
        _add_box(bm, (0.0, sy * 0.50, -0.92), (0.20, 0.20, 1.52), 2, bevel=0.02, rot_euler=(sy * 0.44, 0.0, 0.0))
        _add_box(bm, (0.0, sy * 0.34, -0.95), (0.10, 0.10, 1.30), 7, rot_euler=(sy * 0.26, 0.0, 0.0))
    _add_box(bm, (0.0, 0.0, -1.58), (0.42, 2.65, 0.24), 2, bevel=0.03)

    # 车顶维修防滑平台、四周细密不锈钢安全护栏与双空调机组
    _add_box(bm, (0.0, 0.0, -1.74), (2.28, 5.65, 0.12), 8, bevel=0.02)
    for ay in (-1.65, 1.65):
        _add_box(bm, (0.0, ay, -1.60), (1.36, 1.48, 0.22), 1, bevel=0.05)
        _add_box(bm, (0.0, ay, -1.49), (0.98, 1.05, 0.04), 8)
    for sx in (-1.12, 1.12):
        _add_box(bm, (sx, 0.0, -1.44), (0.04, 5.50, 0.04), 7)
        for py in (-2.70, -1.35, 0.0, 1.35, 2.70):
            _add_box(bm, (sx, py, -1.58), (0.04, 0.04, 0.30), 7)

    # 轿厢优雅圆拱象牙白顶冠与朱红滴水檐口
    _add_box(bm, (0.0, 0.0, -1.88), (2.82, 6.56, 0.22), 1, bevel=0.08)
    _add_box(bm, (0.0, 0.0, -2.02), (2.88, 6.64, 0.10), 0, bevel=0.02)

    # 360° 通透全景玻璃幕墙（采用轻透深色幕墙 + 清晰可见内部扶手立柱、座椅与顶部暖光灯箱）
    _add_box(bm, (0.0, 0.0, -2.62), (2.76, 6.40, 1.14), 3, bevel=0.03)
    # 内部明亮暖光顶灯带与地板/驾驶控制台轮廓
    _add_box(bm, (0.0, 0.0, -2.14), (2.26, 5.72, 0.12), 4)
    _add_box(bm, (0.0, 0.0, -2.62), (2.36, 5.82, 0.86), 4)
    for px in (-0.82, 0.82):
        for py in (-2.05, -0.68, 0.68, 2.05):
            _add_cylinder(bm, (px, py, -2.62), 0.032, 1.12, 8, 7)

    # 细腻门窗铝框、对开滑门边框与四角朱红弧面立柱
    for sx in (-1.40, 1.40):
        for sy in (-3.18, -2.12, -1.06, 0.0, 1.06, 2.12, 3.18):
            is_corner = abs(sy) > 3.0
            is_door_edge = abs(abs(sy) - 1.06) < 0.1
            _add_box(
                bm,
                (sx, sy, -2.62),
                (0.11 if is_corner else 0.07, 0.16 if is_corner else 0.09, 1.22),
                0 if is_corner else (7 if is_door_edge else 1),
                bevel=0.015,
            )
        # 水平车窗中横梁与推拉门上滑轨
        _add_box(bm, (sx, 0.0, -2.28), (0.06, 6.32, 0.05), 7)
        _add_box(bm, (sx, 0.0, -3.14), (0.08, 6.36, 0.07), 7)

    # 轿厢朱红圆润下围、鎏金双腰线、复古饰牌与底盘钢梁
    _add_box(bm, (0.0, 0.0, -3.72), (2.86, 6.62, 1.14), 0, bevel=0.10)
    _add_box(bm, (0.0, 0.0, -3.19), (2.92, 6.68, 0.10), 5, bevel=0.02)
    _add_box(bm, (0.0, 0.0, -3.40), (2.90, 6.65, 0.05), 1)
    _add_box(bm, (0.0, 0.0, -4.34), (2.60, 6.24, 0.16), 8, bevel=0.04)

    # 前后端面全景观景窗框、复古双圆头灯、镀铬防撞护杠与标识匾
    for sy in (-3.28, 3.28):
        sgn = 1.0 if sy > 0 else -1.0
        _add_box(bm, (0.0, sy, -2.62), (0.10, 0.09, 1.20), 1)
        _add_box(bm, (0.0, sy + sgn * 0.05, -2.14), (1.24, 0.08, 0.18), 8, bevel=0.02)
        _add_box(bm, (0.0, sy + sgn * 0.08, -2.14), (1.06, 0.05, 0.11), 4)
        for sx in (-0.86, 0.86):
            _add_cylinder(bm, (sx, sy + sgn * 0.06, -3.48), 0.15, 0.08, 12, 7, (math.pi * 0.5, 0.0, 0.0))
            _add_cylinder(bm, (sx, sy + sgn * 0.09, -3.48), 0.11, 0.06, 12, 4, (math.pi * 0.5, 0.0, 0.0))
        _add_box(bm, (0.0, sy + sgn * 0.08, -3.98), (2.28, 0.12, 0.14), 7, bevel=0.03)
        _add_box(bm, (0.0, sy + sgn * 0.04, -3.52), (0.48, 0.06, 0.26), 5, bevel=0.02)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    _apply_box_uvs(bm, scale=0.45)
    me = bpy.data.meshes.new("CableCar_Cabin_Mesh")
    bm.to_mesh(me)
    bm.free()

    for key in ("red", "ivory", "steel", "glass", "warm_glow", "gold", "beacon", "chrome", "dark_frame"):
        me.materials.append(mats[key])

    obj = bpy.data.objects.new("CableCar_Cabin", me)
    sc.collection.objects.link(obj)
    return obj


def _build_cableway_pylon(sc: bpy.types.Scene, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """
    高精长江索道江岸门式钢混支塔（塔脚 z=0，双鞍座顶高 z=34.15m，横向间距 ±3.6m）
    """
    bm = bmesh.new()
    # 材质索引: 0=concrete, 1=steel, 2=red, 3=beacon, 4=gold, 5=chrome

    # 阶梯式混凝土承台基座（深插 -8m 防江岸陡坡悬空）
    _add_box(bm, (0.0, 0.0, -3.5), (13.2, 5.8, 9.2), 0, bevel=0.18)
    _add_box(bm, (0.0, 0.0, 1.35), (11.8, 4.6, 1.1), 0, bevel=0.12)

    # 左右斜倾变截面钢混主塔腿 + 垂直结构装饰肋板 + 检修爬梯安全护笼
    for sx in (-1.0, 1.0):
        _add_box(
            bm,
            (sx * 4.0, 0.0, 17.2),
            (1.72, 2.42, 34.4),
            0,
            bevel=0.14,
            rot_euler=(0.0, sx * -0.048, 0.0),
        )
        for fy in (-1.18, 1.18):
            _add_box(
                bm,
                (sx * 4.0, fy, 17.2),
                (0.56, 0.16, 33.4),
                1,
                rot_euler=(0.0, sx * -0.048, 0.0),
            )
        # 检修爬梯与环形安全护笼
        _add_box(bm, (sx * 5.02, 0.0, 16.5), (0.32, 0.76, 31.2), 1)
        for hz in range(4, 33, 3):
            _add_box(bm, (sx * 5.02, 0.0, float(hz)), (0.58, 0.86, 0.08), 5)

    # 三道混凝土联系横梁 + 检修钢挑台与护栏 + 双层精密 X 型钢桁斜撑
    for hz in (10.5, 21.5, 32.8):
        span_w = 10.6 - hz * 0.08
        _add_box(bm, (0.0, 0.0, hz), (span_w, 1.98, 1.50), 0, bevel=0.09)
        _add_box(bm, (0.0, 1.25, hz + 0.72), (span_w * 0.88, 0.65, 0.10), 1)
        _add_box(bm, (0.0, 1.54, hz + 1.28), (span_w * 0.88, 0.06, 0.06), 5)

    for z_mid in (16.0, 27.0):
        for sgn in (-1.0, 1.0):
            _add_box(bm, (0.0, 0.0, z_mid), (0.36, 0.42, 12.2), 1, bevel=0.03, rot_euler=(0.0, sgn * 0.64, 0.0))
        _add_box(bm, (0.0, 0.0, z_mid), (1.15, 0.60, 1.15), 1, bevel=0.04)

    # 顶部悬挑钢箱索道鞍座横臂 + 弧面索靴 + 朱红鎏金标识横额 + 航空红闪灯杆
    _add_box(bm, (0.0, 0.0, 34.15), (12.8, 3.25, 1.22), 1, bevel=0.08)
    _add_box(bm, (0.0, 0.0, 34.86), (13.0, 0.68, 0.38), 2, bevel=0.03)
    _add_box(bm, (0.0, 0.0, 35.08), (13.1, 0.72, 0.10), 4)
    for sx in (-3.6, 3.6):
        # 弧形承索鞍座导靴与前后检修导轮组
        _add_box(bm, (sx, 0.0, 34.96), (0.92, 5.60, 0.68), 1, bevel=0.08)
        for ry in (-2.4, -1.2, 0.0, 1.2, 2.4):
            _add_cylinder(bm, (sx, ry, 35.34), 0.16, 0.52, 10, 5, (0.0, math.pi * 0.5, 0.0))
        # 顶翼细长航空警示灯杆与红光球灯
        _add_cylinder(bm, (sx * 1.62, 0.0, 35.70), 0.08, 1.85, 8, 5)
        _add_cylinder(bm, (sx * 1.62, 0.0, 36.75), 0.24, 0.42, 12, 3)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    _apply_box_uvs(bm, scale=0.18)
    me = bpy.data.meshes.new("Cableway_Pylon_Mesh")
    bm.to_mesh(me)
    bm.free()
    for key in ("concrete", "steel", "red", "beacon", "gold", "chrome"):
        me.materials.append(mats[key])

    obj = bpy.data.objects.new("Cableway_Pylon", me)
    sc.collection.objects.link(obj)
    return obj


def _build_cableway_station(sc: bpy.types.Scene, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """
    高精重庆新华路长江索道地标站房（四面精雕，告别白盒）：
    - +Y 临街正门（直接面向 6 号打卡观景台）：阶梯基座、6 根巴渝民国风立面柱廊、通透暖光玻璃候车厅、朱红鎏金门头雨棚与招牌背框
    - -Y 临江站台（面向长江）：7 榀大跨度圆弧钢拱桁架 + 半透明拱顶采光玻璃雨棚 + 站内驱动大轮与临江玻璃护栏观景露台
    """
    bm = bmesh.new()
    # 材质索引: 0=stone, 1=steel, 2=red, 3=glass, 4=warm_glow, 5=gold, 6=ivory, 7=chrome, 8=skylight

    # 深埋崖壁多级条石底座与阶梯台基（z down to -10m）
    _add_box(bm, (0.0, 1.8, -5.2), (17.6, 18.2, 9.6), 0, bevel=0.14)
    _add_box(bm, (0.0, 1.8, -0.1), (18.2, 18.8, 0.65), 6, bevel=0.06)
    # 临街入口三步宽台阶（+Y 侧）
    for step_i in range(3):
        _add_box(bm, (0.0, 11.4 + step_i * 0.55, 0.05 - step_i * 0.22), (11.6, 0.62, 0.26), 6, bevel=0.02)

    # 候车大厅核心建筑体量（内收留出玻璃幕墙与暖光内透空间）
    _add_box(bm, (0.0, 4.6, 3.6), (15.1, 10.5, 6.8), 6, bevel=0.08)
    # 四面贯通装饰腰线与顶檐线条（打破大面积白墙单调感）
    for cz in (0.65, 3.65, 6.75):
        _add_box(bm, (0.0, 4.6, cz), (16.25, 11.65, 0.30), 0, bevel=0.04)

    # 临街正门立面（+Y = 10.2m）：柱廊 + 通透暖光玻璃大门幕墙 + 朱红鎏金门楣挑檐
    _add_box(bm, (0.0, 10.18, 3.45), (13.6, 0.16, 5.40), 3)
    _add_box(bm, (0.0, 9.96, 3.45), (13.1, 0.22, 4.98), 4)
    for px in (-6.8, -4.1, -1.4, 1.4, 4.1, 6.8):
        _add_box(bm, (px, 10.42, 3.55), (0.64, 0.72, 6.70), 0, bevel=0.05)
        _add_box(bm, (px, 10.76, 3.55), (0.20, 0.12, 6.20), 5)
    # 临街悬挑入口朱红鎏金门头雨棚与巴渝镂空格栅装饰
    _add_box(bm, (0.0, 11.35, 6.95), (16.8, 3.10, 1.10), 2, bevel=0.07)
    _add_box(bm, (0.0, 11.35, 7.56), (17.0, 3.22, 0.20), 5, bevel=0.02)
    _add_box(bm, (0.0, 11.75, 4.65), (14.4, 2.20, 0.24), 1, bevel=0.04)
    # 门顶发光招牌钢结构背架（供前端挂载“长江索道 · 新华路北站”高清灯箱）
    _add_box(bm, (0.0, 11.15, 8.70), (11.2, 0.42, 2.10), 1, bevel=0.04)
    _add_box(bm, (0.0, 11.15, 9.80), (11.4, 0.48, 0.14), 5)

    # 左右两侧立面（±X = ±7.9m）：全景长条采光窗、暖光内透与竖向遮阳装饰肋
    for sx in (-1.0, 1.0):
        _add_box(bm, (sx * 7.86, 4.6, 3.55), (0.16, 9.20, 4.80), 3)
        _add_box(bm, (sx * 7.66, 4.6, 3.55), (0.22, 8.70, 4.35), 4)
        for py in (0.2, 2.0, 3.8, 5.6, 7.4, 9.2):
            _add_box(bm, (sx * 8.12, py, 3.55), (0.46, 0.34, 6.50), 0, bevel=0.04)
        # 屋顶红金女儿墙装饰檐带
        _add_box(bm, (sx * 8.05, 4.6, 7.35), (0.42, 11.8, 0.78), 2, bevel=0.04)
        _add_box(bm, (sx * 8.08, 4.6, 7.78), (0.48, 12.0, 0.14), 5)

    # 临江面大厅幕墙（-Y = -1.0m）与双侧出站钢桁架柱列
    _add_box(bm, (0.0, -0.96, 3.55), (13.8, 0.16, 5.20), 3)
    _add_box(bm, (0.0, -0.74, 3.55), (13.2, 0.22, 4.78), 4)
    _add_box(bm, (0.0, -1.15, 7.25), (16.6, 1.60, 1.15), 2, bevel=0.06)
    _add_box(bm, (0.0, -1.15, 7.88), (16.8, 1.72, 0.18), 5)

    # 临江悬挑钢混站台与透明玻璃观景护栏
    _add_box(bm, (0.0, -6.2, 0.25), (16.2, 10.6, 0.72), 0, bevel=0.06)
    for sx in (-7.95, 7.95):
        _add_box(bm, (sx, -6.2, 1.20), (0.08, 10.4, 1.05), 8)
        _add_box(bm, (sx, -6.2, 1.76), (0.12, 10.5, 0.08), 7)
    for sx in (-7.25, 7.25):
        for sy in (-10.8, -7.2, -3.6, 0.0):
            _add_box(bm, (sx, sy, 4.10), (0.58, 0.58, 7.90), 1, bevel=0.04)
            _add_box(bm, (sx, sy, 0.75), (0.86, 0.86, 0.55), 0, bevel=0.04)

    # 标志性 7 榀大跨度弧形钢拱桁架雨棚 + 纵向钢檩条 + 半透明玻璃拱顶
    arch_ys = (-10.8, -8.8, -6.8, -4.8, -2.8, -0.8, 1.2)
    for ay in arch_ys:
        _add_arch_rib(bm, ay, half_span=7.45, z_spring=7.95, rise=2.45, tube_w=0.28, tube_h=0.34, segs=12, mat_idx=1)
    # 纵向钢檩条与弧顶采光玻璃盖板
    for k in range(1, 10):
        ang = math.pi * (k / 10.0)
        px = -math.cos(ang) * 7.52
        pz = 8.05 + math.sin(ang) * 2.52
        _add_box(bm, (px, -4.8, pz), (0.14, 12.6, 0.14), 7)
        # 弧形分段玻璃采光带
        ang_next = math.pi * ((k + 1) / 10.0)
        if k < 9:
            nx = -math.cos(ang_next) * 7.58
            nz = 8.12 + math.sin(ang_next) * 2.58
            mx, mz = (px + nx) * 0.5, (pz + nz) * 0.5
            seg_w = math.hypot(nx - px, nz - pz) + 0.04
            tilt = -math.atan2(nz - pz, nx - px)
            _add_box(bm, (mx, -4.8, mz), (seg_w, 12.4, 0.06), 8, rot_euler=(0.0, tilt, 0.0))

    # 站内左右双索道牵引驱动大轮（Bullwheel）与进出站导轨钢架（对齐 ±3.6m）
    for sx in (-3.6, 3.6):
        _add_box(bm, (sx, -6.5, 7.10), (1.05, 8.8, 0.72), 1, bevel=0.04)
        _add_cylinder(bm, (sx, -2.6, 7.10), 1.45, 0.32, 18, 2)
        _add_cylinder(bm, (sx, -2.6, 7.10), 0.55, 0.44, 12, 7)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    _apply_box_uvs(bm, scale=0.22)
    me = bpy.data.meshes.new("Cableway_Station_Mesh")
    bm.to_mesh(me)
    bm.free()
    for key in ("concrete", "steel", "red", "glass", "warm_glow", "gold", "ivory", "chrome", "skylight"):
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

    for stale_prefix in ("CableCar_Cabin", "Cableway_Pylon", "Cableway_Station"):
        for obj in [o for o in bpy.data.objects if o.name == stale_prefix or o.name.startswith(f"{stale_prefix}.")]:
            bpy.data.objects.remove(obj, do_unlink=True)
        for me in [m for m in bpy.data.meshes if m.name.startswith(stale_prefix)]:
            bpy.data.meshes.remove(me, do_unlink=True)

    mats = {
        "red": _make_pbr_mat("Mat_CableCar_Crimson", (0.74, 0.12, 0.10, 1.0), 0.26, 0.24),
        "ivory": _make_pbr_mat("Mat_CableCar_Ivory", (0.90, 0.87, 0.80, 1.0), 0.36, 0.10),
        "steel": _make_pbr_mat("Mat_Cableway_Steel", (0.18, 0.22, 0.28, 1.0), 0.42, 0.74),
        "concrete": _make_pbr_mat("Mat_Cableway_Concrete", (0.50, 0.49, 0.47, 1.0), 0.84, 0.05),
        "glass": _make_pbr_mat("Mat_CableCar_Glass", (0.06, 0.11, 0.16, 1.0), 0.08, 0.38, alpha=0.34),
        "skylight": _make_pbr_mat("Mat_Cableway_Skylight", (0.54, 0.72, 0.86, 1.0), 0.10, 0.24, alpha=0.38),
        "warm_glow": _make_pbr_mat(
            "Mat_CableCar_WarmGlow",
            (0.98, 0.84, 0.56, 1.0),
            0.22,
            0.05,
            emission=(1.0, 0.76, 0.36, 1.0),
            emission_strength=1.45,
        ),
        "gold": _make_pbr_mat("Mat_CableCar_Gold", (0.86, 0.66, 0.24, 1.0), 0.26, 0.80),
        "chrome": _make_pbr_mat("Mat_Cableway_Chrome", (0.78, 0.82, 0.86, 1.0), 0.20, 0.88),
        "dark_frame": _make_pbr_mat("Mat_CableCar_DarkFrame", (0.11, 0.14, 0.18, 1.0), 0.46, 0.55),
        "beacon": _make_pbr_mat(
            "Mat_Cableway_Beacon",
            (0.96, 0.18, 0.14, 1.0),
            0.20,
            0.10,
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
        export_texcoords=True,
        export_normals=True,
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
