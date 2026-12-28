"""
山城越野 SUV 独立原点对齐车轮总成（半径 0.42m × 胎宽 0.30m）构建模块
分别生成轮毂外表面朝向 +X（左轮 Wheel_Unit_L）与 -X（右轮 Wheel_Unit_R）的高细节越野胎与五辐双叉锻造轮毂
"""

import math
import bmesh
import bpy


MAT_TIRE = 0
MAT_ALLOY = 1
MAT_DARK = 2
MAT_AMBER = 3


def _build_single_wheel_mesh(mesh_name: str, outer_sign: float) -> bpy.types.Mesh:
    """
    在局部原点 (0, 0, 0) 构建绕 X 轴旋转的车轮网格：
    outer_sign = +1.0 对应车身左侧车轮（外轮辐朝 +X），-1.0 对应车身右侧车轮（外轮辐朝 -X）
    """
    bm = bmesh.new()
    segs = 28

    # 轮胎与内轮辋回转截面 (x_unsigned, radius, mat_idx)：从外侧琥珀中心锁母经内凹轮辋延伸至内侧胎壁
    rev_profile = [
        (0.118, 0.000, MAT_AMBER),
        (0.126, 0.048, MAT_AMBER),
        (0.116, 0.072, MAT_ALLOY),
        (0.088, 0.105, MAT_DARK),
        (0.088, 0.245, MAT_DARK),
        (0.136, 0.262, MAT_ALLOY),
        (0.144, 0.278, MAT_ALLOY),
        (0.150, 0.305, MAT_TIRE),
        (0.152, 0.375, MAT_TIRE),
        (0.132, 0.414, MAT_TIRE),
        (0.000, 0.418, MAT_TIRE),
        (-0.132, 0.414, MAT_TIRE),
        (-0.150, 0.370, MAT_TIRE),
        (-0.142, 0.278, MAT_TIRE),
        (-0.110, 0.245, MAT_DARK),
        (-0.110, 0.070, MAT_DARK),
        (-0.110, 0.000, MAT_DARK),
    ]

    rings: list[tuple[list[bmesh.types.BMVert], int]] = []
    for x_u, rad, mat_idx in rev_profile:
        px = x_u * outer_sign
        if rad <= 1e-5:
            rings.append(([bm.verts.new((px, 0.0, 0.0))], mat_idx))
        else:
            ring_v = []
            for s in range(segs):
                ang = (2.0 * math.pi * s) / segs
                ring_v.append(bm.verts.new((px, math.cos(ang) * rad, math.sin(ang) * rad)))
            rings.append((ring_v, mat_idx))

    for i in range(len(rings) - 1):
        r0, m0 = rings[i]
        r1, _ = rings[i + 1]
        flip = outer_sign < 0.0
        if len(r0) == 1 and len(r1) > 1:
            c0 = r0[0]
            for s in range(segs):
                ns = (s + 1) % segs
                tri = (c0, r1[ns], r1[s]) if flip else (c0, r1[s], r1[ns])
                f = bm.faces.new(tri)
                f.material_index = m0
                f.smooth = True
        elif len(r0) > 1 and len(r1) == 1:
            c1 = r1[0]
            for s in range(segs):
                ns = (s + 1) % segs
                tri = (r0[s], r0[ns], c1) if flip else (r0[ns], r0[s], c1)
                f = bm.faces.new(tri)
                f.material_index = m0
                f.smooth = True
        elif len(r0) == segs and len(r1) == segs:
            for s in range(segs):
                ns = (s + 1) % segs
                quad = (r0[s], r1[s], r1[ns], r0[ns]) if flip else (r0[s], r0[ns], r1[ns], r1[s])
                f = bm.faces.new(quad)
                f.material_index = m0
                f.smooth = True

    # 五组双叉锻造铝合金轮辐（滚动时呈现极高辨识度旋转动态）
    for spoke_i in range(5):
        base_ang = (2.0 * math.pi * spoke_i) / 5.0
        for fork_off in (-0.11, 0.11):
            a_in = base_ang + fork_off * 0.65
            a_out = base_ang + fork_off * 1.15
            w_ang = 0.055
            r_in, r_out = 0.072, 0.264
            x_front_in = 0.118 * outer_sign
            x_front_out = 0.138 * outer_sign
            x_back = 0.092 * outer_sign

            pts = [
                (x_front_in, math.cos(a_in - w_ang) * r_in, math.sin(a_in - w_ang) * r_in),
                (x_front_in, math.cos(a_in + w_ang) * r_in, math.sin(a_in + w_ang) * r_in),
                (x_front_out, math.cos(a_out + w_ang * 0.7) * r_out, math.sin(a_out + w_ang * 0.7) * r_out),
                (x_front_out, math.cos(a_out - w_ang * 0.7) * r_out, math.sin(a_out - w_ang * 0.7) * r_out),
                (x_back, math.cos(a_in - w_ang) * r_in, math.sin(a_in - w_ang) * r_in),
                (x_back, math.cos(a_in + w_ang) * r_in, math.sin(a_in + w_ang) * r_in),
                (x_back, math.cos(a_out + w_ang * 0.7) * r_out, math.sin(a_out + w_ang * 0.7) * r_out),
                (x_back, math.cos(a_out - w_ang * 0.7) * r_out, math.sin(a_out - w_ang * 0.7) * r_out),
            ]
            sv = [bm.verts.new(p) for p in pts]
            faces_idx = [
                (0, 1, 2, 3),
                (7, 6, 5, 4),
                (0, 4, 5, 1),
                (1, 5, 6, 2),
                (2, 6, 7, 3),
                (3, 7, 4, 0),
            ]
            for f_idx in faces_idx:
                f = bm.faces.new([sv[k] for k in f_idx])
                f.material_index = MAT_ALLOY
                f.smooth = False

    # 14 组全地形AT越野胎肩块（增强行驶滚动视觉反馈）
    for lug_i in range(14):
        ang0 = (2.0 * math.pi * lug_i) / 14.0
        ang1 = ang0 + (math.pi / 14.0) * 1.15
        r_base, r_top = 0.413, 0.423
        hx = 0.136
        lug_pts = [
            (-hx, math.cos(ang0) * r_base, math.sin(ang0) * r_base),
            (hx, math.cos(ang0) * r_base, math.sin(ang0) * r_base),
            (hx * 0.92, math.cos(ang0) * r_top, math.sin(ang0) * r_top),
            (-hx * 0.92, math.cos(ang0) * r_top, math.sin(ang0) * r_top),
            (-hx, math.cos(ang1) * r_base, math.sin(ang1) * r_base),
            (hx, math.cos(ang1) * r_base, math.sin(ang1) * r_base),
            (hx * 0.92, math.cos(ang1) * r_top, math.sin(ang1) * r_top),
            (-hx * 0.92, math.cos(ang1) * r_top, math.sin(ang1) * r_top),
        ]
        lv = [bm.verts.new(p) for p in lug_pts]
        for f_idx in ((0, 1, 2, 3), (7, 6, 5, 4), (3, 2, 6, 7), (1, 5, 6, 2), (0, 3, 7, 4)):
            f = bm.faces.new([lv[k] for k in f_idx])
            f.material_index = MAT_TIRE
            f.smooth = False

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(mesh_name)
    bm.to_mesh(mesh)
    bm.free()
    return mesh


def build_suv_wheel_units(
    mat_dict: dict[str, bpy.types.Material],
    collection: bpy.types.Collection,
) -> dict[str, bpy.types.Object]:
    """构建左右两侧原点对齐的独立越野车轮节点 Wheel_Unit_L 与 Wheel_Unit_R"""
    wheel_mats = [mat_dict["tire"], mat_dict["alloy"], mat_dict["cladding"], mat_dict["amber"]]
    out: dict[str, bpy.types.Object] = {}

    for key, obj_name, sign in (("left", "Wheel_Unit_L", 1.0), ("right", "Wheel_Unit_R", -1.0)):
        mesh = _build_single_wheel_mesh(obj_name, sign)
        for m in wheel_mats:
            mesh.materials.append(m)
        obj = bpy.data.objects.new(obj_name, mesh)
        collection.objects.link(obj)
        out[key] = obj

    return out
