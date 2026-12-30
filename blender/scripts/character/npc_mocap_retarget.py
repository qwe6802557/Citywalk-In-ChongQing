"""Mixamo 人类动捕逐帧采样、22 骨核心裁剪、世界骨骼向量重定向与 NLA 无缝烘焙引擎"""

import math
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

from npc_mesh_and_hair import build_override_kwargs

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


def rot_xyz(rx_deg: float = 0.0, ry_deg: float = 0.0, rz_deg: float = 0.0) -> Matrix:
    return Euler(
        (math.radians(rx_deg), math.radians(ry_deg), math.radians(rz_deg)),
        "XYZ",
    ).to_matrix()


def apply_world_pose(
    arm_obj: bpy.types.Object,
    rest_rot_map: dict[str, Matrix],
    bone_order: list[str],
    accum_world_map: dict[str, Matrix],
    hips_world_offset: Vector,
    arm_scale: float,
) -> None:
    """将骨骼目标世界增量矩阵精确转换为 Blender pose bone 局部四元数"""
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


def bake_relaxed_hands_and_prune_bones(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    mesh_objs: list[bpy.types.Object],
) -> None:
    """先将自然微屈手指烘焙入静态手部网格，再将末梢骨权重归并删除以保留 22 根核心躯干四肢骨"""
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
                    cur_acc = rot_xyz(0.0, sign * deg, 0.0) @ cur_acc
                    accum[f"{side}Hand{finger}{seg}"] = cur_acc
            t1 = rot_xyz(-8.0, -sign * 9.0, 0.0)
            accum[f"{side}HandThumb1"] = t1
            accum[f"{side}HandThumb2"] = rot_xyz(-10.0, 0.0, 0.0) @ t1

        apply_world_pose(arm_obj, rest_map, b_order, accum, Vector((0.0, 0.0, 0.0)), 1.0)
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

    with bpy.context.temp_override(**build_override_kwargs(sc, arm_obj)):
        bpy.ops.object.mode_set(mode="EDIT")
        for eb in list(arm_obj.data.edit_bones):
            if eb.name not in CORE_BONES:
                arm_obj.data.edit_bones.remove(eb)
        bpy.ops.object.mode_set(mode="OBJECT")


def extract_mocap_sequence(
    glb_path: Path,
    track_keyword: str,
    flip_z_180: bool,
    max_frames: int | None = None,
) -> dict:
    """从 Mixamo 动捕 GLB 采样逐帧世界骨骼方向向量（统一转换至朝向 -Y 坐标系）与骨盆摆动数据"""
    sc = bpy.data.scenes.new(f"MocapSrc_{glb_path.stem}_{track_keyword}")
    win = bpy.context.window or (
        bpy.context.window_manager.windows[0]
        if bpy.context.window_manager.windows
        else None
    )
    if win is not None:
        win.scene = sc

    with bpy.context.temp_override(**build_override_kwargs(sc)):
        bpy.ops.import_scene.gltf(filepath=str(glb_path))

    arm = next((o for o in sc.objects if o.type == "ARMATURE"), None)
    if arm is None or arm.animation_data is None:
        raise RuntimeError(f"动捕源缺少骨架或动画轨道: {glb_path}")

    target_act = None
    f_start = 0
    f_end = 24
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

    bone_lookup: dict[str, str] = {}
    for pb in arm.pose.bones:
        short = pb.name.replace("mixamorig:", "")
        if short in MOCAP_TRACKED_BONES:
            bone_lookup[short] = pb.name

    frames_data: list[dict] = []
    hip_xs: list[float] = []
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
            dirs[short] = (flip_m @ (t - h)).normalized()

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
        else:
            hip_xs.append(0.0)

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


def retarget_frame_to_accum_world(
    rest_dirs: dict[str, Vector],
    src_frame: dict,
    is_female: bool,
    blend_amp: float,
    is_idle: bool,
) -> tuple[dict[str, Matrix], Vector]:
    """将单帧动捕骨骼方向映射至 22 骨骨架世界旋转增量，消除 A-Pose 外张并保留自然步态滚转"""
    dirs: dict[str, Vector] = src_frame["dirs"]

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
        if bname == "LeftArm":
            raw.x = max(0.055, min(0.16, raw.x * 0.42 + 0.06))
            raw.normalize()
        elif bname == "RightArm":
            raw.x = min(-0.055, max(-0.16, raw.x * 0.42 - 0.06))
            raw.normalize()
        elif bname == "LeftForeArm":
            raw.x = max(0.01, min(0.11, raw.x * 0.35 + 0.02))
            raw.y = min(raw.y, 0.12)
            raw.normalize()
        elif bname == "RightForeArm":
            raw.x = min(-0.01, max(-0.11, raw.x * 0.35 - 0.02))
            raw.y = min(raw.y, 0.12)
            raw.normalize()
        elif bname in ("LeftUpLeg", "RightUpLeg"):
            if is_female:
                raw.x *= 0.45
                raw.normalize()
        elif bname in ("LeftFoot", "RightFoot"):
            raw.x *= 0.35
            raw.y = min(-0.62, raw.y)
            raw.z = max(-0.68, min(0.18, raw.z))
            raw.normalize()

        return base.lerp(raw, amp).normalized()

    p_yaw = max(-0.26, min(0.26, src_frame["pelvisYaw"] * blend_amp))
    p_roll = max(-0.16, min(0.16, src_frame["pelvisRoll"] * blend_amp * (1.15 if is_female else 0.85)))
    c_yaw = max(-0.22, min(0.22, src_frame["chestYaw"] * blend_amp))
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

    for side in ("Left", "Right"):
        upper = f"{side}Arm"
        lower = f"{side}ForeArm"
        hand = f"{side}Hand"
        d_u_target = _blended_dir(upper, blend_amp)
        d_l_target = _blended_dir(lower, blend_amp)
        r_u = rest_dirs[upper].rotation_difference(d_u_target).to_matrix()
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

        if is_idle:
            sole_pitch_deg = 0.0
        else:
            foot_rel_y = d_th_target.y * 0.46 + d_sh_target.y * 0.44
            if foot_rel_y < -0.20:
                sole_pitch_deg = max(-6.0, (foot_rel_y + 0.20) * 28.0)
            elif foot_rel_y > 0.18:
                sole_pitch_deg = min(10.0, (foot_rel_y - 0.18) * 38.0)
            else:
                sole_pitch_deg = 0.0

        accum[thigh] = r_th
        accum[shin] = r_sh
        accum[foot] = Euler((math.radians(sole_pitch_deg), 0.0, p_yaw * 0.35), "XYZ").to_matrix()
        accum[toe] = Euler((0.0, 0.0, p_yaw * 0.35), "XYZ").to_matrix()

    sway_scale = (0.042 if is_female else 0.028) * blend_amp
    sway_x = max(-0.032, min(0.032, src_frame["swayNorm"] * sway_scale))
    return accum, Vector((sway_x, 0.0, 0.0))


