"""
基于 readyplayer_me.glb 写实人体网格 + 真实 Mixamo 人类动捕（soldier.glb / hvgirl.glb）
构建三套高度一致的重庆现代都市行人资产：
  1. blender/raw-exports/npc_male_modern_raw.glb   (1.78m 现代都市男，单网格 22 骨，真实动捕 4 态)
  2. blender/raw-exports/npc_female_modern_raw.glb (1.66m 现代都市女，单网格 22 骨，真实动捕 4 态)
  3. blender/raw-exports/npc_far_parts_raw.glb     (中远景 6 分体写实低模部件，彻底替代火柴人胶囊)

核心升级：
  - 通过逐帧世界骨骼向量对齐，将真实 Mixamo 行走/待机动捕精准重定向到 22 骨写实骨架，
    彻底消除 A-Pose 手臂外张（夹肢感）与正弦波机械迈步，实现真实脚跟着地/摆动屈膝/自然重心起伏
  - 精确测算每套动捕循环的真实跨步距离（strideMeters），供前端对齐动画倍速彻底消除滑步
  - 同源切分出带肤色面部/发冠/白衬衫/西装外套/鞋履顶点色的远景 6 分体人体部件，
    确保中远景 6 Draw Call 合批与近景骨骼模型外形高度统一
"""

import json
import math
import struct
import subprocess
import tempfile
from pathlib import Path

import bmesh
import bpy
from mathutils import Euler, Matrix, Quaternion, Vector
from mathutils.bvhtree import BVHTree


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
EXTERNAL_DIR = REPO_ROOT / "blender" / "external-assets"
SOURCE_GLB = EXTERNAL_DIR / "readyplayer_me.glb"
MALE_MOCAP_GLB = EXTERNAL_DIR / "soldier.glb"
FEMALE_MOCAP_GLB = EXTERNAL_DIR / "hvgirl.glb"
RAW_EXPORT_DIR = REPO_ROOT / "blender" / "raw-exports"
MALE_RAW_GLB = RAW_EXPORT_DIR / "npc_male_modern_raw.glb"
FEMALE_RAW_GLB = RAW_EXPORT_DIR / "npc_female_modern_raw.glb"
FAR_PARTS_RAW_GLB = RAW_EXPORT_DIR / "npc_far_parts_raw.glb"

CORE_BONES = {
    "Hips",
    "Spine",
    "Spine1",
    "Spine2",
    "Neck",
    "Head",
    "LeftShoulder",
    "LeftArm",
    "LeftForeArm",
    "LeftHand",
    "RightShoulder",
    "RightArm",
    "RightForeArm",
    "RightHand",
    "LeftUpLeg",
    "LeftLeg",
    "LeftFoot",
    "LeftToeBase",
    "RightUpLeg",
    "RightLeg",
    "RightFoot",
    "RightToeBase",
}

MOCAP_TRACKED_BONES = (
    "Hips",
    "Spine",
    "Spine1",
    "Spine2",
    "Neck",
    "Head",
    "LeftArm",
    "LeftForeArm",
    "RightArm",
    "RightForeArm",
    "LeftUpLeg",
    "LeftLeg",
    "LeftFoot",
    "RightUpLeg",
    "RightLeg",
    "RightFoot",
)


def _build_override_kwargs(
    sc: bpy.types.Scene,
    active_obj: bpy.types.Object | None = None,
) -> dict:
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


def _make_pbr_mat(
    name: str,
    rgba: tuple[float, float, float, float],
    roughness: float,
    metallic: float = 0.02,
    preserve_uv: bool = False,
) -> bpy.types.Material:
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


def _compress_material_images(mat: bpy.types.Material, max_size: int = 512, brighten: float = 1.0) -> None:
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


def _smooth_bell(val: float, center: float, half_width: float) -> float:
    d = abs(val - center) / max(1e-4, half_width)
    if d >= 1.0:
        return 0.0
    return 0.5 * (1.0 + math.cos(math.pi * d))


def _feminize_point(p: Vector) -> Vector:
    x, y, z = p.x, p.y, p.z

    jaw_w = _smooth_bell(z, 1.625, 0.075) * (1.0 if y < -0.01 else 0.35)
    x *= 1.0 - 0.11 * jaw_w

    shoulder_w = _smooth_bell(z, 1.46, 0.13)
    if abs(x) > 0.06:
        x *= 1.0 - 0.125 * shoulder_w

    if abs(x) > 0.21 and 0.90 <= z <= 1.48:
        arm_sign = 1.0 if x > 0 else -1.0
        arm_cx = arm_sign * (0.166 + max(0.0, 1.503 - z) * 0.61)
        x = arm_cx + (x - arm_cx) * 0.87

    waist_w = _smooth_bell(z, 1.15, 0.13)
    if abs(x) < 0.22:
        x *= 1.0 - 0.16 * waist_w
        y *= 1.0 - 0.11 * waist_w

    bust_w = _smooth_bell(z, 1.33, 0.09) * _smooth_bell(x, 0.0, 0.15)
    if y < -0.03:
        y -= 0.024 * bust_w

    hip_w = _smooth_bell(z, 0.94, 0.14)
    if abs(x) < 0.26:
        x *= 1.0 + 0.085 * hip_w
        y *= 1.0 + 0.055 * hip_w

    calf_w = _smooth_bell(z, 0.34, 0.26)
    if calf_w > 0.0:
        leg_sign = 1.0 if x >= 0 else -1.0
        leg_cx = leg_sign * 0.132
        x = leg_cx + (x - leg_cx) * (1.0 - 0.12 * calf_w)
        y = 0.015 + (y - 0.015) * (1.0 - 0.09 * calf_w)

    return Vector((x, y, z))


def _tailor_outfit_top(
    top_obj: bpy.types.Object,
    is_female: bool,
    mat_jacket: bpy.types.Material,
    mat_inner: bpy.types.Material,
) -> None:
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
    mesh_data.materials.append(mat_jacket)  # 0
    mesh_data.materials.append(mat_inner)   # 1

    for poly in mesh_data.polygons:
        poly.use_smooth = True
        cx = sum(mesh_data.vertices[vi].co.x for vi in poly.vertices) / len(poly.vertices)
        cy = sum(mesh_data.vertices[vi].co.y for vi in poly.vertices) / len(poly.vertices)
        cz = sum(mesh_data.vertices[vi].co.z for vi in poly.vertices) / len(poly.vertices)
        is_front_inner = abs(cx) < 0.074 and cy < 0.015 and 1.03 < cz < 1.56
        is_neck_collar = abs(cx) < 0.075 and cz >= 1.54
        poly.material_index = 1 if (is_front_inner or is_neck_collar) else 0

    mesh_data.update()


def _create_modern_hair(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    head_obj: bpy.types.Object,
    is_female: bool,
    mat_hair: bpy.types.Material,
) -> bpy.types.Object:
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
            sideburn = -0.028 * _smooth_bell(abs(ang), 1.18, 0.32)
            ear_cut = 0.022 * _smooth_bell(abs(ang), 1.68, 0.28)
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
                    vol = 0.015 + 0.012 * _smooth_bell(z, 1.77, 0.10)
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
        with bpy.context.temp_override(**_build_override_kwargs(sc, obj)):
            bpy.ops.object.modifier_apply(modifier=sol.name)

    smooth_mod = obj.modifiers.new(name="Hair_Smooth", type="SMOOTH")
    smooth_mod.factor = 0.55
    smooth_mod.iterations = 4
    with bpy.context.temp_override(**_build_override_kwargs(sc, obj)):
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


