"""
Blender 5.1 重庆市树「黄桷树」高精写实植物与山坡灌木丛自动化雕刻脚本
输出单文件 huangjue_tree_raw.glb（含 3 个独立单材质节点，供前端 InstancedMesh 零额外 Draw Call 合批）：
- Huangjue_Trunk：板根基座 + 扭曲粗壮主干 + 5 支主枝 + 10 支次级分叉 + 标志性垂挂气生根（含完整顺枝条 UVMap）
- Huangjue_Canopy：22 簇平滑细分、有机起伏的伞状多层次浓密叶冠，烘焙由内向外/由底至顶的植物 AO 顶点色（Col）与叶纹 UV
- Huangjue_Shrub：亚热带山城低矮灌木丛（用于点缀索道山坡、李子坝草坡、江北嘴江岸与行道绿化带）
"""

import json
import math
import struct
from pathlib import Path
import bmesh
import bpy
from mathutils import Vector


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "huangjue_tree_raw.glb"


def _hash3(x: float, y: float, z: float) -> float:
    v = math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453
    return v - math.floor(v)


def _add_organic_tube(
    bm: bmesh.types.BMesh,
    uv_layer,
    spine: list[tuple[Vector, float]],
    radial_segs: int,
    flute_amp: float = 0.0,
    flute_freq: int = 5,
    uv_scale_v: float = 0.55,
) -> None:
    """沿三维空间骨骼样条放样有机变径树干/树枝，支持板根凹槽起伏并生成连续无接缝柱面 UV"""
    rings: list[list[bmesh.types.BMVert]] = []
    cum_len = 0.0
    v_coords: list[float] = []
    prev_ref = Vector((1.0, 0.0, 0.0))

    for i, (center, rad) in enumerate(spine):
        if i > 0:
            cum_len += (center - spine[i - 1][0]).length
        v_coords.append(cum_len * uv_scale_v)

        if i == 0:
            tan = (spine[1][0] - center).normalized()
        elif i == len(spine) - 1:
            tan = (center - spine[i - 1][0]).normalized()
        else:
            tan = (spine[i + 1][0] - spine[i - 1][0]).normalized()

        if abs(tan.dot(prev_ref)) > 0.92:
            prev_ref = Vector((0.0, 1.0, 0.0))
        binorm = tan.cross(prev_ref).normalized()
        norm = binorm.cross(tan).normalized()
        prev_ref = norm

        ring: list[bmesh.types.BMVert] = []
        # 根部向下柔和放大板根凹槽起伏
        flute_weight = max(0.0, 1.0 - i / max(1.0, len(spine) * 0.45)) if flute_amp > 0.0 else 0.0
        for s in range(radial_segs):
            ang = (2.0 * math.pi * s) / radial_segs
            r_mod = 1.0 + flute_weight * flute_amp * math.cos(ang * flute_freq + i * 0.25)
            local_r = rad * r_mod
            pt = center + (norm * math.cos(ang) + binorm * math.sin(ang)) * local_r
            ring.append(bm.verts.new(pt))
        rings.append(ring)

    for r_i in range(len(rings) - 1):
        r0, r1 = rings[r_i], rings[r_i + 1]
        v0, v1 = v_coords[r_i], v_coords[r_i + 1]
        for s in range(radial_segs):
            ns = (s + 1) % radial_segs
            u0 = s / radial_segs
            u1 = (s + 1) / radial_segs
            f = bm.faces.new((r0[s], r0[ns], r1[ns], r1[s]))
            f.smooth = True
            for loop, uv in zip(f.loops, ((u0, v0), (u1, v0), (u1, v1), (u0, v1))):
                loop[uv_layer].uv = uv

    # 顶部小端封口避免空洞
    top_ring = rings[-1]
    top_center = bm.verts.new(spine[-1][0])
    for s in range(radial_segs):
        ns = (s + 1) % radial_segs
        f = bm.faces.new((top_ring[s], top_ring[ns], top_center))
        f.smooth = True