def make_phone_accum_world(
    rest_dirs: dict[str, Vector],
    is_female: bool,
    phase: float,
) -> tuple[dict[str, Matrix], Vector]:
    """用直接世界向量对齐生成自然低头看手机待机态（双臂贴身，零外张）"""
    breath = math.sin(phase)
    thumb = math.sin(phase * 2.0)

    r_hips = rot_xyz(0.0, (1.8 if is_female else 0.8) * breath, 1.5)
    r_sp = rot_xyz(2.5 + 0.6 * breath, 0.0, -1.0)
    r_sp1 = rot_xyz(5.5 + 0.8 * breath, 0.0, -1.5)
    r_sp2 = rot_xyz(7.5, 0.0, 0.0)
    r_neck = rot_xyz(17.5 + 1.0 * breath, 0.0, -2.0)
    r_head = rot_xyz(27.0 + 1.0 * thumb, 1.0 * breath, -3.0)

    d_la = Vector((0.09, -0.06, -0.994)).normalized()
    d_lf = Vector((-0.18 if is_female else 0.02, -0.48 if is_female else -0.22, -0.86 if is_female else -0.975)).normalized()
    d_ra = Vector((-0.10, -0.34 - 0.02 * breath, -0.935)).normalized()
    d_rf = Vector((0.36, -0.84 + 0.02 * thumb, 0.40)).normalized()

    r_la = rest_dirs["LeftArm"].rotation_difference(d_la).to_matrix()
    r_lf = (r_la @ rest_dirs["LeftForeArm"]).normalized().rotation_difference(d_lf).to_matrix() @ r_la
    r_ra = rest_dirs["RightArm"].rotation_difference(d_ra).to_matrix()
    r_rf = (r_ra @ rest_dirs["RightForeArm"]).normalized().rotation_difference(d_rf).to_matrix() @ r_ra
    r_rh = rot_xyz(-10.0 + 3.0 * thumb, -55.0, -20.0) @ r_rf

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


def ground_pose_feet(
    sc: bpy.types.Scene,
    arm_obj: bpy.types.Object,
    rest_hips: Matrix,
    arm_scale: float,
    merged_mesh: bpy.types.Object,
    base_hips_offset: Vector,
) -> float:
    """精确评估变形后最低鞋底世界 Z 并补偿骨盆高度，返回左右脚前后瞬时跨距"""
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

    lf = arm_obj.matrix_world @ arm_obj.pose.bones["LeftFoot"].head
    rf = arm_obj.matrix_world @ arm_obj.pose.bones["RightFoot"].head
    return abs(lf.y - rf.y)


def bake_mocap_clip_to_nla(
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
            accum, hips_off = make_phone_accum_world(rest_dirs, is_female, u * math.tau)
        else:
            assert src_seq is not None
            n_src = src_seq["frameCount"]
            sf = u * (n_src - 1)
            i0 = int(math.floor(sf)) % (n_src - 1)
            i1 = (i0 + 1) % (n_src - 1)
            frac = sf - math.floor(sf)
            fr0 = src_seq["frames"][i0]
            fr1 = src_seq["frames"][i1]
            interp_dirs = {
                k: fr0["dirs"][k].lerp(fr1["dirs"][k], frac).normalized()
                for k in fr0["dirs"]
            }
            interp_frame = {
                "dirs": interp_dirs,
                "pelvisYaw": fr0["pelvisYaw"] * (1.0 - frac) + fr1["pelvisYaw"] * frac,
                "pelvisRoll": fr0["pelvisRoll"] * (1.0 - frac) + fr1["pelvisRoll"] * frac,
                "chestYaw": fr0["chestYaw"] * (1.0 - frac) + fr1["chestYaw"] * frac,
                "swayNorm": fr0["swayNorm"] * (1.0 - frac) + fr1["swayNorm"] * frac,
            }
            accum, hips_off = retarget_frame_to_accum_world(
                rest_dirs, interp_frame, is_female, blend_amp, is_idle
            )

        apply_world_pose(arm_obj, rest_rot_map, bone_order, accum, hips_off, arm_scale)
        span_y = ground_pose_feet(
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
    return round(max_foot_span * 2.0, 3)
