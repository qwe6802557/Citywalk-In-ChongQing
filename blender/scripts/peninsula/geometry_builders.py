"""渝中半岛地形高度场、桥梁净空削坡采样与分组建筑挤出几何构建器"""

import math
import bmesh
import bpy

from .fillet_geometry import dist_point_to_segment_2d, point_near_building


def sample_heightfield_z(z_grid: list[list[float]], half_extent: float, x: float, y: float) -> float:
    """双线性采样地形高程网格，供高架桥墩、桥台与隧道洞门基础精准扎入山体/河床"""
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


def sample_heightfield_tri_min_z(z_grid: list[list[float]], half_extent: float, x: float, y: float) -> float:
    """计算地形网格单元两种对角线三角剖分与双线性插值的最低可见地表高程，防止裙墙底边在坡面局部透空"""
    n = len(z_grid)
    u = max(0.0, min(1.0, (x + half_extent) / (2.0 * half_extent))) * (n - 1)
    v = max(0.0, min(1.0, (y + half_extent) / (2.0 * half_extent))) * (n - 1)
    ix = min(n - 2, int(u))
    iy = min(n - 2, int(v))
    fx = u - ix
    fy = v - iy
    z00 = z_grid[iy][ix]
    z10 = z_grid[iy][ix + 1]
    z11 = z_grid[iy + 1][ix + 1]
    z01 = z_grid[iy + 1][ix]
    z_diag_a = z00 + fx * (z10 - z00) + fy * (z11 - z10) if fx >= fy else z00 + fy * (z01 - z00) + fx * (z11 - z01)
    z_diag_b = (
        z00 + fx * (z10 - z00) + fy * (z01 - z00)
        if fx + fy <= 1.0
        else z11 + (1.0 - fx) * (z01 - z11) + (1.0 - fy) * (z10 - z11)
    )
    z_bi = (
        z00 * (1.0 - fx) * (1.0 - fy)
        + z10 * fx * (1.0 - fy)
        + z01 * (1.0 - fx) * fy
        + z11 * fx * fy
    )
    return min(z_diag_a, z_diag_b, z_bi)


def _sample_heightfield_tri_max_z(z_grid: list[list[float]], half_extent: float, x: float, y: float) -> float:
    """计算地形单元两种三角剖分与双线性插值的最高可见地表高程，用于定位穿出桥面的草坡凸包"""
    n = len(z_grid)
    u = max(0.0, min(1.0, (x + half_extent) / (2.0 * half_extent))) * (n - 1)
    v = max(0.0, min(1.0, (y + half_extent) / (2.0 * half_extent))) * (n - 1)
    ix = min(n - 2, int(u))
    iy = min(n - 2, int(v))
    fx = u - ix
    fy = v - iy
    z00 = z_grid[iy][ix]
    z10 = z_grid[iy][ix + 1]
    z11 = z_grid[iy + 1][ix + 1]
    z01 = z_grid[iy + 1][ix]
    z_diag_a = z00 + fx * (z10 - z00) + fy * (z11 - z10) if fx >= fy else z00 + fy * (z01 - z00) + fx * (z11 - z01)
    z_diag_b = (
        z00 + fx * (z10 - z00) + fy * (z01 - z00)
        if fx + fy <= 1.0
        else z11 + (1.0 - fx) * (z01 - z11) + (1.0 - fy) * (z10 - z11)
    )
    z_bi = (
        z00 * (1.0 - fx) * (1.0 - fy)
        + z10 * fx * (1.0 - fy)
        + z01 * (1.0 - fx) * fy
        + z11 * fx * fy
    )
    return max(z_diag_a, z_diag_b, z_bi)


