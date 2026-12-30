"""现代都市行人材质压缩、体型微调、服装剪裁、发型雕塑与网格减面合并工具"""

import math
import subprocess
import tempfile
from pathlib import Path

import bmesh
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree


def build_override_kwargs(
    sc: bpy.types.Scene,
    active_obj: bpy.types.Object | None = None,
) -> dict:
    """构建适配 Blender 5.x `temp_override` 的上下文参数字典"""
    kwargs: dict = {"scene": sc, "view_layer": sc.view_layers[0]}
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        kwargs["window"] = win
        kwargs["screen"] = win.screen
        area = next((a for a in win.screen.areas if a.type == "VIEW_3D"), None)
        if area is None and win.screen.areas:
            area = win.screen.areas[0]
        if area is not None:
            kwargs["area"] = area
            region = next((r for r in area.regions if r.type == "WINDOW"), None)
            if region is not None:
                kwargs["region"] = region
    if active_obj is not None:
        kwargs["active_object"] = active_obj
        kwargs["object"] = active_obj
    return kwargs


def make_pbr_mat(
    name: str,
    rgba: tuple[float, float, float, float],
    roughness: float,
    metallic: float = 0.02,
    preserve_uv: bool = False,
) -> bpy.types.Material:
    """创建现代行人标准 PBR 材质，可选挂载 2×2 占位贴图强制 glTF 导出器保留 TEXCOORD_0"""
    old = bpy.data.materials.get(name)
    if old is not None:
        bpy.data.materials.remove(old, do_unlink=True)
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    nodes.clear()
    out_n = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if preserve_uv:
        placeholder_name = "NPC_UV_Keep_2x2"
        img = bpy.data.images.get(placeholder_name)
        if img is None:
            img = bpy.data.images.new(placeholder_name, width=2, height=2, alpha=False)
            img.pixels = [1.0, 1.0, 1.0, 1.0] * 4
            img.pack()
        tex_n = nodes.new("ShaderNodeTexImage")
        tex_n.image = img
        mat.node_tree.links.new(tex_n.outputs["Color"], bsdf.inputs["Base Color"])
    mat.node_tree.links.new(bsdf.outputs["BSDF"], out_n.inputs["Surface"])
    return mat


def compress_material_images(mat: bpy.types.Material, max_size: int = 512, brighten: float = 1.0) -> None:
    """将面部等大尺寸贴图压缩为 512px JPEG 并按需微调提亮后重新打包入材质"""
    if not mat or not mat.use_nodes:
        return
    tmp_dir = Path(tempfile.gettempdir()) / "cq_npc_tex"
    tmp_dir.mkdir(parents=True, exist_ok=True)

    for node in mat.node_tree.nodes:
        if node.type != "TEX_IMAGE" or node.image is None:
            continue
        img = node.image
        w, h = img.size[0], img.size[1]
        if w <= 64 and h <= 64 and abs(brighten - 1.0) < 1e-3:
            continue

        raw_png = tmp_dir / f"{mat.name}_{img.name}_src.png".replace(":", "_")
        out_jpg = tmp_dir / f"{mat.name}_{img.name}_opt.jpg".replace(":", "_")
        img.filepath_raw = str(raw_png)
        img.file_format = "PNG"
        img.save()

        py_cmd = (
            "import sys, numpy as np; from PIL import Image; "
            "src, dst, sz, br = sys.argv[1], sys.argv[2], int(sys.argv[3]), float(sys.argv[4]); "
            "im = Image.open(src).convert('RGB'); "
            "im = im.resize((sz, sz), Image.Resampling.LANCZOS) if max(im.size) > sz else im; "
            "arr = np.clip(np.asarray(im, dtype=np.float32) * br, 0, 255).astype(np.uint8); "
            "Image.fromarray(arr).save(dst, quality=86, optimize=True)"
        )
        subprocess.run(
            ["python", "-c", py_cmd, str(raw_png), str(out_jpg), str(max_size), str(brighten)],
            check=True,
        )

        new_img = bpy.data.images.load(str(out_jpg), check_existing=False)
        new_img.pack()
        node.image = new_img


