"""
Blender 5.1 渝中半岛核心地标精细化雕刻与 PBR 自发光材质模块
包含：
- 洪崖洞 11 层依山悬挑巴渝吊脚楼群（反宇飞檐翘角、悬垂朱红灯笼、立体木格栅暖光窗格、穿斗吊脚木柱、沧白路观景台）
- 抗战胜利纪功碑暨人民解放纪念碑（汉白玉八角花坛护栏、三层阶梯碑座、正八角碑身题字铜匾、四面夜光标准钟与指针、瞭望挑台顶冠）
- 重庆来福士广场与 300 米横向水晶连廊（朝天门阶梯裙楼、8 座朝天扬帆弧形外骨骼塔楼、手风琴环形钢肋水晶连廊、250m 高空悬挑透明玻璃观景台、双高空连桥）
- 千厮门嘉陵江大桥天梭形镂空双层公轨斜拉桥、重庆国泰艺术中心（红黑题凑筷子楼）与重庆环球金融中心（WFC 339m 鎏金皇冠）
"""

import math
from typing import Sequence
import bmesh
import bpy
from mathutils import Vector


def srgb_hex_to_linear_rgba(hex_color: str, alpha: float = 1.0) -> tuple[float, float, float, float]:
    """将十六进制 sRGB 色值转换为 Blender 线性空间 RGBA"""
    clean = hex_color.lstrip("#")
    sr = int(clean[0:2], 16) / 255.0
    sg = int(clean[2:4], 16) / 255.0
    sb = int(clean[4:6], 16) / 255.0

    def to_lin(c: float) -> float:
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return (to_lin(sr), to_lin(sg), to_lin(sb), alpha)


def make_hero_material(
    name: str,
    base_hex: str,
    roughness: float = 0.5,
    metallic: float = 0.0,
    emission_hex: str | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
    coat_weight: float = 0.0,
) -> bpy.types.Material:
    """构建兼容 Blender 5.1 EEVEE 与 glTF 2.0 标准扩展导出的高质感 PBR / 自发光 / 半透明材质"""
    mat = bpy.data.materials.get(name)
    if mat is None:
        mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    nodes.clear()

    out_node = nodes.new(type="ShaderNodeOutputMaterial")
    out_node.location = (300, 0)

    bsdf = nodes.new(type="ShaderNodeBsdfPrincipled")
    bsdf.location = (20, 0)

    base_rgba = srgb_hex_to_linear_rgba(base_hex, alpha)
    bsdf.inputs["Base Color"].default_value = base_rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Alpha"].default_value = alpha
    mat.diffuse_color = base_rgba

    if coat_weight > 0.0 and "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
        bsdf.inputs["Coat Roughness"].default_value = 0.12

    if emission_hex and emission_strength > 0.0:
        em_rgba = srgb_hex_to_linear_rgba(emission_hex, 1.0)
        bsdf.inputs["Emission Color"].default_value = em_rgba
        bsdf.inputs["Emission Strength"].default_value = emission_strength

    if alpha < 0.999:
        if hasattr(mat, "surface_render_method"):
            mat.surface_render_method = "BLENDED"
        if hasattr(mat, "use_transparency_overlap"):
            mat.use_transparency_overlap = False
    else:
        if hasattr(mat, "surface_render_method"):
            mat.surface_render_method = "DITHERED"

    links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])
    return mat


class MultiMatMeshBuilder:
    """单对象多材质槽 BMesh 几何组装器，将复杂地标收敛为极少 Draw Call 的干净网格"""

    def __init__(self, materials: list[bpy.types.Material]):
        self.bm = bmesh.new()
        self.materials = materials

    def add_quad(
        self,
        p0: Sequence[float],
        p1: Sequence[float],
        p2: Sequence[float],
        p3: Sequence[float],
        mat_idx: int,
    ) -> None:
        v0 = self.bm.verts.new(p0)
        v1 = self.bm.verts.new(p1)
        v2 = self.bm.verts.new(p2)
        v3 = self.bm.verts.new(p3)
        try:
            f = self.bm.faces.new((v0, v1, v2, v3))
            f.material_index = mat_idx
        except ValueError:
            pass

    def add_ngon(self, pts: Sequence[Sequence[float]], mat_idx: int, triangulate: bool = False) -> None:
        if len(pts) < 3:
            return
        verts = [self.bm.verts.new(p) for p in pts]
        try:
            f = self.bm.faces.new(verts)
            f.material_index = mat_idx
            if triangulate and len(verts) > 4:
                res = bmesh.ops.triangulate(self.bm, faces=[f])
                for tf in res.get("faces", []):
                    tf.material_index = mat_idx
        except ValueError:
            pass

    def add_local_box(
        self,
        origin_xy: tuple[float, float],
        u_axis: tuple[float, float],
        v_axis: tuple[float, float],
        u_center: float,
        v_center: float,
        z_bottom: float,
        size_u: float,
        size_v: float,
        height_z: float,
        mat_idx: int,
        cap_bottom: bool = False,
        cap_top: bool = True,
    ) -> None:
        """在局部正交基 (u_axis, v_axis, Z) 下创建长方体构件"""
        hu = size_u * 0.5
        hv = size_v * 0.5
        z0 = z_bottom
        z1 = z_bottom + height_z

        def to_world(u: float, v: float, z: float) -> tuple[float, float, float]:
            wx = origin_xy[0] + u * u_axis[0] + v * v_axis[0]
            wy = origin_xy[1] + u * u_axis[1] + v * v_axis[1]
            return (wx, wy, z)

        corners_uv = [
            (u_center - hu, v_center - hv),
            (u_center + hu, v_center - hv),
            (u_center + hu, v_center + hv),
            (u_center - hu, v_center + hv),
        ]
        bot = [self.bm.verts.new(to_world(u, v, z0)) for u, v in corners_uv]
        top = [self.bm.verts.new(to_world(u, v, z1)) for u, v in corners_uv]

        for i in range(4):
            ni = (i + 1) % 4
            try:
                f = self.bm.faces.new((bot[i], bot[ni], top[ni], top[i]))
                f.material_index = mat_idx
            except ValueError:
                pass
        if cap_top:
            try:
                ft = self.bm.faces.new(top)
                ft.material_index = mat_idx
            except ValueError:
                pass
        if cap_bottom:
            try:
                fb = self.bm.faces.new(list(reversed(bot)))
                fb.material_index = mat_idx
            except ValueError:
                pass

    def add_strut_beam(
        self,
        p_start: Vector,
        p_end: Vector,
        radius: float,
        mat_idx: int,
    ) -> None:
        """在任意三维两点间生成方形截面斜撑、拉索或桅杆"""
        diff = p_end - p_start
        if diff.length < 1e-4:
            return
        d_norm = diff.normalized()
        p1 = d_norm.orthogonal().normalized() * radius
        p2 = d_norm.cross(p1).normalized() * radius

        offsets = [p1 + p2, -p1 + p2, -p1 - p2, p1 - p2]
        v_bot = [self.bm.verts.new(p_start + off) for off in offsets]
        v_top = [self.bm.verts.new(p_end + off) for off in offsets]
        for i in range(4):
            ni = (i + 1) % 4
            try:
                f = self.bm.faces.new((v_bot[i], v_bot[ni], v_top[ni], v_top[i]))
                f.material_index = mat_idx
            except ValueError:
                pass
        try:
            ft = self.bm.faces.new(v_top)
            ft.material_index = mat_idx
        except ValueError:
            pass

    def add_extruded_polygon(
        self,
        poly_xy: Sequence[tuple[float, float]],
        z0: float,
        z1: float,
        mat_side: int,
        mat_top: int | None = None,
        scale_top: float = 1.0,
    ) -> None:
        """将任意二维多边形（逆时针）挤出为棱台或棱柱"""
        if len(poly_xy) < 3:
            return
        cx = sum(p[0] for p in poly_xy) / len(poly_xy)
        cy = sum(p[1] for p in poly_xy) / len(poly_xy)

        bot = [self.bm.verts.new((x, y, z0)) for x, y in poly_xy]
        top = [
            self.bm.verts.new((cx + (x - cx) * scale_top, cy + (y - cy) * scale_top, z1))
            for x, y in poly_xy
        ]
        n = len(poly_xy)
        for i in range(n):
            ni = (i + 1) % n
            try:
                f = self.bm.faces.new((bot[i], bot[ni], top[ni], top[i]))
                f.material_index = mat_side
            except ValueError:
                pass
        if mat_top is not None:
            try:
                ft = self.bm.faces.new(top)
                ft.material_index = mat_top
                if n > 4:
                    res = bmesh.ops.triangulate(self.bm, faces=[ft])
                    for tf in res.get("faces", []):
                        tf.material_index = mat_top
            except ValueError:
                pass

    def to_object(self, name: str, collection: bpy.types.Collection) -> bpy.types.Object:
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        mesh = bpy.data.meshes.new(name)
        self.bm.to_mesh(mesh)
        self.bm.free()
        for mat in self.materials:
            mesh.materials.append(mat)
        obj = bpy.data.objects.new(name, mesh)
        collection.objects.link(obj)
        return obj


def regular_ngon_xy(
    cx: float,
    cy: float,
    radius: float,
    sides: int = 8,
    phase_rad: float = 0.0,
) -> list[tuple[float, float]]:
    """生成逆时针正多边形平面顶点"""
    pts: list[tuple[float, float]] = []
    for i in range(sides):
        ang = phase_rad + (2.0 * math.pi * i) / sides
        pts.append((cx + math.cos(ang) * radius, cy + math.sin(ang) * radius))
    return pts


