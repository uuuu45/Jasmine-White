"""Drive Tecplot 360 batch exports from Jasmine's saved PIVlab DAT files."""

from concurrent.futures import ThreadPoolExecutor, as_completed
import ctypes
from functools import lru_cache
from dataclasses import dataclass
from decimal import Decimal
import hashlib
from itertools import zip_longest
import json
import math
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageFont


# Product labels, masks, and equal-frame means follow the Gradio exporter.
PRODUCTS = {
    'speed': ('01_speed_streamlines', 'magnitude', 'speed and streamlines'),
    'u': ('02_u_velocity', 'u', 'U velocity'),
    'v': ('03_v_velocity', 'v', 'V velocity'),
    'vorticity': ('04_vorticity', 'vorticity', 'vorticity'),
}
DEFAULTS = {'speed': (0, 600), 'u': (-600, 600), 'v': (-600, 600), 'vorticity': (-300, 300)}
PIXEL_DEFAULTS = {'speed': (0, 12), 'u': (-12, 12), 'v': (-12, 12), 'vorticity': (-.09, .09)}
SPEED_INPUT = ('x', 'y', 'u', 'v', 'isNaN')
SPEED_VARIABLE = 'Velocity Magnitude'
STREAM_DIRECTIONS = ('both', 'forward', 'reverse')
SPEED_TARGET_BANDS = 12
# Tecplot 360 EX 2024 R1 Diverging - Blue/Red, sampled from a 13-level banded contour.
SPEED_PALETTE = (
    (33, 102, 172), (65, 133, 188), (98, 164, 204), (143, 192, 219),
    (193, 220, 235), (221, 235, 242), (238, 243, 245), (248, 241, 236),
    (251, 228, 214), (251, 207, 184), (244, 169, 136), (234, 129, 94),
    (206, 77, 68), (178, 24, 43),
)
VORTICITY_MASK = 'vorticityIsNaN'
GRADIENTS = {'vorticity', 'divergence', 'shear_rate', 'simple_strain'}
STYLE = Path(__file__).with_name('tecplot_vorticity_pixel.sty')


@dataclass
class Frame:
    names: tuple
    shape: tuple
    data: np.ndarray
    velocity_scale: float = 1.0

    def column(self, name):
        return self.data[:, self.names.index(name)]

    @property
    def coordinates(self):
        return self.data[:, [self.names.index('x'), self.names.index('y')]]

    @property
    def valid(self):
        return (self.column('isNaN') == 0) & np.isfinite(self.column('u')) & np.isfinite(self.column('v'))

    def write(self, path, units):
        with path.open('w', encoding='ascii') as stream:
            self.write_header(stream, units)
            self.write_zone(stream)

    def write_header(self, stream, units):
        coordinate, velocity, gradient = ('px', 'px/frame', '1/frame') if units == 'pixel' else ('mm', 'mm/s', '1/s')
        units_by_column = dict.fromkeys(GRADIENTS, gradient)
        units_by_column.update(x=coordinate, y=coordinate, u=velocity, v=velocity, magnitude=velocity,
                               uncertainty_map=velocity, Q_criterion=f'{gradient}^2')
        units_by_column[SPEED_VARIABLE] = velocity
        stream.write(f'# BATCH_UNITS: {coordinate} {velocity}\n')
        stream.write('# ' + ' '.join(f'{name} [{units_by_column.get(name, "-")}]' for name in self.names) + '\n')
        stream.write('VARIABLES = ' + ', '.join(f'"{name}"' for name in self.names) + '\n')

    def write_zone(self, stream, index=None):
        exported = np.where(np.isfinite(self.data), self.data, 0)
        blanked = ~self.valid
        if 'vorticity' in self.names and VORTICITY_MASK not in self.names:
            blanked |= ~np.isfinite(self.column('vorticity'))
        exported[:, self.names.index('isNaN')] = blanked
        title = '' if index is None else f' T="{frame_stem(index)}",'
        stream.write(f'ZONE{title} I={self.shape[1]}, J={self.shape[0]}, K=1, F=POINT\n')
        np.savetxt(stream, exported, fmt='%.15g')


def progress(phase, completed, total, message=None, ranges=None):
    event = dict(phase=phase, completed=completed, total=total)
    if message:
        event['message'] = message
    if ranges is not None:
        event['ranges'] = ranges
    print(json.dumps(event), flush=True)


def read_frame(path, units, calibration, speed_only=False):
    with path.open(encoding='utf-8-sig') as stream:
        header = []
        for _ in range(100):
            line = stream.readline()
            if not line:
                break
            if re.match(r'^\s*ZONE\b', line, re.I):
                break
            header.append(line)
        else:
            line = ''
        zone = line
        header = ''.join(header)
        variables = re.search(r'^\s*VARIABLES\s*=\s*([^\r\n]+)', header, re.I | re.M)
        names = tuple(re.findall(r'"([A-Za-z_][A-Za-z0-9_]*)"', variables[1])) if variables else ()
        if not set(SPEED_INPUT).issubset(names) or len(set(names)) != len(names):
            raise ValueError(f'{path.name} 缺少必需的 PIVlab 变量或变量重复。')
        dims = [re.search(rf'\b{axis}\s*=\s*(\d+)', zone, re.I) for axis in 'IJK']
        if (not re.search(r'\b(?:F|DATAPACKING)\s*=\s*POINT\b', zone, re.I)
                or not dims[0] or not dims[1] or (dims[2] and int(dims[2][1]) != 1)):
            raise ValueError(f'{path.name} 必须包含一个二维 POINT 网格。')
        shape = (int(dims[1][1]), int(dims[0][1]))
        data = np.loadtxt(stream, ndmin=2)
    if min(shape) < 2 or data.shape != (math.prod(shape), len(names)):
        raise ValueError(f'{path.name} 的网格尺寸或数据列无效。')
    if speed_only:
        data = data[:, [names.index(name) for name in SPEED_INPUT]]
        names = SPEED_INPUT
    elif len(names) == len(SPEED_INPUT):
        # Treat non-finite compact velocities like blanked vectors, including
        # values from external five-column writers that omitted the flag.
        for name in ('u', 'v'):
            component = data[:, names.index(name)]
            component[~np.isfinite(component)] = np.nan
    elif np.isinf(data).any():
        raise ValueError(f'{path.name} 的数据含有无穷大。')
    frame = Frame(names, shape, data)
    if not np.isfinite(frame.coordinates).all() or np.any(np.ptp(frame.coordinates, axis=0) <= 0):
        raise ValueError(f'{path.name} 的网格坐标无效。')
    if not frame.valid.any():
        raise ValueError(f'{path.name} 没有可用的速度矢量。')

    raw = all(re.search(rf'\b{name}\s*\[{unit}\]', header) for name, unit in
              (('x', 'px'), ('y', 'px'), ('u', 'px/frame'), ('v', 'px/frame')))
    si = all(re.search(rf'\b{name}\s*\[{unit}\]', header) for name, unit in
             (('x', 'm'), ('y', 'm'), ('u', 'm/s'), ('v', 'm/s')))
    if units == 'pixel':
        if not raw:
            raise ValueError(f'{path.name} 缺少未校准的像素单位，无法按像素导出。')
        spatial = velocity = gradient = 1
    elif raw:
        if calibration is None:
            raise ValueError(f'{path.name} 使用像素数据，请先选择包含 mm_per_px 和 interval_ms 的校准 JSON。')
        spatial, seconds = calibration
        velocity, gradient = spatial / seconds, 1 / seconds
    elif si:
        spatial = velocity = 1000
        gradient = 1
    elif '# BATCH_UNITS: mm mm/s' in header:
        spatial = velocity = gradient = 1
    else:
        raise ValueError(f'{path.name} 的坐标和速度单位无法识别。')
    factors = dict.fromkeys(GRADIENTS, gradient)
    factors.update(x=spatial, y=spatial, u=velocity, v=velocity, magnitude=velocity,
                   uncertainty_map=velocity, Q_criterion=gradient**2)
    for index, name in enumerate(names):
        data[:, index] *= factors.get(name, 1)
    if np.isinf(data).any() and not speed_only:
        raise ValueError(f'{path.name} 校准后数值溢出。')
    frame.velocity_scale = velocity
    if not speed_only:
        if 'magnitude' not in names:
            magnitude = np.where(frame.valid, np.hypot(frame.column('u'), frame.column('v')), np.nan)
            frame.names += ('magnitude',)
            frame.data = np.column_stack((frame.data, magnitude))
        if 'vorticity' not in names:
            frame.names += ('vorticity',)
            frame.data = np.column_stack((frame.data, np.full(len(data), np.nan)))
            recompute_vorticity(frame, None, 1, allow_empty=True)
    return frame


def read_speed_frame(path, units, calibration):
    frame = read_frame(path, units, calibration, speed_only=True)
    with np.errstate(over='ignore', invalid='ignore'):
        speed = np.hypot(frame.column('u'), frame.column('v'))
    frame.column('isNaN')[:] = ~(frame.valid & np.isfinite(speed))
    if not frame.valid.any():
        raise ValueError(f'{path.name} 没有可用的有限速度大小。')
    frame.names = (*frame.names, SPEED_VARIABLE)
    frame.data = np.column_stack((frame.data, speed))
    return frame


def read_calibration(path):
    if not path:
        return None
    value = json.loads(Path(path).read_text(encoding='utf-8-sig'))
    spatial, interval = (value.get(key) for key in ('mm_per_px', 'interval_ms'))
    if any(type(v) not in (int, float) or not math.isfinite(v) or v <= 0 for v in (spatial, interval)):
        raise ValueError('校准 JSON 的 mm_per_px 和 interval_ms 必须是正数。')
    return spatial, interval / 1000