def _add_organic_foliage_lobe(
    bm: bmesh.types.BMesh,
    uv_layer,
    col_layer,
    center: tuple[float, float, float],
    radii: tuple[float, float, float],
    subdivisions: int,
    seed: float,
    z_min: float,
    z_max: float,
    crown_center: tuple[float, float, float],
) -> None:
    """生成平滑细分、多层谐波有机起伏的枝叶团簇，并烘焙深绿内阴影至向阳嫩绿的立体植物 AO 顶点色"""
    res = bmesh.ops.create_icosphere(bm, subdivisions=subdivisions, radius=1.0)
    verts = res["verts"]
    cx, cy, cz = center
    rx, ry, rz = radii
    ccx, ccy, ccz = crown_center

    for v in verts:
        nx, ny, nz = v.co.x, v.co.y, v.co.z
        # 双频有机叶片团簇起伏，彻底消除规整球体与生硬尖角多面体感
        w1 = math.sin(nx * 3.7 + seed * 1.9) * math.cos(ny * 3.5 - seed * 1.3) * math.sin(nz * 4.1 + seed)
        w2 = (_hash3(nx * 5.0 + seed, ny * 5.0 - seed, nz * 5.0 + seed) - 0.5) * 0.16
        disp = 1.0 + w1 * 0.17 + w2
        # 底部微平展模拟黄桷树宽阔伞盖自然下垂感
        z_squash = 0.78 if nz < 0.0 else 1.04
        v.co = Vector((cx + nx * rx * disp, cy + ny * ry * disp, cz + nz * rz * z_squash * disp))

    vert_set = set(verts)
    deep_shade = (0.10, 0.24, 0.14)
    mid_leaf = (0.20, 0.42, 0.21)
    sun_crown = (0.38, 0.59, 0.26)
    warm_tip = (0.48, 0.65, 0.29)

    for f in bm.faces:
        if not all(v in vert_set for v in f.verts):
            continue
        f.smooth = True
        for loop in f.loops:
            co = loop.vert.co
            # 球面展开连续叶纹 UV
            loop[uv_layer].uv = (co.x * 0.48 + co.y * 0.24, co.z * 0.48 + co.y * 0.36)

            # 结合全局冠高、外廓距离与局部朝上法向合成柔和逼真的树冠立体明暗
            h_norm = max(0.0, min(1.0, (co.z - z_min) / max(0.2, z_max - z_min)))
            outer_d = math.hypot(co.x - ccx, co.y - ccy)
            outer_ao = max(0.0, min(1.0, outer_d / 3.2))
            local_up = max(0.0, min(1.0, (co.z - cz) / max(0.2, rz) * 0.5 + 0.5))
            tone = h_norm * 0.56 + local_up * 0.28 + outer_ao * 0.16
            jitter = (_hash3(co.x * 2.1, co.y * 2.1, co.z * 2.1) - 0.5) * 0.08
            t = max(0.0, min(1.0, tone + jitter))

            if t < 0.42:
                k = t / 0.42
                r = deep_shade[0] + (mid_leaf[0] - deep_shade[0]) * k
                g = deep_shade[1] + (mid_leaf[1] - deep_shade[1]) * k
                b = deep_shade[2] + (mid_leaf[2] - deep_shade[2]) * k
            elif t < 0.78:
                k = (t - 0.42) / 0.36
                r = mid_leaf[0] + (sun_crown[0] - mid_leaf[0]) * k
                g = mid_leaf[1] + (sun_crown[1] - mid_leaf[1]) * k
                b = mid_leaf[2] + (sun_crown[2] - mid_leaf[2]) * k
            else:
                k = (t - 0.78) / 0.22
                r = sun_crown[0] + (warm_tip[0] - sun_crown[0]) * k
                g = sun_crown[1] + (warm_tip[1] - sun_crown[1]) * k
                b = sun_crown[2] + (warm_tip[2] - sun_crown[2]) * k
            loop[col_layer] = (r, g, b, 1.0)