def add_chuan_yu_flying_eave_roof(
    builder: MultiMatMeshBuilder,
    origin_xy: tuple[float, float],
    u_axis: tuple[float, float],
    v_axis: tuple[float, float],
    u_c: float,
    v_c: float,
    z_base: float,
    width_u: float,
    depth_v: float,
    roof_h: float,
    overhang: float,
    corner_lift: float,
    mat_tile: int,
    mat_timber: int,
    mat_glow: int,
    mat_lantern: int,
    hang_lanterns: bool = True,
) -> None:
    """
    雕刻川渝传统歇山反宇飞檐翘角屋顶：
    包含二段凹弧屋面、四翼上翘飞檐角、正脊与两端翘脊吻兽、檐下暖金洗墙灯带及四角悬垂朱红灯笼
    """

    def to_w(u: float, v: float, z: float) -> tuple[float, float, float]:
        return (
            origin_xy[0] + u * u_axis[0] + v * v_axis[0],
            origin_xy[1] + u * u_axis[1] + v * v_axis[1],
            z,
        )

    hu0 = width_u * 0.5 + overhang
    hv0 = depth_v * 0.5 + overhang
    # 外圈八点（四角翘起 + 四边中点下垂，形成真实飞檐反宇曲线）
    eave_ring_uvz = [
        (u_c - hu0 * 1.04, v_c - hv0 * 1.04, z_base + corner_lift),
        (u_c, v_c - hv0, z_base - 0.08),
        (u_c + hu0 * 1.04, v_c - hv0 * 1.04, z_base + corner_lift),
        (u_c + hu0, v_c, z_base - 0.08),
        (u_c + hu0 * 1.04, v_c + hv0 * 1.04, z_base + corner_lift),
        (u_c, v_c + hv0, z_base - 0.08),
        (u_c - hu0 * 1.04, v_c + hv0 * 1.04, z_base + corner_lift),
        (u_c - hu0, v_c, z_base - 0.08),
    ]

    # 中腰凹弧过渡圈（体现传统坡屋面微凹弧度）
    hu1 = width_u * 0.34
    hv1 = depth_v * 0.28
    z_mid = z_base + roof_h * 0.44
    waist_ring_uvz = [
        (u_c - hu1, v_c - hv1, z_mid),
        (u_c, v_c - hv1, z_mid - 0.05),
        (u_c + hu1, v_c - hv1, z_mid),
        (u_c + hu1, v_c, z_mid - 0.05),
        (u_c + hu1, v_c + hv1, z_mid),
        (u_c, v_c + hv1, z_mid - 0.05),
        (u_c - hu1, v_c + hv1, z_mid),
        (u_c - hu1, v_c, z_mid - 0.05),
    ]

    eave_v = [builder.bm.verts.new(to_w(*p)) for p in eave_ring_uvz]
    waist_v = [builder.bm.verts.new(to_w(*p)) for p in waist_ring_uvz]

    for i in range(8):
        ni = (i + 1) % 8
        try:
            f = builder.bm.faces.new((eave_v[i], eave_v[ni], waist_v[ni], waist_v[i]))
            f.material_index = mat_tile
        except ValueError:
            pass

    # 歇山屋脊顶线
    ridge_half = max(1.2, width_u * 0.26)
    z_top = z_base + roof_h
    r_left = builder.bm.verts.new(to_w(u_c - ridge_half, v_c, z_top))
    r_mid = builder.bm.verts.new(to_w(u_c, v_c, z_top - 0.12))
    r_right = builder.bm.verts.new(to_w(u_c + ridge_half, v_c, z_top))

    upper_tris = [
        (waist_v[0], waist_v[1], r_mid, r_left),
        (waist_v[1], waist_v[2], r_right, r_mid),
        (waist_v[2], waist_v[3], r_right),
        (waist_v[3], waist_v[4], r_right),
        (waist_v[4], waist_v[5], r_mid, r_right),
        (waist_v[5], waist_v[6], r_left, r_mid),
        (waist_v[6], waist_v[7], r_left),
        (waist_v[7], waist_v[0], r_left),
    ]
    for verts in upper_tris:
        try:
            f = builder.bm.faces.new(verts)
            f.material_index = mat_tile
        except ValueError:
            pass

    # 正脊梁与两端鸱吻翘脊装饰
    builder.add_local_box(
        origin_xy, u_axis, v_axis,
        u_c, v_c, z_top - 0.18,
        ridge_half * 2.15, 0.46, 0.48,
        mat_timber,
    )
    for sign in (-1.0, 1.0):
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            u_c + sign * (ridge_half * 1.06), v_c, z_top + 0.18,
            0.55, 0.52, 0.72,
            mat_timber,
        )

    # 檐下暖金洗墙灯带
    builder.add_local_box(
        origin_xy, u_axis, v_axis,
        u_c, v_c, z_base - 0.24,
        width_u * 0.96, depth_v * 0.96, 0.22,
        mat_glow,
        cap_bottom=True,
    )

    # 四翼飞檐角下悬垂朱红灯笼
    if hang_lanterns:
        for cu in (-1.0, 1.0):
            for cv in (-1.0, 1.0):
                lu = u_c + cu * (hu0 * 0.92)
                lv = v_c + cv * (hv0 * 0.92)
                lz = z_base + corner_lift - 1.15
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    lu, lv, lz + 0.68,
                    0.12, 0.12, 0.48,
                    mat_timber,
                )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    lu, lv, lz,
                    0.62, 0.62, 0.72,
                    mat_lantern,
                    cap_bottom=True,
                )


