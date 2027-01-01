"""
重庆渝中半岛真实地理数据三维几何预处理器入口
编排 Terrarium 裸地 DTM 重建、立体路网零缺陷精修、建筑路基清障及前端雷达/轨道数据包导出
"""

import json
import sys
from pathlib import Path

_SRC_DIR = str(Path(__file__).resolve().parent)
if _SRC_DIR not in sys.path:
    sys.path.insert(0, _SRC_DIR)

from dtm.city_exports_builder import (
    build_radar_pack,
    build_transit_splines,
    extract_buildings_and_grade_dtm,
    find_safe_spawn_pose,
)
from dtm.road_network_processor import apply_manual_gis_refinements, extract_and_refine_roads
from dtm.terrarium_dtm import (
    COL_GRID_N,
    ELEVATION_DATUM,
    HALF_EXTENT,
    VIS_GRID_N,
    WATER_SURFACE_ELEV,
    TerrariumSampler,
    build_bare_earth_dtm,
    extract_water_polygons,
)


def main() -> None:
    repo_root = Path(__file__).resolve().parents[3]
    cache_dir = repo_root / "blender" / "raw-exports" / "gis-cache"
    manifest = json.loads((cache_dir / "slice_manifest.json").read_text(encoding="utf-8"))
    osm = json.loads((cache_dir / "yuzhong_osm.json").read_text(encoding="utf-8"))

    slice_cfg = manifest["slice"]
    sampler = TerrariumSampler(
        manifest["dem"]["zoom"],
        manifest["dem"]["tiles"],
        slice_cfg["originLat"],
        slice_cfg["originLon"],
    )

    nodes: dict[int, tuple[float, float]] = {}
    ways: dict[int, dict] = {}
    relations: list[dict] = []

    for el in osm["elements"]:
        etype = el["type"]
        if etype == "node":
            nodes[el["id"]] = sampler.to_local_xy(el["lat"], el["lon"])
        elif etype == "way":
            ways[el["id"]] = el
        elif etype == "relation":
            relations.append(el)

    water_polys = extract_water_polygons(ways, relations, nodes)
    dtm, water_mask = build_bare_earth_dtm(sampler, water_polys)

    roads_out, road_meta, drivable_indices = extract_and_refine_roads(ways, nodes, dtm)
    buildings_out, hero_footprints, graded_dtm, vis_z_grid, col_z_grid = (
        extract_buildings_and_grade_dtm(
            ways,
            nodes,
            dtm,
            water_mask,
            roads_out,
            drivable_indices,
        )
    )
    # 保持既有地形整平采样结果不变，只修正导出的道路宽度与入桥口节点。
    apply_manual_gis_refinements(roads_out)
    spawn = find_safe_spawn_pose(roads_out, buildings_out, hero_footprints, graded_dtm)
    monorails_out, transit_lines_web = build_transit_splines(roads_out)

    spec = {
        "meta": {
            "originLat": slice_cfg["originLat"],
            "originLon": slice_cfg["originLon"],
            "elevationDatum": ELEVATION_DATUM,
            "waterZ": round(WATER_SURFACE_ELEV - ELEVATION_DATUM, 2),
            "halfExtent": HALF_EXTENT,
            "visGridN": VIS_GRID_N,
            "colGridN": COL_GRID_N,
            "spawn": spawn,
        },
        "terrain": {
            "visZ": vis_z_grid,
            "colZ": col_z_grid,
        },
        "roads": roads_out,
        "monorails": monorails_out,
        "buildings": buildings_out,
        "heroFootprints": {str(k): v for k, v in hero_footprints.items()},
    }

    out_path = cache_dir / "yuzhong_3d_spec.json"
    out_path.write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")

    transit_out_path = repo_root / "apps" / "web-client" / "public" / "chunks" / "yuzhong_0_0.transit.json"
    transit_out_path.parent.mkdir(parents=True, exist_ok=True)
    transit_out_path.write_text(
        json.dumps({"lines": transit_lines_web}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    radar_pack = build_radar_pack(
        vis_z_grid,
        roads_out,
        buildings_out,
        hero_footprints,
        transit_lines_web,
        road_meta,
    )
    radar_out_path = repo_root / "apps" / "web-client" / "public" / "chunks" / "yuzhong_0_0.radar.json"
    radar_out_path.parent.mkdir(parents=True, exist_ok=True)
    radar_out_path.write_text(json.dumps(radar_pack, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    flat_z = [z + ELEVATION_DATUM for row in vis_z_grid for z in row]
    print(
        f"[dtm-preprocessor] Done: terrain=[{min(flat_z):.1f}m .. {max(flat_z):.1f}m], "
        f"roads={len(roads_out)}, connections={len(radar_pack.get('roadConnections', []))}, "
        f"radarPack={radar_out_path.stat().st_size / 1024:.1f}KB, "
        f"buildings={len(buildings_out)}, spawn=({spawn['east']:.1f}, {spawn['north']:.1f}, "
        f"z={spawn['z']:.1f}m / alt={spawn['z'] + ELEVATION_DATUM:.1f}m)"
    )


if __name__ == "__main__":
    main()
