"""Validate a standalone PIVlab ROI MAT before handing it to MATLAB."""
from pathlib import Path

import h5py
import numpy as np
from scipy.io import loadmat
from scipy.io.matlab import MatReadError

from src.core.paths import checked_path


def read_roi_mat(value, root):
    path = Path(checked_path(value, 'file', ('.mat',), base=root))
    fields = ('roirect', 'image_size')
    try:
        if h5py.is_hdf5(path):
            with h5py.File(path, 'r') as mat:
                data = {name: np.asarray(mat[name]) for name in fields if name in mat}
        else:
            data = loadmat(path, variable_names=fields)
    except (MatReadError, OSError, ValueError, TypeError, IndexError, NotImplementedError) as exc:
        raise ValueError(f'无法读取独立 ROI MAT：{path.name}。') from exc

    def positive_integers(field, count):
        values = np.asarray(data.get(field, []))
        if (values.size != count or values.ndim > 2 or
                (values.ndim == 2 and min(values.shape) != 1) or
                values.dtype.kind not in 'iuf' or not np.isfinite(values).all() or
                not ((values > 0) & (values == np.floor(values))).all()):
            raise ValueError(f'{path.name} 的 {field} 必须包含 {count} 个正整数。')
        return tuple(map(int, values.ravel()))

    rectangle = positive_integers('roirect', 4)
    size = positive_integers('image_size', 2) if 'image_size' in data and data['image_size'].size else None
    return path, rectangle, size


def check_roi_image(roi, image):
    from PIL import Image

    path, (x, y, width, height), size = roi
    with Image.open(image) as source:
        image_width, image_height = source.size
    image = Path(image)
    if size is not None and size != (image_height, image_width):
        raise ValueError(f'{image.parent.parent.name} / {image.name} 的图像尺寸为 {image_width}×{image_height}，'
                         f'与 {path.name} 记录的 {size[1]}×{size[0]} 不一致。')
    if x + width > image_width or y + height > image_height:
        raise ValueError(f'{path.name} 的 ROI 超出 {image.parent.parent.name} / {image.name} 的 '
                         f'{image_width}×{image_height} 图像边界。')
