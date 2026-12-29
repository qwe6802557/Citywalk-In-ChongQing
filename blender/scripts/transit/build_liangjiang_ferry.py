"""
Blender 5.1 重庆两江游船/渡轮（仿古鎏金飞檐画舫 + 现代双层全景观光客船）自动化建模与 GLB 导出脚本
原点 (0,0,0) 精准位于水线中心，船头朝向 Blender -Y（导出至 Three.js 后沿 +Z 前进）
"""

import json
import math
import struct
from pathlib import Path
import bmesh
import bpy
from mathutils import Euler, Matrix


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "liangjiang_ferry_raw.glb"


def _make_pbr_mat(
    name: str,
    base_color: tuple[float, float, float, float],
    roughness: float,
    metallic: float,
    emission: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = base_color
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if emission is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = emission
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def _add_lofted_hull(
    bm: bmesh.types.BMesh,
    sections: list[tuple[float, list[tuple[float, float]]]],
    ring_mats: list[int],
) -> None:
    rings: list[list[bmesh.types.BMVert]] = []
    for y_pos, pts in sections:
        rings.append([bm.verts.new((x, y_pos, z)) for x, z in pts])

    n = len(sections[0][1])
    for r_i in range(len(rings) - 1):
        r0 = rings[r_i]
        r1 = rings[r_i + 1]
        for i in range(n):
            ni = (i + 1) % n
            f = bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))
            f.material_index = ring_mats[i]
            f.smooth = True

    for ring, invert, cap_mat in ((rings[0], True, 0), (rings[-1], False, 0)):
        cx = sum(v.co.x for v in ring) / len(ring)
        cy = sum(v.co.y for v in ring) / len(ring)
        cz = sum(v.co.z for v in ring) / len(ring)
        cv = bm.verts.new((cx, cy, cz))
        for i in range(n):
            ni = (i + 1) % n
            tri = (ring[ni], ring[i], cv) if invert else (ring[i], ring[ni], cv)
            f = bm.faces.new(tri)
            f.material_index = cap_mat
            f.smooth = False


def _add_box(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    size: tuple[float, float, float],
    mat_idx: int,
    bevel: float = 0.0,
    rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> None:
    res = bmesh.ops.create_cube(bm, size=1.0)
    verts = res["verts"]
    scale_m = Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m @ scale_m, verts=verts)

    vert_set = set(verts)
    faces = [f for f in bm.faces if all(v in vert_set for v in f.verts)]
    for f in faces:
        f.material_index = mat_idx
        f.smooth = False

    if bevel > 0.0:
        edges = list({e for f in faces for e in f.edges})
        bev = bmesh.ops.bevel(
            bm,
            geom=edges,
            offset=bevel,
            segments=2,
            affect="EDGES",
            clamp_overlap=True,
        )
        for f in bev.get("faces", []):
            f.material_index = mat_idx
            f.smooth = True


def _hull_profile(w_keel: float, w_chine: float, w_gunwale: float, z_keel: float, z_deck: float) -> list[tuple[float, float]]:
    return [
        (-w_keel, z_keel),
        (w_keel, z_keel),
        (w_chine, -0.15),
        (w_gunwale, z_deck),
        (w_gunwale * 0.92, z_deck + 0.16),
        (-w_gunwale * 0.92, z_deck + 0.16),
        (-w_gunwale, z_deck),
        (-w_chine, -0.15),
    ]


