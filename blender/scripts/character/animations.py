"""
第三人称主角四态骨骼动画（Idle / Walk / Run / Jump）程序化运动学关键帧与 Blender 5.1 NLA 轨道烘焙模块
"""

import math
from typing import Callable
import bpy


def reset_pose(arm_obj: bpy.types.Object) -> None:
    """将全部姿态骨骼复位至绑定初始姿态"""
    for pb in arm_obj.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_euler = (0.0, 0.0, 0.0)
        pb.scale = (1.0, 1.0, 1.0)


def bake_clip_to_nla(
    arm_obj: bpy.types.Object,
    clip_name: str,
    total_frames: int,
    step_stride: int,
    pose_fn: Callable[[dict[str, bpy.types.PoseBone], float], None],
) -> bpy.types.Action:
    """按给定归一化相位函数采样关键帧并压入独立命名的 NLA 轨道，确保 glTF 多动画干净导出"""
    old_act = bpy.data.actions.get(clip_name)
    if old_act is not None:
        bpy.data.actions.remove(old_act)

    action = bpy.data.actions.new(name=clip_name)
    action.use_fake_user = True

    if arm_obj.animation_data is None:
        arm_obj.animation_data_create()
    arm_obj.animation_data.action = action

    pb_map = {pb.name: pb for pb in arm_obj.pose.bones}
    animated_bones = [
        "Hips", "Spine", "Chest", "Neck", "Head",
        "Thigh.L", "Calf.L", "Foot.L",
        "Thigh.R", "Calf.R", "Foot.R",
        "UpperArm.L", "LowerArm.L",
        "UpperArm.R", "LowerArm.R",
    ]

    frame_list = list(range(1, total_frames + 1, step_stride))
    if frame_list[-1] != total_frames:
        frame_list.append(total_frames)

    for f in frame_list:
        t_norm = (f - 1) / max(1, total_frames - 1)
        reset_pose(arm_obj)
        pose_fn(pb_map, t_norm)

        pb_map["Hips"].keyframe_insert(data_path="location", frame=f)
        for bname in animated_bones:
            pb_map[bname].keyframe_insert(data_path="rotation_euler", frame=f)

    track = arm_obj.animation_data.nla_tracks.new()
    track.name = clip_name
    strip = track.strips.new(clip_name, 1, action)
    strip.name = clip_name
    track.mute = False

    arm_obj.animation_data.action = None
    reset_pose(arm_obj)
    return action


def pose_idle(pb: dict[str, bpy.types.PoseBone], t: float) -> None:
    """自然呼吸、重心微摆与街头环视待机循环（2.0s）"""
    ph = t * 2.0 * math.pi
    breath = math.sin(ph)
    sway = math.sin(ph)

    pb["Hips"].location = (0.012 * sway, 0.0, -0.008 + 0.008 * breath)
    pb["Hips"].rotation_euler = (0.0, 0.018 * sway, 0.025 * sway)
    pb["Spine"].rotation_euler = (0.018 * breath, -0.015 * sway, -0.018 * sway)
    pb["Chest"].rotation_euler = (-0.026 * breath, 0.0, -0.015 * sway)
    pb["Head"].rotation_euler = (0.015 * breath, 0.0, 0.055 * math.sin(ph))

    pb["Thigh.L"].rotation_euler = (-0.03, 0.015, 0.0)
    pb["Calf.L"].rotation_euler = (0.06, 0.0, 0.0)
    pb["Thigh.R"].rotation_euler = (0.02, -0.015, 0.0)
    pb["Calf.R"].rotation_euler = (0.04, 0.0, 0.0)

    pb["UpperArm.L"].rotation_euler = (0.04 * breath, 0.0, -0.05)
    pb["LowerArm.L"].rotation_euler = (-0.18 - 0.03 * breath, 0.0, 0.0)
    pb["UpperArm.R"].rotation_euler = (-0.03 * breath, 0.0, 0.05)
    pb["LowerArm.R"].rotation_euler = (-0.16 - 0.03 * breath, 0.0, 0.0)


def pose_walk(pb: dict[str, bpy.types.PoseBone], t: float) -> None:
    """稳健都市漫游步态循环（1.0s）：注意朝下肢骨绕 +X 正向旋转向后摆、负向旋转向前迈步"""
    ph = t * 2.0 * math.pi
    s_l = math.sin(ph)
    s_r = math.sin(ph + math.pi)
    c_l = math.cos(ph)
    c_r = math.cos(ph + math.pi)

    bob = -0.022 * math.cos(2.0 * ph)
    pb["Hips"].location = (0.018 * s_l, 0.0, bob - 0.015)
    pb["Hips"].rotation_euler = (0.035, 0.042 * s_l, -0.075 * s_l)
    pb["Spine"].rotation_euler = (0.035, -0.025 * s_l, 0.045 * s_l)
    pb["Chest"].rotation_euler = (0.025, -0.020 * s_l, 0.065 * s_l)
    pb["Head"].rotation_euler = (-0.04, 0.0, -0.035 * s_l)

    # 左腿迈步与膝关节自然向后弯曲（rx > 0 向后折小腿）
    pb["Thigh.L"].rotation_euler = (-0.46 * s_l, 0.0, 0.0)
    knee_l = max(0.06, 0.62 * max(0.0, c_l) + 0.14 * max(0.0, -s_l))
    pb["Calf.L"].rotation_euler = (knee_l, 0.0, 0.0)
    pb["Foot.L"].rotation_euler = (-0.18 * c_l, 0.0, 0.0)

    # 右腿反相迈步
    pb["Thigh.R"].rotation_euler = (-0.46 * s_r, 0.0, 0.0)
    knee_r = max(0.06, 0.62 * max(0.0, c_r) + 0.14 * max(0.0, -s_r))
    pb["Calf.R"].rotation_euler = (knee_r, 0.0, 0.0)
    pb["Foot.R"].rotation_euler = (-0.18 * c_r, 0.0, 0.0)

    # 双臂与双腿反向自然摆动（前摆时小臂微屈 rx < 0）
    pb["UpperArm.L"].rotation_euler = (-0.36 * s_r, 0.0, -0.04)
    pb["LowerArm.L"].rotation_euler = (-0.26 - 0.22 * max(0.0, s_r), 0.0, 0.0)
    pb["UpperArm.R"].rotation_euler = (-0.36 * s_l, 0.0, 0.04)
    pb["LowerArm.R"].rotation_euler = (-0.26 - 0.22 * max(0.0, s_l), 0.0, 0.0)


