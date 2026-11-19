"""Decode images for display without modifying source data."""
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from .core import MAX_PIXELS


@dataclass
class ImageData:
    gray: np.ndarray
    path: str
    notice: str = ""


def brighten_for_display(gray: np.ndarray, level: int) -> np.ndarray:
    """Lift dark intensities for viewing only; level 0 exactly restores decoded pixels."""
    if type(level) is not int or not 0<=level<=100:
        raise ValueError('显示亮度必须在 0–100 之间。')
    if gray.dtype!=np.uint8:
        raise ValueError('显示亮度需要 8 位灰度数据。')
    if level==0:
        return gray.copy()
    gamma=1.0/(1.0+level/25.0)
    table=np.rint(255*np.power(np.arange(256,dtype=np.float64)/255,gamma)).astype(np.uint8)
    return np.ascontiguousarray(table[gray])


def load_image(path) -> ImageData:
    path=Path(path).resolve()
    notices=[]
    with Image.open(path) as image:
        if image.width*image.height > MAX_PIXELS:
            raise ValueError("图像超过一亿像素，无法安全载入。")
        if getattr(image,'n_frames',1)>1:
            notices.append("多页图像仅使用首帧。")
        # Do not apply EXIF rotation: coordinates must remain in original pixel axes.
        if image.mode in ('I','F') or image.mode.startswith('I;16'):
            raw=np.asarray(image,dtype=np.float64)
            if not np.isfinite(raw).all():
                raise ValueError("图像包含非有限像素。")
            lo,hi=float(raw.min()),float(raw.max())
            gray=(np.clip((raw-lo)*255/(hi-lo),0,255).astype(np.uint8)
                  if hi>lo else np.zeros(raw.shape,dtype=np.uint8))
            notices.append(f"非 8 位图像仅在显示时归一化：{lo:g}–{hi:g} → 0–255；原图未修改。")
        else:
            if image.mode!='L':
                notices.append("彩色/调色板图像转为灰度显示；未旋转或修改原图。")
            gray=np.array(ImageOps.grayscale(image),dtype=np.uint8)
    return ImageData(np.ascontiguousarray(gray),str(path),"\n".join(notices))