def smooth_bell(val: float, center: float, half_width: float) -> float:
    """余弦钟形平滑权重函数"""
    d = abs(val - center) / max(1e-4, half_width)
    if d >= 1.0:
        return 0.0
    return 0.5 * (1.0 + math.cos(math.pi * d))


def feminize_point(p: Vector) -> Vector:
    """按解剖学比例平滑塑造女性肩宽、腰线、胯宽与小腿轮廓"""
    x, y, z = p.x, p.y, p.z

    jaw_w = smooth_bell(z, 1.625, 0.075) * (1.0 if y < -0.01 else 0.35)
    x *= 1.0 - 0.11 * jaw_w

    shoulder_w = smooth_bell(z, 1.46, 0.13)
    if abs(x) > 0.06:
        x *= 1.0 - 0.125 * shoulder_w

    if abs(x) > 0.21 and 0.90 <= z <= 1.48:
        arm_sign = 1.0 if x > 0 else -1.0
        arm_cx = arm_sign * (0.166 + max(0.0, 1.503 - z) * 0.61)
        x = arm_cx + (x - arm_cx) * 0.87

    waist_w = smooth_bell(z, 1.15, 0.13)
    if abs(x) < 0.22:
        x *= 1.0 - 0.16 * waist_w
        y *= 1.0 - 0.11 * waist_w

    bust_w = smooth_bell(z, 1.33, 0.09) * smooth_bell(x, 0.0, 0.15)
    if y < -0.03:
        y -= 0.024 * bust_w

    hip_w = smooth_bell(z, 0.94, 0.14)
    if abs(x) < 0.26:
        x *= 1.0 + 0.085 * hip_w
        y *= 1.0 + 0.055 * hip_w

    calf_w = smooth_bell(z, 0.34, 0.26)
    if calf_w > 0.0:
        leg_sign = 1.0 if x >= 0 else -1.0
        leg_cx = leg_sign * 0.132
        x = leg_cx + (x - leg_cx) * (1.0 - 0.12 * calf_w)
        y = 0.015 + (y - 0.015) * (1.0 - 0.09 * calf_w)

    return Vector((x, y, z))


def tailor_outfit_top(
    top_obj: bpy.types.Object,
    is_female: bool,
    mat_jacket: bpy.types.Material,
    mat_inner: bpy.types.Material,
) -> None:
    """剔除领结/胸花/小扣饰等礼服残件，修剪都市风衣或短外套衣摆并拆分外套/内搭双材质槽"""
    bm = bmesh.new()
    bm.from_mesh(top_obj.data)
    bm.verts.ensure_lookup_table()

    visited: set[int] = set()
    islands: list[list[bmesh.types.BMVert]] = []
    for v in bm.verts:
        if v.index in visited:
            continue
        stack = [v]
        comp: list[bmesh.types.BMVert] = []
        visited.add(v.index)
        while stack:
            cur = stack.pop()
            comp.append(cur)
            for e in cur.link_edges:
                nb = e.other_vert(cur)
                if nb.index not in visited:
                    visited.add(nb.index)
                    stack.append(nb)
        islands.append(comp)

    verts_to_delete: list[bmesh.types.BMVert] = []
    for comp in islands:
        xs = [c.co.x for c in comp]
        ys = [c.co.y for c in comp]
        zs = [c.co.z for c in comp]
        min_x, max_x = min(xs), max(xs)
        max_y = max(ys)
        min_z, max_z = min(zs), max(zs)
        n = len(comp)
        cx = sum(xs) / n
        cz = sum(zs) / n
        span_x = max_x - min_x
        span_z = max_z - min_z

        is_bowtie = n <= 180 and 1.49 <= cz <= 1.59 and max_y < -0.045 and abs(cx) < 0.075 and span_z < 0.09
        is_rose = n <= 180 and 1.35 <= cz <= 1.49 and max_y < -0.045 and cx < -0.085 and span_z < 0.12
        is_small_button = n <= 45 and span_x < 0.045 and span_z < 0.045
        if is_bowtie or is_rose or is_small_button:
            verts_to_delete.extend(comp)

    if verts_to_delete:
        bmesh.ops.delete(bm, geom=verts_to_delete, context="VERTS")

    hem_z = 0.785 if is_female else 0.895
    for v in bm.verts:
        if v.co.z < hem_z:
            excess = hem_z - v.co.z
            v.co.z = hem_z - excess * 0.08
            if is_female:
                v.co.x *= 1.06
                v.co.y += 0.012 if v.co.y > 0 else -0.008
            else:
                v.co.y *= 0.92

    bm.normal_update()
    bm.to_mesh(top_obj.data)
    bm.free()

    mesh_data = top_obj.data
    mesh_data.materials.clear()
    mesh_data.materials.append(mat_jacket)
    mesh_data.materials.append(mat_inner)

    for poly in mesh_data.polygons:
        poly.use_smooth = True
        cx = sum(mesh_data.vertices[vi].co.x for vi in poly.vertices) / len(poly.vertices)
        cy = sum(mesh_data.vertices[vi].co.y for vi in poly.vertices) / len(poly.vertices)
        cz = sum(mesh_data.vertices[vi].co.z for vi in poly.vertices) / len(poly.vertices)
        is_front_inner = abs(cx) < 0.074 and cy < 0.015 and 1.03 < cz < 1.56
        is_neck_collar = abs(cx) < 0.075 and cz >= 1.54
        poly.material_index = 1 if (is_front_inner or is_neck_collar) else 0

    mesh_data.update()