def _build_huangjue_trunk(sc: bpy.types.Scene) -> bpy.types.Object:
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")

    # 粗壮带板根的黄桷树主干（根部深插 -0.45m 适应山城陡坡）
    main_spine = [
        (Vector((0.0, 0.0, -0.45)), 0.56),
        (Vector((0.02, -0.01, 0.15)), 0.45),
        (Vector((0.05, 0.03, 0.95)), 0.36),
        (Vector((0.03, 0.06, 1.85)), 0.31),
        (Vector((-0.02, 0.04, 2.75)), 0.27),
        (Vector((-0.04, 0.02, 3.45)), 0.21),
    ]
    _add_organic_tube(bm, uv_layer, main_spine, radial_segs=12, flute_amp=0.22, flute_freq=5, uv_scale_v=0.45)

    # 5 条有力伸展的主枝 + 每条主枝再分叉出 2 条次级枝条撑起宽大伞盖
    limb_specs = [
        (0.15, 2.55, 2.55, 2.15, 0.17),
        (1.42, 2.65, 2.45, 2.25, 0.16),
        (2.68, 2.50, 2.60, 2.05, 0.16),
        (3.95, 2.72, 2.35, 2.20, 0.15),
        (5.18, 2.58, 2.40, 2.10, 0.15),
    ]
    for idx, (azim, start_z, reach, rise, base_r) in enumerate(limb_specs):
        ca, sa = math.cos(azim), math.sin(azim)
        p0 = Vector((ca * 0.12, sa * 0.12, start_z))
        p1 = Vector((ca * reach * 0.42, sa * reach * 0.42, start_z + rise * 0.48))
        p2 = Vector((ca * reach * 0.80, sa * reach * 0.80, start_z + rise * 0.82))
        p3 = Vector((ca * reach, sa * reach, start_z + rise))
        _add_organic_tube(
            bm,
            uv_layer,
            [(p0, base_r), (p1, base_r * 0.78), (p2, base_r * 0.56), (p3, base_r * 0.32)],
            radial_segs=8,
            uv_scale_v=0.65,
        )

        # 次级双分叉枝条
        for side in (-1.0, 1.0):
            sub_ang = azim + side * 0.56
            sca, ssa = math.cos(sub_ang), math.sin(sub_ang)
            sp0 = p1.lerp(p2, 0.55)
            sp1 = sp0 + Vector((sca * 0.78, ssa * 0.78, 0.55))
            sp2 = sp0 + Vector((sca * 1.45, ssa * 1.45, 0.92))
            _add_organic_tube(
                bm,
                uv_layer,
                [(sp0, base_r * 0.52), (sp1, base_r * 0.34), (sp2, base_r * 0.18)],
                radial_segs=6,
                uv_scale_v=0.8,
            )

        # 黄桷树标志性垂挂气生根须（从主枝中段自然垂落）
        root_start = p0.lerp(p1, 0.78)
        root_drop = 1.15 + (idx % 3) * 0.38
        r_mid = root_start + Vector((ca * 0.08, sa * 0.08, -root_drop * 0.55))
        r_end = root_start + Vector((ca * 0.03, sa * 0.03, -root_drop))
        _add_organic_tube(
            bm,
            uv_layer,
            [(root_start, 0.034), (r_mid, 0.022), (r_end, 0.012)],
            radial_segs=5,
            uv_scale_v=1.2,
        )

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("Huangjue_Trunk_Mesh")
    bm.to_mesh(me)
    bm.free()
    obj = bpy.data.objects.new("Huangjue_Trunk", me)
    sc.collection.objects.link(obj)
    return obj


