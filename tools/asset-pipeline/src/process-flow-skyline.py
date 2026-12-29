"""
将 Google Flow 生成的 2 套第四枪重庆地标幕墙写实材质：
- cq_curtainwall_glass：超高层现代玻璃幕墙单元分格与竖向 LED 灯条结构（用于来福士八塔、WFC 339m 与江北嘴 CBD 群楼）
- cq_theatre_diagrid：重庆大剧院斜交菱形折面玻璃与深灰钢构网格（用于江北嘴大剧院双层棱壳）
执行无缝环形融合、光照均衡与 Sobel 法线/粗糙度 PBR 推导，输出至 apps/web-client/public/textures/
"""

import base64
import io
import json
from pathlib import Path
import numpy as np
from PIL import Image


REPO_ROOT = Path(__file__).resolve().parents[3]
DOWNLOADS_DIR = Path.home() / "Downloads"
RAW_FLOW_JSON = REPO_ROOT / "blender" / "raw-exports" / "flow_skyline_b64.json"
OUT_DIR = REPO_ROOT / "apps" / "web-client" / "public" / "textures"


def _make_seamless(arr: np.ndarray, size: int = 512) -> np.ndarray:
    """对输入贴图做中心裁切、低频亮度均衡与环形余弦混合，确保四边严格无缝平铺"""
    h, w = arr.shape[:2]
    side = min(h, w)
    y0 = (h - side) // 2
    x0 = (w - side) // 2
    cropped = arr[y0 : y0 + side, x0 : x0 + side]

    img = Image.fromarray(cropped.astype(np.uint8)).resize((size, size), Image.Resampling.LANCZOS)
    a = np.asarray(img, dtype=np.float32)

    low = np.asarray(
        img.resize((16, 16), Image.Resampling.BILINEAR).resize((size, size), Image.Resampling.BICUBIC),
        dtype=np.float32,
    )
    mean_col = a.mean(axis=(0, 1), keepdims=True)
    a = np.clip(a - (low - mean_col) * 0.55, 0.0, 255.0)

    shifted = np.roll(np.roll(a, size // 2, axis=0), size // 2, axis=1)
    u = np.linspace(-1.0, 1.0, size, dtype=np.float32)
    xv, yv = np.meshgrid(u, u)
    wx = 0.5 * (1.0 + np.cos(np.pi * xv))
    wy = 0.5 * (1.0 + np.cos(np.pi * yv))
    w_center = (wx * wy)[:, :, None]
    w_shift = np.roll(np.roll(w_center, size // 2, axis=0), size // 2, axis=1)
    blended = (a * w_center + shifted * w_shift) / np.maximum(w_center + w_shift, 1e-4)
    return np.clip(blended, 0.0, 255.0).astype(np.uint8)


def _derive_normal_and_roughness(
    albedo_rgb: np.ndarray,
    normal_strength: float,
    rough_base: float,
    rough_span: float,
) -> tuple[np.ndarray, np.ndarray]:
    """从无缝反照率亮度梯度推导周期无缝法线贴图与玻璃/金属分格粗糙度贴图"""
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

    # 暗色钢构/窗框较粗糙，亮色玻璃面板高反光低粗糙
    rough = np.clip(rough_base + (0.5 - lum) * rough_span, 0.08, 0.88)
    rough_u8 = (rough * 255.0).astype(np.uint8)
    rough_rgb = np.stack([rough_u8, rough_u8, rough_u8], axis=-1)
    return normal_u8, rough_rgb


def main() -> None:
    mapping = [
        ("cq_flow_curtainwall_glass", "cq_curtainwall_glass", 3.4, 0.24, 0.42, (0.94, 0.98, 1.0)),
        ("cq_flow_theatre_diagrid", "cq_theatre_diagrid", 4.2, 0.28, 0.46, (0.90, 0.98, 1.0)),
    ]

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    b64_bundle: dict | None = None
    if RAW_FLOW_JSON.exists():
        raw_text = RAW_FLOW_JSON.read_text(encoding="utf-8")
        start = raw_text.find("{")
        end = raw_text.rfind("}")
        b64_bundle = json.loads(raw_text[start : end + 1])

    summary: list[dict] = []

    for key, prefix, n_strength, r_base, r_span, tint in mapping:
        src_path = DOWNLOADS_DIR / f"{key}.jpg"
        if b64_bundle and key in b64_bundle:
            data_url: str = b64_bundle[key]["dataUrl"]
            b64_payload = data_url.split(",", 1)[1]
            img = Image.open(io.BytesIO(base64.b64decode(b64_payload))).convert("RGB")
        elif src_path.exists():
            img = Image.open(src_path).convert("RGB")
        else:
            raise FileNotFoundError(f"未找到 Google Flow 源图: {src_path} 或 {RAW_FLOW_JSON}")

        seamless = _make_seamless(np.asarray(img), size=512)

        albedo_f = seamless.astype(np.float32) * np.array(tint, dtype=np.float32)[None, None, :]
        albedo_u8 = np.clip(albedo_f, 0.0, 255.0).astype(np.uint8)

        normal_u8, rough_u8 = _derive_normal_and_roughness(albedo_u8, n_strength, r_base, r_span)

        albedo_path = OUT_DIR / f"{prefix}_albedo.jpg"
        normal_path = OUT_DIR / f"{prefix}_normal.jpg"
        rough_path = OUT_DIR / f"{prefix}_roughness.jpg"

        Image.fromarray(albedo_u8).save(albedo_path, quality=88, optimize=True)
        Image.fromarray(normal_u8).save(normal_path, quality=88, optimize=True)
        Image.fromarray(rough_u8).save(rough_path, quality=84, optimize=True)

        if src_path.exists():
            src_path.unlink(missing_ok=True)
        summary.append(
            {
                "prefix": prefix,
                "albedoKb": round(albedo_path.stat().st_size / 1024, 1),
                "normalKb": round(normal_path.stat().st_size / 1024, 1),
                "roughKb": round(rough_path.stat().st_size / 1024, 1),
            }
        )

    if RAW_FLOW_JSON.exists():
        RAW_FLOW_JSON.unlink(missing_ok=True)

    print(json.dumps({"status": "ok", "textures": summary}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
