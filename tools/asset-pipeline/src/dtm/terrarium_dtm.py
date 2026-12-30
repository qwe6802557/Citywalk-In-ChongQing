"""Terrarium 高程 PNG 解码、裸地 DTM 滤波重建与二维几何基础工具"""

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


def extract_water_polygons(
    ways: dict[int, dict],
    relations: list[dict],
    nodes: dict[int, tuple[float, float]],
) -> list[list[tuple[float, float]]]:
    """提取嘉陵江与长江封闭水域多边形集合"""
    water_polys: list[list[tuple[float, float]]] = []
    for w in ways.values():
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
    return water_polys


def point_in_polygon(px: float, py: float, poly: list[tuple[float, float]] | list[list[float]]) -> bool:
    """射线法判定二维点是否位于闭合多边形内部"""
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i][0], poly[i][1]
        xj, yj = poly[j][0], poly[j][1]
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


def build_bare_earth_dtm(
    sampler: TerrariumSampler,
    water_polys: list[list[tuple[float, float]]],
) -> tuple[list[list[float]], list[list[bool]]]:
    """构建 145×145 高精度裸地高程网格，通过局部低分位滤波剥离摩天楼雷达反射尖峰"""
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

    curr = despiked
    for _ in range(3):
        nxt = [[0.0] * VIS_GRID_N for _ in range(VIS_GRID_N)]
        for iy in range(VIS_GRID_N):
            for ix in range(VIS_GRID_N):
                if water_mask[iy][ix]:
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