def _decimate_skinned_mesh(sc: bpy.types.Scene, mesh_obj: bpy.types.Object, ratio: float) -> None:
    if ratio >= 0.99 or len(mesh_obj.data.polygons) < 160:
        return
    dec = mesh_obj.modifiers.new(name="NPC_Decimate", type="DECIMATE")
    dec.decimate_type = "COLLAPSE"
    dec.ratio = ratio
    dec.use_collapse_triangulate = True
    with bpy.context.temp_override(**_build_override_kwargs(sc, mesh_obj)):
        bpy.ops.object.modifier_move_to_index(modifier=dec.name, index=0)
        bpy.ops.object.modifier_apply(modifier=dec.name)


def _rot_xyz(rx_deg: float = 0.0, ry_deg: float = 0.0, rz_deg: float = 0.0) -> Matrix:
    return Euler(
        (math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)),
        "XYZ",
    ).to_matrix()


def _apply_world_pose(
    arm_obj: bpy.types.Object,
    rest_rot_map: dict[str, Matrix],
    bone_order: list[str],
    accum_world_map: dict[str, Matrix],
    hips_world_offset: Vector,
    arm_scale: float,
) -> None:
    """
    将每根骨骼的目标世界增量矩阵 accum_world_map 精确转换为 Blender pose bone 的局部四元数，
    满足 R_pose[B] = R_accum[B] @ R_rest[B]
    """
    eye3 = Matrix.Identity(3)
    for bname in bone_order:
        pb = arm_obj.pose.bones[bname]
        pb.rotation_mode = "QUATERNION"
        parent_name = pb.parent.name if pb.parent else None
        r_parent_acc = accum_world_map.get(parent_name, eye3) if parent_name else eye3
        r_acc = accum_world_map.get(bname, r_parent_acc)
        r_rest = rest_rot_map[bname]
        r_basis = r_rest.transposed() @ r_parent_acc.transposed() @ r_acc @ r_rest
        pb.rotation_quaternion = r_basis.to_quaternion()

        if bname == "Hips":
            pb.location = r_rest.transposed() @ (hips_world_offset / max(1e-4, arm_scale))
        else:
            pb.location = Vector((0.0, 0.0, 0.0))


def _bake_relaxed_hands_and_prune_bones(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    mesh_objs: list[bpy.types.Object],
) -> None:
    """先将自然微屈手指烘焙入静态手部网格，再将 45 根末梢骨归并删除保留 22 根核心躯干四肢骨"""
    body_obj = next((o for o in mesh_objs if "Wolf3D_Body" in o.name), None)
    if body_obj is not None:
        eye3 = Matrix.Identity(3)
        rest_map = {b.name: b.matrix_local.to_3x3().normalized() for b in arm_obj.data.bones}
        b_order: list[str] = []

        def _collect(b: bpy.types.Bone) -> None:
            b_order.append(b.name)
            for ch in b.children:
                _collect(ch)

        for b in arm_obj.data.bones:
            if b.parent is None:
                _collect(b)

        accum: dict[str, Matrix] = {b: eye3 for b in b_order}
        for side, sign in (("Left", 1.0), ("Right", -1.0)):
            for finger in ("Index", "Middle", "Ring", "Pinky"):
                cur_acc = eye3
                for seg, deg in ((1, 16.0), (2, 22.0), (3, 15.0)):
                    cur_acc = _rot_xyz(0.0, sign * deg, 0.0) @ cur_acc
                    accum[f"{side}Hand{finger}{seg}"] = cur_acc
            t1 = _rot_xyz(-8.0, -sign * 9.0, 0.0)
            accum[f"{side}HandThumb1"] = t1
            accum[f"{side}HandThumb2"] = _rot_xyz(-10.0, 0.0, 0.0) @ t1

        _apply_world_pose(arm_obj, rest_map, b_order, accum, Vector((0.0, 0.0, 0.0)), 1.0)
        sc.view_layers[0].update()
        depsgraph = bpy.context.evaluated_depsgraph_get()
        eval_body = body_obj.evaluated_get(depsgraph)
        eval_mesh = eval_body.to_mesh()
        for idx, v in enumerate(eval_mesh.vertices):
            body_obj.data.vertices[idx].co = v.co.copy()
        eval_body.to_mesh_clear()
        body_obj.data.update()
        for pb in arm_obj.pose.bones:
            pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
            pb.location = (0.0, 0.0, 0.0)
        sc.view_layers[0].update()

    parent_map: dict[str, str] = {}
    for bone in arm_obj.data.bones:
        if bone.name in CORE_BONES:
            continue
        cur = bone.parent
        while cur is not None and cur.name not in CORE_BONES:
            cur = cur.parent
        parent_map[bone.name] = cur.name if cur is not None else "Hips"

    for obj in mesh_objs:
        vg_by_name = {g.name: g for g in obj.vertex_groups}
        for src_name, dst_name in parent_map.items():
            src_vg = vg_by_name.get(src_name)
            if src_vg is None:
                continue
            dst_vg = vg_by_name.get(dst_name)
            if dst_vg is None:
                dst_vg = obj.vertex_groups.new(name=dst_name)
                vg_by_name[dst_name] = dst_vg
            src_idx = src_vg.index
            for v in obj.data.vertices:
                for g_elem in v.groups:
                    if g_elem.group == src_idx and g_elem.weight > 1e-5:
                        dst_vg.add([v.index], g_elem.weight, "ADD")
                        break
            obj.vertex_groups.remove(src_vg)

    with bpy.context.temp_override(**_build_override_kwargs(sc, arm_obj)):
        bpy.ops.object.mode_set(mode="EDIT")
        for eb in list(arm_obj.data.edit_bones):
            if eb.name not in CORE_BONES:
                arm_obj.data.edit_bones.remove(eb)
        bpy.ops.object.mode_set(mode="OBJECT")


def _join_skinned_meshes(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    mesh_objs: list[bpy.types.Object],
    merged_name: str,
) -> bpy.types.Object:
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
    with bpy.context.temp_override(**_build_override_kwargs(sc, target)):
        bpy.ops.object.join()

    target.name = merged_name
    target.data.name = merged_name
    arm_mods = [m for m in target.modifiers if m.type == "ARMATURE"]
    for extra in arm_mods[1:]:
        target.modifiers.remove(extra)
    if arm_mods:
        arm_mods[0].object = arm_obj
    with bpy.context.temp_override(**_build_override_kwargs(sc, target)):
        bpy.ops.object.vertex_group_limit_total(group_select_mode="ALL", limit=4)
        bpy.ops.object.vertex_group_normalize_all(group_select_mode="ALL", lock_active=False)
    return target