def pose_run(pb: dict[str, bpy.types.PoseBone], t: float) -> None:
    """山城冲刺奔跑循环（0.67s）：躯干前倾、高抬腿腾空与曲肘摆臂"""
    ph = t * 2.0 * math.pi
    s_l = math.sin(ph)
    s_r = math.sin(ph + math.pi)
    c_l = math.cos(ph)
    c_r = math.cos(ph + math.pi)

    flight_bob = 0.045 * math.sin(2.0 * ph - 0.4)
    pb["Hips"].location = (0.022 * s_l, 0.0, flight_bob - 0.035)
    pb["Hips"].rotation_euler = (0.14, 0.055 * s_l, -0.12 * s_l)
    pb["Spine"].rotation_euler = (0.10, -0.03 * s_l, 0.07 * s_l)
    pb["Chest"].rotation_euler = (0.08, -0.03 * s_l, 0.11 * s_l)
    pb["Head"].rotation_euler = (-0.22, 0.0, -0.06 * s_l)

    pb["Thigh.L"].rotation_euler = (-0.88 * s_l - 0.08, 0.0, 0.0)
    knee_l = 0.22 + 1.18 * max(0.0, 0.65 * c_l + 0.35)
    pb["Calf.L"].rotation_euler = (knee_l, 0.0, 0.0)
    pb["Foot.L"].rotation_euler = (-0.28 * c_l, 0.0, 0.0)

    pb["Thigh.R"].rotation_euler = (-0.88 * s_r - 0.08, 0.0, 0.0)
    knee_r = 0.22 + 1.18 * max(0.0, 0.65 * c_r + 0.35)
    pb["Calf.R"].rotation_euler = (knee_r, 0.0, 0.0)
    pb["Foot.R"].rotation_euler = (-0.28 * c_r, 0.0, 0.0)

    pb["UpperArm.L"].rotation_euler = (-0.78 * s_r + 0.10, 0.0, -0.08)
    pb["LowerArm.L"].rotation_euler = (-1.18 - 0.25 * max(0.0, s_r), 0.0, 0.0)
    pb["UpperArm.R"].rotation_euler = (-0.78 * s_l + 0.10, 0.0, 0.08)
    pb["LowerArm.R"].rotation_euler = (-1.18 - 0.25 * max(0.0, s_l), 0.0, 0.0)


def pose_jump(pb: dict[str, bpy.types.PoseBone], t: float) -> None:
    """起跳蹬伸至空中跑酷跨跃定格姿态（0.75s，在空中保持末端跨步平衡姿）"""
    arc = min(1.0, t * 1.45)
    smooth = arc * arc * (3.0 - 2.0 * arc)

    pb["Hips"].location = (0.0, 0.0, 0.06 * smooth)
    pb["Hips"].rotation_euler = (0.12 * smooth, 0.0, -0.08 * smooth)
    pb["Spine"].rotation_euler = (0.09 * smooth, 0.0, 0.05 * smooth)
    pb["Chest"].rotation_euler = (0.06 * smooth, 0.0, 0.06 * smooth)
    pb["Head"].rotation_euler = (-0.18 * smooth, 0.0, 0.0)

    # 左腿高抬屈膝跨跃，右腿向后蹬伸微屈
    pb["Thigh.L"].rotation_euler = (-0.98 * smooth, 0.0, 0.0)
    pb["Calf.L"].rotation_euler = (1.12 * smooth, 0.0, 0.0)
    pb["Foot.L"].rotation_euler = (0.15 * smooth, 0.0, 0.0)

    pb["Thigh.R"].rotation_euler = (0.46 * smooth, 0.0, 0.0)
    pb["Calf.R"].rotation_euler = (0.68 * smooth, 0.0, 0.0)
    pb["Foot.R"].rotation_euler = (0.28 * smooth, 0.0, 0.0)

    # 双臂展开上扬保持空中平衡
    pb["UpperArm.L"].rotation_euler = (-0.55 * smooth, -0.22 * smooth, -0.18 * smooth)
    pb["LowerArm.L"].rotation_euler = (-0.72 * smooth, 0.0, 0.0)
    pb["UpperArm.R"].rotation_euler = (-0.82 * smooth, 0.22 * smooth, 0.18 * smooth)
    pb["LowerArm.R"].rotation_euler = (-0.85 * smooth, 0.0, 0.0)


def author_all_character_animations(arm_obj: bpy.types.Object) -> list[str]:
    """为角色骨架烘焙全部四组状态动作"""
    bpy.context.scene.render.fps = 24
    clips = [
        ("Idle", 49, 4, pose_idle),
        ("Walk", 25, 2, pose_walk),
        ("Run", 17, 2, pose_run),
        ("Jump", 19, 2, pose_jump),
    ]
    for name, frames, stride, fn in clips:
        bake_clip_to_nla(arm_obj, name, frames, stride, fn)
    return [c[0] for c in clips]
