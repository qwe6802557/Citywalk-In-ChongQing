"""远景 6 分体合批人体部件切分导出与动捕步态校验渲染器"""

import math
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector

from npc_mesh_and_hair import build_override_kwargs, make_pbr_mat
from npc_mocap_retarget import apply_world_pose, retarget_frame_to_accum_world


def export_far_lod_human_parts(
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
    通过真实骨架平滑蒙皮摆出双臂自然垂落的现代站姿，按部位切分并烘焙肤色/发冠/鞋履顶点色后
    导出中远景 6 分体合批部件（npc_far_parts_raw.glb）
    """
    neutral_src_frame = {
        "dirs": {},
        "pelvisYaw": 0.0,
        "pelvisRoll": 0.0,
        "chestYaw": 0.0,
        "swayNorm": 0.0,
    }
    accum, hips_off = retarget_frame_to_accum_world(
        rest_dirs, neutral_src_frame, is_female=False, blend_amp=0.0, is_idle=True
    )
    apply_world_pose(arm_obj, rest_rot_map, bone_order, accum, hips_off, arm_scale)
    sc_src.view_layers[0].update()

    depsgraph = bpy.context.evaluated_depsgraph_get()
    eval_obj = source_mesh.evaluated_get(depsgraph)
    eval_mesh = eval_obj.to_mesh()
    mw = eval_obj.matrix_world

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

    mat_far = make_pbr_mat("Mat_NPC_Far_Base", (1.0, 1.0, 1.0, 1.0), 0.84, 0.02)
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

        dec = pobj.modifiers.new(name="FarDec", type="DECIMATE")
        dec.decimate_type = "COLLAPSE"
        dec.ratio = 0.28
        dec.use_collapse_triangulate = True
        with bpy.context.temp_override(**build_override_kwargs(sc, pobj)):
            bpy.ops.object.modifier_apply(modifier=dec.name)

        pmesh.materials.append(mat_far)
        created_stats[pname] = len(pmesh.polygons)

    out_glb.parent.mkdir(parents=True, exist_ok=True)
    with bpy.context.temp_override(**build_override_kwargs(sc)):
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


def render_mocap_contact_sheet(
    male_raw_glb: Path,
    female_raw_glb: Path,
    preview_path: Path,
) -> None:
    """渲染 5 帧真实行走与看手机相位对比图以核验步态与材质质感"""
    sc = bpy.data.scenes.new("VerifyMocapWalks")
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        win.scene = sc

    specs = [
        (male_raw_glb, -2.0, 0.0, math.radians(-50), "Walk_Brisk", 6, (0.20, 0.30, 0.44, 1.0)),
        (male_raw_glb, -1.0, 0.0, math.radians(-50), "Walk_Brisk", 13, (0.26, 0.32, 0.28, 1.0)),
        (female_raw_glb, 0.0, 0.0, math.radians(-50), "Walk_Casual", 7, (0.76, 0.65, 0.56, 1.0)),
        (female_raw_glb, 1.0, 0.0, math.radians(-50), "Walk_Casual", 14, (0.58, 0.34, 0.39, 1.0)),
        (male_raw_glb, 2.0, 0.0, math.radians(-20), "Idle_Phone", 16, (0.22, 0.26, 0.32, 1.0)),
    ]

    for glb_path, px, py, yaw, clip_name, target_f, j_col in specs:
        before = set(sc.objects)
        with bpy.context.temp_override(**build_override_kwargs(sc)):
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
    ground.data.materials.append(make_pbr_mat("Mat_Studio_Ground", (0.24, 0.26, 0.30, 1.0), 0.88))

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
    with bpy.context.temp_override(**build_override_kwargs(sc)):
        bpy.ops.render.render(write_still=True)

    for obj in list(sc.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    bpy.data.scenes.remove(sc)
