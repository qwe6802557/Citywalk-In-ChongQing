"""
重庆渝中半岛真实地理数据三维几何预处理器
将 AWS Terrarium Zoom-15 DEM 瓦片与 OpenStreetMap 矢量要素转换为：
- 滤除摩天楼雷达反射尖峰后的真实裸地高程网格 (Bare-Earth DTM)
- 嘉陵江与长江真实河道掩膜与江岸护坡
- 过滤地下隧道后的立体地表道路、千厮门/东水门跨江大桥及单轨高架
- 基底自动下延防悬空的 400+ 栋真实渝中半岛建筑体块轮廓
"""

import base64
import json
import math
import struct
import zlib
from pathlib import Path


ELEVATION_DATUM = 168.0
WATER_SURFACE_ELEV = 165.0
RIVERBED_ELEV = 158.5
HALF_EXTENT = 900.0
VIS_GRID_N = 145
COL_GRID_N = 73


def read_png_rgb(path: Path) -> tuple[int, int, int, list[bytearray]]:
    """解码 8-bit RGB/RGBA Terrarium 高程 PNG 瓦片"""
    data = path.read_bytes()
    pos = 8
    width = height = color_type = 0
    idat = bytearray()
    while pos < len(data):
        length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
        chunk = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, _, color_type = struct.unpack(">IIBB", chunk[:10])
        elif ctype == b"IDAT":
            idat.extend(chunk)
    raw = zlib.decompress(bytes(idat))
    bpp = 3 if color_type == 2 else 4
    stride = width * bpp
    rows: list[bytearray] = []
    prev = bytearray(stride)
    idx = 0
    for _ in range(height):
        flt = raw[idx]
        idx += 1
        cur = bytearray(raw[idx : idx + stride])
        idx += stride
        if flt == 1:
            for x in range(bpp, stride):
                cur[x] = (cur[x] + cur[x - bpp]) & 0xFF
        elif flt == 2:
            for x in range(stride):
                cur[x] = (cur[x] + prev[x]) & 0xFF
        elif flt == 3:
            for x in range(stride):
                left = cur[x - bpp] if x >= bpp else 0
                cur[x] = (cur[x] + ((left + prev[x]) >> 1)) & 0xFF
        elif flt == 4:
            for x in range(stride):
                a = cur[x - bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x - bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                cur[x] = (cur[x] + pr) & 0xFF
        prev = cur
        rows.append(cur)
    return width, height, bpp, rows


class TerrariumSampler:
    """支持亚像素双线性插值的 Terrarium 高程采样器"""

    def __init__(self, zoom: int, tile_entries: list[dict], origin_lat: float, origin_lon: float):
        self.zoom = zoom
        self.n_tiles = 2 ** zoom
        self.origin_lat = origin_lat
        self.origin_lon = origin_lon
        self.m_per_deg_lat = 110845.0
        self.m_per_deg_lon = 111319.5 * math.cos(math.radians(origin_lat))
        self.tiles: dict[tuple[int, int], tuple[int, int, int, list[bytearray]]] = {}
        for item in tile_entries:
            self.tiles[(item["x"], item["y"])] = read_png_rgb(Path(item["file"]))

    def to_local_xy(self, lat: float, lon: float) -> tuple[float, float]:
        east = (lon - self.origin_lon) * self.m_per_deg_lon
        north = (lat - self.origin_lat) * self.m_per_deg_lat
        return east, north

    def to_lat_lon(self, east: float, north: float) -> tuple[float, float]:
        lat = self.origin_lat + north / self.m_per_deg_lat
        lon = self.origin_lon + east / self.m_per_deg_lon
        return lat, lon

    def _pixel_elev(self, tx: int, ty: int, px: int, py: int) -> float:
        tile = self.tiles.get((tx, ty))
        if tile is None:
            return ELEVATION_DATUM
        _, _, bpp, rows = tile
        px_c = min(255, max(0, px))
        py_c = min(255, max(0, py))
        row = rows[py_c]
        off = px_c * bpp
        r, g, b = row[off], row[off + 1], row[off + 2]
        return (r * 256.0 + g + b / 256.0) - 32768.0

    def sample_local_bilinear(self, east: float, north: float) -> float:
        lat, lon = self.to_lat_lon(east, north)
        xt = (lon + 180.0) / 360.0 * self.n_tiles
        rad = math.radians(lat)
        yt = (1.0 - math.log(math.tan(rad) + 1.0 / math.cos(rad)) / math.pi) / 2.0 * self.n_tiles

        gx = xt * 256.0 - 0.5
        gy = yt * 256.0 - 0.5
        x0 = math.floor(gx)
        y0 = math.floor(gy)
        fx = gx - x0
        fy = gy - y0

        def at(ix: int, iy: int) -> float:
            return self._pixel_elev(ix >> 8, iy >> 8, ix & 255, iy & 255)

        v00 = at(x0, y0)
        v10 = at(x0 + 1, y0)
        v01 = at(x0, y0 + 1)
        v11 = at(x0 + 1, y0 + 1)
        top = v00 * (1.0 - fx) + v10 * fx
        bot = v01 * (1.0 - fx) + v11 * fx
        return top * (1.0 - fy) + bot * fy


def stitch_way_segments(segment_list: list[list[tuple[float, float]]]) -> list[list[tuple[float, float]]]:
    """将 OSM relation 中的多段河岸线拼接为闭合环或连续折线"""
    remaining = [list(seg) for seg in segment_list if len(seg) >= 2]
    chains: list[list[tuple[float, float]]] = []
    eps = 0.25

    def close_pt(a: tuple[float, float], b: tuple[float, float]) -> bool:
        return math.hypot(a[0] - b[0], a[1] - b[1]) <= eps

    while remaining:
        chain = remaining.pop(0)
        changed = True
        while changed:
            changed = False
            for i, seg in enumerate(remaining):
                if close_pt(chain[-1], seg[0]):
                    chain.extend(seg[1:])
                elif close_pt(chain[-1], seg[-1]):
                    chain.extend(reversed(seg[:-1]))
                elif close_pt(chain[0], seg[-1]):
                    chain = seg[:-1] + chain
                elif close_pt(chain[0], seg[0]):
                    chain = list(reversed(seg[1:])) + chain
                else:
                    continue
                remaining.pop(i)
                changed = True
                break
        chains.append(chain)
    return chains


def point_in_polygon(px: float, py: float, poly: list[tuple[float, float]]) -> bool:
    """射线法判定二维点是否位于闭合多边形内部"""
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > py) != (yj > py)) and (px < (xj - xi) * (py - yi) / (yj - yi + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def polygon_signed_area(pts: list[tuple[float, float]]) -> float:
    area = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        area += x1 * y2 - x2 * y1
    return 0.5 * area


def dist_point_to_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    len_sq = vx * vx + vy * vy
    if len_sq <= 1e-9:
        return math.hypot(wx, wy)
    t = max(0.0, min(1.0, (wx * vx + wy * vy) / len_sq))
    dx = px - (ax + t * vx)
    dy = py - (ay + t * vy)
    return math.hypot(dx, dy)


def build_bare_earth_dtm(sampler: TerrariumSampler, water_polys: list[list[tuple[float, float]]]) -> tuple[list[list[float]], list[list[bool]]]:
    """
    构建 145x145 高精度裸地高程网格：
    通过局部低分位地面包络滤波剔除解放碑/洪崖洞超高层建筑的雷达楼顶反射尖峰，保留真实山脊与崖壁地形
    """
    step = (2.0 * HALF_EXTENT) / (VIS_GRID_N - 1)
    raw_grid = [[0.0] * VIS_GRID_N for _ in range(VIS_GRID_N)]
    water_mask = [[False] * VIS_GRID_N for _ in range(VIS_GRID_N)]

    for iy in range(VIS_GRID_N):
        north = -HALF_EXTENT + iy * step
        for ix in range(VIS_GRID_N):
            east = -HALF_EXTENT + ix * step
            elev = sampler.sample_local_bilinear(east, north)
            raw_grid[iy][ix] = elev
            is_water = False
            for poly in water_polys:
                if point_in_polygon(east, north, poly):
                    is_water = True
                    break
            if not is_water and elev < 171.5 and north > 80.0:
                is_water = True
            water_mask[iy][ix] = is_water

    # 局部低分位（12% 分位）开运算剥离摩天楼尖峰（窗口半径 110m ≈ 9 格），校准至渝中真实地面海拔
    win_r = 9
    despiked = [[0.0] * VIS_GRID_N for _ in range(VIS_GRID_N)]
    for iy in range(VIS_GRID_N):
        y0 = max(0, iy - win_r)
        y1 = min(VIS_GRID_N - 1, iy + win_r)
        for ix in range(VIS_GRID_N):
            if water_mask[iy][ix]:
                despiked[iy][ix] = RIVERBED_ELEV
                continue
            x0 = max(0, ix - win_r)
            x1 = min(VIS_GRID_N - 1, ix + win_r)
            samples = []
            for ny in range(y0, y1 + 1, 2):
                for nx in range(x0, x1 + 1, 2):
                    if not water_mask[ny][nx]:
                        samples.append(raw_grid[ny][nx])
            if not samples:
                despiked[iy][ix] = WATER_SURFACE_ELEV + 4.0
            else:
                samples.sort()
                q_idx = int(len(samples) * 0.12)
                ground_est = samples[q_idx]
                clamped = max(WATER_SURFACE_ELEV + 4.0, min(raw_grid[iy][ix], ground_est + 6.0))
                if clamped > 236.0:
                    clamped = 236.0 + (clamped - 236.0) * 0.32
                despiked[iy][ix] = clamped

    # 三轮高斯平滑消除栅格阶梯感，保证四轮物理悬挂驾驶平顺
    curr = despiked
    for _ in range(3):
        nxt = [[0.0] * VIS_GRID_N for _ in range(VIS_GRID_N)]
        for iy in range(VIS_GRID_N):
            for ix in range(VIS_GRID_N):
                if water_mask[iy][ix]:
                    # 河岸边缘柔和下切至河床
                    near_land = False
                    for dy in (-1, 0, 1):
                        for dx in (-1, 0, 1):
                            ny, nx = iy + dy, ix + dx
                            if 0 <= ny < VIS_GRID_N and 0 <= nx < VIS_GRID_N and not water_mask[ny][nx]:
                                near_land = True
                    nxt[iy][ix] = (WATER_SURFACE_ELEV - 2.2) if near_land else RIVERBED_ELEV
                    continue

                acc = 0.0
                wsum = 0.0
                for dy in (-2, -1, 0, 1, 2):
                    ny = iy + dy
                    if ny < 0 or ny >= VIS_GRID_N:
                        continue
                    for dx in (-2, -1, 0, 1, 2):
                        nx = ix + dx
                        if nx < 0 or nx >= VIS_GRID_N:
                            continue
                        w = 4.0 if (dx == 0 and dy == 0) else (2.0 if abs(dx) + abs(dy) == 1 else 1.0)
                        val = (WATER_SURFACE_ELEV + 2.0) if water_mask[ny][nx] else curr[ny][nx]
                        acc += val * w
                        wsum += w
                nxt[iy][ix] = acc / wsum
        curr = nxt

    return curr, water_mask


def sample_dtm_grid(dtm: list[list[float]], east: float, north: float) -> float:
    """从平滑后的裸地 DTM 网格双线性插值读取相对基准面高度 z"""
    step = (2.0 * HALF_EXTENT) / (VIS_GRID_N - 1)
    fx = (east + HALF_EXTENT) / step
    fy = (north + HALF_EXTENT) / step
    fx = max(0.0, min(VIS_GRID_N - 1.001, fx))
    fy = max(0.0, min(VIS_GRID_N - 1.001, fy))
    ix = int(fx)
    iy = int(fy)
    tx = fx - ix
    ty = fy - iy
    v00 = dtm[iy][ix]
    v10 = dtm[iy][ix + 1]
    v01 = dtm[iy + 1][ix]
    v11 = dtm[iy + 1][ix + 1]
    elev = (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty
    return elev - ELEVATION_DATUM


def parse_height_meters(tags: dict) -> float:
    raw_h = tags.get("height", "")
    if raw_h:
        cleaned = "".join(ch for ch in str(raw_h) if (ch.isdigit() or ch == "."))
        if cleaned:
            return max(6.0, min(345.0, float(cleaned)))
    levels = tags.get("building:levels", "")
    if levels:
        cleaned = "".join(ch for ch in str(levels) if (ch.isdigit() or ch == "."))
        if cleaned:
            return max(6.0, min(345.0, float(cleaned) * 3.35))
    btype = tags.get("building", "")
    if btype in ("commercial", "office", "hotel"):
        return 46.0
    if btype in ("apartments", "residential"):
        return 32.0
    return 19.5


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

    # 提取嘉陵江与长江水域多边形
    water_polys: list[list[tuple[float, float]]] = []
    for wid, w in ways.items():
        tags = w.get("tags", {})
        if tags.get("natural") == "water":
            pts = [nodes[nid] for nid in w.get("nodes", []) if nid in nodes]
            if len(pts) >= 4:
                water_polys.append(pts)

    for rel in relations:
        tags = rel.get("tags", {})
        if tags.get("natural") != "water":
            continue
        outer_segs = []
        for mem in rel.get("members", []):
            if mem.get("type") == "way" and mem.get("role") in ("outer", ""):
                mw = ways.get(mem["ref"])
                if mw:
                    pts = [nodes[nid] for nid in mw.get("nodes", []) if nid in nodes]
                    if len(pts) >= 2:
                        outer_segs.append(pts)
        for chain in stitch_way_segments(outer_segs):
            if len(chain) >= 4:
                water_polys.append(chain)

    dtm, water_mask = build_bare_earth_dtm(sampler, water_polys)

    # 提取立体道路、跨江大桥与轻轨 2 号线
    road_widths = {
        "motorway": 13.0,
        "trunk": 12.0,
        "primary": 11.0,
        "secondary": 9.0,
        "tertiary": 7.2,
        "residential": 6.2,
        "motorway_link": 7.0,
        "trunk_link": 7.0,
        "primary_link": 6.8,
        "pedestrian": 5.8,
        "steps": 3.2,
    }
    roads_out = []
    monorails_out = []

    for wid, w in ways.items():
        tags = w.get("tags", {})
        if tags.get("tunnel") in ("yes", "building_passage") or int(str(tags.get("layer", "0")).split(";")[0].strip() or "0") < 0:
            continue

        hw = tags.get("highway")
        rw = tags.get("railway")
        if hw not in road_widths and rw != "monorail":
            continue

        raw_pts = [nodes[nid] for nid in w.get("nodes", []) if nid in nodes]
        clipped = [
            pt for pt in raw_pts
            if abs(pt[0]) <= HALF_EXTENT - 4.0 and abs(pt[1]) <= HALF_EXTENT - 4.0
        ]
        if len(clipped) < 2:
            continue

        is_bridge = tags.get("bridge") in ("yes", "viaduct")
        name = tags.get("name", "")
        layer = max(0, int(str(tags.get("layer", "0")).split(";")[0].strip() or "0"))

        # 细分长线段使道路完美贴合山城起伏坡度
        subdivided: list[tuple[float, float]] = [clipped[0]]
        for i in range(len(clipped) - 1):
            ax, ay = clipped[i]
            bx, by = clipped[i + 1]
            seg_len = math.hypot(bx - ax, by - ay)
            n_sub = max(1, int(seg_len / 14.0))
            for s in range(1, n_sub + 1):
                t = s / n_sub
                subdivided.append((ax + (bx - ax) * t, ay + (by - ay) * t))

        pts_3d: list[list[float]] = []
        if is_bridge and "千厮门" in name:
            # 千厮门双幅桥面在 OSM 中方向相反，按绝对北向坐标 py 统一解算高程以保证双幅严格同层零错位
            for px, py in subdivided:
                qsm_t = max(0.0, min(1.0, (py - 200.0) / 585.0))
                z_base = 42.6 * (1.0 - qsm_t) + 38.4 * qsm_t
                arch = math.sin(qsm_t * math.pi) * 2.8
                ground_z = sample_dtm_grid(dtm, px, py)
                z_val = max(ground_z + 0.45, z_base + arch)
                pts_3d.append([round(px, 2), round(py, 2), round(z_val, 2)])
        elif is_bridge and ("东水门" in name or layer >= 2):
            # 跨江大桥与高层立交采用桥头地形锚定 + 平顺拱度插值，避免掉入江面
            z_start = max(24.0, sample_dtm_grid(dtm, subdivided[0][0], subdivided[0][1]) + layer * 4.2)
            z_end = max(20.0, sample_dtm_grid(dtm, subdivided[-1][0], subdivided[-1][1]) + layer * 3.8)
            total_len = sum(
                math.hypot(subdivided[i + 1][0] - subdivided[i][0], subdivided[i + 1][1] - subdivided[i][1])
                for i in range(len(subdivided) - 1)
            )
            acc_len = 0.0
            for i, (px, py) in enumerate(subdivided):
                if i > 0:
                    acc_len += math.hypot(px - subdivided[i - 1][0], py - subdivided[i - 1][1])
                t = acc_len / max(1.0, total_len)
                arch = math.sin(t * math.pi) * 1.2
                ground_z = sample_dtm_grid(dtm, px, py)
                z_val = max(ground_z + 0.45, z_start * (1.0 - t) + z_end * t + arch)
                pts_3d.append([round(px, 2), round(py, 2), round(z_val, 2)])
        else:
            offset_z = 7.5 if rw == "monorail" else (0.48 + layer * 4.5 if is_bridge else 0.55)
            for px, py in subdivided:
                z_val = sample_dtm_grid(dtm, px, py) + offset_z
                pts_3d.append([round(px, 2), round(py, 2), round(z_val, 2)])

        if rw == "monorail":
            monorails_out.append({"id": wid, "name": name or "轨道交通2号线", "points": pts_3d})
        else:
            roads_out.append({
                "id": wid,
                "name": name,
                "kind": hw,
                "bridge": is_bridge,
                "width": road_widths[hw],
                "points": pts_3d,
            })

    # 由 Blender 精细化地标雕刻模块接管的 OSM 建筑 ID（从通用粗模合批中剔除，杜绝面片重叠）
    hero_building_ids = {
        939578294,   # 洪崖洞民俗风貌区
        589752618,   # 抗战胜利纪功碑暨人民解放纪念碑
        1307164454,  # 重庆来福士广场阶梯裙楼
        748910920,   # 来福士 T1 塔楼
        661717190,   # 来福士 T2 塔楼（水晶连廊支撑塔）
        661717191,   # 来福士 T3S 塔楼（水晶连廊支撑塔）
        748910918,   # 来福士 T4S 塔楼（水晶连廊支撑塔）
        748910919,   # 来福士 T5 塔楼（水晶连廊支撑塔）
        748910921,   # 来福士 T6 塔楼
        748910916,   # 来福士 T3N 350m 塔楼
        748910917,   # 来福士 T4N 350m 塔楼
        661717188,   # 来福士水晶连廊（OSM 未标悬空底高，必须剔除以防拉出实心巨墙）
        412612156,   # 重庆国泰艺术中心（筷子楼）
        1314075403,  # 重庆环球金融中心 WFC
        1423606094,  # WFC 重叠底商子块
        809713509,   # 嘉陵江畔轻轨穿楼 15 层商住大楼精雕接管位
    }

    hero_footprints: dict[int, dict] = {}

    # 提取并分类真实建筑轮廓（基底自动向下延伸 5m 嵌入山体斜坡防止悬空）
    buildings_out = []
    for wid, w in ways.items():
        tags = w.get("tags", {})
        if not tags.get("building"):
            continue
        pts = [nodes[nid] for nid in w.get("nodes", []) if nid in nodes]
        if len(pts) < 4:
            continue
        if math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 0.2:
            pts = pts[:-1]
        if len(pts) < 3:
            continue

        area = polygon_signed_area(pts)
        if area < 0:
            pts = list(reversed(pts))

        if wid in hero_building_ids:
            ground_samples = [sample_dtm_grid(dtm, p[0], p[1]) for p in pts]
            hero_footprints[wid] = {
                "id": wid,
                "name": tags.get("name", ""),
                "height": parse_height_meters(tags),
                "minGroundZ": round(min(ground_samples), 2),
                "medGroundZ": round(sorted(ground_samples)[len(ground_samples) // 2], 2),
                "maxGroundZ": round(max(ground_samples), 2),
                "footprint": [[round(p[0], 2), round(p[1], 2)] for p in pts],
            }
            continue

        cx = sum(p[0] for p in pts) / len(pts)
        cy = sum(p[1] for p in pts) / len(pts)
        if abs(cx) > HALF_EXTENT - 15.0 or abs(cy) > HALF_EXTENT - 15.0:
            continue

        if abs(area) < 28.0 or abs(area) > 55000.0:
            continue

        ground_samples = [sample_dtm_grid(dtm, p[0], p[1]) for p in pts]
        min_gz = min(ground_samples)
        med_gz = sorted(ground_samples)[len(ground_samples) // 2]
        height_m = parse_height_meters(tags)
        name = tags.get("name", "")

        if "洪崖洞" in name or (abs(cx) < 160.0 and -40.0 < cy < 130.0 and med_gz < 42.0):
            style = "diaojiaolou"
        elif height_m >= 95.0 or "来福士" in name or "环球金融" in name or "威斯汀" in name or "国贸" in name:
            style = "glass_tower"
        elif height_m >= 42.0:
            style = "modern_midrise"
        else:
            style = "hillside_block"

        buildings_out.append({
            "id": wid,
            "name": name,
            "style": style,
            "baseZ": round(min_gz - 5.0, 2),
            "topZ": round(med_gz + height_m, 2),
            "footprint": [[round(p[0], 2), round(p[1], 2)] for p in pts],
        })

    # 将地表道路路基周边的地形网格顶点压平至路面下方 0.48m，彻底消除凸坡地形穿透路面
    grid_step = (2.0 * HALF_EXTENT) / (VIS_GRID_N - 1)
    graded_dtm = [row[:] for row in dtm]
    for rd in roads_out:
        if rd["bridge"] or rd["kind"] == "steps":
            continue
        hw_clear = rd["width"] * 0.5 + 5.0
        pts = rd["points"]
        for i in range(len(pts) - 1):
            ax, ay, az = pts[i]
            bx, by, bz = pts[i + 1]
            min_x = max(0, int((min(ax, bx) - hw_clear + HALF_EXTENT) / grid_step))
            max_x = min(VIS_GRID_N - 1, int((max(ax, bx) + hw_clear + HALF_EXTENT) / grid_step) + 1)
            min_y = max(0, int((min(ay, by) - hw_clear + HALF_EXTENT) / grid_step))
            max_y = min(VIS_GRID_N - 1, int((max(ay, by) + hw_clear + HALF_EXTENT) / grid_step) + 1)
            vx, vy = bx - ax, by - ay
            lsq = vx * vx + vy * vy
            for iy in range(min_y, max_y + 1):
                gy = -HALF_EXTENT + iy * grid_step
                for ix in range(min_x, max_x + 1):
                    if water_mask[iy][ix]:
                        continue
                    gx = -HALF_EXTENT + ix * grid_step
                    t = 0.0 if lsq <= 1e-8 else max(0.0, min(1.0, ((gx - ax) * vx + (gy - ay) * vy) / lsq))
                    d = math.hypot(gx - (ax + t * vx), gy - (ay + t * vy))
                    if d <= hw_clear:
                        rz_elev = (az + t * (bz - az)) + ELEVATION_DATUM
                        target_elev = rz_elev - 0.52
                        blend = 1.0 if d <= hw_clear * 0.6 else (hw_clear - d) / (hw_clear * 0.4)
                        cur_e = graded_dtm[iy][ix]
                        if cur_e > target_elev:
                            graded_dtm[iy][ix] = cur_e * (1.0 - blend) + target_elev * blend

    vis_z_grid = [
        [round(graded_dtm[iy][ix] - ELEVATION_DATUM, 3) for ix in range(VIS_GRID_N)]
        for iy in range(VIS_GRID_N)
    ]
    col_z_grid = [
        [round(graded_dtm[iy * 2][ix * 2] - ELEVATION_DATUM, 3) for ix in range(COL_GRID_N)]
        for iy in range(COL_GRID_N)
    ]

    def is_clear_of_buildings(px: float, py: float, margin: float = 4.6) -> bool:
        all_footprints = [b["footprint"] for b in buildings_out] + [
            hf["footprint"] for hf in hero_footprints.values()
        ]
        for fp in all_footprints:
            if point_in_polygon(px, py, fp):
                return False
            for k in range(len(fp)):
                ax, ay = fp[k]
                bx, by = fp[(k + 1) % len(fp)]
                if dist_point_to_segment(px, py, ax, ay, bx, by) < margin:
                    return False
        return True

    # 求解洪崖洞 / 千厮门南桥头周边绝对无建筑遮挡的主干道安全出生点（同步给出角色与前方载具坐标）
    spawn_east, spawn_north = 0.0, 0.0
    best_dist = 1e9
    spawn_z = sample_dtm_grid(graded_dtm, 0.0, 0.0) + 0.6
    spawn_yaw = 0.0
    veh_east, veh_north, veh_z = 0.0, 6.0, spawn_z

    for rd in roads_out:
        if rd["kind"] not in ("primary", "secondary"):
            continue
        pts = rd["points"]
        for i in range(1, len(pts) - 2):
            px, py, pz = pts[i]
            nx, ny, nz = pts[i + 1]
            seg_d = math.hypot(nx - px, ny - py)
            if seg_d < 4.5:
                continue
            tx, ty = (nx - px) / seg_d, (ny - py) / seg_d
            vx_cand = px + tx * 5.8
            vy_cand = py + ty * 5.8
            vz_cand = pz + ((nz - pz) / seg_d) * 5.8
            d_origin = math.hypot(px - 25.0, py - 40.0)
            if d_origin < best_dist and is_clear_of_buildings(px, py, 4.8) and is_clear_of_buildings(vx_cand, vy_cand, 4.8):
                best_dist = d_origin
                spawn_east, spawn_north, spawn_z = px, py, pz
                veh_east, veh_north, veh_z = vx_cand, vy_cand, vz_cand
                spawn_yaw = math.atan2(tx, -ty)

    # 构建同源三维轨道交通样条：2 号线临江穿楼跨座式单轨 + 6 号线千厮门大桥下层钢桁架跨江线
    pierce_center_e, pierce_center_n = -328.0, 136.5
    pierce_ang = math.radians(1.12)
    cos_p, sin_p = math.cos(pierce_ang), math.sin(pierce_ang)
    line2_pts_blender: list[list[float]] = []
    n_l2 = 36
    for i in range(n_l2 + 1):
        u_off = -418.0 + (480.0 * i) / n_l2
        # 西段沿嘉陵江崖壁平顺爬升并微弯贴合山体，穿楼段 [-45m, +45m] 保持绝对平直水平以穿过 6F-8F 站厅
        if u_off < -55.0:
            ramp_t = min(1.0, (-55.0 - u_off) / 363.0)
            smooth_ramp = ramp_t * ramp_t * (3.0 - 2.0 * ramp_t)
            z_rail = 35.0 + smooth_ramp * 11.5
            v_curve = -math.sin(ramp_t * math.pi * 0.65) * 4.5
        else:
            z_rail = 35.0
            v_curve = 0.0
        pe = pierce_center_e + u_off * cos_p - v_curve * sin_p
        pn = pierce_center_n + u_off * sin_p + v_curve * cos_p
        line2_pts_blender.append([round(pe, 2), round(pn, 2), round(z_rail, 2)])

    qsm_ways = [
        rd["points"]
        for rd in roads_out
        if rd.get("bridge") and "千厮门" in rd.get("name", "") and len(rd["points"]) >= 12
    ]
    line6_pts_blender: list[list[float]] = []
    if qsm_ways:
        p_main = sorted(max(qsm_ways, key=len), key=lambda q: q[1])
        p_sub = min(qsm_ways, key=len) if len(qsm_ways) >= 2 else p_main
        for pt in p_main:
            nearest = min(p_sub, key=lambda q: (q[0] - pt[0]) ** 2 + (q[1] - pt[1]) ** 2)
            if math.hypot(pt[0] - nearest[0], pt[1] - nearest[1]) < 40.0:
                cx_b = 0.5 * (pt[0] + nearest[0])
                cy_b = 0.5 * (pt[1] + nearest[1])
                cz_b = 0.5 * (pt[2] + nearest[2]) - 5.95
            else:
                cx_b, cy_b, cz_b = pt[0], pt[1], pt[2] - 5.95
            line6_pts_blender.append([round(cx_b, 2), round(cy_b, 2), round(cz_b, 2)])

    monorails_out = [
        {
            "id": "line2_pierce",
            "name": "轨道交通2号线 · 临江穿楼段",
            "kind": "monorail",
            "stationCenter": [pierce_center_e, pierce_center_n, 35.0],
            "stationAngleRad": round(pierce_ang, 5),
            "points": line2_pts_blender,
        },
        {
            "id": "line6_qiansimen",
            "name": "轨道交通6号线 · 千厮门大桥下层跨江段",
            "kind": "metro",
            "points": line6_pts_blender,
        },
    ]

    spec = {
        "meta": {
            "originLat": slice_cfg["originLat"],
            "originLon": slice_cfg["originLon"],
            "elevationDatum": ELEVATION_DATUM,
            "waterZ": round(WATER_SURFACE_ELEV - ELEVATION_DATUM, 2),
            "halfExtent": HALF_EXTENT,
            "visGridN": VIS_GRID_N,
            "colGridN": COL_GRID_N,
            "spawn": {
                "east": round(spawn_east, 2),
                "north": round(spawn_north, 2),
                "z": round(spawn_z, 2),
                "yaw": round(spawn_yaw, 3),
                "vehicleEast": round(veh_east, 2),
                "vehicleNorth": round(veh_north, 2),
                "vehicleZ": round(veh_z, 2),
            },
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

    # 导出供前端 GTA 式 3D 立体分层小地图雷达直接消费的紧凑矢量与高程数据包（已统一为 Three.js Y-up 坐标）
    flat_vis = [z for row in vis_z_grid for z in row]
    min_rel_y = min(flat_vis)
    max_rel_y = max(flat_vis)
    span_rel_y = max(1e-3, max_rel_y - min_rel_y)

    # 行序 iz=0..N-1 对应 Three.js Z 从 -900(北) 到 +900(南)，列序 ix=0..N-1 对应 X 从 -900(西) 到 +900(东)
    height_bytes = bytearray(VIS_GRID_N * VIS_GRID_N)
    for iz in range(VIS_GRID_N):
        src_iy = (VIS_GRID_N - 1) - iz
        for ix in range(VIS_GRID_N):
            norm = (vis_z_grid[src_iy][ix] - min_rel_y) / span_rel_y
            height_bytes[iz * VIS_GRID_N + ix] = min(255, max(0, round(norm * 255)))

    tier_map = {
        "motorway": 0,
        "trunk": 0,
        "primary": 0,
        "secondary": 1,
        "motorway_link": 1,
        "trunk_link": 1,
        "primary_link": 1,
        "tertiary": 2,
        "residential": 2,
        "pedestrian": 2,
        "steps": 3,
    }

    radar_roads = []
    for rd in roads_out:
        pts_src = rd["points"]
        pts_three: list[list[float]] = []
        for idx, (e, no, z_rel) in enumerate(pts_src):
            x3, y3, z3 = round(e, 1), round(z_rel, 1), round(-no, 1)
            if idx > 0 and idx < len(pts_src) - 1:
                px3, _, pz3 = pts_three[-1]
                if math.hypot(x3 - px3, z3 - pz3) < 4.5:
                    continue
            pts_three.append([x3, y3, z3])
        if len(pts_three) >= 2:
            avg_y = round(sum(p[1] for p in pts_three) / len(pts_three), 1)
            radar_roads.append({
                "id": rd["id"],
                "name": rd["name"],
                "tier": tier_map.get(rd["kind"], 2),
                "bridge": bool(rd["bridge"]),
                "avgY": avg_y,
                "pts": pts_three,
            })

    radar_buildings = []
    for b in buildings_out:
        fp = b["footprint"]
        pts_xz = [[round(p[0], 1), round(-p[1], 1)] for p in fp]
        cx3 = round(sum(p[0] for p in pts_xz) / len(pts_xz), 1)
        cz3 = round(sum(p[1] for p in pts_xz) / len(pts_xz), 1)
        radar_buildings.append({
            "hero": False,
            "y": round(float(b["baseZ"]) + 5.0, 1),
            "cx": cx3,
            "cz": cz3,
            "pts": pts_xz,
        })

    # 仅保留真实地标建筑基底（跳过已剔除的 661717188 水晶连廊悬空投影避免遮盖 8 座塔楼轮廓）
    for wid, hf in hero_footprints.items():
        if wid == 661717188:
            continue
        fp = hf["footprint"]
        pts_xz = [[round(p[0], 1), round(-p[1], 1)] for p in fp]
        cx3 = round(sum(p[0] for p in pts_xz) / len(pts_xz), 1)
        cz3 = round(sum(p[1] for p in pts_xz) / len(pts_xz), 1)
        radar_buildings.append({
            "hero": True,
            "y": round(float(hf["medGroundZ"]), 1),
            "cx": cx3,
            "cz": cz3,
            "pts": pts_xz,
        })

    def to_three_pts(pts_b: list[list[float]]) -> list[list[float]]:
        return [[round(p[0], 2), round(p[2], 2), round(-p[1], 2)] for p in pts_b]

    transit_lines_web = [
        {
            "id": "line2_pierce",
            "name": "轨道2号线 · 轻轨穿楼线",
            "kind": "monorail",
            "color": "#10b981",
            "carCount": 4,
            "carLength": 13.4,
            "carSpacing": 14.3,
            "cruiseSpeedMs": 15.5,
            "stationStopCoord": [round(pierce_center_e, 2), 35.0, round(-pierce_center_n, 2)],
            "dwellSeconds": 4.2,
            "pts": to_three_pts(line2_pts_blender),
        },
        {
            "id": "line6_qiansimen",
            "name": "轨道6号线 · 千厮门跨江线",
            "kind": "metro",
            "color": "#ec4899",
            "carCount": 6,
            "carLength": 14.8,
            "carSpacing": 15.8,
            "cruiseSpeedMs": 20.5,
            "stationStopCoord": None,
            "dwellSeconds": 2.0,
            "pts": to_three_pts(line6_pts_blender),
        },
    ]

    transit_out_path = repo_root / "apps" / "web-client" / "public" / "chunks" / "yuzhong_0_0.transit.json"
    transit_out_path.parent.mkdir(parents=True, exist_ok=True)
    transit_out_path.write_text(
        json.dumps({"lines": transit_lines_web}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    radar_pack = {
        "halfExtent": HALF_EXTENT,
        "elevationDatum": ELEVATION_DATUM,
        "waterY": round(WATER_SURFACE_ELEV - ELEVATION_DATUM, 2),
        "gridN": VIS_GRID_N,
        "minY": round(min_rel_y, 3),
        "maxY": round(max_rel_y, 3),
        "heightB64": base64.b64encode(bytes(height_bytes)).decode("ascii"),
        "roads": radar_roads,
        "transitLines": [
            {
                "id": tl["id"],
                "color": tl["color"],
                "pts": tl["pts"],
            }
            for tl in transit_lines_web
        ],
        "buildings": radar_buildings,
    }
    radar_out_path = repo_root / "apps" / "web-client" / "public" / "chunks" / "yuzhong_0_0.radar.json"
    radar_out_path.parent.mkdir(parents=True, exist_ok=True)
    radar_out_path.write_text(json.dumps(radar_pack, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    flat_z = [z + ELEVATION_DATUM for row in vis_z_grid for z in row]
    print(
        f"[dtm-preprocessor] Done: terrain=[{min(flat_z):.1f}m .. {max(flat_z):.1f}m], "
        f"roads={len(roads_out)}, radarPack={radar_out_path.stat().st_size / 1024:.1f}KB, "
        f"buildings={len(buildings_out)}, spawn=({spawn_east:.1f}, {spawn_north:.1f}, z={spawn_z:.1f}m / alt={spawn_z + ELEVATION_DATUM:.1f}m)"
    )


if __name__ == "__main__":
    main()
