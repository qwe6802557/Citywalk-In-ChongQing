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
    road_meta: list[dict] = []
    monorails_out = []
    water_rel_z = WATER_SURFACE_ELEV - ELEVATION_DATUM

    # OSM 缺失 tunnel=yes 标签的地下车库/裙楼下穿通道（避免与来福士实心裙楼互穿）
    excluded_underpass_road_ids = {
        818780576,  # 陕西路穿行来福士 B1/B2 地下通道段
    }

    for wid, w in ways.items():
        if wid in excluded_underpass_road_ids:
            continue
        tags = w.get("tags", {})
        if tags.get("tunnel") in ("yes", "building_passage") or int(str(tags.get("layer", "0")).split(";")[0].strip() or "0") < 0:
            continue

        hw = tags.get("highway")
        rw = tags.get("railway")
        if hw not in road_widths and rw != "monorail":
            continue

        raw_pairs = [(nid, nodes[nid]) for nid in w.get("nodes", []) if nid in nodes]
        clipped_pairs = [
            (nid, pt) for nid, pt in raw_pairs
            if abs(pt[0]) <= HALF_EXTENT - 4.0 and abs(pt[1]) <= HALF_EXTENT - 4.0
        ]
        if len(clipped_pairs) < 2:
            continue

        clipped = [pt for _, pt in clipped_pairs]
        start_nid = clipped_pairs[0][0]
        end_nid = clipped_pairs[-1][0]

        is_bridge = tags.get("bridge") in ("yes", "viaduct")
        is_oneway = str(tags.get("oneway", "")).lower() in ("yes", "1", "-1")
        name = tags.get("name", "")
        layer = max(0, int(str(tags.get("layer", "0")).split(";")[0].strip() or "0"))

        # 细分长线段使道路完美贴合山城起伏坡度，同时保留每个 OSM 原始节点在细分点列中的精确索引
        subdivided: list[tuple[float, float]] = [clipped[0]]
        node_pt_indices: dict[int, int] = {clipped_pairs[0][0]: 0}
        for i in range(len(clipped) - 1):
            ax, ay = clipped[i]
            bx, by = clipped[i + 1]
            seg_len = math.hypot(bx - ax, by - ay)
            n_sub = max(1, int(seg_len / 14.0))
            for s in range(1, n_sub + 1):
                t = s / n_sub
                subdivided.append((ax + (bx - ax) * t, ay + (by - ay) * t))
            node_pt_indices[clipped_pairs[i + 1][0]] = len(subdivided) - 1

        # 依据真实单向分幅车道数收束桥面宽度，彻底杜绝并行双幅高架横向重叠穿模
        width_m = road_widths[hw] if hw in road_widths else 6.0
        if is_bridge and is_oneway and hw != "steps":
            if "千厮门" in name or "东水门" in name:
                width_m = 8.4
            elif hw in ("motorway", "trunk", "primary"):
                width_m = 6.4
            elif hw == "secondary":
                width_m = 5.6
            elif hw and hw.endswith("_link"):
                width_m = 5.6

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
        elif is_bridge and hw != "steps":
            # 普通层高架与滨江引桥剔除江岸河床下切坑洞，按干地包络与平滑纵坡生成桥面高程
            offset_z = 0.48 + max(1, layer) * 4.5
            raw_g = [sample_dtm_grid(dtm, px, py) for px, py in subdivided]
            dry_floor = water_rel_z + 6.5
            dry_indices = [idx for idx, g in enumerate(raw_g) if g >= dry_floor]
            cleaned_g = raw_g[:]
            if dry_indices:
                for idx in range(len(cleaned_g)):
                    if cleaned_g[idx] < dry_floor:
                        left_i = max((d for d in dry_indices if d <= idx), default=dry_indices[0])
                        right_i = min((d for d in dry_indices if d >= idx), default=dry_indices[-1])
                        if left_i == right_i:
                            cleaned_g[idx] = raw_g[left_i]
                        else:
                            frac = (idx - left_i) / (right_i - left_i)
                            cleaned_g[idx] = raw_g[left_i] * (1.0 - frac) + raw_g[right_i] * frac
            else:
                cleaned_g = [max(g, water_rel_z + 8.0) for g in raw_g]

            zs = [g + offset_z for g in cleaned_g]
            # 填平跨度内局部 V 字洼坑并做 8 轮纵向拉普拉斯光顺，消除高架过山车式陡降
            n_z = len(zs)
            for _ in range(3):
                for i in range(1, n_z - 1):
                    for span in (1, 2, 3):
                        li = max(0, i - span)
                        ri = min(n_z - 1, i + span)
                        if ri > li:
                            chord = zs[li] + (zs[ri] - zs[li]) * ((i - li) / (ri - li))
                            if chord - zs[i] > 0.55:
                                zs[i] = chord
            for _ in range(8):
                nxt_z = zs[:]
                for i in range(1, n_z - 1):
                    nxt_z[i] = max(raw_g[i] + 0.65, 0.25 * zs[i - 1] + 0.5 * zs[i] + 0.25 * zs[i + 1])
                zs = nxt_z

            for (px, py), zv in zip(subdivided, zs):
                pts_3d.append([round(px, 2), round(py, 2), round(zv, 2)])
        else:
            offset_z = 7.5 if rw == "monorail" else 0.55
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
                "oneway": is_oneway,
                "width": round(width_m, 2),
                "points": pts_3d,
            })
            road_meta.append({
                "layer": layer,
                "start_nid": start_nid,
                "end_nid": end_nid,
                "node_pt_indices": node_pt_indices,
            })

    def seg_dir_2d(pts_list: list[list[float]], idx: int) -> tuple[float, float]:
        i0 = max(0, idx - 1)
        i1 = min(len(pts_list) - 1, idx + 1)
        dx = pts_list[i1][0] - pts_list[i0][0]
        dy = pts_list[i1][1] - pts_list[i0][1]
        l = math.hypot(dx, dy) or 1.0
        return dx / l, dy / l

    def nearest_point_on_road(px: float, py: float, target_pts: list[list[float]]) -> tuple[float, float, tuple[float, float]]:
        best_d = 1e9
        best_z = target_pts[0][2]
        best_dir = (1.0, 0.0)
        for k in range(len(target_pts) - 1):
            a = target_pts[k]
            b = target_pts[k + 1]
            vx, vy = b[0] - a[0], b[1] - a[1]
            lsq = vx * vx + vy * vy
            t = 0.0 if lsq <= 1e-8 else max(0.0, min(1.0, ((px - a[0]) * vx + (py - a[1]) * vy) / lsq))
            qx, qy = a[0] + vx * t, a[1] + vy * t
            d = math.hypot(px - qx, py - qy)
            if d < best_d:
                best_d = d
                best_z = a[2] + (b[2] - a[2]) * t
                l = math.sqrt(lsq) or 1.0
                best_dir = (vx / l, vy / l)
        return best_d, best_z, best_dir

    # 对齐全城同层并行双幅高架（如嘉陵江滨江路、朝天门隧道、东水门大桥）至统一平齐标高，杜绝高差错位互插
    bridge_indices = [
        idx for idx, rd in enumerate(roads_out)
        if rd["bridge"] and rd["kind"] != "steps" and "千厮门" not in rd["name"] and len(rd["points"]) >= 2
    ]
    for _ in range(2):
        target_z_acc: dict[int, list[float]] = {
            idx: [p[2] for p in roads_out[idx]["points"]] for idx in bridge_indices
        }
        for ai in range(len(bridge_indices)):
            idx_a = bridge_indices[ai]
            rd_a = roads_out[idx_a]
            lay_a = road_meta[idx_a]["layer"]
            for bi in range(ai + 1, len(bridge_indices)):
                idx_b = bridge_indices[bi]
                rd_b = roads_out[idx_b]
                lay_b = road_meta[idx_b]["layer"]
                if lay_a != lay_b:
                    continue
                same_corridor = (rd_a["name"] != "" and rd_a["name"] == rd_b["name"])
                if not same_corridor and not (rd_a["oneway"] and rd_b["oneway"]):
                    continue
                matched_a: list[tuple[int, float]] = []
                matched_b: list[tuple[int, float]] = []
                for pi, p in enumerate(rd_a["points"]):
                    d, zb, dvec = nearest_point_on_road(p[0], p[1], rd_b["points"])
                    if d <= 12.5:
                        da = seg_dir_2d(rd_a["points"], pi)
                        if abs(da[0] * dvec[0] + da[1] * dvec[1]) >= 0.72:
                            matched_a.append((pi, max(p[2], zb)))
                for pi, p in enumerate(rd_b["points"]):
                    d, za, dvec = nearest_point_on_road(p[0], p[1], rd_a["points"])
                    if d <= 12.5:
                        db = seg_dir_2d(rd_b["points"], pi)
                        if abs(db[0] * dvec[0] + db[1] * dvec[1]) >= 0.72:
                            matched_b.append((pi, max(p[2], za)))
                if len(matched_a) >= 2 and len(matched_b) >= 2:
                    for pi, z_hi in matched_a:
                        target_z_acc[idx_a][pi] = max(target_z_acc[idx_a][pi], z_hi)
                    for pi, z_hi in matched_b:
                        target_z_acc[idx_b][pi] = max(target_z_acc[idx_b][pi], z_hi)

        for idx in bridge_indices:
            zs = target_z_acc[idx]
            n_z = len(zs)
            for _ in range(6):
                nxt = zs[:]
                for i in range(1, n_z - 1):
                    nxt[i] = 0.25 * zs[i - 1] + 0.5 * zs[i] + 0.25 * zs[i + 1]
                zs = nxt
            for i, zv in enumerate(zs):
                roads_out[idx]["points"][i][2] = round(zv, 2)

    # 连续衔接共享 OSM 端点的同层高架段与立交匝道（消除匝道端点悬空与高架接口台阶断层）
    node_endpoints: dict[int, list[tuple[int, int]]] = {}
    for idx, meta in enumerate(road_meta):
        if roads_out[idx]["kind"] == "steps":
            continue
        node_endpoints.setdefault(meta["start_nid"], []).append((idx, 0))
        node_endpoints.setdefault(meta["end_nid"], []).append((idx, len(roads_out[idx]["points"]) - 1))

    for nid, refs in node_endpoints.items():
        if len(refs) < 2:
            continue
        bridge_refs = [r for r in refs if roads_out[r[0]]["bridge"] and not roads_out[r[0]]["kind"].endswith("_link")]
        if len(bridge_refs) >= 2:
            # 同一路径连续高架首尾相接（且同层或相邻层）平滑统一接口高程
            z_vals = [roads_out[r[0]]["points"][r[1]][2] for r in bridge_refs]
            if max(z_vals) - min(z_vals) <= 9.0:
                z_join = round(sum(z_vals) / len(z_vals), 2)
                for r_idx, p_idx in bridge_refs:
                    pts = roads_out[r_idx]["points"]
                    delta = z_join - pts[p_idx][2]
                    n_p = len(pts)
                    blend_span = min(4, n_p - 1)
                    for k in range(blend_span + 1):
                        ti = p_idx + k if p_idx == 0 else p_idx - k
                        if 0 <= ti < n_p:
                            w_fade = 1.0 - (k / max(1, blend_span + 1))
                            pts[ti][2] = round(pts[ti][2] + delta * w_fade, 2)
        elif len(bridge_refs) == 1:
            # 同名引桥接入地面道路的共享节点平滑落地衔接，消除 3~4m 断崖台阶
            b_idx, b_pi = bridge_refs[0]
            b_name = roads_out[b_idx]["name"]
            if b_name:
                surf_ref = next(
                    (
                        r for r in refs
                        if r[0] != b_idx and not roads_out[r[0]]["bridge"] and roads_out[r[0]]["name"] == b_name
                    ),
                    None,
                )
                if surf_ref is not None:
                    s_idx, s_pi = surf_ref
                    z_surf = roads_out[s_idx]["points"][s_pi][2]
                    pts = roads_out[b_idx]["points"]
                    delta = z_surf - pts[b_pi][2]
                    if abs(delta) <= 7.5:
                        n_p = len(pts)
                        blend_span = min(4, n_p - 1)
                        for k in range(blend_span + 1):
                            ti = b_pi + k if b_pi == 0 else b_pi - k
                            if 0 <= ti < n_p:
                                w_fade = 1.0 - (k / max(1, blend_span + 1))
                                pts[ti][2] = round(pts[ti][2] + delta * w_fade, 2)

    # 全量 OSM 节点到道路细分点位的拓扑反查表（涵盖主桥中间汇入节点，确保立交匝道零错层锚定）
    node_all_refs: dict[int, list[tuple[int, int]]] = {}
    for idx, meta in enumerate(road_meta):
        if roads_out[idx]["kind"] == "steps":
            continue
        for nid, p_idx in meta["node_pt_indices"].items():
            node_all_refs.setdefault(nid, []).append((idx, p_idx))

    def find_topology_anchor(nid: int, cur_idx: int, cur_layer: int) -> tuple[bool, float]:
        """依据 OSM 共享节点拓扑精确提取同层目标道路高程"""
        candidates: list[tuple[tuple[int, int, int], float]] = []
        for o_idx, o_pi in node_all_refs.get(nid, []):
            if o_idx == cur_idx:
                continue
            o_rd = roads_out[o_idx]
            is_link = o_rd["kind"].endswith("_link")
            if is_link and o_rd["bridge"]:
                continue
            layer_diff = abs(road_meta[o_idx]["layer"] - cur_layer)
            rank = (1 if is_link else 0, layer_diff, 0 if o_rd["bridge"] else 1)
            candidates.append((rank, o_rd["points"][o_pi][2]))
        if not candidates:
            return False, 0.0
        candidates.sort(key=lambda item: item[0])
        return True, candidates[0][1]

    def pick_best_link_anchor(
        px: float,
        py: float,
        cur_idx: int,
        cur_layer: int,
        ref_z: float,
        prefer_bridge: bool,
    ) -> tuple[bool, float]:
        """在 6.5m 范围内搜寻同层最近目标主路，严防高空跨江匝道误吸至脚下底层道路"""
        best_score = 1e9
        best_z = ref_z
        found = False
        for o_idx, o_rd in enumerate(roads_out):
            if o_idx == cur_idx or o_rd["kind"] == "steps" or o_rd["kind"].endswith("_link"):
                continue
            d, oz, _ = nearest_point_on_road(px, py, o_rd["points"])
            if d > 6.5:
                continue
            dz = abs(oz - ref_z)
            if dz > 14.0:
                continue
            layer_penalty = abs(road_meta[o_idx]["layer"] - cur_layer) * 4.0
            bridge_bonus = -3.0 if (prefer_bridge and o_rd["bridge"]) else 0.0
            score = d * 1.4 + dz * 0.85 + layer_penalty + bridge_bonus
            if score < best_score:
                best_score = score
                best_z = oz
                found = True
        return found, best_z

    for idx, rd in enumerate(roads_out):
        if not (rd["bridge"] and rd["kind"].endswith("_link")):
            continue
        pts = rd["points"]
        if len(pts) < 2:
            continue
        meta = road_meta[idx]
        cur_layer = meta["layer"]
        z0 = pts[0][2]
        z1 = pts[-1][2]
        anchor0, topo_z0 = find_topology_anchor(meta["start_nid"], idx, cur_layer)
        if anchor0:
            z0 = topo_z0
        anchor1, topo_z1 = find_topology_anchor(meta["end_nid"], idx, cur_layer)
        if anchor1:
            z1 = topo_z1
        # 若匝道端点未共享 OSM 节点（如衔接隧道口或边界裁切端），优先以已锚定一端标高为参考择优匹配同层最近主路
        if not anchor0:
            ref0 = z1 if anchor1 else z0
            ok0, cand0 = pick_best_link_anchor(pts[0][0], pts[0][1], idx, cur_layer, ref0, True)
            if ok0:
                z0 = cand0
                anchor0 = True
        if not anchor1:
            ref1 = z0 if anchor0 else z1
            ok1, cand1 = pick_best_link_anchor(pts[-1][0], pts[-1][1], idx, cur_layer, ref1, True)
            if ok1:
                z1 = cand1
                anchor1 = True
        if anchor0 or anchor1:
            tot_len = sum(
                math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1])
                for k in range(len(pts) - 1)
            )
            acc = 0.0
            for k in range(len(pts)):
                if k > 0:
                    acc += math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1])
                frac = acc / max(1.0, tot_len)
                gz = sample_dtm_grid(dtm, pts[k][0], pts[k][1])
                pts[k][2] = round(max(gz + 0.55, z0 * (1.0 - frac) + z1 * frac), 2)

    # 贯通千厮门大桥南北引道，并在主桥分流/汇入前 26~30m 保持与主桥严格等高，避免主桥 1.15m 桥板切入引道净空
    road_by_id = {rd["id"]: rd for rd in roads_out}
    if 345984423 in road_by_id and 345984422 in road_by_id:
        r_s = road_by_id[345984423]
        r_target = road_by_id[345984422]
        tx, ty, tz = r_target["points"][-1]
        sx, sy, _ = r_s["points"][0]
        bridge_prefix = [
            [round(tx + (sx - tx) * (k / 3.0), 2), round(ty + (sy - ty) * (k / 3.0), 2), tz]
            for k in range(3)
        ]
        r_s["points"] = bridge_prefix + r_s["points"]
        pts_s = r_s["points"]
        z_end = pts_s[-1][2]
        tot_s = sum(
            math.hypot(pts_s[k + 1][0] - pts_s[k][0], pts_s[k + 1][1] - pts_s[k][1])
            for k in range(len(pts_s) - 1)
        )
        # 末段 32m 与千厮门主桥 804790928 保持等高汇入，前段平稳爬升（~12%）
        climb_len = max(1.0, tot_s - 32.0)
        acc_s = 0.0
        for k in range(len(pts_s)):
            if k > 0:
                acc_s += math.hypot(pts_s[k][0] - pts_s[k - 1][0], pts_s[k][1] - pts_s[k - 1][1])
            frac = min(1.0, acc_s / climb_len)
            gz = sample_dtm_grid(dtm, pts_s[k][0], pts_s[k][1])
            pts_s[k][2] = round(max(gz + 0.55, tz * (1.0 - frac) + z_end * frac), 2)

    if 345984418 in road_by_id and 819801616 in road_by_id:
        r_nl = road_by_id[345984418]
        pts_nl = r_nl["points"]
        sx, sy, _ = pts_nl[0]
        best_pt = min(
            road_by_id[819801616]["points"],
            key=lambda p: math.hypot(p[0] - sx, p[1] - sy),
        )
        # 落地端直接锚接北滨一路南幅 819801616，近千厮门主桥端保留 28m 等高分流段
        pts_nl[0] = [best_pt[0], best_pt[1], best_pt[2]]
        z_land = best_pt[2]
        z_hi = pts_nl[-1][2]
        tot_nl = sum(
            math.hypot(pts_nl[k + 1][0] - pts_nl[k][0], pts_nl[k + 1][1] - pts_nl[k][1])
            for k in range(len(pts_nl) - 1)
        )
        slope_len_nl = max(1.0, tot_nl - 52.0)
        acc_nl = 0.0
        for k in range(len(pts_nl)):
            if k > 0:
                acc_nl += math.hypot(pts_nl[k][0] - pts_nl[k - 1][0], pts_nl[k][1] - pts_nl[k - 1][1])
            frac = min(1.0, acc_nl / slope_len_nl)
            gz = sample_dtm_grid(dtm, pts_nl[k][0], pts_nl[k][1])
            pts_nl[k][2] = round(max(gz + 0.45, z_land * (1.0 - frac) + z_hi * frac), 2)

    if 345984424 in road_by_id and 819801616 in road_by_id:
        r_nr = road_by_id[345984424]
        pts_nr = r_nr["points"]
        ex, ey, _ = pts_nr[-1]
        best_pt = min(
            road_by_id[819801616]["points"],
            key=lambda p: math.hypot(p[0] - ex, p[1] - ey),
        )
        pts_nr.append([best_pt[0], best_pt[1], best_pt[2]])
        z_hi = pts_nr[0][2]
        z_land = best_pt[2]
        tot_nr = sum(
            math.hypot(pts_nr[k + 1][0] - pts_nr[k][0], pts_nr[k + 1][1] - pts_nr[k][1])
            for k in range(len(pts_nr) - 1)
        )
        gore_nr = 52.0
        slope_len_nr = max(1.0, tot_nr - gore_nr)
        acc_nr = 0.0
        for k in range(len(pts_nr)):
            if k > 0:
                acc_nr += math.hypot(pts_nr[k][0] - pts_nr[k - 1][0], pts_nr[k][1] - pts_nr[k - 1][1])
            frac = max(0.0, (acc_nr - gore_nr) / slope_len_nr)
            gz = sample_dtm_grid(dtm, pts_nr[k][0], pts_nr[k][1])
            pts_nr[k][2] = round(max(gz + 0.45, z_hi * (1.0 - frac) + z_land * frac), 2)

    # 全城立体交叉通车净空护栏：所有跨路高架桥与人行天桥与下方非平行机动车道保持 >= 6.4m 标高差（扣除 1.15m 桥板净空 >= 5.25m）
    def seg_cross_2d(
        a: list[float],
        b: list[float],
        c: list[float],
        d: list[float],
    ) -> tuple[float, float, float, float] | None:
        r1x, r1y = b[0] - a[0], b[1] - a[1]
        r2x, r2y = d[0] - c[0], d[1] - c[1]
        det = r1x * r2y - r1y * r2x
        if abs(det) < 1e-3:
            return None
        t = ((c[0] - a[0]) * r2y - (c[1] - a[1]) * r2x) / det
        u = ((c[0] - a[0]) * r1y - (c[1] - a[1]) * r1x) / det
        if not (0.02 < t < 0.98 and 0.02 < u < 0.98):
            return None
        l1 = math.hypot(r1x, r1y)
        l2 = math.hypot(r2x, r2y)
        if l1 < 1e-3 or l2 < 1e-3:
            return None
        if abs((r1x * r2x + r1y * r2y) / (l1 * l2)) > 0.92:
            return None
        za = a[2] + (b[2] - a[2]) * t
        zb = c[2] + (d[2] - c[2]) * u
        return t, u, za, zb

    bridge_over_indices = [
        i for i, rd in enumerate(roads_out)
        if rd["bridge"] and rd["kind"] != "steps" and len(rd["points"]) >= 2
    ]
    drivable_indices = [
        i for i, rd in enumerate(roads_out)
        if rd["kind"] not in ("steps", "pedestrian") and len(rd["points"]) >= 2
    ]
    for _ in range(2):
        for idx_a in bridge_over_indices:
            pts_a = roads_out[idx_a]["points"]
            for idx_b in drivable_indices:
                if idx_b == idx_a:
                    continue
                pts_b = roads_out[idx_b]["points"]
                for ka in range(len(pts_a) - 1):
                    for kb in range(len(pts_b) - 1):
                        hit = seg_cross_2d(pts_a[ka], pts_a[ka + 1], pts_b[kb], pts_b[kb + 1])
                        if hit is None:
                            continue
                        _, _, za, zb = hit
                        dy = za - zb
                        if 0.7 < dy < 6.4:
                            lift = 6.4 - dy
                            for off, w_lift in ((-1, 0.5), (0, 1.0), (1, 1.0), (2, 0.5)):
                                ti = ka + off
                                if 0 <= ti < len(pts_a):
                                    pts_a[ti][2] = round(pts_a[ti][2] + lift * w_lift, 2)
    for idx_a in bridge_over_indices:
        pts_a = roads_out[idx_a]["points"]
        if len(pts_a) >= 3 and math.hypot(pts_a[0][0] - pts_a[-1][0], pts_a[0][1] - pts_a[-1][1]) < 0.2:
            z_loop = max(pts_a[0][2], pts_a[-1][2])
            pts_a[0][2] = z_loop
            pts_a[-1][2] = z_loop

    # 统一焊平全城机动车道共享端点断崖台阶（覆盖跨名称引桥、匝道与地面干道衔接，消除 1~4.5m 垂直台阶）
    for _ in range(2):
        end_clusters: list[list[tuple[int, int]]] = []
        for idx in drivable_indices:
            pts = roads_out[idx]["points"]
            for p_idx in (0, len(pts) - 1):
                px, py, pz = pts[p_idx]
                placed = False
                for cluster in end_clusters:
                    c_idx, c_pi = cluster[0]
                    cx, cy, cz = roads_out[c_idx]["points"][c_pi]
                    if math.hypot(px - cx, py - cy) < 1.2 and abs(pz - cz) <= 5.2:
                        cluster.append((idx, p_idx))
                        placed = True
                        break
                if not placed:
                    end_clusters.append([(idx, p_idx)])

        for cluster in end_clusters:
            if len(cluster) < 2:
                continue
            z_vals = [roads_out[i]["points"][pi][2] for i, pi in cluster]
            if max(z_vals) - min(z_vals) <= 0.12:
                continue
            surf_zs = [roads_out[i]["points"][pi][2] for i, pi in cluster if not roads_out[i]["bridge"]]
            z_weld = round(sum(surf_zs) / len(surf_zs), 2) if surf_zs else round(sum(z_vals) / len(z_vals), 2)
            for r_idx, p_idx in cluster:
                pts = roads_out[r_idx]["points"]
                delta = z_weld - pts[p_idx][2]
                if abs(delta) < 0.02:
                    continue
                n_p = len(pts)
                blend_span = min(5, n_p - 1)
                for k in range(blend_span + 1):
                    ti = p_idx + k if p_idx == 0 else p_idx - k
                    if 0 <= ti < n_p:
                        w_fade = 1.0 - (k / max(1, blend_span + 1))
                        pts[ti][2] = round(pts[ti][2] + delta * w_fade, 2)

    # 软平滑地表机动车道局部 DTM 阶梯尖峰（保持端点衔接不动，消除超跑托底陡坡）
    for idx in drivable_indices:
        rd = roads_out[idx]
        if rd["bridge"]:
            continue
        pts = rd["points"]
        n_p = len(pts)
        if n_p < 3:
            continue
        for _ in range(4):
            nxt = [p[2] for p in pts]
            for k in range(1, n_p - 1):
                d_prev = max(1.0, math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]))
                d_next = max(1.0, math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]))
                s_prev = abs(pts[k][2] - pts[k - 1][2]) / d_prev
                s_next = abs(pts[k + 1][2] - pts[k][2]) / d_next
                if s_prev > 0.22 or s_next > 0.22:
                    w_prev = d_next / (d_prev + d_next)
                    interp_z = pts[k - 1][2] * w_prev + pts[k + 1][2] * (1.0 - w_prev)
                    nxt[k] = round(pts[k][2] * 0.45 + interp_z * 0.55, 2)
            for k in range(1, n_p - 1):
                pts[k][2] = nxt[k]

    # 干地防淹水高程底线：全部机动车道强制保持在两江水面以上 >= 1.45m，杜绝江北低洼小路沉入江底
    dry_road_floor = round(water_rel_z + 1.45, 2)
    for idx in drivable_indices:
        for p in roads_out[idx]["points"]:
            if p[2] < dry_road_floor:
                p[2] = dry_road_floor

    # 焊平 T 形路口（端点落入另一同层机动车道中段 2.2m 内），消除支路接入主路处的垂直侧裙卡点
    for idx in drivable_indices:
        pts = roads_out[idx]["points"]
        lay_a = road_meta[idx]["layer"]
        for p_idx in (0, len(pts) - 1):
            px, py, pz = pts[p_idx]
            best_d = 2.2
            best_oz = pz
            found_t = False
            for o_idx in drivable_indices:
                if o_idx == idx or abs(road_meta[o_idx]["layer"] - lay_a) > 1:
                    continue
                d, oz, _ = nearest_point_on_road(px, py, roads_out[o_idx]["points"])
                if d < best_d and 0.08 < abs(oz - pz) <= 3.5:
                    best_d = d
                    best_oz = oz
                    found_t = True
            if found_t:
                delta = best_oz - pz
                n_p = len(pts)
                blend_span = min(5, n_p - 1)
                for k in range(blend_span + 1):
                    ti = p_idx + k if p_idx == 0 else p_idx - k
                    if 0 <= ti < n_p:
                        w_fade = 1.0 - (k / max(1, blend_span + 1))
                        pts[ti][2] = round(max(dry_road_floor, pts[ti][2] + delta * w_fade), 2)

    # 山城石阶梯坎极限坡度平滑（限制局部陡坎 <= 72% / 35.8°，确保步行上下顺畅）
    for rd in roads_out:
        if rd["kind"] != "steps":
            continue
        pts = rd["points"]
        for _ in range(4):
            for k in range(len(pts) - 1):
                dh = max(0.5, math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1]))
                dz = pts[k + 1][2] - pts[k][2]
                max_dz = dh * 0.72
                if abs(dz) > max_dz:
                    mid_z = 0.5 * (pts[k][2] + pts[k + 1][2])
                    half_step = 0.5 * max_dz * (1.0 if dz > 0 else -1.0)
                    pts[k][2] = round(mid_z - half_step, 2)
                    pts[k + 1][2] = round(mid_z + half_step, 2)

    # 保障上下叠层步行天桥净空 >= 5.2m 且桥面平顺，避免人行桥面压入下层步道或出现 V 形深坑
    for idx, rd in enumerate(roads_out):
        if rd["bridge"] and rd["kind"] == "pedestrian":
            pts = rd["points"]
            for p in pts:
                for o_idx, o_rd in enumerate(roads_out):
                    if o_idx == idx or o_rd["bridge"] or o_rd["kind"] == "steps":
                        continue
                    d, oz, _ = nearest_point_on_road(p[0], p[1], o_rd["points"])
                    if d < 4.0 and -4.0 < (p[2] - oz) < 5.2:
                        p[2] = round(oz + 5.2, 2)
            z_max_ped = max(p[2] for p in pts)
            z_min_ped = min(p[2] for p in pts)
            if z_max_ped - z_min_ped > 2.0 and len(pts) >= 3:
                for i in range(1, len(pts) - 1):
                    frac = i / (len(pts) - 1)
                    chord = pts[0][2] * (1.0 - frac) + pts[-1][2] * frac
                    pts[i][2] = round(max(pts[i][2], chord), 2)

    # 全城并行道路/高架动态防重叠宽度限幅（严格保证相邻同层双幅桥面与并行路之间零横向互穿）
    non_step_indices = [idx for idx, rd in enumerate(roads_out) if rd["kind"] != "steps" and len(rd["points"]) >= 2]
    for ai in range(len(non_step_indices)):
        idx_a = non_step_indices[ai]
        rd_a = roads_out[idx_a]
        for bi in range(ai + 1, len(non_step_indices)):
            idx_b = non_step_indices[bi]
            rd_b = roads_out[idx_b]
            if not rd_a["bridge"] and not rd_b["bridge"]:
                continue
            min_d = 1e9
            parallel_hits = 0
            for pi, p in enumerate(rd_a["points"]):
                d, zb, dvec = nearest_point_on_road(p[0], p[1], rd_b["points"])
                if d < 0.5 * (rd_a["width"] + rd_b["width"]) and abs(p[2] - zb) < 4.6:
                    da = seg_dir_2d(rd_a["points"], pi)
                    if abs(da[0] * dvec[0] + da[1] * dvec[1]) >= 0.72:
                        parallel_hits += 1
                        if d < min_d:
                            min_d = d
            if parallel_hits >= 2 and min_d > 2.2:
                max_sum_half = min_d - 0.25
                cur_sum_half = 0.5 * (rd_a["width"] + rd_b["width"])
                if cur_sum_half > max_sum_half:
                    scale = max_sum_half / cur_sum_half
                    min_a = 3.4 if rd_a["kind"] == "pedestrian" else 4.4
                    min_b = 3.4 if rd_b["kind"] == "pedestrian" else 4.4
                    rd_a["width"] = round(max(min_a, rd_a["width"] * scale), 2)
                    rd_b["width"] = round(max(min_b, rd_b["width"] * scale), 2)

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

    # OSM 误标为 building 的开放广场/下穿交通枢纽（避免被挤出为实心楼块压穿滨江主干道）
    excluded_non_building_ids = {
        230583762,   # 朝天门广场开放台地（与长江滨江路、朝千路立体叠合）
    }

    hero_footprints: dict[int, dict] = {}

    def point_in_poly_2d(px: float, py: float, poly: list[tuple[float, float]]) -> bool:
        inside = False
        n_poly = len(poly)
        j = n_poly - 1
        for i in range(n_poly):
            xi, yi = poly[i]
            xj, yj = poly[j]
            if ((yi > py) != (yj > py)) and (px < (xj - xi) * (py - yi) / (yj - yi + 1e-9) + xi):
                inside = not inside
            j = i
        return inside

    # 对全城每段机动车道执行 5 点加密采样，彻底捕获线段切过建筑边角的隐蔽擦碰（如凯旋路）
    drivable_pts_3d: list[list[float]] = []
    for idx in drivable_indices:
        pts_d = roads_out[idx]["points"]
        for k in range(len(pts_d) - 1):
            a, b = pts_d[k], pts_d[k + 1]
            for s_idx in range(5):
                frac = s_idx * 0.25
                drivable_pts_3d.append([
                    a[0] + (b[0] - a[0]) * frac,
                    a[1] + (b[1] - a[1]) * frac,
                    a[2] + (b[2] - a[2]) * frac,
                ])

    # 提取并分类真实建筑轮廓（基底自动向下延伸 5m 嵌入山体斜坡防止悬空，剔除压穿机动车道的异常轮廓）
    buildings_out = []
    for wid, w in ways.items():
        if wid in excluded_non_building_ids:
            continue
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
        base_z = round(min_gz - 5.0, 2)
        top_z = round(med_gz + height_m, 2)

        min_bx = min(p[0] for p in pts)
        max_bx = max(p[0] for p in pts)
        min_by = min(p[1] for p in pts)
        max_by = max(p[1] for p in pts)
        if any(
            min_bx <= rp[0] <= max_bx
            and min_by <= rp[1] <= max_by
            and base_z - 0.5 <= rp[2] <= top_z + 0.5
            and point_in_poly_2d(rp[0], rp[1], pts)
            for rp in drivable_pts_3d
        ):
            continue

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
            "baseZ": base_z,
            "topZ": top_z,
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
                "oneway": bool(rd.get("oneway", False)),
                "width": round(float(rd["width"]), 1),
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
