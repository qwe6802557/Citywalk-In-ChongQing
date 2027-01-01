"""地面路口圆角衔接专用纯几何算法（折线求交、最优三角化、空间冲突检测）"""

import math
from typing import Sequence

Point3 = tuple[float, float, float]
Point2 = tuple[float, float]


def seg_intersect_2d(
    a: Point3,
    b: Point3,
    c: Point3,
    d: Point3,
) -> tuple[float, float, Point3, Point3] | None:
    rx, ry = b[0] - a[0], b[1] - a[1]
    sx, sy = d[0] - c[0], d[1] - c[1]
    denom = rx * sy - ry * sx
    if abs(denom) < 1e-8:
        return None
    qpx, qpy = c[0] - a[0], c[1] - a[1]
    t = (qpx * sy - qpy * sx) / denom
    u = (qpx * ry - qpy * rx) / denom
    if -1e-4 <= t <= 1.0 + 1e-4 and -1e-4 <= u <= 1.0 + 1e-4:
        t = max(0.0, min(1.0, t))
        u = max(0.0, min(1.0, u))
        p1 = (a[0] + rx * t, a[1] + ry * t, a[2] + (b[2] - a[2]) * t)
        p2 = (c[0] + sx * u, c[1] + sy * u, c[2] + (d[2] - c[2]) * u)
        return (t, u, p1, p2)
    return None


def cum_lengths(pts: Sequence[Point3]) -> list[float]:
    cum = [0.0] * len(pts)
    for i in range(1, len(pts)):
        cum[i] = cum[i - 1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
    return cum


def locate_polyline_segment(cum: Sequence[float], dist: float) -> tuple[int, float]:
    """根据累计弧长定位采样距离所落线段索引与段内比例（两端按折线起止限幅）"""
    if len(cum) < 2:
        raise ValueError(f"折线累计弧长至少需要 2 个点，当前长度={len(cum)}")
    if not math.isfinite(dist) or not math.isfinite(cum[0]) or cum[0] < 0.0:
        raise ValueError(f"无效的累计弧长起点或采样距离: cum0={cum[0]}, dist={dist}")
    for i in range(len(cum) - 1):
        if not math.isfinite(cum[i + 1]) or cum[i + 1] < cum[i]:
            raise ValueError(
                f"折线累计弧长非单调或非有限值: cum[{i}]={cum[i]}, cum[{i + 1}]={cum[i + 1]}"
            )

    total_len = cum[-1]
    if total_len - cum[0] <= 1e-6:
        raise ValueError(f"折线总弧长无效: start={cum[0]}, end={total_len}")

    clamped = max(cum[0], min(total_len, dist))
    seg_idx = len(cum) - 2
    for i in range(seg_idx):
        if clamped <= cum[i + 1] + 1e-7:
            seg_idx = i
            break

    seg_start = cum[seg_idx]
    seg_end = cum[seg_idx + 1]
    seg_len = seg_end - seg_start
    if seg_len <= 1e-6:
        raise ValueError(f"折线第 {seg_idx} 段长度无效: seg_start={seg_start}, seg_end={seg_end}")
    return (seg_idx, max(0.0, min(1.0, (clamped - seg_start) / seg_len)))


def sample_polyline_at(pts: Sequence[Point3], cum: Sequence[float], dist: float) -> tuple[Point3, Point2]:
    """按累计弧长在折线上插值采样三维点与二维单位切向量"""
    if len(pts) != len(cum):
        raise ValueError(f"折线顶点与累计弧长长度不一致: pts={len(pts)}, cum={len(cum)}")
    seg_idx, f = locate_polyline_segment(cum, dist)
    a, b = pts[seg_idx], pts[seg_idx + 1]
    dx, dy = b[0] - a[0], b[1] - a[1]
    dl = math.hypot(dx, dy)
    if not math.isfinite(dl) or dl <= 1e-6:
        raise ValueError(f"折线第 {seg_idx} 段切线退化: a={a}, b={b}, len={dl}")
    return ((a[0] + dx * f, a[1] + dy * f, a[2] + (b[2] - a[2]) * f), (dx / dl, dy / dl))


def extract_subpolyline(pts: Sequence[Point3], cum: Sequence[float], s0: float, s1: float) -> list[Point3]:
    p_start, _ = sample_polyline_at(pts, cum, s0)
    p_end, _ = sample_polyline_at(pts, cum, s1)
    out: list[Point3] = [p_start]
    for i in range(1, len(pts) - 1):
        if s0 + 0.08 < cum[i] < s1 - 0.08:
            out.append(pts[i])
    if math.hypot(p_end[0] - out[-1][0], p_end[1] - out[-1][1]) > 0.04:
        out.append(p_end)
    return out


def find_first_curb_intersection(
    curb1: Sequence[Point3],
    cum1: Sequence[float],
    curb2: Sequence[Point3],
    cum2: Sequence[float],
    max_search_dist: float = 15.0,
) -> tuple[float, float, Point3, Point3] | None:
    best: tuple[float, float, Point3, Point3] | None = None
    best_sum = float("inf")
    for i in range(len(curb1) - 1):
        if cum1[i] > max_search_dist:
            break
        seg1_len = cum1[i + 1] - cum1[i]
        for j in range(len(curb2) - 1):
            if cum2[j] > max_search_dist:
                break
            hit = seg_intersect_2d(curb1[i], curb1[i + 1], curb2[j], curb2[j + 1])
            if hit is None:
                continue
            t, u, p1, p2 = hit
            s1 = cum1[i] + seg1_len * t
            s2 = cum2[j] + (cum2[j + 1] - cum2[j]) * u
            if s1 + s2 < best_sum:
                best_sum = s1 + s2
                best = (s1, s2, p1, p2)
    return best


def polygon_signed_area_2d(poly: Sequence[Point3]) -> float:
    n = len(poly)
    acc = 0.0
    for i in range(n):
        j = (i + 1) % n
        acc += poly[i][0] * poly[j][1] - poly[j][0] * poly[i][1]
    return acc * 0.5


def _segments_strictly_intersect_2d(a: Point3, b: Point3, c: Point3, d: Point3) -> bool:
    def orient(p: Point3, q: Point3, r: Point3) -> float:
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    o1 = orient(a, b, c)
    o2 = orient(a, b, d)
    o3 = orient(c, d, a)
    o4 = orient(c, d, b)
    return (o1 * o2 < -1e-7) and (o3 * o4 < -1e-7)


def is_simple_polygon(poly: Sequence[Point3]) -> bool:
    n = len(poly)
    if n < 3:
        return False
    for i in range(n):
        a, b = poly[i], poly[(i + 1) % n]
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue
            if _segments_strictly_intersect_2d(a, b, poly[j], poly[(j + 1) % n]):
                return False
    return True


def point_in_polygon_2d(px: float, py: float, poly: Sequence[Sequence[float]]) -> bool:
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i][0], poly[i][1]
        xj, yj = poly[j][0], poly[j][1]
        if (yi > py) != (yj > py):
            x_int = (xj - xi) * (py - yi) / ((yj - yi) + 1e-12) + xi
            if px < x_int:
                inside = not inside
        j = i
    return inside


