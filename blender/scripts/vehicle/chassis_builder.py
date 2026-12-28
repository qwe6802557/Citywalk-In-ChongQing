"""
山城越野 SUV 流线车身、内收车顶座舱（Tumblehome）、前后护板与独立动态前后灯组构建模块
严格对齐 Rapier3D 底盘包围盒（宽 1.96m × 长 4.34m，面向 -Y / Three.js +Z，轮拱避让 y=-1.42/+1.38）
"""

from typing import Sequence
import bmesh
import bpy


MAT_PAINT = 0
MAT_CLADDING = 1
MAT_GLASS = 2
MAT_ALLOY = 3
MAT_GRILLE = 4
MAT_AMBER = 5


def _add_extruded_strip(
    bm: bmesh.types.BMesh,
    sections: Sequence[tuple[float, Sequence[tuple[float, float]]]],
    ring_mats: Sequence[int],
    smooth_rings: Sequence[bool] | None = None,
    cap_ends: bool = True,
    span_mat_overrides: dict[tuple[int, int], int] | None = None,
) -> None:
    """
    沿车身纵向 Y 轴截面序列放样对称闭合环体：
    每个截面由 y 坐标与一组环绕 YZ/XZ 平面的闭合二维顶点 (x, z) 给出
    """
    rings: list[list[bmesh.types.BMVert]] = []
    for y_pos, xz_pts in sections:
        ring = [bm.verts.new((x, y_pos, z)) for x, z in xz_pts]
        rings.append(ring)

    pt_count = len(sections[0][1])
    for r_i in range(len(rings) - 1):
        r0 = rings[r_i]
        r1 = rings[r_i + 1]
        for p_i in range(pt_count):
            np_i = (p_i + 1) % pt_count
            default_mat = ring_mats[p_i] if p_i < len(ring_mats) else 0
            mat_idx = (
                span_mat_overrides.get((r_i, p_i), default_mat)
                if span_mat_overrides
                else default_mat
            )
            is_smooth = smooth_rings[p_i] if smooth_rings and p_i < len(smooth_rings) else True
            try:
                f = bm.faces.new((r0[p_i], r0[np_i], r1[np_i], r1[p_i]))
                f.material_index = mat_idx
                f.smooth = is_smooth
            except ValueError:
                pass

    if cap_ends and rings:
        for ring, invert, cap_mat in ((rings[0], True, ring_mats[0]), (rings[-1], False, ring_mats[0])):
            cx = sum(v.co.x for v in ring) / len(ring)
            cy = sum(v.co.y for v in ring) / len(ring)
            cz = sum(v.co.z for v in ring) / len(ring)
            cv = bm.verts.new((cx, cy, cz))
            for i in range(pt_count):
                ni = (i + 1) % pt_count
                tri = (ring[ni], ring[i], cv) if invert else (ring[i], ring[ni], cv)
                try:
                    f = bm.faces.new(tri)
                    f.material_index = cap_mat
                    f.smooth = False
                except ValueError:
                    pass


def _add_chamfer_bar(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    half_extents: tuple[float, float, float],
    mat_idx: int,
    taper_z_top: float = 1.0,
    skew_y_top: float = 0.0,
    smooth: bool = False,
) -> None:
    """在指定位置创建带八角倒角与顶部收分/斜掠的精致汽车外饰件"""
    cx, cy, cz = center
    hx, hy, hz = half_extents
    k = 0.82
    oct_2d = [
        (-k, -1.0), (k, -1.0), (1.0, -k), (1.0, k),
        (k, 1.0), (-k, 1.0), (-1.0, k), (-1.0, -k),
    ]
    bot = [bm.verts.new((cx + ux * hx, cy + uy * hy, cz - hz)) for ux, uy in oct_2d]
    top = [
        bm.verts.new((
            cx + ux * hx * taper_z_top,
            cy + uy * hy * taper_z_top + skew_y_top,
            cz + hz,
        ))
        for ux, uy in oct_2d
    ]
    n = len(oct_2d)
    for i in range(n):
        ni = (i + 1) % n
        f = bm.faces.new((bot[i], bot[ni], top[ni], top[i]))
        f.material_index = mat_idx
        f.smooth = smooth
    ft = bm.faces.new(top)
    ft.material_index = mat_idx
    ft.smooth = smooth
    fb = bm.faces.new(list(reversed(bot)))
    fb.material_index = mat_idx
    fb.smooth = smooth


