"""
Blender 5.1 重庆两江游船/渡轮（高精仿古鎏金飞檐画舫 + 现代双层全景观光客船）自动化建模与 GLB 导出脚本
原点 (0,0,0) 精准位于水线中心，船头朝向 Blender -Y（导出至 Three.js 后沿 +Z 前进）
包含：11 截面流线外飘船体、真实弧线翘角巴渝重檐飞檐、朱红雕梁柱廊、球形红灯笼串、观景楼梯、救生圈、驾驶台雷达与双桅杆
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
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "liangjiang_ferry_raw.glb"


def _make_pbr_mat(
    name: str,
    base_color: tuple[float, float, float, float],
    roughness: float,
    metallic: float,
    emission: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
    coat_weight: float = 0.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
        bsdf.inputs["Coat Roughness"].default_value = 0.10
    if alpha < 0.99:
        bsdf.inputs["Alpha"].default_value = alpha
        if hasattr(mat, "blend_method"):
            mat.blend_method = "BLEND"
    if emission is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = emission
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def _add_lofted_hull(
    bm: bmesh.types.BMesh,
    sections: list[tuple[float, list[tuple[float, float]]]],
    ring_mats: list[int],
) -> None:
    rings: list[list[bmesh.types.BMVert]] = []
    for y_pos, pts in sections:
        rings.append([bm.verts.new((x, y_pos, z)) for x, z in pts])

    n = len(sections[0][1])
    for r_i in range(len(rings) - 1):
        r0 = rings[r_i]
        r1 = rings[r_i + 1]
        for i in range(n):
            ni = (i + 1) % n
            f = bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))
            f.material_index = ring_mats[i]
            f.smooth = True

    for ring, invert, cap_mat in ((rings[0], True, 0), (rings[-1], False, 0)):
        cx = sum(v.co.x for v in ring) / len(ring)
        cy = sum(v.co.y for v in ring) / len(ring)
        cz = sum(v.co.z for v in ring) / len(ring)
        cv = bm.verts.new((cx, cy, cz))
        for i in range(n):
            ni = (i + 1) % n
            tri = (ring[ni], ring[i], cv) if invert else (ring[i], ring[ni], cv)
            f = bm.faces.new(tri)
            f.material_index = cap_mat
            f.smooth = False


def _add_box(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    size: tuple[float, float, float],
    mat_idx: int,
    bevel: float = 0.0,
    segments: int = 2,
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
    rot_euler: tuple[float, float, float],
    mat_idx: int,
    radius2: float | None = None,
) -> None:
    r2 = radius if radius2 is None else radius2
    res = bmesh.ops.create_cone(
        bm, cap_ends=True, cap_tris=False, segments=segments, radius1=radius, radius2=r2, depth=depth
    )
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m, verts=res["verts"])
    vset = set(res["verts"])
    for f in bm.faces:
        if all(v in vset for v in f.verts):
            f.material_index = mat_idx
            f.smooth = True


def _add_lantern(bm: bmesh.types.BMesh, center: tuple[float, float, float], mat_lantern: int, mat_gold: int) -> None:
    """挂于飞檐下的仿古渝派球形红灯笼（顶底金箍 + 发光红绸灯身）"""
    cx, cy, cz = center
    res = bmesh.ops.create_uvsphere(bm, u_segments=10, v_segments=6, radius=0.17)
    bmesh.ops.transform(
        bm,
        matrix=Matrix.Translation((cx, cy, cz)) @ Matrix.Diagonal((0.92, 0.92, 1.18, 1.0)),
        verts=res["verts"],
    )
    vset = set(res["verts"])
    for f in bm.faces:
        if all(v in vset for v in f.verts):
            f.material_index = mat_lantern
            f.smooth = True
    _add_cylinder(bm, (cx, cy, cz + 0.21), 0.08, 0.05, 8, (0.0, 0.0, 0.0), mat_gold)
    _add_cylinder(bm, (cx, cy, cz - 0.21), 0.07, 0.05, 8, (0.0, 0.0, 0.0), mat_gold)


def _add_curved_bayu_roof(
    bm: bmesh.types.BMesh,
    center_y: float,
    half_len: float,
    half_w: float,
    z_eave: float,
    ridge_h: float,
    corner_lift: float,
    roof_mat: int,
    gold_mat: int,
) -> None:
    """真正弧面凹曲起翘的巴渝歇山飞檐屋顶（横向悬链曲坡 + 四角上翘 + 屋脊鎏金正吻）"""
    nx = 9
    ny = 11
    grid_top = []
    grid_bot = []
    thickness = 0.14
    for iy in range(ny):
        v = -1.0 + 2.0 * iy / (ny - 1)
        y = center_y + v * half_len
        row_t = []
        row_b = []
        for ix in range(nx):
            u = -1.0 + 2.0 * ix / (nx - 1)
            au = abs(u)
            av = abs(v)
            # 凹曲悬链屋面坡度 + 四角飞檐翘角抬升
            x = u * half_w * (1.0 + 0.07 * (av ** 3))
            ridge_curve = ((1.0 - au) ** 1.65) * ridge_h * (1.0 - 0.28 * (av ** 4))
            upturn = (au ** 2.6) * (0.34 + 0.66 * (av ** 2.2)) * corner_lift
            z = z_eave + ridge_curve + upturn
            row_t.append(bm.verts.new((x, y, z)))
            row_b.append(bm.verts.new((x, y, z - thickness)))
        grid_top.append(row_t)
        grid_bot.append(row_b)

    for iy in range(ny - 1):
        for ix in range(nx - 1):
            ft = bm.faces.new((grid_top[iy][ix], grid_top[iy][ix + 1], grid_top[iy + 1][ix + 1], grid_top[iy + 1][ix]))
            ft.material_index = roof_mat
            ft.smooth = True
            fb = bm.faces.new((grid_bot[iy + 1][ix], grid_bot[iy + 1][ix + 1], grid_bot[iy][ix + 1], grid_bot[iy][ix]))
            fb.material_index = roof_mat
            fb.smooth = True

    # 四周檐口镶鎏金边饰
    for ix in range(nx - 1):
        for row_idx in (0, ny - 1):
            a0, a1 = grid_top[row_idx][ix], grid_top[row_idx][ix + 1]
            b0, b1 = grid_bot[row_idx][ix], grid_bot[row_idx][ix + 1]
            fe = bm.faces.new((a0, b0, b1, a1) if row_idx == 0 else (a0, a1, b1, b0))
            fe.material_index = gold_mat
            fe.smooth = False
    for iy in range(ny - 1):
        for col_idx in (0, nx - 1):
            a0, a1 = grid_top[iy][col_idx], grid_top[iy + 1][col_idx]
            b0, b1 = grid_bot[iy][col_idx], grid_bot[iy + 1][col_idx]
            fe = bm.faces.new((a0, a1, b1, b0) if col_idx == 0 else (a0, b0, b1, a1))
            fe.material_index = gold_mat
            fe.smooth = False

    # 屋顶正脊与两端翘脊鎏金吻兽饰件
    _add_box(bm, (0.0, center_y, z_eave + ridge_h + 0.06), (0.24, half_len * 1.56, 0.22), gold_mat, bevel=0.04, segments=2)
    for sy in (-1.0, 1.0):
        _add_box(bm, (0.0, center_y + sy * half_len * 0.78, z_eave + ridge_h + 0.24), (0.30, 0.36, 0.32), gold_mat, bevel=0.05, segments=2)


def _hull_profile(w_keel: float, w_chine: float, w_gunwale: float, z_keel: float, z_deck: float) -> list[tuple[float, float]]:
    return [
        (-w_keel, z_keel),
        (w_keel, z_keel),
        (w_chine * 0.88, z_keel * 0.48),
        (w_chine, -0.08),
        (w_gunwale * 0.96, z_deck * 0.56),
        (w_gunwale, z_deck),
        (w_gunwale * 0.94, z_deck + 0.22),
        (-w_gunwale * 0.94, z_deck + 0.22),
        (-w_gunwale, z_deck),
        (-w_gunwale * 0.96, z_deck * 0.56),
        (-w_chine, -0.08),
        (-w_chine * 0.88, z_keel * 0.48),
    ]


def build_and_export_liangjiang_ferry() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("LiangjiangFerry_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("LiangjiangFerry_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    # 材质表：0=hull_navy, 1=waterline_red, 2=ivory_cabin, 3=timber_deck, 4=glass, 5=warm_glow,
    #         6=gold_ribbon, 7=nav_green, 8=nav_red, 9=crimson_pillar, 10=roof_tile, 11=lantern_glow, 12=lifebuoy_orange
    mats = [
        _make_pbr_mat("Mat_Ferry_HullNavy", (0.08, 0.13, 0.21, 1.0), 0.30, 0.46, coat_weight=0.55),
        _make_pbr_mat("Mat_Ferry_WaterlineRed", (0.64, 0.11, 0.10, 1.0), 0.40, 0.18),
        _make_pbr_mat("Mat_Ferry_Ivory", (0.91, 0.89, 0.84, 1.0), 0.28, 0.16, coat_weight=0.35),
        _make_pbr_mat("Mat_Ferry_Timber", (0.40, 0.25, 0.14, 1.0), 0.66, 0.05),
        _make_pbr_mat("Mat_Ferry_Glass", (0.04, 0.08, 0.14, 1.0), 0.06, 0.36, alpha=0.44, coat_weight=0.8),
        _make_pbr_mat(
            "Mat_Ferry_WarmGlow",
            (0.98, 0.86, 0.56, 1.0),
            0.22,
            0.04,
            emission=(1.0, 0.74, 0.30, 1.0),
            emission_strength=1.65,
        ),
        _make_pbr_mat(
            "Mat_Ferry_GoldRibbon",
            (0.90, 0.68, 0.22, 1.0),
            0.22,
            0.80,
            emission=(0.98, 0.70, 0.22, 1.0),
            emission_strength=1.10,
        ),
        _make_pbr_mat(
            "Mat_Ferry_NavGreen",
            (0.10, 0.92, 0.46, 1.0),
            0.20,
            0.10,
            emission=(0.12, 0.96, 0.48, 1.0),
            emission_strength=2.8,
        ),
        _make_pbr_mat(
            "Mat_Ferry_NavRed",
            (0.96, 0.14, 0.14, 1.0),
            0.20,
            0.10,
            emission=(1.0, 0.16, 0.14, 1.0),
            emission_strength=2.8,
        ),
        _make_pbr_mat("Mat_Ferry_CrimsonPillar", (0.56, 0.11, 0.09, 1.0), 0.36, 0.18, coat_weight=0.45),
        _make_pbr_mat("Mat_Ferry_RoofTile", (0.14, 0.17, 0.23, 1.0), 0.46, 0.18),
        _make_pbr_mat(
            "Mat_Ferry_WarmGlowLantern",
            (0.94, 0.20, 0.12, 1.0),
            0.26,
            0.05,
            emission=(1.0, 0.26, 0.10, 1.0),
            emission_strength=2.4,
        ),
        _make_pbr_mat("Mat_Ferry_Lifebuoy", (0.94, 0.36, 0.08, 1.0), 0.48, 0.08),
    ]

    bm = bmesh.new()
    # 11 截面顺滑外飘画舫船体（-Y 尖艏破浪首柱，+Y 宽阔游步艉甲板）
    hull_sections = [
        (-13.6, _hull_profile(0.10, 0.24, 0.46, -0.45, 2.28)),
        (-12.2, _hull_profile(0.55, 1.28, 1.72, -0.82, 2.08)),
        (-10.0, _hull_profile(1.28, 2.22, 2.68, -1.06, 1.92)),
        (-7.0, _hull_profile(2.10, 2.98, 3.34, -1.16, 1.78)),
        (-3.2, _hull_profile(2.50, 3.24, 3.54, -1.18, 1.72)),
        (0.8, _hull_profile(2.58, 3.28, 3.58, -1.18, 1.70)),
        (4.8, _hull_profile(2.52, 3.22, 3.52, -1.15, 1.68)),
        (8.2, _hull_profile(2.34, 3.04, 3.34, -1.06, 1.68)),
        (10.8, _hull_profile(2.12, 2.82, 3.10, -0.94, 1.70)),
        (12.4, _hull_profile(1.90, 2.58, 2.88, -0.84, 1.74)),
        (13.2, _hull_profile(1.74, 2.40, 2.72, -0.76, 1.78)),
    ]
    hull_mats = [1, 1, 1, 0, 0, 3, 3, 3, 0, 0, 1, 1]
    _add_lofted_hull(bm, hull_sections, hull_mats)

    # 船首系缆双柱 + 船锚 + 船尾双推进舵舱
    for sx in (-1.35, 1.35):
        _add_cylinder(bm, (sx, -10.8, 2.15), 0.14, 0.48, 10, (0.0, 0.0, 0.0), 0)
        _add_box(bm, (sx * 1.45, -10.5, 1.15), (0.16, 0.36, 0.46), 0, bevel=0.03)
    for sx in (-1.2, 1.2):
        _add_cylinder(bm, (sx, 11.4, -0.78), 0.32, 0.72, 12, (math.pi * 0.5, 0.0, 0.0), 6)

    # 船舷四周实木栏杆、鎏金轮廓灯带与救生圈
    for sx in (-3.48, 3.48):
        _add_box(bm, (sx, 0.4, 1.88), (0.16, 19.8, 0.16), 6, bevel=0.02)
        _add_box(bm, (sx * 0.96, 0.4, 2.66), (0.10, 19.0, 0.09), 3, bevel=0.02)
        for py in range(-8, 12, 2):
            _add_cylinder(bm, (sx * 0.96, float(py), 2.24), 0.04, 0.82, 8, (0.0, 0.0, 0.0), 9)
        for ly in (-4.5, 2.5, 8.5):
            _add_cylinder(bm, (sx * 0.99, ly, 2.28), 0.26, 0.09, 14, (0.0, math.pi * 0.5, 0.0), 12)

    # 一层豪华全景宴会客舱（朱红立柱柱廊 + 半透明幕墙 + 暖光内景桌椅吊灯）
    _add_box(bm, (0.0, 0.9, 1.98), (5.30, 16.4, 0.18), 3)
    _add_box(bm, (0.0, 0.9, 4.18), (5.45, 16.6, 0.22), 2, bevel=0.05)
    # 室内暖光主厅与餐桌轮廓
    _add_box(bm, (0.0, 0.9, 3.12), (4.65, 14.4, 1.55), 5)
    for sx in (-2.68, 2.68):
        _add_box(bm, (sx, 0.9, 3.12), (0.06, 15.2, 1.66), 4)
        for py in (-6.5, -4.0, -1.5, 1.0, 3.5, 6.0, 8.5):
            _add_cylinder(bm, (sx * 1.02, py, 3.08), 0.12, 2.25, 10, (0.0, 0.0, 0.0), 9)
            _add_lantern(bm, (sx * 1.12, py, 3.92), 11, 6)

    # 二层仿古观景回廊大甲板 + 船尾双向登梯 + 雕花护栏
    _add_box(bm, (0.0, 1.0, 4.46), (6.36, 19.2, 0.26), 3, bevel=0.06)
    _add_box(bm, (0.0, 1.0, 4.58), (6.52, 19.4, 0.14), 6, bevel=0.02)
    for sx in (-3.12, 3.12):
        _add_box(bm, (sx, 1.0, 5.26), (0.09, 18.6, 0.08), 9, bevel=0.02)
        for py in range(-8, 11, 2):
            _add_cylinder(bm, (sx, float(py), 4.88), 0.038, 0.76, 8, (0.0, 0.0, 0.0), 9)
    # 船尾外置倾斜观光楼梯（连接一层甲板至二层甲板）
    for sx in (-1.45, 1.45):
        _add_box(bm, (sx, 10.6, 3.18), (0.86, 2.85, 0.16), 3, rot_euler=(0.76, 0.0, 0.0))

    # 二层仿古巴渝画舫主殿（朱红列柱 + 暖光全景窗 + 真正弧曲翘角重檐飞檐屋顶）
    _add_box(bm, (0.0, 1.8, 5.76), (4.68, 13.0, 2.22), 2, bevel=0.08)
    _add_box(bm, (0.0, 1.8, 5.78), (4.22, 11.4, 1.38), 5)
    for sx in (-2.38, 2.38):
        _add_box(bm, (sx, 1.8, 5.78), (0.06, 11.8, 1.44), 4)
        for py in (-4.2, -1.8, 0.6, 3.0, 5.4, 7.8):
            _add_cylinder(bm, (sx * 1.04, py, 5.76), 0.11, 2.28, 10, (0.0, 0.0, 0.0), 9)
            _add_lantern(bm, (sx * 1.24, py, 6.66), 11, 6)

    # 二层主殿弧曲翘角巴渝重檐大飞檐 + 顶层小歇山攒尖重檐阁楼
    _add_curved_bayu_roof(bm, 1.8, 8.1, 3.45, 6.96, 1.15, 0.72, 10, 6)
    _add_box(bm, (0.0, 1.8, 8.15), (2.75, 6.6, 0.92), 9, bevel=0.05)
    _add_box(bm, (0.0, 1.8, 8.18), (2.82, 5.6, 0.56), 5)
    _add_curved_bayu_roof(bm, 1.8, 4.2, 2.15, 8.64, 0.85, 0.52, 10, 6)

    # 前置现代化流线全景观景驾驶台 + 白色旋转雷达罩 + 倾斜信号双桅杆
    _add_box(bm, (0.0, -6.2, 5.62), (3.82, 3.65, 1.92), 2, bevel=0.14, segments=3)
    _add_box(bm, (0.0, -7.2, 5.82), (3.62, 1.62, 1.02), 4, rot_euler=(0.14, 0.0, 0.0))
    _add_box(bm, (0.0, -6.1, 6.70), (4.12, 4.05, 0.22), 2, bevel=0.06, segments=2)
    _add_box(bm, (0.0, -6.1, 6.82), (4.22, 4.15, 0.10), 6)
    # 雷达罩与通信信号桅杆
    _add_cylinder(bm, (0.0, -6.5, 7.12), 0.42, 0.34, 16, (0.0, 0.0, 0.0), 2)
    _add_cylinder(bm, (0.0, -5.5, 8.42), 0.10, 3.45, 10, (-0.18, 0.0, 0.0), 2, radius2=0.05)
    _add_cylinder(bm, (0.0, -5.7, 9.25), 0.045, 2.15, 8, (0.0, math.pi * 0.5, 0.0), 6)
    _add_cylinder(bm, (0.0, -5.5, 8.35), 0.035, 1.42, 8, (0.0, math.pi * 0.5, 0.0), 6)

    # 左舷红灯 / 右舷绿灯 / 船首大功率探照灯 / 船尾暖光尾灯
    _add_box(bm, (2.28, -6.4, 6.45), (0.24, 0.28, 0.24), 8, bevel=0.04)
    _add_box(bm, (-2.28, -6.4, 6.45), (0.24, 0.28, 0.24), 7, bevel=0.04)
    _add_cylinder(bm, (0.0, -8.12, 5.18), 0.22, 0.24, 14, (math.pi * 0.5, 0.0, 0.0), 5)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("Ferry_Hull_Mesh")
    bm.to_mesh(me)
    bm.free()
    for m in mats:
        me.materials.append(m)

    ferry_obj = bpy.data.objects.new("Ferry_Hull", me)
    sc.collection.objects.link(ferry_obj)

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
        "polys": len(ferry_obj.data.polygons),
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[liangjiang-ferry]", json.dumps(build_and_export_liangjiang_ferry(), ensure_ascii=False))
