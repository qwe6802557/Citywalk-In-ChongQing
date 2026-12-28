"""
第三人称主角 17 骨骼人形骨架构建与关节平滑双骨骼混合权重绑定模块
"""

import bpy


def smooth_blend(val: float, edge0: float, edge1: float) -> float:
    """在关节过渡区间 [edge0, edge1] 计算 C1 连续的 Hermite 平滑混合权重"""
    t = max(0.0, min(1.0, (val - edge0) / (edge1 - edge0)))
    return t * t * (3.0 - 2.0 * t)


def create_humanoid_armature(collection: bpy.types.Collection) -> bpy.types.Object:
    """在当前活动 Scene 中构建标准 17 骨骼人形骨架（面向 -Y，+X 为左侧 .L）"""
    arm_data = bpy.data.armatures.new("Armature_Hero_Data")
    arm_obj = bpy.data.objects.new("Armature_Hero", arm_data)
    collection.objects.link(arm_obj)

    bpy.context.view_layer.objects.active = arm_obj
    arm_obj.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")

    eb = arm_data.edit_bones

    def make_bone(
        name: str,
        head: tuple[float, float, float],
        tail: tuple[float, float, float],
        parent_name: str | None = None,
        connected: bool = False,
    ) -> bpy.types.EditBone:
        bone = eb.new(name)
        bone.head = head
        bone.tail = tail
        bone.roll = 0.0
        if parent_name is not None:
            bone.parent = eb[parent_name]
            bone.use_connect = connected
        return bone

    make_bone("Root", (0.0, 0.0, 0.0), (0.0, 0.0, 0.25))
    make_bone("Hips", (0.0, 0.0, 0.91), (0.0, 0.0, 1.03), "Root", False)
    make_bone("Spine", (0.0, 0.0, 1.03), (0.0, 0.0, 1.20), "Hips", True)
    make_bone("Chest", (0.0, 0.0, 1.20), (0.0, 0.0, 1.45), "Spine", True)
    make_bone("Neck", (0.0, 0.0, 1.45), (0.0, 0.0, 1.55), "Chest", True)
    make_bone("Head", (0.0, 0.0, 1.55), (0.0, 0.0, 1.78), "Neck", True)

    for sign, side in ((1.0, "L"), (-1.0, "R")):
        hx = sign * 0.098
        make_bone(f"Thigh.{side}", (hx, 0.0, 0.91), (hx, -0.005, 0.51), "Hips", False)
        make_bone(f"Calf.{side}", (hx, -0.005, 0.51), (hx, 0.004, 0.10), f"Thigh.{side}", True)
        make_bone(f"Foot.{side}", (hx, 0.004, 0.10), (hx, -0.135, 0.025), f"Calf.{side}", True)

        make_bone(f"UpperArm.{side}", (sign * 0.202, 0.0, 1.38), (sign * 0.245, 0.006, 1.11), "Chest", False)
        make_bone(f"LowerArm.{side}", (sign * 0.245, 0.006, 1.11), (sign * 0.262, -0.010, 0.86), f"UpperArm.{side}", True)
        make_bone(f"Hand.{side}", (sign * 0.262, -0.010, 0.86), (sign * 0.266, -0.018, 0.76), f"LowerArm.{side}", True)

    bpy.ops.object.mode_set(mode="OBJECT")

    for pb in arm_obj.pose.bones:
        pb.rotation_mode = "XYZ"

    return arm_obj


def bind_smooth_skin_weights(
    mesh_obj: bpy.types.Object,
    arm_obj: bpy.types.Object,
    part_tags: list[str],
) -> None:
    """按解剖分区与关节高度连续分配顶点骨骼权重，杜绝跨腿粘连与关节折断"""
    mesh_obj.parent = arm_obj
    mod = mesh_obj.modifiers.new(name="Armature", type="ARMATURE")
    mod.object = arm_obj

    bone_names = [b.name for b in arm_obj.data.bones]
    vgroups = {bname: mesh_obj.vertex_groups.new(name=bname) for bname in bone_names}

    def assign_pair(v_idx: int, bone_a: str, bone_b: str, t_to_b: float) -> None:
        wa = 1.0 - t_to_b
        wb = t_to_b
        if wa > 1e-3:
            vgroups[bone_a].add([v_idx], wa, "REPLACE")
        if wb > 1e-3:
            vgroups[bone_b].add([v_idx], wb, "REPLACE")

    verts = mesh_obj.data.vertices
    for idx, v in enumerate(verts):
        tag = part_tags[idx]
        z = v.co.z

        if tag == "HEAD":
            assign_pair(idx, "Neck", "Head", smooth_blend(z, 1.52, 1.59))
        elif tag == "CHEST_GEAR":
            vgroups["Chest"].add([idx], 1.0, "REPLACE")
        elif tag == "TORSO":
            if z < 1.03:
                assign_pair(idx, "Hips", "Spine", smooth_blend(z, 0.96, 1.06))
            elif z < 1.24:
                assign_pair(idx, "Spine", "Chest", smooth_blend(z, 1.14, 1.26))
            elif z < 1.46:
                vgroups["Chest"].add([idx], 1.0, "REPLACE")
            else:
                assign_pair(idx, "Chest", "Neck", smooth_blend(z, 1.44, 1.50))
        elif tag in ("LEG_L", "LEG_R"):
            s = tag[-1]
            if z > 0.56:
                assign_pair(idx, "Hips", f"Thigh.{s}", smooth_blend(z, 0.95, 0.86))
            elif z > 0.16:
                assign_pair(idx, f"Thigh.{s}", f"Calf.{s}", smooth_blend(z, 0.56, 0.46))
            else:
                assign_pair(idx, f"Calf.{s}", f"Foot.{s}", smooth_blend(z, 0.15, 0.08))
        elif tag in ("KNEE_L", "KNEE_R"):
            s = tag[-1]
            assign_pair(idx, f"Thigh.{s}", f"Calf.{s}", 0.45)
        elif tag in ("FOOT_L", "FOOT_R"):
            s = tag[-1]
            vgroups[f"Foot.{s}"].add([idx], 1.0, "REPLACE")
        elif tag in ("ARM_L", "ARM_R"):
            s = tag[-1]
            if z > 1.16:
                assign_pair(idx, "Chest", f"UpperArm.{s}", smooth_blend(z, 1.41, 1.33))
            elif z > 0.91:
                assign_pair(idx, f"UpperArm.{s}", f"LowerArm.{s}", smooth_blend(z, 1.16, 1.06))
            else:
                assign_pair(idx, f"LowerArm.{s}", f"Hand.{s}", smooth_blend(z, 0.90, 0.84))
        elif tag in ("HAND_L", "HAND_R"):
            s = tag[-1]
            vgroups[f"Hand.{s}"].add([idx], 1.0, "REPLACE")