def dist_point_to_segment_2d(px: float, py: float, a: Sequence[float], b: Sequence[float]) -> tuple[float, float]:
    vx, vy = b[0] - a[0], b[1] - a[1]
    lsq = vx * vx + vy * vy
    if lsq < 1e-8:
        return (math.hypot(px - a[0], py - a[1]), 0.0)
    t = max(0.0, min(1.0, ((px - a[0]) * vx + (py - a[1]) * vy) / lsq))
    return (math.hypot(px - (a[0] + vx * t), py - (a[1] + vy * t)), t)


def _triangle_min_angle_and_slope(p0: Point3, p1: Point3, p2: Point3) -> tuple[float, float, float]:
    ux, uy, uz = p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]
    vx, vy, vz = p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]
    wx, wy = p2[0] - p1[0], p2[1] - p1[1]
    cross2d = ux * vy - uy * vx
    if cross2d <= 1e-5:
        return (-1.0, 0.0, float("inf"))
    nx = uy * vz - uz * vy
    ny = uz * vx - ux * vz
    nz = cross2d
    area3d = 0.5 * math.sqrt(nx * nx + ny * ny + nz * nz)
    slope = math.hypot(nx, ny) / nz
    la = math.hypot(ux, uy)
    lb = math.hypot(vx, vy)
    lc = math.hypot(wx, wy)
    if la < 1e-5 or lb < 1e-5 or lc < 1e-5:
        return (-1.0, 0.0, float("inf"))
    sin_a = cross2d / (la * lb)
    sin_b = cross2d / (la * lc)
    sin_c = cross2d / (lb * lc)
    return (min(sin_a, sin_b, sin_c), area3d, slope)