def sculpt_hongyadong_complex(
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻洪崖洞 11 层依山悬挑吊脚楼群：
    严格对齐 OSM way 939578294 崖壁坐标，北接嘉陵江滨江路（1F），南通沧白路观景阳台（11F）
    """
    mat_timber = make_hero_material("Mat_HYD_DarkTimber", "#472916", roughness=0.74)
    mat_tile = make_hero_material("Mat_HYD_GrayTileRoof", "#262B34", roughness=0.60, metallic=0.08)
    mat_window = make_hero_material(
        "Mat_HYD_WarmWindowGlow",
        "#FFB44C",
        roughness=0.24,
        emission_hex="#FFA028",
        emission_strength=2.8,
    )
    mat_lantern = make_hero_material(
        "Mat_HYD_CrimsonLantern",
        "#DC3324",
        roughness=0.35,
        emission_hex="#F03E26",
        emission_strength=2.5,
    )
    mat_stone = make_hero_material("Mat_HYD_CliffStone", "#5A606A", roughness=0.86)

    builder = MultiMatMeshBuilder([mat_timber, mat_tile, mat_window, mat_lantern, mat_stone])
    IDX_TIMBER, IDX_TILE, IDX_WINDOW, IDX_LANTERN, IDX_STONE = 0, 1, 2, 3, 4

    origin_xy = (-168.0, 173.0)
    ang = math.radians(20.0)
    u_axis = (math.cos(ang), math.sin(ang))
    v_axis = (-math.sin(ang), math.cos(ang))

    def to_world_vec(u: float, v: float, z: float) -> Vector:
        return Vector((
            origin_xy[0] + u * u_axis[0] + v * v_axis[0],
            origin_xy[1] + u * u_axis[1] + v * v_axis[1],
            z,
        ))

    # 滨江路 1F~2F 巴渝青石拱基与崖壁挡墙底座（嵌入地形 z=1.0m..13.6m）
    builder.add_local_box(
        origin_xy, u_axis, v_axis,
        0.0, 10.5, 1.0,
        174.0, 23.0, 12.6,
        IDX_STONE,
    )
    # 1F 临江拱廊立柱与暖光商铺橱窗
    for u_arcade in range(-80, 84, 8):
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            float(u_arcade), 22.1, 4.5,
            1.8, 1.4, 9.1,
            IDX_STONE,
        )
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            float(u_arcade + 4), 21.8, 5.5,
            4.6, 0.45, 6.2,
            IDX_WINDOW,
        )

    # 五大依山吊脚楼组团定义：(u_start, u_end, top_level, forward_protrusion, is_grand_center)
    pavilion_bays = [
        (-84.0, -52.0, 10, 0.0, False),
        (-50.0, -21.0, 11, 2.2, False),
        (-19.0, 19.0, 11, 5.4, True),
        (21.0, 51.0, 10, 2.0, False),
        (53.0, 85.0, 11, 3.6, False),
    ]

    floor_h = 3.15
    base_3f_z = 13.6

    for u0, u1, max_lv, v_protrude, is_center in pavilion_bays:
        u_mid = 0.5 * (u0 + u1)
        bay_w = u1 - u0

        # 崖壁穿斗吊脚圆木立柱与斜撑（支撑 3F~5F 悬挑楼体直插石基与崖壁）
        stilt_step = max(5.5, bay_w / 5.0)
        u_cursor = u0 + 2.2
        while u_cursor <= u1 - 1.8:
            for v_stilt in (15.5 + v_protrude, 20.8 + v_protrude):
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    u_cursor, v_stilt, 3.5,
                    0.72, 0.72, 14.5,
                    IDX_TIMBER,
                )
                p_bot = to_world_vec(u_cursor, v_stilt - 3.6, 8.2)
                p_top = to_world_vec(u_cursor, v_stilt + 0.9, 16.8)
                builder.add_strut_beam(p_bot, p_top, 0.24, IDX_TIMBER)
            u_cursor += stilt_step

        # 逐层构建 3F 至 max_lv（依山退台 + 每三层内逐级向外悬挑 + 立体木格栅暖光窗 + 美人靠栏杆）
        for lv in range(3, max_lv + 1):
            rel_idx = lv - 3
            tier_group = rel_idx // 3
            in_tier_step = rel_idx % 3

            fz = base_3f_z + rel_idx * floor_h
            # 随山势向南退台，同时同一组团内上层比下层向外悬挑 0.65m
            v_front = 21.0 + v_protrude - tier_group * 6.8 + in_tier_step * 0.68
            v_back = -6.0 - tier_group * 7.5
            depth_v = max(11.0, v_front - v_back)
            v_center = 0.5 * (v_front + v_back)

            # 木构主体外墙
            builder.add_local_box(
                origin_xy, u_axis, v_axis,
                u_mid, v_center, fz,
                bay_w - 0.5, depth_v, floor_h - 0.12,
                IDX_TIMBER,
            )

            # 悬挑阳台底板与挑梁牛腿（Corbel Brackets）
            balcony_v = v_front + 0.85
            builder.add_local_box(
                origin_xy, u_axis, v_axis,
                u_mid, balcony_v - 0.35, fz - 0.18,
                bay_w + 0.3, 1.5, 0.24,
                IDX_TIMBER,
            )
            # 美人靠木护栏顶扶手与立柱
            builder.add_local_box(
                origin_xy, u_axis, v_axis,
                u_mid, balcony_v + 0.32, fz + 0.82,
                bay_w + 0.3, 0.18, 0.16,
                IDX_TIMBER,
            )

            # 临江面分间雕花暖光窗格与立体竖向木窗棂
            n_win = max(3, int(bay_w // 3.8))
            win_span = (bay_w - 2.4) / n_win
            for wi in range(n_win):
                wu = (u0 + 1.2) + (wi + 0.5) * win_span
                # 挑梁牛腿
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    wu, v_front + 0.45, fz - 0.68,
                    0.32, 1.25, 0.52,
                    IDX_TIMBER,
                )
                # 栏杆立柱
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    wu - win_span * 0.45, balcony_v + 0.32, fz + 0.05,
                    0.18, 0.18, 0.80,
                    IDX_TIMBER,
                )
                # 发光暖琥珀窗芯面板
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    wu, v_front + 0.08, fz + 0.42,
                    win_span * 0.76, 0.22, floor_h * 0.68,
                    IDX_WINDOW,
                )
                # 立体深木窗棂竖格栅（切分暖光窗面形成真实雕花窗格剪影）
                for bar_off in (-0.24, 0.0, 0.24):
                    builder.add_local_box(
                        origin_xy, u_axis, v_axis,
                        wu + bar_off * win_span, v_front + 0.16, fz + 0.40,
                        0.12, 0.16, floor_h * 0.70,
                        IDX_TIMBER,
                    )
                # 横向窗格腰枋
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    wu, v_front + 0.16, fz + floor_h * 0.52,
                    win_span * 0.78, 0.16, 0.12,
                    IDX_TIMBER,
                )

            # 在退台过渡层（5F、8F）与顶层加装川渝飞檐翘角腰檐/屋顶
            if in_tier_step == 2 or lv == max_lv:
                add_chuan_yu_flying_eave_roof(
                    builder,
                    origin_xy, u_axis, v_axis,
                    u_mid, v_center + 0.6, fz + floor_h - 0.15,
                    bay_w + 1.2, depth_v + 1.6,
                    roof_h=3.6 if lv == max_lv else 2.2,
                    overhang=2.1 if lv == max_lv else 1.5,
                    corner_lift=1.05 if lv == max_lv else 0.68,
                    mat_tile=IDX_TILE,
                    mat_timber=IDX_TIMBER,
                    mat_glow=IDX_WINDOW,
                    mat_lantern=IDX_LANTERN,
                    hang_lanterns=True,
                )

        # 中央主楼 11F 之上拔起三层重檐歇山主阁楼（洪崖洞最高视觉焦点）
        if is_center:
            crown_base_z = base_3f_z + (max_lv - 2) * floor_h + 1.2
            for ct in range(3):
                cw = 24.0 - ct * 5.2
                cd = 16.5 - ct * 3.4
                cz = crown_base_z + ct * 4.2
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    u_mid, -7.5, cz,
                    cw, cd, 3.8,
                    IDX_TIMBER,
                )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    u_mid, -7.5 + cd * 0.5 + 0.08, cz + 0.55,
                    cw * 0.78, 0.22, 2.3,
                    IDX_WINDOW,
                )
                n_crown_bars = max(4, int(cw // 2.4))
                for cb_i in range(n_crown_bars + 1):
                    bar_u = u_mid - cw * 0.39 + (cw * 0.78) * (cb_i / n_crown_bars)
                    builder.add_local_box(
                        origin_xy, u_axis, v_axis,
                        bar_u, -7.5 + cd * 0.5 + 0.16, cz + 0.52,
                        0.15, 0.18, 2.38,
                        IDX_TIMBER,
                    )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    u_mid, -7.5 + cd * 0.5 + 0.16, cz + 1.65,
                    cw * 0.80, 0.18, 0.14,
                    IDX_TIMBER,
                )
                add_chuan_yu_flying_eave_roof(
                    builder,
                    origin_xy, u_axis, v_axis,
                    u_mid, -7.5, cz + 3.65,
                    cw + 1.0, cd + 1.0,
                    roof_h=3.4 - ct * 0.35,
                    overhang=2.2 - ct * 0.25,
                    corner_lift=1.15 - ct * 0.15,
                    mat_tile=IDX_TILE,
                    mat_timber=IDX_TIMBER,
                    mat_glow=IDX_WINDOW,
                    mat_lantern=IDX_LANTERN,
                    hang_lanterns=True,
                )

    # 东翼桥头八角重檐飞檐角楼（紧邻千厮门大桥引桥的标志性吊脚角楼）
    tower_z0 = base_3f_z + 8 * floor_h
    for oct_lv in range(2):
        oz = tower_z0 + oct_lv * 4.2
        rad = 6.8 - oct_lv * 1.4
        tc = to_world_vec(74.0, -9.0, oz)
        oct_pts = regular_ngon_xy(tc.x, tc.y, rad, sides=8, phase_rad=math.radians(20.0))
        builder.add_extruded_polygon(oct_pts, oz, oz + 3.6, IDX_TIMBER, IDX_TIMBER)
        glow_pts = regular_ngon_xy(tc.x, tc.y, rad + 0.08, sides=8, phase_rad=math.radians(20.0))
        builder.add_extruded_polygon(glow_pts, oz + 0.8, oz + 2.7, IDX_WINDOW, None)
        eave_pts = regular_ngon_xy(tc.x, tc.y, rad + 2.2, sides=8, phase_rad=math.radians(20.0))
        builder.add_extruded_polygon(eave_pts, oz + 3.5, oz + 5.6, IDX_TILE, IDX_TILE, scale_top=0.12)

    # 11F 沧白路城市观景平台与巴渝牌坊门楼（南侧平街入口 z=38.8m）
    terrace_z = 38.6
    builder.add_local_box(
        origin_xy, u_axis, v_axis,
        0.0, -23.5, terrace_z - 3.5,
        172.0, 16.0, 3.6,
        IDX_STONE,
    )
    # 沧白路入口传统四柱三间飞檐牌坊
    for gate_u in (-9.0, -3.2, 3.2, 9.0):
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            gate_u, -29.5, terrace_z,
            0.85, 0.85, 8.6 if abs(gate_u) < 5.0 else 6.8,
            IDX_TIMBER,
        )
    add_chuan_yu_flying_eave_roof(
        builder,
        origin_xy, u_axis, v_axis,
        0.0, -29.5, terrace_z + 8.4,
        9.2, 3.2,
        roof_h=2.8, overhang=1.8, corner_lift=0.95,
        mat_tile=IDX_TILE, mat_timber=IDX_TIMBER,
        mat_glow=IDX_WINDOW, mat_lantern=IDX_LANTERN,
    )

    # 注册简化物理碰撞包络（上下两级阶梯体块 + 11F 观景台面）
    for col_v, col_z0, col_d, col_h in (
        (11.0, 1.0, 24.0, 26.0),
        (-6.5, 14.0, 22.0, 29.0),
        (-23.5, 35.1, 16.0, 3.6),
    ):
        hu, hv = 86.0, col_d * 0.5
        c_uv = [(-hu, col_v - hv), (hu, col_v - hv), (hu, col_v + hv), (-hu, col_v + hv)]
        cb = [col_bm.verts.new(to_world_vec(u, v, col_z0)) for u, v in c_uv]
        ct = [col_bm.verts.new(to_world_vec(u, v, col_z0 + col_h)) for u, v in c_uv]
        for i in range(4):
            ni = (i + 1) % 4
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))
        col_bm.faces.new(ct)

    return builder.to_object("Vis_Hero_Hongyadong", vis_col)


def sculpt_jiefangbei_monument(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻抗战胜利纪功碑暨人民解放纪念碑（way 589752618）：
    正八角花坛护栏、四向台阶、八角碑座隅柱、正八面体碑身与题字铜匾、四面夜光标准钟（含时针分针）及瞭望台顶冠
    """
    hf = spec.get("heroFootprints", {}).get("589752618")
    if hf:
        fp = hf["footprint"]
        cx = sum(p[0] for p in fp) / len(fp)
        cy = sum(p[1] for p in fp) / len(fp)
        gz = float(hf["medGroundZ"]) + 0.35
    else:
        cx, cy, gz = -352.67, -376.78, 77.55

    mat_stone = make_hero_material("Mat_JFB_MonumentStone", "#ECE5D5", roughness=0.50)
    mat_bronze = make_hero_material("Mat_JFB_DarkBronze", "#2C231C", roughness=0.34, metallic=0.80)
    mat_clock = make_hero_material(
        "Mat_JFB_ClockGlow",
        "#FFF6DA",
        roughness=0.18,
        emission_hex="#FFE79E",
        emission_strength=2.4,
    )
    mat_marble = make_hero_material("Mat_JFB_MarblePlinth", "#D6DCE4", roughness=0.45)
    mat_foliage = make_hero_material("Mat_JFB_GardenFoliage", "#2E5F3E", roughness=0.84)

    builder = MultiMatMeshBuilder([mat_stone, mat_bronze, mat_clock, mat_marble, mat_foliage])
    IDX_STONE, IDX_BRONZE, IDX_CLOCK, IDX_MARBLE, IDX_FOLIAGE = 0, 1, 2, 3, 4

    oct_phase = math.pi / 8.0

    # 外圈八角纪念广场基座与汉白玉栏杆花坛（下延 2m 嵌入步行街广场）
    outer_plinth = regular_ngon_xy(cx, cy, 11.4, 8, oct_phase)
    builder.add_extruded_polygon(outer_plinth, gz - 2.2, gz + 0.45, IDX_MARBLE, IDX_MARBLE)

    # 八角绿化花坛环与汉白玉望柱护栏
    garden_ring = regular_ngon_xy(cx, cy, 9.6, 8, oct_phase)
    builder.add_extruded_polygon(garden_ring, gz + 0.45, gz + 0.92, IDX_MARBLE, IDX_FOLIAGE)
    inner_terrace = regular_ngon_xy(cx, cy, 6.8, 8, oct_phase)
    builder.add_extruded_polygon(inner_terrace, gz + 0.45, gz + 1.02, IDX_MARBLE, IDX_MARBLE)

    for i, (px, py) in enumerate(outer_plinth):
        # 八角汉白玉望柱与柱头莲花宝顶
        post_poly = regular_ngon_xy(px * 0.96 + cx * 0.04, py * 0.96 + cy * 0.04, 0.34, 8, oct_phase)
        builder.add_extruded_polygon(post_poly, gz + 0.45, gz + 1.55, IDX_MARBLE, IDX_MARBLE)
        cap_poly = regular_ngon_xy(px * 0.96 + cx * 0.04, py * 0.96 + cy * 0.04, 0.24, 8, oct_phase)
        builder.add_extruded_polygon(cap_poly, gz + 1.55, gz + 1.82, IDX_MARBLE, IDX_MARBLE, scale_top=0.4)

        nx, ny = outer_plinth[(i + 1) % 8]
        mx, my = 0.5 * (px + nx), 0.5 * (py + ny)
        dx, dy = nx - px, ny - py
        seg_len = math.hypot(dx, dy)
        u_ax = (dx / seg_len, dy / seg_len)
        v_ax = (-u_ax[1], u_ax[0])
        # 留出四向主入口台阶缺口，其余四面设汉白玉栏板
        if i % 2 == 1:
            builder.add_local_box((mx, my), u_ax, v_ax, 0.0, -0.35, gz + 0.45, seg_len * 0.82, 0.22, 0.88, IDX_MARBLE)
        else:
            for st in range(3):
                builder.add_local_box(
                    (mx, my), u_ax, v_ax,
                    0.0, 0.35 - st * 0.36, gz + 0.12 * st,
                    3.6, 0.42, 0.46,
                    IDX_MARBLE,
                )

    # 三层八角阶梯碑座与八角外凸隅柱（+1.02m .. +5.65m）
    for r_tier, z0, z1 in (
        (5.5, gz + 1.02, gz + 2.10),
        (4.2, gz + 2.10, gz + 3.45),
        (3.2, gz + 3.45, gz + 5.65),
    ):
        p_tier = regular_ngon_xy(cx, cy, r_tier, 8, oct_phase)
        builder.add_extruded_polygon(p_tier, z0, z1, IDX_STONE, IDX_STONE)

    stele_corners = regular_ngon_xy(cx, cy, 3.35, 8, oct_phase)
    for idx, (bx, by) in enumerate(stele_corners):
        pier_poly = regular_ngon_xy(bx, by, 0.42, 8, oct_phase)
        builder.add_extruded_polygon(pier_poly, gz + 2.10, gz + 5.85, IDX_STONE, IDX_STONE)
        nx, ny = stele_corners[(idx + 1) % 8]
        mx, my = 0.5 * (bx + nx), 0.5 * (by + ny)
        dx, dy = nx - bx, ny - by
        slen = math.hypot(dx, dy)
        u_ax = (dx / slen, dy / slen)
        v_ax = (-u_ax[1], u_ax[0])
        # 八面碑座青铜浮雕铭文石刻板
        builder.add_local_box((mx, my), u_ax, v_ax, 0.0, -0.18, gz + 3.75, slen * 0.62, 0.16, 1.45, IDX_BRONZE)

    # 正八面体主碑身（+5.65m .. +21.30m，带四道水平腰线与八条棱角壁柱）
    shaft_bands = [
        (gz + 5.65, gz + 9.60, 2.24),
        (gz + 9.60, gz + 13.55, 2.16),
        (gz + 13.55, gz + 17.50, 2.08),
        (gz + 17.50, gz + 21.30, 2.02),
    ]
    for z0, z1, rad in shaft_bands:
        s_poly = regular_ngon_xy(cx, cy, rad, 8, oct_phase)
        builder.add_extruded_polygon(s_poly, z0, z1, IDX_STONE, IDX_STONE)
        cornice_poly = regular_ngon_xy(cx, cy, rad + 0.14, 8, oct_phase)
        builder.add_extruded_polygon(cornice_poly, z1 - 0.24, z1, IDX_STONE, IDX_STONE)

    for px, py in regular_ngon_xy(cx, cy, 2.14, 8, oct_phase):
        pilaster = regular_ngon_xy(px, py, 0.18, 4, oct_phase)
        builder.add_extruded_polygon(pilaster, gz + 5.65, gz + 21.30, IDX_STONE, IDX_STONE)

    # 主立面「人民解放纪念碑」深铜框鎏金竖向题字碑匾（朝向民族路/民权路交汇正南偏东）
    plaque_ang = -math.pi * 0.5
    p_dir = (math.cos(plaque_ang), math.sin(plaque_ang))
    p_tan = (-p_dir[1], p_dir[0])
    plaque_xy = (cx + p_dir[0] * 1.98, cy + p_dir[1] * 1.98)
    builder.add_local_box(plaque_xy, p_tan, p_dir, 0.0, 0.0, gz + 10.4, 1.28, 0.22, 6.9, IDX_BRONZE)
    builder.add_local_box(plaque_xy, p_tan, p_dir, 0.0, 0.09, gz + 10.7, 0.96, 0.14, 6.3, IDX_CLOCK)
    # 题字笔画立体铜饰条
    for ch_i in range(7):
        builder.add_local_box(
            plaque_xy, p_tan, p_dir,
            0.0, 0.16, gz + 11.1 + ch_i * 0.82,
            0.56, 0.08, 0.48,
            IDX_BRONZE,
        )

    # 四面圆形夜光标准钟楼层（+21.30m .. +24.35m）
    clock_stage_poly = regular_ngon_xy(cx, cy, 2.18, 8, oct_phase)
    builder.add_extruded_polygon(clock_stage_poly, gz + 21.30, gz + 24.35, IDX_STONE, IDX_STONE)
    upper_eave = regular_ngon_xy(cx, cy, 2.52, 8, oct_phase)
    builder.add_extruded_polygon(upper_eave, gz + 24.15, gz + 24.50, IDX_STONE, IDX_STONE)

    clock_z = gz + 22.85
    clock_r = 0.92
    for c_ang in (0.0, math.pi * 0.5, math.pi, math.pi * 1.5):
        n_vec = (math.cos(c_ang), math.sin(c_ang))
        t_vec = (-n_vec[1], n_vec[0])
        face_dist = 2.04

        # 16 边形青铜钟框与夜光象牙白钟盘
        bezel_pts = []
        dial_pts = []
        for s in range(16):
            th = (2.0 * math.pi * s) / 16.0
            cth, sth = math.cos(th), math.sin(th)
            bx = cx + n_vec[0] * (face_dist + 0.08) + t_vec[0] * (cth * clock_r)
            by = cy + n_vec[1] * (face_dist + 0.08) + t_vec[1] * (cth * clock_r)
            bz = clock_z + sth * clock_r
            bezel_pts.append((bx, by, bz))

            dx = cx + n_vec[0] * (face_dist + 0.13) + t_vec[0] * (cth * clock_r * 0.86)
            dy = cy + n_vec[1] * (face_dist + 0.13) + t_vec[1] * (cth * clock_r * 0.86)
            dz = clock_z + sth * clock_r * 0.86
            dial_pts.append((dx, dy, dz))

        builder.add_ngon(bezel_pts, IDX_BRONZE, triangulate=True)
        builder.add_ngon(dial_pts, IDX_CLOCK, triangulate=True)

        # 立体青铜时针与分针（定格 10:10 经典昂扬角度）
        hub = Vector((cx + n_vec[0] * (face_dist + 0.18), cy + n_vec[1] * (face_dist + 0.18), clock_z))
        hour_tip = hub + Vector((-t_vec[0] * 0.42, -t_vec[1] * 0.42, 0.26))
        min_tip = hub + Vector((t_vec[0] * 0.56, t_vec[1] * 0.56, 0.38))
        builder.add_strut_beam(hub, hour_tip, 0.055, IDX_BRONZE)
        builder.add_strut_beam(hub, min_tip, 0.042, IDX_BRONZE)

    # 顶部八角挑台瞭望廊、重檐顶冠与风向仪灯塔尖顶（+24.50m .. +30.2m）
    gallery_deck = regular_ngon_xy(cx, cy, 2.72, 8, oct_phase)
    builder.add_extruded_polygon(gallery_deck, gz + 24.50, gz + 24.85, IDX_MARBLE, IDX_MARBLE)
    for gx, gy in regular_ngon_xy(cx, cy, 2.55, 8, oct_phase):
        g_post = regular_ngon_xy(gx, gy, 0.12, 6)
        builder.add_extruded_polygon(g_post, gz + 24.85, gz + 25.75, IDX_MARBLE, IDX_MARBLE)
    gallery_rail = regular_ngon_xy(cx, cy, 2.58, 8, oct_phase)
    builder.add_extruded_polygon(gallery_rail, gz + 25.58, gz + 25.75, IDX_MARBLE, IDX_MARBLE)

    cupola_1 = regular_ngon_xy(cx, cy, 1.58, 8, oct_phase)
    builder.add_extruded_polygon(cupola_1, gz + 24.85, gz + 26.75, IDX_STONE, IDX_STONE, scale_top=0.78)
    cupola_2 = regular_ngon_xy(cx, cy, 0.92, 8, oct_phase)
    builder.add_extruded_polygon(cupola_2, gz + 26.75, gz + 27.95, IDX_STONE, IDX_STONE, scale_top=0.35)

    builder.add_strut_beam(
        Vector((cx, cy, gz + 27.9)),
        Vector((cx, cy, gz + 30.8)),
        0.06,
        IDX_BRONZE,
    )
    beacon_poly = regular_ngon_xy(cx, cy, 0.22, 8)
    builder.add_extruded_polygon(beacon_poly, gz + 30.75, gz + 31.15, IDX_CLOCK, IDX_CLOCK, scale_top=0.4)

    # 注册纪念碑八角花坛外圈物理碰撞体
    col_poly = regular_ngon_xy(cx, cy, 10.2, 8, oct_phase)
    cb = [col_bm.verts.new((x, y, gz - 2.0)) for x, y in col_poly]
    ct = [col_bm.verts.new((x, y, gz + 28.0)) for x, y in col_poly]
    for i in range(8):
        ni = (i + 1) % 8
        col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))

    return builder.to_object("Vis_Hero_Jiefangbei", vis_col)


