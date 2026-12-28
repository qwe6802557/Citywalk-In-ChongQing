"""
主角角色高质感风格化写实 PBR 材质模块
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


def make_pbr_mat(
    name: str,
    base_hex: str,
    roughness: float,
    metallic: float = 0.0,
    emission_hex: str | None = None,
    emission_strength: float = 0.0,
    coat_weight: float = 0.0,
) -> bpy.types.Material:
    """创建或更新角色专属标准 Principled BSDF 材质"""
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
        bsdf.inputs["Coat Roughness"].default_value = 0.14

    if emission_hex and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = srgb_to_linear_rgba(emission_hex)
        bsdf.inputs["Emission Strength"].default_value = emission_strength

    links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])
    return mat


def create_character_palette() -> list[bpy.types.Material]:
    """返回按固定材质槽索引排列的角色机能风材质表"""
    return [
        make_pbr_mat("Mat_Hero_Skin", "#E6B192", roughness=0.54),
        make_pbr_mat("Mat_Hero_Hair", "#181B22", roughness=0.64),
        make_pbr_mat("Mat_Hero_AmberJacket", "#D97706", roughness=0.46, coat_weight=0.15),
        make_pbr_mat("Mat_Hero_InnerSlate", "#1B2330", roughness=0.68),
        make_pbr_mat("Mat_Hero_CargoPants", "#262F3D", roughness=0.76),
        make_pbr_mat("Mat_Hero_SneakerSole", "#F1F5F9", roughness=0.38),
        make_pbr_mat(
            "Mat_Hero_TechAccentGlow",
            "#10B981",
            roughness=0.22,
            emission_hex="#10B981",
            emission_strength=2.6,
        ),
    ]