def _extract_mocap_sequence(
    glb_path: Path,
    track_keyword: str,
    flip_z_180: bool,
    max_frames: int | None = None,
) -> dict:
    """
    从 Mixamo 动捕 GLB 采样逐帧世界骨骼方向向量（已统一转换至朝向 -Y 的世界坐标系）
    及躯干偏航/倾斜信息，彻底脱离源骨架 Rest Pose 差异实现无失真跨骨架重定向
    """
    sc = bpy.data.scenes.new(f"MocapSrc_{glb_path.stem}_{track_keyword}")
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        win.scene = sc

    with bpy.context.temp_override(**_build_override_kwargs(sc)):
        bpy.ops.import_scene.gltf(filepath=str(glb_path))

    arm = next((o for o in sc.objects if o.type == "ARMATURE"), None)
    if arm is None or arm.animation_data is None:
        raise RuntimeError(f"动捕源缺少骨架或动画轨道: {glb_path}")

    target_act = None
    f_start = 0
    f_end = 24
    # 优先精确匹配轨道名（防止 "Walking" 误命中 "WalkingBack"）
    for exact_only in (True, False):
        for tr in arm.animation_data.nla_tracks:
            if not (tr.strips and tr.strips[0].action):
                continue
            matched = (
                tr.name.lower() == track_keyword.lower()
                if exact_only
                else track_keyword.lower() in tr.name.lower()
            )
            if matched:
                target_act = tr.strips[0].action
                f_start = int(round(tr.strips[0].frame_start))
                f_end = int(round(tr.strips[0].frame_end))
                break
        if target_act is not None:
            break
    if target_act is None:
        raise RuntimeError(f"动捕源 {glb_path.name} 未找到轨道关键字: {track_keyword}")

    arm.animation_data.action = target_act
    for tr in arm.animation_data.nla_tracks:
        tr.mute = True

    if max_frames is not None and (f_end - f_start) > max_frames:
        f_end = f_start + max_frames

    flip_m = Matrix.Rotation(math.pi, 3, "Z") if flip_z_180 else Matrix.Identity(3)

    # 定位源骨架各标准骨骼名
    bone_lookup: dict[str, str] = {}
    for pb in arm.pose.bones:
        short = pb.name.replace("mixamorig:", "")
        if short in MOCAP_TRACKED_BONES:
            bone_lookup[short] = pb.name

    frames_data: list[dict] = []
    hip_xs: list[float] = []
    hip_zs: list[float] = []
    # 估算源角色腿长以按比例映射骨盆摆动幅度
    sc.frame_set(f_start)
    sc.view_layers[0].update()
    mw = arm.matrix_world
    lu_name = bone_lookup.get("LeftUpLeg")
    lf_name = bone_lookup.get("LeftFoot")
    src_leg_len = 0.90
    if lu_name and lf_name:
        h_hip = mw @ arm.pose.bones[lu_name].head
        h_foot = mw @ arm.pose.bones[lf_name].head
        src_leg_len = max(0.05, (h_hip - h_foot).length)

    for f in range(f_start, f_end + 1):
        sc.frame_set(f)
        sc.view_layers[0].update()
        dirs: dict[str, Vector] = {}
        for short, full_name in bone_lookup.items():
            pb = arm.pose.bones[full_name]
            h = mw @ pb.head
            t = mw @ pb.tail
            d = (flip_m @ (t - h)).normalized()
            dirs[short] = d

        # 从左右髋/左右肩连线精确提取水平面骨盆与胸腔偏航角及骨盆横摆
        pelvis_yaw = 0.0
        pelvis_roll = 0.0
        chest_yaw = 0.0
        if "LeftUpLeg" in bone_lookup and "RightUpLeg" in bone_lookup:
            l_hip = flip_m @ (mw @ arm.pose.bones[bone_lookup["LeftUpLeg"]].head)
            r_hip = flip_m @ (mw @ arm.pose.bones[bone_lookup["RightUpLeg"]].head)
            hip_vec = (l_hip - r_hip).normalized()
            pelvis_yaw = math.atan2(hip_vec.y, hip_vec.x)
            pelvis_roll = math.asin(max(-0.5, min(0.5, hip_vec.z)))
            mid_hip = (l_hip + r_hip) * 0.5
            hip_xs.append(mid_hip.x / src_leg_len)
            hip_zs.append(mid_hip.z / src_leg_len)
        else:
            hip_xs.append(0.0)
            hip_zs.append(0.0)

        if "LeftArm" in bone_lookup and "RightArm" in bone_lookup:
            l_sh = flip_m @ (mw @ arm.pose.bones[bone_lookup["LeftArm"]].head)
            r_sh = flip_m @ (mw @ arm.pose.bones[bone_lookup["RightArm"]].head)
            sh_vec = (l_sh - r_sh).normalized()
            chest_yaw = math.atan2(sh_vec.y, sh_vec.x)

        frames_data.append({
            "dirs": dirs,
            "pelvisYaw": pelvis_yaw,
            "pelvisRoll": pelvis_roll,
            "chestYaw": chest_yaw,
        })

    mean_x = sum(hip_xs) / max(1, len(hip_xs))
    for idx, fd in enumerate(frames_data):
        fd["swayNorm"] = hip_xs[idx] - mean_x

    for o in list(sc.objects):
        bpy.data.objects.remove(o, do_unlink=True)
    bpy.data.scenes.remove(sc)

    return {"frameCount": len(frames_data), "frames": frames_data}


