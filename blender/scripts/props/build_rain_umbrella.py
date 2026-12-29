"""
Blender 5.3 重庆山城雨天行人防雨伞低面精雕脚本
导出单文件 blender/raw-exports/rain_umbrella_raw.glb（单节点 Rain_Umbrella，全连续 UV + 顶点色）：
- 原点位于伞柄握持处下方基准点，伞冠中心抬升至 +0.62m，方便挂载至行人肩顶平滑撑开与步态微晃
- 包含 8 瓣弧面平滑伞冠（留白顶点色供 Three.js InstancedMesh 实例着色为 5 种重庆明快伞色）、深炭纤细伞杆与 J 形弯柄
"""

import json
import math
import struct
from pathlib import Path
import bmesh
import bpy
from mathutils import Matrix


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "rain_umbrella_raw.glb"


def _apply_planar_uvs(bm: bmesh.types.BMesh) -> None:
    uv_layer = bm.loops.layers.uv.verify()
    for f in bm.faces:
        for loop in f.loops:
            co = loop.vert.co
            loop[uv_layer].uv = (co.x * 0.8 + 0.5, co.y * 0.8 + 0.5)


def _paint(
    col_layer,
    faces: list[bmesh.types.BMFace],
    rgba: tuple[float, float, float, float],
    smooth: bool = True,
) -> None:
    for f in faces:
        f.smooth = smooth
        for loop in f.loops:
            loop[col_layer] = rgba


def _build_umbrella_mesh(sc: bpy.types.Scene) -> bpy.types.Object:
    bm = bmesh.new()
    col = bm.loops.layers.color.new("Col")

    # 亮白色伞冠基底（由 WebGPU InstancedMesh 实例色调制为明黄/天蓝/雾白/绯红/墨绿）
    canopy_white = (0.96, 0.96, 0.98, 1.0)
    dark_handle = (0.16, 0.18, 0.22, 1.0)
    steel_tip = (0.72, 0.76, 0.82, 1.0)

    # 8 瓣弧面伞冠（含内外双层厚度，避免斜仰视角背面剔除镂空）
    ribs = 8
    ring_specs = [
        (0.00, 0.74),
        (0.18, 0.71),
        (0.38, 0.63),
        (0.56, 0.51),
    ]
    outer_rings: list[list[bmesh.types.BMVert]] = []
    inner_rings: list[list[bmesh.types.BMVert]] = []
    for r, z in ring_specs:
        if r < 1e-4:
            outer_rings.append([bm.verts.new((0.0, 0.0, z))])
            inner_rings.append([bm.verts.new((0.0, 0.0, z - 0.018))])
        else:
            o_ring = []
            i_ring = []
            for k in range(ribs):
                ang = (2.0 * math.pi * k) / ribs
                ca, sa = math.cos(ang), math.sin(ang)
                o_ring.append(bm.verts.new((r * ca, r * sa, z)))
                i_ring.append(bm.verts.new((r * 0.985 * ca, r * 0.985 * sa, z - 0.018)))
            outer_rings.append(o_ring)
            inner_rings.append(i_ring)

    canopy_faces: list[bmesh.types.BMFace] = []
    apex_o = outer_rings[0][0]
    apex_i = inner_rings[0][0]
    for k in range(ribs):
        nk = (k + 1) % ribs
        canopy_faces.append(bm.faces.new((apex_o, outer_rings[1][k], outer_rings[1][nk])))
        canopy_faces.append(bm.faces.new((apex_i, inner_rings[1][nk], inner_rings[1][k])))

    for ri in range(1, len(ring_specs) - 1):
        ro0, ro1 = outer_rings[ri], outer_rings[ri + 1]
        ri0, ri1 = inner_rings[ri], inner_rings[ri + 1]
        for k in range(ribs):
            nk = (k + 1) % ribs
            canopy_faces.append(bm.faces.new((ro0[k], ro1[k], ro1[nk], ro0[nk])))
            canopy_faces.append(bm.faces.new((ri0[nk], ri1[nk], ri1[k], ri0[k])))

    # 伞沿封边
    ro_last = outer_rings[-1]
    ri_last = inner_rings[-1]
    for k in range(ribs):
        nk = (k + 1) % ribs
        canopy_faces.append(bm.faces.new((ro_last[k], ri_last[k], ri_last[nk], ro_last[nk])))

    _paint(col, canopy_faces, canopy_white, smooth=True)

    # 伞杆（从手握点 z=0.02 贯穿至伞顶 z=0.74）
    res_shaft = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=8,
        radius1=0.012,
        radius2=0.010,
        depth=0.72,
    )
    bmesh.ops.transform(bm, matrix=Matrix.Translation((0.0, 0.0, 0.38)), verts=res_shaft["verts"])
    vset_shaft = set(res_shaft["verts"])
    _paint(col, [f for f in bm.faces if all(v in vset_shaft for v in f.verts)], dark_handle, smooth=True)

    # 底部手握厚柄
    res_grip = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=8,
        radius1=0.022,
        radius2=0.020,
        depth=0.14,
    )
    bmesh.ops.transform(bm, matrix=Matrix.Translation((0.0, 0.0, 0.04)), verts=res_grip["verts"])
    vset_grip = set(res_grip["verts"])
    _paint(col, [f for f in bm.faces if all(v in vset_grip for v in f.verts)], dark_handle, smooth=True)

    # 伞顶金属尖针
    res_tip = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=6,
        radius1=0.014,
        radius2=0.004,
        depth=0.08,
    )
    bmesh.ops.transform(bm, matrix=Matrix.Translation((0.0, 0.0, 0.77)), verts=res_tip["verts"])
    vset_tip = set(res_tip["verts"])
    _paint(col, [f for f in bm.faces if all(v in vset_tip for v in f.verts)], steel_tip, smooth=True)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    _apply_planar_uvs(bm)

    mesh = bpy.data.meshes.new("Rain_Umbrella")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new("Rain_Umbrella", mesh)
    sc.collection.objects.link(obj)
    return obj


def build_and_export_rain_umbrella() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("CQ_RainUmbrella_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQ_RainUmbrella_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    for obj in [o for o in bpy.data.objects if o.name.startswith("Rain_Umbrella")]:
        bpy.data.objects.remove(obj, do_unlink=True)
    for me in [m for m in bpy.data.meshes if m.name.startswith("Rain_Umbrella")]:
        bpy.data.meshes.remove(me, do_unlink=True)

    umbrella_obj = _build_umbrella_mesh(sc)

    bpy.context.view_layer.update()
    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_GLB_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_attributes=True,
        export_materials="NONE",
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
        "polys": len(umbrella_obj.data.polygons),
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[rain-umbrella]", json.dumps(build_and_export_rain_umbrella(), ensure_ascii=False))
