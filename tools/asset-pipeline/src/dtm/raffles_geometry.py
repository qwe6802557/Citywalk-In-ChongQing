"""来福士裙房与信义街净距精调的纯几何规则。"""

import math


def refine_raffles_podium_footprint(
    footprint: list[list[float]] | list[tuple[float, float]],
    road_points: list[list[float]] | list[tuple[float, float]],
    clear_distance: float = 8.2,
) -> list[tuple[float, float]]:
    """沿信义街中线将过近的裙房顶点外推到指定净距。"""
    if len(footprint) < 4:
        raise ValueError("来福士裙房轮廓至少需要四个顶点")
    if len(road_points) < 2:
        raise ValueError("来福士裙房精调需要至少两个信义街中线点")

    center_x = sum(point[0] for point in footprint) / len(footprint)
    center_y = sum(point[1] for point in footprint) / len(footprint)
    refined: list[tuple[float, float]] = []

    for point in footprint:
        px, py = float(point[0]), float(point[1])
        closest_distance = math.inf
        closest_x = px
        closest_y = py
        for start, end in zip(road_points, road_points[1:]):
            vx = float(end[0]) - float(start[0])
            vy = float(end[1]) - float(start[1])
            length_sq = vx * vx + vy * vy
            if length_sq <= 1e-6:
                continue
            projection = max(
                0.0,
                min(
                    1.0,
                    ((px - float(start[0])) * vx + (py - float(start[1])) * vy) / length_sq,
                ),
            )
            projected_x = float(start[0]) + vx * projection
            projected_y = float(start[1]) + vy * projection
            distance = math.hypot(px - projected_x, py - projected_y)
            if distance < closest_distance:
                closest_distance = distance
                closest_x = projected_x
                closest_y = projected_y

        if closest_distance >= clear_distance:
            refined.append((px, py))
            continue

        normal_x = px - closest_x
        normal_y = py - closest_y
        normal_length = math.hypot(normal_x, normal_y)
        if normal_length < 1e-4:
            normal_x = center_x - px
            normal_y = center_y - py
            normal_length = math.hypot(normal_x, normal_y)
            if normal_length < 1e-4:
                raise ValueError("来福士裙房顶点无法确定信义街外推方向")
        shift = clear_distance - closest_distance
        refined.append(
            (
                px + normal_x / normal_length * shift,
                py + normal_y / normal_length * shift,
            )
        )

    return refined
