"""
Blender 5.1 重庆山城硬派 4×4 越野 SUV（cq_offroad_suv_raw.glb）高精曲面自动化建模脚本
采用多截面放样硬派宽体车身、力量感隆起引擎盖与散热鳃、半透明座舱内构（双联屏中控/方向盘/双桶椅/后排）、
6 辐防脱越野轮毂+胎块纹+钻孔刹车盘/红卡钳、全尺寸外挂备胎、钢制绞盘前杠、探险行李架四联射灯与独立 A 柱铰链车门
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
RAW_GLB_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_offroad_suv_raw.glb"
PLATE_TEX_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_offroad_plate_tex.png"

HINGE_LEFT_BLENDER = (0.96, -0.78, 0.22)
HINGE_RIGHT_BLENDER = (-0.96, -0.78, 0.22)


def _generate_plate_texture() -> Path:
    if PLATE_TEX_PATH.exists():
        return PLATE_TEX_PATH
    from PIL import Image, ImageDraw, ImageFont

    PLATE_TEX_PATH.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (256, 84), (24, 82, 178))
    draw = ImageDraw.Draw(img)
    draw.rectangle([4, 4, 251, 79], outline=(235, 242, 255), width=3)
    font = None
    for p in (Path("C:/Windows/Fonts/msyhbd.ttc"), Path("C:/Windows/Fonts/simhei.ttf")):
        if p.exists():
            font = ImageFont.truetype(str(p), 40)
            break
    draw.text((22, 18), "渝A·8844X", fill=(248, 252, 255), font=font)
    img.save(PLATE_TEX_PATH, optimize=True)
    return PLATE_TEX_PATH


def _make_pbr_mat(
    name: str,
    rgba: tuple[float, float, float, float],
    roughness: float,
    metallic: float,
    emission: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
    coat_weight: float = 0.0,
    image_path: Path | None = None,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs and coat_weight > 0.0:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
        bsdf.inputs["Coat Roughness"].default_value = 0.09
    if alpha < 0.99:
        bsdf.inputs["Alpha"].default_value = alpha
        if hasattr(mat, "blend_method"):
            mat.blend_method = "BLEND"
    if image_path is not None and image_path.exists():
        tex_node = nodes.new("ShaderNodeTexImage")
        img_data = bpy.data.images.load(str(image_path), check_existing=True)
        img_data.pack()
        tex_node.image = img_data
        links.new(tex_node.outputs["Color"], bsdf.inputs["Base Color"])
    if emission is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = emission
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def _add_box(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    size: tuple[float, float, float],
    mat_idx: int,
    bevel: float = 0.0,
    segments: int = 3,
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
            segments=segments,
            affect="EDGES",
            clamp_overlap=True,
        )
        for f in bev.get("faces", []):
            f.material_index = mat_idx
            f.smooth = True


def _add_cylinder(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    radius: float,
    depth: float,
    segments: int,
    rot_euler: tuple[float, float, float],
    mat_idx: int,
    radius2: float | None = None,
) -> None:
    r2 = radius if radius2 is None else radius2
    res = bmesh.ops.create_cone(
        bm, cap_ends=True, cap_tris=False, segments=segments, radius1=radius, radius2=r2, depth=depth
    )
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)
    bmesh.ops.transform(bm, matrix=trans_m @ rot_m, verts=res["verts"])
    vset = set(res["verts"])
    for f in bm.faces:
        if all(v in vset for v in f.verts):
            f.material_index = mat_idx
            f.smooth = True


def _add_uv_quad(
    bm: bmesh.types.BMesh,
    uv_layer,
    p0: tuple[float, float, float],
    p1: tuple[float, float, float],
    p2: tuple[float, float, float],
    p3: tuple[float, float, float],
    mat_idx: int,
) -> None:
    verts = [bm.verts.new(p) for p in (p0, p1, p2, p3)]
    f = bm.faces.new(verts)
    f.material_index = mat_idx
    f.smooth = False
    for loop, uv in zip(f.loops, ((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0))):
        loop[uv_layer].uv = uv


def _add_lofted_shell(
    bm: bmesh.types.BMesh,
    sections: list[tuple[float, list[tuple[float, float]]]],
    ring_mats: list[int],
    cap_front_mat: int,
    cap_rear_mat: int,
) -> None:
    rings = [[bm.verts.new((x, y_pos, z)) for x, z in pts] for y_pos, pts in sections]
    n = len(sections[0][1])
    for r_i in range(len(rings) - 1):
        r0, r1 = rings[r_i], rings[r_i + 1]
        for i in range(n):
            ni = (i + 1) % n
            f = bm.faces.new((r0[i], r0[ni], r1[ni], r1[i]))
            f.material_index = ring_mats[i]
            f.smooth = True
    for ring, invert, cap_mat in ((rings[0], True, cap_front_mat), (rings[-1], False, cap_rear_mat)):
        cx = sum(v.co.x for v in ring) / len(ring)
        cy = sum(v.co.y for v in ring) / len(ring)
        cz = sum(v.co.z for v in ring) / len(ring)
        cv = bm.verts.new((cx, cy, cz))
        for i in range(n):
            ni = (i + 1) % n
            tri = (ring[ni], ring[i], cv) if invert else (ring[i], ring[ni], cv)
            f = bm.faces.new(tri)
            f.material_index = cap_mat
            f.smooth = True


def _suv_lower_profile(half_w: float, z_bot: float, z_shoulder: float, z_hood: float) -> list[tuple[float, float]]:
    return [
        (-half_w * 0.78, z_bot),
        (half_w * 0.78, z_bot),
        (half_w * 0.96, z_bot + 0.14),
        (half_w, z_bot + 0.38),
        (half_w * 0.98, z_shoulder),
        (half_w * 0.84, z_hood),
        (0.0, z_hood + 0.04),
        (-half_w * 0.84, z_hood),
        (-half_w * 0.98, z_shoulder),
        (-half_w, z_bot + 0.38),
        (-half_w * 0.96, z_bot + 0.14),
    ]


def _add_at_wheel_detailed(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    radius: float,
    width: float,
    rot_euler: tuple[float, float, float],
    tire_idx: int,
    rim_idx: int,
    alloy_idx: int,
    caliper_idx: int,
    include_brake: bool = True,
) -> None:
    """高精度全地形 AT 越野胎（圆润胎壁 + 24 块胎肩咬地花纹 + 6 辐枪灰防脱轮毂 + 12 颗防脱螺栓 + 钻孔刹车盘/红卡钳）"""
    local_bm = bmesh.new()
    hw = width * 0.5
    r_rim = radius * 0.54
    segs = 28
    profile = [
        (-hw * 0.78, r_rim),
        (-hw * 0.98, r_rim + (radius - r_rim) * 0.38),
        (-hw, radius * 0.93),
        (-hw * 0.82, radius),
        (0.0, radius * 1.015),
        (hw * 0.82, radius),
        (hw, radius * 0.93),
        (hw * 0.98, r_rim + (radius - r_rim) * 0.38),
        (hw * 0.78, r_rim),
    ]
    rings = []
    for s in range(segs):
        ang = (2.0 * math.pi * s) / segs
        ca, sa = math.cos(ang), math.sin(ang)
        rings.append([local_bm.verts.new((px, ca * pr, sa * pr)) for px, pr in profile])
    pn = len(profile)
    for s in range(segs):
        ns = (s + 1) % segs
        for i in range(pn - 1):
            f = local_bm.faces.new((rings[s][i], rings[ns][i], rings[ns][i + 1], rings[s][i + 1]))
            f.material_index = tire_idx
            f.smooth = True

    # 外圈 20 块全地形深花纹胎肩块
    for k in range(20):
        ang = (2.0 * math.pi * k) / 20.0
        cy = math.cos(ang) * (radius * 0.96)
        cz = math.sin(ang) * (radius * 0.96)
        _add_box(
            local_bm,
            (0.0, cy, cz),
            (width * 0.88, 0.055, 0.042),
            tire_idx,
            bevel=0.008,
            segments=1,
            rot_euler=(ang, 0.0, 0.0),
        )

    # 枪灰深凹轮毂桶 + 防脱外环 + 6 辐星形轮辐 + 中心轴盖
    _add_cylinder(local_bm, (0.0, 0.0, 0.0), r_rim * 1.02, width * 0.64, 24, (0.0, math.pi * 0.5, 0.0), rim_idx)
    _add_cylinder(local_bm, (0.0, 0.0, 0.0), r_rim * 0.36, width * 0.84, 16, (0.0, math.pi * 0.5, 0.0), alloy_idx)
    for side in (-1.0, 1.0):
        for k in range(6):
            ang = (2.0 * math.pi * k) / 6.0
            sy = math.cos(ang) * (r_rim * 0.58)
            sz = math.sin(ang) * (r_rim * 0.58)
            _add_box(
                local_bm,
                (side * hw * 0.64, sy, sz),
                (0.055, r_rim * 0.66, 0.068),
                rim_idx,
                bevel=0.01,
                segments=1,
                rot_euler=(ang, 0.0, 0.0),
            )
        for k in range(12):
            ang = (2.0 * math.pi * k) / 12.0
            by = math.cos(ang) * (r_rim * 0.94)
            bz = math.sin(ang) * (r_rim * 0.94)
            _add_cylinder(local_bm, (side * hw * 0.72, by, bz), 0.015, 0.03, 6, (0.0, math.pi * 0.5, 0.0), alloy_idx)

    if include_brake:
        _add_cylinder(local_bm, (0.0, 0.0, 0.0), r_rim * 0.76, 0.04, 20, (0.0, math.pi * 0.5, 0.0), alloy_idx)
        _add_box(local_bm, (0.0, -r_rim * 0.52, r_rim * 0.32), (0.09, 0.14, 0.18), caliper_idx, bevel=0.015, segments=1)

    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    trans_m = Matrix.Translation(center)
    bmesh.ops.transform(local_bm, matrix=trans_m @ rot_m, verts=local_bm.verts)

    vert_map = [bm.verts.new(v.co) for v in local_bm.verts]
    local_bm.verts.index_update()
    for f in local_bm.faces:
        nf = bm.faces.new([vert_map[v.index] for v in f.verts])
        nf.material_index = f.material_index
        nf.smooth = f.smooth
    local_bm.free()


def _build_offroad_door(
    sc: bpy.types.Scene,
    name: str,
    hinge: tuple[float, float, float],
    is_left: bool,
    mats: list[bpy.types.Material],
) -> bpy.types.Object:
    bm = bmesh.new()
    sign = 1.0 if is_left else -1.0
    # 雕塑感门板（带腰线凸脊 + 下部防擦护板 + 内饰板）
    _add_box(bm, (sign * 0.01, 0.54, 0.02), (0.095, 1.06, 0.74), 0, bevel=0.032, segments=3)
    _add_box(bm, (sign * 0.048, 0.54, 0.28), (0.03, 1.04, 0.07), 0, bevel=0.012, segments=2)
    _add_box(bm, (sign * 0.035, 0.54, -0.26), (0.10, 1.06, 0.18), 1, bevel=0.022, segments=2)
    # 车窗框与半透明侧窗玻璃
    _add_box(bm, (sign * -0.02, 0.54, 0.62), (0.045, 0.94, 0.52), 2)
    _add_box(bm, (sign * -0.02, 0.04, 0.62), (0.085, 0.085, 0.58), 1, bevel=0.015, segments=2)
    _add_box(bm, (sign * -0.02, 1.04, 0.62), (0.085, 0.085, 0.58), 1, bevel=0.015, segments=2)
    _add_box(bm, (sign * -0.02, 0.54, 0.92), (0.09, 1.08, 0.08), 0, bevel=0.02, segments=2)
    # 双支架硬派越野外后视镜 + 镜片 + 粗壮拉丝门把手 + 外露合页
    _add_box(bm, (sign * 0.17, 0.20, 0.46), (0.20, 0.13, 0.18), 1, bevel=0.035, segments=2)
    _add_box(bm, (sign * 0.18, 0.26, 0.46), (0.15, 0.02, 0.13), 3)
    _add_box(bm, (sign * 0.08, 0.18, 0.42), (0.12, 0.06, 0.05), 1)
    _add_box(bm, (sign * 0.07, 0.86, 0.24), (0.045, 0.20, 0.05), 3, bevel=0.01, segments=1)
    for hz in (-0.08, 0.22):
        _add_box(bm, (sign * 0.055, 0.03, hz), (0.03, 0.08, 0.04), 1)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new(f"{name}_Mesh")
    bm.to_mesh(me)
    bm.free()
    for m in mats:
        me.materials.append(m)
    obj = bpy.data.objects.new(name, me)
    obj.location = hinge
    sc.collection.objects.link(obj)
    return obj


def build_and_export_cq_offroad_suv() -> dict:
    plate_path = _generate_plate_texture()

    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    old = bpy.data.scenes.get("CQOffroadSUV_Scene")
    if old is not None:
        if prev_scene == old:
            prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
            if bpy.context.window:
                bpy.context.window.scene = prev_scene
        bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQOffroadSUV_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc

    for stale_name in (
        "Chassis_Body",
        "Door_L",
        "Door_R",
        "Lamp_Headlights",
        "Lamp_Brakelights",
        "Wheel_Unit_L",
        "Wheel_Unit_R",
    ):
        stale = bpy.data.objects.get(stale_name)
        if stale is not None:
            bpy.data.objects.remove(stale, do_unlink=True)

    # 材质槽: 0=paint_olive, 1=cladding, 2=glass(半透明看内饰), 3=alloy, 4=amber, 5=tire,
    #         6=gunmetal_rim, 7=caliper_red, 8=interior_tan, 9=screen_glow, 10=plate_tex
    mats_dict = {
        "paint": _make_pbr_mat("Mat_Offroad_OliveSlate", (0.19, 0.27, 0.23, 1.0), 0.22, 0.52, coat_weight=0.75),
        "cladding": _make_pbr_mat("Mat_Offroad_Cladding", (0.055, 0.06, 0.068, 1.0), 0.72, 0.14),
        "glass": _make_pbr_mat("Mat_Offroad_Glass", (0.04, 0.07, 0.10, 1.0), 0.06, 0.32, alpha=0.42, coat_weight=0.8),
        "alloy": _make_pbr_mat("Mat_Offroad_Alloy", (0.76, 0.80, 0.84, 1.0), 0.20, 0.90),
        "amber": _make_pbr_mat(
            "Mat_Offroad_Amber", (0.96, 0.52, 0.05, 1.0), 0.30, 0.35, emission=(1.0, 0.52, 0.04, 1.0), emission_strength=0.45
        ),
        "tire": _make_pbr_mat("Mat_Offroad_Tire", (0.042, 0.045, 0.052, 1.0), 0.78, 0.05),
        "rim": _make_pbr_mat("Mat_Offroad_GunmetalRim", (0.20, 0.22, 0.25, 1.0), 0.26, 0.86),
        "caliper": _make_pbr_mat("Mat_Offroad_RedCaliper", (0.82, 0.09, 0.09, 1.0), 0.28, 0.45),
        "interior": _make_pbr_mat("Mat_Offroad_TanLeather", (0.34, 0.21, 0.13, 1.0), 0.68, 0.05),
        "screen": _make_pbr_mat(
            "Mat_Offroad_Cluster", (0.15, 0.55, 0.85, 1.0), 0.2, 0.1, emission=(0.24, 0.68, 1.0, 1.0), emission_strength=1.4
        ),
        "plate": _make_pbr_mat("Mat_Offroad_Plate", (1.0, 1.0, 1.0, 1.0), 0.34, 0.16, image_path=plate_path),
        "headlamp": _make_pbr_mat(
            "Mat_Offroad_Headlamp",
            (1.0, 0.98, 0.90, 1.0),
            0.10,
            0.12,
            emission=(1.0, 0.95, 0.82, 1.0),
            emission_strength=2.8,
        ),
        "taillamp": _make_pbr_mat(
            "Mat_Offroad_Taillamp",
            (0.96, 0.11, 0.13, 1.0),
            0.14,
            0.12,
            emission=(1.0, 0.14, 0.14, 1.0),
            emission_strength=2.4,
        ),
    }
    body_mats = [
        mats_dict["paint"],
        mats_dict["cladding"],
        mats_dict["glass"],
        mats_dict["alloy"],
        mats_dict["amber"],
        mats_dict["tire"],
        mats_dict["rim"],
        mats_dict["caliper"],
        mats_dict["interior"],
        mats_dict["screen"],
        mats_dict["plate"],
    ]

    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")

    # 多截面放样硬派宽体下车身（微收前鼻、饱满轮肩、方正收尾）
    lower_sections = [
        (-2.22, _suv_lower_profile(0.84, -0.14, 0.44, 0.52)),
        (-2.06, _suv_lower_profile(0.93, -0.22, 0.50, 0.58)),
        (-1.05, _suv_lower_profile(0.96, -0.24, 0.54, 0.60)),
        (0.00, _suv_lower_profile(0.96, -0.24, 0.54, 0.58)),
        (1.65, _suv_lower_profile(0.96, -0.24, 0.54, 0.58)),
        (2.14, _suv_lower_profile(0.92, -0.20, 0.52, 0.56)),
        (2.24, _suv_lower_profile(0.84, -0.16, 0.48, 0.52)),
    ]
    lower_mats = [1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1]
    _add_lofted_shell(bm, lower_sections, lower_mats, 0, 0)

    # 雕塑感力量引擎盖隆起 + 两侧散热风口
    _add_box(bm, (0.0, -1.52, 0.61), (1.28, 1.24, 0.09), 0, bevel=0.04, segments=3)
    for sx in (-0.72, 0.72):
        _add_box(bm, (sx, -1.36, 0.59), (0.18, 0.34, 0.04), 1, bevel=0.01, segments=1)

    # 硬派悬浮平顶车顶 + A/B/C/D 粗壮防滚柱 + 半透明全景座舱
    _add_box(bm, (0.0, 0.54, 1.20), (1.72, 2.52, 0.14), 0, bevel=0.05, segments=3)
    for sx in (-0.84, 0.84):
        _add_box(bm, (sx, -0.78, 0.88), (0.09, 0.11, 0.66), 1, bevel=0.02, segments=2, rot_euler=(0.24, 0.0, 0.0))
        _add_box(bm, (sx, 0.34, 0.88), (0.09, 0.12, 0.64), 1, bevel=0.02, segments=2)
        _add_box(bm, (sx, 1.22, 0.88), (0.10, 0.16, 0.64), 0, bevel=0.02, segments=2)
        _add_box(bm, (sx, 1.84, 0.88), (0.10, 0.14, 0.64), 0, bevel=0.02, segments=2)
    # 前后倾挡风玻璃 + 后部侧窗 + 尾门玻璃
    _add_box(bm, (0.0, -0.76, 0.88), (1.62, 0.06, 0.62), 2, rot_euler=(0.25, 0.0, 0.0))
    for sx in (-0.85, 0.85):
        _add_box(bm, (sx, 0.78, 0.88), (0.05, 0.82, 0.52), 2)
        _add_box(bm, (sx, 1.54, 0.88), (0.05, 0.52, 0.50), 2)
    _add_box(bm, (0.0, 1.92, 0.88), (1.52, 0.06, 0.50), 2)

    # 精细内饰座舱（中控台 + 发光双联仪表屏 + 三辐方向盘 + 双真皮桶椅 + 后排座椅）
    _add_box(bm, (0.0, -0.58, 0.56), (1.54, 0.44, 0.34), 1, bevel=0.04, segments=2)
    _add_box(bm, (0.12, -0.36, 0.68), (0.86, 0.04, 0.18), 9)
    _add_cylinder(bm, (0.42, -0.22, 0.66), 0.18, 0.035, 16, (0.42, 0.0, 0.0), 1)
    _add_box(bm, (0.0, 0.10, 0.38), (0.28, 1.15, 0.24), 1, bevel=0.03, segments=1)
    for sx in (-0.44, 0.44):
        _add_box(bm, (sx, 0.16, 0.34), (0.50, 0.50, 0.14), 8, bevel=0.03, segments=2)
        _add_box(bm, (sx, 0.38, 0.68), (0.48, 0.14, 0.58), 8, bevel=0.03, segments=2)
        _add_box(bm, (sx, 0.40, 1.04), (0.24, 0.11, 0.18), 8, bevel=0.03, segments=2)
    _add_box(bm, (0.0, 1.12, 0.36), (1.38, 0.50, 0.16), 8, bevel=0.03, segments=2)
    _add_box(bm, (0.0, 1.36, 0.68), (1.38, 0.14, 0.56), 8, bevel=0.03, segments=2)

    # 钢制越野竞技前杠 + 护牛杠 + 铝制下护板 + 竖条进气中网 + 琥珀色拖车钩 + 蓝牌照
    _add_box(bm, (0.0, -2.28, -0.02), (1.96, 0.28, 0.32), 1, bevel=0.05, segments=2)
    _add_box(bm, (0.0, -2.18, -0.22), (1.16, 0.34, 0.08), 3, bevel=0.02, segments=1, rot_euler=(0.35, 0.0, 0.0))
    # 管状前护杠
    _add_cylinder(bm, (0.0, -2.38, 0.38), 0.034, 1.04, 12, (0.0, math.pi * 0.5, 0.0), 1)
    for sx in (-0.52, 0.52):
        _add_cylinder(bm, (sx, -2.36, 0.22), 0.032, 0.36, 10, (0.0, 0.0, 0.0), 1)
        _add_box(bm, (sx, -2.42, -0.08), (0.10, 0.14, 0.09), 4, bevel=0.02, segments=1)
        _add_box(bm, (sx, 2.38, -0.06), (0.10, 0.14, 0.09), 4, bevel=0.02, segments=1)
    # 中网格栅框与横向拉丝饰条
    _add_box(bm, (0.0, -2.26, 0.30), (1.18, 0.12, 0.34), 1, bevel=0.03, segments=2)
    for gz in (0.20, 0.30, 0.40):
        _add_box(bm, (0.0, -2.33, gz), (1.02, 0.05, 0.035), 3, bevel=0.008, segments=1)
    _add_uv_quad(
        bm, uv_layer,
        (-0.24, -2.43, -0.10), (0.24, -2.43, -0.10), (0.24, -2.43, 0.04), (-0.24, -2.43, 0.04), 10,
    )
    _add_box(bm, (0.0, 2.26, -0.02), (1.94, 0.26, 0.30), 1, bevel=0.05, segments=2)
    # 双出镀铬排气管
    for sx in (-0.64, 0.64):
        _add_cylinder(bm, (sx, 2.34, -0.18), 0.048, 0.22, 12, (math.pi * 0.5, 0.0, 0.0), 3)

    # 弧形硬派宽体轮眉 + 重型管状防撞侧踏杠 + 高位涉水喉
    for sx in (-1.01, 1.01):
        _add_box(bm, (sx, 0.02, -0.22), (0.16, 1.88, 0.08), 1, bevel=0.02, segments=2)
        _add_cylinder(bm, (sx * 1.04, 0.02, -0.24), 0.034, 1.84, 10, (math.pi * 0.5, 0.0, 0.0), 1)
        for ay in (-1.48, 1.42):
            for k in range(6):
                ang = math.pi * (0.12 + 0.76 * k / 5.0)
                wy = ay - math.cos(ang) * 0.56
                wz = -0.22 + math.sin(ang) * 0.50
                _add_box(
                    bm,
                    (sx, wy, wz),
                    (0.18, 0.24, 0.12),
                    1,
                    bevel=0.025,
                    segments=2,
                    rot_euler=(ang - math.pi * 0.5, 0.0, 0.0),
                )
    _add_cylinder(bm, (-0.98, -0.78, 0.86), 0.052, 0.72, 12, (0.24, 0.0, 0.0), 1)
    _add_box(bm, (-0.98, -0.88, 1.22), (0.14, 0.18, 0.14), 1, bevel=0.025, segments=2)

    # 车顶管状探险行李架 + 橙色脱困板 + 车尾登顶爬梯
    for sx in (-0.70, 0.70):
        _add_cylinder(bm, (sx, 0.56, 1.32), 0.032, 2.26, 10, (math.pi * 0.5, 0.0, 0.0), 1)
    for ry in (-0.44, 0.22, 0.88, 1.54):
        _add_cylinder(bm, (0.0, ry, 1.32), 0.026, 1.44, 8, (0.0, math.pi * 0.5, 0.0), 1)
    _add_box(bm, (-0.36, 0.82, 1.37), (0.34, 1.08, 0.045), 4, bevel=0.01, segments=1)
    # 右后登顶爬梯
    for lx in (0.48, 0.78):
        _add_cylinder(bm, (lx, 2.10, 0.74), 0.02, 1.16, 8, (-0.12, 0.0, 0.0), 1)
    for lz in (0.36, 0.62, 0.88, 1.14):
        _add_cylinder(bm, (0.63, 2.10, lz), 0.016, 0.32, 8, (0.0, math.pi * 0.5, 0.0), 1)

    # 尾门外挂 6 辐防脱全尺寸备胎
    _add_at_wheel_detailed(
        bm, (-0.12, 2.38, 0.44), 0.45, 0.27, (0.0, 0.0, math.pi * 0.5), 5, 6, 3, 7, include_brake=False
    )

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    chassis_me = bpy.data.meshes.new("Chassis_Body_Mesh")
    bm.to_mesh(chassis_me)
    bm.free()
    for m in body_mats:
        chassis_me.materials.append(m)
    sc.collection.objects.link(bpy.data.objects.new("Chassis_Body", chassis_me))

    # 车门仅挂载无贴图材质槽，消除 WebGPU 缺 UV 属性告警
    door_mats = [mats_dict["paint"], mats_dict["cladding"], mats_dict["glass"], mats_dict["alloy"]]
    _build_offroad_door(sc, "Door_L", HINGE_LEFT_BLENDER, True, door_mats)
    _build_offroad_door(sc, "Door_R", HINGE_RIGHT_BLENDER, False, door_mats)

    # 复古圆形越野透镜大灯 + 车顶四联圆筒探险射灯
    bm_head = bmesh.new()
    for sx in (-0.74, 0.74):
        _add_cylinder(bm_head, (sx, -2.26, 0.30), 0.14, 0.08, 20, (math.pi * 0.5, 0.0, 0.0), 0)
    for lx in (-0.48, -0.16, 0.16, 0.48):
        _add_cylinder(bm_head, (lx, -0.52, 1.38), 0.088, 0.11, 16, (math.pi * 0.5, 0.0, 0.0), 0)
    bmesh.ops.recalc_face_normals(bm_head, faces=bm_head.faces)
    head_me = bpy.data.meshes.new("Lamp_Headlights_Mesh")
    bm_head.to_mesh(head_me)
    bm_head.free()
    head_me.materials.append(mats_dict["headlamp"])
    sc.collection.objects.link(bpy.data.objects.new("Lamp_Headlights", head_me))

    # 立体竖列 LED 尾灯 + 尾门高位刹车灯
    bm_tail = bmesh.new()
    for sx in (-0.86, 0.86):
        _add_box(bm_tail, (sx, 2.26, 0.34), (0.16, 0.10, 0.46), 0, bevel=0.03, segments=2)
    _add_box(bm_tail, (0.0, 1.98, 1.24), (0.42, 0.06, 0.06), 0, bevel=0.01, segments=1)
    bmesh.ops.recalc_face_normals(bm_tail, faces=bm_tail.faces)
    tail_me = bpy.data.meshes.new("Lamp_Brakelights_Mesh")
    bm_tail.to_mesh(tail_me)
    bm_tail.free()
    tail_me.materials.append(mats_dict["taillamp"])
    sc.collection.objects.link(bpy.data.objects.new("Lamp_Brakelights", tail_me))

    # 0.48m 全地形 6 辐防脱越野车轮（含钻孔刹车盘与红色卡钳）
    bm_w = bmesh.new()
    _add_at_wheel_detailed(bm_w, (0.0, 0.0, 0.0), 0.48, 0.33, (0.0, 0.0, 0.0), 0, 1, 2, 3, include_brake=True)
    bmesh.ops.recalc_face_normals(bm_w, faces=bm_w.faces)
    wheel_l_me = bpy.data.meshes.new("Wheel_Unit_L_Mesh")
    bm_w.to_mesh(wheel_l_me)
    bm_w.free()
    for key in ("tire", "rim", "alloy", "caliper"):
        wheel_l_me.materials.append(mats_dict[key])
    wheel_r_me = wheel_l_me.copy()
    wheel_r_me.name = "Wheel_Unit_R_Mesh"
    sc.collection.objects.link(bpy.data.objects.new("Wheel_Unit_L", wheel_l_me))
    sc.collection.objects.link(bpy.data.objects.new("Wheel_Unit_R", wheel_r_me))

    bpy.context.view_layer.update()
    RAW_GLB_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_GLB_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=False,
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
        "chassisPolys": len(chassis_me.polygons),
        "wheelPolys": len(wheel_l_me.polygons),
        "nodes": [n.get("name") for n in gltf_doc.get("nodes", [])],
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    return info


if __name__ == "__main__":
    print("[cq-offroad-suv]", json.dumps(build_and_export_cq_offroad_suv(), ensure_ascii=False))
