"""Local wallpaper library and appearance preferences, separate from task settings."""
from datetime import datetime
import hashlib
import re
import threading
from pathlib import Path
from urllib.parse import quote

from PIL import Image, UnidentifiedImageError

from src.tecplot.task_store import atomic_copy, atomic_json, read_json

MODES = ['浅色', '深色']
LAYOUTS = {'填充（铺满，允许裁剪）': 'cover', '适应（完整显示）': 'contain',
           '拉伸（铺满，允许变形）': 'stretch', '平铺': 'tile', '居中（原始尺寸）': 'center'}
DEFAULTS = dict(mode='浅色', background=False, selected='', layout=next(iter(LAYOUTS)),
                position_x=50, position_y=50, veil=25, panel_opacity=90,
                white_schedule=False, white_start='08:00', white_end='18:00')
_lock = threading.RLock()
_IMAGE_ID = re.compile(r'^[0-9a-f]{64}\.(png|jpg|webp|bmp)$')


def time_minutes(value):
    if not isinstance(value, str) or not re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d', value):
        raise ValueError('时间请填写 24 小时制 HH:MM，例如 08:30。')
    hour, minute = map(int, value.split(':'))
    return hour * 60 + minute


def white_period(settings, now=None):
    """Start inclusive, end exclusive; overnight intervals wrap at midnight."""
    if not settings['white_schedule']:
        return False
    now = now or datetime.now()
    current = now.hour * 60 + now.minute
    start, end = (time_minutes(settings[k]) for k in ('white_start', 'white_end'))
    return start <= current < end if start < end else current >= start or current < end


class AppearanceStore:
    def __init__(self, state_dir):
        self.root = Path(state_dir) / 'backgrounds'
        self.settings_path = self.root / 'appearance.json'

    def images(self):
        if not self.root.is_dir():
            return []
        return sorted(p.name for p in self.root.iterdir()
                      if _IMAGE_ID.fullmatch(p.name) and p.is_file() and not p.is_symlink())

    def image_path(self, name):
        if not isinstance(name, str) or not _IMAGE_ID.fullmatch(name):
            raise ValueError('请选择背景库中的图片。')
        path = self.root / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('背景图片不存在，请重新选择。')
        return path

    def load(self):
        with _lock:
            result = dict(DEFAULTS)
            if self.settings_path.exists():
                result.update({k: v for k, v in read_json(self.settings_path).items() if k in DEFAULTS})
            if result['selected'] not in self.images():
                result.update(selected='', background=False)
            return result

    def save(self, settings):
        with _lock:
            result = {k: settings.get(k, v) for k, v in DEFAULTS.items()}
            if result['mode'] not in MODES or result['layout'] not in LAYOUTS:
                raise ValueError('请选择有效的界面颜色和图片显示方式。')
            for key in ('position_x', 'position_y', 'veil', 'panel_opacity'):
                value = float(result[key])
                if not 0 <= value <= 100:
                    raise ValueError('背景位置和透明度必须在 0–100 之间。')
                result[key] = value
            for key in ('background', 'white_schedule'):
                result[key] = bool(result[key])
            start, end = (time_minutes(result[k]) for k in ('white_start', 'white_end'))
            if result['white_schedule'] and start == end:
                raise ValueError('纯白时段的开始和结束时间不能相同。')
            if result['selected']:
                self.image_path(result['selected'])
            elif result['background']:
                raise ValueError('请先添加或选择一张背景图片。')
            atomic_json(self.settings_path, result)
            return result

    def add(self, source):
        source = Path(source)
        if source.stat().st_size > 40 * 1024 * 1024:
            raise ValueError('背景图片不能超过 40 MB。')
        try:
            with Image.open(source) as image:
                ext = {'PNG': 'png', 'JPEG': 'jpg', 'WEBP': 'webp', 'BMP': 'bmp'}.get(image.format)
                if not ext or getattr(image, 'is_animated', False):
                    raise ValueError('请选择静态 PNG、JPG、WebP 或 BMP 图片。')
                image.verify()
        except (UnidentifiedImageError, Image.DecompressionBombError) as exc:
            raise ValueError('无法读取背景图片，请换一张图片。') from exc
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        name = digest + '.' + ext
        with _lock:
            if not (self.root / name).exists():
                atomic_copy(source, self.root / name)
        return name

    def delete(self, name):
        with _lock:
            path = self.image_path(name)
            settings = self.load()
            if settings['selected'] == name:
                remaining = [item for item in self.images() if item != name]
                settings['selected'] = remaining[0] if remaining else ''
                settings['background'] = bool(remaining) and settings['background']
                self.save(settings)
            path.unlink()
            return self.load()

    def payload(self, settings):
        result = dict(settings, size=LAYOUTS[settings['layout']], url='')
        if settings['selected']:
            path = self.image_path(settings['selected']).resolve().as_posix()
            result['url'] = '/gradio_api/file=' + quote(path, safe='/:')
        return result
