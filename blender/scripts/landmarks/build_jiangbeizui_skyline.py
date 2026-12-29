"""
Blender 5.3 重庆第四枪远景天际线与江北嘴地标集群高精雕刻脚本
导出单文件 blender/raw-exports/jiangbeizui_skyline_raw.glb（7 个单材质全 UV 网格节点，零穿模零悬空）：
- JBZ_Shore_Base：江北嘴北岸滨江花岗岩台阶崖台、防洪护岸与南山/南滨路远景山岸基底（深扎 -18m 至水下）
- JBZ_Theatre_Glass：重庆大剧院（GMP「孤帆远影」5 组错落倾斜多面体玻璃棱壳，供 TSL 菱形折射与霓虹渐变）
- JBZ_Theatre_Frame：重庆大剧院深钢斜交桁架外框、滨江大台阶基座与入口雨棚
- JBZ_Theatre_Glow：重庆大剧院入口暖金大堂、棱壳脊线轮廓光槽与滨江护岸暗藏金线
- JBZ_Towers_Body：江北嘴 CBD（IFS 316m 主塔+四副塔、金融城、农商行、东方国际、平安、寰宇天下）与南岸喜来登双子塔/弹子石群楼
- JBZ_MediaScreen_Facade：江北嘴滨江「十联屏」同步巨幕 LED 立面与喜来登双子塔迎江媒体幕墙（供 TSL 跨楼同步灯光秀）
- JBZ_Skyline_Outlines：江北嘴摩天楼顶部发光皇冠、竖向天际轮廓棱灯、南滨路/弹子石沿江灯火线与南山一棵树金顶信标

坐标约定（与 yuzhong_0_0 一致，export_yup=True）：
Three.js (wx, wy, wz) <-> Blender (bx=wx, by=-wz, bz=wy)
"""

import json
import math
import struct
from pathlib import Path
import bmesh
import bpy
from mathutils import Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "jiangbeizui_skyline_raw.glb"


def _w(wx: float, wy: float, wz: float) -> Vector:
    """将 Three.js 世界坐标 (wx, wy, wz) 转换为 Blender Z-Up 坐标 (bx, by, bz)"""
    return Vector((wx, -wz, wy))


def _apply_world_box_uvs(bm: bmesh.types.BMesh, tile_w: float, tile_h: float) -> None:
    """按世界米制尺度执行三轴盒投影 UV，确保 WebGPU 0 uv 告警且立面幕墙比例均匀"""
    uv_layer = bm.loops.layers.uv.verify()
    inv_w = 1.0 / max(0.1, tile_w)
    inv_h = 1.0 / max(0.1, tile_h)
    for f in bm.faces:
        nx, ny, nz = abs(f.normal.x), abs(f.normal.y), abs(f.normal.z)
        for loop in f.loops:
            co = loop.vert.co
            if nz >= nx and nz >= ny:
                u, v = co.x * inv_w, co.y * inv_w
            elif nx >= ny:
                u, v = co.y * inv_w, co.z * inv_h
            else:
                u, v = co.x * inv_w, co.z * inv_h
            loop[uv_layer].uv = (u, v)


def _paint_faces(
    col_layer,
    faces: list[bmesh.types.BMFace],
    rgba: tuple[float, float, float, float],
    smooth: bool = False,
) -> None:
    for f in faces:
        f.smooth = smooth
        for loop in f.loops:
            loop[col_layer] = rgba


def _add_prism_world(
    bm: bmesh.types.BMesh,
    col_layer,
    poly_xz: list[tuple[float, float]],
    y0: float,
    y1: float,
    rgba: tuple[float, float, float, float],
    top_scale: float = 1.0,
    top_shift_xz: tuple[float, float] = (0.0, 0.0),
    cap_top: bool = True,
    cap_bottom: bool = False,
) -> list[bmesh.types.BMFace]:
    """沿 Three.js 世界 XZ 多边形轮廓从 y0 挤出至 y1（支持顶部收分与倾斜偏移）"""
    n = len(poly_xz)
    if n < 3 or y1 <= y0:
        return []
    cx = sum(p[0] for p in poly_xz) / n
    cz = sum(p[1] for p in poly_xz) / n
    v_bot = [bm.verts.new(_w(x, y0, z)) for x, z in poly_xz]
    v_top = [
        bm.verts.new(
            _w(
                cx + (x - cx) * top_scale + top_shift_xz[0],
                y1,
                cz + (z - cz) * top_scale + top_shift_xz[1],
            )
        )
        for x, z in poly_xz
    ]
    created: list[bmesh.types.BMFace] = []
    for i in range(n):
        ni = (i + 1) % n
        try:
            created.append(bm.faces.new((v_bot[i], v_bot[ni], v_top[ni], v_top[i])))
        except ValueError:
            pass
    if cap_top:
        try:
            ft = bm.faces.new(v_top)
            res = bmesh.ops.triangulate(bm, faces=[ft])
            created.extend(res["faces"])
        except ValueError:
            pass
    if cap_bottom:
        try:
            fb = bm.faces.new(list(reversed(v_bot)))
            res = bmesh.ops.triangulate(bm, faces=[fb])
            created.extend(res["faces"])
        except ValueError:
            pass
    _paint_faces(col_layer, created, rgba, smooth=False)
    return created