def _make_hull_profile(
    w_belly: float,
    z_belly: float,
    w_sill: float,
    z_sill: float,
    w_fender: float,
    z_mid: float,
    w_shoulder: float,
    z_belt: float,
    w_crown: float,
    z_crown: float,
) -> list[tuple[float, float]]:
    """生成下车体横截面 10 顶点对称闭合轮廓（底护板 -> 侧裙包边 -> 轮眉腰线 -> 肩线 -> 引擎盖隆起）"""
    return [
        (-w_belly, z_belly),
        (w_belly, z_belly),
        (w_sill, z_sill),
        (w_fender, z_mid),
        (w_shoulder, z_belt),
        (w_crown, z_crown),
        (-w_crown, z_crown),
        (-w_shoulder, z_belt),
        (-w_fender, z_mid),
        (-w_sill, z_sill),
    ]


def _make_cabin_profile(
    w_base: float,
    z_base: float,
    w_glass_top: float,
    z_glass_top: float,
    w_roof: float,
    z_roof: float,
) -> list[tuple[float, float]]:
    """生成上座舱内收玻璃温室（Tumblehome）8 顶点闭合截面"""
    return [
        (-w_base, z_base),
        (w_base, z_base),
        (w_Base := w_base * 0.985, z_base + 0.04),
        (w_glass_top, z_glass_top),
        (w_roof, z_roof),
        (-w_roof, z_roof),
        (-w_glass_top, z_glass_top),
        (-w_Base, z_base + 0.04),
    ]


