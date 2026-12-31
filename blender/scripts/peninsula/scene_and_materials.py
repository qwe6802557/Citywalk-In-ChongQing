"""渝中半岛场景集合初始化、PBR 材质工厂、Blender 视口舞台与 Web 元数据组装"""

import math
import bpy
from mathutils import Vector


def get_or_create_collection(name: str, hide_render: bool = False) -> bpy.types.Collection:
    """获取或创建顶层组织集合"""
    col = bpy.data.collections.get(name)
    if col is None:
        col = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(col)
    col.hide_render = hide_render
    return col


def clear_previous_generated_scene() -> None:
    """安全清理旧生成对象与默认初始方块（不调用 read_factory_settings 以保持 MCP 插件在线）"""
    if bpy.context.active_object and bpy.context.active_object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")

    removable_prefixes = (
        "Vis_",
        "Col_",
        "Sun_Chongqing",
        "Cam_Yuzhong",
        "Cube",
        "Light",
        "Camera",
    )
    for obj in list(bpy.data.objects):
        if obj.name.startswith(removable_prefixes):
            bpy.data.objects.remove(obj, do_unlink=True)

    for mesh in list(bpy.data.meshes):
        if mesh.users == 0:
            bpy.data.meshes.remove(mesh)


def make_pbr_material(
    name: str,
    base_hex: str,
    roughness: float,
    metallic: float = 0.0,
    use_vertex_color: bool = False,
) -> bpy.types.Material:
    """创建兼容 glTF 2.0 标准 PBR 导出的高质感风格化写实材质"""
    mat = bpy.data.materials.get(name)
    if mat is None:
        mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    nodes.clear()

    out_node = nodes.new(type="ShaderNodeOutputMaterial")
    out_node.location = (320, 0)

    bsdf = nodes.new(type="ShaderNodeBsdfPrincipled")
    bsdf.location = (40, 0)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic

    hex_clean = base_hex.lstrip("#")
    sr = int(hex_clean[0:2], 16) / 255.0
    sg = int(hex_clean[2:4], 16) / 255.0
    sb = int(hex_clean[4:6], 16) / 255.0

    def srgb_to_linear(c: float) -> float:
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    rgba = (srgb_to_linear(sr), srgb_to_linear(sg), srgb_to_linear(sb), 1.0)
    bsdf.inputs["Base Color"].default_value = rgba
    mat.diffuse_color = rgba

    if use_vertex_color:
        attr_node = nodes.new(type="ShaderNodeAttribute")
        attr_node.attribute_name = "Col"
        attr_node.location = (-220, 0)
        links.new(attr_node.outputs["Color"], bsdf.inputs["Base Color"])

    links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])
    return mat


def setup_blender_lighting_and_camera(col: bpy.types.Collection) -> None:
    """配置 Blender 5.x 视口鸟瞰相机与山城日光照明以便直接检视和渲染核验"""
    sun_data = bpy.data.lights.new(name="Sun_Chongqing_Data", type="SUN")
    sun_data.energy = 3.6
    sun_data.color = (1.0, 0.96, 0.89)
    sun_obj = bpy.data.objects.new(name="Sun_Chongqing", object_data=sun_data)
    sun_obj.location = (200.0, -250.0, 420.0)
    sun_obj.rotation_euler = (math.radians(48.0), math.radians(18.0), math.radians(32.0))
    col.objects.link(sun_obj)

    cam_data = bpy.data.cameras.new(name="Cam_Yuzhong_Overview_Data")
    cam_data.lens = 28.0
    cam_data.clip_start = 1.0
    cam_data.clip_end = 4500.0
    cam_obj = bpy.data.objects.new(name="Cam_Yuzhong_Overview", object_data=cam_data)
    cam_obj.location = (-360.0, 620.0, 295.0)
    direction = Vector((60.0, -40.0, 42.0)) - cam_obj.location
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    col.objects.link(cam_obj)
    bpy.context.scene.camera = cam_obj

    world = bpy.context.scene.world
    if world is None:
        world = bpy.data.worlds.new("Chongqing_World")
        bpy.context.scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (0.48, 0.65, 0.82, 1.0)
        bg.inputs[1].default_value = 1.1

    bpy.context.scene.render.resolution_x = 1280
    bpy.context.scene.render.resolution_y = 720


