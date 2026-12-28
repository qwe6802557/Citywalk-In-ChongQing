"""
第三人称都市机能探险者（1.78m 标准身高，面向 -Y / Three.js +Z）分段解剖网格构建模块
在关节弯曲区（髋、膝、踝、腰、胸、肩、肘、颈）预留加密环线，并记录每个顶点的解剖分区以便精确分配骨骼权重
"""

import math
from typing import Sequence
import bmesh
import bpy


MAT_SKIN = 0
MAT_HAIR = 1
MAT_JACKET = 2
MAT_INNER = 3
MAT_PANTS = 4
MAT_SOLE = 5
MAT_GLOW = 6


class TaggedBodyBuilder:
    """构建单网格多材质角色模型，同时维护与顶点一一对应的解剖部位标签列表"""

    def __init__(self) -> None:
        self.bm = bmesh.new()
        self.part_tags: list[str] = []

    def _new_vert(self, co: tuple[float, float, float], tag: str) -> bmesh.types.BMVert:
        v = self.bm.verts.new(co)
        self.part_tags.append(tag)
        return v

    def add_lofted_limb(
        self,
        sections: Sequence[tuple[float, float, float, float, float, int]],
        part_tag: str,
        radial_segments: int = 12,
        cap_start: bool = True,
        cap_end: bool = True,
    ) -> None:
        """
        沿截面序列放样椭圆管状肢体或躯干：
        每个 section 为 (cx, cy, cz, rx, ry, mat_idx)
        """
        rings: list[tuple[list[bmesh.types.BMVert], int]] = []
        for cx, cy, cz, rx, ry, mat_idx in sections:
            ring_v = []
            for s in range(radial_segments):
                ang = (2.0 * math.pi * s) / radial_segments
                px = cx + math.cos(ang) * rx
                py = cy + math.sin(ang) * ry
                ring_v.append(self._new_vert((px, py, cz), part_tag))
            rings.append((ring_v, mat_idx))

        for r_i in range(len(rings) - 1):
            r0, mat0 = rings[r_i]
            r1, _ = rings[r_i + 1]
            for s in range(radial_segments):
                ns = (s + 1) % radial_segments
                try:
                    f = self.bm.faces.new((r0[s], r0[ns], r1[ns], r1[s]))
                    f.material_index = mat0
                    f.smooth = True
                except ValueError:
                    pass

        if cap_start and len(rings) > 0:
            r_first, m_first = rings[0]
            self._cap_ring(r_first, m_first, invert=True, tag=part_tag)
        if cap_end and len(rings) > 0:
            r_last, m_last = rings[-1]
            self._cap_ring(r_last, m_last, invert=False, tag=part_tag)

    def _cap_ring(
        self,
        ring: list[bmesh.types.BMVert],
        mat_idx: int,
        invert: bool,
        tag: str,
    ) -> None:
        cx = sum(v.co.x for v in ring) / len(ring)
        cy = sum(v.co.y for v in ring) / len(ring)
        cz = sum(v.co.z for v in ring) / len(ring)
        center_v = self._new_vert((cx, cy, cz), tag)
        n = len(ring)
        for i in range(n):
            ni = (i + 1) % n
            tri = (ring[ni], ring[i], center_v) if invert else (ring[i], ring[ni], center_v)
            try:
                f = self.bm.faces.new(tri)
                f.material_index = mat_idx
                f.smooth = True
            except ValueError:
                pass

    def add_beveled_pod(
        self,
        sections: Sequence[tuple[float, float, float, float, float, int]],
        part_tag: str,
        smooth_shade: bool = True,
    ) -> None:
        """沿 Z 轴截面放样圆角八边形机能配件（运动鞋、人体工学背包、贴合护具），消除生硬六面方块感"""
        chamfer = 0.76
        unit_oct = [
            (-chamfer, -1.0),
            (chamfer, -1.0),
            (1.0, -chamfer),
            (1.0, chamfer),
            (chamfer, 1.0),
            (-chamfer, 1.0),
            (-1.0, chamfer),
            (-1.0, -chamfer),
        ]
        rings: list[tuple[list[bmesh.types.BMVert], int]] = []
        for cx, cy, cz, hx, hy, mat_idx in sections:
            ring_v = [
                self._new_vert((cx + ux * hx, cy + uy * hy, cz), part_tag)
                for ux, uy in unit_oct
            ]
            rings.append((ring_v, mat_idx))

        n = len(unit_oct)
        for r_i in range(len(rings) - 1):
            r0, mat0 = rings[r_i]
            r1, _ = rings[r_i + 1]
            for s in range(n):
                ns = (s + 1) % n
                try:
                    f = self.bm.faces.new((r0[s], r0[ns], r1[ns], r1[s]))
                    f.material_index = mat0
                    f.smooth = smooth_shade
                except ValueError:
                    pass

        if rings:
            self._cap_ring(rings[0][0], rings[0][1], invert=True, tag=part_tag)
            self._cap_ring(rings[-1][0], rings[-1][1], invert=False, tag=part_tag)

    def add_wrap_visor(
        self,
        mat_frame: int,
        mat_lens: int,
        part_tag: str,
    ) -> None:
        """构建贴合面部曲率的环绕式流线运动墨镜与翡翠绿镀膜镜片"""
        arc_angles = [-0.62, -0.32, 0.0, 0.32, 0.62]
        z_bot, z_top = 1.644, 1.674
        rx_face, ry_face = 0.106, 0.116

        for thickness_off, z_pad, mat_idx in ((0.006, 0.004, mat_frame), (0.010, 0.0, mat_lens)):
            front_bot = []
            front_top = []
            back_bot = []
            back_top = []
            for a in arc_angles:
                sx = math.sin(a)
                cy_dir = -math.cos(a)
                x_in = sx * rx_face
                y_in = cy_dir * ry_face - 0.012
                x_out = sx * (rx_face + thickness_off)
                y_out = cy_dir * (ry_face + thickness_off) - 0.012
                front_bot.append(self._new_vert((x_out, y_out, z_bot - z_pad), part_tag))
                front_top.append(self._new_vert((x_out, y_out, z_top + z_pad), part_tag))
                back_bot.append(self._new_vert((x_in, y_in, z_bot - z_pad), part_tag))
                back_top.append(self._new_vert((x_in, y_in, z_top + z_pad), part_tag))

            for i in range(len(arc_angles) - 1):
                for quad in (
                    (front_bot[i], front_bot[i + 1], front_top[i + 1], front_top[i]),
                    (front_top[i], front_top[i + 1], back_top[i + 1], back_top[i]),
                    (back_bot[i + 1], back_bot[i], front_bot[i], front_bot[i + 1]),
                ):
                    try:
                        f = self.bm.faces.new(quad)
                        f.material_index = mat_idx
                        f.smooth = True
                    except ValueError:
                        pass


