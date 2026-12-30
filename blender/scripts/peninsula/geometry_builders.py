"""渝中半岛地形高度场、立体道路桥墩、隧道洞门与分组建筑挤出几何构建器"""

import math
import bmesh
import bpy
from mathutils import Vector

RoadFootprintEntry = tuple[int, float, bool, float, float, float, float, list[list[float]]]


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
        vert_slopes = [0.0] * len(verts)
        for iy in range(n):
            for ix in range(n):
                z_left = z_grid[iy][max(0, ix - 1)]
                z_right = z_grid[iy][min(n - 1, ix + 1)]
                z_down = z_grid[max(0, iy - 1)][ix]
                z_up = z_grid[min(n - 1, iy + 1)][ix]
                dzdx = (z_right - z_left) / (2.0 * step)
                dzdy = (z_up - z_down) / (2.0 * step)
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


def build_road_footprint_index(roads: list[dict]) -> list[RoadFootprintEntry]:
    """预构建全城非梯坎道路的 2D 包围盒与折线索引，供桥梁护栏与桥墩自动避让交叉车道"""
    index: list[RoadFootprintEntry] = []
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
    road_index: list[RoadFootprintEntry],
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
    """生成纤细八角截面混凝土高架桥墩"""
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

    add_local_box(bm_portal, -half_w - wall_t, -half_w, -0.3, depth, -1.2, portal_h)
    add_local_box(bm_portal, half_w, half_w + wall_t, -0.3, depth, -1.2, portal_h)
    add_local_box(bm_portal, -half_w - wall_t - 0.35, half_w + wall_t + 0.35, -0.45, depth + 0.25, portal_h - 1.15, portal_h + 0.65)
    foot_drop = min(-2.5, (ground_z - pz) - 3.0)
    add_local_box(bm_portal, -half_w - wall_t * 0.6, -half_w + 0.6, 0.2, depth - 0.2, foot_drop, -1.05)
    add_local_box(bm_portal, half_w - 0.6, half_w + wall_t * 0.6, 0.2, depth - 0.2, foot_drop, -1.05)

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
    road_index: list[RoadFootprintEntry] | None = None,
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
    """按 4 类山城风格化写实材质合批挤出全部真实建筑轮廓，同时生成轻量物理墙体与封盖碰撞网格"""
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