def _retarget_frame_to_accum_world(
    rest_dirs: dict[str, Vector],
    src_frame: dict,
    is_female: bool,
    blend_amp: float,
    is_idle: bool,
) -> tuple[dict[str, Matrix], Vector]:
    """
    将一帧真实人类动捕世界骨骼向量精确映射至目标 22 骨骨架的世界旋转增量：
    - 彻底归零 readyplayer_me 的 A-Pose 手臂/前臂外展角，手臂自然贴合身侧摆动
    - 完整保留动捕双腿真实脚跟着地伸直腿、摆动屈膝与脚踝滚转特征
    """
    dirs: dict[str, Vector] = src_frame["dirs"]

    # 中性自然下垂基准向量（用于 blend_amp < 1 时向优雅站姿柔化）
    arm_out = 0.085 if is_female else 0.105
    neutral_dirs = {
        "LeftArm": Vector((arm_out, 0.01, -0.994)).normalized(),
        "RightArm": Vector((-arm_out, 0.01, -0.994)).normalized(),
        "LeftForeArm": Vector((arm_out * 0.45, -0.18, -0.982)).normalized(),
        "RightForeArm": Vector((-arm_out * 0.45, -0.18, -0.982)).normalized(),
        "LeftUpLeg": Vector((0.02 if is_female else 0.04, 0.0, -0.999)).normalized(),
        "RightUpLeg": Vector((-0.02 if is_female else -0.04, 0.0, -0.999)).normalized(),
        "LeftLeg": Vector((0.01, 0.03, -0.999)).normalized(),
        "RightLeg": Vector((-0.01, 0.03, -0.999)).normalized(),
        "LeftFoot": Vector((0.0, -0.86, -0.51)).normalized(),
        "RightFoot": Vector((0.0, -0.86, -0.51)).normalized(),
    }

    def _blended_dir(bname: str, amp: float) -> Vector:
        base = neutral_dirs[bname]
        raw = dirs.get(bname, base).copy()
        # 约束上臂与前臂外展分量，彻底杜绝“鸡翅膀”外张并保证手臂紧贴都市外套身侧
        if bname == "LeftArm":
            raw.x = max(0.055, min(0.16, raw.x * 0.42 + 0.06))
            raw.normalize()
        elif bname == "RightArm":
            raw.x = min(-0.055, max(-0.16, raw.x * 0.42 - 0.06))
            raw.normalize()
        elif bname == "LeftForeArm":
            raw.x = max(0.01, min(0.11, raw.x * 0.35 + 0.02))
            # 防止前臂向后过伸，保持自然微屈
            raw.y = min(raw.y, 0.12)
            raw.normalize()
        elif bname == "RightForeArm":
            raw.x = min(-0.01, max(-0.11, raw.x * 0.35 - 0.02))
            raw.y = min(raw.y, 0.12)
            raw.normalize()
        elif bname in ("LeftUpLeg", "RightUpLeg"):
            # 略微收窄女性双腿横跨宽度呈现优雅都市猫步感
            if is_female:
                raw.x *= 0.45
                raw.normalize()
        elif bname in ("LeftFoot", "RightFoot"):
            # 保持脚掌稳定朝前（-Y），限制过度下垂避免鞋尖拖地穿模
            raw.x *= 0.35
            raw.y = min(-0.62, raw.y)
            raw.z = max(-0.68, min(0.18, raw.z))
            raw.normalize()

        v = base.lerp(raw, amp)
        return v.normalized()

    p_yaw = max(-0.26, min(0.26, src_frame["pelvisYaw"] * blend_amp))
    p_roll = max(-0.16, min(0.16, src_frame["pelvisRoll"] * blend_amp * (1.15 if is_female else 0.85)))
    c_yaw = max(-0.22, min(0.22, src_frame["chestYaw"] * blend_amp))
    # 轻微自然前倾提升行走推进感，站立时保持端正挺拔
    lean_rad = 0.0 if is_idle else (0.045 if blend_amp >= 0.9 else 0.022)

    r_hips = Euler((lean_rad * 0.3, p_roll, p_yaw), "XYZ").to_matrix()
    r_spine = Euler((lean_rad * 0.45, -p_roll * 0.45, p_yaw * 0.65 + c_yaw * 0.35), "XYZ").to_matrix()
    r_spine1 = Euler((lean_rad * 0.25, -p_roll * 0.25, p_yaw * 0.30 + c_yaw * 0.70), "XYZ").to_matrix()
    r_spine2 = Euler((0.0, 0.0, c_yaw), "XYZ").to_matrix()
    r_neck = Euler((-lean_rad * 0.35, 0.0, c_yaw * 0.35), "XYZ").to_matrix()
    r_head = Euler((-lean_rad * 0.35, 0.0, c_yaw * 0.15), "XYZ").to_matrix()

    accum: dict[str, Matrix] = {
        "Hips": r_hips,
        "Spine": r_spine,
        "Spine1": r_spine1,
        "Spine2": r_spine2,
        "Neck": r_neck,
        "Head": r_head,
        "LeftShoulder": r_spine2,
        "RightShoulder": r_spine2,
    }

    # 用两步精准对齐（先将 A-Pose 归零至纯垂臂，再叠加速度旋转）彻底消除上臂/前臂轴向扭转
    for side in ("Left", "Right"):
        upper = f"{side}Arm"
        lower = f"{side}ForeArm"
        hand = f"{side}Hand"
        d_u_target = _blended_dir(upper, blend_amp)
        d_l_target = _blended_dir(lower, blend_amp)
        r_u = rest_dirs[upper].rotation_difference(d_u_target).to_matrix()
        # 前臂围绕肘部铰链对齐目标方向，并叠加轻微手掌内扣（朝向大腿）
        d_l_after_u = (r_u @ rest_dirs[lower]).normalized()
        r_l = d_l_after_u.rotation_difference(d_l_target).to_matrix() @ r_u
        accum[upper] = r_u
        accum[lower] = r_l
        accum[hand] = r_l

        thigh = f"{side}UpLeg"
        shin = f"{side}Leg"
        foot = f"{side}Foot"
        toe = f"{side}ToeBase"
        d_th_target = _blended_dir(thigh, blend_amp)
        d_sh_target = _blended_dir(shin, blend_amp)

        r_th = rest_dirs[thigh].rotation_difference(d_th_target).to_matrix()
        d_sh_after_th = (r_th @ rest_dirs[shin]).normalized()
        r_sh = d_sh_after_th.rotation_difference(d_sh_target).to_matrix() @ r_th

        # 精确控制鞋底绝对世界俯仰角（绕开 readyplayer_me 脚骨 -34.5° 静态斜角导致的鞋尖上翘）：
        # R_accum = Identity 即严格水平平放（0°）；支撑相全程平贴路面，仅在前后大步端做极柔和自然滚转
        if is_idle:
            sole_pitch_deg = 0.0
        else:
            # 估算该脚相对骨盆的前后投影（y < 0 在前迈出，y > 0 在后蹬离）
            foot_rel_y = d_th_target.y * 0.46 + d_sh_target.y * 0.44
            if foot_rel_y < -0.20:
                # 脚跟着地瞬间微翘脚尖（至多 -6°），落地即回平 0°
                sole_pitch_deg = max(-6.0, (foot_rel_y + 0.20) * 28.0)
            elif foot_rel_y > 0.18:
                # 后脚蹬离瞬间轻微提跟（至多 +10°），同时脚趾骨反向保持 0° 平贴路面
                sole_pitch_deg = min(10.0, (foot_rel_y - 0.18) * 38.0)
            else:
                sole_pitch_deg = 0.0

        r_ft = Euler((math.radians(sole_pitch_deg), 0.0, p_yaw * 0.35), "XYZ").to_matrix()
        r_toe = Euler((0.0, 0.0, p_yaw * 0.35), "XYZ").to_matrix()

        accum[thigh] = r_th
        accum[shin] = r_sh
        accum[foot] = r_ft
        accum[toe] = r_toe

    sway_scale = (0.042 if is_female else 0.028) * blend_amp
    sway_x = max(-0.032, min(0.032, src_frame["swayNorm"] * sway_scale))
    return accum, Vector((sway_x, 0.0, 0.0))


def _make_phone_accum_world(
    rest_dirs: dict[str, Vector],
    is_female: bool,
    phase: float,
) -> tuple[dict[str, Matrix], Vector]:
    """用直接世界向量对齐生成自然低头看手机待机态（双臂贴身，零外张）"""
    breath = math.sin(phase)
    thumb = math.sin(phase * 2.0)

    r_hips = _rot_xyz(0.0, (1.8 if is_female else 0.8) * breath, 1.5)
    r_sp = _rot_xyz(2.5 + 0.6 * breath, 0.0, -1.0)
    r_sp1 = _rot_xyz(5.5 + 0.8 * breath, 0.0, -1.5)
    r_sp2 = _rot_xyz(7.5, 0.0, 0.0)
    r_neck = _rot_xyz(17.5 + 1.0 * breath, 0.0, -2.0)
    r_head = _rot_xyz(27.0 + 1.0 * thumb, 1.0 * breath, -3.0)

    # 左臂自然垂于身侧微屈，右臂贴身前收托屏于胸前
    d_la = Vector((0.09, -0.06, -0.994)).normalized()
    d_lf = Vector((-0.18 if is_female else 0.02, -0.48 if is_female else -0.22, -0.86 if is_female else -0.975)).normalized()
    d_ra = Vector((-0.10, -0.34 - 0.02 * breath, -0.935)).normalized()
    d_rf = Vector((0.36, -0.84 + 0.02 * thumb, 0.40)).normalized()

    r_la = rest_dirs["LeftArm"].rotation_difference(d_la).to_matrix()
    r_lf = (r_la @ rest_dirs["LeftForeArm"]).normalized().rotation_difference(d_lf).to_matrix() @ r_la

    r_ra = rest_dirs["RightArm"].rotation_difference(d_ra).to_matrix()
    r_rf = (r_ra @ rest_dirs["RightForeArm"]).normalized().rotation_difference(d_rf).to_matrix() @ r_ra
    r_rh = _rot_xyz(-10.0 + 3.0 * thumb, -55.0, -20.0) @ r_rf

    accum: dict[str, Matrix] = {
        "Hips": r_hips,
        "Spine": r_sp,
        "Spine1": r_sp1,
        "Spine2": r_sp2,
        "Neck": r_neck,
        "Head": r_head,
        "LeftShoulder": r_sp2,
        "RightShoulder": r_sp2,
        "LeftArm": r_la,
        "LeftForeArm": r_lf,
        "LeftHand": r_lf,
        "RightArm": r_ra,
        "RightForeArm": r_rf,
        "RightHand": r_rh,
    }

    # 双腿自然微站稳，双脚严格 0° 水平平贴路面
    for side, sx in (("Left", 1.0), ("Right", -1.0)):
        d_th = Vector((sx * (0.015 if is_female else 0.045), -0.02 * sx, -0.998)).normalized()
        d_sh = Vector((sx * 0.01, 0.04, -0.999)).normalized()
        r_th = rest_dirs[f"{side}UpLeg"].rotation_difference(d_th).to_matrix()
        r_sh = (r_th @ rest_dirs[f"{side}Leg"]).normalized().rotation_difference(d_sh).to_matrix() @ r_th
        r_flat = Matrix.Identity(3)
        accum[f"{side}UpLeg"] = r_th
        accum[f"{side}Leg"] = r_sh
        accum[f"{side}Foot"] = r_flat
        accum[f"{side}ToeBase"] = r_flat

    return accum, Vector((0.008 * breath, 0.0, 0.0))


