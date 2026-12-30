"""
基于 readyplayer_me.glb 写实人体网格 + 真实 Mixamo 人类动捕构建三套重庆现代都市行人资产编排入口：
  - blender/raw-exports/npc_male_modern_raw.glb   (1.78m 现代都市男，单网格 22 骨，真实动捕 4 态)
  - blender/raw-exports/npc_female_modern_raw.glb (1.66m 现代都市女，单网格 22 骨，真实动捕 4 态)
  - blender/raw-exports/npc_far_parts_raw.glb     (中远景 6 分体写实低模部件)
"""

import json
import struct
import sys
from pathlib import Path

import bpy

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from npc_far_lod_exporter import (
    export_far_lod_human_parts,
    render_mocap_contact_sheet,
)
from npc_mesh_and_hair import (
    build_override_kwargs,
    compress_material_images,
    create_modern_hair,
    decimate_skinned_mesh,
    feminize_point,
    join_skinned_meshes,
    make_pbr_mat,
    tailor_outfit_top,
)
from npc_mocap_retarget import (
    bake_mocap_clip_to_nla,
    bake_relaxed_hands_and_prune_bones,
    extract_mocap_sequence,
)

REPO_ROOT = SCRIPT_DIR.parents[2]
EXTERNAL_DIR = REPO_ROOT / "blender" / "external-assets"
SOURCE_GLB = EXTERNAL_DIR / "readyplayer_me.glb"
MALE_MOCAP_GLB = EXTERNAL_DIR / "soldier.glb"
FEMALE_MOCAP_GLB = EXTERNAL_DIR / "hvgirl.glb"
RAW_EXPORT_DIR = REPO_ROOT / "blender" / "raw-exports"
MALE_RAW_GLB = RAW_EXPORT_DIR / "npc_male_modern_raw.glb"
FEMALE_RAW_GLB = RAW_EXPORT_DIR / "npc_female_modern_raw.glb"
FAR_PARTS_RAW_GLB = RAW_EXPORT_DIR / "npc_far_parts_raw.glb"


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

    with bpy.context.temp_override(**build_override_kwargs(sc)):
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
                    v.co = feminize_point(v.co)
                obj.data.update()
        sc.view_layers[0].update()

    mat_jacket = make_pbr_mat("Mat_NPC_Jacket", (0.94, 0.94, 0.94, 1.0), 0.84, 0.02, preserve_uv=True)
    mat_inner = make_pbr_mat(
        "Mat_NPC_InnerShirt",
        (0.92, 0.91, 0.89, 1.0) if is_female else (0.88, 0.89, 0.91, 1.0),
        0.82,
        0.01,
    )
    mat_pants = make_pbr_mat("Mat_NPC_Pants", (0.90, 0.90, 0.92, 1.0), 0.87, 0.02, preserve_uv=True)
    mat_shoes = make_pbr_mat(
        "Mat_NPC_Shoes",
        (0.14, 0.14, 0.16, 1.0) if is_female else (0.11, 0.12, 0.14, 1.0),
        0.68,
        0.02,
    )
    mat_hair = make_pbr_mat(
        "Mat_NPC_Hair",
        (0.068, 0.048, 0.038, 1.0) if is_female else (0.045, 0.042, 0.045, 1.0),
        0.78,
        0.0,
    )
    mat_skin_body = make_pbr_mat(
        "Mat_NPC_SkinBody",
        (0.79, 0.59, 0.51, 1.0) if is_female else (0.725, 0.514, 0.467, 1.0),
        0.64,
        0.01,
    )

    tailor_outfit_top(top_obj, is_female, mat_jacket, mat_inner)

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
        compress_material_images(
            head_obj.data.materials[0],
            max_size=512,
            brighten=1.08 if is_female else 1.0,
        )

    hair_obj = create_modern_hair(sc, arm_obj, head_obj, is_female, mat_hair)

    decimate_skinned_mesh(sc, head_obj, 0.24)
    decimate_skinned_mesh(sc, top_obj, 0.36)
    decimate_skinned_mesh(sc, bot_obj, 0.30)
    decimate_skinned_mesh(sc, foot_obj, 0.34)
    decimate_skinned_mesh(sc, body_obj, 0.28)

    all_meshes = [o for o in sc.objects if o.type == "MESH"]
    hair_polys = len(hair_obj.data.polygons)
    bake_relaxed_hands_and_prune_bones(sc, arm_obj, all_meshes)
    merged_mesh = join_skinned_meshes(sc, arm_obj, all_meshes, f"Vis_NPC_{tag}")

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
        far_info = export_far_lod_human_parts(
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
        stride_m = bake_mocap_clip_to_nla(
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
    with bpy.context.temp_override(**build_override_kwargs(sc, arm_obj)):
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

    male_walk_seq = extract_mocap_sequence(MALE_MOCAP_GLB, "Walk", flip_z_180=True)
    male_idle_seq = extract_mocap_sequence(MALE_MOCAP_GLB, "Idle", flip_z_180=True, max_frames=48)
    fem_walk_seq = extract_mocap_sequence(FEMALE_MOCAP_GLB, "Walking", flip_z_180=False)
    fem_idle_seq = extract_mocap_sequence(FEMALE_MOCAP_GLB, "Idle", flip_z_180=False, max_frames=48)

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
        render_mocap_contact_sheet(MALE_RAW_GLB, FEMALE_RAW_GLB, p)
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