def create_modern_hair(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    head_obj: bpy.types.Object,
    is_female: bool,
    mat_hair: bpy.types.Material,
) -> bpy.types.Object:
    """基于头部网格 BVH 精确贴合雕刻现代男士短发或女士微卷锁骨长发并绑定头部骨骼权重"""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    bvh = BVHTree.FromObject(head_obj, depsgraph)

    name = "Hair_Female_Modern" if is_female else "Hair_Male_Modern"
    mesh = bpy.data.meshes.new(name)
    obj = bpy.data.objects.new(name, mesh)
    sc.collection.objects.link(obj)

    bm = bmesh.new()
    skull_center = Vector((0.0, -0.018, 1.732))

    if not is_female:
        u_seg = 32
        v_seg = 12
        rings: list[list[bmesh.types.BMVert]] = []

        def _male_hairline_z(ang: float) -> float:
            f = math.cos(ang)
            side_sweep = -0.014 * math.sin(ang - 0.45) * max(0.0, f)
            sideburn = -0.028 * smooth_bell(abs(ang), 1.18, 0.32)
            ear_cut = 0.022 * smooth_bell(abs(ang), 1.68, 0.28)
            z_base = 1.702 + 0.056 * max(0.0, f) - 0.072 * max(0.0, -f)
            return z_base + sideburn + ear_cut + side_sweep

        top_v = bm.verts.new(Vector((0.0, -0.014, 1.868)))
        for iv in range(1, v_seg + 1):
            tv = iv / v_seg
            row: list[bmesh.types.BMVert] = []
            for iu in range(u_seg):
                ang = (iu / u_seg) * math.tau
                z_edge = _male_hairline_z(ang)
                z_cur = 1.852 * (1.0 - tv * tv * 0.85) + z_edge * (tv * tv * 0.85)
                if iv == v_seg:
                    z_cur = z_edge
                probe_r = 0.148 * math.sin(max(0.18, tv * 1.48))
                probe = Vector((
                    math.sin(ang) * probe_r,
                    -math.cos(ang) * probe_r - 0.018,
                    z_cur,
                ))
                loc, _, _, _ = bvh.find_nearest(probe)
                base_pt = loc if loc is not None else probe
                out_dir = (base_pt - skull_center).normalized()

                edge_taper = math.sin(min(1.0, (1.0 - tv) * 2.4) * (math.pi * 0.5)) if tv > 0.58 else 1.0
                crown_vol = 0.022 + 0.014 * (1.0 - tv) + 0.009 * max(0.0, math.cos(ang - 0.5)) * (1.0 - tv * 0.7)
                strand_tex = (0.0042 * math.sin(ang * 11.0 + tv * 4.5) + 0.0025 * math.cos(ang * 17.0)) * edge_taper
                thickness = 0.003 + crown_vol * edge_taper + strand_tex

                row.append(bm.verts.new(base_pt + out_dir * thickness))
            rings.append(row)

        for iu in range(u_seg):
            iu_next = (iu + 1) % u_seg
            bm.faces.new((top_v, rings[0][iu_next], rings[0][iu]))
        for iv in range(len(rings) - 1):
            r0, r1 = rings[iv], rings[iv + 1]
            for iu in range(u_seg):
                iu_next = (iu + 1) % u_seg
                bm.faces.new((r0[iu], r0[iu_next], r1[iu_next], r1[iu]))
    else:
        u_seg = 36
        v_steps = 11
        rings_f: list[list[bmesh.types.BMVert | None]] = []

        for iv in range(1, v_steps + 1):
            tv = iv / v_steps
            z = 1.842 - (1.842 - 1.495) * (tv ** 1.15)
            row_f: list[bmesh.types.BMVert | None] = []

            if z >= 1.775:
                open_half_ang = 0.0
            else:
                open_t = min(1.0, (1.775 - z) / 0.135)
                open_half_ang = 0.92 * (0.5 - 0.5 * math.cos(math.pi * open_t))

            for iu in range(u_seg):
                ang = (iu / u_seg) * math.tau
                front_ang = ((ang - 0.08 + math.pi) % math.tau) - math.pi
                if open_half_ang > 0.02 and abs(front_ang) < open_half_ang:
                    row_f.append(None)
                    continue

                if z >= 1.665:
                    probe_r = 0.155 * math.sin(max(0.22, min(1.50, tv * 2.5)))
                    probe = Vector((
                        math.sin(ang) * probe_r,
                        -math.cos(ang) * probe_r - 0.018,
                        z,
                    ))
                    loc, _, _, _ = bvh.find_nearest(probe)
                    base_pt = loc if loc is not None else probe
                    out_dir = (base_pt - skull_center).normalized()
                    edge_dist = max(0.0, abs(front_ang) - open_half_ang)
                    cheek_soft = min(1.0, edge_dist / 0.35) if open_half_ang > 0.02 else 1.0
                    vol = 0.015 + 0.012 * smooth_bell(z, 1.77, 0.10)
                    wave = 0.0025 * math.sin(ang * 7.0 + tv * 4.5)
                    pt = base_pt + out_dir * (0.006 + (vol + wave) * (0.55 + 0.45 * cheek_soft))
                else:
                    dt = (1.665 - z) / (1.665 - 1.495)
                    c_curl = math.sin(dt * math.pi * 0.85)
                    inward_tip = -0.012 * (dt ** 2.2)
                    rad_x = 0.088 + 0.022 * c_curl + inward_tip
                    rad_y = 0.092 + 0.024 * c_curl + inward_tip * 0.6
                    px = math.sin(ang) * rad_x
                    py = -math.cos(ang) * rad_y - 0.004 + 0.024 * dt
                    wave_x = 0.003 * math.sin(ang * 6.0 + dt * 5.0)
                    pt = Vector((px + wave_x, py, z))

                row_f.append(bm.verts.new(pt))
            rings_f.append(row_f)

        top_v = bm.verts.new(Vector((0.0, -0.016, 1.856)))
        for iu in range(u_seg):
            iu_next = (iu + 1) % u_seg
            v0, v1 = rings_f[0][iu], rings_f[0][iu_next]
            if v0 is not None and v1 is not None:
                bm.faces.new((top_v, v1, v0))

        for iv in range(len(rings_f) - 1):
            r0, r1 = rings_f[iv], rings_f[iv + 1]
            for iu in range(u_seg):
                iu_next = (iu + 1) % u_seg
                a, b, c, d = r0[iu], r0[iu_next], r1[iu_next], r1[iu]
                if a is not None and b is not None and c is not None and d is not None:
                    bm.faces.new((a, b, c, d))

        for side in (-1.0, 1.0):
            bang_rows: list[list[bmesh.types.BMVert]] = []
            for bi in range(6):
                tb = bi / 5.0
                row_b: list[bmesh.types.BMVert] = []
                for bj in range(4):
                    tw = bj / 3.0
                    bx = side * (0.008 + 0.076 * tb + 0.012 * math.sin(tb * math.pi))
                    bz = 1.832 - 0.088 * (tb ** 1.15) - 0.016 * tw
                    probe = Vector((bx, -0.14, bz))
                    loc, _, _, _ = bvh.find_nearest(probe)
                    base_pt = loc if loc is not None else probe
                    out_dir = (base_pt - skull_center).normalized()
                    lift = 0.012 + 0.007 * math.sin(tb * math.pi)
                    row_b.append(bm.verts.new(base_pt + out_dir * lift))
                bang_rows.append(row_b)
            for bi in range(len(bang_rows) - 1):
                for bj in range(len(bang_rows[0]) - 1):
                    a = bang_rows[bi][bj]
                    b = bang_rows[bi + 1][bj]
                    c = bang_rows[bi + 1][bj + 1]
                    d = bang_rows[bi][bj + 1]
                    bm.faces.new((a, b, c, d) if side > 0 else (a, d, c, b))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()

    for poly in mesh.polygons:
        poly.use_smooth = True

    if is_female:
        sol = obj.modifiers.new(name="Hair_Thickness", type="SOLIDIFY")
        sol.thickness = 0.010
        sol.offset = 0.0
        with bpy.context.temp_override(**build_override_kwargs(sc, obj)):
            bpy.ops.object.modifier_apply(modifier=sol.name)

    smooth_mod = obj.modifiers.new(name="Hair_Smooth", type="SMOOTH")
    smooth_mod.factor = 0.55
    smooth_mod.iterations = 4
    with bpy.context.temp_override(**build_override_kwargs(sc, obj)):
        bpy.ops.object.modifier_apply(modifier=smooth_mod.name)

    mesh.materials.append(mat_hair)

    obj.parent = arm_obj
    arm_mod = obj.modifiers.new(name="Armature", type="ARMATURE")
    arm_mod.object = arm_obj

    vg_head = obj.vertex_groups.new(name="Head")
    vg_neck = obj.vertex_groups.new(name="Neck")
    vg_spine2 = obj.vertex_groups.new(name="Spine2")

    for v in mesh.vertices:
        if not is_female or v.co.z >= 1.62:
            vg_head.add([v.index], 1.0, "REPLACE")
        else:
            t = max(0.0, min(1.0, (1.62 - v.co.z) / 0.13))
            vg_head.add([v.index], 1.0 - 0.60 * t, "REPLACE")
            vg_neck.add([v.index], 0.38 * t, "REPLACE")
            vg_spine2.add([v.index], 0.22 * t, "REPLACE")

    return obj


