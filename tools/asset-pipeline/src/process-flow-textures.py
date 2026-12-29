"""
将 Google Flow 生成的 1024px 重庆写实材质图执行无缝环形融合（Toroidal Diamond Blend）、
低频光照均衡与 Sobel 法线/粗糙度 PBR 贴图推导，输出至 apps/web-client/public/textures/
"""

import json
from pathlib import Path
import numpy as np
from PIL import Image


REPO_ROOT = Path(__file__).resolve().parents[3]
DOWNLOADS_DIR = Path.home() / "Downloads"
OUT_DIR = REPO_ROOT / "apps" / "web-client" / "public" / "textures"


def _make_seamless(arr: np.ndarray, size: int = 512) -> np.ndarray:
    """利用半周期循环移位与平滑菱形余弦权重混合，将单张写实材质转化为四边严格零接缝贴图"""
    img = Image.fromarray(arr.astype(np.uint8)).resize((size, size), Image.Resampling.LANCZOS)
    a = np.asarray(img, dtype=np.float32)

    # 低频亮度去斜率均衡，避免平铺路面或墙面出现大块明暗斑马纹
    low = np.asarray(
        img.resize((16, 16), Image.Resampling.BILINEAR).resize((size, size), Image.Resampling.BICUBIC),
        dtype=np.float32,
    )
    mean_col = a.mean(axis=(0, 1), keepdims=True)
    a = np.clip(a - (low - mean_col) * 0.65, 0.0, 255.0)

    shifted = np.roll(np.roll(a, size // 2, axis=0), size // 2, axis=1)

    u = np.linspace(-1.0, 1.0, size, dtype=np.float32)
    xv, yv = np.meshgrid(u, u)
    # 中心 1.0、四边 0.0 的光滑余弦窗口，确保无缝贴图边缘严格连续
    wx = 0.5 * (1.0 + np.cos(np.pi * xv))
    wy = 0.5 * (1.0 + np.cos(np.pi * yv))
    w_center = (wx * wy)[:, :, None]
    w_shift = np.roll(np.roll(w_center, size // 2, axis=0), size // 2, axis=1)
    denom = np.maximum(w_center + w_shift, 1e-4)
    blended = (a * w_center + shifted * w_shift) / denom
    return np.clip(blended, 0.0, 255.0).astype(np.uint8)


def _derive_normal_and_roughness(
    albedo_rgb: np.ndarray,
    normal_strength: float,
    rough_base: float,
    rough_span: float,
) -> tuple[np.ndarray, np.ndarray]:
    """从无缝灰度高度近似推导出周期无缝切线空间法线贴图与物理粗糙度贴图"""
    lum = (
        albedo_rgb[:, :, 0].astype(np.float32) * 0.299
        + albedo_rgb[:, :, 1].astype(np.float32) * 0.587
        + albedo_rgb[:, :, 2].astype(np.float32) * 0.114
    ) / 255.0

    gx = (np.roll(lum, -1, axis=1) - np.roll(lum, 1, axis=1)) * 0.5 * normal_strength
    gy = (np.roll(lum, -1, axis=0) - np.roll(lum, 1, axis=0)) * 0.5 * normal_strength
    nx = -gx
    ny = -gy
    nz = np.ones_like(lum)
    inv_len = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)

    normal_map = np.stack(
        [
            (nx * inv_len * 0.5 + 0.5) * 255.0,
            (ny * inv_len * 0.5 + 0.5) * 255.0,
            (nz * inv_len * 0.5 + 0.5) * 255.0,
        ],
        axis=-1,
    )
    normal_u8 = np.clip(normal_map, 0.0, 255.0).astype(np.uint8)

    # 越深裂隙越粗糙，光滑骨料微凸处略低粗糙度
    rough = np.clip(rough_base + (0.5 - lum) * rough_span, 0.42, 0.96)
    rough_u8 = (rough * 255.0).astype(np.uint8)
    rough_rgb = np.stack([rough_u8, rough_u8, rough_u8], axis=-1)
    return normal_u8, rough_rgb


def main() -> None:
    mapping = [
        ("cq_flow_asphalt.jpg", "cq_asphalt", 3.4, 0.80, 0.28, (0.34, 0.36, 0.40)),
        ("cq_flow_bluestone.jpg", "cq_bluestone", 4.0, 0.84, 0.24, (0.86, 0.88, 0.90)),
        ("cq_flow_facade.jpg", "cq_concrete_facade", 2.6, 0.78, 0.22, (0.92, 0.93, 0.95)),
    ]

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    summary: list[dict] = []

    for filename, prefix, n_strength, r_base, r_span, tint in mapping:
        src_path = DOWNLOADS_DIR / filename
        if not src_path.exists():
            raise FileNotFoundError(f"未找到 Google Flow 下载贴图: {src_path}")
        img = Image.open(src_path).convert("RGB")
        seamless = _make_seamless(np.asarray(img), size=512)

        # 校准色调至重庆山城真实物理反照率区间（沥青避免发白，青石保持冷润灰蓝）
        albedo_f = seamless.astype(np.float32)
        if prefix == "cq_asphalt":
            mean_v = max(1.0, float(albedo_f.mean()))
            scale = 48.0 / mean_v
            albedo_f = np.clip(albedo_f * scale, 18.0, 96.0)
        else:
            albedo_f = np.clip(albedo_f * np.array(tint, dtype=np.float32)[None, None, :], 0.0, 255.0)
        albedo_u8 = albedo_f.astype(np.uint8)

        normal_u8, rough_u8 = _derive_normal_and_roughness(albedo_u8, n_strength, r_base, r_span)

        albedo_path = OUT_DIR / f"{prefix}_albedo.jpg"
        normal_path = OUT_DIR / f"{prefix}_normal.jpg"
        rough_path = OUT_DIR / f"{prefix}_roughness.jpg"

        Image.fromarray(albedo_u8).save(albedo_path, quality=86, optimize=True)
        Image.fromarray(normal_u8).save(normal_path, quality=88, optimize=True)
        Image.fromarray(rough_u8).save(rough_path, quality=84, optimize=True)

        src_path.unlink(missing_ok=True)
        summary.append(
            {
                "prefix": prefix,
                "albedoKb": round(albedo_path.stat().st_size / 1024, 1),
                "normalKb": round(normal_path.stat().st_size / 1024, 1),
                "roughKb": round(rough_path.stat().st_size / 1024, 1),
            }
        )

    print(json.dumps({"status": "ok", "textures": summary}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
