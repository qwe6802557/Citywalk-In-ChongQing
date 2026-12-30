"""
Blender 5.x 渝中半岛核心地标精细化雕刻与 PBR 自发光材质编排入口
已按单地标职责拆分至 landmarks/ 子包（图元、洪崖洞、解放碑、来福士、千厮门、国泰/WFC、李子坝）
"""

from pathlib import Path
import sys
import bmesh
import bpy

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from landmarks.guotai_wfc_sculptor import sculpt_guotai_and_wfc_skyline
from landmarks.hongyadong_sculptor import sculpt_hongyadong_complex
from landmarks.jiefangbei_sculptor import sculpt_jiefangbei_monument
from landmarks.liziba_monorail_sculptor import sculpt_monorail_pierce_complex
from landmarks.mesh_primitives import (
    MultiMatMeshBuilder,
    add_chuan_yu_flying_eave_roof,
    catmull_rom_point,
    make_hero_material,
    regular_ngon_xy,
    srgb_hex_to_linear_rgba,
)
from landmarks.qiansimen_sculptor import sculpt_qiansimen_hollow_shuttle_bridge
from landmarks.raffles_sculptor import sculpt_raffles_city_crystal

__all__ = [
    "MultiMatMeshBuilder",
    "add_chuan_yu_flying_eave_roof",
    "build_all_hero_landmarks",
    "catmull_rom_point",
    "make_hero_material",
    "regular_ngon_xy",
    "sculpt_guotai_and_wfc_skyline",
    "sculpt_hongyadong_complex",
    "sculpt_jiefangbei_monument",
    "sculpt_monorail_pierce_complex",
    "sculpt_qiansimen_hollow_shuttle_bridge",
    "sculpt_raffles_city_crystal",
    "srgb_hex_to_linear_rgba",
]


def build_all_hero_landmarks(spec: dict) -> dict:
    """在当前 Blender 5.x 场景中幂等重建全部精雕重庆核心地标与专属低面碰撞体"""
    hero_col = bpy.data.collections.get("Yuzhong_03B_Hero_Landmarks")
    if hero_col is None:
        hero_col = bpy.data.collections.new("Yuzhong_03B_Hero_Landmarks")
        bpy.context.scene.collection.children.link(hero_col)

    phys_col = bpy.data.collections.get("Yuzhong_04_Colliders")
    if phys_col is None:
        phys_col = bpy.data.collections.new("Yuzhong_04_Colliders")
        bpy.context.scene.collection.children.link(phys_col)
    phys_col.hide_render = True

    for obj in list(bpy.data.objects):
        if obj.name.startswith("Vis_Hero_") or obj.name == "Col_Landmarks_Yuzhong":
            old_mesh = obj.data
            bpy.data.objects.remove(obj, do_unlink=True)
            if old_mesh and old_mesh.users == 0:
                bpy.data.meshes.remove(old_mesh)

    col_bm = bmesh.new()

    hyd_obj = sculpt_hongyadong_complex(hero_col, col_bm)
    jfb_obj = sculpt_jiefangbei_monument(spec, hero_col, col_bm)
    rfc_obj = sculpt_raffles_city_crystal(spec, hero_col, col_bm)
    qsm_obj = sculpt_qiansimen_hollow_shuttle_bridge(spec, hero_col, col_bm)
    sky_obj = sculpt_guotai_and_wfc_skyline(spec, hero_col, col_bm)
    lzb_obj = sculpt_monorail_pierce_complex(spec, hero_col, col_bm)

    bmesh.ops.recalc_face_normals(col_bm, faces=col_bm.faces)
    col_mesh = bpy.data.meshes.new("Col_Landmarks_Yuzhong")
    col_bm.to_mesh(col_mesh)
    col_bm.free()
    col_obj = bpy.data.objects.new("Col_Landmarks_Yuzhong", col_mesh)
    col_obj.display_type = "WIRE"
    col_obj.hide_viewport = True
    phys_col.objects.link(col_obj)

    return {
        "hongyadongFaces": len(hyd_obj.data.polygons),
        "jiefangbeiFaces": len(jfb_obj.data.polygons),
        "rafflesCrystalFaces": len(rfc_obj.data.polygons),
        "qiansimenBridgeFaces": len(qsm_obj.data.polygons),
        "skylineIconsFaces": len(sky_obj.data.polygons),
        "monorailPierceFaces": len(lzb_obj.data.polygons),
        "landmarkColliderFaces": len(col_obj.data.polygons),
    }