def carve_terrain_under_bridges(
    z_grid: list[list[float]],
    half_extent: float,
    active_roads: list[dict],
    buildings: list[dict],
) -> tuple[list[list[float]], int]:
    """
    对穿出高架桥面的极少数粗粒度地形网格顶点执行内存态局部削坡，严禁改写原始 GIS 源数据：
    - 仅在桥面中心线及双侧车道实测被可见地形穿透时微调桥下紧邻网格点（距桥中线 <= 7.5m）
    - 自动保护所有非桥梁地面道路（10m 缓冲区）与建筑轮廓（6m 缓冲区），杜绝牵连邻近街区
    """
    out = [list(row) for row in z_grid]
    n = len(out)
    step = (2.0 * half_extent) / (n - 1)
    surface_roads = [rd for rd in active_roads if not rd.get("bridge") and rd.get("kind") != "steps" and len(rd["points"]) >= 2]
    bridges = [rd for rd in active_roads if rd.get("bridge") and rd.get("kind") != "steps" and len(rd["points"]) >= 2]

    def vertex_protected(gx: float, gy: float) -> bool:
        if point_near_building(gx, gy, buildings, margin=6.0):
            return True
        for sr in surface_roads:
            pts = sr["points"]
            for k in range(len(pts) - 1):
                if dist_point_to_segment_2d(gx, gy, pts[k], pts[k + 1])[0] < 10.0:
                    return True
        return False

    touched: set[tuple[int, int]] = set()
    # 多轮小步迭代收敛，直至桥面中线与有效车行道边缘均低于桥面高程至少 0.15m
    for _ in range(4):
        changed_pass = False
        for rd in bridges:
            pts = rd["points"]
            hw = float(rd["width"]) * 0.5
            lane_probe = max(0.0, hw - 0.15)
            for k in range(len(pts) - 1):
                a, b = pts[k], pts[k + 1]
                dx, dy = b[0] - a[0], b[1] - a[1]
                seg_l = math.hypot(dx, dy)
                if seg_l < 1e-4:
                    continue
                nx, ny = -dy / seg_l, dx / seg_l
                n_sub = max(1, int(math.ceil(seg_l / 2.0)))
                for s in range(n_sub + 1):
                    f = s / n_sub
                    cx = a[0] + dx * f
                    cy = a[1] + dy * f
                    cz = a[2] + (b[2] - a[2]) * f
                    for lat in (0.0, -lane_probe, lane_probe):
                        px = cx + nx * lat
                        py = cy + ny * lat
                        t_max = _sample_heightfield_tri_max_z(out, half_extent, px, py)
                        excess = t_max - (cz - 0.15)
                        if excess <= 0.0:
                            continue
                        u = max(0.0, min(1.0, (px + half_extent) / (2.0 * half_extent))) * (n - 1)
                        v = max(0.0, min(1.0, (py + half_extent) / (2.0 * half_extent))) * (n - 1)
                        ix = min(n - 2, int(u))
                        iy = min(n - 2, int(v))
                        fx = u - ix
                        fy = v - iy
                        corners = (
                            (ix, iy, (1.0 - fx) * (1.0 - fy)),
                            (ix + 1, iy, fx * (1.0 - fy)),
                            (ix, iy + 1, (1.0 - fx) * fy),
                            (ix + 1, iy + 1, fx * fy),
                        )
                        # 优先削低直接位于桥下支持带宽内且未受地面道路/建筑保护的网格顶点
                        cands: list[tuple[int, int, float]] = []
                        for vx_i, vy_i, w_i in corners:
                            if w_i < 0.08:
                                continue
                            gx = -half_extent + vx_i * step
                            gy = -half_extent + vy_i * step
                            if math.hypot(gx - cx, gy - cy) > max(7.5, step * 0.65):
                                continue
                            if vertex_protected(gx, gy):
                                continue
                            cands.append((vx_i, vy_i, w_i))
                        if not cands:
                            continue
                        w_sum = sum(w_i for _, _, w_i in cands)
                        for vx_i, vy_i, w_i in cands:
                            orig_z = z_grid[vy_i][vx_i]
                            drop_step = (excess + 0.05) * (w_i / w_sum) / max(0.35, w_sum)
                            target_z = max(orig_z - 2.8, out[vy_i][vx_i] - drop_step)
                            if target_z < out[vy_i][vx_i] - 1e-4:
                                out[vy_i][vx_i] = target_z
                                touched.add((vx_i, vy_i))
                                changed_pass = True
        if not changed_pass:
            break

    return (out, len(touched))