def catmull_rom_point(p0: Vector, p1: Vector, p2: Vector, p3: Vector, t: float) -> Vector:
    """三维 Catmull-Rom 样条插值，用于生成来福士横向水晶连廊的平滑空间弧线"""
    t2 = t * t
    t3 = t2 * t
    return 0.5 * (
        (2.0 * p1)
        + (-p0 + p2) * t
        + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2
        + (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3
    )


def sculpt_raffles_city_crystal(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻重庆来福士广场与 300m 横向水晶连廊（The Crystal）：
    - 朝天门流线阶梯裙楼（way 1307164454）
    - 8 座朝天扬帆弧形曲面外骨骼摩天塔楼（T1..T6 250m + T3N/T4N 350m）
    - 横跨 T2-T3S-T4S-T5 塔顶的 300 米横向水晶连廊（含 44 道手风琴白钢环形拱肋、半透明冰蓝弧顶、高空花园暖金内透及东西两端 32m 悬挑玻璃观景台）
    - 连接水晶连廊与 T3N / T4N 的双高空连桥
    """
    hfs = spec.get("heroFootprints", {})

    mat_sail_glass = make_hero_material(
        "Mat_RFC_SailCurtainGlass",
        "#4B7A9C",
        roughness=0.16,
        metallic=0.68,
        coat_weight=0.45,
    )
    mat_white_exo = make_hero_material(
        "Mat_RFC_WhiteExoskeleton",
        "#EEF3F8",
        roughness=0.32,
        metallic=0.18,
    )
    mat_crystal_glass = make_hero_material(
        "Mat_RFC_CrystalSkyGlass",
        "#7BCBEB",
        roughness=0.10,
        metallic=0.22,
        alpha=0.64,
        coat_weight=0.60,
    )
    mat_sky_glow = make_hero_material(
        "Mat_RFC_SkyGardenGlow",
        "#FFD282",
        roughness=0.28,
        emission_hex="#FFBC4C",
        emission_strength=2.3,
    )

    builder = MultiMatMeshBuilder([mat_sail_glass, mat_white_exo, mat_crystal_glass, mat_sky_glow])
    IDX_SAIL, IDX_EXO, IDX_CRYSTAL, IDX_GLOW = 0, 1, 2, 3

    # 朝天门阶梯商业裙楼与屋顶花园观景台（way 1307164454）
    podium_hf = hfs.get("1307164454")
    podium_top_z = 58.0
    if podium_hf and len(podium_hf["footprint"]) >= 4:
        pod_fp = [(float(p[0]), float(p[1])) for p in podium_hf["footprint"]]
        builder.add_extruded_polygon(pod_fp, 8.0, podium_top_z, IDX_EXO, IDX_EXO)
        builder.add_extruded_polygon(pod_fp, podium_top_z, podium_top_z + 4.4, IDX_SAIL, IDX_EXO, scale_top=0.90)
        builder.add_extruded_polygon(pod_fp, podium_top_z + 4.4, podium_top_z + 8.2, IDX_EXO, IDX_GLOW, scale_top=0.76)

        cb = [col_bm.verts.new((x, y, 8.0)) for x, y in pod_fp]
        ct = [col_bm.verts.new((x, y, podium_top_z + 4.0)) for x, y in pod_fp]
        n_pod = len(pod_fp)
        for i in range(n_pod):
            ni = (i + 1) % n_pod
            try:
                col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))
            except ValueError:
                pass
        try:
            rf = col_bm.faces.new(ct)
            bmesh.ops.triangulate(col_bm, faces=[rf])
        except ValueError:
            pass

    # 两江交汇朝天扬帆外凸方向向量（东北朝天门嘴方向）
    bow_vec = Vector((0.46, 0.888, 0.0)).normalized()
    crystal_saddle_z = 274.0

    tower_configs = [
        ("748910920", 271.0, False),  # T1
        ("661717190", crystal_saddle_z, True),  # T2
        ("661717191", crystal_saddle_z, True),  # T3S
        ("748910918", crystal_saddle_z, True),  # T4S
        ("748910919", crystal_saddle_z, True),  # T5
        ("748910921", 271.0, False),  # T6
        ("748910916", 372.0, False),  # T3N (350m+)
        ("748910917", 372.0, False),  # T4N (350m+)
    ]

    tower_summit_centers: dict[str, Vector] = {}

    for wid_str, z_top, bears_crystal in tower_configs:
        thf = hfs.get(wid_str)
        if not thf or len(thf["footprint"]) < 4:
            continue
        fp = [(float(p[0]), float(p[1])) for p in thf["footprint"]]
        cx = sum(p[0] for p in fp) / len(fp)
        cy = sum(p[1] for p in fp) / len(fp)
        z_base = 12.0
        n_slices = 28
        n_corners = len(fp)

        rings_verts: list[list[bmesh.types.BMVert]] = []
        top_cx, top_cy = cx, cy

        for s in range(n_slices + 1):
            t = s / n_slices
            z_cur = z_base + t * (z_top - z_base)
            # 朝天扬帆风帆弧线：中段受风鼓起，顶部微收
            sail_bow = math.sin(t * math.pi * 0.86) * (11.2 if z_top > 300 else 8.6)
            taper = 1.0 - 0.14 * (t ** 1.35)
            scx = cx + bow_vec.x * sail_bow
            scy = cy + bow_vec.y * sail_bow
            if s == n_slices:
                top_cx, top_cy = scx, scy

            ring = []
            for px, py in fp:
                vx = scx + (px - cx) * taper
                vy = scy + (py - cy) * taper
                ring.append(builder.bm.verts.new((vx, vy, z_cur)))
            rings_verts.append(ring)

        refuge_slices = {8, 17, 24}
        for s in range(n_slices):
            r0 = rings_verts[s]
            r1 = rings_verts[s + 1]
            mat_band = IDX_GLOW if s in refuge_slices else IDX_SAIL
            for i in range(n_corners):
                ni = (i + 1) % n_corners
                try:
                    f = builder.bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))
                    f.material_index = mat_band
                except ValueError:
                    pass

            # 每 4 段增加一道精致白色风帆水平幕墙环梁
            if s > 0 and s % 4 == 0:
                for i in range(n_corners):
                    ni = (i + 1) % n_corners
                    builder.add_strut_beam(r0[i].co.copy(), r0[ni].co.copy(), 0.28, IDX_EXO)

        try:
            ft = builder.bm.faces.new(rings_verts[-1])
            ft.material_index = IDX_EXO
        except ValueError:
            pass

        # 四角弧形白色风帆外骨骼竖向脊肋（沿风帆曲线分段包裹）
        for corner_i in range(n_corners):
            for s in range(n_slices):
                p_a = rings_verts[s][corner_i].co.copy()
                p_b = rings_verts[s + 1][corner_i].co.copy()
                builder.add_strut_beam(p_a, p_b, 0.72, IDX_EXO)

        # 非水晶连廊支撑塔加装扬帆斜切皇冠顶饰
        if not bears_crystal:
            crown_pts = [(v.co.x, v.co.y) for v in rings_verts[-1]]
            builder.add_extruded_polygon(crown_pts, z_top, z_top + 6.5, IDX_EXO, IDX_EXO, scale_top=0.72)

        tower_summit_centers[wid_str] = Vector((top_cx, top_cy, z_top))

        # 塔楼碰撞柱
        c_bot = [col_bm.verts.new((x, y, z_base)) for x, y in fp]
        c_top = [col_bm.verts.new((x, y, z_top)) for x, y in fp]
        for i in range(n_corners):
            ni = (i + 1) % n_corners
            col_bm.faces.new((c_bot[i], c_bot[ni], c_top[ni], c_top[i]))

    # 构建 300 米横向水晶连廊（横跨 T2 -> T3S -> T4S -> T5，东西两端各悬挑 32m 玻璃观景台）
    support_keys = ["661717190", "661717191", "748910918", "748910919"]
    if all(k in tower_summit_centers for k in support_keys):
        p_t2 = tower_summit_centers["661717190"]
        p_t3s = tower_summit_centers["661717191"]
        p_t4s = tower_summit_centers["748910918"]
        p_t5 = tower_summit_centers["748910919"]

        west_dir = (p_t2 - p_t3s).normalized()
        east_dir = (p_t5 - p_t4s).normalized()
        p_west_tip = p_t2 + west_dir * 32.0
        p_east_tip = p_t5 + east_dir * 32.0

        # 塔顶隔震托座鞍架
        for sp_pt in (p_t2, p_t3s, p_t4s, p_t5):
            saddle_poly = regular_ngon_xy(sp_pt.x, sp_pt.y, 13.5, 8)
            builder.add_extruded_polygon(
                saddle_poly,
                crystal_saddle_z - 2.5,
                crystal_saddle_z + 2.2,
                IDX_EXO,
                IDX_EXO,
            )

        ctrl_pts = [
            p_west_tip + west_dir * 15.0,
            p_west_tip,
            p_t2,
            p_t3s,
            p_t4s,
            p_t5,
            p_east_tip,
            p_east_tip + east_dir * 15.0,
        ]

        # 采样 45 个纵向截面形成 300m 平滑弧形管道
        spine_samples: list[Vector] = []
        n_segs = len(ctrl_pts) - 3
        samples_per_seg = 9
        for seg_i in range(n_segs):
            for k in range(samples_per_seg):
                if seg_i > 0 and k == 0:
                    continue
                u_t = k / samples_per_seg
                pt = catmull_rom_point(
                    ctrl_pts[seg_i],
                    ctrl_pts[seg_i + 1],
                    ctrl_pts[seg_i + 2],
                    ctrl_pts[seg_i + 3],
                    u_t,
                )
                pt.z = crystal_saddle_z + 11.8
                spine_samples.append(pt)

        half_w = 16.2
        half_h = 11.2
        n_prof = 16
        tube_rings: list[list[bmesh.types.BMVert]] = []
        outer_rib_rings: list[list[Vector]] = []
        ring_frames: list[tuple[Vector, Vector]] = []

        total_s = len(spine_samples)
        for idx, center_pt in enumerate(spine_samples):
            if idx == 0:
                tan = (spine_samples[1] - center_pt).normalized()
            elif idx == total_s - 1:
                tan = (center_pt - spine_samples[idx - 1]).normalized()
            else:
                tan = (spine_samples[idx + 1] - spine_samples[idx - 1]).normalized()

            lat = Vector((-tan.y, tan.x, 0.0)).normalized()
            ring_frames.append((center_pt, lat))

            # 两端悬挑观景台前鼻微收圆润流线
            end_factor = 1.0
            if idx < 3:
                end_factor = 0.74 + 0.26 * (idx / 3.0)
            elif idx > total_s - 4:
                end_factor = 0.74 + 0.26 * ((total_s - 1 - idx) / 3.0)

            ring_v = []
            rib_pts = []
            for pi in range(n_prof):
                ang = (2.0 * math.pi * pi) / n_prof
                lx = math.cos(ang) * half_w * end_factor
                lz = math.sin(ang) * half_h * (0.92 if math.sin(ang) < 0 else 1.0)
                w_pos = center_pt + lat * lx + Vector((0.0, 0.0, lz))
                ring_v.append(builder.bm.verts.new(w_pos))

                rlx = math.cos(ang) * (half_w * end_factor + 0.56)
                rlz = math.sin(ang) * (half_h * (0.92 if math.sin(ang) < 0 else 1.0) + 0.56)
                rib_pts.append(center_pt + lat * rlx + Vector((0.0, 0.0, rlz)))

            tube_rings.append(ring_v)
            outer_rib_rings.append(rib_pts)

            for pi in range(n_prof):
                npi = (pi + 1) % n_prof
                builder.add_strut_beam(rib_pts[pi], rib_pts[npi], 0.32, IDX_EXO)

        # 雕刻水晶连廊外侧菱形斜交钢网（Diagrid X-Bracing）与顶部纵向脊梁
        for idx in range(total_s - 1):
            ra = outer_rib_rings[idx]
            rb = outer_rib_rings[idx + 1]
            builder.add_strut_beam(ra[4], rb[4], 0.30, IDX_EXO)
            for pi in (0, 2, 6, 8):
                npi = (pi + 1) % n_prof
                builder.add_strut_beam(ra[pi], rb[npi], 0.18, IDX_EXO)
                builder.add_strut_beam(ra[npi], rb[pi], 0.18, IDX_EXO)

        # 铺设水晶连廊外层半透明弧顶玻璃幕墙与底部白钢托盘（两端悬挑底部改为透明玻璃观景底板！）
        for idx in range(total_s - 1):
            r0 = tube_rings[idx]
            r1 = tube_rings[idx + 1]
            is_cantilever_glass_floor = idx < 6 or idx > total_s - 8
            for pi in range(n_prof):
                npi = (pi + 1) % n_prof
                ang_mid = (2.0 * math.pi * (pi + 0.5)) / n_prof
                is_bottom = math.sin(ang_mid) < -0.38
                if is_bottom:
                    mat_choice = IDX_CRYSTAL if is_cantilever_glass_floor else IDX_EXO
                else:
                    mat_choice = IDX_CRYSTAL
                try:
                    f = builder.bm.faces.new((r0[pi], r0[npi], r1[npi], r1[pi]))
                    f.material_index = mat_choice
                except ValueError:
                    pass

        # 两端 250m 高空悬挑圆弧玻璃封头
        try:
            f_west = builder.bm.faces.new(list(reversed(tube_rings[0])))
            f_west.material_index = IDX_CRYSTAL
            bmesh.ops.triangulate(builder.bm, faces=[f_west])
            f_east = builder.bm.faces.new(tube_rings[-1])
            f_east.material_index = IDX_CRYSTAL
            bmesh.ops.triangulate(builder.bm, faces=[f_east])
        except ValueError:
            pass

        # 连廊内部贯穿式高空花园与无边际泳池暖金发光内芯甲板（透过冰蓝水晶玻璃产生真实内透层次）
        deck_left_top = []
        deck_right_top = []
        for idx in range(2, total_s - 2):
            cpt, lat = ring_frames[idx]
            dl = builder.bm.verts.new(cpt - lat * 10.5 + Vector((0.0, 0.0, -3.2)))
            dr = builder.bm.verts.new(cpt + lat * 10.5 + Vector((0.0, 0.0, -3.2)))
            deck_left_top.append(dl)
            deck_right_top.append(dr)
        for i in range(len(deck_left_top) - 1):
            try:
                fg = builder.bm.faces.new((
                    deck_left_top[i],
                    deck_right_top[i],
                    deck_right_top[i + 1],
                    deck_left_top[i + 1],
                ))
                fg.material_index = IDX_GLOW
            except ValueError:
                pass

        # 连接水晶连廊与北侧两座 350m 超高层塔楼（T3N、T4N）的双高空连桥
        for south_key, north_key in (("661717191", "748910916"), ("748910918", "748910917")):
            if north_key not in tower_summit_centers:
                continue
            p_s = tower_summit_centers[south_key].copy()
            p_n = tower_summit_centers[north_key].copy()
            p_s.z = crystal_saddle_z + 9.0
            p_n.z = crystal_saddle_z + 9.0
            diff_xy = Vector((p_n.x - p_s.x, p_n.y - p_s.y))
            blen = diff_xy.length
            u_ax = (diff_xy.x / blen, diff_xy.y / blen)
            v_ax = (-u_ax[1], u_ax[0])
            mid_xy = (0.5 * (p_s.x + p_n.x), 0.5 * (p_s.y + p_n.y))
            builder.add_local_box(mid_xy, u_ax, v_ax, 0.0, 0.0, crystal_saddle_z + 4.5, blen, 10.2, 1.4, IDX_EXO)
            builder.add_local_box(mid_xy, u_ax, v_ax, 0.0, 0.0, crystal_saddle_z + 5.9, blen, 9.6, 5.8, IDX_CRYSTAL)
            builder.add_local_box(mid_xy, u_ax, v_ax, 0.0, 0.0, crystal_saddle_z + 6.2, blen * 0.9, 5.4, 1.2, IDX_GLOW)

    return builder.to_object("Vis_Hero_RafflesCity", vis_col)


def sculpt_qiansimen_hollow_shuttle_bridge(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精修千厮门嘉陵江大桥：
    - 清理旧简版实心桥塔，替换为 152m 高「天梭形中空钻石朱红主桥塔」（中空拱门净宽 18m，车辆可直接穿塔通行）
    - 下层轨道交通 6 号线双层钢桁架箱梁、江心混凝土承台墩柱、双索面扇形斜拉钢索与桥面暖金路灯带
    """
    for legacy_name in ("Vis_Qiansimen_Pylon", "Vis_Qiansimen_Cables"):
        old_obj = bpy.data.objects.get(legacy_name)
        if old_obj is not None:
            old_mesh = old_obj.data
            bpy.data.objects.remove(old_obj, do_unlink=True)
            if old_mesh and old_mesh.users == 0:
                bpy.data.meshes.remove(old_mesh)

    mat_crimson = make_hero_material("Mat_QSM_ShuttleCrimson", "#C93B29", roughness=0.42, metallic=0.16)
    mat_truss = make_hero_material("Mat_QSM_SteelTruss", "#37404C", roughness=0.50, metallic=0.65)
    mat_cable = make_hero_material("Mat_QSM_StayCable", "#E4EAF2", roughness=0.26, metallic=0.78)
    mat_light = make_hero_material(
        "Mat_Skyline_AmberGlow",
        "#FFC96B",
        roughness=0.22,
        emission_hex="#FFB745",
        emission_strength=2.5,
    )

    builder = MultiMatMeshBuilder([mat_crimson, mat_truss, mat_cable, mat_light])
    IDX_CRIMSON, IDX_TRUSS, IDX_CABLE, IDX_LIGHT = 0, 1, 2, 3

    qsm_road_objs = [
        rd
        for rd in spec.get("roads", [])
        if rd.get("bridge") and "千厮门" in rd.get("name", "") and len(rd["points"]) >= 12
    ]
    qsm_ways = [rd["points"] for rd in qsm_road_objs]
    qsm_deck_half_w = max((float(rd.get("width", 11.0)) * 0.5 for rd in qsm_road_objs), default=4.2)
    if not qsm_ways:
        return builder.to_object("Vis_Hero_QiansimenBridge", vis_col)

    # 按南向北统一排序并计算双幅平齐桥面的中心线与逐点实际外缘半宽（杜绝拉索与灯带悬空）
    primary_pts = sorted(max(qsm_ways, key=len), key=lambda q: q[1])
    secondary_pts = min(qsm_ways, key=len) if len(qsm_ways) >= 2 else primary_pts

    centerline: list[Vector] = []
    outer_half_widths: list[float] = []
    for pt in primary_pts:
        p_vec = Vector(pt)
        nearest = min(secondary_pts, key=lambda q: (q[0] - pt[0]) ** 2 + (q[1] - pt[1]) ** 2)
        n_vec = Vector(nearest)
        sep = (p_vec.xy - n_vec.xy).length
        if sep < 36.0:
            centerline.append(0.5 * (p_vec + n_vec))
            outer_half_widths.append(min(12.2, max(7.2, sep * 0.5 + qsm_deck_half_w + 0.12)))
        else:
            centerline.append(p_vec)
            outer_half_widths.append(qsm_deck_half_w + 0.18)

    mid_i = len(centerline) // 2
    p_mid = centerline[mid_i]
    mid_outer_w = outer_half_widths[mid_i]
    tan_xy = (centerline[min(len(centerline) - 1, mid_i + 2)] - centerline[max(0, mid_i - 2)]).xy.normalized()
    u_along = (tan_xy.x, tan_xy.y)
    v_cross = (-tan_xy.y, tan_xy.x)
    deck_z = p_mid.z

    # 江心椭圆形防撞混凝土承台与下塔柱（z=-6.5m .. deck_z-1.35m）
    pier_poly = regular_ngon_xy(p_mid.x, p_mid.y, mid_outer_w + 2.8, 12)
    builder.add_extruded_polygon(pier_poly, -6.5, 3.5, IDX_TRUSS, IDX_TRUSS)
    tower_leg_lat = mid_outer_w + 1.4
    builder.add_local_box((p_mid.x, p_mid.y), u_along, v_cross, 0.0, -tower_leg_lat, 3.5, 6.8, 3.8, deck_z - 4.85, IDX_CRIMSON)
    builder.add_local_box((p_mid.x, p_mid.y), u_along, v_cross, 0.0, tower_leg_lat, 3.5, 6.8, 3.8, deck_z - 4.85, IDX_CRIMSON)

    # 天梭形中空双肢曲线桥塔（桥面以上左右双肢贴合双幅桥面外缘向上合龙，内部净空完整不阻挡车流）
    tower_top_z = deck_z + 112.0
    split_height = deck_z + 64.0
    n_seg = 12
    for side in (-1.0, 1.0):
        for s in range(n_seg):
            t0 = s / n_seg
            t1 = (s + 1) / n_seg
            z0 = (deck_z - 1.2) + t0 * (split_height - (deck_z - 1.2))
            z1 = (deck_z - 1.2) + t1 * (split_height - (deck_z - 1.2))
            lat0 = side * (tower_leg_lat + math.sin(t0 * math.pi * 0.65) * 2.0) * (1.0 - 0.85 * (t0 ** 1.45))
            lat1 = side * (tower_leg_lat + math.sin(t1 * math.pi * 0.65) * 2.0) * (1.0 - 0.85 * (t1 ** 1.45))
            p_a = Vector((
                p_mid.x + v_cross[0] * lat0,
                p_mid.y + v_cross[1] * lat0,
                z0,
            ))
            p_b = Vector((
                p_mid.x + v_cross[0] * lat1,
                p_mid.y + v_cross[1] * lat1,
                z1,
            ))
            builder.add_strut_beam(p_a, p_b, 2.25 - 0.5 * t0, IDX_CRIMSON)

            if s < 3:
                builder.add_local_box(
                    (p_mid.x, p_mid.y), u_along, v_cross,
                    0.0, lat0, z0, 4.8, 3.4, z1 - z0, IDX_CRIMSON,
                )

    for side in (-1.0, 1.0):
        hu, hv = 2.8, 2.0
        vc = side * tower_leg_lat
        c_pts = [
            Vector((p_mid.x + u_along[0] * du + v_cross[0] * (vc + dv), p_mid.y + u_along[1] * du + v_cross[1] * (vc + dv), deck_z - 1.0))
            for du, dv in ((-hu, -hv), (hu, -hv), (hu, hv), (-hu, hv))
        ]
        cb = [col_bm.verts.new(p) for p in c_pts]
        ct = [col_bm.verts.new(p + Vector((0, 0, 18.0))) for p in c_pts]
        for i in range(4):
            ni = (i + 1) % 4
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))

    # 天梭上部合龙实心梭尖塔冠（split_height .. tower_top_z）
    for s in range(8):
        t0, t1 = s / 8.0, (s + 1) / 8.0
        z0 = split_height + t0 * (tower_top_z - split_height)
        z1 = split_height + t1 * (tower_top_z - split_height)
        w0 = 4.2 * (1.0 - 0.72 * t0)
        builder.add_local_box(
            (p_mid.x, p_mid.y), u_along, v_cross,
            0.0, 0.0, z0,
            w0 * 1.35, w0, z1 - z0 + 0.1,
            IDX_CRIMSON,
        )

    # 下层公轨两用钢桁架箱梁（严格位于上层公路桥板底面以下，不穿插路面与护栏）与紧贴桥缘侧壁的连续暖光灯带
    truss_top_offset = 1.42
    truss_depth = 6.85
    for i in range(len(centerline) - 1):
        pa = centerline[i]
        pb = centerline[i + 1]
        seg = pb - pa
        slen = seg.xy.length
        if slen < 1.0:
            continue
        ua = (seg.x / slen, seg.y / slen)
        va = (-ua[1], ua[0])
        mid_xy = (0.5 * (pa.x + pb.x), 0.5 * (pa.y + pb.y))
        z_avg = 0.5 * (pa.z + pb.z)
        seg_outer_w = 0.5 * (outer_half_widths[i] + outer_half_widths[i + 1])
        truss_w = max(5.2, min(9.4, seg_outer_w - 1.15))

        # 下层轨道 6 号线承重底板梁（顶面位于 z_avg - 6.05m，净空完整）
        builder.add_local_box(mid_xy, ua, va, 0.0, 0.0, z_avg - truss_depth, slen + 0.25, truss_w * 2.0, 0.80, IDX_TRUSS)

        # 两侧 Warren 三角形斜腹杆钢桁架与紧贴桥身混凝土侧沿的无缝连续暖光灯带
        for side in (-1.0, 1.0):
            p1 = Vector((pa.x + va[0] * side * truss_w, pa.y + va[1] * side * truss_w, pa.z - truss_top_offset))
            p2 = Vector((pb.x + va[0] * side * truss_w, pb.y + va[1] * side * truss_w, pb.z - truss_depth + 0.45))
            p3 = Vector((pa.x + va[0] * side * truss_w, pa.y + va[1] * side * truss_w, pa.z - truss_depth + 0.45))
            p4 = Vector((pb.x + va[0] * side * truss_w, pb.y + va[1] * side * truss_w, pb.z - truss_top_offset))
            builder.add_strut_beam(p1, p2, 0.22, IDX_TRUSS)
            builder.add_strut_beam(p3, p4, 0.22, IDX_TRUSS)

            # 紧贴桥面板侧面实体嵌装的连续暖光景观灯带（零断口、零悬空）
            builder.add_local_box(mid_xy, ua, va, 0.0, side * (seg_outer_w + 0.04), z_avg - 0.62, slen + 0.14, 0.16, 0.22, IDX_LIGHT)

    # 双索面扇形斜拉钢索（严格锚固于实际双幅桥面外缘顶面，绝不悬空截断）
    stride = max(1, len(centerline) // 18)
    for idx in range(2, len(centerline) - 2, stride):
        if abs(idx - mid_i) <= 2:
            continue
        pt = centerline[idx]
        prev_pt = centerline[idx - 1]
        next_pt = centerline[idx + 1]
        seg_tan = (next_pt - prev_pt).xy.normalized()
        seg_v = (-seg_tan.y, seg_tan.x)
        anchor_lat = max(5.6, outer_half_widths[idx] - 0.22)
        dist_ratio = min(1.0, abs(idx - mid_i) / (len(centerline) * 0.5))
        anchor_z = split_height + 6.0 + dist_ratio * (tower_top_z - split_height - 10.0)
        p_top = Vector((p_mid.x, p_mid.y, anchor_z))
        for side in (-1.0, 1.0):
            p_deck = Vector((
                pt.x + seg_v[0] * side * anchor_lat,
                pt.y + seg_v[1] * side * anchor_lat,
                pt.z + 0.15,
            ))
            if (p_deck - p_top).length < 360.0:
                builder.add_strut_beam(p_top, p_deck, 0.11, IDX_CABLE)

    # 千厮门下层轨道 6 号线南北两端山体盾构洞门与落地桥台（根除江北嘴高空悬空黑轨梁）
    for end_idx in (0, len(centerline) - 1):
        ep = centerline[end_idx]
        adj = centerline[1 if end_idx == 0 else len(centerline) - 2]
        out_xy = (ep - adj).xy.normalized()
        pu = (out_xy.x, out_xy.y)
        pv = (-pu[1], pu[0])
        rail_floor_z = ep.z - truss_depth
        rail_w = max(5.8, min(9.6, outer_half_widths[end_idx] - 0.9))
        p_orig = (ep.x, ep.y)
        builder.add_local_box(p_orig, pu, pv, 2.2, 0.0, rail_floor_z - 0.6, 5.4, rail_w * 2.0 + 2.4, 7.2, IDX_TRUSS)
        builder.add_local_box(p_orig, pu, pv, -0.35, 0.0, rail_floor_z + 0.4, 0.9, rail_w * 1.72, 5.2, IDX_CABLE)
        builder.add_local_box(p_orig, pu, pv, 2.2, -rail_w * 0.78, -6.0, 4.6, 2.2, rail_floor_z + 5.6, IDX_TRUSS)
        builder.add_local_box(p_orig, pu, pv, 2.2, rail_w * 0.78, -6.0, 4.6, 2.2, rail_floor_z + 5.6, IDX_TRUSS)

    return builder.to_object("Vis_Hero_QiansimenBridge", vis_col)


def sculpt_guotai_and_wfc_skyline(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻解放碑天际线双地标：
    - 重庆国泰艺术中心（way 412612156，「筷子楼」红黑正交交错悬挑题凑方梁与展厅高窗）
    - 重庆环球金融中心 WFC（way 1314075403，339m 深蓝切角玻璃幕墙、银色竖向幕墙肋与三层阶梯鎏金发光皇冠双尖塔）
    """
    hfs = spec.get("heroFootprints", {})

    mat_crimson = bpy.data.materials.get("Mat_QSM_ShuttleCrimson") or make_hero_material(
        "Mat_QSM_ShuttleCrimson", "#C93B29", roughness=0.42, metallic=0.16
    )
    mat_charcoal = make_hero_material("Mat_GT_CharcoalBeam", "#1E232B", roughness=0.55, metallic=0.25)
    mat_sapphire = make_hero_material(
        "Mat_WFC_SapphireGlass",
        "#1E344E",
        roughness=0.14,
        metallic=0.76,
        coat_weight=0.5,
    )
    mat_silver = bpy.data.materials.get("Mat_QSM_StayCable") or make_hero_material(
        "Mat_QSM_StayCable", "#E4EAF2", roughness=0.26, metallic=0.78
    )
    mat_gold_glow = bpy.data.materials.get("Mat_Skyline_AmberGlow") or make_hero_material(
        "Mat_Skyline_AmberGlow",
        "#FFC96B",
        roughness=0.22,
        emission_hex="#FFB745",
        emission_strength=2.5,
    )

    builder = MultiMatMeshBuilder([mat_crimson, mat_charcoal, mat_sapphire, mat_silver, mat_gold_glow])
    IDX_RED, IDX_DARK, IDX_WFC_GLASS, IDX_SILVER, IDX_GOLD = 0, 1, 2, 3, 4

    # 国泰艺术中心（红黑题凑筷子楼）
    gt = hfs.get("412612156")
    if gt and len(gt["footprint"]) >= 4:
        fp = [(float(p[0]), float(p[1])) for p in gt["footprint"]]
        cx = sum(p[0] for p in fp) / len(fp)
        cy = sum(p[1] for p in fp) / len(fp)
        gz = float(gt["medGroundZ"])

        builder.add_extruded_polygon(fp, gz - 5.0, gz + 9.5, IDX_DARK, IDX_DARK)
        core_poly = regular_ngon_xy(cx, cy, 24.0, 4, math.radians(22.0))
        builder.add_extruded_polygon(core_poly, gz + 9.5, gz + 31.0, IDX_DARK, IDX_DARK, scale_top=1.12)
        glow_core = regular_ngon_xy(cx, cy, 24.4, 4, math.radians(22.0))
        builder.add_extruded_polygon(glow_core, gz + 13.0, gz + 16.0, IDX_GOLD, None)
        builder.add_extruded_polygon(glow_core, gz + 22.0, gz + 25.0, IDX_GOLD, None)

        ang_base = math.radians(22.0)
        u_ax = (math.cos(ang_base), math.sin(ang_base))
        v_ax = (-u_ax[1], u_ax[0])

        # 逐层向外扩展交错穿插的红黑「筷子」悬挑方梁阵列
        for tier in range(7):
            bz = gz + 11.2 + tier * 3.2
            span = 46.0 + tier * 6.5
            is_u_dir = (tier % 2 == 0)
            for b_i in range(-4, 5):
                offset = b_i * 5.2
                mat_beam = IDX_RED if (b_i + tier) % 2 == 0 else IDX_DARK
                if is_u_dir:
                    builder.add_local_box(
                        (cx, cy), u_ax, v_ax,
                        0.0, offset, bz,
                        span, 1.55, 1.55,
                        mat_beam, cap_bottom=True,
                    )
                else:
                    builder.add_local_box(
                        (cx, cy), u_ax, v_ax,
                        offset, 0.0, bz,
                        1.55, span, 1.55,
                        mat_beam, cap_bottom=True,
                    )

        cb = [col_bm.verts.new((x, y, gz - 5.0)) for x, y in fp]
        ct = [col_bm.verts.new((x, y, gz + 34.0)) for x, y in fp]
        for i in range(len(fp)):
            ni = (i + 1) % len(fp)
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))

    # 重庆环球金融中心 WFC（339m 渝中之巅）
    wfc = hfs.get("1314075403")
    if wfc and len(wfc["footprint"]) >= 4:
        fp = [(float(p[0]), float(p[1])) for p in wfc["footprint"]]
        cx = sum(p[0] for p in fp) / len(fp)
        cy = sum(p[1] for p in fp) / len(fp)
        gz = float(wfc["medGroundZ"])
        top_main = gz + 318.0

        # 商业裙楼与切角摩天主塔身（分 10 段并嵌 4 道空中避难观景暖金光带）
        builder.add_extruded_polygon(fp, gz - 5.0, gz + 26.0, IDX_WFC_GLASS, IDX_SILVER, scale_top=1.02)
        n_bands = 10
        z_start = gz + 26.0
        for bi in range(n_bands):
            t0, t1 = bi / n_bands, (bi + 1) / n_bands
            bz0 = z_start + t0 * (top_main - z_start)
            bz1 = z_start + t1 * (top_main - z_start)
            s0 = 0.92 - 0.08 * t0
            s1 = 0.92 - 0.08 * t1
            band_fp = [(cx + (x - cx) * s0, cy + (y - cy) * s0) for x, y in fp]
            builder.add_extruded_polygon(band_fp, bz0, bz1 - 1.8, IDX_WFC_GLASS, None, scale_top=s1 / s0)
            if bi in (2, 5, 7, 9):
                ring_fp = [(cx + (x - cx) * s1 * 1.008, cy + (y - cy) * s1 * 1.008) for x, y in fp]
                builder.add_extruded_polygon(ring_fp, bz1 - 2.4, bz1, IDX_GOLD, IDX_SILVER)
            else:
                builder.add_extruded_polygon(band_fp, bz1 - 1.8, bz1, IDX_WFC_GLASS, None, scale_top=s1 / s0)

        # 竖向银色切角金属幕墙肋
        for x, y in fp:
            p_bot = Vector((cx + (x - cx) * 0.92, cy + (y - cy) * 0.92, z_start))
            p_top = Vector((cx + (x - cx) * 0.84, cy + (y - cy) * 0.84, top_main))
            builder.add_strut_beam(p_bot, p_top, 0.55, IDX_SILVER)

        # Art-Deco 三层退台鎏金玻璃皇冠与双子尖顶桅杆（+318m .. +342m）
        for ci, (sc, h_tier) in enumerate(((0.72, 8.5), (0.54, 7.5), (0.36, 6.0))):
            cz0 = top_main + sum((8.5, 7.5, 6.0)[:ci])
            c_fp = [(cx + (x - cx) * sc, cy + (y - cy) * sc) for x, y in fp]
            builder.add_extruded_polygon(c_fp, cz0, cz0 + h_tier, IDX_GOLD, IDX_SILVER, scale_top=0.88)

        crown_top = top_main + 22.0
        for sp_off in (-5.5, 5.5):
            builder.add_strut_beam(
                Vector((cx + sp_off, cy + sp_off * 0.6, crown_top)),
                Vector((cx + sp_off, cy + sp_off * 0.6, crown_top + 16.0)),
                0.28,
                IDX_SILVER,
            )

        cb = [col_bm.verts.new((x, y, gz - 5.0)) for x, y in fp]
        ct = [col_bm.verts.new((x, y, top_main)) for x, y in fp]
        for i in range(len(fp)):
            ni = (i + 1) % len(fp)
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))

    return builder.to_object("Vis_Hero_JiefangbeiSkyline", vis_col)


def sculpt_monorail_pierce_complex(
    spec: dict,
    vis_col: bpy.types.Collection,
    col_bm: bmesh.types.BMesh,
) -> bpy.types.Object:
    """
    精细雕刻李子坝/临江崖壁式「轻轨穿楼」15 层商住大楼与 480m 跨座式单轨 PC 轨道梁高架：
    - 1F~5F 商业与住宅基座 + 临嘉陵江滨江路仰拍观景平台
    - 6F~8F 贯通式镂空穿楼车站拱洞（净宽 10.6m × 净高 9.8m，内设上下客发光站台与朱红洞门框）
    - 9F~15F 横跨穿楼隧道上方的山城退台住宅塔楼（暖杏外墙、内凹阳台、暖光窗格与巴渝坡檐冠顶）
    - 连续跨座式单轨 PC 混凝土轨道梁、圆柱独柱桥墩及东西两端崖壁青石隧道洞门
    """
    monorails = spec.get("monorails", [])
    l2_data = next((m for m in monorails if m.get("id") == "line2_pierce"), None)

    mat_cream_wall = make_hero_material("Mat_LZB_CreamFacade", "#DDD3C2", roughness=0.68)
    mat_terracotta = make_hero_material("Mat_LZB_TerracottaTrim", "#B84A32", roughness=0.58)
    mat_beam_conc = make_hero_material("Mat_LZB_MonorailGirder", "#9AA3AE", roughness=0.76, metallic=0.06)
    mat_dark_frame = make_hero_material("Mat_LZB_PortalDark", "#1F2630", roughness=0.64, metallic=0.22)
    mat_warm_station = make_hero_material(
        "Mat_LZB_StationWarmGlow",
        "#FFD07A",
        roughness=0.24,
        emission_hex="#FFB84A",
        emission_strength=2.5,
    )

    builder = MultiMatMeshBuilder([
        mat_cream_wall,
        mat_terracotta,
        mat_beam_conc,
        mat_dark_frame,
        mat_warm_station,
    ])
    IDX_WALL, IDX_TERRA, IDX_CONC, IDX_DARK, IDX_GLOW = 0, 1, 2, 3, 4

    if not l2_data:
        return builder.to_object("Vis_Hero_MonorailPierce", vis_col)

    sc_x, sc_y, rail_z = l2_data.get("stationCenter", [-328.0, 136.5, 35.0])
    ang = float(l2_data.get("stationAngleRad", math.radians(1.12)))
    u_ax = (math.cos(ang), math.sin(ang))
    v_ax = (-u_ax[1], u_ax[0])
    origin_xy = (float(sc_x), float(sc_y))

    def to_w_vec(u: float, v: float, z: float) -> Vector:
        return Vector((
            origin_xy[0] + u * u_ax[0] + v * v_ax[0],
            origin_xy[1] + u * u_ax[1] + v * v_ax[1],
            z,
        ))

    bldg_w = 54.0
    bldg_d = 20.4
    base_z = 12.5
    tunnel_bot_z = rail_z - 1.6
    tunnel_top_z = rail_z + 8.4
    tunnel_half_v = 5.2

    # 1F~5F 崖壁商住基座与滨江路仰拍观景打卡平台
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, base_z, bldg_w, bldg_d, tunnel_bot_z - base_z, IDX_WALL)
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, tunnel_bot_z - 1.1, bldg_w + 0.8, bldg_d + 0.8, 1.1, IDX_TERRA)
    # 临江面（+v）实心锚地观景露台与护栏（顶面 20.2m 高于斜坡草地且底脚深埋 12.5m，彻底消除红板斜插草坡）
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 13.0, base_z, 36.0, 5.6, 7.7, IDX_CONC)
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 15.65, 20.2, 36.0, 0.34, 0.92, IDX_CONC)
    builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 15.65, 21.12, 36.0, 0.42, 0.16, IDX_TERRA)

    # 1F~5F 崖壁商住基座水平建筑腰线与结构壁柱（保留 Mat_LZB_CreamFacade 精细程序化立面窗格，绝不叠加纯色占位盒）
    for lv_low in range(1, 5):
        band_z = base_z + lv_low * ((tunnel_bot_z - base_z) / 5.0)
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, band_z, bldg_w + 0.4, bldg_d + 0.4, 0.34, IDX_CONC)
    for pu in range(-24, 25, 8):
        for side_v in (-1.0, 1.0):
            builder.add_local_box(
                origin_xy, u_ax, v_ax,
                float(pu), side_v * (bldg_d * 0.5 + 0.16), base_z,
                0.72, 0.36, tunnel_bot_z - base_z,
                IDX_CONC,
            )

    # 6F~8F 南北两侧车站翼楼与中央 10.4m 净宽贯通式镂空穿楼站厅（绝不封堵中间轨道！）
    wing_thickness = (bldg_d * 0.5) - tunnel_half_v
    wing_center_v = tunnel_half_v + wing_thickness * 0.5
    tunnel_h = tunnel_top_z - tunnel_bot_z

    for side_sign in (-1.0, 1.0):
        builder.add_local_box(
            origin_xy, u_ax, v_ax,
            0.0, side_sign * wing_center_v, tunnel_bot_z,
            bldg_w, wing_thickness, tunnel_h,
            IDX_WALL,
        )
        # 穿楼站厅内部两侧乘客候车站台与发光屏蔽安全线
        builder.add_local_box(
            origin_xy, u_ax, v_ax,
            0.0, side_sign * 3.55, rail_z - 1.5,
            bldg_w - 2.0, 3.1, 1.85,
            IDX_CONC,
        )
        builder.add_local_box(
            origin_xy, u_ax, v_ax,
            0.0, side_sign * 2.08, rail_z + 0.32,
            bldg_w - 2.4, 0.22, 0.12,
            IDX_GLOW,
        )
        # 6F~8F 站厅外立面分间铝合金落地窗框与结构柱（用立面分格框架取代大片纯橙色平板）
        outer_v = side_sign * (bldg_d * 0.5 + 0.14)
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, outer_v, tunnel_bot_z + 1.8, bldg_w + 0.4, 0.32, 0.42, IDX_DARK)
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, outer_v, tunnel_top_z - 1.5, bldg_w + 0.4, 0.32, 0.42, IDX_DARK)
        for col_u in range(-24, 25, 6):
            builder.add_local_box(
                origin_xy, u_ax, v_ax,
                float(col_u), outer_v, tunnel_bot_z,
                0.78, 0.44, tunnel_h,
                IDX_CONC,
            )

    # 穿楼隧道顶部站厅内透照明灯带与东西两侧标志性朱红穿楼洞门装饰框
    builder.add_local_box(
        origin_xy, u_ax, v_ax,
        0.0, 0.0, tunnel_top_z - 0.35,
        bldg_w - 1.0, 6.2, 0.26,
        IDX_GLOW,
        cap_bottom=True,
    )
    for end_sign in (-1.0, 1.0):
        eu = end_sign * (bldg_w * 0.5 + 0.35)
        builder.add_local_box(origin_xy, u_ax, v_ax, eu, 0.0, tunnel_top_z - 0.4, 1.1, 12.8, 1.8, IDX_TERRA, cap_bottom=True)
        for p_side in (-1.0, 1.0):
            builder.add_local_box(origin_xy, u_ax, v_ax, eu, p_side * 5.7, tunnel_bot_z, 1.1, 1.3, tunnel_h + 1.4, IDX_TERRA)

    # 9F~15F 上部 7 层山城公寓主塔楼（清晰层间挑板 + 简洁阳台栏板，避免纯色窗块覆盖建筑贴图）
    upper_floors = 7
    uf_h = 3.25
    for uf in range(upper_floors):
        fz = tunnel_top_z + uf * uf_h
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, fz, bldg_w - 1.2, bldg_d - 0.8, uf_h - 0.12, IDX_WALL)
        builder.add_local_box(origin_xy, u_ax, v_ax, 0.0, 0.0, fz + uf_h - 0.24, bldg_w + 0.2, bldg_d + 0.4, 0.24, IDX_CONC)

        for wu in range(-21, 25, 6):
            for side_v in (-1.0, 1.0):
                builder.add_local_box(
                    origin_xy, u_ax, v_ax,
                    float(wu), side_v * (bldg_d * 0.5 + 0.22), fz,
                    4.0, 0.65, 0.88,
                    IDX_TERRA if uf == upper_floors - 1 else IDX_CONC,
                )

    roof_z = tunnel_top_z + upper_floors * uf_h
    add_chuan_yu_flying_eave_roof(
        builder,
        origin_xy, u_ax, v_ax,
        0.0, 0.0, roof_z,
        bldg_w, bldg_d,
        roof_h=3.4, overhang=1.8, corner_lift=0.85,
        mat_tile=IDX_DARK, mat_timber=IDX_TERRA,
        mat_glow=IDX_GLOW, mat_lantern=IDX_TERRA,
        hang_lanterns=False,
    )

    # 沿 2 号线精确三维样条铺设跨座式单轨 PC 混凝土轨道梁（宽 0.88m × 高 1.55m）与独柱墩
    pts = l2_data["points"]
    beam_hw = 0.44
    beam_h = 1.55
    top_l, top_r, bot_l, bot_r = [], [], [], []

    for i, pt in enumerate(pts):
        curr = Vector((float(pt[0]), float(pt[1]), float(pt[2])))
        if i == 0:
            tan = Vector(pts[1]) - curr
        elif i == len(pts) - 1:
            tan = curr - Vector(pts[i - 1])
        else:
            tan = Vector(pts[i + 1]) - Vector(pts[i - 1])

        tlen = math.hypot(tan.x, tan.y) or 1.0
        nx, ny = -tan.y / tlen, tan.x / tlen

        tl = builder.bm.verts.new((curr.x + nx * beam_hw, curr.y + ny * beam_hw, curr.z))
        tr = builder.bm.verts.new((curr.x - nx * beam_hw, curr.y - ny * beam_hw, curr.z))
        bl = builder.bm.verts.new((curr.x + nx * beam_hw, curr.y + ny * beam_hw, curr.z - beam_h))
        br = builder.bm.verts.new((curr.x - nx * beam_hw, curr.y - ny * beam_hw, curr.z - beam_h))
        top_l.append(tl)
        top_r.append(tr)
        bot_l.append(bl)
        bot_r.append(br)

        # 大楼外部每隔约 28m 架设一根跨座式单轨 T 型圆柱桥墩直落崖壁基岩
        rel_u = (curr.x - origin_xy[0]) * u_ax[0] + (curr.y - origin_xy[1]) * u_ax[1]
        if abs(rel_u) > (bldg_w * 0.5 + 4.5) and i > 0 and i < len(pts) - 1 and i % 2 == 0:
            pier_poly = regular_ngon_xy(curr.x, curr.y, 1.05, 8)
            builder.add_extruded_polygon(pier_poly, 2.0, curr.z - beam_h - 1.2, IDX_CONC, IDX_CONC)
            cap_poly = regular_ngon_xy(curr.x, curr.y, 1.65, 8)
            builder.add_extruded_polygon(cap_poly, curr.z - beam_h - 1.2, curr.z - beam_h + 0.1, IDX_CONC, IDX_CONC)

    for i in range(len(pts) - 1):
        try:
            for quad in (
                (top_r[i], top_r[i + 1], top_l[i + 1], top_l[i]),
                (bot_l[i], bot_l[i + 1], bot_r[i + 1], bot_r[i]),
                (top_l[i], top_l[i + 1], bot_l[i + 1], bot_l[i]),
                (bot_r[i], bot_r[i + 1], top_r[i + 1], top_r[i]),
            ):
                f = builder.bm.faces.new(quad)
                f.material_index = IDX_CONC
        except ValueError:
            continue

    # 东西两端山体石砌隧道洞门（消除列车在半空突兀折返，实现真实进出山体隧道）
    for end_idx, dir_sign in ((0, -1.0), (len(pts) - 1, 1.0)):
        ep = Vector(pts[end_idx])
        adj = Vector(pts[1 if end_idx == 0 else len(pts) - 2])
        d_xy = (ep - adj).xy.normalized()
        pu = (d_xy.x, d_xy.y)
        pv = (-pu[1], pu[0])
        p_orig = (ep.x, ep.y)
        builder.add_local_box(p_orig, pu, pv, 1.5, 0.0, ep.z - 2.2, 6.0, 9.2, 8.2, IDX_CONC)
        builder.add_local_box(p_orig, pu, pv, -1.2 * dir_sign if dir_sign < 0 else -1.2, 0.0, ep.z - 1.6, 0.8, 5.4, 6.2, IDX_DARK)

    # 注册穿楼大楼物理碰撞体（保留 6F~8F 镂空隧道不封死）
    hu, hv = bldg_w * 0.5, bldg_d * 0.5
    c_uv = [(-hu, -hv), (hu, -hv), (hu, hv), (-hu, hv)]
    for z0_c, z1_c in ((base_z, tunnel_bot_z), (tunnel_top_z, roof_z)):
        cb = [col_bm.verts.new(to_w_vec(u, v, z0_c)) for u, v in c_uv]
        ct = [col_bm.verts.new(to_w_vec(u, v, z1_c)) for u, v in c_uv]
        for i in range(4):
            ni = (i + 1) % 4
            col_bm.faces.new((cb[i], cb[ni], ct[ni], ct[i]))
        col_bm.faces.new(ct)

    return builder.to_object("Vis_Hero_MonorailPierce", vis_col)


def build_all_hero_landmarks(spec: dict) -> dict:
    """在当前 Blender 5.1 场景中幂等重建全部精雕重庆核心地标与专属低面碰撞体"""
    hero_col = bpy.data.collections.get("Yuzhong_03B_Hero_Landmarks")
    if hero_col is None:
        hero_col = bpy.data.collections.new("Yuzhong_03B_Hero_Landmarks")
        bpy.context.scene.collection.children.link(hero_col)

    phys_col = bpy.data.collections.get("Yuzhong_04_Colliders")
    if phys_col is None:
        phys_col = bpy.data.collections.new("Yuzhong_04_Colliders")
        bpy.context.scene.collection.children.link(phys_col)
    phys_col.hide_render = True

    for obj in list(bpy.data.objects):
        if obj.name.startswith("Vis_Hero_") or obj.name == "Col_Landmarks_Yuzhong":
            old_mesh = obj.data
            bpy.data.objects.remove(obj, do_unlink=True)
            if old_mesh and old_mesh.users == 0:
                bpy.data.meshes.remove(old_mesh)

    col_bm = bmesh.new()

    hyd_obj = sculpt_hongyadong_complex(hero_col, col_bm)
    jfb_obj = sculpt_jiefangbei_monument(spec, hero_col, col_bm)
    rfc_obj = sculpt_raffles_city_crystal(spec, hero_col, col_bm)
    qsm_obj = sculpt_qiansimen_hollow_shuttle_bridge(spec, hero_col, col_bm)
    sky_obj = sculpt_guotai_and_wfc_skyline(spec, hero_col, col_bm)
    lzb_obj = sculpt_monorail_pierce_complex(spec, hero_col, col_bm)

    bmesh.ops.recalc_face_normals(col_bm, faces=col_bm.faces)
    col_mesh = bpy.data.meshes.new("Col_Landmarks_Yuzhong")
    col_bm.to_mesh(col_mesh)
    col_bm.free()
    col_obj = bpy.data.objects.new("Col_Landmarks_Yuzhong", col_mesh)
    col_obj.display_type = "WIRE"
    col_obj.hide_viewport = True
    phys_col.objects.link(col_obj)

    return {
        "hongyadongFaces": len(hyd_obj.data.polygons),
        "jiefangbeiFaces": len(jfb_obj.data.polygons),
        "rafflesCrystalFaces": len(rfc_obj.data.polygons),
        "qiansimenBridgeFaces": len(qsm_obj.data.polygons),
        "skylineIconsFaces": len(sky_obj.data.polygons),
        "monorailPierceFaces": len(lzb_obj.data.polygons),
        "landmarkColliderFaces": len(col_obj.data.polygons),
    }
