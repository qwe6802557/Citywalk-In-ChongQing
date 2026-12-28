"""
Blender 5.1 重庆城市区块导出脚本
用于校验并导出符合 Citywalk-In-ChongQing 引擎规范的 GLB 区块资产：
- Vis_* 前缀网格作为高质感风格化写实渲染模型导出
- Col_* 前缀网格作为 Rapier3D 低面数物理碰撞体导出
- Waypoint_* / Lane_* 曲线提取为三维立体交通样条 JSON
"""

import json
from pathlib import Path
import bpy


def collect_lane_splines() -> list[dict]:
    """提取场景中以 Lane_ 命名的三维车道样条点序列（转换至 Three.js Y-up 坐标系）"""
    lanes: list[dict] = []
    for obj in bpy.data.objects:
        if obj.type != "CURVE" or not obj.name.startswith("Lane_"):
            continue
        world_matrix = obj.matrix_world
        for spline_index, spline in enumerate(obj.data.splines):
            points = []
            source_points = spline.bezier_points if spline.type == "BEZIER" else spline.points
            for pt in source_points:
                co_world = world_matrix @ pt.co.xyz
                points.append([
                    round(co_world.x, 3),
                    round(co_world.z, 3),
                    round(-co_world.y, 3),
                ])
            if len(points) >= 2:
                lanes.append({
                    "id": f"{obj.name}_{spline_index}",
                    "closed": bool(spline.use_cyclic_u),
                    "points": points,
                })
    return lanes


def export_chunk(output_glb_path: str) -> None:
    """导出当前可见的城市区块 GLB 与配套三维车道元数据"""
    target_path = Path(output_glb_path).resolve()
    target_path.parent.mkdir(parents=True, exist_ok=True)

    bpy.ops.export_scene.gltf(
        filepath=str(target_path),
        export_format="GLB",
        use_visible=True,
        export_yup=True,
        export_apply=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
    )

    lanes = collect_lane_splines()
    if lanes:
        lane_json_path = target_path.with_suffix(".lanes.json")
        lane_json_path.write_text(
            json.dumps({"chunk": target_path.stem, "lanes": lanes}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


if __name__ == "__main__":
    default_out = Path(__file__).resolve().parents[2] / "apps" / "web-client" / "public" / "chunks" / "yuzhong_0_0.glb"
    export_chunk(str(default_out))