def lower_terrain_under_surface_roads(
    z_grid: list[list[float]],
    half_extent: float,
    active_roads: list[dict],
) -> tuple[list[list[float]], int]:
    """微调地面道路正下方因粗网格弦高或量化误差反穿路面的地形顶点，保留 0.18m 净空而不削改山坡"""
    out = [list(row) for row in z_grid]
    n = len(out)
    step = (2.0 * half_extent) / (n - 1)
    surface_roads = [
        rd for rd in active_roads
        if not rd.get("bridge") and rd.get("kind") != "steps" and len(rd["points"]) >= 2
    ]
    touched: set[tuple[int, int]] = set()
    for _ in range(3):
        changed = False
        for rd in surface_roads:
            pts = rd["points"]
            hw = float(rd["width"]) * 0.5
            lane_probe = max(0.0, hw - 0.25)
            for k in range(len(pts) - 1):
                a, b = pts[k], pts[k + 1]
                dx, dy = b[0] - a[0], b[1] - a[1]
                seg_l = math.hypot(dx, dy)
                if seg_l < 1e-4:
                    continue
                nx, ny = -dy / seg_l, dx / seg_l
                n_sub = max(1, int(math.ceil(seg_l / 2.0)))
                for s in range(n_sub + 1):
                    f = s / n_sub
                    cx = a[0] + dx * f
                    cy = a[1] + dy * f
                    cz = a[2] + (b[2] - a[2]) * f
                    for lat in (0.0, -lane_probe, lane_probe):
                        px = cx + nx * lat
                        py = cy + ny * lat
                        t_max = _sample_heightfield_tri_max_z(out, half_extent, px, py)
                        excess = t_max - (cz - 0.18)
                        if excess <= 0.0 or excess > 0.65:
                            continue
                        u = max(0.0, min(1.0, (px + half_extent) / (2.0 * half_extent))) * (n - 1)
                        v = max(0.0, min(1.0, (py + half_extent) / (2.0 * half_extent))) * (n - 1)
                        ix = min(n - 2, int(u))
                        iy = min(n - 2, int(v))
                        fx = u - ix
                        fy = v - iy
                        for vx_i, vy_i, w_i in (
                            (ix, iy, (1.0 - fx) * (1.0 - fy)),
                            (ix + 1, iy, fx * (1.0 - fy)),
                            (ix, iy + 1, (1.0 - fx) * fy),
                            (ix + 1, iy + 1, fx * fy),
                        ):
                            if w_i < 0.08:
                                continue
                            gx = -half_extent + vx_i * step
                            gy = -half_extent + vy_i * step
                            if math.hypot(gx - cx, gy - cy) > max(hw + 0.6, step * 0.55):
                                continue
                            orig_z = z_grid[vy_i][vx_i]
                            if orig_z > cz + 0.6:
                                continue
                            target_z = max(orig_z - 0.45, out[vy_i][vx_i] - excess - 0.02)
                            if target_z < out[vy_i][vx_i] - 1e-4:
                                out[vy_i][vx_i] = target_z
                                touched.add((vx_i, vy_i))
                                changed = True
        if not changed:
            break
    return (out, len(touched))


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


def build_buildings_grouped(
    buildings: list[dict],
    vis_col: bpy.types.Collection,
    col_col: bpy.types.Collection,
    materials: dict[str, bpy.types.Material],
    z_grid: list[list[float]] | None = None,
    half_extent: float = 0.0,
) -> int:
    """按 4 类山城风格化写实材质合批挤出全部真实建筑轮廓，强制陡坡角点底裙深埋地形下方 6m 杜绝悬空"""
    style_bms = {k: bmesh.new() for k in materials}
    col_bm = bmesh.new()
    built_count = 0

    for bldg in buildings:
        fp = bldg["footprint"]
        if len(fp) < 3:
            continue
        style = bldg["style"] if bldg["style"] in style_bms else "hillside_block"
        base_z = float(bldg["baseZ"])
        if z_grid is not None and half_extent > 0.0:
            min_terr_z = min(sample_heightfield_z(z_grid, half_extent, pt[0], pt[1]) for pt in fp)
            base_z = min(base_z, min_terr_z - 6.0)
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
