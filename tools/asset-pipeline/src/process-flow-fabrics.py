"""
将 Google Flow 生成的 1024px 现代服装织物原图执行无缝环形融合、中性色度归一化
及切线空间法线/物理粗糙度推导，输出至 apps/web-client/public/textures/
供近距骨骼行人外套与裤装在运行时叠加多色盘染色并呈现真实织物微观质感
"""

import json
from pathlib import Path
import numpy as np
from PIL import Image


REPO_ROOT = Path(__file__).resolve().parents[3]
DOWNLOADS_DIR = Path.home() / "Downloads"
OUT_DIR = REPO_ROOT / "apps" / "web-client" / "public" / "textures"


def _make_seamless_fabric(arr: np.ndarray, size: int = 512) -> np.ndarray:
    """利用半周期循环移位与平滑余弦菱形窗口消除接缝，并均衡低频明暗渐变"""
    img = Image.fromarray(arr.astype(np.uint8)).resize((size, size), Image.Resampling.LANCZOS)
    a = np.asarray(img, dtype=np.float32)

    low = np.asarray(
        img.resize((12, 12), Image.Resampling.BILINEAR).resize((size, size), Image.Resampling.BICUBIC),
        dtype=np.float32,
    )
    mean_col = a.mean(axis=(0, 1), keepdims=True)
    a = np.clip(a - (low - mean_col) * 0.80, 0.0, 255.0)

    shifted = np.roll(np.roll(a, size // 2, axis=0), size // 2, axis=1)
    u = np.linspace(-1.0, 1.0, size, dtype=np.float32)
    xv, yv = np.meshgrid(u, u)
    wx = 0.5 * (1.0 + np.cos(np.pi * xv))
    wy = 0.5 * (1.0 + np.cos(np.pi * yv))
    w_center = (wx * wy)[:, :, None]
    w_shift = np.roll(np.roll(w_center, size // 2, axis=0), size // 2, axis=1)
    denom = np.maximum(w_center + w_shift, 1e-4)
    return np.clip((a * w_center + shifted * w_shift) / denom, 0.0, 255.0)


def _derive_pbr_maps(
    seamless_rgb: np.ndarray,
    normal_strength: float,
    rough_base: float,
    rough_span: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """生成高亮度中性织物反照率（适配运行时色盘相乘）、切线法线与哑光粗糙度贴图"""
    lum = (
        seamless_rgb[:, :, 0] * 0.299
        + seamless_rgb[:, :, 1] * 0.587
        + seamless_rgb[:, :, 2] * 0.114
    )
    lum_mean = float(lum.mean())
    lum_std = max(1.0, float(lum.std()))

    # 归一化为均亮 ~226、保留柔和织物纹理对比的中性灰度基底，防止染色后偏灰或过暗
    norm_lum = np.clip(226.0 + (lum - lum_mean) * (16.0 / lum_std), 178.0, 252.0)
    albedo_u8 = np.stack([norm_lum, norm_lum, norm_lum], axis=-1).astype(np.uint8)

    h = (lum - lum_mean) / (lum_std * 3.5)
    gx = (np.roll(h, -1, axis=1) - np.roll(h, 1, axis=1)) * 0.5 * normal_strength
    gy = (np.roll(h, -1, axis=0) - np.roll(h, 1, axis=0)) * 0.5 * normal_strength
    nx = -gx
    ny = -gy
    nz = np.ones_like(h)
    inv_len = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)

    normal_u8 = np.clip(
        np.stack(
            [
                (nx * inv_len * 0.5 + 0.5) * 255.0,
                (ny * inv_len * 0.5 + 0.5) * 255.0,
                (nz * inv_len * 0.5 + 0.5) * 255.0,
            ],
            axis=-1,
        ),
        0.0,
        255.0,
    ).astype(np.uint8)

    # 织物凹槽处微糙、纱线棱峰微柔，整体保持服装自然哑光区间
    rough = np.clip(rough_base - h * rough_span, 0.72, 0.96)
    rough_u8 = (rough * 255.0).astype(np.uint8)
    rough_rgb = np.stack([rough_u8, rough_u8, rough_u8], axis=-1)
    return albedo_u8, normal_u8, rough_rgb


def main() -> None:
    jobs = [
        ("cq_flow_fabric_coat.jpg", "cq_fabric_coat", 2.2, 0.84, 0.08),
        ("cq_flow_fabric_denim.jpg", "cq_fabric_denim", 2.8, 0.87, 0.09),
    ]

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    summary: list[dict] = []

    for filename, prefix, n_strength, r_base, r_span in jobs:
        src_path = DOWNLOADS_DIR / filename
        if not src_path.exists():
            raise FileNotFoundError(f"未找到 Google Flow 织物原图: {src_path}")

        img = Image.open(src_path).convert("RGB")
        seamless = _make_seamless_fabric(np.asarray(img), size=512)
        albedo_u8, normal_u8, rough_u8 = _derive_pbr_maps(seamless, n_strength, r_base, r_span)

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

    print(json.dumps({"status": "ok", "fabrics": summary}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