def spring_fill(velocity, valid):
    # PIVlab inpaint_nans(..., 4) minimizes the sum of squared differences
    # along horizontal and vertical springs with the measured velocities fixed.
    from scipy.sparse import coo_matrix
    from scipy.sparse.linalg import spsolve

    if valid.all():
        return velocity
    rows, cols = np.nonzero(~valid)
    n = len(rows)
    labels = np.full(valid.shape, -1, dtype=np.intp)
    labels[rows, cols] = np.arange(n)
    rhs = np.zeros((n, 2))
    degree = np.zeros(n)
    edges = []
    for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
        r, c = rows + dy, cols + dx
        inside = (r >= 0) & (r < valid.shape[0]) & (c >= 0) & (c < valid.shape[1])
        origin = np.flatnonzero(inside)
        r, c = r[inside], c[inside]
        degree[origin] += 1
        neighbor = labels[r, c]
        known = neighbor < 0
        rhs[origin[known]] += velocity[r[known], c[known]]
        edges.append((origin[~known], neighbor[~known]))
    indices = np.arange(n)
    i = np.concatenate([indices, *(left for left, _ in edges)])
    j = np.concatenate([indices, *(right for _, right in edges)])
    matrix = coo_matrix((np.concatenate([degree, -np.ones(len(i) - n)]), (i, j)), shape=(n, n)).tocsc()
    filled = velocity.copy()
    filled[rows, cols] = spsolve(matrix, rhs).reshape(n, 2)
    return filled


@lru_cache(maxsize=4)
def smoothing_response(shape, strength):
    # Fixed-strength Garcia smoothn on a complete grid, as used by PIVlab.
    y, x = (2 * np.cos(np.pi * np.arange(n) / n) - 2 for n in shape)
    return 1 / (1 + strength * (y[:, None] + x[None, :]) ** 2)


def recompute_vorticity(frame, strength, step, mean=False, *, allow_empty=False):
    from scipy.ndimage import minimum_filter1d

    x, y = (frame.column(name).reshape(frame.shape) for name in ('x', 'y'))
    xs, ys = x[0], y[:, 0]
    if (not np.allclose(x, xs[None, :]) or not np.allclose(y, ys[:, None])
            or any(not (np.all(np.diff(axis) > 0) or np.all(np.diff(axis) < 0)) for axis in (xs, ys))):
        raise ValueError('涡量后处理需要严格单调的矩形网格。')
    if not allow_empty and min(frame.shape) <= 2 * step:
        raise ValueError(f'涡量差分半径 {step} 个网格超出当前 DAT 的网格尺寸。')
    valid = frame.valid.reshape(frame.shape)
    velocity = np.stack([frame.column(name).reshape(frame.shape) for name in ('u', 'v')], axis=-1)
    if strength is not None:
        from scipy.fft import dctn, idctn

        filled = spring_fill(velocity, valid)
        response = smoothing_response(frame.shape, strength)[..., None]
        velocity = idctn(dctn(filled, axes=(0, 1), norm='ortho') * response, axes=(0, 1), norm='ortho')

    # Only evaluate stencils fully inside the valid domain. Keep the original
    # velocity mask for the speed and component plots.
    width = 2 * step + 1
    stencil = (minimum_filter1d(valid, width, axis=0, mode='constant')
               & minimum_filter1d(valid, width, axis=1, mode='constant'))
    if not allow_empty and not stencil.any():
        raise ValueError(f'差分半径 {step} 个网格在当前有效 ROI / Mask 内没有完整的差分模板。')
    velocity[~valid] = np.nan
    middle = slice(step, -step)
    uy = (velocity[2 * step:, middle, 0] - velocity[:-2 * step, middle, 0]) / (ys[2 * step:] - ys[:-2 * step])[:, None]
    vx = (velocity[middle, 2 * step:, 1] - velocity[middle, :-2 * step, 1]) / (xs[2 * step:] - xs[:-2 * step])[None, :]
    omega = np.full(frame.shape, np.nan)
    curl = vx - uy
    omega[middle, middle] = np.where(stencil[middle, middle], curl if mean else -curl, np.nan)
    frame.column('vorticity')[:] = omega.ravel()
    blanked = ~np.isfinite(omega.ravel())
    if VORTICITY_MASK in frame.names:
        frame.column(VORTICITY_MASK)[:] = blanked
    else:
        frame.data = np.column_stack((frame.data, blanked))
        frame.names += (VORTICITY_MASK,)
    return frame


def read_mean(sources, first, units, calibration, phase, postprocess=None):
    reference = first.coordinates
    totals = np.zeros_like(first.data)
    counts = np.zeros_like(totals, dtype=np.int64)
    for index, source in enumerate(sources, 1):
        frame = first if index == 1 else read_frame(source, units, calibration)
        if (frame.names != first.names or frame.shape != first.shape
                or not np.allclose(frame.coordinates, reference, rtol=1e-10, atol=1e-10)):
            raise ValueError(f'{source.name} 的变量或网格与第一帧不同，无法求时均。')
        valid = frame.valid[:, None] & np.isfinite(frame.data)
        totals += np.where(valid, frame.data, 0)
        counts += valid
        progress(phase, index, len(sources))
    x, y = (reference[:, idx].reshape(first.shape) for idx in range(2))
    xs, ys = x[0, :], y[:, 0]
    if not np.allclose(x, xs[None, :]) or not np.allclose(y, ys[:, None]) or any(
        not (np.all(np.diff(axis) > 0) or np.all(np.diff(axis) < 0)) for axis in (xs, ys)
    ):
        raise ValueError('时均涡量需要严格单调的矩形网格。')
    data = np.divide(totals, counts, out=np.full_like(totals, np.nan), where=counts > 0)
    result = Frame(first.names, first.shape, data)
    result.column('x')[:] = reference[:, 0]
    result.column('y')[:] = reference[:, 1]
    u, v = (result.column(name).reshape(first.shape) for name in ('u', 'v'))
    if VORTICITY_MASK in result.names:
        # The mean has its own valid domain. Never average per-frame stencil masks.
        result.column('isNaN')[:] = (~(np.isfinite(u) & np.isfinite(v))).ravel()
        result.column('magnitude')[:] = np.hypot(u, v).ravel()
        if postprocess:
            return postprocess(result, mean=True)
        return recompute_vorticity(result, None, 1, mean=True, allow_empty=True)
    omega = np.gradient(v, xs, axis=1) - np.gradient(u, ys, axis=0)
    valid = np.isfinite(u) & np.isfinite(v)
    if postprocess is None:
        valid &= np.isfinite(omega)
    if not valid.any():
        raise ValueError('时均场中没有可计算涡量的有效网格。')
    result.column('isNaN')[:] = (~valid).ravel()
    result.column('vorticity')[:] = omega.ravel()
    result.column('magnitude')[:] = np.hypot(u, v).ravel()
    if 'vector_direction' in result.names:
        result.column('vector_direction')[:] = np.rad2deg(np.arctan2(v, u)).ravel()
    return postprocess(result, mean=True) if postprocess else result


def sample_positions(total, max_samples=None):
    count = max(1, math.ceil(total * .05))
    if max_samples is not None:
        count = min(count, max_samples)
    # A stable random sample makes repeated exports of the same ordered input reproducible.
    return sorted(random.Random(0).sample(range(total), count))


def sample_mean(sources, first, units, calibration, postprocess=None):
    positions = sample_positions(len(sources))
    sample = [sources[index] for index in positions]
    progress('sample', 0, len(sample), f'抽样 {len(sample)}/{len(sources)} 帧计算时均色标。')
    initial = first if positions[0] == 0 else read_frame(sample[0], units, calibration)
    return read_mean(sample, initial, units, calibration, 'sample', postprocess)


def nice_color_range(product, upper):
    if upper > 0:
        power = 10.0**math.floor(math.log10(upper))
        upper = next(factor * power for factor in (1, 2, 2.5, 4, 5, 8, 10) if upper / power <= factor + 1e-12)
    else:
        upper = 1
    return (0 if product == 'speed' else -upper, upper)


def range_upper(values, mode):
    return float(np.quantile(values, .99) if mode == 'auto_robust' else values.max())


def sample_instant_ranges(sources, prepared, products, units, calibration, mode, postprocess=None,
                          reader=read_frame, prepared_index=0, max_samples=None):
    positions = sample_positions(len(sources), max_samples)
    total = len(positions)
    progress('sample', 0, total, f'抽样 {total}/{len(sources)} 帧计算瞬态色标。')
    peaks = {}
    for count, index in enumerate(positions, 1):
        frame = prepared if index == prepared_index else reader(sources[index], units, calibration)
        if index != prepared_index and postprocess:
            frame = postprocess(frame)
        valid = frame.valid
        for product in products:
            variable = SPEED_VARIABLE if product == 'speed' and SPEED_VARIABLE in frame.names else PRODUCTS[product][1]
            column = frame.column(variable)
            values = np.abs(column[valid & np.isfinite(column)])
            if values.size:
                # Use the highest frame statistic so quiet frames cannot hide a strong frame.
                peaks[product] = max(peaks.get(product, 0), range_upper(values, mode))
        if count < total:
            progress('sample', count, total)
    for product in products:
        if product not in peaks:
            raise ValueError(f'{PRODUCTS[product][0]} 在抽样 DAT 中没有可用的色标数值。')
    ranges = {product: nice_color_range(product, peaks[product]) for product in products}
    progress('sample', total, total, '已按抽样 DAT 确定瞬态色标。', ranges=ranges)
    return ranges


def get_ranges(settings, shared, products, units, sample=None):
    ranges = dict(settings.get('ranges') or {})
    ranges.update(shared or {})
    defaults = PIXEL_DEFAULTS if units == 'pixel' else DEFAULTS
    auto = settings.get('rangeMode') if sample is not None else 'manual'
    result = {}
    for product in products:
        if auto != 'manual':
            column = sample.column(PRODUCTS[product][1])
            values = np.abs(column[sample.valid & np.isfinite(column)])
            if not values.size:
                raise ValueError(f'{PRODUCTS[product][0]} 在时均场中没有可用的色标数值。')
            result[product] = nice_color_range(product, range_upper(values, auto))
            continue
        low, high = ranges.get(product, defaults[product])
        if low in ('', None) and high in ('', None):
            low, high = defaults[product]
        if any(type(v) not in (int, float) or not math.isfinite(v) for v in (low, high)) or low >= high:
            raise ValueError(f'{PRODUCTS[product][0]} 的色标范围无效。')
        result[product] = (low, high)
    return result