def _ground_pose_feet(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    rest_hips: Matrix,
    arm_scale: float,
    merged_mesh: bpy.types.Object,
    base_hips_offset: Vector,
) -> float:
    """精确评估变形后最低鞋底世界 Z 并补偿骨盆高度，同时返回左右脚前后最大跨距"""
    sc.view_layers[0].update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    eval_obj = merged_mesh.evaluated_get(depsgraph)
    eval_mesh = eval_obj.to_mesh()
    mw = eval_obj.matrix_world
    min_z = min((mw @ v.co).z for v in eval_mesh.vertices)
    eval_obj.to_mesh_clear()

    pb_hips = arm_obj.pose.bones["Hips"]
    corrected_offset = base_hips_offset + Vector((0.0, 0.0, -min_z))
    pb_hips.location = rest_hips.transposed() @ (corrected_offset / max(1e-4, arm_scale))
    sc.view_layers[0].update()

    # 测量左右脚踝在前后方向（Y）的瞬时张开距离，用于核算步长防滑步
    lf = arm_obj.matrix_world @ arm_obj.pose.bones["LeftFoot"].head
    rf = arm_obj.matrix_world @ arm_obj.pose.bones["RightFoot"].head
    return abs(lf.y - rf.y)


def _bake_mocap_clip_to_nla(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    rest_rot_map: dict[str, Matrix],
    rest_dirs: dict[str, Vector],
    bone_order: list[str],
    arm_scale: float,
    merged_mesh: bpy.types.Object,
    clip_name: str,
    target_frames: int,
    src_seq: dict | None,
    is_female: bool,
    blend_amp: float,
    is_idle: bool,
    is_phone: bool = False,
    step: int = 1,
) -> float:
    """将动捕序列或看手机动作重采样并烘焙为无缝闭环 NLA 轨道，返回估算单周期步长（米）"""
    action = bpy.data.actions.new(name=clip_name)
    if arm_obj.animation_data is None:
        arm_obj.animation_data_create()
    arm_obj.animation_data.action = action

    key_frames = list(range(0, target_frames, step))
    if key_frames[-1] != target_frames:
        key_frames.append(target_frames)

    keyed_bones = [b for b in bone_order if b in arm_obj.pose.bones]
    max_foot_span = 0.0

    for f in key_frames:
        u = (f % target_frames) / target_frames
        if is_phone:
            accum, hips_off = _make_phone_accum_world(rest_dirs, is_female, u * math.tau)
        else:
            assert src_seq is not None
            n_src = src_seq["frameCount"]
            # 使用环形插值对动捕帧重采样，确保首尾零跳变无缝衔接
            sf = u * (n_src - 1)
            i0 = int(math.floor(sf)) % (n_src - 1)
            i1 = (i0 + 1) % (n_src - 1)
            frac = sf - math.floor(sf)
            fr0 = src_seq["frames"][i0]
            fr1 = src_seq["frames"][i1]
            interp_dirs = {}
            for k in fr0["dirs"]:
                interp_dirs[k] = fr0["dirs"][k].lerp(fr1["dirs"][k], frac).normalized()
            interp_frame = {
                "dirs": interp_dirs,
                "pelvisYaw": fr0["pelvisYaw"] * (1.0 - frac) + fr1["pelvisYaw"] * frac,
                "pelvisRoll": fr0["pelvisRoll"] * (1.0 - frac) + fr1["pelvisRoll"] * frac,
                "chestYaw": fr0["chestYaw"] * (1.0 - frac) + fr1["chestYaw"] * frac,
                "swayNorm": fr0["swayNorm"] * (1.0 - frac) + fr1["swayNorm"] * frac,
            }
            accum, hips_off = _retarget_frame_to_accum_world(
                rest_dirs, interp_frame, is_female, blend_amp, is_idle
            )

        _apply_world_pose(arm_obj, rest_rot_map, bone_order, accum, hips_off, arm_scale)
        span_y = _ground_pose_feet(
            sc, arm_obj, rest_rot_map["Hips"], arm_scale, merged_mesh, hips_off
        )
        if span_y > max_foot_span:
            max_foot_span = span_y

        for bname in keyed_bones:
            pb = arm_obj.pose.bones[bname]
            pb.keyframe_insert(data_path="rotation_quaternion", frame=f)
            if bname == "Hips":
                pb.keyframe_insert(data_path="location", frame=f)

    track = arm_obj.animation_data.nla_tracks.new()
    track.name = clip_name
    strip = track.strips.new(name=clip_name, start=0, action=action)
    strip.frame_end = target_frames
    arm_obj.animation_data.action = None
    # 一个完整左右双步循环的前进距离 ≈ 2.0 * 最大双脚张开跨距
    return round(max_foot_span * 2.0, 3)