def decimate_skinned_mesh(sc: bpy.types.Scene, mesh_obj: bpy.types.Object, ratio: float) -> None:
    """对蒙皮网格在 Armature 修改器之前执行保权重塌陷减面"""
    if ratio >= 0.99 or len(mesh_obj.data.polygons) < 160:
        return
    dec = mesh_obj.modifiers.new(name="NPC_Decimate", type="DECIMATE")
    dec.decimate_type = "COLLAPSE"
    dec.ratio = ratio
    dec.use_collapse_triangulate = True
    with bpy.context.temp_override(**build_override_kwargs(sc, mesh_obj)):
        bpy.ops.object.modifier_move_to_index(modifier=dec.name, index=0)
        bpy.ops.object.modifier_apply(modifier=dec.name)


def join_skinned_meshes(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    mesh_objs: list[bpy.types.Object],
    merged_name: str,
) -> bpy.types.Object:
    """统一 UV 通道名后合并为单 SkinnedMesh，并归一化每顶点最多 4 骨骼权重"""
    for obj in mesh_objs:
        uvs = obj.data.uv_layers
        if len(uvs) == 0:
            uvs.new(name="UVMap")
        else:
            uvs[0].name = "UVMap"

    for obj in list(sc.objects):
        obj.select_set(False)
    target = mesh_objs[0]
    for obj in mesh_objs:
        obj.select_set(True)
    with bpy.context.temp_override(**build_override_kwargs(sc, target)):
        bpy.ops.object.join()

    target.name = merged_name
    target.data.name = merged_name
    arm_mods = [m for m in target.modifiers if m.type == "ARMATURE"]
    for extra in arm_mods[1:]:
        target.modifiers.remove(extra)
    if arm_mods:
        arm_mods[0].object = arm_obj
    with bpy.context.temp_override(**build_override_kwargs(sc, target)):
        bpy.ops.object.vertex_group_limit_total(group_select_mode="ALL", limit=4)
        bpy.ops.object.vertex_group_normalize_all(group_select_mode="ALL", lock_active=False)
    return target