def _rot_rect_xz(
    cx: float,
    cz: float,
    w: float,
    d: float,
    yaw_rad: float,
    chamfer: float = 0.0,
) -> list[tuple[float, float]]:
    """生成带可选切角的旋转矩形世界 XZ 轮廓（逆时针朝上）"""
    hw = w * 0.5
    hd = d * 0.5
    c = min(chamfer, hw * 0.42, hd * 0.42)
    if c > 0.05:
        local = [
            (-hw + c, hd),
            (hw - c, hd),
            (hw, hd - c),
            (hw, -hd + c),
            (hw - c, -hd),
            (-hw + c, -hd),
            (-hw, -hd + c),
            (-hw, hd - c),
        ]
    else:
        local = [(-hw, hd), (hw, hd), (hw, -hd), (-hw, -hd)]
    cs = math.cos(yaw_rad)
    sn = math.sin(yaw_rad)
    return [(cx + lx * cs - lz * sn, cz + lx * sn + lz * cs) for lx, lz in local]


def _add_beam_world(
    bm: bmesh.types.BMesh,
    col_layer,
    p0: tuple[float, float, float],
    p1: tuple[float, float, float],
    radius: float,
    rgba: tuple[float, float, float, float],
) -> None:
    """在 Three.js 世界两点间生成方截面钢构/灯条肋梁"""
    a = _w(*p0)
    b = _w(*p1)
    d = b - a
    length = d.length
    if length < 0.05:
        return
    axis = d / length
    up = Vector((0.0, 0.0, 1.0)) if abs(axis.z) < 0.92 else Vector((1.0, 0.0, 0.0))
    side_u = axis.cross(up).normalized() * radius
    side_v = axis.cross(side_u).normalized() * radius
    offs = (side_u + side_v, -side_u + side_v, -side_u - side_v, side_u - side_v)
    va = [bm.verts.new(a + o) for o in offs]
    vb = [bm.verts.new(b + o) for o in offs]
    faces = []
    for i in range(4):
        ni = (i + 1) % 4
        try:
            faces.append(bm.faces.new((va[i], va[ni], vb[ni], vb[i])))
        except ValueError:
            pass
    try:
        faces.append(bm.faces.new(list(reversed(va))))
        faces.append(bm.faces.new(vb))
    except ValueError:
        pass
    _paint_faces(col_layer, faces, rgba, smooth=False)


def _add_faceted_shell_world(
    bm_glass: bmesh.types.BMesh,
    col_glass,
    bm_frame: bmesh.types.BMesh,
    col_frame,
    bm_glow: bmesh.types.BMesh,
    col_glow,
    origin_xz: tuple[float, float],
    yaw_rad: float,
    base_y: float,
    bot_poly_local: list[tuple[float, float]],
    top_poly_local: list[tuple[float, float, float]],
    glass_rgba: tuple[float, float, float, float],
    frame_rgba: tuple[float, float, float, float],
    glow_rgba: tuple[float, float, float, float],
    add_diagrid: bool = True,
) -> None:
    """
    雕刻重庆大剧院单组不规则倾斜折面玻璃棱壳：
    - bot_poly_local: [(lx, lz), ...] 底部多边形局部坐标
    - top_poly_local: [(lx, ly_above_base, lz), ...] 顶部斜切折面局部坐标
    同时自动生成外露斜交深钢框架肋与顶部折脊发光灯槽
    """
    cs = math.cos(yaw_rad)
    sn = math.sin(yaw_rad)
    ox, oz = origin_xz

    def to_world_pt(lx: float, ly: float, lz: float) -> tuple[float, float, float]:
        return (ox + lx * cs - lz * sn, base_y + ly, oz + lx * sn + lz * cs)

    n = len(bot_poly_local)
    bot_w = [to_world_pt(lx, 0.0, lz) for lx, lz in bot_poly_local]
    top_w = [to_world_pt(lx, ly, lz) for lx, ly, lz in top_poly_local]

    vb = [bm_glass.verts.new(_w(*p)) for p in bot_w]
    vt = [bm_glass.verts.new(_w(*p)) for p in top_w]
    glass_faces = []
    for i in range(n):
        ni = (i + 1) % n
        try:
            glass_faces.append(bm_glass.faces.new((vb[i], vb[ni], vt[ni], vt[i])))
        except ValueError:
            pass
    try:
        ft = bm_glass.faces.new(vt)
        res = bmesh.ops.triangulate(bm_glass, faces=[ft])
        glass_faces.extend(res["faces"])
    except ValueError:
        pass
    _paint_faces(col_glass, glass_faces, glass_rgba, smooth=False)

    # 外部深钢折面轮廓肋与斜交菱形支撑桁架
    for i in range(n):
        ni = (i + 1) % n
        _add_beam_world(bm_frame, col_frame, bot_w[i], top_w[i], 0.52, frame_rgba)
        _add_beam_world(bm_frame, col_frame, top_w[i], top_w[ni], 0.58, frame_rgba)
        _add_beam_world(bm_frame, col_frame, bot_w[i], bot_w[ni], 0.45, frame_rgba)
        # 屋脊边缘嵌入纤细发光灯槽，强化大剧院夜间锐利几何剪影
        _add_beam_world(bm_glow, col_glow, top_w[i], top_w[ni], 0.24, glow_rgba)
        if add_diagrid:
            mid_b = tuple(0.5 * (bot_w[i][k] + bot_w[ni][k]) for k in range(3))
            mid_t = tuple(0.5 * (top_w[i][k] + top_w[ni][k]) for k in range(3))
            mid_l = tuple(0.5 * (bot_w[i][k] + top_w[i][k]) for k in range(3))
            mid_r = tuple(0.5 * (bot_w[ni][k] + top_w[ni][k]) for k in range(3))
            _add_beam_world(bm_frame, col_frame, bot_w[i], mid_t, 0.26, frame_rgba)
            _add_beam_world(bm_frame, col_frame, bot_w[ni], mid_t, 0.26, frame_rgba)
            _add_beam_world(bm_frame, col_frame, top_w[i], mid_b, 0.26, frame_rgba)
            _add_beam_world(bm_frame, col_frame, top_w[ni], mid_b, 0.26, frame_rgba)
            _add_beam_world(bm_frame, col_frame, mid_l, mid_r, 0.24, frame_rgba)