def plot_commands(frame, product, limits, units, mean):
    _, variable, title = PRODUCTS[product]
    low, high = limits
    coordinate = 'px' if units == 'pixel' else 'mm'
    velocity = 'px/frame' if units == 'pixel' else 'mm/s'
    legend = ('1/frame' if units == 'pixel' else '1/s') if product == 'vorticity' else velocity
    var_num = lambda name: frame.names.index(name) + 1
    mask = VORTICITY_MASK if product == 'vorticity' and VORTICITY_MASK in frame.names else 'isNaN'
    reference = frame.coordinates
    xmin, ymin = reference.min(axis=0)
    xmax, ymax = reference.max(axis=0)
    commands = [
        # Tecplot rejects PICK CLEAR when no text is selected.
        '$!ATTACHTEXT TEXT="__existing_title_cleanup__"',
        '$!PICK ADDALL SELECTTEXT=YES', '$!PICK CLEAR',
        '$!STREAMTRACE DELETEALL', '$!ACTIVEFIELDMAPS = [1]',
        '$!FIELDLAYERS SHOWCONTOUR=YES SHOWVECTOR=NO SHOWSCATTER=NO',
        '$!GLOBALTWODVECTOR REFVECTOR {SHOW=NO}', '$!GLOBALSCATTER REFSCATSYMBOL {SHOW=NO}',
        f'$!BLANKING VALUE {{INCLUDE=YES CONSTRAINT 1 {{INCLUDE=YES RELOP=GREATERTHAN VARA={var_num(mask)} VALUECUTOFF=0.5}}}}',
        f'$!GLOBALCONTOUR 1 VAR={var_num(variable)}',
        f'$!GLOBALCONTOUR 1 LEGEND {{SHOW=YES HEADER {{USECUSTOMTEXT=YES CUSTOMTEXT="{legend}"}}}}',
        '$!GLOBALCONTOUR 1 COLORCUTOFF {INCLUDEMIN=NO INCLUDEMAX=NO}',
        '$!CONTOURLEVELS NEW', '  CONTOURGROUP=1', '  RAWDATA', '13',
        *(f'{value:.15g}' for value in np.linspace(low, high, 13)),
        '$!TWODAXIS VIEWPORTPOSITION {X1=14 X2=80 Y1=12 Y2=88}',
        '$!TWODAXIS DEPXTOYRATIO=1',
    ]
    for axis, start, end in (('X', xmin, xmax), ('Y', ymin, ymax)):
        name = axis.lower()
        reversed_axis = ' ISREVERSED=YES' if axis == 'Y' else ''
        commands.append(f'$!TWODAXIS {axis}DETAIL {{VARNUM={var_num(name)} RANGEMIN={start:.15g} RANGEMAX={end:.15g}{reversed_axis} TITLE {{TITLEMODE=USETEXT TEXT="{name} ({coordinate})"}}}}')
    commands.append('$!VIEW FIT')
    if product == 'speed':
        commands.extend([
            f'$!GLOBALTWODVECTOR UVAR={var_num("u")} VVAR={var_num("v")}',
            '$!STREAMTRACELAYERS SHOW=YES',
        ])
        for x in np.linspace(xmin, xmax, 9)[1:-1]:
            for y in np.linspace(ymin, ymax, 8)[1:-1]:
                commands.append(f'$!STREAMTRACE ADD STREAMTYPE=TWODLINE DIRECTION=BOTH STARTPOS {{X={x:.15g} Y={y:.15g}}}')
    else:
        commands.append('$!STREAMTRACELAYERS SHOW=NO')
    label = ('Mean' if mean else 'Instantaneous') + ' ' + title
    commands.extend(['$!ATTACHTEXT', '  ANCHORPOS {X=12 Y=96}', f'  TEXT="{label}"',
                     f'$!GLOBALCONTOUR 1 COLORMAPFILTER {{COLORMAPDISTRIBUTION=CONTINUOUS CONTINUOUSCOLOR {{CMIN={low:.15g} CMAX={high:.15g}}}}}'])
    return commands


