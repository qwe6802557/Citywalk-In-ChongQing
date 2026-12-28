"""
山城全地形越野 SUV 高质感车漆、熏黑全景玻璃、锻造轮毂与动态前后车灯 PBR 材质模块
"""

import bpy


def srgb_to_linear_rgba(hex_color: str, alpha: float = 1.0) -> tuple[float, float, float, float]:
    """将十六进制 sRGB 颜色转换为 Blender 线性空间 RGBA"""
    clean = hex_color.lstrip("#")
    sr = int(clean[0:2], 16) / 255.0
    sg = int(clean[2:4], 16) / 255.0
    sb = int(clean[4:6], 16) / 255.0

    def conv(c: float) -> float:
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return (conv(sr), conv(sg), conv(sb), alpha)


def make_automotive_mat(
    name: str,
    base_hex: str,
    roughness: float,
    metallic: float = 0.0,
    coat_weight: float = 0.0,
    coat_roughness: float = 0.06,
    emission_hex: str | None = None,
    emission_strength: float = 0.0,
) -> bpy.types.Material:
    """构建汽车级清漆/金属/发光 Principled BSDF 材质"""
    mat = bpy.data.materials.get(name)
    if mat is None:
        mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    nodes.clear()

    out_node = nodes.new(type="ShaderNodeOutputMaterial")
    out_node.location = (280, 0)

    bsdf = nodes.new(type="ShaderNodeBsdfPrincipled")
    bsdf.location = (10, 0)
    rgba = srgb_to_linear_rgba(base_hex)
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    mat.diffuse_color = rgba

    if coat_weight > 0.0 and "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness

    if emission_hex and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = srgb_to_linear_rgba(emission_hex)
        bsdf.inputs["Emission Strength"].default_value = emission_strength

    links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])
    return mat


def create_vehicle_materials() -> dict[str, bpy.types.Material]:
    """创建主角专属山城越野 SUV 的完整材质字典"""
    return {
        "paint": make_automotive_mat(
            "Mat_SUV_GlacierTitanium",
            "#CBD5E1",
            roughness=0.22,
            metallic=0.68,
            coat_weight=1.0,
            coat_roughness=0.05,
        ),
        "cladding": make_automotive_mat(
            "Mat_SUV_BasaltCladding",
            "#1E242E",
            roughness=0.72,
            metallic=0.08,
        ),
        "glass": make_automotive_mat(
            "Mat_SUV_PanoramicGlass",
            "#0B1320",
            roughness=0.08,
            metallic=0.35,
            coat_weight=1.0,
            coat_roughness=0.03,
        ),
        "alloy": make_automotive_mat(
            "Mat_SUV_MachinedAlloy",
            "#E2E8F0",
            roughness=0.24,
            metallic=0.88,
        ),
        "grille": make_automotive_mat(
            "Mat_SUV_DarkGrille",
            "#11161D",
            roughness=0.58,
            metallic=0.32,
        ),
        "amber": make_automotive_mat(
            "Mat_SUV_ChongqingAmber",
            "#F59E0B",
            roughness=0.32,
            metallic=0.25,
            coat_weight=0.6,
        ),
        "tire": make_automotive_mat(
            "Mat_SUV_OffroadTire",
            "#17191D",
            roughness=0.86,
            metallic=0.02,
        ),
        "headlamp": make_automotive_mat(
            "Mat_SUV_HeadlampLens",
            "#F8FAFC",
            roughness=0.10,
            emission_hex="#FFF7E6",
            emission_strength=3.6,
        ),
        "taillamp": make_automotive_mat(
            "Mat_SUV_TaillampBar",
            "#7F1D1D",
            roughness=0.14,
            emission_hex="#FF1E2D",
            emission_strength=2.2,
        ),
    }