def build_and_export_liangjiang_ferry() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("LiangjiangFerry_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("LiangjiangFerry_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    # 材质表：0=hull_navy, 1=waterline_red, 2=ivory_cabin, 3=timber_deck, 4=glass, 5=warm_glow, 6=gold_trim, 7=nav_green, 8=nav_red
    mats = [
        _make_pbr_mat("Mat_Ferry_HullNavy", (0.09, 0.14, 0.21, 1.0), 0.36, 0.42),
        _make_pbr_mat("Mat_Ferry_WaterlineRed", (0.62, 0.12, 0.11, 1.0), 0.42, 0.18),
        _make_pbr_mat("Mat_Ferry_Ivory", (0.90, 0.88, 0.84, 1.0), 0.32, 0.15),
        _make_pbr_mat("Mat_Ferry_Timber", (0.42, 0.27, 0.16, 1.0), 0.72, 0.05),
        _make_pbr_mat("Mat_Ferry_Glass", (0.05, 0.09, 0.14, 1.0), 0.08, 0.52),
        _make_pbr_mat(
            "Mat_Ferry_WarmGlow",
            (0.98, 0.84, 0.52, 1.0),
            0.22,
            0.04,
            emission=(1.0, 0.72, 0.28, 1.0),
            emission_strength=1.55,
        ),
        _make_pbr_mat(
            "Mat_Ferry_GoldRibbon",
            (0.88, 0.66, 0.22, 1.0),
            0.24,
            0.78,
            emission=(0.98, 0.68, 0.22, 1.0),
            emission_strength=0.95,
        ),
        _make_pbr_mat(
            "Mat_Ferry_NavGreen",
            (0.10, 0.90, 0.45, 1.0),
            0.2,
            0.1,
            emission=(0.12, 0.96, 0.48, 1.0),
            emission_strength=2.8,
        ),
        _make_pbr_mat(
            "Mat_Ferry_NavRed",
            (0.95, 0.15, 0.15, 1.0),
            0.2,
            0.1,
            emission=(1.0, 0.16, 0.14, 1.0),
            emission_strength=2.8,
        ),
    ]

    bm = bmesh.new()
    # 26m 长流体外飘船体放样（-Y 为船首尖艏，+Y 为宽阔船尾甲板）
    hull_sections = [
        (-13.2, _hull_profile(0.18, 0.35, 0.58, -0.55, 2.05)),
        (-10.5, _hull_profile(1.15, 2.05, 2.45, -1.05, 1.88)),
        (-6.2, _hull_profile(2.25, 3.05, 3.35, -1.15, 1.72)),
        (0.0, _hull_profile(2.55, 3.22, 3.48, -1.15, 1.68)),
        (7.4, _hull_profile(2.45, 3.10, 3.38, -1.12, 1.66)),
        (11.6, _hull_profile(2.05, 2.72, 2.98, -0.95, 1.68)),
        (12.8, _hull_profile(1.80, 2.45, 2.75, -0.82, 1.72)),
    ]
    hull_mats = [1, 1, 0, 3, 3, 3, 0, 1]
    _add_lofted_hull(bm, hull_sections, hull_mats)

    # 一层全景客舱与船舷观光走道护栏
    _add_box(bm, (0.0, 0.8, 3.05), (5.35, 16.4, 2.45), 2, bevel=0.1)
    _add_box(bm, (0.0, 0.8, 3.12), (5.46, 14.8, 1.48), 4)
    _add_box(bm, (0.0, 0.8, 3.12), (5.05, 14.2, 1.32), 5)
    # 船舷鎏金夜游轮廓灯带
    for sx in (-3.45, 3.45):
        _add_box(bm, (sx, 0.4, 1.88), (0.14, 18.8, 0.16), 6)
        _add_box(bm, (sx * 0.96, 0.4, 2.45), (0.08, 18.2, 0.12), 2)

    # 二层仿古渝派飞檐画舫甲板、琉璃金饰栏杆与敞开观景舱
    _add_box(bm, (0.0, 1.2, 4.42), (6.15, 18.6, 0.28), 3, bevel=0.06)
    _add_box(bm, (0.0, 1.2, 4.54), (6.28, 18.8, 0.14), 6)
    _add_box(bm, (0.0, 1.6, 5.75), (4.65, 13.4, 2.25), 2, bevel=0.09)
    _add_box(bm, (0.0, 1.6, 5.82), (4.76, 11.8, 1.32), 4)
    _add_box(bm, (0.0, 1.6, 5.82), (4.35, 11.2, 1.15), 5)

    # 二层顶盖重檐歇山式重庆游船金边檐顶（微翘四翼增强夜游辨识度）
    _add_box(bm, (0.0, 1.6, 7.05), (5.55, 15.2, 0.28), 0, bevel=0.08)
    _add_box(bm, (0.0, 1.6, 7.22), (5.72, 15.4, 0.14), 6)
    for sx in (-2.95, 2.95):
        _add_box(bm, (sx, 1.6, 7.28), (0.55, 15.6, 0.16), 6, rot_euler=(0.0, sx * 0.12, 0.0))

    # 三层前置全景观景驾驶台与通信雷达桅杆
    _add_box(bm, (0.0, -5.8, 5.65), (3.65, 3.4, 1.95), 2, bevel=0.08)
    _add_box(bm, (0.0, -6.5, 5.78), (3.45, 1.85, 1.05), 4)
    _add_box(bm, (0.0, -5.6, 6.72), (3.9, 3.8, 0.22), 2, bevel=0.05)
    _add_box(bm, (0.0, -5.4, 8.25), (0.24, 0.24, 3.1), 2, rot_euler=(-0.18, 0.0, 0.0))
    _add_box(bm, (0.0, -5.6, 9.2), (1.85, 0.14, 0.14), 6)

    # 左舷红灯 / 右舷绿灯（船头朝 -Y，故左舷为 +X，右舷为 -X）
    _add_box(bm, (2.25, -6.1, 6.45), (0.24, 0.28, 0.24), 8)
    _add_box(bm, (-2.25, -6.1, 6.45), (0.24, 0.28, 0.24), 7)
    # 船首探照灯与船尾暖光串灯
    _add_box(bm, (0.0, -7.52, 5.12), (0.48, 0.16, 0.22), 5)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("Ferry_Hull_Mesh")
    bm.to_mesh(me)
    bm.free()
    for m in mats:
        me.materials.append(m)

    ferry_obj = bpy.data.objects.new("Ferry_Hull", me)
    sc.collection.objects.link(ferry_obj)

    bpy.context.view_layer.update()
    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_GLB_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=True,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
    )

    raw_bytes = RAW_GLB_PATH.read_bytes()
    json_len = struct.unpack("<I", raw_bytes[12:16])[0]
    gltf_doc = json.loads(raw_bytes[20 : 20 + json_len].decode("utf-8"))

    info = {
        "rawGlb": str(RAW_GLB_PATH),
        "rawGlbKb": round(RAW_GLB_PATH.stat().st_size / 1024, 1),
        "nodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
        "polys": len(ferry_obj.data.polygons),
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[liangjiang-ferry]", json.dumps(build_and_export_liangjiang_ferry(), ensure_ascii=False))
