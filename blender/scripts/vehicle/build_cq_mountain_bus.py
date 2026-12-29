"""
Blender 5.1 重庆山城 461 路双色高精曲面公交车自动化建模脚本
同步产出：
- 主角可驾驶高精曲面公交（cq_mountain_bus_raw.glb）：多截面放样流线车头/圆润车顶、内构驾驶舱与双排蓝座/黄扶手、
  重庆公交 461 路涂装与发光 LED 路牌、10 孔深盘重型轮毂/刹车鼓、可开合双侧全景客门 Door_L/Door_R
- AI 车流合批高精轮廓公交（ai_cq_bus_raw.glb）：复用同源流线放样壳体与精修轮毂，轮胎底面严格落地 Z=0 供 InstancedMesh 合批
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
RAW_HERO_BUS_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_mountain_bus_raw.glb"
RAW_AI_BUS_PATH = REPO_ROOT / "blender" / "raw-exports" / "ai_cq_bus_raw.glb"
LIVERY_TEX_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_bus_livery_tex.png"
LED_TEX_PATH = REPO_ROOT / "blender" / "raw-exports" / "cq_bus_led_tex.png"

HINGE_LEFT_BLENDER = (1.22, -3.72, 0.45)
HINGE_RIGHT_BLENDER = (-1.22, -3.72, 0.45)


def _generate_bus_textures() -> tuple[Path, Path]:
    """优先复用已生成的重庆公交 461 路涂装与 LED 路牌贴图，缺失时按需用 Pillow 生成"""
    if LIVERY_TEX_PATH.exists() and LED_TEX_PATH.exists():
        return LIVERY_TEX_PATH, LED_TEX_PATH
    from PIL import Image, ImageDraw, ImageFont

    LIVERY_TEX_PATH.parent.mkdir(parents=True, exist_ok=True)
    def _font(sz: int):
        for p in (Path("C:/Windows/Fonts/msyhbd.ttc"), Path("C:/Windows/Fonts/msyh.ttc"), Path("C:/Windows/Fonts/simhei.ttf")):
            if p.exists():
                return ImageFont.truetype(str(p), sz)
        return ImageFont.load_default()

    w, h = 1024, 256
    img = Image.new("RGB", (w, h), (22, 88, 168))
    draw = ImageDraw.Draw(img)
    draw.rectangle([0, 0, w, 58], fill=(238, 134, 18))
    draw.rectangle([0, 58, w, 72], fill=(235, 240, 246))
    draw.polygon([(0, 175), (360, 148), (740, 198), (w, 162), (w, h), (0, h)], fill=(15, 62, 122))
    draw.line([(0, 175), (360, 148), (740, 198), (w, 162)], fill=(242, 168, 42), width=6)
    draw.text((88, 92), "重庆公交  461", fill=(246, 250, 255), font=_font(54))
    draw.text((495, 108), "解放碑 — 洪崖洞 · 山城观光专线", fill=(255, 214, 130), font=_font(30))
    img.save(LIVERY_TEX_PATH, optimize=True)

    lw, lh = 512, 128
    led = Image.new("RGB", (lw, lh), (18, 16, 14))
    ld = ImageDraw.Draw(led)
    ld.rectangle([6, 6, lw - 6, lh - 6], outline=(72, 44, 14), width=3)
    ld.text((28, 28), "461", fill=(255, 162, 26), font=_font(62))
    ld.text((172, 40), "解放碑 — 洪崖洞", fill=(255, 182, 54), font=_font(38))
    led.save(LED_TEX_PATH, optimize=True)
    return LIVERY_TEX_PATH, LED_TEX_PATH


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
    emissive_image: bool = False,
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
        bsdf.inputs["Coat Roughness"].default_value = 0.08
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
        if emissive_image:
            links.new(tex_node.outputs["Color"], bsdf.inputs["Emission Color"])
            bsdf.inputs["Emission Strength"].default_value = emission_strength
    elif emission is not None and emission_strength > 0.0:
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
    uvs = ((0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0))
    for loop, uv in zip(f.loops, uvs):
        loop[uv_layer].uv = uv


def _add_lofted_bus_shell(
    bm: bmesh.types.BMesh,
    sections: list[tuple[float, list[tuple[float, float]]]],
    ring_mats: list[int],
    cap_front_mat: int,
    cap_rear_mat: int,
) -> None:
    """多截面放样构建圆润流畅的现代新能源公交车身壳体"""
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


def _bus_section_profile(
    half_w: float,
    z_bot: float,
    z_belt: float,
    z_roof: float,
    tumblehome: float,
    crown: float,
) -> list[tuple[float, float]]:
    """14 点圆润公交横截面轮廓（平滑下裙弧、腰线折面、倾斜窗区与弧拱车顶）"""
    hw_bot = half_w * 0.94
    hw_top = half_w - tumblehome
    return [
        (-hw_bot * 0.84, z_bot),
        (hw_bot * 0.84, z_bot),
        (hw_bot, z_bot + 0.14),
        (half_w, z_bot + 0.42),
        (half_w, z_belt),
        (half_w - tumblehome * 0.32, z_belt + (z_roof - z_belt) * 0.58),
        (hw_top, z_roof - 0.14),
        (hw_top * 0.72, z_roof + crown * 0.55),
        (0.0, z_roof + crown),
        (-hw_top * 0.72, z_roof + crown * 0.55),
        (-hw_top, z_roof - 0.14),
        (-(half_w - tumblehome * 0.32), z_belt + (z_roof - z_belt) * 0.58),
        (-half_w, z_belt),
        (-half_w, z_bot + 0.42),
        (-hw_bot, z_bot + 0.14),
    ]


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


def _build_revolved_tire_and_rim(
    bm: bmesh.types.BMesh,
    radius: float,
    width: float,
    tire_mat: int,
    rim_mat: int,
    chrome_mat: int,
    brake_mat: int,
    segs: int = 28,
) -> None:
    """旋转放样高精度圆肩胎壁轮胎 + 10 螺栓深盘轮毂 + 轮辐 + 内置刹车鼓"""
    hw = width * 0.5
    r_bead = radius * 0.61
    # 轮胎外侧圆润胎肩截面 (x_axial, r_radial)
    profile = [
        (-hw * 0.78, r_bead),
        (-hw * 0.98, r_bead + (radius - r_bead) * 0.36),
        (-hw, radius * 0.94),
        (-hw * 0.84, radius),
        (0.0, radius * 1.008),
        (hw * 0.84, radius),
        (hw, radius * 0.94),
        (hw * 0.98, r_bead + (radius - r_bead) * 0.36),
        (hw * 0.78, r_bead),
    ]
    rings = []
    for s in range(segs):
        ang = (2.0 * math.pi * s) / segs
        ca, sa = math.cos(ang), math.sin(ang)
        rings.append([bm.verts.new((px, ca * pr, sa * pr)) for px, pr in profile])

    pn = len(profile)
    for s in range(segs):
        ns = (s + 1) % segs
        for i in range(pn - 1):
            f = bm.faces.new((rings[s][i], rings[ns][i], rings[ns][i + 1], rings[s][i + 1]))
            f.material_index = tire_mat
            f.smooth = True

    # 轮毂外圈深盘桶 + 中心轴头 + 制动鼓
    _add_cylinder(bm, (0.0, 0.0, 0.0), r_bead * 1.02, width * 0.76, 24, (0.0, math.pi * 0.5, 0.0), rim_mat)
    _add_cylinder(bm, (0.0, 0.0, 0.0), r_bead * 0.44, width * 0.92, 18, (0.0, math.pi * 0.5, 0.0), chrome_mat)
    _add_cylinder(bm, (0.0, 0.0, 0.0), r_bead * 0.72, width * 0.36, 18, (0.0, math.pi * 0.5, 0.0), brake_mat)

    # 两侧 10 颗镀铬轮毂螺栓与 5 辐加强筋
    for side in (-1.0, 1.0):
        for k in range(10):
            ang = (2.0 * math.pi * k) / 10.0
            by = math.cos(ang) * (r_bead * 0.62)
            bz = math.sin(ang) * (r_bead * 0.62)
            _add_cylinder(bm, (side * hw * 0.80, by, bz), 0.022, 0.045, 8, (0.0, math.pi * 0.5, 0.0), chrome_mat)
        for k in range(5):
            ang = (2.0 * math.pi * k) / 5.0
            sy = math.cos(ang) * (r_bead * 0.66)
            sz = math.sin(ang) * (r_bead * 0.66)
            _add_box(
                bm,
                (side * hw * 0.72, sy, sz),
                (0.055, r_bead * 0.62, 0.075),
                rim_mat,
                bevel=0.01,
                segments=1,
                rot_euler=(ang, 0.0, 0.0),
            )


def _build_bus_wheel_mesh(name: str, mats: dict[str, bpy.types.Material], radius: float = 0.50) -> bpy.types.Mesh:
    bm = bmesh.new()
    _build_revolved_tire_and_rim(bm, radius, 0.31, 0, 1, 2, 3, segs=28)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for key in ("tire", "rim", "chrome", "trim"):
        me.materials.append(mats[key])
    return me


def _build_door_object(
    sc: bpy.types.Scene,
    name: str,
    hinge: tuple[float, float, float],
    is_left: bool,
    mats: list[bpy.types.Material],
) -> bpy.types.Object:
    bm = bmesh.new()
    sign = 1.0 if is_left else -1.0
    # 局部铰链在 (0,0,0)，全景塞拉门门叶向车尾 +Y 延伸 0.92m
    _add_box(bm, (sign * 0.015, 0.46, -0.42), (0.065, 0.90, 1.02), 1, bevel=0.018, segments=2)
    _add_box(bm, (sign * 0.028, 0.46, 0.56), (0.045, 0.78, 0.96), 3)
    # 门窗黑色橡胶密封框 + 中竖挺 + 金属扶手 + 下橙饰条
    _add_box(bm, (sign * 0.025, 0.04, 0.56), (0.06, 0.07, 1.00), 4, bevel=0.01, segments=1)
    _add_box(bm, (sign * 0.025, 0.88, 0.56), (0.06, 0.07, 1.00), 4, bevel=0.01, segments=1)
    _add_box(bm, (sign * 0.025, 0.46, 1.03), (0.06, 0.90, 0.08), 0, bevel=0.015, segments=1)
    _add_box(bm, (sign * 0.036, 0.46, 0.04), (0.05, 0.88, 0.14), 2, bevel=0.01, segments=1)
    _add_box(bm, (sign * -0.04, 0.24, 0.25), (0.03, 0.03, 0.82), 5)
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


def build_and_export_cq_mountain_bus() -> dict:
    livery_path, led_path = _generate_bus_textures()

    prev_scene = bpy.context.window.scene if bpy.context.window else bpy.data.scenes[0]
    for sname in ("CQBus_Hero_Scene", "CQBus_AI_Scene"):
        old = bpy.data.scenes.get(sname)
        if old is not None:
            if prev_scene == old:
                prev_scene = next((s for s in bpy.data.scenes if s != old), bpy.data.scenes.new("TmpScene"))
                if bpy.context.window:
                    bpy.context.window.scene = prev_scene
            bpy.data.scenes.remove(old)

    sc = bpy.data.scenes.new("CQBus_Hero_Scene")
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
        "AI_Bus_Body",
        "AI_Bus_Glass",
        "AI_Bus_Stripe",
        "AI_Bus_Headlights",
        "AI_Bus_Taillights",
        "AI_Bus_Wheel",
    ):
        stale = bpy.data.objects.get(stale_name)
        if stale is not None:
            bpy.data.objects.remove(stale, do_unlink=True)

    # 材质槽: 0=pearl_white, 1=cq_blue, 2=amber, 3=glass(半透明看内构), 4=trim, 5=led_tex, 6=cabin_glow,
    #         7=livery_tex, 8=seat_blue, 9=pole_yellow, 10=chrome, 11=nev_plate
    mats_dict = {
        "white": _make_pbr_mat("Mat_Bus_PearlWhite", (0.92, 0.94, 0.96, 1.0), 0.22, 0.22, coat_weight=0.65),
        "blue": _make_pbr_mat("Mat_Bus_CQBlue", (0.07, 0.34, 0.66, 1.0), 0.24, 0.34, coat_weight=0.7),
        "amber": _make_pbr_mat("Mat_Bus_AmberStripe", (0.94, 0.54, 0.06, 1.0), 0.28, 0.24, coat_weight=0.4),
        "glass": _make_pbr_mat("Mat_Bus_Glass", (0.04, 0.08, 0.13, 1.0), 0.06, 0.35, alpha=0.40, coat_weight=0.8),
        "trim": _make_pbr_mat("Mat_Bus_DarkTrim", (0.06, 0.07, 0.09, 1.0), 0.58, 0.20),
        "led": _make_pbr_mat(
            "Mat_Bus_LedDisplay",
            (1.0, 0.64, 0.14, 1.0),
            0.22,
            0.04,
            emission_strength=2.2,
            image_path=led_path,
            emissive_image=True,
        ),
        "cabin": _make_pbr_mat(
            "Mat_Bus_CabinGlow",
            (0.96, 0.93, 0.85, 1.0),
            0.28,
            0.04,
            emission=(0.98, 0.91, 0.74, 1.0),
            emission_strength=1.35,
        ),
        "livery": _make_pbr_mat(
            "Mat_Bus_Livery",
            (1.0, 1.0, 1.0, 1.0),
            0.26,
            0.22,
            coat_weight=0.55,
            image_path=livery_path,
        ),
        "seat": _make_pbr_mat("Mat_Bus_SeatBlue", (0.10, 0.24, 0.44, 1.0), 0.76, 0.05),
        "pole": _make_pbr_mat("Mat_Bus_YellowPole", (0.96, 0.76, 0.10, 1.0), 0.32, 0.62),
        "chrome": _make_pbr_mat("Mat_Bus_Chrome", (0.86, 0.89, 0.92, 1.0), 0.16, 0.92),
        "plate": _make_pbr_mat("Mat_Bus_NEVPlate", (0.28, 0.78, 0.46, 1.0), 0.34, 0.18),
        "headlamp": _make_pbr_mat(
            "Mat_Bus_Headlamp",
            (1.0, 0.98, 0.92, 1.0),
            0.10,
            0.12,
            emission=(1.0, 0.96, 0.85, 1.0),
            emission_strength=2.5,
        ),
        "taillamp": _make_pbr_mat(
            "Mat_Bus_Taillamp",
            (0.94, 0.12, 0.12, 1.0),
            0.14,
            0.12,
            emission=(1.0, 0.14, 0.12, 1.0),
            emission_strength=2.2,
        ),
        "tire": _make_pbr_mat("Mat_Bus_Tire", (0.045, 0.048, 0.054, 1.0), 0.74, 0.06),
        "rim": _make_pbr_mat("Mat_Bus_Rim", (0.74, 0.78, 0.82, 1.0), 0.24, 0.85),
    }
    body_mats = [
        mats_dict["white"],
        mats_dict["blue"],
        mats_dict["amber"],
        mats_dict["glass"],
        mats_dict["trim"],
        mats_dict["led"],
        mats_dict["cabin"],
        mats_dict["livery"],
        mats_dict["seat"],
        mats_dict["pole"],
        mats_dict["chrome"],
        mats_dict["plate"],
    ]

    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")

    # 多截面放样流线车身下裙（山城蓝，-4.82m 前鼻至 +4.80m 车尾，微收圆润前脸与车尾）
    lower_sections = [
        (-4.80, _bus_section_profile(1.06, -0.44, 0.44, 0.50, 0.08, 0.02)),
        (-4.62, _bus_section_profile(1.20, -0.50, 0.48, 0.56, 0.06, 0.02)),
        (-3.60, _bus_section_profile(1.23, -0.52, 0.50, 0.58, 0.04, 0.02)),
        (0.00, _bus_section_profile(1.23, -0.52, 0.50, 0.58, 0.04, 0.02)),
        (3.80, _bus_section_profile(1.23, -0.52, 0.50, 0.58, 0.04, 0.02)),
        (4.65, _bus_section_profile(1.19, -0.48, 0.50, 0.58, 0.06, 0.02)),
        (4.80, _bus_section_profile(1.08, -0.42, 0.48, 0.54, 0.08, 0.02)),
    ]
    lower_mats = [4, 4, 1, 1, 1, 1, 1, 4, 4, 4, 1, 1, 1, 1, 4]
    _add_lofted_bus_shell(bm, lower_sections, lower_mats, 1, 1)

    # 圆润弧拱车顶壳体（珍珠白 + 两侧窗顶檐梁）
    roof_sections = [
        (-4.72, _bus_section_profile(1.02, 1.66, 1.72, 1.88, 0.08, 0.06)),
        (-4.48, _bus_section_profile(1.17, 1.70, 1.78, 1.98, 0.07, 0.11)),
        (-3.20, _bus_section_profile(1.20, 1.72, 1.80, 2.02, 0.06, 0.13)),
        (0.00, _bus_section_profile(1.20, 1.72, 1.80, 2.02, 0.06, 0.13)),
        (3.80, _bus_section_profile(1.20, 1.72, 1.80, 2.02, 0.06, 0.13)),
        (4.56, _bus_section_profile(1.16, 1.70, 1.78, 1.98, 0.07, 0.10)),
        (4.74, _bus_section_profile(1.04, 1.66, 1.72, 1.88, 0.08, 0.06)),
    ]
    roof_mats = [0] * 15
    _add_lofted_bus_shell(bm, roof_sections, roof_mats, 0, 0)

    # 车体四周真实立柱骨架（A/B/C/D/E/F 柱与后围引擎舱壁）
    for sx in (-1.18, 1.18):
        for py in (-4.42, -2.55, -1.15, 0.25, 1.65, 3.05, 4.46):
            _add_box(bm, (sx, py, 1.14), (0.09, 0.14, 1.24), 4, bevel=0.015, segments=2)
    _add_box(bm, (0.0, 4.56, 0.96), (2.28, 0.34, 1.48), 0, bevel=0.06, segments=2)
    # 后围发动机舱散热格栅百叶与镀铬排气管
    for gz in (0.18, 0.32, 0.46, 0.60):
        _add_box(bm, (0.0, 4.78, gz), (1.38, 0.06, 0.05), 4)
    _add_cylinder(bm, (-0.72, 4.72, -0.36), 0.055, 0.28, 12, (math.pi * 0.5, 0.0, 0.0), 10)

    # 前后圆角防撞保险杠 + 镀铬笑脸前饰条 + 绿牌照「渝A」
    _add_box(bm, (0.0, -4.82, -0.26), (2.34, 0.24, 0.36), 4, bevel=0.07, segments=3)
    _add_box(bm, (0.0, -4.86, 0.08), (1.42, 0.06, 0.06), 10, bevel=0.015, segments=2)
    _add_box(bm, (0.0, -4.89, -0.26), (0.48, 0.04, 0.14), 11)
    _add_box(bm, (0.0, 4.82, -0.26), (2.34, 0.22, 0.36), 4, bevel=0.07, segments=3)
    _add_box(bm, (0.0, 4.86, -0.24), (0.48, 0.04, 0.14), 11)

    # 弧形黑塑轮眉拱罩与侧面行李舱分缝压条
    for sx in (-1.22, 1.22):
        for ay in (-2.85, 2.85):
            for k in range(7):
                ang = math.pi * (0.14 + 0.72 * k / 6.0)
                wy = ay - math.cos(ang) * 0.62
                wz = -0.50 + math.sin(ang) * 0.58
                _add_box(
                    bm,
                    (sx, wy, wz),
                    (0.08, 0.26, 0.11),
                    4,
                    bevel=0.02,
                    segments=1,
                    rot_euler=(ang - math.pi * 0.5, 0.0, 0.0),
                )
        # 侧面高清重庆公交 461 路涂装腰带贴图面（略高于裙面避免弧边裁字）
        x_side = sx * 1.036
        if sx > 0:
            _add_uv_quad(bm, uv_layer, (x_side, -2.55, -0.34), (x_side, 3.85, -0.34), (x_side, 3.85, 0.52), (x_side, -2.55, 0.52), 7)
        else:
            _add_uv_quad(bm, uv_layer, (x_side, 3.85, -0.34), (x_side, -2.55, -0.34), (x_side, -2.55, 0.52), (x_side, 3.85, 0.52), 7)

    # 真实车内客舱与驾驶室结构（透过半透明车窗清晰可见）
    _add_box(bm, (0.0, 0.2, 0.12), (2.18, 8.6, 0.08), 4)
    # 驾驶台 + 倾斜公交大方向盘 + 司机座椅
    _add_box(bm, (0.58, -4.18, 0.68), (0.98, 0.58, 0.44), 4, bevel=0.05, segments=2)
    _add_cylinder(bm, (0.64, -3.72, 0.96), 0.23, 0.04, 18, (0.68, 0.0, 0.0), 4)
    _add_cylinder(bm, (0.64, -3.86, 0.80), 0.035, 0.36, 10, (0.68, 0.0, 0.0), 4)
    _add_box(bm, (0.64, -3.28, 0.56), (0.52, 0.48, 0.14), 8, bevel=0.03, segments=1)
    _add_box(bm, (0.64, -3.08, 0.92), (0.50, 0.12, 0.66), 8, bevel=0.03, segments=1)

    # 双排蓝布座椅（共 7 排 × 两侧）+ 黄色立杆扶手 + 顶棚两条暖白 LED 灯带
    for row_y in (-2.05, -1.15, -0.25, 0.65, 1.55, 2.45, 3.35):
        for sx in (-0.72, 0.72):
            _add_box(bm, (sx, row_y, 0.52), (0.76, 0.44, 0.12), 8, bevel=0.02, segments=1)
            _add_box(bm, (sx, row_y + 0.18, 0.86), (0.74, 0.10, 0.58), 8, bevel=0.02, segments=1)
    for py in (-2.2, -0.6, 1.0, 2.6):
        for sx in (-0.36, 0.36):
            _add_cylinder(bm, (sx, py, 1.02), 0.022, 1.66, 8, (0.0, 0.0, 0.0), 9)
    for sx in (-0.54, 0.54):
        _add_box(bm, (sx, 0.25, 1.84), (0.14, 7.2, 0.05), 6)

    # 半透明环绕全景侧窗、弧面大前风挡与后风挡玻璃
    for sx in (-1.205, 1.205):
        _add_box(bm, (sx, 0.96, 1.14), (0.04, 7.12, 1.12), 3)
    _add_box(bm, (0.0, -4.64, 1.12), (2.24, 0.06, 1.24), 3, rot_euler=(0.11, 0.0, 0.0))
    _add_box(bm, (0.0, 4.72, 1.26), (2.06, 0.05, 0.86), 3)

    # 双雨刮器 + 前后高清晰点阵 LED「461 解放碑 ⇄ 洪崖洞」电子路牌
    for wx in (-0.42, 0.42):
        _add_box(bm, (wx, -4.74, 0.62), (0.64, 0.03, 0.04), 4, rot_euler=(0.0, 0.22, 0.0))
    _add_uv_quad(
        bm, uv_layer,
        (-0.82, -4.74, 1.56), (0.82, -4.74, 1.56), (0.82, -4.72, 1.84), (-0.82, -4.72, 1.84), 5,
    )
    _add_uv_quad(
        bm, uv_layer,
        (0.68, 4.76, 1.54), (-0.68, 4.76, 1.54), (-0.68, 4.76, 1.78), (0.68, 4.76, 1.78), 5,
    )

    # 车顶流线新能源空调与电池整流罩（圆润前坡 + 散热格栅 + 侧橙饰条）
    _add_box(bm, (0.0, -0.45, 2.22), (1.82, 5.65, 0.36), 0, bevel=0.14, segments=3)
    _add_box(bm, (0.0, -0.45, 2.24), (1.86, 4.85, 0.12), 1, bevel=0.03, segments=2)
    for sx in (-0.93, 0.93):
        _add_box(bm, (sx, -0.45, 2.22), (0.04, 4.2, 0.06), 2)

    # 兔耳式外后视镜（弯曲支架 + 双镜片 + 镀铬背壳）
    for sx in (-1.38, 1.38):
        _add_box(bm, (sx, -4.70, 1.32), (0.14, 0.14, 0.46), 4, bevel=0.03, segments=2)
        _add_box(bm, (sx * 0.96, -4.75, 1.32), (0.04, 0.10, 0.40), 10)
        _add_cylinder(bm, (sx * 0.93, -4.58, 1.54), 0.026, 0.34, 8, (0.0, math.pi * 0.5, 0.0), 4)
        _add_cylinder(bm, (sx * 0.94, -4.64, 1.12), 0.022, 0.28, 8, (0.0, math.pi * 0.5, 0.0), 4)

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    chassis_me = bpy.data.meshes.new("Chassis_Body_Mesh")
    bm.to_mesh(chassis_me)
    bm.free()
    for m in body_mats:
        chassis_me.materials.append(m)
    sc.collection.objects.link(bpy.data.objects.new("Chassis_Body", chassis_me))

    # 车门仅挂载无贴图材质槽，消除 WebGPU 缺 UV 属性告警
    door_mats = [
        mats_dict["white"],
        mats_dict["blue"],
        mats_dict["amber"],
        mats_dict["glass"],
        mats_dict["trim"],
        mats_dict["pole"],
    ]
    _build_door_object(sc, "Door_L", HINGE_LEFT_BLENDER, True, door_mats)
    _build_door_object(sc, "Door_R", HINGE_RIGHT_BLENDER, False, door_mats)

    # 独立双透镜 LED 大灯 + 示廓眉灯
    bm_head = bmesh.new()
    for sx in (-0.90, 0.90):
        _add_box(bm_head, (sx, -4.83, -0.06), (0.42, 0.10, 0.18), 0, bevel=0.03, segments=2)
        _add_cylinder(bm_head, (sx * 0.94, -4.85, -0.06), 0.065, 0.06, 14, (math.pi * 0.5, 0.0, 0.0), 0)
        _add_box(bm_head, (sx * 1.04, -4.68, 1.94), (0.16, 0.08, 0.06), 0, bevel=0.01, segments=1)
    bmesh.ops.recalc_face_normals(bm_head, faces=bm_head.faces)
    head_me = bpy.data.meshes.new("Lamp_Headlights_Mesh")
    bm_head.to_mesh(head_me)
    bm_head.free()
    head_me.materials.append(mats_dict["headlamp"])
    sc.collection.objects.link(bpy.data.objects.new("Lamp_Headlights", head_me))

    # 独立立体尾灯组 + 高位刹车灯
    bm_tail = bmesh.new()
    for sx in (-1.00, 1.00):
        _add_box(bm_tail, (sx, 4.82, 0.16), (0.24, 0.10, 0.62), 0, bevel=0.03, segments=2)
        _add_box(bm_tail, (sx * 1.02, 4.70, 1.94), (0.16, 0.08, 0.06), 0, bevel=0.01, segments=1)
    _add_box(bm_tail, (0.0, 4.78, 1.88), (0.86, 0.08, 0.09), 0, bevel=0.015, segments=1)
    bmesh.ops.recalc_face_normals(bm_tail, faces=bm_tail.faces)
    tail_me = bpy.data.meshes.new("Lamp_Brakelights_Mesh")
    bm_tail.to_mesh(tail_me)
    bm_tail.free()
    tail_me.materials.append(mats_dict["taillamp"])
    sc.collection.objects.link(bpy.data.objects.new("Lamp_Brakelights", tail_me))

    wheel_l_me = _build_bus_wheel_mesh("Wheel_Unit_L_Mesh", mats_dict, 0.50)
    wheel_r_me = wheel_l_me.copy()
    wheel_r_me.name = "Wheel_Unit_R_Mesh"
    sc.collection.objects.link(bpy.data.objects.new("Wheel_Unit_L", wheel_l_me))
    sc.collection.objects.link(bpy.data.objects.new("Wheel_Unit_R", wheel_r_me))

    bpy.context.view_layer.update()
    RAW_HERO_BUS_PATH.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_HERO_BUS_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=False,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
    )

    # 同步导出同源流线曲面 AI 车流合批公交（轮胎底面精确接触路面 Z=0，严格匹配 6 节点命名契约）
    sc_ai = bpy.data.scenes.new("CQBus_AI_Scene")
    if bpy.context.window:
        bpy.context.window.scene = sc_ai

    def make_ai_part(name: str, builder) -> bpy.types.Object:
        bm_p = bmesh.new()
        builder(bm_p)
        bmesh.ops.recalc_face_normals(bm_p, faces=bm_p.faces)
        me_p = bpy.data.meshes.new(f"{name}_Mesh")
        bm_p.to_mesh(me_p)
        bm_p.free()
        obj_p = bpy.data.objects.new(name, me_p)
        sc_ai.collection.objects.link(obj_p)
        return obj_p

    z_off = 1.00
    ai_body_sections = [
        (-4.80, _bus_section_profile(1.06, -0.44 + z_off, 0.50 + z_off, 1.88 + z_off, 0.10, 0.06)),
        (-4.56, _bus_section_profile(1.20, -0.50 + z_off, 0.54 + z_off, 1.98 + z_off, 0.08, 0.11)),
        (-3.40, _bus_section_profile(1.23, -0.52 + z_off, 0.56 + z_off, 2.02 + z_off, 0.07, 0.13)),
        (0.00, _bus_section_profile(1.23, -0.52 + z_off, 0.56 + z_off, 2.02 + z_off, 0.07, 0.13)),
        (3.80, _bus_section_profile(1.23, -0.52 + z_off, 0.56 + z_off, 2.02 + z_off, 0.07, 0.13)),
        (4.60, _bus_section_profile(1.18, -0.48 + z_off, 0.54 + z_off, 1.98 + z_off, 0.08, 0.10)),
        (4.80, _bus_section_profile(1.08, -0.42 + z_off, 0.50 + z_off, 1.88 + z_off, 0.10, 0.06)),
    ]

    def build_ai_body(b: bmesh.types.BMesh) -> None:
        _add_lofted_bus_shell(b, ai_body_sections, [0] * 15, 0, 0)
        _add_box(b, (0.0, -0.45, 2.22 + z_off), (1.82, 5.65, 0.36), 0, bevel=0.14, segments=2)
        _add_box(b, (0.0, -4.82, -0.26 + z_off), (2.34, 0.22, 0.34), 0, bevel=0.06, segments=2)
        _add_box(b, (0.0, 4.82, -0.26 + z_off), (2.34, 0.20, 0.34), 0, bevel=0.06, segments=2)
        for sx in (-1.36, 1.36):
            _add_box(b, (sx, -4.68, 1.32 + z_off), (0.14, 0.14, 0.44), 0, bevel=0.02, segments=1)

    make_ai_part("AI_Bus_Body", build_ai_body)
    make_ai_part("AI_Bus_Glass", lambda b: (
        _add_box(b, (0.0, 0.18, 1.16 + z_off), (2.46, 7.85, 1.06), 0, bevel=0.03, segments=1),
        _add_box(b, (0.0, -4.79, 1.12 + z_off), (1.96, 0.14, 1.16), 0, bevel=0.02, segments=1, rot_euler=(0.05, 0.0, 0.0)),
        _add_box(b, (0.0, 4.79, 1.24 + z_off), (1.92, 0.12, 0.84), 0, bevel=0.02, segments=1),
    ))
    make_ai_part("AI_Bus_Stripe", lambda b: (
        _add_box(b, (0.0, 0.0, 0.46 + z_off), (2.50, 9.24, 0.20), 0, bevel=0.02, segments=1),
        _add_box(b, (0.0, -4.83, 1.72 + z_off), (1.46, 0.08, 0.24), 0),
        _add_box(b, (0.0, 4.82, 1.68 + z_off), (1.20, 0.08, 0.22), 0),
    ))
    make_ai_part("AI_Bus_Headlights", lambda b: (
        _add_box(b, (-0.90, -4.83, -0.06 + z_off), (0.42, 0.10, 0.18), 0, bevel=0.02, segments=1),
        _add_box(b, (0.90, -4.83, -0.06 + z_off), (0.42, 0.10, 0.18), 0, bevel=0.02, segments=1),
    ))
    make_ai_part("AI_Bus_Taillights", lambda b: (
        _add_box(b, (-1.00, 4.82, 0.16 + z_off), (0.24, 0.10, 0.62), 0, bevel=0.02, segments=1),
        _add_box(b, (1.00, 4.82, 0.16 + z_off), (0.24, 0.10, 0.62), 0, bevel=0.02, segments=1),
        _add_box(b, (0.0, 4.78, 1.88 + z_off), (0.86, 0.08, 0.09), 0),
    ))

    bm_ai_w = bmesh.new()
    _build_revolved_tire_and_rim(bm_ai_w, 0.50, 0.31, 0, 0, 0, 0, segs=20)
    bmesh.ops.recalc_face_normals(bm_ai_w, faces=bm_ai_w.faces)
    ai_wheel_me = bpy.data.meshes.new("AI_Bus_Wheel_Mesh")
    bm_ai_w.to_mesh(ai_wheel_me)
    bm_ai_w.free()
    sc_ai.collection.objects.link(bpy.data.objects.new("AI_Bus_Wheel", ai_wheel_me))

    bpy.context.view_layer.update()
    bpy.ops.export_scene.gltf(
        filepath=str(RAW_AI_BUS_PATH),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_apply=True,
        export_materials="NONE",
        export_cameras=False,
        export_lights=False,
    )

    def read_nodes(p: Path) -> list[str]:
        raw = p.read_bytes()
        jlen = struct.unpack("<I", raw[12:16])[0]
        doc = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
        return [n.get("name") for n in doc.get("nodes", [])]

    info = {
        "heroGlb": str(RAW_HERO_BUS_PATH),
        "heroKb": round(RAW_HERO_BUS_PATH.stat().st_size / 1024, 1),
        "heroPolys": len(chassis_me.polygons),
        "heroNodes": read_nodes(RAW_HERO_BUS_PATH),
        "aiGlb": str(RAW_AI_BUS_PATH),
        "aiKb": round(RAW_AI_BUS_PATH.stat().st_size / 1024, 1),
        "aiNodes": read_nodes(RAW_AI_BUS_PATH),
    }

    if bpy.context.window and prev_scene.name in bpy.data.scenes:
        bpy.context.window.scene = prev_scene
    bpy.data.scenes.remove(sc)
    bpy.data.scenes.remove(sc_ai)
    return info


if __name__ == "__main__":
    print("[cq-mountain-bus]", json.dumps(build_and_export_cq_mountain_bus(), ensure_ascii=False))