def _build_chongqing_grand_theatre(
    bm_shore: bmesh.types.BMesh,
    col_shore,
    bm_glass: bmesh.types.BMesh,
    col_glass,
    bm_frame: bmesh.types.BMesh,
    col_frame,
    bm_glow: bmesh.types.BMesh,
    col_glow,
) -> None:
    """
    在嘉陵江北岸江北嘴东崖台（wx=-15, wz=-995，正对洪崖洞/千厮门东侧与朝天门来福士）
    雕刻重庆大剧院「孤帆远影」双层折面玻璃战舰地标与三层滨江花岗岩亲水基座
    """
    cx, cz = -22.0, -1022.0
    yaw = math.radians(-14.0)
    base_y = 14.5

    granite_wall = (0.34, 0.37, 0.42, 1.0)
    granite_plaza = (0.46, 0.49, 0.54, 1.0)
    dark_steel = (0.14, 0.17, 0.22, 1.0)
    glass_main = (0.64, 0.86, 0.90, 1.0)
    glass_wing = (0.54, 0.80, 0.88, 1.0)
    glow_cyan_gold = (0.95, 0.88, 0.72, 1.0)
    glow_warm = (1.0, 0.74, 0.36, 1.0)

    # 三层阶梯滨江花岗岩崖台基座（深扎水下 -18m 至 +16.5m，彻底零悬空并无缝连接北岸陆地）
    tier1 = _rot_rect_xz(cx, cz + 6.0, 232.0, 134.0, yaw, chamfer=18.0)
    tier2 = _rot_rect_xz(cx, cz + 2.0, 214.0, 118.0, yaw, chamfer=14.0)
    tier3 = _rot_rect_xz(cx, cz, 196.0, 102.0, yaw, chamfer=10.0)
    _add_prism_world(bm_shore, col_shore, tier1, -18.0, 4.5, granite_wall)
    _add_prism_world(bm_shore, col_shore, tier2, 4.5, 11.2, granite_plaza)
    _add_prism_world(bm_shore, col_shore, tier3, 11.2, base_y, granite_plaza)

    # 临嘉陵江南侧亲水台阶暖金暗藏灯带
    cs, sn = math.cos(yaw), math.sin(yaw)
    for ty, z_off, half_len in ((4.8, 72.5, 102.0), (11.5, 60.5, 96.0), (16.7, 51.0, 88.0)):
        p_l = (cx - half_len * cs - z_off * sn, ty, cz - half_len * sn + z_off * cs)
        p_r = (cx + half_len * cs - z_off * sn, ty, cz + half_len * sn + z_off * cs)
        _add_beam_world(bm_glow, col_glow, p_l, p_r, 0.42, glow_warm)

    # 底部通透暖金入口大堂幕墙核（在大剧院玻璃棱壳裙底形成温暖内透层次）
    lobby = _rot_rect_xz(cx, cz + 8.0, 152.0, 62.0, yaw, chamfer=8.0)
    _add_prism_world(bm_glow, col_glow, lobby, base_y, base_y + 7.5, glow_warm)

    # 棱壳 1：中央主剧场高耸扬帆斜切大棱壳（最高达 base_y + 52m ≈ 68.5m，极具战舰雕塑感）
    _add_faceted_shell_world(
        bm_glass, col_glass, bm_frame, col_frame, bm_glow, col_glow,
        (cx, cz), yaw, base_y,
        bot_poly_local=[(-44.0, 32.0), (36.0, 34.0), (48.0, -4.0), (26.0, -34.0), (-38.0, -30.0)],
        top_poly_local=[(-36.0, 42.0, 22.0), (44.0, 52.0, 26.0), (54.0, 48.0, -2.0), (22.0, 38.0, -26.0), (-30.0, 35.0, -22.0)],
        glass_rgba=glass_main, frame_rgba=dark_steel, glow_rgba=glow_cyan_gold,
    )

    # 棱壳 2：东侧朝向朝天门的尖锐悬挑船首大翼（向前悬挑 26m，经典“孤帆”船头剪影）
    _add_faceted_shell_world(
        bm_glass, col_glass, bm_frame, col_frame, bm_glow, col_glow,
        (cx, cz), yaw, base_y + 2.0,
        bot_poly_local=[(28.0, 26.0), (76.0, 16.0), (88.0, -8.0), (62.0, -26.0), (26.0, -22.0)],
        top_poly_local=[(32.0, 36.0, 18.0), (92.0, 41.0, 14.0), (104.0, 34.0, -6.0), (64.0, 28.0, -20.0), (30.0, 30.0, -18.0)],
        glass_rgba=glass_wing, frame_rgba=dark_steel, glow_rgba=glow_cyan_gold,
    )

    # 棱壳 3：西侧迎千厮门大桥方向的中剧场倾斜折面棱壳
    _add_faceted_shell_world(
        bm_glass, col_glass, bm_frame, col_frame, bm_glow, col_glow,
        (cx, cz), yaw, base_y,
        bot_poly_local=[(-88.0, 22.0), (-38.0, 28.0), (-34.0, -26.0), (-82.0, -20.0)],
        top_poly_local=[(-98.0, 28.0, 14.0), (-34.0, 38.0, 20.0), (-32.0, 33.0, -18.0), (-88.0, 24.0, -14.0)],
        glass_rgba=glass_wing, frame_rgba=dark_steel, glow_rgba=glow_cyan_gold,
    )

    # 棱壳 4：南侧临江前厅斜挑观景棱翼（直面嘉陵江与洪崖洞，形成通透双层玻璃前廊）
    _add_faceted_shell_world(
        bm_glass, col_glass, bm_frame, col_frame, bm_glow, col_glow,
        (cx, cz), yaw, base_y + 4.0,
        bot_poly_local=[(-56.0, 42.0), (48.0, 44.0), (54.0, 24.0), (-52.0, 22.0)],
        top_poly_local=[(-48.0, 21.0, 48.0), (56.0, 24.0, 50.0), (52.0, 26.0, 26.0), (-46.0, 23.0, 24.0)],
        glass_rgba=glass_main, frame_rgba=dark_steel, glow_rgba=glow_cyan_gold,
    )

    # 棱壳 5：顶部斜切折翼天窗冠顶（增加多面体立体层次）
    _add_faceted_shell_world(
        bm_glass, col_glass, bm_frame, col_frame, bm_glow, col_glow,
        (cx, cz), yaw, base_y + 38.0,
        bot_poly_local=[(-22.0, 16.0), (34.0, 18.0), (40.0, -8.0), (-18.0, -10.0)],
        top_poly_local=[(-14.0, 14.0, 10.0), (44.0, 19.0, 12.0), (38.0, 15.0, -6.0), (-12.0, 10.0, -8.0)],
        glass_rgba=glass_wing, frame_rgba=dark_steel, glow_rgba=glow_cyan_gold,
        add_diagrid=False,
    )