def _build_huangjue_canopy(sc: bpy.types.Scene) -> bpy.types.Object:
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    col_layer = bm.loops.layers.color.new("Col")

    # 20 簇错落丰满的黄桷树宽阔伞冠（核心穹顶 + 外环下垂枝叶群 + 顶冠向阳嫩芽簇）
    lobes: list[tuple[tuple[float, float, float], tuple[float, float, float], int]] = [
        # 核心厚实伞盖与顶冠
        ((0.0, 0.0, 5.75), (2.25, 2.20, 1.28), 2),
        ((0.25, -0.15, 6.55), (1.72, 1.65, 0.98), 2),
        ((-0.85, 0.55, 6.22), (1.48, 1.42, 0.88), 2),
        ((0.95, 0.45, 6.12), (1.42, 1.38, 0.86), 2),
        # 外环宽阔展翼叶簇（对应 5 条主枝外延，形成重庆街头浓荫遮日伞形）
        ((2.25, 0.35, 5.15), (1.68, 1.58, 1.02), 2),
        ((1.45, 1.85, 5.22), (1.62, 1.54, 0.98), 2),
        ((-0.45, 2.28, 5.12), (1.66, 1.56, 1.00), 2),
        ((-2.10, 1.15, 5.08), (1.70, 1.58, 1.02), 2),
        ((-2.05, -1.05, 5.02), (1.65, 1.56, 0.98), 2),
        ((-0.42, -2.20, 5.18), (1.68, 1.56, 1.00), 2),
        ((1.55, -1.68, 5.06), (1.62, 1.52, 0.98), 2),
        # 下沿自然微垂细碎枝叶群（增加剪影层次感，打破规则圆盘轮廓）
        ((2.85, -0.55, 4.62), (1.18, 1.12, 0.74), 2),
        ((2.15, 1.35, 4.68), (1.15, 1.10, 0.72), 2),
        ((0.55, 2.72, 4.58), (1.22, 1.12, 0.74), 2),
        ((-1.45, 2.28, 4.64), (1.16, 1.10, 0.72), 2),
        ((-2.78, 0.15, 4.56), (1.20, 1.14, 0.74), 2),
        ((-1.78, -2.05, 4.60), (1.18, 1.10, 0.72), 2),
        ((0.68, -2.62, 4.64), (1.22, 1.14, 0.74), 2),
        ((0.0, 0.0, 4.65), (1.85, 1.80, 0.86), 2),
    ]

    for idx, (center, radii, sub) in enumerate(lobes):
        _add_organic_foliage_lobe(
            bm, uv_layer, col_layer, center, radii, sub, idx * 3.17 + 1.1, 3.8, 7.5, (0.0, 0.0, 5.5)
        )

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("Huangjue_Canopy_Mesh")
    bm.to_mesh(me)
    bm.free()
    obj = bpy.data.objects.new("Huangjue_Canopy", me)
    sc.collection.objects.link(obj)
    return obj


def _build_hillside_shrub(sc: bpy.types.Scene) -> bpy.types.Object:
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    col_layer = bm.loops.layers.color.new("Col")

    # 7 簇错落圆润亚热带山城灌木丛（底部微嵌坡 -0.15m 杜绝斜坡悬空）
    shrub_lobes = [
        ((0.0, 0.0, 0.46), (0.82, 0.76, 0.56)),
        ((0.66, 0.24, 0.34), (0.58, 0.54, 0.44)),
        ((-0.62, 0.30, 0.36), (0.60, 0.56, 0.45)),
        ((0.28, -0.58, 0.32), (0.56, 0.52, 0.42)),
        ((-0.44, -0.48, 0.34), (0.58, 0.54, 0.44)),
        ((0.12, 0.56, 0.38), (0.55, 0.52, 0.43)),
        ((-0.08, 0.06, 0.72), (0.52, 0.48, 0.38)),
    ]
    for idx, (center, radii) in enumerate(shrub_lobes):
        _add_organic_foliage_lobe(
            bm, uv_layer, col_layer, center, radii, 2, idx * 4.21 + 7.3, -0.1, 1.15, (0.0, 0.0, 0.45)
        )

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("Huangjue_Shrub_Mesh")
    bm.to_mesh(me)
    bm.free()
    obj = bpy.data.objects.new("Huangjue_Shrub", me)
    sc.collection.objects.link(obj)
    return obj


def build_and_export_huangjue_tree() -> dict:
    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("HuangjueTree_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("HuangjueTree_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    for stale_name in ("Huangjue_Trunk", "Huangjue_Canopy", "Huangjue_Shrub"):
        stale = bpy.data.objects.get(stale_name)
        if stale is not None:
            bpy.data.objects.remove(stale, do_unlink=True)

    trunk = _build_huangjue_trunk(sc)
    canopy = _build_huangjue_canopy(sc)
    shrub = _build_hillside_shrub(sc)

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
        "trunkPolys": len(trunk.data.polygons),
        "canopyPolys": len(canopy.data.polygons),
        "shrubPolys": len(shrub.data.polygons),
        "nodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[huangjue-tree]", json.dumps(build_and_export_huangjue_tree(), ensure_ascii=False))