def build_web_chunk_meta(meta: dict, water_z: float, half_extent: float) -> dict:
    """组装供 WebGPU 客户端读取的出生点、街区边界与核心地标巡礼机位元数据（Three.js Y-up 坐标）"""
    sp = meta["spawn"]
    return {
        "chunkId": "yuzhong_0_0",
        "originLat": meta["originLat"],
        "originLon": meta["originLon"],
        "elevationDatum": meta["elevationDatum"],
        "waterY": water_z,
        "halfExtent": half_extent,
        # 沧白路的人行道落点和车位按实景校准，路面高程与朝向沿用 GIS 数据。
        "spawn": {
            "x": 50.4,
            "y": round(sp["z"] + 1.35, 2),
            "z": -29.0,
            "yaw": sp["yaw"],
            "vehicleX": 59.52,
            "vehicleY": round(sp["vehicleZ"] + 1.45, 2),
            "vehicleZ": -28.54,
        },
        "districts": [
            {"name": "渝中区 · 洪崖洞11层悬挑吊脚楼群", "x": -168, "z": -173, "radius": 210},
            {"name": "渝中区 · 轨道2号线轻轨穿楼观景段", "x": -328, "z": -145, "radius": 200},
            {"name": "千厮门嘉陵江大桥 · 公轨双层天梭塔", "x": -167, "z": -496, "radius": 300},
            {"name": "解放碑步行街 · 人民解放纪念碑", "x": -353, "z": 377, "radius": 260},
            {"name": "朝天门 · 重庆来福士横向水晶连廊", "x": 620, "z": -495, "radius": 360},
            {"name": "国泰艺术中心 · 环球金融中心WFC", "x": -310, "z": 120, "radius": 250},
            {"name": "渝中区 · 长江索道北站与东水门大桥", "x": 455, "z": 395, "radius": 230},
            {"name": "江北区 · 江北嘴中央商务区", "x": -275, "z": -785, "radius": 340},
            {"name": "渝中区 · 沧白路山脊街区", "x": 54, "z": -25, "radius": 175},
            {"name": "朝天门 · 来福士全景亲水露台", "x": 60, "z": -860, "radius": 185},
            {"name": "两江交汇 · 朝天门水域", "x": 230, "z": -640, "radius": 260},
            {"name": "长江水域 · 长江索道空中航线", "x": 620, "z": 515, "radius": 280},
        ],
        "viewpoints": [
            {
                "id": "hongyadong",
                "label": "洪崖洞吊脚楼",
                "x": -225.5,
                "y": 19.2,
                "z": -194.6,
                "yaw": -1.908,
                "vehicleX": -220.4,
                "vehicleY": 19.4,
                "vehicleZ": -196.2,
            },
            {
                "id": "jiefangbei",
                "label": "解放碑纪念碑",
                "x": -328.0,
                "y": 79.7,
                "z": 404.0,
                "yaw": 0.737,
                "vehicleX": -322.5,
                "vehicleY": 79.8,
                "vehicleZ": 405.5,
            },
            {
                "id": "raffles",
                "label": "来福士水晶连廊",
                "x": 60.0,
                "y": 12.65,
                "z": -860.0,
                "yaw": -2.174,
                "vehicleX": 58.0,
                "vehicleY": 12.75,
                "vehicleZ": -865.2,
            },
            {
                "id": "qiansimen",
                "label": "千厮门天梭塔",
                "x": -87.2,
                "y": 44.95,
                "z": -314.8,
                "yaw": 0.349,
                "vehicleX": -89.19,
                "vehicleY": 45.0,
                "vehicleZ": -314.14,
            },
            {
                "id": "liziba_pierce",
                "label": "轻轨穿楼观景台",
                "x": -382.0,
                "y": 18.4,
                "z": -162.0,
                "yaw": -2.138,
                "vehicleX": -388.0,
                "vehicleY": 18.6,
                "vehicleZ": -160.2,
            },
        ],
    }
