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


def append_ribbon_to_bmesh(
    bm: bmesh.types.BMesh,
    pts_3d: list[list[float]],
    width: float,
    thickness: float,
    add_parapets: bool,
    include_bottom: bool = True,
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
        for side_sign in (-1.0, 1.0):
            inner_top = []
            outer_top = []
            inner_bot = []
            outer_bot = []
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
                d_in = half_w - wall_w
                d_out = half_w
                ib = bm.verts.new((curr.x + nx * d_in, curr.y + ny * d_in, curr.z))
                ob = bm.verts.new((curr.x + nx * d_out, curr.y + ny * d_out, curr.z))
                it = bm.verts.new((curr.x + nx * d_in, curr.y + ny * d_in, curr.z + wall_h))
                ot = bm.verts.new((curr.x + nx * d_out, curr.y + ny * d_out, curr.z + wall_h))
                inner_bot.append(ib)
                outer_bot.append(ob)
                inner_top.append(it)
                outer_top.append(ot)
            for i in range(count - 1):
                try:
                    bm.faces.new((inner_bot[i], inner_bot[i + 1], inner_top[i + 1], inner_top[i]))
                    bm.faces.new((outer_top[i], outer_top[i + 1], outer_bot[i + 1], outer_bot[i]))
                    p_top = bm.faces.new((inner_top[i], inner_top[i + 1], outer_top[i + 1], outer_top[i]))
                    p_top.normal_update()
                    if p_top.normal.z < 0.0:
                        p_top.normal_flip()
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

    for rd in spec["roads"]:
        pts = rd["points"]
        w = float(rd["width"])
        if rd["kind"] == "steps":
            append_ribbon_to_bmesh(bm_steps, pts, w, 0.25, add_parapets=False)
            append_ribbon_to_bmesh(bm_col_roads, pts, w, 0.35, add_parapets=False, include_bottom=False)
        elif rd["bridge"]:
            append_ribbon_to_bmesh(bm_bridges, pts, w, 1.15, add_parapets=True)
            append_ribbon_to_bmesh(bm_col_roads, pts, w, 1.15, add_parapets=True, include_bottom=True)
        else:
            append_ribbon_to_bmesh(bm_surface_roads, pts, w, 0.18, add_parapets=False)
            append_ribbon_to_bmesh(bm_col_roads, pts, w, 0.38, add_parapets=False, include_bottom=False)

    for bm, name, mat, target_col in (
        (bm_surface_roads, "Vis_Roads_Yuzhong", mat_road, col_roads),
        (bm_bridges, "Vis_Bridges_Yuzhong", mat_bridge, col_roads),
        (bm_steps, "Vis_Steps_Yuzhong", mat_steps, col_roads),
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
