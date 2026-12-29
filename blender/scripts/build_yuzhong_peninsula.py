"""
Blender 5.1 渝中半岛真实高差底图与高质感风格化写实城市区块构建器
可在已连接 MCP 的 Blender 5.1 实例或后台 CLI 中运行：
- 读取 yuzhong_3d_spec.json 构建 1800m × 1800m 渝中半岛真实裸地高程网格与两江水面
- 构建真实 OSM 立体道路、千厮门/东水门跨江大桥（含朱红天梭桥塔与斜拉索）及山城石阶
- 按风格化写实材质分组合批构建 430+ 栋渝中半岛与江北嘴真实建筑轮廓
- 自动分离输出 Vis_* 渲染网格与 Col_* 低面物理碰撞体，保存 .blend 并导出原始 GLB 与元数据
"""

import json
import importlib.util
import math
from pathlib import Path
import bmesh
import bpy
from mathutils import Vector


REPO_ROOT = Path(__file__).resolve().parents[2]
SPEC_PATH = REPO_ROOT / "blender" / "raw-exports" / "gis-cache" / "yuzhong_3d_spec.json"
BLEND_SAVE_PATH = REPO_ROOT / "blender" / "scenes" / "yuzhong_peninsula.blend"
RAW_GLB_OUT_PATH = REPO_ROOT / "blender" / "raw-exports" / "yuzhong_0_0_raw.glb"
PUBLIC_META_PATH = REPO_ROOT / "apps" / "web-client" / "public" / "chunks" / "yuzhong_0_0.meta.json"


def get_or_create_collection(name: str, hide_render: bool = False) -> bpy.types.Collection:
    """获取或创建顶层组织集合"""
    col = bpy.data.collections.get(name)
    if col is None:
        col = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(col)
    col.hide_render = hide_render
    return col


def clear_previous_generated_scene() -> None:
    """安全清理旧生成对象与默认初始方块（不调用 read_factory_settings 以保持 MCP 插件在线）"""
    if bpy.context.active_object and bpy.context.active_object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")

    removable_prefixes = (
        "Vis_",
        "Col_",
        "Sun_Chongqing",
        "Cam_Yuzhong",
        "Cube",
        "Light",
        "Camera",
    )
    for obj in list(bpy.data.objects):
        if obj.name.startswith(removable_prefixes):
            bpy.data.objects.remove(obj, do_unlink=True)

    for mesh in list(bpy.data.meshes):
        if mesh.users == 0:
            bpy.data.meshes.remove(mesh)


def make_pbr_material(
    name: str,
    base_hex: str,
    roughness: float,
    metallic: float = 0.0,
    use_vertex_color: bool = False,
) -> bpy.types.Material:
    """创建兼容 glTF 2.0 标准 PBR 导出的高质感风格化写实材质"""
    mat = bpy.data.materials.get(name)
    if mat is None:
        mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    nodes.clear()

    out_node = nodes.new(type="ShaderNodeOutputMaterial")
    out_node.location = (320, 0)

    bsdf = nodes.new(type="ShaderNodeBsdfPrincipled")
    bsdf.location = (40, 0)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic

    hex_clean = base_hex.lstrip("#")
    sr = int(hex_clean[0:2], 16) / 255.0
    sg = int(hex_clean[2:4], 16) / 255.0
    sb = int(hex_clean[4:6], 16) / 255.0

    def srgb_to_linear(c: float) -> float:
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    rgba = (srgb_to_linear(sr), srgb_to_linear(sg), srgb_to_linear(sb), 1.0)
    bsdf.inputs["Base Color"].default_value = rgba
    mat.diffuse_color = rgba

    if use_vertex_color:
        attr_node = nodes.new(type="ShaderNodeAttribute")
        attr_node.attribute_name = "Col"
        attr_node.location = (-220, 0)
        links.new(attr_node.outputs["Color"], bsdf.inputs["Base Color"])

    links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])
    return mat


