"""渝中地标公用 PBR 自发光材质、BMesh 多材质槽组装器与川渝飞檐屋顶图元"""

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
    """构建兼容 Blender 5.x EEVEE 与 glTF 2.0 标准扩展导出的高质感 PBR / 自发光 / 半透明材质"""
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

    def __init__(
        self,
        materials: list[bpy.types.Material],
        default_uv: tuple[float, float] | None = None,
    ):
        self.bm = bmesh.new()
        self.materials = materials
        self.default_uv = default_uv
        self.uv_layer = self.bm.loops.layers.uv.verify() if default_uv is not None else None
        self._explicit_uv_faces: set[bmesh.types.BMFace] = set()
        self._expected_normals: list[tuple[bmesh.types.BMFace, Vector]] = []

    def _assign_face_uvs(
        self,
        face: bmesh.types.BMFace,
        uvs: Sequence[tuple[float, float]],
    ) -> None:
        if len(face.loops) != len(uvs):
            raise ValueError(f"面顶点环数({len(face.loops)})与 UV 数量({len(uvs)})不一致")
        if self.uv_layer is None:
            self.uv_layer = self.bm.loops.layers.uv.verify()
        for loop, uv in zip(face.loops, uvs):
            loop[self.uv_layer].uv = uv
        self._explicit_uv_faces.add(face)

    @staticmethod
    def _validate_expected_normal(expected_normal: Sequence[float] | None) -> Vector | None:
        if expected_normal is None:
            return None
        vec = Vector(expected_normal)
        if vec.length < 1e-6:
            raise ValueError("expected_normal 不能为零向量")
        return vec.normalized()

    def add_uv_quad(
        self,
        p0: Sequence[float],
        p1: Sequence[float],
        p2: Sequence[float],
        p3: Sequence[float],
        uvs: Sequence[tuple[float, float]],
        mat_idx: int,
        expected_normal: Sequence[float] | None = None,
    ) -> None:
        if len(uvs) != 4:
            raise ValueError(f"add_uv_quad 需要 4 个 UV 坐标，实际传入 {len(uvs)}")
        exp_vec = self._validate_expected_normal(expected_normal)
        v0 = self.bm.verts.new(p0)
        v1 = self.bm.verts.new(p1)
        v2 = self.bm.verts.new(p2)
        v3 = self.bm.verts.new(p3)
        f = self.bm.faces.new((v0, v1, v2, v3))
        f.material_index = mat_idx
        self._assign_face_uvs(f, uvs)
        if exp_vec is not None:
            self._expected_normals.append((f, exp_vec))

    def add_uv_ngon(
        self,
        pts: Sequence[Sequence[float]],
        uvs: Sequence[tuple[float, float]],
        mat_idx: int,
        triangulate: bool = False,
        expected_normal: Sequence[float] | None = None,
    ) -> None:
        if len(pts) < 3:
            raise ValueError(f"add_uv_ngon 至少需要 3 个顶点，实际传入 {len(pts)}")
        if len(pts) != len(uvs):
            raise ValueError(f"add_uv_ngon 顶点数({len(pts)})与 UV 数量({len(uvs)})不一致")
        exp_vec = self._validate_expected_normal(expected_normal)
        verts = [self.bm.verts.new(p) for p in pts]
        f = self.bm.faces.new(verts)
        f.material_index = mat_idx
        self._assign_face_uvs(f, uvs)
        if triangulate and len(verts) > 4:
            res = bmesh.ops.triangulate(self.bm, faces=[f])
            for tf in res["faces"]:
                tf.material_index = mat_idx
                self._explicit_uv_faces.add(tf)
                if exp_vec is not None:
                    self._expected_normals.append((tf, exp_vec))
        elif exp_vec is not None:
            self._expected_normals.append((f, exp_vec))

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

    def add_ngon(
        self,
        pts: Sequence[Sequence[float]],
        mat_idx: int,
        triangulate: bool = False,
        expected_normal: Sequence[float] | None = None,
    ) -> None:
        if len(pts) < 3:
            raise ValueError(f"add_ngon 至少需要 3 个顶点，实际传入 {len(pts)}")
        exp_vec = self._validate_expected_normal(expected_normal)
        verts = [self.bm.verts.new(p) for p in pts]
        f = self.bm.faces.new(verts)
        f.material_index = mat_idx
        if triangulate and len(verts) > 4:
            res = bmesh.ops.triangulate(self.bm, faces=[f])
            for tf in res["faces"]:
                tf.material_index = mat_idx
                if exp_vec is not None:
                    self._expected_normals.append((tf, exp_vec))
        elif exp_vec is not None:
            self._expected_normals.append((f, exp_vec))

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
        if self.uv_layer is not None and self.default_uv is not None:
            for face in self.bm.faces:
                if face in self._explicit_uv_faces:
                    continue
                for loop in face.loops:
                    loop[self.uv_layer].uv = self.default_uv
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        for face, expected in self._expected_normals:
            if face.is_valid:
                face.normal_update()
                if face.normal.dot(expected) < 0.0:
                    face.normal_flip()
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
    hang_back_lanterns: bool = True,
    emit_soffit_glow: bool = True,
) -> None:
    """雕刻川渝传统歇山反宇飞檐翘角屋顶，含凹弧屋面、正脊吻兽、檐下洗墙灯带与朱红灯笼"""

    def to_w(u: float, v: float, z: float) -> tuple[float, float, float]:
        return (
            origin_xy[0] + u * u_axis[0] + v * v_axis[0],
            origin_xy[1] + u * u_axis[1] + v * v_axis[1],
            z,
        )

    hu0 = width_u * 0.5 + overhang
    hv0 = depth_v * 0.5 + overhang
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

    if emit_soffit_glow:
        builder.add_local_box(
            origin_xy, u_axis, v_axis,
            u_c, v_c, z_base - 0.24,
            width_u * 0.96, depth_v * 0.96, 0.22,
            mat_glow,
            cap_bottom=True,
        )

    if hang_lanterns:
        cv_sides = (-1.0, 1.0) if hang_back_lanterns else (1.0,)
        for cu in (-1.0, 1.0):
            for cv in cv_sides:
                lu = u_c + cu * (hu0 * 0.94)
                lv = v_c + cv * (hv0 * 0.94)
                lz = z_base + corner_lift - 1.38
                # 挂杆直插飞檐底部，外包宽于灯芯的巴渝深木上下帽与四角竖棂，远近视角均清晰呈现雕花宫灯轮廓
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    lu, lv, lz + 0.74,
                    0.14, 0.14, 1.05,
                    mat_timber,
                )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    lu, lv, lz + 0.66,
                    0.74, 0.74, 0.14,
                    mat_timber,
                    cap_bottom=True,
                )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    lu, lv, lz + 0.10,
                    0.54, 0.54, 0.56,
                    mat_lantern,
                    cap_bottom=True,
                )
                for ru in (-0.28, 0.28):
                    for rv in (-0.28, 0.28):
                        builder.add_local_box(
                            origin_xy, u_axis, v_axis,
                            lu + ru, lv + rv, lz + 0.08,
                            0.09, 0.09, 0.60,
                            mat_timber,
                        )
                builder.add_local_box(
                    origin_xy, u_axis, v_axis,
                    lu, lv, lz - 0.04,
                    0.68, 0.68, 0.14,
                    mat_timber,
                    cap_bottom=True,
                )