def speed_levels(limits):
    low, high = (Decimal(str(value)) for value in limits)
    span = high - low
    target = span / SPEED_TARGET_BANDS
    scale = Decimal(1).scaleb(target.adjusted())
    steps = [scale * Decimal(factor) for factor in ('0.5', '1', '2', '2.5', '5', '10')]
    # Prefer an even division when the range fits a round step with a similar number of bands.
    aligned = [step for step in steps if 8 <= span / step <= 16 and low % step == high % step == 0]
    step = min(aligned or steps, key=lambda value: abs(span / value - SPEED_TARGET_BANDS))
    ticks = (step * i for i in range(int(low // step) + 1, int(high // step) + 1))
    interior = [float(tick) for tick in ticks if low + step / 2 <= tick <= high - step / 2]
    return list(dict.fromkeys([float(low), *interior, float(high)]))


def speed_band_colors(levels):
    low, high = levels[0], levels[-1]
    normalized = (np.asarray(levels) - low) / (high - low)
    positions = np.r_[0, (normalized[:-1] + normalized[1:]) / 2, 1]
    count = len(SPEED_PALETTE) - 2
    anchors = np.r_[0, (np.arange(count) + 0.5) / count, 1]
    colors = np.column_stack([np.interp(positions, anchors, channel) for channel in zip(*SPEED_PALETTE)])
    return colors.round().astype(np.uint8)


def speed_plot_commands(grid, limits, units, points, direction, zone=1):
    low, high = limits
    coordinate, velocity = ('px', 'px/frame') if units == 'pixel' else ('mm', 'mm/s')
    xmin, xmax, ymin, ymax = grid.bounds
    levels = speed_levels(limits)
    return [
        '$!PLOTTYPE = CARTESIAN2D', f'$!ACTIVEFIELDMAPS = [{zone}]',
        '$!GLOBALTWODVECTOR UVAR=3 VVAR=4',
        '$!TWODAXIS VIEWPORTPOSITION {X1=14 X2=73 Y1=12 Y2=88}',
        '$!TWODAXIS DEPXTOYRATIO=1',
        f'$!TWODAXIS XDETAIL {{VARNUM=1 RANGEMIN={xmin:.15g} RANGEMAX={xmax:.15g} ISREVERSED=NO TITLE {{TITLEMODE=USETEXT TEXT="x ({coordinate})"}}}}',
        f'$!TWODAXIS YDETAIL {{VARNUM=2 RANGEMIN={ymin:.15g} RANGEMAX={ymax:.15g} ISREVERSED=YES TITLE {{TITLEMODE=USETEXT TEXT="y ({coordinate})"}}}}',
        '$!VIEW FIT',
        '$!FIELDLAYERS SHOWCONTOUR=YES SHOWVECTOR=NO SHOWMESH=NO SHOWSHADE=NO SHOWEDGE=NO SHOWSCATTER=NO',
        '$!BLANKING VALUE {INCLUDE=YES VALUEBLANKCELLMODE=ANYCORNER CONSTRAINT 1 {INCLUDE=YES RELOP=GREATERTHAN VARA=5 VALUECUTOFF=0.5}}',
        f'$!FIELDMAP [{zone}] CONTOUR {{SHOW=YES CONTOURTYPE=FLOOD FLOODCOLORING=GROUP1 USELIGHTINGEFFECT=NO}}',
        '$!GLOBALCONTOUR 1 VAR=6 COLORMAPNAME="Diverging - Blue/Red"',
        f'$!GLOBALCONTOUR 1 LEGEND {{SHOW=YES ANCHORALIGNMENT=TOPLEFT XYPOS {{X=77 Y=88}} '
        f'BOX {{BOXTYPE=NONE}} NUMBERTEXTSHAPE {{HEIGHT=1.8}} HEADER {{USECUSTOMTEXT=YES CUSTOMTEXT="{velocity}"}}}}',
        '$!GLOBALCONTOUR 1 COLORCUTOFF {INCLUDEMIN=NO INCLUDEMAX=NO}',
        '$!GLOBALCONTOUR 1 COLORMAPFILTER {COLORMAPDISTRIBUTION=BANDED REVERSECOLORMAP=NO COLORMAPCYCLES=1 COLORMAPOVERRIDEACTIVE=NO}',
        '$!CONTOURLEVELS NEW', '  CONTOURGROUP=1', '  RAWDATA', str(len(levels)),
        *(f'{value:.15g}' for value in levels),
        '$!ATTACHTEXT TEXT="__existing_title_cleanup__"',
        '$!PICK ADDALL SELECTTEXT=YES', '$!PICK CLEAR',
        '$!ATTACHTEXT ANCHORPOS {X=14 Y=96} TEXT="Velocity Magnitude"',
        *streamtrace_commands(points, direction),
    ]


def streamtrace_commands(points, direction):
    return [
        '$!STREAMTRACE DELETEALL',
        '$!STREAMATTRIBUTES COLOR=BLACK OBEYSOURCEZONEBLANKING=YES',
        '$!STREAMTRACELAYERS SHOW=YES' if points else '$!STREAMTRACELAYERS SHOW=NO',
        *(f'$!STREAMTRACE ADD STREAMTYPE=TWODLINE DIRECTION={direction.upper()} STARTPOS {{X={x:.15g} Y={y:.15g}}}'
          for x, y in points),
    ]


class NativeError(RuntimeError):
    pass


class LicenseError(NativeError):
    pass


def write_macro(macro, commands):
    macro.write_text('\n'.join(['#!MC 1410', "$!VARSET |ROOT| = '|MACROFILEPATH|'",
                                 *commands, '']), encoding='mbcs' if os.name == 'nt' else 'utf-8')


def run_native(exe, stage, commands, timeout):
    macro = stage / 'export.mcr'
    write_macro(macro, [*commands, '$!QUIT'])
    try:
        result = subprocess.run([str(exe), '-b', '-p', str(macro)], cwd=stage, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, errors='replace', timeout=timeout,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except subprocess.TimeoutExpired as error:
        raise NativeError(f'Tecplot 单批运行超过 {timeout} 秒。') from error
    log = stage / 'batch.log'
    details = result.stdout + ('\n' + log.read_text(encoding='utf-8', errors='replace') if log.is_file() else '')
    failure = re.search(r'^\s*ERROR\s*:\s*([^\n]*(?:\n(?!\s*(?:ACTION|WARNING|ERROR):|\s*$)[^\n]*)*)', details, re.I | re.M)
    license_failure = re.search(r'(?:license|licence|flexnet)[^\n]{0,180}(?:fail|unavailable|denied|maximum|exceeded|checkout)|'
                                r'(?:fail|unable|cannot)[^\n]{0,120}(?:license|licence)', details, re.I)
    if license_failure:
        raise LicenseError('Tecplot 许可证不可用。' + license_failure[0])
    if result.returncode or failure:
        diagnostic = ' '.join(failure[1].split()) if failure else (details.strip() or f'退出代码 {result.returncode}')
        raise NativeError(f'Tecplot 批处理失败。{diagnostic[:1600]}')


def read_dataset(name, replace=False):
    commands = [f'$!READDATASET \'"|ROOT|/{name}"\'']
    if replace:
        commands.extend(['  READDATAOPTION=REPLACE', '  RESETSTYLE=NO'])
    return commands


def save_layout(name):
    return ['$!COMPATIBILITY USENAMESFORVARIABLEASSIGNMENTS=TRUE',
            f'$!SAVELAYOUT "|ROOT|/{name}"', '  INCLUDEDATA=YES']


def verify_lpk(path):
    try:
        with path.open('rb') as stream:
            if stream.read(4) == b'#!PK':
                return
    except OSError:
        pass
    raise NativeError(f'Tecplot 未生成有效的 LPK 文件：{path.name}')


def build_seed(exe, output, first, units, limits, timeout):
    with tempfile.TemporaryDirectory(prefix='jasmine_tec_seed_') as temporary:
        stage = Path(temporary)
        first.write(stage / 'seed.dat', units)
        shutil.copyfile(STYLE, stage / 'seed.sty')
        commands = [*read_dataset('seed.dat'), '$!READSTYLESHEET "|ROOT|/seed.sty"',
                    '  INCLUDEFRAMESIZEANDPOSITION=YES',
                    *plot_commands(first, 'vorticity', limits, units, False), *save_layout('seed.lpk')]
        run_native(exe, stage, commands, timeout)
        verify_lpk(stage / 'seed.lpk')
        template = output / 'template' / f'vorticity_{units}.lpk'
        template.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(stage / 'seed.lpk', template)
    return template


def template_commands(stage, source, index, dataset):
    suffix = source.suffix.lower()
    with source.open('rb') as stream:
        package = stream.read(4) == b'#!PK'
    if package:
        name = f'template_{index}.lpk'
        shutil.copyfile(source, stage / name)
        return [f'$!OPENLAYOUT "|ROOT|/{name}"', *read_dataset(dataset, replace=True)]
    if suffix == '.lay':
        # The original directory is the base for relative layout data references.
        return [f'$!OPENLAYOUT "{source.resolve().as_posix()}"', *read_dataset(dataset, replace=True)]
    if suffix in ('.tpl', '.sty'):
        name = f'template_{index}.sty'
        shutil.copyfile(source, stage / name)
        return [*read_dataset(dataset), f'$!READSTYLESHEET "|ROOT|/{name}"',
                '  INCLUDEFRAMESIZEANDPOSITION=YES']
    raise ValueError(f'{source.name} 不是有效的 Tecplot 模板。')


def export_png(name, width):
    return ['$!EXPORTSETUP EXPORTFORMAT=PNG', f'$!EXPORTSETUP IMAGEWIDTH={width}',
            f'$!EXPORTSETUP EXPORTFNAME="|ROOT|/{name}"', '$!EXPORT EXPORTREGION=CURRENTFRAME']


def publish_png(source, destination, width):
    try:
        with Image.open(source) as image:
            if image.format != 'PNG' or image.width != width:
                raise ValueError(f'需要 {width} px PNG')
            image.verify()
    except (OSError, ValueError) as error:
        raise NativeError(f'Tecplot 未生成有效的 PNG 文件：{source.name}。{error}') from error
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination)


def frame_stem(index):
    return f'frame_{index:05d}'


@dataclass(frozen=True)
class SpeedGrid:
    x: np.ndarray
    y: np.ndarray
    reverse_x: bool
    reverse_y: bool
    key: str

    @classmethod
    def from_frame(cls, frame, units):
        xx, yy = (frame.column(name).reshape(frame.shape) for name in ('x', 'y'))
        x, y = xx[0], yy[:, 0]
        if not (np.array_equal(xx, np.broadcast_to(x, xx.shape))
                and np.array_equal(yy, np.broadcast_to(y[:, None], yy.shape))):
            raise ValueError('速度流线需要矩形 PIV 网格。')
        reverse_x, reverse_y = bool(x[0] > x[-1]), bool(y[0] > y[-1])
        x = x[::-1] if reverse_x else x
        y = y[::-1] if reverse_y else y
        if np.any(np.diff(x) <= 0) or np.any(np.diff(y) <= 0):
            raise ValueError('速度流线的 PIV 网格坐标必须严格递增或递减。')
        digest = hashlib.sha256(units.encode('ascii'))
        digest.update(np.asarray(frame.shape, dtype='<i8').tobytes())
        digest.update(np.asarray(frame.velocity_scale, dtype='<f8').tobytes())
        for axis in (x, y):
            digest.update(np.asarray(axis, dtype='<f8').tobytes())
        return cls(x, y, reverse_x, reverse_y, digest.hexdigest())

    @property
    def bounds(self):
        return [float(value) for value in (self.x[0], self.x[-1], self.y[0], self.y[-1])]

    def rows(self, data):
        rows = data.reshape((len(self.y), len(self.x)))
        return rows[::(-1 if self.reverse_y else 1), ::(-1 if self.reverse_x else 1)]

    def cells(self, x, y):
        col = (np.searchsorted(self.x, x, side='right') - 1).clip(0, len(self.x) - 2)
        row = (np.searchsorted(self.y, y, side='right') - 1).clip(0, len(self.y) - 2)
        dx = (x - self.x[col]) / (self.x[col + 1] - self.x[col])
        dy = (y - self.y[row]) / (self.y[row + 1] - self.y[row])
        return row, col, dx, dy

    def corners(self, data, row, col):
        field = self.rows(data)
        return field[row, col], field[row, col + 1], field[row + 1, col], field[row + 1, col + 1]

    def interpolate(self, data, row, col, dx, dy):
        a, b, c, d = self.corners(data, row, col)
        return (a * (1 - dx) + b * dx) * (1 - dy) + (c * (1 - dx) + d * dx) * dy

    def invalid_seeds(self, frame, points):
        if not points:
            return []
        x, y = np.asarray(points).T
        xmin, xmax, ymin, ymax = self.bounds
        inside = (xmin < x) & (x < xmax) & (ymin < y) & (y < ymax)
        row, col, dx, dy = self.cells(x.clip(xmin, xmax), y.clip(ymin, ymax))
        unblanked = np.logical_and.reduce(self.corners(frame.valid, row, col))
        u, v = (self.interpolate(np.where(frame.valid, frame.column(name), 0), row, col, dx, dy)
                for name in ('u', 'v'))
        return np.flatnonzero(~(inside & unblanked & ((u != 0) | (v != 0)))).tolist()


AUTO_BATCH_SEED_LIMIT = 64
AUTO_BOUNDARY_SEED_LIMIT = 32
AUTO_FRAME_SEED_LIMIT = 8


def adjacent(mask):
    padded = np.pad(mask, 1)
    return padded[:-2, 1:-1] | padded[2:, 1:-1] | padded[1:-1, :-2] | padded[1:-1, 2:]


class SeedField:
    def __init__(self, grid, frame):
        self.grid = grid
        nodes = grid.rows(frame.valid)
        self.valid = nodes[:-1, :-1] & nodes[1:, :-1] & nodes[:-1, 1:] & nodes[1:, 1:]
        self.uv = [np.where(frame.valid, frame.column(name), 0.) for name in ('u', 'v')]
        u, v = (grid.rows(component) for component in self.uv)
        derivatives = []
        for values in (u, v):
            delta_x = ((values[:-1, 1:] - values[:-1, :-1]) + (values[1:, 1:] - values[1:, :-1])) * .5
            delta_y = ((values[1:, :-1] - values[:-1, :-1]) + (values[1:, 1:] - values[:-1, 1:])) * .5
            derivatives.extend((delta_x, delta_y))
        ux, uy, vx, vy = derivatives
        speed = np.hypot(u, v)
        scale = float(np.percentile(speed[nodes], 75)) if nodes.any() else 0.
        local_speed = (speed[:-1, :-1] + speed[:-1, 1:] + speed[1:, :-1] + speed[1:, 1:]) * .25
        variation = np.hypot(np.hypot(ux, uy), np.hypot(vx, vy))
        noise = float(np.median(variation[self.valid])) if self.valid.any() else 0.
        changing = (variation > max(scale * .04, noise * 2.0)) & (variation > local_speed * .36)
        # The discriminant of the local velocity Jacobian identifies resolved rotation.
        du_dx, dv_dx = (component / np.diff(grid.x)[None, :] for component in (ux, vx))
        du_dy, dv_dy = (component / np.diff(grid.y)[:, None] for component in (uy, vy))
        swirl = np.sqrt(np.maximum(0., -(du_dx - dv_dy)**2 - 4 * du_dy * dv_dx)) * .5
        cell_size = np.minimum(np.diff(grid.x)[None, :], np.diff(grid.y)[:, None])
        rotation = self.valid & (swirl * cell_size > max(scale * .03, noise * .6))
        clockwise = rotation & (dv_dx < du_dy)
        counterclockwise = rotation & (dv_dx > du_dy)
        self.rotation = (clockwise & adjacent(clockwise)) | (counterclockwise & adjacent(counterclockwise))
        feature = self.valid & (changing | self.rotation)
        self.features = feature & adjacent(feature)

    def paths(self, points):
        """Return visited cell IDs for each trial line, with a fixed integration budget."""
        grid = self.grid
        width = self.valid.shape[1]
        lower = np.array([grid.x[0], grid.y[0]])
        upper = np.array([grid.x[-1], grid.y[-1]])
        step = .6 * min(np.median(np.diff(grid.x)), np.median(np.diff(grid.y)))
        steps = 64
        count = len(points)
        hits = np.full((steps, count * 2), -1, dtype=np.int32)
        if not count:
            return hits.T.reshape(0, steps * 2)
        positions = np.tile(np.asarray(points, dtype=float), (2, 1))
        direction = np.repeat([step, -step], count)
        active = np.ones(count * 2, dtype=bool)

        def velocity(at, active):
            clipped = at.clip(lower, upper)
            row, col, dx, dy = grid.cells(*clipped.T)
            u, v = (grid.interpolate(data, row, col, dx, dy) for data in self.uv)
            length = np.hypot(u, v)
            active = active & np.all((at > lower) & (at < upper), axis=1) & self.valid[row, col] & (length > 0)
            delta = np.column_stack((u, v)) / np.where(active, length, 1.)[:, None] * direction[:, None]
            return delta, active, row * width + col

        for index in range(steps):
            delta, active, cells = velocity(positions, active)
            if not active.any():
                break
            hits[index, active] = cells[active]
            delta, active, _ = velocity(positions + delta * .5, active)
            previous = positions.copy()
            positions[active] += delta[active]
            active &= np.any(positions != previous, axis=1)
        return hits.reshape(steps, 2, count).transpose(2, 1, 0).reshape(count, steps * 2)


@dataclass(frozen=True)
class SeedTile:
    top: int
    bottom: int
    left: int
    right: int

    @property
    def region(self):
        return np.s_[self.top:self.bottom, self.left:self.right]

    def split(self):
        rows = (self.top, (self.top + self.bottom) // 2, self.bottom) if self.bottom - self.top > 2 else (self.top, self.bottom)
        cols = (self.left, (self.left + self.right) // 2, self.right) if self.right - self.left > 2 else (self.left, self.right)
        return [SeedTile(a, b, c, d) for a, b in zip(rows, rows[1:]) for c, d in zip(cols, cols[1:])]

    def centre(self, eligible):
        rows, cols = np.nonzero(eligible[self.region])
        if not len(rows):
            return None
        distance = (rows - (self.bottom - self.top - 1) * .5)**2 + (cols - (self.right - self.left - 1) * .5)**2
        index = distance.argmin()
        return int(rows[index] + self.top), int(cols[index] + self.left)


def seed_tiles(shape, width):
    rows, cols = shape
    return [SeedTile(row, min(row + width, rows), col, min(col + width, cols))
            for row in range(0, rows, width) for col in range(0, cols, width)]


def cell_point(grid, cell):
    row, col = cell
    return (float((grid.x[col] + grid.x[col + 1]) * .5), float((grid.y[row] + grid.y[row + 1]) * .5))


def cover_paths(covered, paths, index):
    for mask, samples in zip(covered, paths):
        visited = samples[index]
        mask.flat[visited[visited >= 0]] = True


def refine_points(grid, candidates, fields, covered, budget):
    if budget <= 0:
        return []
    # Interleave quadrants so a limited seed budget covers both ends of the domain.
    quadrants = [[], [], [], []]
    for row, col in dict.fromkeys(cell for cell in candidates if cell is not None):
        quadrant = 2 * (row >= (len(grid.y) - 1) // 2) + (col >= (len(grid.x) - 1) // 2)
        quadrants[quadrant].append(cell_point(grid, (row, col)))
    points = [point for quartet in zip_longest(*quadrants) for point in quartet if point is not None]
    if not points:
        return []
    paths = [field.paths(points) for field in fields]
    accepted = []
    for index, point in enumerate(points):
        novel = False
        for mask, samples in zip(covered, paths):
            ids = np.unique(samples[index])
            ids = ids[ids >= 0]
            minimum = max(min(3, ids.size), math.ceil(ids.size * .25))
            if ids.size and np.count_nonzero(~mask.flat[ids]) >= minimum:
                novel = True
                break
        if novel:
            accepted.append(point)
            cover_paths(covered, paths, index)
            if len(accepted) >= budget:
                break
    return accepted


def boundary_seed_points(grid, fields, valid, points):
    from scipy.ndimage import distance_transform_edt

    valid_rows, valid_cols = np.nonzero(valid)
    if not len(valid_rows):
        return []
    span = min(np.ptp(valid_rows) + 1, np.ptp(valid_cols) + 1)
    depth = max(2, math.ceil(span * .12))
    distance = distance_transform_edt(np.pad(valid, 1))[1:-1, 1:-1]
    rows, cols = np.nonzero((distance > 1) & (distance <= depth))
    if not len(rows):
        return []

    # Only use cells that can launch a streamline in at least one sample.
    moving = np.zeros(len(rows), dtype=bool)
    rotating = np.zeros(len(rows), dtype=bool)
    for field in fields:
        u, v = (field.grid.interpolate(component, rows, cols, .5, .5) for component in field.uv)
        moving |= field.valid[rows, cols] & ((u != 0) | (v != 0))
        rotating |= field.rotation[rows, cols]
    near = distance[rows, cols] <= max(2, depth / 2)
    from_row_end = np.minimum(rows - valid_rows.min(), valid_rows.max() - rows)
    from_col_end = np.minimum(cols - valid_cols.min(), valid_cols.max() - cols)
    corners = (from_row_end <= depth * 1.5) & (from_col_end <= depth * 1.5)
    weights = np.where(rotating, 1.5, 1.) * np.where(corners, 1.8, 1.)
    minimum_spacing_sq = max(2, depth // 4)**2
    closest = np.full(len(rows), np.inf)
    if points:
        occupied_rows, occupied_cols, _, _ = grid.cells(*np.asarray(points).T)
        for row, col in zip(occupied_rows, occupied_cols):
            np.minimum(closest, (rows - row)**2 + (cols - col)**2, out=closest)

    # Alternate the shallow and deeper edge bands and fill the largest gaps first.
    result = []
    for index in range(AUTO_BOUNDARY_SEED_LIMIT):
        eligible = moving & (closest >= minimum_spacing_sq)
        if not eligible.any():
            break
        band = eligible & (near == (index % 2 == 0))
        weights_in_band = np.where(band if band.any() else eligible, closest * weights, -1.)
        choice = weights_in_band.argmax()
        row, col = rows[choice], cols[choice]
        result.append(cell_point(grid, (row, col)))
        np.minimum(closest, (rows - row)**2 + (cols - col)**2, out=closest)
    return result


@dataclass
class AutoSeedPlan:
    points: list
    shared: list
    tiles: list
    valid: np.ndarray
    features: np.ndarray

    def supplement(self, grid, frame, points):
        field = SeedField(grid, frame)
        target = field.features & ~(self.features | adjacent(self.features))
        target &= adjacent(target)
        if not target.any():
            return []
        covered = np.zeros_like(field.valid)
        paths = field.paths(points).ravel()
        covered.flat[paths[paths >= 0]] = True
        target &= ~covered
        tiles = seed_tiles(target.shape, 3)
        rotating = target & field.rotation
        candidates = [tile.centre(rotating) for tile in tiles] + [tile.centre(target) for tile in tiles]
        return refine_points(grid, candidates, [field], [covered], AUTO_FRAME_SEED_LIMIT)


def auto_seed_plan(grid, fields):
    valid_counts = np.count_nonzero([field.valid for field in fields], axis=0)
    common = valid_counts >= (len(fields) + 1) // 2
    valid = valid_counts > 0
    features = np.logical_or.reduce([field.features for field in fields])
    padded = np.pad(valid, 1)
    boundary = valid & ~(padded[:-2, 1:-1] & padded[2:, 1:-1] & padded[1:-1, :-2] & padded[1:-1, 2:])
    edge = valid & (boundary | adjacent(boundary))
    interior = valid & features
    target = edge | interior
    width = max(8, 2**math.ceil(math.log2(math.sqrt(valid.size / 60))))
    while math.ceil(valid.shape[0] / width) * math.ceil(valid.shape[1] / width) > 60:
        width *= 2
    tiles = [tile for tile in seed_tiles(valid.shape, width) if valid[tile.region].any()]
    shared = []
    points = []
    covered = [np.zeros_like(valid) for _ in fields]
    base_candidates = []
    for tile in tiles:
        # Coarse anchors stay on the same coordinates for a coincident DAT grid.
        centre = ((tile.top + tile.bottom - 1) // 2, (tile.left + tile.right - 1) // 2)
        if common[centre]:
            shared.append(cell_point(grid, centre))
        else:
            base_candidates.append(tile.centre(common) or tile.centre(valid))
    points.extend(shared)
    paths = [field.paths(shared) for field in fields]
    for index in range(len(shared)):
        cover_paths(covered, paths, index)
    points.extend(refine_points(grid, base_candidates, fields, covered,
                               min(12, AUTO_BATCH_SEED_LIMIT - len(points))))
    for iteration in range(3):
        remaining = AUTO_BATCH_SEED_LIMIT - len(points)
        if remaining <= 0:
            break
        uncovered_edge = edge & np.logical_or.reduce([field.valid & ~seen for field, seen in zip(fields, covered)])
        uncovered_interior = valid & np.logical_or.reduce([field.features & ~seen for field, seen in zip(fields, covered)])
        uncovered = uncovered_edge | uncovered_interior
        rotating = uncovered_interior & np.logical_or.reduce([field.rotation & ~seen for field, seen in zip(fields, covered)])
        boundary_candidates, field_candidates, next_tiles = [], [], []
        for tile in tiles:
            refine = (target if iteration == 0 else uncovered)[tile.region].any()
            if not refine:
                next_tiles.append(tile)
                continue
            for child in tile.split():
                if valid[child.region].any():
                    next_tiles.append(child)
                    boundary_candidates.append(child.centre(uncovered_edge))
                    field_candidates.append(child.centre(rotating) or child.centre(uncovered_interior))
        budget = math.ceil(remaining / (3 - iteration))
        boundary_budget = budget // 2 if any(field_candidates) else budget
        additions = refine_points(grid, boundary_candidates, fields, covered, boundary_budget)
        additions += refine_points(grid, field_candidates, fields, covered, budget - len(additions))
        points.extend(additions)
        if next_tiles == tiles and not additions:
            break
        tiles = next_tiles
    points.extend(boundary_seed_points(grid, fields, common if common.any() else valid, points))
    return AutoSeedPlan(points, shared, tiles, valid, features)


def seed_sample_positions(total):
    count = min(total, max(10, math.ceil(total / 10)))
    rng = random.Random(0)
    return [rng.randrange(index * total // count, (index + 1) * total // count) for index in range(count)]


def prepare_auto_seed_plan(grid, sources, frame, index, units, calibration, positions=None):
    if positions is None:
        positions = seed_sample_positions(len(sources))
    fields = []
    for position in positions:
        if position == index:
            sample, sample_grid = frame, grid
        else:
            sample = read_speed_frame(sources[position], units, calibration)
            sample_grid = SpeedGrid.from_frame(sample, units)
        if sample_grid.key != grid.key:
            raise ValueError(f'DAT 批次网格或单位不一致：{sources[position].name}')
        fields.append(SeedField(sample_grid, sample))
    return auto_seed_plan(grid, fields)


def seed_mesh_tiles(plan):
    for tile in plan.tiles:
        if plan.valid[tile.region].all():
            yield tile
        else:
            for row in range(tile.top, tile.bottom):
                for col in range(tile.left, tile.right):
                    if plan.valid[row, col]:
                        yield SeedTile(row, row + 1, col, col + 1)


def seed_mesh_segments(grid, plan):
    segments = set()
    for tile in seed_mesh_tiles(plan):
        x0, x1 = float(grid.x[tile.left]), float(grid.x[tile.right])
        y0, y1 = float(grid.y[tile.top]), float(grid.y[tile.bottom])
        segments.update(((x0, y0, x1, y0), (x0, y1, x1, y1), (x0, y0, x0, y1), (x1, y0, x1, y1)))
    return sorted(segments)


def export_seed_mesh(path, segments, units):
    if not segments:
        return
    nodes = sorted({node for edge in segments for node in (edge[:2], edge[2:])})
    ids = {node: index for index, node in enumerate(nodes, 1)}
    with path.open('w', encoding='ascii') as stream:
        stream.write(f'TITLE="Streamline seed mesh ({units})"\nVARIABLES="X","Y"\n')
        stream.write(f'ZONE T="Seed mesh", NODES={len(nodes)}, ELEMENTS={len(segments)}, DATAPACKING=POINT, ZONETYPE=FELINESEG\n')
        stream.writelines(f'{x:.15g} {y:.15g}\n' for x, y in nodes)
        stream.writelines(f'{ids[edge[:2]]} {ids[edge[2:]]}\n' for edge in segments)


def write_seed_mesh_png(path, grid, plan, segments, units, caption=''):
    xmin, xmax, ymin, ymax = grid.bounds
    scale = min(1040 / (xmax - xmin), 920 / (ymax - ymin))
    width = max(2, round((xmax - xmin) * scale))
    height = max(2, round((ymax - ymin) * scale))
    canvas_width = max(720, width + 164)
    left, top = (canvas_width - width) // 2, 139
    image = Image.new('RGB', (canvas_width, top + height + 125), '#ffffff')
    draw = ImageDraw.Draw(image)
    text, muted, mesh = '#183141', '#516977', '#62808d'
    shared_color, refined_color = '#1266a0', '#d45516'
    fonts = Path('C:/Windows/Fonts')
    label = fonts / 'arial.ttf'
    bold = fonts / 'arialbd.ttf'
    normal = ImageFont.truetype(str(label), 22) if label.exists() else ImageFont.load_default(size=22)
    heading = ImageFont.truetype(str(bold), 32) if bold.exists() else ImageFont.load_default(size=32)
    unit = 'px' if units == 'pixel' else 'mm'

    def project(x, y):
        return left + (x - xmin) * width / (xmax - xmin), top + (y - ymin) * height / (ymax - ymin)

    draw.text((42, 30), 'Adaptive streamline seed mesh', fill=text, font=heading)
    summary = '   |   '.join(part for part in (caption, f'{len(plan.points)} fixed seeds') if part)
    draw.text((42, 72), summary, fill=muted, font=normal)
    draw.rectangle((left, top, left + width, top + height), fill='#f6f7f8')
    for tile in seed_mesh_tiles(plan):
        draw.rectangle((*project(grid.x[tile.left], grid.y[tile.top]),
                        *project(grid.x[tile.right], grid.y[tile.bottom])), fill='#e5eff2')
    for x0, y0, x1, y1 in segments:
        draw.line((*project(x0, y0), *project(x1, y1)), fill=mesh, width=1)
    shared = set(plan.shared)
    for point in plan.points:
        x, y = project(*point)
        color = shared_color if point in shared else refined_color
        draw.ellipse((x - 5, y - 5, x + 5, y + 5), fill=color, outline='#ffffff', width=1)
    draw.rectangle((left, top, left + width, top + height), outline=text, width=1)
    for value in np.linspace(xmin, xmax, 6 if width > 480 else 3 if width > 180 else 2):
        x, y = project(value, ymax)
        draw.line((x, y, x, y + 6), fill=text, width=1)
        draw.text((x, y + 10), f'{value:.4g}', anchor='mt', fill=muted, font=normal)
    for value in np.linspace(ymin, ymax, 6 if height > 350 else 3 if height > 100 else 2):
        x, y = project(xmin, value)
        draw.line((x - 6, y, x, y), fill=text, width=1)
        draw.text((x - 10, y), f'{value:.4g}', anchor='rm', fill=muted, font=normal)
    draw.text((left + width * .5, top + height + 42), f'X ({unit})', anchor='mt', fill=text, font=normal)
    draw.text((left, top - 9), f'Y ({unit})', anchor='lb', fill=text, font=normal)
    legend_y = top + height + 96
    for x, color, name in ((42, shared_color, f'Coarse anchors ({len(shared)})'),
                           (325, refined_color, f'Refined seeds ({len(plan.points) - len(shared)})')):
        draw.ellipse((x, legend_y - 6, x + 12, legend_y + 6), fill=color)
        draw.text((x + 22, legend_y), name, anchor='lm', fill=text, font=normal)
    image.save(path)


def seed_points(value):
    if not isinstance(value, list) or len(value) > 256 or any(
        not isinstance(point, list) or len(point) != 2 or any(
            type(coordinate) not in (int, float) or not math.isfinite(coordinate) for coordinate in point
        ) for point in value
    ):
        raise ValueError('流线起点需为最多 256 组有效的 X、Y 坐标。')
    return value


def seed_direction(settings):
    direction = settings.get('direction', 'both')
    if direction not in STREAM_DIRECTIONS:
        raise ValueError('未知的流线积分方向。')
    return direction


def write_picker(path, frame, grid, levels, palette):
    xmin, xmax, ymin, ymax = grid.bounds
    width, height = (max(2, round(900 * length / max(xmax - xmin, ymax - ymin)))
                     for length in (xmax - xmin, ymax - ymin))
    x, y = np.meshgrid(np.linspace(xmin, xmax, width), np.linspace(ymin, ymax, height))
    row, col, dx, dy = grid.cells(x, y)
    valid = np.logical_and.reduce(grid.corners(frame.valid, row, col))
    values = grid.interpolate(np.where(frame.valid, frame.column(SPEED_VARIABLE), levels[0]), row, col, dx, dy)
    bands = np.searchsorted(levels, values, side='right')
    image = palette[bands]
    image[~valid] = (255, 255, 255)
    Image.fromarray(image).save(path)


def render_chunk(exe, sources, output, templates, ranges, qualities, save_lpk, mean,
                 units, calibration, layout, panels, timeout, postprocess=None, speed=None):
    with tempfile.TemporaryDirectory(prefix='jasmine_tec_batch_') as temporary:
        stage = Path(temporary)
        frames = []
        for index, source, prepared in sources:
            if speed is not None:
                frame, grid, points = speed.prepare(index, source, prepared)
            else:
                frame = prepared if prepared is not None else read_frame(source, units, calibration)
                if prepared is None and postprocess:
                    frame = postprocess(frame)
            dataset = frame_stem(index) + '.dat'
            frame.write(stage / dataset, units)
            commands = speed_plot_commands(grid, ranges['speed'], units, points, speed.direction) if speed else None
            frames.append((index, frame, dataset, commands))
        commands = []
        pngs, lpks = [], []
        for product_index, (product, template) in enumerate(templates.items()):
            folder = output / PRODUCTS[product][0]
            for i, (index, frame, dataset, speed_commands) in enumerate(frames):
                if i == 0:
                    commands.extend(template_commands(stage, template, product_index, dataset))
                else:
                    commands.extend(read_dataset(dataset, replace=True))
                commands.extend(speed_commands if speed_commands is not None else
                                plot_commands(frame, product, ranges[product], units, mean))
                commands.append('$!REDRAWALL')
                stem = f'mean_{product}' if mean else frame_stem(index)
                native_stem = f'p{product_index}_{i:05d}'
                for tag, width in qualities:
                    filename = f'{native_stem}_{tag}.png'
                    public = layout != 'combined'
                    render_width = width if public else tile_width(width)
                    target_root = folder if public else panels / product
                    target = target_root / f'{tag}_{width}px' / (stem + '.png')
                    commands.extend(export_png(filename, render_width))
                    pngs.append((filename, target, render_width))
                if save_lpk:
                    filename = native_stem + '.lpk'
                    commands.extend(save_layout(filename))
                    lpks.append((filename, folder / 'lpk' / (stem + '.lpk')))
        run_native(exe, stage, commands, timeout)
        for filename, target, width in pngs:
            publish_png(stage / filename, target, width)
        for filename, target in lpks:
            verify_lpk(stage / filename)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(stage / filename, target)
        return len(lpks) + (len(pngs) if layout != 'combined' else 0)


def image_gap(width):
    return max(8, round(width * .012))


def tile_width(width):
    return (width - 3 * image_gap(width)) // 2


def compose_four(paths, destination, width):
    gap = image_gap(width)
    tile = tile_width(width)
    with Image.open(paths[0]) as image:
        height = round(image.height * tile / image.width)
    canvas = Image.new('RGB', (width, 2 * height + 3 * gap), 'white')
    font_path = Path('C:/Windows/Fonts/arial.ttf')
    font = ImageFont.truetype(str(font_path), max(12, round(width * .014))) if font_path.is_file() else ImageFont.load_default()
    draw = ImageDraw.Draw(canvas)
    for index, source in enumerate(paths):
        with Image.open(source) as panel:
            image = panel.convert('RGB')
        image.thumbnail((tile, height), Image.Resampling.LANCZOS)
        x = gap + (index % 2) * (tile + gap)
        y = gap + (index // 2) * (height + gap)
        canvas.paste(image, (x, y))
        draw.text((x + round(tile * .02), y + round(height * .02)), f'({chr(97 + index)})', fill='black', font=font)
    destination.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(destination, format='PNG')


def worker_count(requested):
    cores = os.cpu_count() or 1
    if requested:
        return min(requested, cores)
    available = 8 * 1024**3
    if os.name == 'nt':
        class MemoryStatus(ctypes.Structure):
            _fields_ = [('length', ctypes.c_ulong), ('load', ctypes.c_ulong)] + [
                (field, ctypes.c_ulonglong) for field in
                ('total', 'available', 'page_total', 'page_available', 'virtual_total', 'virtual_available', 'extended')
            ]

        status = MemoryStatus()
        status.length = ctypes.sizeof(status)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            available = status.available
    return max(1, min(8, cores // 2, available // (3 * 1024**3)))


def integer(settings, key, default, minimum=1, maximum=None):
    value = settings.get(key, default)
    if type(value) is not int or value < minimum or (maximum is not None and value > maximum):
        raise ValueError(f'无效的 Tecplot 设置 {key}。')
    return value


def first_valid(sources, units, calibration):
    errors = []
    for index, source in enumerate(sources):
        try:
            return index, read_frame(source, units, calibration)
        except (OSError, ValueError) as error:
            if len(errors) < 3:
                errors.append(f'{source.name}：{error}')
            progress('read', index + 1, len(sources), f'跳过无效 DAT {source.name}：{error}')
    raise ValueError('未找到有效的 PIVlab DAT。' + '；'.join(errors))


def render_all(chunks, workers, render, product_count):
    queued = list(chunks)
    total = sum(len(chunk) for chunk in queued) * product_count
    images = completed = 0
    fallback = []
    progress('render', completed, total)
    with ThreadPoolExecutor(max_workers=min(workers, len(queued))) as pool:
        futures = {pool.submit(render, chunk): chunk for chunk in queued}
        for future in as_completed(futures):
            chunk = futures[future]
            try:
                images += future.result()
            except LicenseError:
                if workers == 1:
                    raise
                fallback.append(chunk)
                continue
            except Exception:
                for pending in futures:
                    pending.cancel()
                raise
            completed += len(chunk) * product_count
            progress('render', completed, total)
    if fallback:
        progress('render', completed, total, '并发许可证不足，按顺序重试未完成批次。')
    for chunk in fallback:
        images += render(chunk)
        completed += len(chunk) * product_count
        progress('render', completed, total)
    return images


@dataclass
class SpeedRendering:
    units: str
    calibration: tuple | None
    points: list
    direction: str
    grid_key: str
    skipped: dict
    automatic: AutoSeedPlan | None = None
    supplements: dict | None = None
    valid_counts: dict | None = None

    def prepare(self, index, source, frame=None):
        frame = frame if frame is not None else read_speed_frame(source, self.units, self.calibration)
        grid = SpeedGrid.from_frame(frame, self.units)
        if grid.key != self.grid_key:
            raise ValueError(f'第 {index} 帧 {source.name} 的网格、单位或校准已变更，请重新预览并确认流线起点。')
        invalid = grid.invalid_seeds(frame, self.points)
        if invalid:
            self.skipped[index] = invalid
        selected = [point for i, point in enumerate(self.points) if i not in invalid]
        if self.automatic is not None:
            if index not in self.supplements:
                self.supplements[index] = self.automatic.supplement(grid, frame, selected)
            selected.extend(self.supplements[index])
            self.valid_counts[index] = len(selected)
        return frame, grid, selected


def build_speed_layout(exe, output, frame, grid, limits, units, points, direction, width, timeout, custom=None):
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='jasmine_tec_speed_') as temporary:
        stage = Path(temporary)
        frame.write(stage / 'speed.dat', units)
        commands = template_commands(stage, custom, 0, 'speed.dat') if custom else read_dataset('speed.dat')
        commands.extend(speed_plot_commands(grid, limits, units, points, direction))
        commands.extend(save_layout('speed.lpk'))
        if width:
            commands.extend(['$!REDRAWALL', *export_png('preview.png', width)])
        run_native(exe, stage, commands, timeout)
        verify_lpk(stage / 'speed.lpk')
        shutil.copyfile(stage / 'speed.lpk', output)
        if width:
            publish_png(stage / 'preview.png', output.parent / 'preview.png', width)


def speed_preview(exe, output, sources, frame, index, preview, limits, units, timeout, custom, calibration, seed_positions):
    grid = SpeedGrid.from_frame(frame, units)
    levels = speed_levels(limits)
    palette = speed_band_colors(levels)
    details = {
        'frame': index + 1, 'total': len(sources), 'source': sources[index].name, 'bounds': grid.bounds,
        'grid': grid.key, 'invalidSeeds': [], 'range': limits, 'units': units, 'levels': levels, 'palette': palette.tolist(),
    }
    output.mkdir(parents=True, exist_ok=True)
    write_picker(output / 'picker.png', frame, grid, levels, palette)
    if preview.get('embedded') is True:
        if preview.get('autoSeeds') is True:
            plan = prepare_auto_seed_plan(grid, sources, frame, index, units, calibration, seed_positions)
            invalid = set(grid.invalid_seeds(frame, plan.points))
            points = [point for i, point in enumerate(plan.points) if i not in invalid]
            details['autoPoints'] = points + plan.supplement(grid, frame, points)
            details['autoMesh'] = seed_mesh_segments(grid, plan)
            details['seedSampleCount'] = len(seed_positions)
        valid = frame.valid
        field = dict(x=grid.x.tolist(), y=grid.y.tolist(), valid=grid.rows(valid).ravel().tolist())
        for component in ('u', 'v'):
            field[component] = grid.rows(np.where(valid, frame.column(component), 0)).ravel().tolist()
        return dict(path=str(output), files=1, preview=details, field=field)

    points = seed_points(preview.get('points', []))
    direction = seed_direction(preview)
    invalid = grid.invalid_seeds(frame, points)
    selected = [point for i, point in enumerate(points) if i not in invalid]
    layout = output / 'preview.lpk'
    build_speed_layout(exe, layout, frame, grid, limits, units, selected, direction, 960, timeout, custom)
    details['invalidSeeds'] = invalid
    return dict(path=str(output), files=2, template=str(layout), preview=details)


def build_speed_zones(exe, output, frames, speed, limits, timeout):
    zone_seeds = []
    with tempfile.TemporaryDirectory(prefix='jasmine_tec_zones_') as temporary:
        stage = Path(temporary)
        commands = []
        with (stage / 'zones.dat').open('w', encoding='ascii') as stream:
            for index, source, prepared in frames:
                frame, grid, points = speed.prepare(index, source, prepared)
                if index == 1:
                    frame.write_header(stream, speed.units)
                    commands = [*read_dataset('zones.dat'),
                                *speed_plot_commands(grid, limits, speed.units, points, speed.direction)]
                frame.write_zone(stream, index)
                zone_seeds.append(points)
        commands.extend([
            f'$!FIELDMAP [1-{len(frames)}] CONTOUR {{SHOW=YES CONTOURTYPE=FLOOD FLOODCOLORING=GROUP1 USELIGHTINGEFFECT=NO}}',
            *save_layout('speed_zones.lpk'),
        ])
        run_native(exe, stage, commands, timeout)
        verify_lpk(stage / 'speed_zones.lpk')
        output.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(stage / 'speed_zones.lpk', output / 'speed_zones.lpk')
    if not speed.skipped and not (speed.supplements and any(speed.supplements.values())):
        return 1

    # A layout stores the initial seed set. Reapply each zone's valid subset when masks change.
    export = [
        '# Adjust the output name, frame rate and width before playing this macro again.',
        '$!OPENLAYOUT "|ROOT|/speed_zones.lpk"',
        '$!EXPORTSETUP EXPORTFORMAT=MPEG4 EXPORTFNAME="|ROOT|/speed_zones_retrace.mp4"',
        '$!EXPORTSETUP ANIMATIONSPEED=12 IMAGEWIDTH=1920',
    ]
    for index, points in enumerate(zone_seeds, 1):
        export.extend([f'$!ACTIVEFIELDMAPS = [{index}]', *streamtrace_commands(points, speed.direction),
                       '$!REDRAWALL', '$!EXPORTSTART EXPORTREGION=CURRENTFRAME' if index == 1 else '$!EXPORTNEXTFRAME'])
    write_macro(output / 'export_speed_zones.mcr', [*export, '$!EXPORTFINISH'])
    return 2


def execute_speed(request):
    settings = request['settings']
    output = Path(request['output']).absolute()
    limit = integer(settings, 'limit', 0, 0)
    sources = [Path(path) for path in request['sources']][:limit or None]
    units = settings.get('units', 'pixel')
    if units not in ('pixel', 'physical'):
        raise ValueError('未知的 Tecplot 单位。')
    preview = request.get('preview')
    embedded = preview is not None and preview.get('embedded') is True
    exe = Path(request['exe']) if request.get('exe') else None
    if not sources:
        raise ValueError('Tecplot 预览与出图需要有效的 DAT 输入。')
    if not embedded and (exe is None or not exe.is_file()):
        raise ValueError('Tecplot 出图需要有效的 DAT 输入和 tec360.exe。')
    calibration = read_calibration(settings.get('calibration')) if units == 'physical' else None
    index = 0 if preview is None else integer(preview, 'frame', 1, maximum=len(sources)) - 1
    first = read_speed_frame(sources[index], units, calibration)
    timeout = integer(settings, 'timeoutSeconds', 600)
    use_shared = settings.get('scaleMode') == 'shared'
    mode = 'manual' if use_shared else settings.get('instantRangeMode', 'auto_robust')
    cached_range = preview.get('range') if preview is not None else None
    if cached_range is not None:
        if (not isinstance(cached_range, list) or len(cached_range) != 2
                or any(type(v) not in (int, float) or not math.isfinite(v) for v in cached_range)
                or not 0 <= cached_range[0] < cached_range[1]):
            raise ValueError('速度预览缓存的色标范围无效。')
        ranges = {'speed': tuple(cached_range)}
    elif mode == 'manual':
        ranges = get_ranges(settings, request.get('sharedRanges') if use_shared else None, ['speed'], units)
    elif mode in ('auto_robust', 'auto_full'):
        ranges = sample_instant_ranges(sources, first, ['speed'], units, calibration, mode,
                                       reader=read_speed_frame, prepared_index=index,
                                       max_samples=10 if preview is not None else None)
    else:
        raise ValueError('未知的 Tecplot 色标方式。')
    custom = (settings.get('instantTemplates') or {}).get('speed') or settings.get('template')
    custom = Path(custom) if custom else None
    seed_positions = request.get('seedSamplePositions')
    if seed_positions is None:
        seed_positions = seed_sample_positions(len(sources))
    if preview is not None:
        return speed_preview(exe, output, sources, first, index, preview, ranges['speed'], units, timeout, custom,
                             calibration, seed_positions)

    stored = settings.get('streamlineSeeds') or {}
    grid = SpeedGrid.from_frame(first, units)
    automatic = None
    if settings.get('automaticSeeds') or not stored.get('points'):
        progress('seeds', 0, 1, f'从 {len(sources)} 个 DAT 分层抽取 {len(seed_positions)} 帧布置网格。')
        automatic = prepare_auto_seed_plan(grid, sources, first, 0, units, calibration, seed_positions)
        speed = SpeedRendering(units, calibration, automatic.points, 'both', grid.key, {}, automatic, {}, {})
        progress('seeds', 1, 1, f'已生成 {len(automatic.points)} 个自动流线起点。')
    else:
        points = seed_points(stored['points'])
        if not stored.get('grid') or stored.get('units') != units:
            raise ValueError('出图前请预览当前 DAT 批次并确认流线起点及单位。')
        # Experiment points are absolute data coordinates. Each receiving batch still checks its own grid.
        grid_key = grid.key if settings.get('usesExperimentStreamlineSeeds') else stored['grid']
        speed = SpeedRendering(units, calibration, points, seed_direction(stored), grid_key, {})
    _, grid, first_points = speed.prepare(1, sources[0], first)
    qualities = [(tag, integer(settings, key, default, maximum=8000))
                 for toggle, tag, key, default in (('normalPng', 'png', 'width', 1920),
                                                  ('highPng', 'png_high', 'highWidth', 3840))
                 if settings.get(toggle, toggle == 'normalPng')]
    save_lpk = bool(settings.get('saveLpk'))
    native_zones = bool(settings.get('nativeZones'))
    if not (qualities or save_lpk or native_zones):
        raise ValueError('请选择 PNG、逐帧 LPK 或 Tecplot 多区布局。')

    progress('template', 0, 1, '从首帧生成速度和流线 LPK 模板。')
    template = output / 'template' / f'speed_{units}.lpk'
    build_speed_layout(exe, template, first, grid, ranges['speed'], units, first_points, speed.direction, 0, timeout, custom)
    progress('template', 1, 1)
    frames = [(1, sources[0], first), *((index, path, None) for index, path in enumerate(sources[1:], 2))]
    files = 0
    if qualities or save_lpk:
        chunk_size = integer(settings, 'chunkSize', 25)
        chunks = [frames[start:start + chunk_size] for start in range(0, len(frames), chunk_size)]
        workers = worker_count(integer(settings, 'parallelWorkers', 0, 0, 32))

        def render(chunk):
            return render_chunk(exe, chunk, output, {'speed': template}, ranges, qualities, save_lpk, False,
                                units, calibration, 'independent', None, timeout, speed=speed)

        files += render_all(chunks, workers, render, 1)
    if native_zones:
        progress('zones', len(frames) if files else 0, len(frames), '打包 Tecplot 多区布局。')
        files += build_speed_zones(exe, output / 'native_zones', frames, speed, ranges['speed'], timeout)
    index = []
    for number, source, _ in frames:
        item = {'frame': frame_stem(number), 'source': source.name}
        if number in speed.skipped:
            item['skippedSeeds'] = speed.skipped[number]
        if automatic is not None:
            item['validSeedCount'] = speed.valid_counts[number]
            if speed.supplements[number]:
                item['addedSeeds'] = speed.supplements[number]
        index.append(item)
    (output / 'frame_index.json').write_text(json.dumps(index, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    if automatic is not None:
        mesh = seed_mesh_segments(grid, automatic)
        export_seed_mesh(output / 'seed_mesh.dat', mesh, units)
        if mesh and settings.get('seedMeshPng'):
            write_seed_mesh_png(output / 'seed_mesh.png', grid, automatic, mesh, units)
            files += 1
        metadata = dict(version=1, units=units, grid=grid.key, direction=speed.direction,
                        sharedPoints=automatic.shared, points=automatic.points,
                        sampledSources=[sources[position].name for position in seed_positions])
        (output / 'streamline_seeds.json').write_text(json.dumps(metadata, indent=2) + '\n', encoding='utf-8')
    skipped_message = f'{len(speed.skipped)} 帧自动跳过了无法生成流线的起点。' if speed.skipped else None
    progress('done', len(frames), len(frames), skipped_message)
    return dict(path=str(output), files=files, template=str(template))


def vorticity_processing(settings, products):
    if 'vorticity' not in products:
        return None
    strength = None
    if settings.get('vorticitySmoothing', False):
        strength = settings.get('vorticitySmoothingStrength', .2)
        if type(strength) not in (int, float) or not math.isfinite(strength) or not .01 <= strength <= 1:
            raise ValueError('二维平滑强度必须在 0.01–1 之间。')
    wide = settings.get('vorticityWideDifference', False)
    step = integer(settings, 'vorticityDifferenceStep', 2, minimum=1, maximum=8) if wide else 1
    if strength is None and not wide:
        return None
    return lambda frame, mean=False: recompute_vorticity(frame, strength, step, mean)


def execute(request):
    if request.get('speedWorkflow'):
        return execute_speed(request)
    settings = request['settings']
    output = Path(request['output']).absolute()
    exe = Path(request['exe'])
    sources = [Path(path) for path in request['sources']]
    units = settings.get('units', 'physical')
    if units not in ('pixel', 'physical'):
        raise ValueError('未知的 Tecplot 单位。')
    mode = settings.get('mode', 'instant_four')
    if mode not in ('instant_four', 'mean_four'):
        raise ValueError('未知的 Tecplot 导出模式。')
    mean = mode == 'mean_four'
    layout = settings.get('figureLayout', 'independent') if mean else 'independent'
    if layout not in ('independent', 'combined', 'both'):
        raise ValueError('未知的时均图排版。')
    selected = set(PRODUCTS if mean else settings.get('products', ['speed', 'vorticity']))
    if not selected or selected.difference(PRODUCTS):
        raise ValueError('请至少选择一种有效的 Tecplot 变量。')
    products = [product for product in PRODUCTS if product in selected]
    postprocess = vorticity_processing(settings, products)
    limit = integer(settings, 'limit', 0, 0)
    if limit:
        sources = sources[:limit]
    if not sources or not exe.is_file():
        raise ValueError('Tecplot 导出需要有效的 DAT 输入和 tec360.exe。')
    timeout = integer(settings, 'timeoutSeconds', 600)
    chunk_size = integer(settings, 'chunkSize', 25)
    workers = worker_count(integer(settings, 'parallelWorkers', 0, 0, 32))
    qualities = []
    for toggle, tag, key, default in (('normalPng', 'png', 'width', 1920), ('highPng', 'png_high', 'highWidth', 3840)):
        if settings.get(toggle, toggle == 'normalPng'):
            qualities.append((tag, integer(settings, key, default, maximum=8000)))
    save_lpk = bool(settings.get('saveLpk', False))
    if not qualities and not save_lpk:
        raise ValueError('请至少选择一个 Tecplot 输出格式。')
    if layout != 'independent' and any(width < 640 for _, width in qualities):
        raise ValueError('组合 PNG 宽度至少为 640 px。')
    if layout == 'combined' and not qualities:
        raise ValueError('四图组合需要开启一种 PNG 输出格式。')

    calibration = read_calibration(settings.get('calibration')) if units == 'physical' else None
    offset, first = first_valid(sources, units, calibration)
    sources = sources[offset:]
    if postprocess and not mean:
        first = postprocess(first)
    use_shared = not mean and settings.get('scaleMode') == 'shared'
    shared = request.get('sharedRanges') if use_shared else None
    if mean:
        range_mode = settings.get('rangeMode', 'manual')
    else:
        range_mode = 'manual' if use_shared else settings.get('instantRangeMode', 'auto_robust')
    if range_mode not in ('auto_robust', 'auto_full', 'manual'):
        raise ValueError('未知的 Tecplot 色标方式。')
    if range_mode == 'manual':
        ranges = get_ranges(settings, shared, products, units)
    elif not mean:
        ranges = sample_instant_ranges(sources, first, products, units, calibration, range_mode, postprocess)
    else:
        ranges = {}
    default = PIXEL_DEFAULTS if units == 'pixel' else DEFAULTS

    progress('template', 0, 1, '从首个有效 DAT 生成 LPK 模板。')
    template = build_seed(exe, output, first, units,
                          ranges.get('vorticity', default['vorticity']), timeout)
    progress('template', 1, 1)

    range_sample = None
    if mean:
        if range_mode != 'manual' and len(sources) > 1:
            range_sample = sample_mean(sources, first, units, calibration, postprocess)
        progress('prepare', 0, len(sources), '读取时均速度场。')
        averaged = read_mean(sources, first, units, calibration, 'prepare', postprocess)
        if range_mode != 'manual' and range_sample is None:
            range_sample = averaged
        frames = [(1, sources[0], averaged)]
    else:
        frames = [(1, sources[0], first), *((index, path, None) for index, path in enumerate(sources[1:], 2))]
    if range_sample is not None:
        ranges = get_ranges(settings, None, products, units, range_sample)
    common = settings.get('template')
    overrides = {} if mean else settings.get('instantTemplates') or {}
    templates = {product: Path(overrides.get(product) or common or template) for product in products}
    if any(not path.is_file() for path in templates.values()):
        missing = next(path for path in templates.values() if not path.is_file())
        raise ValueError(f'Tecplot 模板不存在：{missing}')
    chunks = [frames[start:start + chunk_size] for start in range(0, len(frames), chunk_size)]

    with tempfile.TemporaryDirectory(prefix='jasmine_tec_panels_') as temporary:
        panels = Path(temporary)

        def render(chunk):
            return render_chunk(exe, chunk, output, templates, ranges, qualities, save_lpk, mean,
                                units, calibration, layout, panels, timeout, postprocess)

        files = render_all(chunks, workers, render, len(products))
        if layout in ('combined', 'both'):
            for tag, width in qualities:
                quality = f'{tag}_{width}px'
                roots = [output / PRODUCTS[product][0] if layout == 'both' else panels / product for product in products]
                images = [root / quality / f'mean_{product}.png' for root, product in zip(roots, products)]
                compose_four(images, output / '00_combined' / quality / 'mean_four.png', width)
                files += 1
    if not mean:
        index = [{'frame': frame_stem(number), 'source': source.name} for number, source, _ in frames]
        (output / 'frame_index.json').write_text(json.dumps(index, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    progress('done', len(frames) * len(products), len(frames) * len(products))
    return dict(path=str(output), files=files, template=str(template))


if __name__ == '__main__':
    try:
        request = Path(sys.argv[1])
        result = execute(json.loads(request.read_text(encoding='utf-8-sig')))
        pending = request.with_name('result.json.tmp')
        pending.write_text(json.dumps(result, indent=2), encoding='utf-8')
        pending.replace(request.with_name('result.json'))
    except (OSError, ValueError, RuntimeError, KeyError, TypeError) as error:
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
        print(str(error), file=sys.stderr)
        sys.exit(1)
