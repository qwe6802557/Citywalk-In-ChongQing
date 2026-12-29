"""
Blender 5.1 重庆轨道交通 2 号线（跨座式单轨）与 6 号线（跨江地铁）高精列车建模与导出脚本
坐标系约定：Blender +Z 向上、-Y 为列车前进正向（export_yup=True 导出后对应 Three.js +Y 向上、+Z 前进）
导出单文件 cq_transit_trains_raw.glb，包含 4 个独立高精多材质编组节点：
- Monorail2_Head / Monorail2_Mid：L=13.4m，流线斜鼻、翡翠绿腰线、4 门 5 窗内透客舱、流线空调舱与跨座橡胶轮转向架
- Metro6_Head / Metro6_Mid：L=14.8m，樱花粉双腰带与微笑前脸、全景风挡、菱形受电弓、双轴钢轮转向架与贯通道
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
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_transit_trains_raw.glb"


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


def _apply_box_uvs(bm: bmesh.types.BMesh, scale: float = 0.35) -> None:
    """为所有面生成三轴连续盒式 UV，确保 WebGPU 渲染零 uv 属性告警"""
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


def _add_lofted_shell(
    bm: bmesh.types.BMesh,
    stations: list[tuple[float, float, float, float, float]],
    mat_idx: int,
    cap_front: bool = True,
    cap_rear: bool = True,
) -> None:
    """
    沿列车纵向 Y 放样 12 边形流线圆肩车体截面
    stations 每项: (y, half_width, z_bottom, z_top, nose_top_inset)
    """
    rings: list[list[bmesh.types.BMVert]] = []
    for y_pos, hw, z_bot, z_top, top_inset in stations:
        h = z_top - z_bot
        profile = [
            (-hw * 0.90, z_bot),
            (hw * 0.90, z_bot),
            (hw * 1.00, z_bot + h * 0.14),
            (hw * 1.00, z_bot + h * 0.72),
            (hw * 0.94, z_bot + h * 0.88),
            (hw * 0.74, z_bot + h * 0.97),
            (hw * 0.34, z_top),
            (-hw * 0.34, z_top),
            (-hw * 0.74, z_bot + h * 0.97),
            (-hw * 0.94, z_bot + h * 0.88),
            (-hw * 1.00, z_bot + h * 0.72),
            (-hw * 1.00, z_bot + h * 0.14),
        ]
        ring: list[bmesh.types.BMVert] = []
        for px, pz in profile:
            # 顶部倾角向车尾微收形成空气动力学斜鼻
            z_ratio = max(0.0, (pz - z_bot) / max(0.01, h))
            py = y_pos + top_inset * (z_ratio ** 1.35)
            ring.append(bm.verts.new((px, py, pz)))
        rings.append(ring)

    n = len(rings[0])
    for i in range(len(rings) - 1):
        r0, r1 = rings[i], rings[i + 1]
        for s in range(n):
            ns = (s + 1) % n
            f = bm.faces.new((r0[s], r0[ns], r1[ns], r1[s]))
            f.material_index = mat_idx
            # 仅在圆肩与车顶过渡区平滑着色，侧墙维持挺括反光
            f.smooth = s in (1, 3, 4, 5, 6, 7, 8, 9, 11)

    if cap_front:
        f_front = bm.faces.new(list(reversed(rings[0])))
        f_front.material_index = mat_idx
        f_front.smooth = False
    if cap_rear:
        f_rear = bm.faces.new(rings[-1])
        f_rear.material_index = mat_idx
        f_rear.smooth = False


def _add_gangway_bellows(bm: bmesh.types.BMesh, y_end: float, z_bot: float, z_top: float, mat_idx: int) -> None:
    """构建车厢端面手风琴式弹性贯通道风挡"""
    h = z_top - z_bot
    zc = (z_bot + z_top) * 0.5
    for k in range(3):
        dy = (k - 1) * 0.14
        _add_box(bm, (0.0, y_end + dy, zc), (1.84, 0.09, h * 0.86), mat_idx, bevel=0.02)
    _add_box(bm, (0.0, y_end, zc), (1.72, 0.44, h * 0.80), mat_idx)


def _add_side_doors_and_windows(
    bm: bmesh.types.BMesh,
    half_len: float,
    half_w: float,
    z_win_c: float,
    z_door_bot: float,
    z_door_top: float,
    is_head: bool,
    dark_idx: int,
    win_idx: int,
    chrome_idx: int,
    stripe_idx: int,
) -> None:
    """在车体两侧排布连续暗色窗带、4 扇对开嵌入式车门框、5 组暖光观景窗与内构扶手立柱"""
    y_front = -(half_len - (1.85 if is_head else 0.72))
    y_rear = half_len - 0.72
    span = y_rear - y_front

    # 两侧贯穿深色窗带背板与装饰窗沿金属饰条
    for side in (-1.0, 1.0):
        _add_box(bm, (side * (half_w - 0.01), (y_front + y_rear) * 0.5, z_win_c), (0.06, span, 1.06), dark_idx)
        _add_box(bm, (side * (half_w + 0.015), (y_front + y_rear) * 0.5, z_win_c - 0.54), (0.04, span + 0.2, 0.05), chrome_idx)

    # 标志性线路彩色腰带（头车沿用流线全长收尾）
    y_stripe_front = -(half_len - (0.35 if is_head else 0.04))
    y_stripe_rear = half_len - 0.04
    stripe_len = y_stripe_rear - y_stripe_front
    stripe_yc = (y_stripe_front + y_stripe_rear) * 0.5
    for side in (-1.0, 1.0):
        _add_box(bm, (side * (half_w + 0.015), stripe_yc, z_win_c - 0.76), (0.05, stripe_len, 0.34), stripe_idx, bevel=0.01)

    # 5 组暖光全景乘客窗 + 车厢内可见不锈钢扶手竖杆
    win_count = 5
    slot_len = span / win_count
    for i in range(win_count):
        yc = y_front + (i + 0.5) * slot_len
        w_len = slot_len * 0.66
        for side in (-1.0, 1.0):
            _add_box(bm, (side * (half_w + 0.025), yc, z_win_c), (0.03, w_len, 0.84), win_idx, bevel=0.01)
            # 窗内微露立柱增强车厢纵深层次
            _add_box(bm, (side * (half_w + 0.038), yc, z_win_c), (0.02, 0.05, 0.82), dark_idx)

    # 3 组对开滑动乘客车门（位于窗格间立柱位置）
    door_h = z_door_top - z_door_bot
    door_zc = (z_door_bot + z_door_top) * 0.5
    for d in (1, 2, 3, 4):
        yd = y_front + d * slot_len
        if yd < y_front + 0.65 or yd > y_rear - 0.65:
            continue
        for side in (-1.0, 1.0):
            _add_box(bm, (side * (half_w + 0.02), yd, door_zc), (0.04, 1.24, door_h), chrome_idx, bevel=0.01)
            _add_box(bm, (side * (half_w + 0.03), yd, door_zc), (0.03, 1.14, door_h - 0.10), dark_idx)
            # 车门双扇观景小窗
            for dy in (-0.28, 0.28):
                _add_box(bm, (side * (half_w + 0.042), yd + dy, z_win_c + 0.04), (0.02, 0.42, 0.76), win_idx)


def _add_roof_hvac_pods(
    bm: bmesh.types.BMesh,
    z_roof: float,
    pod_ys: tuple[float, ...],
    body_idx: int,
    stripe_idx: int,
    dark_idx: int,
) -> None:
    """车顶流线低风阻空调机组与散热百叶风栅"""
    for py in pod_ys:
        _add_box(bm, (0.0, py, z_roof + 0.15), (1.76, 3.15, 0.28), body_idx, bevel=0.07)
        _add_box(bm, (0.0, py, z_roof + 0.24), (1.82, 2.75, 0.09), stripe_idx, bevel=0.02)
        for gx in (-0.42, 0.42):
            _add_box(bm, (gx, py, z_roof + 0.29), (0.52, 1.95, 0.04), dark_idx)


def _add_pantograph(bm: bmesh.types.BMesh, y_pos: float, z_roof: float, chrome_idx: int, dark_idx: int) -> None:
    """地铁 6 号线车顶精密菱形受电弓与绝缘子底座"""
    _add_box(bm, (0.0, y_pos, z_roof + 0.06), (1.32, 1.15, 0.10), dark_idx, bevel=0.02)
    for ix in (-0.52, 0.52):
        for iy in (-0.42, 0.42):
            _add_cylinder(bm, (ix, y_pos + iy, z_roof + 0.14), 0.07, 0.12, 8, chrome_idx)
    # 下臂与上臂折臂杆
    _add_box(bm, (0.0, y_pos + 0.18, z_roof + 0.34), (0.08, 1.18, 0.07), chrome_idx, rot_euler=(0.36, 0.0, 0.0))
    _add_box(bm, (0.0, y_pos + 0.16, z_roof + 0.56), (0.07, 1.16, 0.06), chrome_idx, rot_euler=(-0.32, 0.0, 0.0))
    # 顶部双碳滑板弓头
    for dy in (-0.12, 0.12):
        _add_box(bm, (0.0, y_pos - 0.26 + dy, z_roof + 0.72), (1.42, 0.06, 0.05), chrome_idx, bevel=0.01)


def _add_monorail_bogies(
    bm: bmesh.types.BMesh,
    half_len: float,
    dark_idx: int,
    rubber_idx: int,
    chrome_idx: int,
) -> None:
    """重庆 2 号线标志性跨座式单轨下包裙围与橡胶行走轮/导向轮/稳定轮组"""
    # 左右外包裙围（内间距 ±0.74m 精准跨坐于混凝土单轨梁两侧）
    for side in (-1.0, 1.0):
        _add_box(bm, (side * 1.05, 0.0, -0.22), (0.50, half_len * 1.88, 1.08), dark_idx, bevel=0.06)
        _add_box(bm, (side * 1.30, 0.0, -0.58), (0.05, half_len * 1.82, 0.12), chrome_idx)

    for by in (-half_len * 0.54, half_len * 0.54):
        # 转向架中央钢构梁与左右大尺寸橡胶行走轮
        _add_box(bm, (0.0, by, 0.06), (1.72, 2.35, 0.28), dark_idx, bevel=0.03)
        for wy in (-0.68, 0.68):
            _add_cylinder(bm, (0.0, by + wy, -0.02), 0.42, 0.36, 14, rubber_idx, (0.0, math.pi * 0.5, 0.0))
            _add_cylinder(bm, (0.0, by + wy, -0.02), 0.22, 0.39, 10, chrome_idx, (0.0, math.pi * 0.5, 0.0))
        # 紧贴单轨梁侧壁的水平导向轮与稳定轮
        for side in (-1.0, 1.0):
            for wy in (-0.82, 0.82):
                _add_cylinder(bm, (side * 0.76, by + wy, -0.32), 0.22, 0.14, 10, rubber_idx)
                _add_cylinder(bm, (side * 0.76, by + wy, -0.66), 0.20, 0.14, 10, rubber_idx)


def _add_metro_bogies(
    bm: bmesh.types.BMesh,
    half_len: float,
    dark_idx: int,
    chrome_idx: int,
) -> None:
    """重庆地铁 6 号线 B2 型双轴钢轮转向架与车底牵引逆变器设备箱"""
    # 车底主设备裙厢
    _add_box(bm, (0.0, 0.0, 0.30), (2.28, half_len * 0.78, 0.40), dark_idx, bevel=0.04)
    for sx in (-1.15, 1.15):
        for gy in (-1.6, 0.0, 1.6):
            _add_box(bm, (sx, gy, 0.30), (0.05, 1.12, 0.24), chrome_idx)

    for by in (-half_len * 0.62, half_len * 0.62):
        _add_box(bm, (0.0, by, 0.30), (2.15, 2.30, 0.24), dark_idx, bevel=0.03)
        for wy in (-0.78, 0.78):
            for sx in (-0.76, 0.76):
                _add_cylinder(bm, (sx, by + wy, 0.24), 0.24, 0.14, 14, chrome_idx, (0.0, math.pi * 0.5, 0.0))
                _add_cylinder(bm, (sx * 1.16, by + wy, 0.26), 0.12, 0.12, 10, dark_idx, (0.0, math.pi * 0.5, 0.0))


def _add_cab_front_details(
    bm: bmesh.types.BMesh,
    half_len: float,
    half_w: float,
    z_bot: float,
    z_top: float,
    is_monorail: bool,
    dark_idx: int,
    glass_idx: int,
    stripe_idx: int,
    headlight_idx: int,
    taillight_idx: int,
    led_idx: int,
    chrome_idx: int,
) -> None:
    """精雕车头全景倾角驾驶风挡、雨刮、额头 LED 线路显示屏、矩阵前大灯、尾灯与排障裙板"""
    h = z_top - z_bot
    nose_tip_y = -(half_len + 0.72)
    rake_angle = 0.26 if is_monorail else 0.30

    # 驾驶室全景曲面黑化风挡玻璃与外框
    _add_box(
        bm,
        (0.0, nose_tip_y + 0.30, z_bot + h * 0.64),
        (half_w * 1.66, 0.14, h * 0.42),
        dark_idx,
        bevel=0.03,
        rot_euler=(-rake_angle, 0.0, 0.0),
    )
    _add_box(
        bm,
        (0.0, nose_tip_y + 0.26, z_bot + h * 0.64),
        (half_w * 1.54, 0.12, h * 0.36),
        glass_idx,
        bevel=0.02,
        rot_euler=(-rake_angle, 0.0, 0.0),
    )
    # 驾驶室双雨刮器
    for wx in (-0.36, 0.36):
        _add_box(
            bm,
            (wx, nose_tip_y + 0.19, z_bot + h * 0.52),
            (0.04, 0.04, 0.54),
            dark_idx,
            rot_euler=(-rake_angle, 0.22, 0.0),
        )

    # 额头 LED 目的地电子显示屏（较场口 / 茶园）
    _add_box(
        bm,
        (0.0, nose_tip_y + 0.44, z_bot + h * 0.87),
        (1.36, 0.10, 0.24),
        dark_idx,
        bevel=0.02,
        rot_euler=(-rake_angle, 0.0, 0.0),
    )
    _add_box(
        bm,
        (0.0, nose_tip_y + 0.41, z_bot + h * 0.87),
        (1.18, 0.08, 0.15),
        led_idx,
        rot_euler=(-rake_angle, 0.0, 0.0),
    )

    # 前脸标志性流线色带（2 号线翠绿 V 翼 / 6 号线樱花粉微笑弧）
    _add_box(
        bm,
        (0.0, nose_tip_y + 0.08, z_bot + h * 0.34),
        (half_w * 1.72, 0.16, 0.24),
        stripe_idx,
        bevel=0.04,
    )

    # 双组锐利 LED 前大灯与顶部/外侧红光标识灯
    for lx in (-0.86, 0.86):
        _add_box(bm, (lx, nose_tip_y + 0.02, z_bot + h * 0.24), (0.48, 0.14, 0.22), dark_idx, bevel=0.02)
        _add_box(bm, (lx, nose_tip_y - 0.02, z_bot + h * 0.24), (0.38, 0.08, 0.14), headlight_idx)
        _add_box(bm, (lx * 1.24, nose_tip_y + 0.05, z_bot + h * 0.24), (0.12, 0.08, 0.12), taillight_idx)

    # 车头中央重庆轨道徽标牌与底部排障护板 + 密接式车钩
    _add_box(bm, (0.0, nose_tip_y + 0.02, z_bot + h * 0.25), (0.32, 0.10, 0.22), chrome_idx, bevel=0.02)
    _add_box(bm, (0.0, nose_tip_y + 0.14, z_bot + 0.14), (half_w * 1.48, 0.34, 0.28), dark_idx, bevel=0.04)
    _add_box(bm, (0.0, nose_tip_y - 0.06, z_bot + 0.12), (0.36, 0.28, 0.18), chrome_idx, bevel=0.02)


def _build_carriage_object(
    sc: bpy.types.Scene,
    name: str,
    mats: list[bpy.types.Material],
    *,
    is_monorail: bool,
    is_head: bool,
) -> bpy.types.Object:
    # 材质索引表:
    # 0=body, 1=stripe, 2=dark, 3=rubber, 4=win_glow, 5=glass_dark, 6=headlight, 7=taillight, 8=led, 9=chrome
    bm = bmesh.new()
    length = 13.4 if is_monorail else 14.8
    half_len = length * 0.5
    half_w = 1.47 if is_monorail else 1.52
    z_bot = 0.24 if is_monorail else 0.44
    z_top = 2.94 if is_monorail else 3.28

    if is_head:
        stations = [
            (-(half_len + 0.72), half_w * 0.76, z_bot + 0.08, z_top - 0.22, 0.52),
            (-(half_len + 0.22), half_w * 0.94, z_bot, z_top - 0.05, 0.34),
            (-(half_len - 0.75), half_w, z_bot, z_top, 0.04),
            (half_len - 0.30, half_w, z_bot, z_top, 0.0),
            (half_len, half_w * 0.97, z_bot, z_top - 0.02, 0.0),
        ]
    else:
        stations = [
            (-half_len, half_w * 0.97, z_bot, z_top - 0.02, 0.0),
            (-(half_len - 0.30), half_w, z_bot, z_top, 0.0),
            (half_len - 0.30, half_w, z_bot, z_top, 0.0),
            (half_len, half_w * 0.97, z_bot, z_top - 0.02, 0.0),
        ]

    _add_lofted_shell(bm, stations, mat_idx=0, cap_front=True, cap_rear=True)

    # 车门、观景车窗与彩色腰带
    z_win_c = z_bot + (z_top - z_bot) * 0.60
    _add_side_doors_and_windows(
        bm,
        half_len=half_len,
        half_w=half_w,
        z_win_c=z_win_c,
        z_door_bot=z_bot + 0.16,
        z_door_top=z_top - 0.42,
        is_head=is_head,
        dark_idx=2,
        win_idx=4,
        chrome_idx=9,
        stripe_idx=1,
    )

    # 车顶流线空调机组（地铁 6 号线同步配备受电弓）
    pod_ys = (-2.6, 2.7) if is_monorail else (-3.2, 3.2)
    _add_roof_hvac_pods(bm, z_top, pod_ys, body_idx=0, stripe_idx=1, dark_idx=2)
    if not is_monorail:
        _add_pantograph(bm, 0.0 if not is_head else 0.4, z_top, chrome_idx=9, dark_idx=2)

    # 转向架与车底结构
    if is_monorail:
        _add_monorail_bogies(bm, half_len, dark_idx=2, rubber_idx=3, chrome_idx=9)
    else:
        _add_metro_bogies(bm, half_len, dark_idx=2, chrome_idx=9)

    # 贯通道风挡与车头驾驶室细节
    _add_gangway_bellows(bm, half_len + 0.24, z_bot + 0.15, z_top - 0.20, mat_idx=2)
    if not is_head:
        _add_gangway_bellows(bm, -(half_len + 0.24), z_bot + 0.15, z_top - 0.20, mat_idx=2)
    else:
        _add_cab_front_details(
            bm,
            half_len=half_len,
            half_w=half_w,
            z_bot=z_bot,
            z_top=z_top,
            is_monorail=is_monorail,
            dark_idx=2,
            glass_idx=5,
            stripe_idx=1,
            headlight_idx=6,
            taillight_idx=7,
            led_idx=8,
            chrome_idx=9,
        )

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    _apply_box_uvs(bm, scale=0.35)
    me = bpy.data.meshes.new(f"{name}_Mesh")
    bm.to_mesh(me)
    bm.free()

    for m in mats:
        me.materials.append(m)

    obj = bpy.data.objects.new(name, me)
    sc.collection.objects.link(obj)
    return obj


def build_and_export_transit_trains() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("CQ_TransitTrains_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQ_TransitTrains_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    for stale_prefix in ("Monorail2_Head", "Monorail2_Mid", "Metro6_Head", "Metro6_Mid"):
        for obj in [o for o in bpy.data.objects if o.name == stale_prefix or o.name.startswith(f"{stale_prefix}.")]:
            bpy.data.objects.remove(obj, do_unlink=True)
        for me in [m for m in bpy.data.meshes if m.name.startswith(stale_prefix)]:
            bpy.data.meshes.remove(me, do_unlink=True)

    mat_body_l2 = _make_pbr_mat("Mat_Transit_BodySilver", (0.88, 0.91, 0.95, 1.0), 0.24, 0.42)
    mat_body_l6 = _make_pbr_mat("Mat_Transit_BodyPearl", (0.94, 0.96, 0.98, 1.0), 0.22, 0.46)
    mat_green = _make_pbr_mat("Mat_Transit_Line2Green", (0.04, 0.62, 0.42, 1.0), 0.28, 0.22)
    mat_pink = _make_pbr_mat("Mat_Transit_Line6Pink", (0.86, 0.16, 0.48, 1.0), 0.28, 0.24)
    mat_dark = _make_pbr_mat("Mat_Transit_DarkAlloy", (0.10, 0.13, 0.18, 1.0), 0.48, 0.52)
    mat_rubber = _make_pbr_mat("Mat_Transit_Rubber", (0.07, 0.08, 0.10, 1.0), 0.86, 0.05)
    mat_win = _make_pbr_mat(
        "Mat_Transit_WindowGlow",
        (0.95, 0.85, 0.60, 1.0),
        0.16,
        0.22,
        emission=(0.98, 0.76, 0.38, 1.0),
        emission_strength=0.95,
    )
    mat_glass = _make_pbr_mat("Mat_Transit_GlassDark", (0.04, 0.08, 0.13, 1.0), 0.08, 0.52)
    mat_head = _make_pbr_mat(
        "Mat_Transit_Headlight",
        (0.96, 0.99, 1.0, 1.0),
        0.12,
        0.10,
        emission=(0.88, 0.96, 1.0, 1.0),
        emission_strength=2.2,
    )
    mat_tail = _make_pbr_mat(
        "Mat_Transit_Taillight",
        (0.95, 0.20, 0.18, 1.0),
        0.16,
        0.12,
        emission=(1.0, 0.18, 0.14, 1.0),
        emission_strength=2.1,
    )
    mat_led = _make_pbr_mat(
        "Mat_Transit_LedSign",
        (0.98, 0.84, 0.36, 1.0),
        0.20,
        0.08,
        emission=(1.0, 0.72, 0.18, 1.0),
        emission_strength=1.9,
    )
    mat_chrome = _make_pbr_mat("Mat_Transit_Chrome", (0.76, 0.80, 0.85, 1.0), 0.20, 0.86)

    mats_l2 = [mat_body_l2, mat_green, mat_dark, mat_rubber, mat_win, mat_glass, mat_head, mat_tail, mat_led, mat_chrome]
    mats_l6 = [mat_body_l6, mat_pink, mat_dark, mat_rubber, mat_win, mat_glass, mat_head, mat_tail, mat_led, mat_chrome]

    l2_head = _build_carriage_object(sc, "Monorail2_Head", mats_l2, is_monorail=True, is_head=True)
    l2_mid = _build_carriage_object(sc, "Monorail2_Mid", mats_l2, is_monorail=True, is_head=False)
    l6_head = _build_carriage_object(sc, "Metro6_Head", mats_l6, is_monorail=False, is_head=True)
    l6_mid = _build_carriage_object(sc, "Metro6_Mid", mats_l6, is_monorail=False, is_head=False)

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
        "polys": {
            "Monorail2_Head": len(l2_head.data.polygons),
            "Monorail2_Mid": len(l2_mid.data.polygons),
            "Metro6_Head": len(l6_head.data.polygons),
            "Metro6_Mid": len(l6_mid.data.polygons),
        },
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[cq-transit-trains]", json.dumps(build_and_export_transit_trains(), ensure_ascii=False))