def build_explorer_character_mesh(
    materials: list[bpy.types.Material],
    collection: bpy.types.Collection,
) -> tuple[bpy.types.Object, list[str]]:
    """生成完整第三人称山城探险主角网格对象及其逐顶点解剖部位标签"""
    b = TaggedBodyBuilder()

    # 躯干：工装裤腰 -> 弹性罗纹下摆 -> 山城琥珀机能冲锋夹克 -> 自然斜方肌肩颈过渡
    torso_sections = [
        (0.0, 0.002, 0.88, 0.152, 0.106, MAT_PANTS),
        (0.0, 0.000, 0.96, 0.148, 0.102, MAT_PANTS),
        (0.0, 0.000, 1.03, 0.152, 0.106, MAT_INNER),
        (0.0, -0.003, 1.08, 0.166, 0.114, MAT_JACKET),
        (0.0, -0.008, 1.20, 0.186, 0.128, MAT_JACKET),
        (0.0, -0.008, 1.33, 0.208, 0.134, MAT_JACKET),
        (0.0, -0.004, 1.40, 0.196, 0.122, MAT_JACKET),
        (0.0, 0.000, 1.45, 0.132, 0.098, MAT_JACKET),
        (0.0, 0.000, 1.475, 0.072, 0.070, MAT_INNER),
        (0.0, -0.004, 1.51, 0.055, 0.055, MAT_SKIN),
        (0.0, -0.006, 1.56, 0.053, 0.053, MAT_SKIN),
    ]
    b.add_lofted_limb(torso_sections, part_tag="TORSO", radial_segments=18)

    # 冲锋夹克防风立领与后置折叠连帽轮廓 + 贴合式前胸防水压胶拉链条
    collar_sections = [
        (0.0, 0.012, 1.43, 0.122, 0.110, MAT_JACKET),
        (0.0, 0.018, 1.475, 0.112, 0.106, MAT_JACKET),
        (0.0, 0.024, 1.505, 0.096, 0.094, MAT_INNER),
    ]
    b.add_lofted_limb(collar_sections, part_tag="TORSO", radial_segments=16)
    b.add_beveled_pod(
        [
            (0.0, -0.122, 1.07, 0.014, 0.010, MAT_INNER),
            (0.0, -0.131, 1.26, 0.014, 0.010, MAT_INNER),
            (0.0, -0.118, 1.44, 0.012, 0.009, MAT_INNER),
        ],
        part_tag="TORSO",
    )

    # 背部人体工学流线硬壳机能背包与嵌入式翡翠绿状态导光条
    b.add_beveled_pod(
        [
            (0.0, 0.132, 1.08, 0.102, 0.044, MAT_INNER),
            (0.0, 0.152, 1.16, 0.118, 0.058, MAT_INNER),
            (0.0, 0.156, 1.31, 0.112, 0.056, MAT_INNER),
            (0.0, 0.138, 1.40, 0.084, 0.038, MAT_INNER),
        ],
        part_tag="CHEST_GEAR",
    )
    b.add_beveled_pod(
        [
            (0.0, 0.210, 1.17, 0.011, 0.007, MAT_GLOW),
            (0.0, 0.212, 1.32, 0.011, 0.007, MAT_GLOW),
        ],
        part_tag="CHEST_GEAR",
    )

    # 头部、下颌曲线与自然蓬松层次感短发（面向 -Y，无突兀额前方块）
    head_sections = [
        (0.0, -0.008, 1.545, 0.064, 0.070, MAT_SKIN),
        (0.0, -0.015, 1.590, 0.088, 0.100, MAT_SKIN),
        (0.0, -0.014, 1.655, 0.100, 0.112, MAT_SKIN),
        (0.0, -0.010, 1.705, 0.098, 0.110, MAT_SKIN),
        (0.0, -0.004, 1.748, 0.084, 0.096, MAT_HAIR),
        (0.0, 0.004, 1.778, 0.042, 0.050, MAT_HAIR),
    ]
    b.add_lofted_limb(head_sections, part_tag="HEAD", radial_segments=18)

    # 贴合头型的立体短发发冠（略向后脑与头顶包覆，露出面部五官区）
    hair_cap_sections = [
        (0.0, 0.028, 1.605, 0.096, 0.086, MAT_HAIR),
        (0.0, 0.020, 1.668, 0.106, 0.098, MAT_HAIR),
        (0.0, -0.004, 1.718, 0.106, 0.116, MAT_HAIR),
        (0.0, -0.008, 1.758, 0.092, 0.106, MAT_HAIR),
        (0.0, -0.002, 1.786, 0.046, 0.056, MAT_HAIR),
    ]
    b.add_lofted_limb(hair_cap_sections, part_tag="HEAD", radial_segments=16)
    b.add_wrap_visor(MAT_INNER, MAT_GLOW, part_tag="HEAD")

    # 左右对称上下肢（+X 为角色左侧 .L，-X 为角色右侧 .R）
    for side_sign, suffix in ((1.0, "L"), (-1.0, "R")):
        hip_x = side_sign * 0.098
        leg_sections = [
            (hip_x * 0.92, 0.004, 0.93, 0.086, 0.090, MAT_PANTS),
            (hip_x, 0.002, 0.79, 0.082, 0.085, MAT_PANTS),
            (hip_x, -0.004, 0.62, 0.072, 0.074, MAT_PANTS),
            (hip_x, -0.008, 0.53, 0.066, 0.068, MAT_PANTS),
            (hip_x, -0.004, 0.49, 0.064, 0.066, MAT_PANTS),
            (hip_x, 0.006, 0.36, 0.062, 0.065, MAT_PANTS),
            (hip_x, 0.004, 0.20, 0.050, 0.052, MAT_PANTS),
            (hip_x, 0.002, 0.10, 0.044, 0.046, MAT_INNER),
        ]
        b.add_lofted_limb(leg_sections, part_tag=f"LEG_{suffix}", radial_segments=14)

        # 贴合式工装裤侧袋与微浮雕护膝
        b.add_beveled_pod(
            [
                (hip_x + side_sign * 0.068, 0.00, 0.64, 0.016, 0.042, MAT_INNER),
                (hip_x + side_sign * 0.070, 0.00, 0.74, 0.016, 0.042, MAT_INNER),
            ],
            part_tag=f"LEG_{suffix}",
        )
        b.add_beveled_pod(
            [
                (hip_x, -0.062, 0.47, 0.038, 0.014, MAT_INNER),
                (hip_x, -0.065, 0.54, 0.040, 0.014, MAT_INNER),
            ],
            part_tag=f"KNEE_{suffix}",
        )

        # 多段放样流线型山城越野跑鞋（厚白大底 Z=0.000m 贴地 + 深灰鞋面 + 琥珀后跟提环）
        b.add_beveled_pod(
            [
                (hip_x, -0.038, 0.000, 0.050, 0.118, MAT_SOLE),
                (hip_x, -0.038, 0.032, 0.052, 0.120, MAT_SOLE),
                (hip_x, -0.030, 0.058, 0.047, 0.104, MAT_INNER),
                (hip_x, -0.012, 0.096, 0.042, 0.068, MAT_INNER),
            ],
            part_tag=f"FOOT_{suffix}",
        )
        b.add_beveled_pod(
            [
                (hip_x, 0.068, 0.036, 0.036, 0.014, MAT_JACKET),
                (hip_x, 0.062, 0.076, 0.030, 0.012, MAT_JACKET),
            ],
            part_tag=f"FOOT_{suffix}",
        )

        # 圆润三角肌肩头内收过渡 -> 夹克长袖 -> 挽袖罗纹袖口 -> 小臂与战术半指手套
        arm_sections = [
            (side_sign * 0.162, 0.000, 1.422, 0.030, 0.034, MAT_JACKET),
            (side_sign * 0.194, 0.000, 1.404, 0.058, 0.060, MAT_JACKET),
            (side_sign * 0.214, 0.002, 1.362, 0.066, 0.068, MAT_JACKET),
            (side_sign * 0.230, 0.004, 1.250, 0.058, 0.060, MAT_JACKET),
            (side_sign * 0.242, 0.008, 1.130, 0.051, 0.053, MAT_JACKET),
            (side_sign * 0.248, 0.006, 1.080, 0.048, 0.049, MAT_INNER),
            (side_sign * 0.256, -0.004, 0.980, 0.043, 0.044, MAT_SKIN),
            (side_sign * 0.262, -0.010, 0.870, 0.034, 0.036, MAT_SKIN),
        ]
        b.add_lofted_limb(arm_sections, part_tag=f"ARM_{suffix}", radial_segments=12)
        b.add_beveled_pod(
            [
                (side_sign * 0.264, -0.012, 0.865, 0.024, 0.032, MAT_INNER),
                (side_sign * 0.265, -0.014, 0.818, 0.025, 0.035, MAT_INNER),
                (side_sign * 0.266, -0.016, 0.772, 0.020, 0.028, MAT_SKIN),
            ],
            part_tag=f"HAND_{suffix}",
        )

    bmesh.ops.recalc_face_normals(b.bm, faces=b.bm.faces)
    mesh = bpy.data.meshes.new("Vis_Hero_Explorer")
    b.bm.to_mesh(mesh)
    b.bm.free()

    for mat in materials:
        mesh.materials.append(mat)

    obj = bpy.data.objects.new("Vis_Hero_Explorer", mesh)
    collection.objects.link(obj)
    return obj, b.part_tags