def build_suv_chassis_and_lamps(
    mat_dict: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
) -> dict[str, bpy.types.Object]:
    """构建山城越野 SUV 主车身及独立前后动态车灯网格对象"""
    bm = bmesh.new()

    # 下车体 11 段纵向放样：高接近角前杠 -> 前轮拱抬升避让(y=-1.42) -> 侧裙收腰 -> 后轮拱避让(y=+1.38) -> 高离去角后杠
    hull_stations = [
        (-2.19, _make_hull_profile(0.66, 0.02, 0.84, 0.08, 0.88, 0.24, 0.84, 0.42, 0.62, 0.45)),
        (-2.06, _make_hull_profile(0.74, -0.08, 0.92, 0.02, 0.95, 0.25, 0.91, 0.47, 0.68, 0.51)),
        (-1.78, _make_hull_profile(0.72, -0.15, 0.94, 0.05, 0.98, 0.28, 0.93, 0.50, 0.70, 0.54)),
        (-1.42, _make_hull_profile(0.64, -0.16, 0.78, 0.16, 0.98, 0.34, 0.94, 0.52, 0.72, 0.56)),
        (-1.02, _make_hull_profile(0.74, -0.19, 0.94, -0.06, 0.96, 0.24, 0.94, 0.54, 0.74, 0.58)),
        (-0.20, _make_hull_profile(0.76, -0.20, 0.94, -0.08, 0.95, 0.22, 0.94, 0.55, 0.76, 0.58)),
        (0.88, _make_hull_profile(0.76, -0.20, 0.94, -0.06, 0.96, 0.24, 0.94, 0.56, 0.76, 0.59)),
        (1.38, _make_hull_profile(0.64, -0.15, 0.78, 0.16, 0.98, 0.35, 0.94, 0.57, 0.75, 0.60)),
        (1.78, _make_hull_profile(0.72, -0.14, 0.93, 0.04, 0.97, 0.28, 0.92, 0.56, 0.72, 0.59)),
        (2.08, _make_hull_profile(0.70, -0.06, 0.89, 0.04, 0.93, 0.26, 0.88, 0.54, 0.68, 0.57)),
        (2.18, _make_hull_profile(0.64, 0.03, 0.82, 0.10, 0.86, 0.26, 0.82, 0.50, 0.64, 0.53)),
    ]
    hull_ring_mats = [
        MAT_CLADDING,
        MAT_CLADDING,
        MAT_CLADDING,
        MAT_PAINT,
        MAT_PAINT,
        MAT_PAINT,
        MAT_PAINT,
        MAT_PAINT,
        MAT_CLADDING,
        MAT_CLADDING,
    ]
    hull_smooth = [False, False, True, True, True, True, True, True, False, False]
    _add_extruded_strip(bm, hull_stations, hull_ring_mats, hull_smooth, cap_ends=True)

    # 引擎盖流线隆起棱线与前挡雨刮导流槽
    _add_chamfer_bar(bm, (0.0, -1.46, 0.568), (0.38, 0.48, 0.014), MAT_PAINT, taper_z_top=0.76, smooth=True)
    _add_chamfer_bar(bm, (0.0, -0.89, 0.575), (0.68, 0.045, 0.014), MAT_CLADDING)

    # 上座舱全景悬浮黑顶温室（两侧保留银灰金属漆 A/D 柱，中央嵌深色前挡、全景天幕与后尾窗玻璃）
    cabin_stations = [
        (-0.88, _make_cabin_profile(0.83, 0.55, 0.77, 0.61, 0.67, 0.63)),
        (-0.40, _make_cabin_profile(0.85, 0.56, 0.73, 0.98, 0.65, 1.04)),
        (0.20, _make_cabin_profile(0.86, 0.56, 0.74, 1.00, 0.66, 1.06)),
        (1.08, _make_cabin_profile(0.85, 0.57, 0.73, 0.99, 0.64, 1.05)),
        (1.66, _make_cabin_profile(0.82, 0.58, 0.69, 0.94, 0.60, 0.99)),
        (1.98, _make_cabin_profile(0.77, 0.56, 0.68, 0.63, 0.59, 0.65)),
    ]
    cabin_ring_mats = [
        MAT_GLASS,
        MAT_GLASS,
        MAT_GLASS,
        MAT_PAINT,
        MAT_PAINT,
        MAT_PAINT,
        MAT_GLASS,
        MAT_GLASS,
    ]
    cabin_span_overrides = {
        (0, 4): MAT_GLASS,
        (2, 4): MAT_GLASS,
        (4, 4): MAT_GLASS,
    }
    _add_extruded_strip(
        bm,
        cabin_stations,
        cabin_ring_mats,
        cap_ends=True,
        span_mat_overrides=cabin_span_overrides,
    )

    # 前脸熏黑蜂窝进气中网、拉丝铝合金前后越野下护板与山城琥珀双拖车钩
    _add_chamfer_bar(bm, (0.0, -2.175, 0.28), (0.50, 0.035, 0.105), MAT_GRILLE, taper_z_top=0.94)
    _add_chamfer_bar(bm, (0.0, -2.185, 0.28), (0.46, 0.038, 0.020), MAT_ALLOY)
    _add_chamfer_bar(bm, (0.0, -2.14, -0.02), (0.54, 0.09, 0.065), MAT_ALLOY, taper_z_top=0.88)
    _add_chamfer_bar(bm, (0.0, 2.13, -0.01), (0.56, 0.08, 0.068), MAT_ALLOY, taper_z_top=0.90)

    for side in (-1.0, 1.0):
        # 前后山城琥珀色越野救援拖车钩 + 双边运动排气尾喉
        _add_chamfer_bar(bm, (side * 0.42, -2.20, 0.02), (0.036, 0.045, 0.032), MAT_AMBER)
        _add_chamfer_bar(bm, (side * 0.44, 2.19, 0.02), (0.034, 0.042, 0.028), MAT_AMBER)
        _add_chamfer_bar(bm, (side * 0.58, 2.18, -0.02), (0.062, 0.055, 0.034), MAT_ALLOY)

        # 前后宽体防擦越野轮眉外扩护甲
        for axle_y in (-1.42, 1.38):
            _add_chamfer_bar(
                bm,
                (side * 0.945, axle_y, 0.24),
                (0.052, 0.46, 0.085),
                MAT_CLADDING,
                taper_z_top=0.85,
                smooth=True,
            )

        # 空气动力学外后视镜与隐藏式拉丝门把手
        _add_chamfer_bar(
            bm,
            (side * 0.97, -0.48, 0.63),
            (0.095, 0.065, 0.048),
            MAT_PAINT,
            taper_z_top=0.82,
            skew_y_top=0.02,
            smooth=True,
        )
        _add_chamfer_bar(bm, (side * 0.952, -0.14, 0.43), (0.014, 0.085, 0.018), MAT_ALLOY)
        _add_chamfer_bar(bm, (side * 0.952, 0.62, 0.44), (0.014, 0.085, 0.018), MAT_ALLOY)

        # 车顶锻造铝合金行李纵轨与橘色点缀支脚
        _add_chamfer_bar(bm, (side * 0.58, 0.42, 1.085), (0.028, 1.02, 0.022), MAT_ALLOY)
        for rack_y in (-0.42, 0.42, 1.26):
            _add_chamfer_bar(bm, (side * 0.58, rack_y, 1.058), (0.032, 0.055, 0.018), MAT_CLADDING)

    # 车顶横向行李架横杆、悬浮式镂空尾翼与尾门机甲铭牌饰板
    _add_chamfer_bar(bm, (0.0, -0.15, 1.102), (0.58, 0.038, 0.014), MAT_ALLOY)
    _add_chamfer_bar(bm, (0.0, 0.95, 1.100), (0.58, 0.038, 0.014), MAT_ALLOY)
    _add_chamfer_bar(
        bm,
        (0.0, 1.80, 1.025),
        (0.68, 0.16, 0.024),
        MAT_CLADDING,
        taper_z_top=0.95,
        skew_y_top=0.04,
        smooth=True,
    )
    _add_chamfer_bar(bm, (0.0, 2.165, 0.27), (0.42, 0.035, 0.11), MAT_CLADDING, taper_z_top=0.92)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    chassis_mesh = bpy.data.meshes.new("Chassis_Body")
    bm.to_mesh(chassis_mesh)
    bm.free()

    for key in ("paint", "cladding", "glass", "alloy", "grille", "amber"):
        chassis_mesh.materials.append(mat_dict[key])

    chassis_obj = bpy.data.objects.new("Chassis_Body", chassis_mesh)
    collection.objects.link(chassis_obj)

    # 独立前大灯网格（矩阵双透镜主灯 + 贯穿式日行灯眉，供 Three.js 动态联动远近光亮度）
    bm_head = bmesh.new()
    for side in (-1.0, 1.0):
        _add_chamfer_bar(bm_head, (side * 0.69, -2.165, 0.29), (0.155, 0.038, 0.052), 0, smooth=True)
        _add_chamfer_bar(bm_head, (side * 0.67, -2.172, 0.365), (0.185, 0.032, 0.016), 0, smooth=True)
    _add_chamfer_bar(bm_head, (0.0, -2.182, 0.362), (0.44, 0.024, 0.010), 0)
    bmesh.ops.recalc_face_normals(bm_head, faces=bm_head.faces)
    head_mesh = bpy.data.meshes.new("Lamp_Headlights")
    bm_head.to_mesh(head_mesh)
    bm_head.free()
    head_mesh.materials.append(mat_dict["headlamp"])
    head_obj = bpy.data.objects.new("Lamp_Headlights", head_mesh)
    collection.objects.link(head_obj)

    # 独立贯穿式尾灯与高位刹车灯网格（供 Three.js 在制动/手刹时动态倍增红光辐射）
    bm_tail = bmesh.new()
    _add_chamfer_bar(bm_tail, (0.0, 2.168, 0.455), (0.82, 0.032, 0.026), 0, smooth=True)
    for side in (-1.0, 1.0):
        _add_chamfer_bar(bm_tail, (side * 0.81, 2.155, 0.375), (0.042, 0.038, 0.088), 0, smooth=True)
    _add_chamfer_bar(bm_tail, (0.0, 1.945, 1.015), (0.34, 0.022, 0.012), 0)
    bmesh.ops.recalc_face_normals(bm_tail, faces=bm_tail.faces)
    tail_mesh = bpy.data.meshes.new("Lamp_Brakelights")
    bm_tail.to_mesh(tail_mesh)
    bm_tail.free()
    tail_mesh.materials.append(mat_dict["taillamp"])
    tail_obj = bpy.data.objects.new("Lamp_Brakelights", tail_mesh)
    collection.objects.link(tail_obj)

    return {
        "chassis": chassis_obj,
        "headlights": head_obj,
        "brakelights": tail_obj,
    }