def build_heightfield_object(
    obj_name: str,
    z_grid: list[list[float]],
    half_extent: float,
    collection: bpy.types.Collection,
    material: bpy.types.Material | None,
    paint_vertex_colors: bool,
) -> bpy.types.Object:
    """从规则高程矩阵构建三维地形网格，并按海拔与坡度绘制山城崖壁/林地/台地顶点色"""
    n = len(z_grid)
    step = (2.0 * half_extent) / (n - 1)

    verts: list[tuple[float, float, float]] = []
    for iy in range(n):
        y = -half_extent + iy * step
        row = z_grid[iy]
        for ix in range(n):
            x = -half_extent + ix * step
            verts.append((x, y, row[ix]))

    faces: list[tuple[int, int, int, int]] = []
    for iy in range(n - 1):
        row0 = iy * n
        row1 = (iy + 1) * n
        for ix in range(n - 1):
            faces.append((row0 + ix, row0 + ix + 1, row1 + ix + 1, row1 + ix))

    mesh = bpy.data.meshes.new(obj_name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()

    for poly in mesh.polygons:
        poly.use_smooth = True

    if paint_vertex_colors:
        color_attr = mesh.color_attributes.new(name="Col", type="BYTE_COLOR", domain="CORNER")
        # 预计算每个顶点的局部坡度以区分陡峭砂岩崖壁与平缓街区台地
        vert_slopes = [0.0] * len(verts)
        for iy in range(n):
            for ix in range(n):
                zL = z_grid[iy][max(0, ix - 1)]
                zR = z_grid[iy][min(n - 1, ix + 1)]
                zD = z_grid[max(0, iy - 1)][ix]
                zU = z_grid[min(n - 1, iy + 1)][ix]
                dzdx = (zR - zL) / (2.0 * step)
                dzdy = (zU - zD) / (2.0 * step)
                vert_slopes[iy * n + ix] = math.hypot(dzdx, dzdy)

        def terrain_color(z_val: float, slope: float) -> tuple[float, float, float, float]:
            if z_val < -2.2:
                return (0.12, 0.24, 0.27, 1.0)
            if z_val < 3.5:
                return (0.42, 0.44, 0.46, 1.0)
            if slope > 0.52:
                return (0.36, 0.38, 0.41, 1.0)
            if slope > 0.24:
                return (0.23, 0.37, 0.26, 1.0)
            if z_val > 52.0:
                return (0.48, 0.51, 0.55, 1.0)
            return (0.34, 0.43, 0.35, 1.0)

        for loop_idx, loop in enumerate(mesh.loops):
            v_idx = loop.vertex_index
            vz = verts[v_idx][2]
            color_attr.data[loop_idx].color = terrain_color(vz, vert_slopes[v_idx])

    if material is not None:
        mesh.materials.append(material)

    obj = bpy.data.objects.new(obj_name, mesh)
    collection.objects.link(obj)
    return obj


def build_road_footprint_index(roads: list[dict]) -> list[tuple[int, float, bool, float, float, float, float, list[list[float]]]]:
    """预构建全城非梯坎道路的 2D 包围盒与折线索引，供桥梁护栏自动避让同层交叉/分岔/汇入行车道"""
    index: list[tuple[int, float, bool, float, float, float, float, list[list[float]]]] = []
    for idx, rd in enumerate(roads):
        if rd["kind"] == "steps":
            continue
        pts = rd["points"]
        if len(pts) < 2:
            continue
        half_w = float(rd["width"]) * 0.5
        is_link = rd["kind"].endswith("_link")
        pad = half_w + (1.45 if is_link else 0.0)
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        index.append((idx, half_w, is_link, min(xs) - pad, max(xs) + pad, min(ys) - pad, max(ys) + pad, pts))
    return index


def point_in_other_road_deck(
    cur_idx: int,
    px: float,
    py: float,
    pz: float,
    road_index: list[tuple[int, float, bool, float, float, float, float, list[list[float]]]],
) -> bool:
    """判断桥梁防撞护栏采样点是否侵入另一条同层机动/步行车道，对匝道汇入/分流口自动放宽开口宽度"""
    for o_idx, o_half_w, o_is_link, min_x, max_x, min_y, max_y, o_pts in road_index:
        if o_idx == cur_idx:
            continue
        if px < min_x or px > max_x or py < min_y or py > max_y:
            continue
        thresh = (o_half_w + 1.40) if o_is_link else max(0.5, o_half_w - 0.05)
        thresh_sq = thresh * thresh
        for k in range(len(o_pts) - 1):
            a = o_pts[k]
            b = o_pts[k + 1]
            vx = b[0] - a[0]
            vy = b[1] - a[1]
            lsq = vx * vx + vy * vy
            if lsq < 1e-6:
                continue
            u_raw = ((px - a[0]) * vx + (py - a[1]) * vy) / lsq
            if u_raw < 0.0 or u_raw > 1.0:
                continue
            dx = px - (a[0] + vx * u_raw)
            dy = py - (a[1] + vy * u_raw)
            if dx * dx + dy * dy < thresh_sq:
                oz = a[2] + (b[2] - a[2]) * u_raw
                if abs(pz - oz) < 2.2:
                    return True
    return False


def sample_heightfield_z(z_grid: list[list[float]], half_extent: float, x: float, y: float) -> float:
    """双线性采样地形高程网格，供高架桥墩与隧道洞门基础精准扎入山体/河床"""
    n = len(z_grid)
    u = max(0.0, min(1.0, (x + half_extent) / (2.0 * half_extent))) * (n - 1)
    v = max(0.0, min(1.0, (y + half_extent) / (2.0 * half_extent))) * (n - 1)
    ix = min(n - 2, int(u))
    iy = min(n - 2, int(v))
    fx = u - ix
    fy = v - iy
    return (
        z_grid[iy][ix] * (1.0 - fx) * (1.0 - fy)
        + z_grid[iy][ix + 1] * fx * (1.0 - fy)
        + z_grid[iy + 1][ix] * (1.0 - fx) * fy
        + z_grid[iy + 1][ix + 1] * fx * fy
    )


def add_octagonal_pier(bm: bmesh.types.BMesh, cx: float, cy: float, z_bot: float, z_top: float, radius: float) -> None:
    """生成纤细八角截面混凝土高架桥墩（无外挑宽盖梁，彻底杜绝穿破邻近护墙或下层车道）"""
    if z_top - z_bot < 1.2:
        return
    sides = 8
    vb = []
    vt = []
    for k in range(sides):
        ang = (k + 0.5) * (2.0 * math.pi / sides)
        px = cx + math.cos(ang) * radius
        py = cy + math.sin(ang) * radius
        vb.append(bm.verts.new((px, py, z_bot)))
        vt.append(bm.verts.new((px, py, z_top)))
    for k in range(sides):
        nk = (k + 1) % sides
        try:
            bm.faces.new((vb[k], vb[nk], vt[nk], vt[k]))
        except ValueError:
            pass
    try:
        bm.faces.new(vt)
    except ValueError:
        pass


def append_tunnel_portal(
    bm_portal: bmesh.types.BMesh,
    bm_dark: bmesh.types.BMesh,
    bm_col: bmesh.types.BMesh,
    end_pt: list[float],
    inward_dir: tuple[float, float],
    width: float,
    ground_z: float,
) -> None:
    """在真实隧道口高架断头处构建重庆混凝土拱形隧道洞门、暗邃洞室背板、落地桥台与防坠物理封门"""
    dx, dy = inward_dir
    dlen = math.hypot(dx, dy) or 1.0
    tx, ty = dx / dlen, dy / dlen
    # outward 指向山体/隧道深处（远离已建桥面方向）
    ox, oy = -tx, -ty
    nx, ny = -ty, tx

    px, py, pz = end_pt[0], end_pt[1], end_pt[2]
    half_w = width * 0.5 + 0.55
    wall_t = 0.85
    portal_h = 5.4
    depth = 3.8

    def add_local_box(target_bm: bmesh.types.BMesh, u0: float, u1: float, v0: float, v1: float, z0: float, z1: float) -> None:
        corners = [
            (u0, v0, z0), (u1, v0, z0), (u1, v1, z0), (u0, v1, z0),
            (u0, v0, z1), (u1, v0, z1), (u1, v1, z1), (u0, v1, z1),
        ]
        vs = [
            target_bm.verts.new((px + nx * u + ox * v, py + ny * u + oy * v, pz + z))
            for u, v, z in corners
        ]
        quads = (
            (0, 3, 2, 1), (4, 5, 6, 7),
            (0, 1, 5, 4), (2, 3, 7, 6),
            (1, 2, 6, 5), (3, 0, 4, 7),
        )
        for q in quads:
            try:
                target_bm.faces.new((vs[q[0]], vs[q[1]], vs[q[2]], vs[q[3]]))
            except ValueError:
                pass

    # 左右混凝土隧道门柱 + 顶部加厚冠梁
    add_local_box(bm_portal, -half_w - wall_t, -half_w, -0.3, depth, -1.2, portal_h)
    add_local_box(bm_portal, half_w, half_w + wall_t, -0.3, depth, -1.2, portal_h)
    add_local_box(bm_portal, -half_w - wall_t - 0.35, half_w + wall_t + 0.35, -0.45, depth + 0.25, portal_h - 1.15, portal_h + 0.65)
    # 洞门下方一对落地混凝土桥台支撑，根除隧道口悬空感
    foot_drop = min(-2.5, (ground_z - pz) - 3.0)
    add_local_box(bm_portal, -half_w - wall_t * 0.6, -half_w + 0.6, 0.2, depth - 0.2, foot_drop, -1.05)
    add_local_box(bm_portal, half_w - 0.6, half_w + wall_t * 0.6, 0.2, depth - 0.2, foot_drop, -1.05)

    # 深邃暗色隧道洞腔背板与物理安全封门（杜绝玩家误闯悬崖翻车）
    add_local_box(bm_dark, -half_w, half_w, depth - 0.65, depth, -0.2, portal_h - 1.15)
    add_local_box(bm_col, -half_w - 0.2, half_w + 0.2, 0.15, 0.95, 0.0, 2.2)


def append_ribbon_to_bmesh(
    bm: bmesh.types.BMesh,
    pts_3d: list[list[float]],
    width: float,
    thickness: float,
    add_parapets: bool,
    include_bottom: bool = True,
    road_idx: int = -1,
    road_index: list[tuple[int, float, bool, float, float, float, float, list[list[float]]]] | None = None,
) -> None:
    """沿三维中心折线挤出带厚度路面/桥面，跨江大桥自动附加两侧防坠护栏并保持顶面严格朝上"""
    half_w = width * 0.5
    count = len(pts_3d)
    if count < 2:
        return

    top_left = []
    top_right = []
    bot_left = []
    bot_right = []

    for i in range(count):
        curr = Vector(pts_3d[i])
        if i == 0:
            tangent = Vector(pts_3d[1]) - curr
        elif i == count - 1:
            tangent = curr - Vector(pts_3d[i - 1])
        else:
            tangent = Vector(pts_3d[i + 1]) - Vector(pts_3d[i - 1])

        tx, ty = tangent.x, tangent.y
        tlen = math.hypot(tx, ty)
        if tlen < 1e-5:
            nx, ny = 1.0, 0.0
        else:
            nx, ny = -ty / tlen, tx / tlen

        lx, ly = curr.x + nx * half_w, curr.y + ny * half_w
        rx, ry = curr.x - nx * half_w, curr.y - ny * half_w

        tl = bm.verts.new((lx, ly, curr.z))
        tr = bm.verts.new((rx, ry, curr.z))
        top_left.append(tl)
        top_right.append(tr)

        if thickness > 0.05:
            bl = bm.verts.new((lx, ly, curr.z - thickness))
            br = bm.verts.new((rx, ry, curr.z - thickness))
            bot_left.append(bl)
            bot_right.append(br)

    for i in range(count - 1):
        try:
            top_f = bm.faces.new((top_right[i], top_right[i + 1], top_left[i + 1], top_left[i]))
            top_f.normal_update()
            if top_f.normal.z < 0.0:
                top_f.normal_flip()
            if thickness > 0.05:
                if include_bottom:
                    bot_f = bm.faces.new((bot_left[i], bot_left[i + 1], bot_right[i + 1], bot_right[i]))
                    bot_f.normal_update()
                    if bot_f.normal.z > 0.0:
                        bot_f.normal_flip()
                bm.faces.new((top_left[i], top_left[i + 1], bot_left[i + 1], bot_left[i]))
                bm.faces.new((bot_right[i], bot_right[i + 1], top_right[i + 1], top_right[i]))
        except ValueError:
            continue

    if thickness > 0.05 and include_bottom:
        try:
            bm.faces.new((top_left[0], bot_left[0], bot_right[0], top_right[0]))
            bm.faces.new((top_right[-1], bot_right[-1], bot_left[-1], top_left[-1]))
        except ValueError:
            pass

    if add_parapets:
        wall_h = 1.05
        wall_w = 0.42
        d_in = half_w - wall_w
        d_out = half_w
        d_mid = half_w - wall_w * 0.5
        for side_sign in (-1.0, 1.0):
            base_edge: list[tuple[float, float, float, float, float]] = []
            for i in range(count):
                curr = Vector(pts_3d[i])
                if i == 0:
                    tangent = Vector(pts_3d[1]) - curr
                elif i == count - 1:
                    tangent = curr - Vector(pts_3d[i - 1])
                else:
                    tangent = Vector(pts_3d[i + 1]) - Vector(pts_3d[i - 1])
                tlen = math.hypot(tangent.x, tangent.y) or 1.0
                nx, ny = (-tangent.y / tlen) * side_sign, (tangent.x / tlen) * side_sign
                base_edge.append((curr.x, curr.y, curr.z, nx, ny))

            # 细分为 <= 4.0m 护栏子段，在分岔/汇入/平交口精确退让而不出现大段缺口
            dense_edge: list[tuple[float, float, float, float, float]] = [base_edge[0]]
            for i in range(count - 1):
                x0, y0, z0, nx0, ny0 = base_edge[i]
                x1, y1, z1, nx1, ny1 = base_edge[i + 1]
                seg_len = math.hypot(x1 - x0, y1 - y0)
                n_sub = max(1, int(math.ceil(seg_len / 4.0)))
                for s in range(1, n_sub + 1):
                    t = s / n_sub
                    nx = nx0 + (nx1 - nx0) * t
                    ny = ny0 + (ny1 - ny0) * t
                    nl = math.hypot(nx, ny) or 1.0
                    dense_edge.append((
                        x0 + (x1 - x0) * t,
                        y0 + (y1 - y0) * t,
                        z0 + (z1 - z0) * t,
                        nx / nl,
                        ny / nl,
                    ))

            m_cnt = len(dense_edge)
            keep_seg: list[bool] = []
            for i in range(m_cnt - 1):
                if road_index is None or road_idx < 0:
                    keep_seg.append(True)
                    continue
                x0, y0, z0, nx0, ny0 = dense_edge[i]
                x1, y1, z1, nx1, ny1 = dense_edge[i + 1]
                mx0, my0 = x0 + nx0 * d_mid, y0 + ny0 * d_mid
                mx1, my1 = x1 + nx1 * d_mid, y1 + ny1 * d_mid
                blocked = False
                for frac in (0.2, 0.5, 0.8):
                    sx = mx0 + (mx1 - mx0) * frac
                    sy = my0 + (my1 - my0) * frac
                    sz = z0 + (z1 - z0) * frac
                    if point_in_other_road_deck(road_idx, sx, sy, sz, road_index):
                        blocked = True
                        break
                keep_seg.append(not blocked)

            if not any(keep_seg):
                continue

            inner_bot: list[bmesh.types.BMVert | None] = [None] * m_cnt
            outer_bot: list[bmesh.types.BMVert | None] = [None] * m_cnt
            inner_top: list[bmesh.types.BMVert | None] = [None] * m_cnt
            outer_top: list[bmesh.types.BMVert | None] = [None] * m_cnt

            def ensure_profile(idx_v: int) -> None:
                if inner_bot[idx_v] is not None:
                    return
                cx, cy, cz, nx, ny = dense_edge[idx_v]
                inner_bot[idx_v] = bm.verts.new((cx + nx * d_in, cy + ny * d_in, cz))
                outer_bot[idx_v] = bm.verts.new((cx + nx * d_out, cy + ny * d_out, cz))
                inner_top[idx_v] = bm.verts.new((cx + nx * d_in, cy + ny * d_in, cz + wall_h))
                outer_top[idx_v] = bm.verts.new((cx + nx * d_out, cy + ny * d_out, cz + wall_h))

            for i in range(m_cnt - 1):
                if not keep_seg[i]:
                    continue
                ensure_profile(i)
                ensure_profile(i + 1)
                try:
                    bm.faces.new((inner_bot[i], inner_bot[i + 1], inner_top[i + 1], inner_top[i]))
                    bm.faces.new((outer_top[i], outer_top[i + 1], outer_bot[i + 1], outer_bot[i]))
                    p_top = bm.faces.new((inner_top[i], inner_top[i + 1], outer_top[i + 1], outer_top[i]))
                    p_top.normal_update()
                    if p_top.normal.z < 0.0:
                        p_top.normal_flip()
                    if i == 0 or not keep_seg[i - 1]:
                        bm.faces.new((inner_bot[i], inner_top[i], outer_top[i], outer_bot[i]))
                    if i == m_cnt - 2 or not keep_seg[i + 1]:
                        bm.faces.new((outer_bot[i + 1], outer_top[i + 1], inner_top[i + 1], inner_bot[i + 1]))
                except ValueError:
                    continue


def build_buildings_grouped(
    buildings: list[dict],
    vis_col: bpy.types.Collection,
    col_col: bpy.types.Collection,
    materials: dict[str, bpy.types.Material],
) -> int:
    """按 4 类山城风格化写实材质合批挤出全部真实建筑轮廓，同时生成轻量物理墙体碰撞网格"""
    style_bms = {k: bmesh.new() for k in materials}
    col_bm = bmesh.new()
    built_count = 0

    for bldg in buildings:
        fp = bldg["footprint"]
        if len(fp) < 3:
            continue
        style = bldg["style"] if bldg["style"] in style_bms else "hillside_block"
        base_z = float(bldg["baseZ"])
        top_z = float(bldg["topZ"])
        if top_z - base_z < 3.0:
            continue

        target_bm = style_bms[style]
        bot_verts = [target_bm.verts.new((pt[0], pt[1], base_z)) for pt in fp]
        top_verts = [target_bm.verts.new((pt[0], pt[1], top_z)) for pt in fp]
        n = len(fp)

        for i in range(n):
            ni = (i + 1) % n
            try:
                target_bm.faces.new((bot_verts[i], bot_verts[ni], top_verts[ni], top_verts[i]))
            except ValueError:
                pass
        try:
            roof_face = target_bm.faces.new(top_verts)
            bmesh.ops.triangulate(target_bm, faces=[roof_face])
        except ValueError:
            pass

        # 物理碰撞保留垂直外墙与三角化屋顶封盖，防止车辆从高架坠落后落入空心楼体内部
        c_bot = [col_bm.verts.new((pt[0], pt[1], base_z)) for pt in fp]
        c_top = [col_bm.verts.new((pt[0], pt[1], top_z)) for pt in fp]
        for i in range(n):
            ni = (i + 1) % n
            try:
                col_bm.faces.new((c_bot[i], c_bot[ni], c_top[ni], c_top[i]))
            except ValueError:
                pass
        try:
            c_roof = col_bm.faces.new(c_top)
            c_roof.normal_update()
            if c_roof.normal.z < 0.0:
                c_roof.normal_flip()
            bmesh.ops.triangulate(col_bm, faces=[c_roof])
        except ValueError:
            pass

        built_count += 1

    name_map = {
        "diaojiaolou": "Vis_Bldg_Diaojiaolou",
        "glass_tower": "Vis_Bldg_GlassTowers",
        "modern_midrise": "Vis_Bldg_ModernMidrise",
        "hillside_block": "Vis_Bldg_HillsideBlocks",
    }

    for style_key, bm in style_bms.items():
        if len(bm.faces) == 0:
            bm.free()
            continue
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        obj_name = name_map[style_key]
        mesh = bpy.data.meshes.new(obj_name)
        bm.to_mesh(mesh)
        bm.free()
        mesh.materials.append(materials[style_key])
        obj = bpy.data.objects.new(obj_name, mesh)
        vis_col.objects.link(obj)

    bmesh.ops.recalc_face_normals(col_bm, faces=col_bm.faces)
    for f in col_bm.faces:
        f.normal_update()
        if f.normal.z < -0.5:
            f.normal_flip()
    col_mesh = bpy.data.meshes.new("Col_Buildings_Yuzhong")
    col_bm.to_mesh(col_mesh)
    col_bm.free()
    col_obj = bpy.data.objects.new("Col_Buildings_Yuzhong", col_mesh)
    col_obj.display_type = "WIRE"
    col_obj.hide_viewport = True
    col_col.objects.link(col_obj)

    return built_count


def setup_blender_lighting_and_camera(col: bpy.types.Collection) -> None:
    """配置 Blender 5.1 视口鸟瞰相机与山城日光照明以便直接检视和渲染核验"""
    sun_data = bpy.data.lights.new(name="Sun_Chongqing_Data", type="SUN")
    sun_data.energy = 3.6
    sun_data.color = (1.0, 0.96, 0.89)
    sun_obj = bpy.data.objects.new(name="Sun_Chongqing", object_data=sun_data)
    sun_obj.location = (200.0, -250.0, 420.0)
    sun_obj.rotation_euler = (math.radians(48.0), math.radians(18.0), math.radians(32.0))
    col.objects.link(sun_obj)

    cam_data = bpy.data.cameras.new(name="Cam_Yuzhong_Overview_Data")
    cam_data.lens = 28.0
    cam_data.clip_start = 1.0
    cam_data.clip_end = 4500.0
    cam_obj = bpy.data.objects.new(name="Cam_Yuzhong_Overview", object_data=cam_data)
    # 从嘉陵江北岸偏西高空俯瞰千厮门朱红桥塔、嘉陵江水面、洪崖洞崖壁与解放碑天际线全景
    cam_obj.location = (-360.0, 620.0, 295.0)
    direction = Vector((60.0, -40.0, 42.0)) - cam_obj.location
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    col.objects.link(cam_obj)
    bpy.context.scene.camera = cam_obj

    world = bpy.context.scene.world
    if world is None:
        world = bpy.data.worlds.new("Chongqing_World")
        bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (0.48, 0.65, 0.82, 1.0)
        bg.inputs[1].default_value = 1.1

    bpy.context.scene.render.resolution_x = 1280
    bpy.context.scene.render.resolution_y = 720


def build_and_export() -> dict:
    spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
    meta = spec["meta"]
    half_extent = float(meta["halfExtent"])
    water_z = float(meta["waterZ"])

    clear_previous_generated_scene()

    col_terrain = get_or_create_collection("Yuzhong_01_Terrain_Water")
    col_roads = get_or_create_collection("Yuzhong_02_Roads_Bridges")
    col_bldg = get_or_create_collection("Yuzhong_03_Buildings")
    col_phys = get_or_create_collection("Yuzhong_04_Colliders", hide_render=True)
    col_stage = get_or_create_collection("Yuzhong_05_Stage")

    mat_terrain = make_pbr_material("Mat_Terrain_Yuzhong", "#6B7B6E", roughness=0.88, use_vertex_color=True)
    mat_water = make_pbr_material("Mat_TwoRivers_Water", "#1F5E6B", roughness=0.18, metallic=0.32)
    mat_road = make_pbr_material("Mat_Road_Asphalt", "#333942", roughness=0.84)
    mat_bridge = make_pbr_material("Mat_Bridge_Deck", "#2B313A", roughness=0.78)
    mat_steps = make_pbr_material("Mat_Mountain_Steps", "#8C939E", roughness=0.82)

    bldg_mats = {
        "diaojiaolou": make_pbr_material("Mat_Bldg_Diaojiaolou", "#7A4E32", roughness=0.72),
        "glass_tower": make_pbr_material("Mat_Bldg_GlassTower", "#4D6E86", roughness=0.24, metallic=0.55),
        "modern_midrise": make_pbr_material("Mat_Bldg_ModernMidrise", "#94A0AE", roughness=0.64, metallic=0.12),
        "hillside_block": make_pbr_material("Mat_Bldg_HillsideBlock", "#B5AFA4", roughness=0.78),
    }

    # 构建高质感地形与降采样物理地形
    vis_terrain = build_heightfield_object(
        "Vis_Terrain_Yuzhong",
        spec["terrain"]["visZ"],
        half_extent,
        col_terrain,
        mat_terrain,
        paint_vertex_colors=True,
    )
    col_terrain_obj = build_heightfield_object(
        "Col_Terrain_Yuzhong",
        spec["terrain"]["colZ"],
        half_extent,
        col_phys,
        None,
        paint_vertex_colors=False,
    )
    col_terrain_obj.display_type = "WIRE"
    col_terrain_obj.hide_viewport = True

    # 构建两江水面（嘉陵江与长江交汇基准水位）
    bm_water = bmesh.new()
    w_ext = half_extent * 1.25
    wv0 = bm_water.verts.new((-w_ext, -w_ext, water_z))
    wv1 = bm_water.verts.new((w_ext, -w_ext, water_z))
    wv2 = bm_water.verts.new((w_ext, w_ext, water_z))
    wv3 = bm_water.verts.new((-w_ext, w_ext, water_z))
    bm_water.faces.new((wv0, wv1, wv2, wv3))
    water_mesh = bpy.data.meshes.new("Vis_Water_TwoRivers")
    bm_water.to_mesh(water_mesh)
    bm_water.free()
    water_mesh.materials.append(mat_water)
    water_obj = bpy.data.objects.new("Vis_Water_TwoRivers", water_mesh)
    col_terrain.objects.link(water_obj)

    # 构建地表道路、跨江大桥与山城石阶（同时生成带护栏的桥梁道路碰撞体）
    bm_surface_roads = bmesh.new()
    bm_bridges = bmesh.new()
    bm_steps = bmesh.new()
    bm_col_roads = bmesh.new()

    road_footprint_index = build_road_footprint_index(spec["roads"])

    for r_idx, rd in enumerate(spec["roads"]):
        pts = rd["points"]
        w = float(rd["width"])
        if rd["kind"] == "steps":
            append_ribbon_to_bmesh(bm_steps, pts, w, 0.25, add_parapets=False)
            append_ribbon_to_bmesh(bm_col_roads, pts, w, 0.35, add_parapets=False, include_bottom=False)
        elif rd["bridge"]:
            append_ribbon_to_bmesh(
                bm_bridges, pts, w, 1.15, add_parapets=True,
                road_idx=r_idx, road_index=road_footprint_index,
            )
            append_ribbon_to_bmesh(
                bm_col_roads, pts, w, 1.15, add_parapets=True, include_bottom=True,
                road_idx=r_idx, road_index=road_footprint_index,
            )
        else:
            append_ribbon_to_bmesh(bm_surface_roads, pts, w, 0.18, add_parapets=False)
            append_ribbon_to_bmesh(bm_col_roads, pts, w, 0.0, add_parapets=False, include_bottom=False)

    # 构建高架桥瘦身混凝土桥墩与 10 处山体隧道拱形洞门（严格避开全部下层道路与建筑，杜绝穿模与断崖坠车）
    bm_piers = bmesh.new()
    bm_tunnel_dark = bmesh.new()
    z_grid_vis = spec["terrain"]["visZ"]

    def pier_clear_of_all_roads(cur_idx: int, cx: float, cy: float) -> bool:
        for o_idx, o_half_w, _, min_x, max_x, min_y, max_y, o_pts in road_footprint_index:
            if o_idx == cur_idx:
                continue
            pad = o_half_w + 2.4
            if cx < min_x - 2.4 or cx > max_x + 2.4 or cy < min_y - 2.4 or cy > max_y + 2.4:
                continue
            pad_sq = pad * pad
            for k in range(len(o_pts) - 1):
                a = o_pts[k]
                b = o_pts[k + 1]
                vx, vy = b[0] - a[0], b[1] - a[1]
                lsq = vx * vx + vy * vy
                t = 0.0 if lsq < 1e-6 else max(0.0, min(1.0, ((cx - a[0]) * vx + (cy - a[1]) * vy) / lsq))
                dx = cx - (a[0] + vx * t)
                dy = cy - (a[1] + vy * t)
                if dx * dx + dy * dy < pad_sq:
                    return False
        return True

    for r_idx, rd in enumerate(spec["roads"]):
        if not rd["bridge"] or rd["kind"] in ("steps", "pedestrian"):
            continue
        pts = rd["points"]
        if len(pts) < 2:
            continue
        is_major_cable_span = "千厮门" in rd["name"] or "东水门" in rd["name"]
        # 沿高架中心线按 34m 间距布设纤细八角混凝土桥墩
        if not is_major_cable_span:
            acc = 0.0
            next_pier_dist = 14.0
            total_l = sum(math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]) for k in range(len(pts) - 1))
            for k in range(len(pts) - 1):
                a, b = pts[k], pts[k + 1]
                seg_l = math.hypot(b[0] - a[0], b[1] - a[1])
                if seg_l < 1e-3:
                    continue
                while next_pier_dist <= acc + seg_l and next_pier_dist <= total_l - 10.0:
                    frac = (next_pier_dist - acc) / seg_l
                    px = a[0] + (b[0] - a[0]) * frac
                    py = a[1] + (b[1] - a[1]) * frac
                    pz = a[2] + (b[2] - a[2]) * frac
                    gz = sample_heightfield_z(z_grid_vis, half_extent, px, py)
                    if pz - gz >= 4.5 and gz > water_z + 1.5 and pier_clear_of_all_roads(r_idx, px, py):
                        add_octagonal_pier(bm_piers, px, py, gz - 3.0, pz - 1.12, 0.72)
                    next_pier_dist += 34.0
                acc += seg_l

        # 为仍悬空未接入其他道路的真实隧道口断头（如千厮门/东水门/朝天门隧道口）装配混凝土拱形洞门与物理防坠封口
        for is_start in (True, False):
            pt = pts[0] if is_start else pts[-1]
            neighbor = pts[1] if is_start else pts[-2]
            gz = sample_heightfield_z(z_grid_vis, half_extent, pt[0], pt[1])
            if pt[2] - gz <= 3.5:
                continue
            connected = False
            for o_idx, _, _, min_x, max_x, min_y, max_y, o_pts in road_footprint_index:
                if o_idx == r_idx:
                    continue
                if pt[0] < min_x - 5.5 or pt[0] > max_x + 5.5 or pt[1] < min_y - 5.5 or pt[1] > max_y + 5.5:
                    continue
                for k in range(len(o_pts) - 1):
                    oa, ob = o_pts[k], o_pts[k + 1]
                    vx, vy = ob[0] - oa[0], ob[1] - oa[1]
                    lsq = vx * vx + vy * vy
                    t = 0.0 if lsq < 1e-6 else max(0.0, min(1.0, ((pt[0] - oa[0]) * vx + (pt[1] - oa[1]) * vy) / lsq))
                    d = math.hypot(pt[0] - (oa[0] + vx * t), pt[1] - (oa[1] + vy * t))
                    if d < 5.5 and abs(pt[2] - (oa[2] + (ob[2] - oa[2]) * t)) < 2.8:
                        connected = True
                        break
                if connected:
                    break
            if not connected:
                append_tunnel_portal(
                    bm_piers,
                    bm_tunnel_dark,
                    bm_col_roads,
                    pt,
                    (neighbor[0] - pt[0], neighbor[1] - pt[1]),
                    float(rd["width"]),
                    gz,
                )

    mat_concrete_pier = make_pbr_material("Mat_Bridge_PierConcrete", "#78808A", roughness=0.84)
    mat_tunnel_void = make_pbr_material("Mat_Tunnel_DarkVoid", "#0B0E14", roughness=0.95)

    for bm, name, mat, target_col in (
        (bm_surface_roads, "Vis_Roads_Yuzhong", mat_road, col_roads),
        (bm_bridges, "Vis_Bridges_Yuzhong", mat_bridge, col_roads),
        (bm_steps, "Vis_Steps_Yuzhong", mat_steps, col_roads),
        (bm_piers, "Vis_Bridge_Piers", mat_concrete_pier, col_roads),
        (bm_tunnel_dark, "Vis_Tunnel_Portals", mat_tunnel_void, col_roads),
    ):
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        m = bpy.data.meshes.new(name)
        bm.to_mesh(m)
        bm.free()
        m.materials.append(mat)
        o = bpy.data.objects.new(name, m)
        target_col.objects.link(o)

    # 碰撞道路网格已在挤出时逐面校验顶面朝上，严禁再对开放丝带执行 recalc_face_normals 导致桥面法线翻转
    m_col_rd = bpy.data.meshes.new("Col_Roads_Bridges")
    bm_col_roads.to_mesh(m_col_rd)
    bm_col_roads.free()
    o_col_rd = bpy.data.objects.new("Col_Roads_Bridges", m_col_rd)
    o_col_rd.display_type = "WIRE"
    o_col_rd.hide_viewport = True
    col_phys.objects.link(o_col_rd)

    bldg_count = build_buildings_grouped(spec["buildings"], col_bldg, col_phys, bldg_mats)

    landmark_script_path = Path(__file__).resolve().parent / "sculpt_yuzhong_landmarks.py"
    lm_spec = importlib.util.spec_from_file_location("sculpt_yuzhong_landmarks", str(landmark_script_path))
    lm_mod = importlib.util.module_from_spec(lm_spec)
    lm_spec.loader.exec_module(lm_mod)
    landmark_stats = lm_mod.build_all_hero_landmarks(spec)

    setup_blender_lighting_and_camera(col_stage)

    bpy.context.view_layer.update()

    # 保存 Blender 5.1 源工程文件
    BLEND_SAVE_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(BLEND_SAVE_PATH))

    # 临时开启 Col_* 可见性以一并导出至 GLB，导出后恢复视口隐藏保持整洁
    hidden_colliders = [o for o in col_phys.objects if o.hide_viewport]
    for o in hidden_colliders:
        o.hide_viewport = False

    RAW_GLB_OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    valid_gltf_props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())
    desired_gltf_kwargs = {
        "filepath": str(RAW_GLB_OUT_PATH),
        "export_format": "GLB",
        "use_visible": True,
        "export_yup": True,
        "export_apply": True,
        "export_texcoords": True,
        "export_normals": True,
        "export_attributes": True,
        "export_vertex_color": "MATERIAL",
        "export_materials": "EXPORT",
        "export_cameras": False,
        "export_lights": False,
    }
    safe_gltf_kwargs = {k: v for k, v in desired_gltf_kwargs.items() if k in valid_gltf_props}
    bpy.ops.export_scene.gltf(**safe_gltf_kwargs)

    for o in hidden_colliders:
        o.hide_viewport = True
    bpy.ops.wm.save_mainfile()

    # 输出供 WebGPU 客户端读取的出生点与真实重庆街区地标定位元数据（转换为 Three.js Y-up 坐标）
    sp = meta["spawn"]
    web_meta = {
        "chunkId": "yuzhong_0_0",
        "originLat": meta["originLat"],
        "originLon": meta["originLon"],
        "elevationDatum": meta["elevationDatum"],
        "waterY": water_z,
        "halfExtent": half_extent,
        "spawn": {
            "x": sp["east"],
            "y": round(sp["z"] + 1.35, 2),
            "z": round(-sp["north"], 2),
            "yaw": sp["yaw"],
            "vehicleX": sp.get("vehicleEast", round(sp["east"] + 4.5, 2)),
            "vehicleY": round(sp.get("vehicleZ", sp["z"]) + 1.45, 2),
            "vehicleZ": round(-sp.get("vehicleNorth", sp["north"]), 2),
        },
        "districts": [
            {"name": "渝中区 · 洪崖洞11层悬挑吊脚楼群", "x": -168, "z": -173, "radius": 210},
            {"name": "渝中区 · 轨道2号线轻轨穿楼观景段", "x": -328, "z": -145, "radius": 200},
            {"name": "千厮门嘉陵江大桥 · 公轨双层天梭塔", "x": -167, "z": -496, "radius": 300},
            {"name": "解放碑步行街 · 人民解放纪念碑", "x": -353, "z": 377, "radius": 260},
            {"name": "朝天门 · 重庆来福士横向水晶连廊", "x": 620, "z": -495, "radius": 360},
            {"name": "国泰艺术中心 · 环球金融中心WFC", "x": -310, "z": 120, "radius": 250},
            {"name": "渝中区 · 长江索道北站与东水门大桥", "x": 455, "z": 395, "radius": 230},
            {"name": "江北区 · 江北嘴中央商务区", "x": -275, "z": -785, "radius": 340},
        ],
        "viewpoints": [
            {
                "id": "hongyadong",
                "label": "洪崖洞吊脚楼",
                "x": -225.5,
                "y": 19.2,
                "z": -194.6,
                "yaw": -1.908,
                "vehicleX": -219.1,
                "vehicleY": 19.4,
                "vehicleZ": -196.8
            },
            {
                "id": "jiefangbei",
                "label": "解放碑纪念碑",
                "x": -328.0,
                "y": 79.7,
                "z": 404.0,
                "yaw": 0.737,
                "vehicleX": -322.5,
                "vehicleY": 79.8,
                "vehicleZ": 405.5
            },
            {
                "id": "raffles",
                "label": "来福士水晶连廊",
                "x": 60.0,
                "y": 10.6,
                "z": -860.0,
                "yaw": -2.174,
                "vehicleX": 52.0,
                "vehicleY": 10.7,
                "vehicleZ": -862.0
            },
            {
                "id": "qiansimen",
                "label": "千厮门天梭塔",
                "x": -99.29,
                "y": 44.95,
                "z": -310.32,
                "yaw": 0.349,
                "vehicleX": -97.39,
                "vehicleY": 45.0,
                "vehicleZ": -305.48
            },
            {
                "id": "liziba_pierce",
                "label": "轻轨穿楼观景台",
                "x": -382.0,
                "y": 18.4,
                "z": -162.0,
                "yaw": -2.138,
                "vehicleX": -388.0,
                "vehicleY": 18.6,
                "vehicleZ": -160.2
            }
        ],
    }
    PUBLIC_META_PATH.parent.mkdir(parents=True, exist_ok=True)
    PUBLIC_META_PATH.write_text(json.dumps(web_meta, ensure_ascii=False, indent=2), encoding="utf-8")

    return {
        "blendFile": str(BLEND_SAVE_PATH),
        "rawGlb": str(RAW_GLB_OUT_PATH),
        "glbSizeKb": round(RAW_GLB_OUT_PATH.stat().st_size / 1024, 1),
        "terrainVerts": len(vis_terrain.data.vertices),
        "buildingsBuilt": bldg_count,
        "roadsBuilt": len(spec["roads"]),
        "landmarks": landmark_stats,
        "webSpawn": web_meta["spawn"],
    }


if __name__ == "__main__":
    summary = build_and_export()
    print("[blender-yuzhong] Export complete:", json.dumps(summary, ensure_ascii=False))