def _add_skyline_tower(
    bm_body: bmesh.types.BMesh,
    col_body,
    bm_media: bmesh.types.BMesh,
    col_media,
    bm_outline: bmesh.types.BMesh,
    col_outline,
    cx: float,
    cz: float,
    base_y: float,
    width: float,
    depth: float,
    height: float,
    yaw_rad: float,
    body_rgba: tuple[float, float, float, float],
    outline_rgba: tuple[float, float, float, float],
    style: str = "setback",
    media_south_face: bool = False,
    spire_height: float = 0.0,
) -> None:
    """构建带差异化重庆建筑语汇（斜切帆顶/双阶灯盒/金融巨屏/金色双子）与贴壁灯槽的远景摩天楼"""
    chamfer = min(width, depth) * (0.20 if style in ("ifs", "chamfer") else (0.04 if style == "slab" else 0.12))
    podium_h = min(26.0, height * 0.14)
    podium_poly = _rot_rect_xz(cx, cz, width * 1.14, depth * 1.10, yaw_rad, chamfer=chamfer)
    _add_prism_world(bm_body, col_body, podium_poly, base_y - 12.0, base_y + podium_h, body_rgba)

    main_h = height * (0.80 if style == "ifs" else (0.90 if style == "slab" else 0.76))
    main_poly = _rot_rect_xz(cx, cz, width, depth, yaw_rad, chamfer=chamfer)
    taper = 0.88 if style == "ifs" else (0.98 if style == "slab" else 0.91)
    _add_prism_world(bm_body, col_body, main_poly, base_y + podium_h, base_y + main_h, body_rgba, top_scale=taper)

    crown_base = base_y + main_h
    crown_top = base_y + height

    if style == "slab":
        # 现代金融宽体巨屏大楼：平顶双层通透发光冠框（江北嘴十联屏典型轮廓）
        crown_poly = _rot_rect_xz(cx, cz, width * taper * 0.96, depth * taper * 0.92, yaw_rad, chamfer=chamfer)
        _add_prism_world(bm_body, col_body, crown_poly, crown_base, crown_top, body_rgba, top_scale=0.98)
        ring_top = _rot_rect_xz(cx, cz, width * taper * 0.97, depth * taper * 0.93, yaw_rad, chamfer=chamfer)
        _add_prism_world(bm_outline, col_outline, ring_top, crown_top - 1.6, crown_top + 0.6, outline_rgba, top_scale=0.99)
    elif style == "ifs":
        # 国金中心类超甲级摩天塔：双层阶梯收缩灯盒皇冠 + 顶部标志发光环
        mid_top = crown_base + (crown_top - crown_base) * 0.56
        c1 = _rot_rect_xz(cx, cz, width * taper * 0.88, depth * taper * 0.88, yaw_rad, chamfer=chamfer * 0.8)
        c2 = _rot_rect_xz(cx, cz, width * taper * 0.68, depth * taper * 0.68, yaw_rad, chamfer=chamfer * 0.6)
        _add_prism_world(bm_body, col_body, c1, crown_base, mid_top, body_rgba, top_scale=0.90)
        _add_prism_world(bm_body, col_body, c2, mid_top, crown_top, body_rgba, top_scale=0.84)
        _add_prism_world(bm_outline, col_outline, c1, mid_top - 1.4, mid_top + 0.5, outline_rgba, top_scale=0.91)
        _add_prism_world(bm_outline, col_outline, c2, crown_top - 1.8, crown_top + 0.7, outline_rgba, top_scale=0.85)
    elif style == "chamfer":
        # 切角错层金融塔：不对称阶梯肩部 + 细长退台玻璃冠
        c1 = _rot_rect_xz(cx, cz, width * taper * 0.82, depth * taper * 0.82, yaw_rad, chamfer=chamfer * 0.9)
        _add_prism_world(bm_body, col_body, c1, crown_base, crown_top, body_rgba, top_scale=0.72)
        _add_prism_world(bm_outline, col_outline, c1, crown_top - 1.6, crown_top + 0.6, outline_rgba, top_scale=0.73)
    else:
        # 经典江岸高楼：优雅收分肩部与双道环状发光灯带
        c1 = _rot_rect_xz(cx, cz, width * taper * 0.86, depth * taper * 0.86, yaw_rad, chamfer=chamfer * 0.7)
        _add_prism_world(bm_body, col_body, c1, crown_base, crown_top, body_rgba, top_scale=0.88)
        _add_prism_world(bm_outline, col_outline, c1, crown_top - 1.6, crown_top + 0.6, outline_rgba, top_scale=0.89)

    ring_mid = _rot_rect_xz(cx, cz, width * (taper + 0.008), depth * (taper + 0.008), yaw_rad, chamfer=chamfer)
    _add_prism_world(bm_outline, col_outline, ring_mid, crown_base - 1.2, crown_base + 0.45, outline_rgba, top_scale=1.0)

    # 严格贴合建筑外折角立面的纤细嵌入式竖向发光棱条（收细至 0.32m 避免近景发粗发白）
    n_c = len(main_poly)
    strip_indices = range(0, n_c, max(1, n_c // 4))
    for k in strip_indices:
        bx, bz = main_poly[k]
        tx = cx + (bx - cx) * taper
        tz = cz + (bz - cz) * taper
        p_bot = (bx + (bx - cx) * 0.005, base_y + podium_h + 4.0, bz + (bz - cz) * 0.005)
        p_top = (tx + (tx - cx) * 0.005, crown_base - 1.5, tz + (tz - cz) * 0.005)
        _add_beam_world(bm_outline, col_outline, p_bot, p_top, 0.16, outline_rgba)

    if spire_height > 1.0:
        _add_beam_world(
            bm_outline,
            col_outline,
            (cx, crown_top, cz),
            (cx, crown_top + spire_height, cz),
            0.42,
            outline_rgba,
        )

    # 面向嘉陵江/两江方向的「十联屏」同步巨幕 LED 面板（内收留边并紧贴幕墙 +0.34m 避免浮贴感）
    if media_south_face:
        cs, sn = math.cos(yaw_rad), math.sin(yaw_rad)
        half_w = width * (0.40 if style == "slab" else 0.34)
        face_z = depth * 0.5 + 0.34
        y_lo = base_y + podium_h + 12.0
        y_hi = crown_base - 8.0
        p0 = (cx - half_w * cs - face_z * sn, y_lo, cz - half_w * sn + face_z * cs)
        p1 = (cx + half_w * cs - face_z * sn, y_lo, cz + half_w * sn + face_z * cs)
        p2 = (cx + half_w * taper * cs - face_z * taper * sn, y_hi, cz + half_w * taper * sn + face_z * taper * cs)
        p3 = (cx - half_w * taper * cs - face_z * taper * sn, y_hi, cz - half_w * taper * sn + face_z * taper * cs)
        verts = [bm_media.verts.new(_w(*p)) for p in (p0, p1, p2, p3)]
        try:
            f = bm_media.faces.new(verts)
            _paint_faces(col_media, [f], (1.0, 1.0, 1.0, 1.0), smooth=False)
        except ValueError:
            pass


def _build_jiangbeizui_cbd_and_south_bank(
    bm_shore: bmesh.types.BMesh,
    col_shore,
    bm_body: bmesh.types.BMesh,
    col_body,
    bm_media: bmesh.types.BMesh,
    col_media,
    bm_outline: bmesh.types.BMesh,
    col_outline,
) -> None:
    """构建江北嘴 CBD 18 座核心摩天楼群、十联屏媒体幕墙、北岸台地及长江南岸/弹子石远景天际线"""
    shore_rock = (0.36, 0.39, 0.44, 1.0)
    shore_plaza = (0.46, 0.49, 0.54, 1.0)
    shore_green = (0.22, 0.31, 0.25, 1.0)
    gold_line = (1.0, 0.78, 0.42, 1.0)
    cyan_line = (0.48, 0.88, 1.0, 1.0)
    violet_line = (0.86, 0.56, 1.0, 1.0)

    # 江北嘴北岸三级退台花岗岩亲水护岸与绿坡台地（消除暗黑直立死墙，丰富滨江近景纵深层次）
    jbz_terrace_lower = [
        (-760.0, -922.0),
        (215.0, -922.0),
        (385.0, -1012.0),
        (450.0, -1200.0),
        (320.0, -1490.0),
        (-780.0, -1490.0),
    ]
    jbz_terrace_mid = [
        (-720.0, -956.0),
        (235.0, -956.0),
        (365.0, -1045.0),
        (400.0, -1220.0),
        (295.0, -1480.0),
        (-740.0, -1480.0),
    ]
    jbz_terrace_upper = [
        (-680.0, -1032.0),
        (260.0, -1032.0),
        (340.0, -1245.0),
        (260.0, -1470.0),
        (-700.0, -1470.0),
    ]
    _add_prism_world(bm_shore, col_shore, jbz_terrace_lower, -18.0, 7.6, shore_rock)
    _add_prism_world(bm_shore, col_shore, jbz_terrace_mid, 7.6, 16.4, shore_plaza)
    _add_prism_world(bm_shore, col_shore, jbz_terrace_upper, 16.4, 28.5, shore_green)

    # 江北嘴亲水双层护岸暖金景观灯带（下层亲水步道 + 中层观景台双线齐亮）
    jbz_shore_lower_pts = [
        (-720.0, 8.0, -923.5),
        (-460.0, 8.2, -923.5),
        (-220.0, 8.4, -924.0),
        (95.0, 8.2, -926.0),
        (225.0, 8.0, -942.0),
        (365.0, 7.8, -1015.0),
    ]
    jbz_shore_mid_pts = [
        (-700.0, 16.8, -957.0),
        (-430.0, 16.9, -957.0),
        (-160.0, 17.0, -957.5),
        (115.0, 16.8, -958.5),
        (240.0, 16.6, -965.0),
    ]
    for pts_line in (jbz_shore_lower_pts, jbz_shore_mid_pts):
        for i in range(len(pts_line) - 1):
            _add_beam_world(bm_outline, col_outline, pts_line[i], pts_line[i + 1], 0.34, gold_line)

    # 来福士观景打卡位 (X 60, Z -860) 专属江北嘴花岗岩亲水观景露台与临江暖金扶手栏杆
    deck_cx, deck_cz, deck_yaw = 62.0, -856.0, math.radians(24.0)
    deck_poly = _rot_rect_xz(deck_cx, deck_cz, 48.0, 18.0, deck_yaw, chamfer=3.5)
    _add_prism_world(bm_shore, col_shore, deck_poly, -6.0, 9.25, shore_plaza)
    d_cs, d_sn = math.cos(deck_yaw), math.sin(deck_yaw)
    # 仅在面朝来福士的临江侧修建低矮花岗岩观景压顶与双横梁暖金扶手，背侧开放畅通
    front_z = 8.4
    rail_l = (deck_cx - 21.5 * d_cs - front_z * d_sn, 10.15, deck_cz - 21.5 * d_sn + front_z * d_cs)
    rail_r = (deck_cx + 21.5 * d_cs - front_z * d_sn, 10.15, deck_cz + 21.5 * d_sn + front_z * d_cs)
    curb_l = (deck_cx - 21.5 * d_cs - front_z * d_sn, 9.52, deck_cz - 21.5 * d_sn + front_z * d_cs)
    curb_r = (deck_cx + 21.5 * d_cs - front_z * d_sn, 9.52, deck_cz + 21.5 * d_sn + front_z * d_cs)
    _add_beam_world(bm_outline, col_outline, curb_l, curb_r, 0.16, gold_line)
    _add_beam_world(bm_body, col_body, rail_l, rail_r, 0.09, shore_plaza)
    for post_k in range(-4, 5):
        lx = post_k * 5.0
        px_p = deck_cx + lx * d_cs - front_z * d_sn
        pz_p = deck_cz + lx * d_sn + front_z * d_cs
        _add_beam_world(bm_body, col_body, (px_p, 9.25, pz_p), (px_p, 10.22, pz_p), 0.11, shore_plaza)

    # 江北嘴 CBD 核心摩天建筑群（IFS 316m + 农商行 + 金融城 + 东方国际 + 平安 + 十联屏滨江群楼）
    jbz_towers = [
        # (cx, cz, baseY, w, d, h, yawDeg, bodyColor, outlineColor, style, mediaSouth, spireH)
        # 重庆国金中心 IFS 五指玻璃塔群（江北嘴天际线绝对核心）
        (-185.0, -1195.0, 29.0, 56.0, 52.0, 316.0, -8.0, (0.28, 0.42, 0.58, 1.0), cyan_line, "ifs", True, 26.0),
        (-255.0, -1220.0, 29.0, 46.0, 34.0, 218.0, -8.0, (0.30, 0.44, 0.58, 1.0), gold_line, "slab", True, 0.0),
        (-115.0, -1235.0, 29.0, 44.0, 34.0, 206.0, -8.0, (0.26, 0.40, 0.56, 1.0), cyan_line, "slab", True, 0.0),
        (-220.0, -1285.0, 29.0, 38.0, 36.0, 184.0, -8.0, (0.32, 0.42, 0.54, 1.0), gold_line, "chamfer", False, 0.0),
        (-145.0, -1305.0, 29.0, 38.0, 36.0, 176.0, -8.0, (0.28, 0.38, 0.52, 1.0), violet_line, "setback", False, 0.0),

        # 重庆大剧院正后方超甲级金融塔群（农商行宽体巨屏、东方国际、俊豪 ICFC）
        (-30.0, -1185.0, 29.0, 62.0, 36.0, 268.0, -12.0, (0.24, 0.36, 0.52, 1.0), gold_line, "slab", True, 18.0),
        (68.0, -1165.0, 29.0, 48.0, 44.0, 248.0, -14.0, (0.26, 0.40, 0.56, 1.0), cyan_line, "ifs", True, 14.0),
        (165.0, -1140.0, 29.0, 56.0, 34.0, 232.0, -16.0, (0.30, 0.38, 0.52, 1.0), violet_line, "slab", True, 0.0),
        (248.0, -1115.0, 14.5, 42.0, 40.0, 205.0, -18.0, (0.28, 0.40, 0.54, 1.0), gold_line, "chamfer", True, 0.0),
        (120.0, -1290.0, 29.0, 46.0, 44.0, 224.0, -12.0, (0.26, 0.36, 0.48, 1.0), cyan_line, "chamfer", False, 0.0),
        (225.0, -1265.0, 29.0, 42.0, 40.0, 188.0, -14.0, (0.30, 0.38, 0.48, 1.0), gold_line, "setback", False, 0.0),

        # 千厮门大桥北岸西侧「十联屏」金融城、财信广场与寰宇天下群楼
        (-338.0, -1135.0, 29.0, 60.0, 36.0, 244.0, -4.0, (0.26, 0.38, 0.54, 1.0), cyan_line, "slab", True, 16.0),
        (-428.0, -1105.0, 29.0, 46.0, 42.0, 222.0, -2.0, (0.30, 0.42, 0.54, 1.0), gold_line, "chamfer", True, 0.0),
        (-518.0, -1085.0, 29.0, 54.0, 34.0, 198.0, 2.0, (0.28, 0.38, 0.50, 1.0), violet_line, "slab", True, 0.0),
        (-608.0, -1070.0, 29.0, 42.0, 38.0, 174.0, 4.0, (0.32, 0.40, 0.50, 1.0), gold_line, "setback", False, 0.0),
        (-390.0, -1250.0, 29.0, 48.0, 42.0, 256.0, -4.0, (0.24, 0.36, 0.50, 1.0), cyan_line, "ifs", False, 14.0),
        (-495.0, -1230.0, 29.0, 44.0, 40.0, 210.0, 0.0, (0.28, 0.38, 0.48, 1.0), gold_line, "chamfer", False, 0.0),
        (-300.0, -1010.0, 14.5, 48.0, 30.0, 148.0, -6.0, (0.30, 0.40, 0.52, 1.0), gold_line, "slab", True, 0.0),
    ]
    for cfg in jbz_towers:
        _add_skyline_tower(
            bm_body, col_body, bm_media, col_media, bm_outline, col_outline,
            cfg[0], cfg[1], cfg[2], cfg[3], cfg[4], cfg[5], math.radians(cfg[6]),
            cfg[7], cfg[8], style=cfg[9], media_south_face=cfg[10], spire_height=cfg[11],
        )

    # 长江南岸（多峰起伏南山生态山脊 + 南滨路喜来登双子塔 + 东原1891 + 弹子石长嘉汇天际线）
    south_ridge = [
        (-180.0, 960.0),
        (1180.0, 960.0),
        (1420.0, 1180.0),
        (1240.0, 1480.0),
        (-220.0, 1420.0),
    ]
    danzishi_bank = [
        (1040.0, -480.0),
        (1440.0, -520.0),
        (1480.0, 960.0),
        (1080.0, 960.0),
    ]
    _add_prism_world(bm_shore, col_shore, south_ridge, -18.0, 26.0, shore_rock)
    _add_prism_world(bm_shore, col_shore, danzishi_bank, -18.0, 32.0, shore_rock)

    # 以 5 座错落层叠的青黛南山主峰替代生硬平直棱块，让索道望向南岸呈现真实巴渝连绵山影
    nanshan_peaks = [
        (210.0, 1270.0, 440.0, 270.0, 24.0, 108.0, 12.0, (0.14, 0.22, 0.20, 1.0)),
        (560.0, 1295.0, 480.0, 290.0, 24.0, 162.0, -8.0, (0.13, 0.21, 0.20, 1.0)),
        (920.0, 1250.0, 460.0, 280.0, 24.0, 134.0, 16.0, (0.14, 0.22, 0.21, 1.0)),
        (1235.0, 1040.0, 390.0, 340.0, 28.0, 118.0, -22.0, (0.15, 0.23, 0.21, 1.0)),
        (1310.0, 560.0, 340.0, 420.0, 30.0, 106.0, 8.0, (0.14, 0.22, 0.20, 1.0)),
    ]
    for px_m, pz_m, mw, md, my0, my1, myaw, mcol in nanshan_peaks:
        peak_poly = _rot_rect_xz(px_m, pz_m, mw, md, math.radians(myaw), chamfer=min(mw, md) * 0.34)
        _add_prism_world(bm_shore, col_shore, peak_poly, my0, my1, mcol, top_scale=0.34)

    # 南滨路与弹子石沿江灯火轮廓金线（纤细暖金灯带）
    south_shore_lights = [
        (-120.0, 25.0, 962.0),
        (420.0, 26.0, 962.0),
        (980.0, 26.5, 962.0),
        (1075.0, 29.0, 480.0),
        (1055.0, 30.0, -30.0),
        (1042.0, 28.0, -450.0),
    ]
    for i in range(len(south_shore_lights) - 1):
        _add_beam_world(bm_outline, col_outline, south_shore_lights[i], south_shore_lights[i + 1], 0.34, gold_line)

    # 南岸喜来登金色双子塔 + 东原1891 + 索道正对南滨路高楼群 + 弹子石长嘉汇
    south_towers = [
        # 喜来登国际中心金色双子塔（面朝渝中/索道）
        (360.0, 1085.0, 26.0, 44.0, 40.0, 218.0, 180.0, (0.42, 0.36, 0.24, 1.0), gold_line, "ifs", True, 18.0),
        (455.0, 1085.0, 26.0, 44.0, 40.0, 218.0, 180.0, (0.42, 0.36, 0.24, 1.0), gold_line, "ifs", True, 18.0),
        (140.0, 1110.0, 26.0, 44.0, 42.0, 188.0, 180.0, (0.28, 0.36, 0.48, 1.0), cyan_line, "setback", False, 0.0),
        (640.0, 1105.0, 26.0, 46.0, 42.0, 196.0, 180.0, (0.28, 0.38, 0.50, 1.0), gold_line, "chamfer", False, 0.0),
        (860.0, 1095.0, 26.0, 44.0, 40.0, 188.0, 180.0, (0.30, 0.38, 0.48, 1.0), violet_line, "slab", True, 0.0),
        # 补齐长江索道正视东南岸（东原1891 / 海棠溪 / 弹子石南段）天际线群楼，消除视野空档
        (1045.0, 1020.0, 26.0, 48.0, 40.0, 224.0, -135.0, (0.30, 0.40, 0.52, 1.0), gold_line, "ifs", True, 14.0),
        (1145.0, 860.0, 28.0, 50.0, 38.0, 236.0, -110.0, (0.28, 0.38, 0.52, 1.0), cyan_line, "slab", True, 16.0),
        (1180.0, 680.0, 30.0, 46.0, 40.0, 206.0, -100.0, (0.34, 0.38, 0.48, 1.0), gold_line, "chamfer", True, 0.0),
        (1200.0, 470.0, 32.0, 44.0, 40.0, 192.0, -94.0, (0.28, 0.38, 0.50, 1.0), violet_line, "setback", False, 0.0),
        # 弹子石长嘉汇迎朝天门天际线群楼（面朝西侧来福士）
        (1175.0, -290.0, 32.0, 46.0, 44.0, 238.0, -90.0, (0.26, 0.38, 0.52, 1.0), cyan_line, "ifs", True, 16.0),
        (1190.0, -145.0, 32.0, 44.0, 42.0, 212.0, -90.0, (0.30, 0.40, 0.52, 1.0), gold_line, "setback", True, 0.0),
        (1205.0, 25.0, 32.0, 42.0, 40.0, 194.0, -90.0, (0.28, 0.38, 0.50, 1.0), violet_line, "chamfer", False, 0.0),
        (1210.0, 240.0, 32.0, 44.0, 42.0, 182.0, -90.0, (0.30, 0.38, 0.48, 1.0), gold_line, "setback", False, 0.0),
    ]
    for cfg in south_towers:
        _add_skyline_tower(
            bm_body, col_body, bm_media, col_media, bm_outline, col_outline,
            cfg[0], cfg[1], cfg[2], cfg[3], cfg[4], cfg[5], math.radians(cfg[6]),
            cfg[7], cfg[8], style=cfg[9], media_south_face=cfg[10], spire_height=cfg[11],
        )

    # 南山金鹰/一棵树观景台远景金色剪影冠顶
    eagle_base = _rot_rect_xz(580.0, 1290.0, 28.0, 28.0, math.radians(24.0), chamfer=5.0)
    _add_prism_world(bm_outline, col_outline, eagle_base, 134.0, 174.0, gold_line, top_scale=0.35)


def _finalize_node(
    sc: bpy.types.Scene,
    name: str,
    bm: bmesh.types.BMesh,
    tile_w: float,
    tile_h: float,
) -> bpy.types.Object:
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    _apply_world_box_uvs(bm, tile_w, tile_h)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    sc.collection.objects.link(obj)
    return obj


def build_and_export_jiangbeizui_skyline() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("CQ_JiangbeizuiSkyline_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQ_JiangbeizuiSkyline_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    node_names = (
        "JBZ_Shore_Base",
        "JBZ_Theatre_Glass",
        "JBZ_Theatre_Frame",
        "JBZ_Theatre_Glow",
        "JBZ_Towers_Body",
        "JBZ_MediaScreen_Facade",
        "JBZ_Skyline_Outlines",
    )
    for pref in node_names:
        for obj in [o for o in bpy.data.objects if o.name.startswith(pref)]:
            bpy.data.objects.remove(obj, do_unlink=True)
        for me in [m for m in bpy.data.meshes if m.name.startswith(pref)]:
            bpy.data.meshes.remove(me, do_unlink=True)

    bm_shore = bmesh.new()
    col_shore = bm_shore.loops.layers.color.new("Col")
    bm_t_glass = bmesh.new()
    col_t_glass = bm_t_glass.loops.layers.color.new("Col")
    bm_t_frame = bmesh.new()
    col_t_frame = bm_t_frame.loops.layers.color.new("Col")
    bm_t_glow = bmesh.new()
    col_t_glow = bm_t_glow.loops.layers.color.new("Col")
    bm_body = bmesh.new()
    col_body = bm_body.loops.layers.color.new("Col")
    bm_media = bmesh.new()
    col_media = bm_media.loops.layers.color.new("Col")
    bm_outline = bmesh.new()
    col_outline = bm_outline.loops.layers.color.new("Col")

    _build_chongqing_grand_theatre(
        bm_shore, col_shore,
        bm_t_glass, col_t_glass,
        bm_t_frame, col_t_frame,
        bm_t_glow, col_t_glow,
    )
    _build_jiangbeizui_cbd_and_south_bank(
        bm_shore, col_shore,
        bm_body, col_body,
        bm_media, col_media,
        bm_outline, col_outline,
    )

    objs = {
        "JBZ_Shore_Base": _finalize_node(sc, "JBZ_Shore_Base", bm_shore, 32.0, 24.0),
        "JBZ_Theatre_Glass": _finalize_node(sc, "JBZ_Theatre_Glass", bm_t_glass, 14.0, 14.0),
        "JBZ_Theatre_Frame": _finalize_node(sc, "JBZ_Theatre_Frame", bm_t_frame, 10.0, 10.0),
        "JBZ_Theatre_Glow": _finalize_node(sc, "JBZ_Theatre_Glow", bm_t_glow, 12.0, 12.0),
        "JBZ_Towers_Body": _finalize_node(sc, "JBZ_Towers_Body", bm_body, 26.0, 28.0),
        "JBZ_MediaScreen_Facade": _finalize_node(sc, "JBZ_MediaScreen_Facade", bm_media, 24.0, 24.0),
        "JBZ_Skyline_Outlines": _finalize_node(sc, "JBZ_Skyline_Outlines", bm_outline, 16.0, 16.0),
    }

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
        "polys": {k: len(o.data.polygons) for k, o in objs.items()},
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[jiangbeizui-skyline]", json.dumps(build_and_export_jiangbeizui_skyline(), ensure_ascii=False))