def _is_valid_internal_diagonal(poly: Sequence[Point3], i: int, j: int) -> bool:
    n = len(poly)
    if (j - i) % n <= 1 or (i - j) % n <= 1:
        return False
    a, b = poly[i], poly[j]
    mx, my = 0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1])
    if not point_in_polygon_2d(mx, my, poly):
        return False
    for k in range(n):
        nk = (k + 1) % n
        if k in (i, j) or nk in (i, j):
            continue
        if _segments_strictly_intersect_2d(a, b, poly[k], poly[nk]):
            return False
    return True


def triangulate_optimal_ccw(
    poly: Sequence[Point3],
    min_tri_area: float = 0.008,
    max_tri_slope: float = 0.55,
) -> list[tuple[int, int, int]] | None:
    """
    最大最小角动态规划三角化（Klincsek DP）：
    对小顶点数简单逆时针多边形求全局最胖且平顺的三角剖分，彻底消除共线路缘折点引发的针状细刺与扭曲陡坡。
    """
    n = len(poly)
    if n < 3:
        return None
    if n == 3:
        sin_min, area3d, slope = _triangle_min_angle_and_slope(poly[0], poly[1], poly[2])
        if sin_min <= 0.0 or area3d < min_tri_area or slope > max_tri_slope:
            return None
        return [(0, 1, 2)]

    valid_diag = [[False] * n for _ in range(n)]
    for i in range(n):
        valid_diag[i][(i + 1) % n] = True
        valid_diag[(i + 1) % n][i] = True
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue
            ok = _is_valid_internal_diagonal(poly, i, j)
            valid_diag[i][j] = ok
            valid_diag[j][i] = ok

    dp = [[-1.0] * n for _ in range(n)]
    split = [[-1] * n for _ in range(n)]
    for i in range(n - 1):
        dp[i][i + 1] = float("inf")

    for span in range(2, n):
        for i in range(n - span):
            j = i + span
            if not valid_diag[i][j] and not (i == 0 and j == n - 1):
                continue
            best_score = -1.0
            best_k = -1
            for k in range(i + 1, j):
                if dp[i][k] < 0.0 or dp[k][j] < 0.0:
                    continue
                sin_min, area3d, slope = _triangle_min_angle_and_slope(poly[i], poly[k], poly[j])
                if sin_min <= 0.0 or area3d < min_tri_area or slope > max_tri_slope:
                    continue
                # 以最小内角正弦为主、坡度平滑为辅，避免沿弯曲路缘产生狭长薄片
                tri_score = sin_min / (1.0 + slope * 1.5)
                cand = min(dp[i][k], dp[k][j], tri_score)
                if cand > best_score:
                    best_score = cand
                    best_k = k
            if best_k >= 0:
                dp[i][j] = best_score
                split[i][j] = best_k

    if dp[0][n - 1] < 0.0:
        return None

    tris: list[tuple[int, int, int]] = []

    def collect(i: int, j: int) -> None:
        if j - i < 2:
            return
        k = split[i][j]
        tris.append((i, k, j))
        collect(i, k)
        collect(k, j)

    collect(0, n - 1)
    return tris


def point_in_quad_2d(px: float, py: float, q0: Point3, q1: Point3, q2: Point3, q3: Point3, inset: float) -> bool:
    """判断点是否严格落入单段道路四边形内部（向内收缩 inset 避免共享边界误报重叠）"""
    quad = [q0, q1, q2, q3]
    if polygon_signed_area_2d(quad) < 0.0:
        quad.reverse()
    for i in range(4):
        a = quad[i]
        b = quad[(i + 1) % 4]
        ex, ey = b[0] - a[0], b[1] - a[1]
        el = math.hypot(ex, ey)
        if el < 1e-6:
            return False
        inx, iny = -ey / el, ex / el
        if (px - a[0]) * inx + (py - a[1]) * iny <= inset:
            return False
    return True


def point_near_building(px: float, py: float, buildings: Sequence[dict], margin: float = 0.25) -> bool:
    for bldg in buildings:
        fp = bldg["footprint"]
        if len(fp) < 3:
            continue
        xs = [p[0] for p in fp]
        ys = [p[1] for p in fp]
        if px < min(xs) - margin or px > max(xs) + margin or py < min(ys) - margin or py > max(ys) + margin:
            continue
        if point_in_polygon_2d(px, py, fp):
            return True
        for k in range(len(fp)):
            d, _ = dist_point_to_segment_2d(px, py, fp[k], fp[(k + 1) % len(fp)])
            if d < margin:
                return True
    return False