def _export_far_lod_human_parts(
    sc_src: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    source_mesh: bpy.types.Object,
    rest_rot_map: dict[str, Matrix],
    rest_dirs: dict[str, Vector],
    bone_order: list[str],
    arm_scale: float,
    out_glb: Path,
) -> dict:
    """
    先通过真实骨架平滑蒙皮摆出双臂自然垂落的现代站姿并求值网格，再按部位切分减面导出
    中远景 6 分体合批部件（npc_far_parts_raw.glb），彻底消除 A-Pose 腋下尖刺与火柴人圆球头：
      - Far_Torso（外套本体，纯白底色供 InstancedMesh 染都市外套色）
      - Far_Head（雕塑头部 + 发丝，烘焙暖肤色面部与深咖黑发冠 COLOR_0 顶点色）
      - Far_ArmL / Far_ArmR（自然下垂西装衣袖 + 肤色手掌，原点归心至肩关节）
      - Far_LegL / Far_LegR（真实西裤 + 暗灰皮鞋轮廓，原点归心至髋关节）
    """
    # 用骨架蒙皮平滑摆出自然下垂站姿（消除 A-Pose 外张且肩腋变形丝滑零尖刺）
    neutral_src_frame = {
        "dirs": {},
        "pelvisYaw": 0.0,
        "pelvisRoll": 0.0,
        "chestYaw": 0.0,
        "swayNorm": 0.0,
    }
    accum, hips_off = _retarget_frame_to_accum_world(
        rest_dirs, neutral_src_frame, is_female=False, blend_amp=0.0, is_idle=True
    )
    _apply_world_pose(arm_obj, rest_rot_map, bone_order, accum, hips_off, arm_scale)
    sc_src.view_layers[0].update()

    # 提取经平滑蒙皮变形后的世界坐标顶点与左右肩/髋实时关节中心
    depsgraph = bpy.context.evaluated_depsgraph_get()
    eval_obj = source_mesh.evaluated_get(depsgraph)
    eval_mesh = eval_obj.to_mesh()
    mw = eval_obj.matrix_world

    # 获取当前实际世界坐标（已缩放至 ~1.78m），再统一归一化至 1.72m 标准身高
    world_pts = [mw @ v.co for v in eval_mesh.vertices]
    min_z = min(p.z for p in world_pts)
    max_z = max(p.z for p in world_pts)
    norm_s = 1.72 / max(0.5, max_z - min_z)

    def _to_norm(wp: Vector) -> Vector:
        return Vector((wp.x * norm_s, wp.y * norm_s, (wp.z - min_z) * norm_s))

    norm_pts = [_to_norm(p) for p in world_pts]

    amw = arm_obj.matrix_world
    l_sh_piv = _to_norm(amw @ arm_obj.pose.bones["LeftArm"].head)
    r_sh_piv = _to_norm(amw @ arm_obj.pose.bones["RightArm"].head)
    l_hip_piv = _to_norm(amw @ arm_obj.pose.bones["LeftUpLeg"].head)
    r_hip_piv = _to_norm(amw @ arm_obj.pose.bones["RightUpLeg"].head)

    pivots = {
        "Far_Torso": Vector((0.0, 0.0, 0.0)),
        "Far_Head": Vector((0.0, 0.0, 0.0)),
        "Far_ArmL": Vector((l_sh_piv.x, l_sh_piv.y, l_sh_piv.z)),
        "Far_ArmR": Vector((r_sh_piv.x, r_sh_piv.y, r_sh_piv.z)),
        "Far_LegL": Vector((l_hip_piv.x, l_hip_piv.y, l_hip_piv.z)),
        "Far_LegR": Vector((r_hip_piv.x, r_hip_piv.y, r_hip_piv.z)),
    }

    vg_names = {g.index: g.name for g in source_mesh.vertex_groups}
    mat_names = [m.name if m else "" for m in source_mesh.data.materials]

    vert_bone: list[str] = []
    for v in source_mesh.data.vertices:
        best_b = "Spine"
        best_w = -1.0
        for g in v.groups:
            if g.weight > best_w:
                best_w = g.weight
                best_b = vg_names.get(g.group, "Spine")
        vert_bone.append(best_b)

    part_faces: dict[str, list[tuple[list[int], str]]] = {k: [] for k in pivots}
    for poly in eval_mesh.polygons:
        bcounts: dict[str, int] = {}
        for vi in poly.vertices:
            bn = vert_bone[vi]
            bcounts[bn] = bcounts.get(bn, 0) + 1
        dom = max(bcounts.items(), key=lambda kv: kv[1])[0]
        mname = mat_names[poly.material_index] if poly.material_index < len(mat_names) else ""
        vids = list(poly.vertices)

        if dom in ("Head", "Neck") or "Hair" in mname or "Eye" in mname or "Wolf3D_Skin" in mname:
            part_faces["Far_Head"].append((vids, mname))
        elif dom in ("LeftArm", "LeftForeArm", "LeftHand"):
            part_faces["Far_ArmL"].append((vids, mname))
        elif dom in ("RightArm", "RightForeArm", "RightHand"):
            part_faces["Far_ArmR"].append((vids, mname))
        elif dom in ("LeftUpLeg", "LeftLeg", "LeftFoot", "LeftToeBase"):
            part_faces["Far_LegL"].append((vids, mname))
        elif dom in ("RightUpLeg", "RightLeg", "RightFoot", "RightToeBase"):
            part_faces["Far_LegR"].append((vids, mname))
        else:
            part_faces["Far_Torso"].append((vids, mname))

    eval_obj.to_mesh_clear()

    # 复原源骨架姿态以免影响后续正式动画烘焙
    for pb in arm_obj.pose.bones:
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pb.location = (0.0, 0.0, 0.0)
    sc_src.view_layers[0].update()

    sc = bpy.data.scenes.new("ModernNPC_FarParts")
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        win.scene = sc

    for stale in ("Far_Torso", "Far_Head", "Far_ArmL", "Far_ArmR", "Far_LegL", "Far_LegR"):
        old_o = bpy.data.objects.get(stale)
        if old_o is not None:
            bpy.data.objects.remove(old_o, do_unlink=True)
        old_m = bpy.data.meshes.get(stale)
        if old_m is not None:
            bpy.data.meshes.remove(old_m, do_unlink=True)

    # 在材质节点树中显式连接顶点色属性至 Base Color，确保 glTF 导出器完整写出 COLOR_0
    mat_far = _make_pbr_mat("Mat_NPC_Far_Base", (1.0, 1.0, 1.0, 1.0), 0.84, 0.02)
    bsdf_far = next(n for n in mat_far.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    vc_node = mat_far.node_tree.nodes.new("ShaderNodeVertexColor")
    vc_node.layer_name = "Color"
    mat_far.node_tree.links.new(vc_node.outputs["Color"], bsdf_far.inputs["Base Color"])
    created_stats: dict[str, int] = {}

    for pname, flist in part_faces.items():
        if not flist:
            continue
        pmesh = bpy.data.meshes.new(pname)
        pobj = bpy.data.objects.new(pname, pmesh)
        sc.collection.objects.link(pobj)

        bm = bmesh.new()
        vmap: dict[int, bmesh.types.BMVert] = {}
        piv = pivots[pname]
        face_mnames: list[str] = []

        for vids, mname in flist:
            fverts = []
            for vi in vids:
                if vi not in vmap:
                    vmap[vi] = bm.verts.new(norm_pts[vi] - piv)
                fverts.append(vmap[vi])
            try:
                f = bm.faces.new(fverts)
                f.smooth = True
                face_mnames.append(mname)
            except ValueError:
                pass

        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.to_mesh(pmesh)
        bm.free()

        # 显式写入并激活标准 glTF COLOR_0 顶点色属性（先涂色再轻度减面以严格保留分区颜色）
        col_attr = pmesh.color_attributes.new(name="Color", type="BYTE_COLOR", domain="CORNER")
        pmesh.color_attributes.active_color = col_attr
        pmesh.color_attributes.active_color_index = 0
        pmesh.color_attributes.render_color_index = 0

        for f_idx, poly in enumerate(pmesh.polygons):
            mname = face_mnames[f_idx] if f_idx < len(face_mnames) else ""
            if pname == "Far_Head":
                if "Hair" in mname:
                    col = (0.07, 0.06, 0.06, 1.0)
                elif "Eye" in mname:
                    col = (0.14, 0.14, 0.16, 1.0)
                else:
                    col = (0.84, 0.64, 0.54, 1.0)
            elif pname == "Far_Torso":
                col = (0.95, 0.95, 0.95, 1.0) if "InnerShirt" in mname else (1.0, 1.0, 1.0, 1.0)
            elif pname in ("Far_ArmL", "Far_ArmR"):
                col = (0.82, 0.62, 0.52, 1.0) if "SkinBody" in mname else (1.0, 1.0, 1.0, 1.0)
            elif pname in ("Far_LegL", "Far_LegR"):
                col = (0.24, 0.25, 0.28, 1.0) if "Shoes" in mname else (1.0, 1.0, 1.0, 1.0)
            else:
                col = (1.0, 1.0, 1.0, 1.0)
            for loop_idx in poly.loop_indices:
                col_attr.data[loop_idx].color = col

        # 轻度保色减面，总面数控制在 ~1,100 面左右
        dec = pobj.modifiers.new(name="FarDec", type="DECIMATE")
        dec.decimate_type = "COLLAPSE"
        dec.ratio = 0.28
        dec.use_collapse_triangulate = True
        with bpy.context.temp_override(**_build_override_kwargs(sc, pobj)):
            bpy.ops.object.modifier_apply(modifier=dec.name)

        pmesh.materials.append(mat_far)
        created_stats[pname] = len(pmesh.polygons)

    out_glb.parent.mkdir(parents=True, exist_ok=True)
    with bpy.context.temp_override(**_build_override_kwargs(sc)):
        bpy.ops.export_scene.gltf(
            filepath=str(out_glb),
            export_format="GLB",
            use_active_scene=True,
            export_yup=True,
            export_apply=True,
            export_animations=False,
            export_skins=False,
            export_materials="EXPORT",
            export_cameras=False,
            export_lights=False,
        )

    for o in list(sc.objects):
        bpy.data.objects.remove(o, do_unlink=True)
    bpy.data.scenes.remove(sc)
    return {
        "rawGlb": str(out_glb),
        "rawGlbKb": round(out_glb.stat().st_size / 1024, 1),
        "partsPolys": created_stats,
        "pivotsBlender": {k: [round(c, 3) for c in v] for k, v in pivots.items()},
    }


def _build_one_character(
    is_female: bool,
    out_glb: Path,
    walk_seq: dict,
    idle_seq: dict,
    also_export_far_parts: bool = False,
) -> tuple[bpy.types.Scene, dict, dict | None]:
    tag = "Female" if is_female else "Male"
    sc = bpy.data.scenes.new(f"ModernNPC_{tag}")
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        win.scene = sc

    with bpy.context.temp_override(**_build_override_kwargs(sc)):
        bpy.ops.import_scene.gltf(filepath=str(SOURCE_GLB))

    arm_obj = next((o for o in sc.objects if o.type == "ARMATURE"), None)
    if arm_obj is None:
        raise RuntimeError(f"{SOURCE_GLB} 未包含骨架对象")

    for obj in list(sc.objects):
        if obj.type == "MESH" and any(k in obj.name for k in ("Headwear", "Beard", "Teeth")):
            bpy.data.objects.remove(obj, do_unlink=True)
            continue
        if obj.type == "MESH" and obj.data.shape_keys is not None:
            obj.shape_key_clear()

    head_obj = next((o for o in sc.objects if o.type == "MESH" and "Wolf3D_Head" in o.name), None)
    top_obj = next((o for o in sc.objects if o.type == "MESH" and "Outfit_Top" in o.name), None)
    bot_obj = next((o for o in sc.objects if o.type == "MESH" and "Outfit_Bottom" in o.name), None)
    foot_obj = next((o for o in sc.objects if o.type == "MESH" and "Outfit_Footwear" in o.name), None)
    body_obj = next((o for o in sc.objects if o.type == "MESH" and "Wolf3D_Body" in o.name), None)
    if not all((head_obj, top_obj, bot_obj, foot_obj, body_obj)):
        raise RuntimeError("readyplayer_me.glb 关键人体组件不完整")

    if is_female:
        for obj in sc.objects:
            if obj.type == "MESH":
                for v in obj.data.vertices:
                    v.co = _feminize_point(v.co)
                obj.data.update()
        sc.view_layers[0].update()

    mat_jacket = _make_pbr_mat("Mat_NPC_Jacket", (0.94, 0.94, 0.94, 1.0), 0.84, 0.02, preserve_uv=True)
    mat_inner = _make_pbr_mat(
        "Mat_NPC_InnerShirt",
        (0.92, 0.91, 0.89, 1.0) if is_female else (0.88, 0.89, 0.91, 1.0),
        0.82,
        0.01,
    )
    mat_pants = _make_pbr_mat("Mat_NPC_Pants", (0.90, 0.90, 0.92, 1.0), 0.87, 0.02, preserve_uv=True)
    mat_shoes = _make_pbr_mat(
        "Mat_NPC_Shoes",
        (0.14, 0.14, 0.16, 1.0) if is_female else (0.11, 0.12, 0.14, 1.0),
        0.68,
        0.02,
    )
    mat_hair = _make_pbr_mat(
        "Mat_NPC_Hair",
        (0.068, 0.048, 0.038, 1.0) if is_female else (0.045, 0.042, 0.045, 1.0),
        0.78,
        0.0,
    )
    mat_skin_body = _make_pbr_mat(
        "Mat_NPC_SkinBody",
        (0.79, 0.59, 0.51, 1.0) if is_female else (0.725, 0.514, 0.467, 1.0),
        0.64,
        0.01,
    )

    _tailor_outfit_top(top_obj, is_female, mat_jacket, mat_inner)

    for obj, mat in (
        (bot_obj, mat_pants),
        (foot_obj, mat_shoes),
        (body_obj, mat_skin_body),
    ):
        obj.data.materials.clear()
        obj.data.materials.append(mat)
        for p in obj.data.polygons:
            p.use_smooth = True

    if head_obj.data.materials:
        _compress_material_images(
            head_obj.data.materials[0],
            max_size=512,
            brighten=1.08 if is_female else 1.0,
        )

    hair_obj = _create_modern_hair(sc, arm_obj, head_obj, is_female, mat_hair)

    _decimate_skinned_mesh(sc, head_obj, 0.24)
    _decimate_skinned_mesh(sc, top_obj, 0.36)
    _decimate_skinned_mesh(sc, bot_obj, 0.30)
    _decimate_skinned_mesh(sc, foot_obj, 0.34)
    _decimate_skinned_mesh(sc, body_obj, 0.28)

    all_meshes = [o for o in sc.objects if o.type == "MESH"]
    hair_polys = len(hair_obj.data.polygons)
    _bake_relaxed_hands_and_prune_bones(sc, arm_obj, all_meshes)
    merged_mesh = _join_skinned_meshes(sc, arm_obj, all_meshes, f"Vis_NPC_{tag}")

    sc.view_layers[0].update()
    raw_min_z = min((merged_mesh.matrix_world @ v.co).z for v in merged_mesh.data.vertices)
    raw_max_z = max((merged_mesh.matrix_world @ v.co).z for v in merged_mesh.data.vertices)
    target_h = 1.66 if is_female else 1.78
    arm_scale = target_h / max(0.5, raw_max_z - raw_min_z)

    arm_obj.scale = (arm_scale, arm_scale, arm_scale)
    arm_obj.location = (0.0, 0.0, -raw_min_z * arm_scale)
    sc.view_layers[0].update()

    bone_order: list[str] = []

    def _dfs(b: bpy.types.Bone) -> None:
        bone_order.append(b.name)
        for ch in b.children:
            _dfs(ch)

    for b in arm_obj.data.bones:
        if b.parent is None:
            _dfs(b)

    rest_rot_map = {
        b.name: b.matrix_local.to_3x3().normalized()
        for b in arm_obj.data.bones
    }
    rest_dirs = {
        b.name: (b.tail_local - b.head_local).normalized()
        for b in arm_obj.data.bones
    }

    far_info = None
    if also_export_far_parts:
        far_info = _export_far_lod_human_parts(
            sc,
            arm_obj,
            merged_mesh,
            rest_rot_map,
            rest_dirs,
            bone_order,
            arm_scale,
            FAR_PARTS_RAW_GLB,
        )
        if win is not None:
            win.scene = sc

    sc.render.fps = 24
    clips_spec = (
        [
            ("Idle", 48, idle_seq, 0.72, True, False, 3),
            ("Walk_Casual", 26, walk_seq, 0.96, False, False, 1),
            ("Walk_Stroll", 34, walk_seq, 0.74, False, False, 1),
            ("Idle_Phone", 64, None, 1.0, True, True, 4),
        ]
        if is_female
        else [
            ("Idle", 48, idle_seq, 0.75, True, False, 3),
            ("Walk_Brisk", 26, walk_seq, 0.96, False, False, 1),
            ("Walk_Relaxed", 34, walk_seq, 0.74, False, False, 1),
            ("Idle_Phone", 64, None, 1.0, True, True, 4),
        ]
    )

    strides: dict[str, float] = {}
    for clip_name, frames, seq, amp, is_idle, is_phone, step in clips_spec:
        stride_m = _bake_mocap_clip_to_nla(
            sc,
            arm_obj,
            rest_rot_map,
            rest_dirs,
            bone_order,
            arm_scale,
            merged_mesh,
            clip_name,
            frames,
            seq,
            is_female,
            amp,
            is_idle,
            is_phone=is_phone,
            step=step,
        )
        if not is_idle:
            strides[clip_name] = stride_m

    if arm_obj.animation_data:
        arm_obj.animation_data.action = None
        for tr in arm_obj.animation_data.nla_tracks:
            tr.mute = False
            tr.is_solo = False

    arm_obj.name = f"Armature_NPC_{tag}"
    out_glb.parent.mkdir(parents=True, exist_ok=True)
    with bpy.context.temp_override(**_build_override_kwargs(sc, arm_obj)):
        bpy.ops.export_scene.gltf(
            filepath=str(out_glb),
            export_format="GLB",
            use_active_scene=True,
            export_yup=True,
            export_apply=False,
            export_animations=True,
            export_animation_mode="NLA_TRACKS",
            export_skins=True,
            export_materials="EXPORT",
            export_cameras=False,
            export_lights=False,
        )

    raw_bytes = out_glb.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    info = {
        "gender": tag.lower(),
        "rawGlb": str(out_glb),
        "rawGlbKb": round(out_glb.stat().st_size / 1024, 1),
        "heightM": round(target_h, 3),
        "bones": len(arm_obj.data.bones),
        "skins": len(gltf_doc.get("skins", [])),
        "totalPolys": len(merged_mesh.data.polygons),
        "hairPolys": hair_polys,
        "stridesM": strides,
        "clips": [a.get("name") for a in gltf_doc.get("animations", [])],
    }
    return sc, info, far_info


def _render_mocap_contact_sheet(preview_path: Path) -> None:
    """渲染 4 帧真实行走相位对比图 + 同源远景人体模型对比（3/4 侧面全景验证步态与零火柴人）"""
    sc = bpy.data.scenes.new("VerifyMocapWalks")
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        win.scene = sc

    # 展示男快步（脚跟着地/迈过）、女优雅步（脚跟着地/迈过）、男女看手机 + 最右侧同源远景低模组装校验
    specs = [
        (MALE_RAW_GLB, -2.0, 0.0, math.radians(-50), "Walk_Brisk", 6, (0.20, 0.30, 0.44, 1.0)),
        (MALE_RAW_GLB, -1.0, 0.0, math.radians(-50), "Walk_Brisk", 13, (0.26, 0.32, 0.28, 1.0)),
        (FEMALE_RAW_GLB, 0.0, 0.0, math.radians(-50), "Walk_Casual", 7, (0.76, 0.65, 0.56, 1.0)),
        (FEMALE_RAW_GLB, 1.0, 0.0, math.radians(-50), "Walk_Casual", 14, (0.58, 0.34, 0.39, 1.0)),
        (MALE_RAW_GLB, 2.0, 0.0, math.radians(-20), "Idle_Phone", 16, (0.22, 0.26, 0.32, 1.0)),
    ]

    for glb_path, px, py, yaw, clip_name, target_f, j_col in specs:
        before = set(sc.objects)
        with bpy.context.temp_override(**_build_override_kwargs(sc)):
            bpy.ops.import_scene.gltf(filepath=str(glb_path))
        new_objs = [o for o in sc.objects if o not in before]
        arm = next((o for o in new_objs if o.type == "ARMATURE"), None)
        if arm is None:
            continue
        arm.location = (px, py, 0.0)
        arm.rotation_euler = (0.0, 0.0, yaw)
        if arm.animation_data:
            arm.animation_data.action = None
            for tr in arm.animation_data.nla_tracks:
                if tr.name == clip_name and tr.strips:
                    # 偏移 strip 使所有角色在同一全局帧展示各自指定相位
                    tr.mute = False
                    tr.strips[0].frame_start = 10 - target_f
                    tr.strips[0].frame_end = 10 - target_f + 60
                else:
                    tr.mute = True
        for obj in new_objs:
            if obj.type != "MESH":
                continue
            for idx, mat in enumerate(obj.data.materials):
                if not mat:
                    continue
                if mat.name.startswith("Mat_NPC_Jacket"):
                    m_copy = mat.copy()
                    for link in list(m_copy.node_tree.links):
                        if link.to_socket.name == "Base Color":
                            m_copy.node_tree.links.remove(link)
                    bsdf = next((n for n in m_copy.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
                    if bsdf:
                        bsdf.inputs["Base Color"].default_value = j_col
                    obj.data.materials[idx] = m_copy
                elif mat.name.startswith("Mat_NPC_Pants"):
                    m_copy = mat.copy()
                    for link in list(m_copy.node_tree.links):
                        if link.to_socket.name == "Base Color":
                            m_copy.node_tree.links.remove(link)
                    bsdf = next((n for n in m_copy.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
                    if bsdf:
                        bsdf.inputs["Base Color"].default_value = (0.14, 0.17, 0.22, 1.0)
                    obj.data.materials[idx] = m_copy

    bpy.ops.mesh.primitive_plane_add(size=12.0, location=(0.0, 0.0, 0.0))
    ground = bpy.context.active_object
    ground.data.materials.append(_make_pbr_mat("Mat_Studio_Ground", (0.24, 0.26, 0.30, 1.0), 0.88))

    world = bpy.data.worlds.new("VerifyMocapWorld")
    world.use_nodes = True
    bg = next((n for n in world.node_tree.nodes if n.type == "BACKGROUND"), None)
    if bg:
        bg.inputs[0].default_value = (0.32, 0.36, 0.42, 1.0)
        bg.inputs[1].default_value = 1.25
    sc.world = world

    sun_d = bpy.data.lights.new("VerifySun", "SUN")
    sun_d.energy = 3.5
    sun_o = bpy.data.objects.new("VerifySun", sun_d)
    sun_o.rotation_euler = (math.radians(52), math.radians(-18), math.radians(28))
    sc.collection.objects.link(sun_o)

    cam_d = bpy.data.cameras.new("VerifyCam")
    cam_d.lens = 50
    cam_o = bpy.data.objects.new("VerifyCam", cam_d)
    cam_o.location = (0.0, -5.6, 1.08)
    cam_o.rotation_euler = (Vector((0.0, 0.0, 0.90)) - cam_o.location).to_track_quat("-Z", "Y").to_euler()
    sc.collection.objects.link(cam_o)
    sc.camera = cam_o

    sc.frame_set(10)
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x = 1280
    sc.render.resolution_y = 600
    sc.render.filepath = str(preview_path)
    with bpy.context.temp_override(**_build_override_kwargs(sc)):
        bpy.ops.render.render(write_still=True)

    for obj in list(sc.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    bpy.data.scenes.remove(sc)


def build_all_modern_npcs(preview_path: str | None = None) -> dict:
    for req in (SOURCE_GLB, MALE_MOCAP_GLB, FEMALE_MOCAP_GLB):
        if not req.exists():
            raise FileNotFoundError(f"缺少必备源资产: {req}")

    for sc_name in (
        "ModernNPC_Male",
        "ModernNPC_Female",
        "ModernNPC_FarParts",
        "VerifyMocapWalks",
    ):
        old_sc = bpy.data.scenes.get(sc_name)
        if old_sc is not None:
            for o in list(old_sc.objects):
                bpy.data.objects.remove(o, do_unlink=True)
            bpy.data.scenes.remove(old_sc)

    male_walk_seq = _extract_mocap_sequence(MALE_MOCAP_GLB, "Walk", flip_z_180=True)
    male_idle_seq = _extract_mocap_sequence(MALE_MOCAP_GLB, "Idle", flip_z_180=True, max_frames=48)
    fem_walk_seq = _extract_mocap_sequence(FEMALE_MOCAP_GLB, "Walking", flip_z_180=False)
    fem_idle_seq = _extract_mocap_sequence(FEMALE_MOCAP_GLB, "Idle", flip_z_180=False, max_frames=48)

    male_sc, male_info, far_info = _build_one_character(
        False,
        MALE_RAW_GLB,
        male_walk_seq,
        male_idle_seq,
        also_export_far_parts=True,
    )
    for o in list(male_sc.objects):
        bpy.data.objects.remove(o, do_unlink=True)
    bpy.data.scenes.remove(male_sc)

    fem_sc, fem_info, _ = _build_one_character(
        True,
        FEMALE_RAW_GLB,
        fem_walk_seq,
        fem_idle_seq,
        also_export_far_parts=False,
    )
    for o in list(fem_sc.objects):
        bpy.data.objects.remove(o, do_unlink=True)
    bpy.data.scenes.remove(fem_sc)

    preview_out = None
    if preview_path:
        p = Path(preview_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        _render_mocap_contact_sheet(p)
        preview_out = str(p)

    return {
        "male": male_info,
        "female": fem_info,
        "farParts": far_info,
        "preview": preview_out,
    }


if __name__ == "__main__":
    summary = build_all_modern_npcs()
    print("[modern-npcs] Done:", json.dumps(summary, ensure_ascii=False))
