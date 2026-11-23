"""Headless preview of the PIVlab preprocessing pipeline (full frame, before ROI)."""
import json
from runpy import run_path
import struct
from pathlib import Path
from time import monotonic

import numpy as np
from PIL import Image


def peak(dtype):
    return np.iinfo(dtype).max if dtype.kind == 'u' else 1


def quantize(values, dtype):
    if dtype.kind == 'u':
        return np.floor(np.clip(values, 0, peak(dtype)) + .5).astype(dtype)
    return values.astype(dtype, copy=False)


def read_frame(path):
    with Image.open(path) as image:
        if image.mode in ('P', 'CMYK', 'YCbCr'):
            image = image.convert('RGB')
        if image.mode == '1':
            image = image.convert('L')
        frame = np.asarray(image)
    if not ((frame.dtype.kind == 'u' and frame.dtype.itemsize in (1, 2)) or frame.dtype.kind == 'f'):
        raise ValueError(f'Unsupported pixel format: {path} ({frame.dtype})')
    return frame


def luminance(frame):
    if frame.ndim == 2:
        return frame
    if frame.shape[2] < 3:
        return frame[..., 0]
    return quantize(frame[..., :3] @ np.array([.298936021293775, .587043074451121, .114020904255103]), frame.dtype)


def bins(frame, count):
    if frame.dtype == np.uint8 and count == 256:
        return frame
    if frame.dtype.kind == 'u' and peak(frame.dtype) == count - 1:
        return frame
    return np.floor(np.clip(frame.astype(np.float64) * ((count - 1) / peak(frame.dtype)), 0, count - 1) + .5).astype(np.intp)


def contrast(frame):
    count = 256 if frame.dtype == np.uint8 else 65536
    h = np.bincount(bins(frame, count).ravel(), minlength=count)
    cdf = h.cumsum() / frame.size
    lo = np.searchsorted(cdf, .01, side='right')
    hi = np.searchsorted(cdf, .99)
    if hi <= lo:
        return frame
    lo /= count - 1
    hi /= count - 1
    domain = np.arange(peak(frame.dtype) + 1) if frame.dtype.kind == 'u' else frame
    scaled = np.clip((domain.astype(np.float64) / peak(frame.dtype) - lo) / (hi - lo), 0, 1)
    adjusted = quantize(scaled * peak(frame.dtype), frame.dtype)
    return adjusted[frame] if frame.dtype.kind == 'u' else adjusted


def tile_mapping(tile, limit):
    hist = np.bincount(tile.ravel(), minlength=256)
    excess = np.maximum(hist - limit, 0).sum()
    balanced = np.minimum(hist + excess // 256, limit)
    remaining = tile.size - balanced.sum()
    start = 0
    while remaining:
        stride = max(1, 256 // remaining)
        available = np.arange(start, 256, stride)
        targets = available[balanced[available] < limit][:remaining]
        balanced[targets] += 1
        remaining -= targets.size
        start = (start + 1) % 256
    return balanced.cumsum() / tile.size


def clahe(frame, window):
    h, w = frame.shape
    rows, cols = (max(2, int(length / window + .5)) for length in frame.shape)
    tile_h, tile_w = ((length + 2 * n - 1) // (2 * n) * 2 for length, n in zip(frame.shape, (rows, cols)))
    top, left = (rows * tile_h - h) // 2, (cols * tile_w - w) // 2
    bottom, right = rows * tile_h - h - top, cols * tile_w - w - left
    levels = np.pad(bins(frame, 256), ((top, bottom), (left, right)), mode='symmetric')
    area = tile_h * tile_w
    uniform_limit = (area + 255) // 256
    limit = uniform_limit + int(.01 * (area - uniform_limit) + .5)
    tables = np.empty((rows, cols, 256), dtype=np.float64)
    for row in range(rows):
        for col in range(cols):
            tile = levels[row*tile_h:(row+1)*tile_h, col*tile_w:(col+1)*tile_w]
            table = tile_mapping(tile, limit) * peak(frame.dtype)
            tables[row, col] = quantize(table, frame.dtype)

    x = np.arange(left, left + w) - tile_w // 2
    x0, x1 = np.clip(x // tile_w, 0, cols - 1), np.clip(x // tile_w + 1, 0, cols - 1)
    x_weight = x % tile_w
    result = np.empty_like(frame)
    for row in range(h):
        y = row + top - tile_h // 2
        y0, y1 = min(max(y // tile_h, 0), rows-1), min(max(y // tile_h + 1, 0), rows-1)
        weight = y % tile_h
        pixel = levels[row + top, left:left+w]
        upper = tables[y0, x0, pixel] * (tile_w - x_weight) + tables[y0, x1, pixel] * x_weight
        lower = tables[y1, x0, pixel] * (tile_w - x_weight) + tables[y1, x1, pixel] * x_weight
        result[row] = quantize((upper * (tile_h - weight) + lower * weight) / area, frame.dtype)
    return result


def gaussian(frame, size, sigma):
    center = (size - 1) / 2
    weights = np.exp(-((np.arange(size) - center)**2) / (2 * sigma**2))
    weights /= weights.sum()
    before = (size - 1) // 2
    after = size - 1 - before
    height, width = frame.shape
    source = np.pad(frame.astype(np.float64), ((0, 0), (before, after)), mode='edge')
    horizontal = np.zeros(frame.shape)
    for i, weight in enumerate(weights):
        horizontal += source[:, i:i+width] * weight
    source = np.pad(horizontal, ((before, after), (0, 0)), mode='edge')
    output = np.zeros(frame.shape)
    for i, weight in enumerate(weights):
        output += source[i:i+height] * weight
    return quantize(output, frame.dtype)


def box_average(image, size):
    before = (size - 1) // 2
    after = size - 1 - before
    padded = np.pad(image, ((before+1, after), (before+1, after)))
    sums = padded.cumsum(0).cumsum(1)
    return (sums[size:, size:] - sums[:-size, size:] - sums[size:, :-size] + sums[:-size, :-size]) / size**2


def wiener(frame, size):
    image = frame.astype(np.float64) / peak(frame.dtype)
    mean = box_average(image, size)
    variance = box_average(image**2, size) - mean**2
    noise = variance.mean()
    scale = np.maximum(variance, noise)
    gain = np.divide(np.maximum(variance-noise, 0), scale, out=np.zeros_like(scale), where=scale > 0)
    denoised = quantize((mean + gain*(image-mean)) * peak(frame.dtype), frame.dtype)
    return gaussian(denoised, size, size/2)


def preprocess(frame, settings, bg=None):
    frame = luminance(frame)
    if bg is not None:
        frame = quantize(np.maximum(frame.astype(np.float64) - bg, 0), frame.dtype)
    if settings['autoContrast']:
        frame = contrast(frame)
    if settings['clahe']:
        frame = clahe(frame, settings['claheSize'])
    if settings['highpass']:
        size = settings['highpassSize']
        filtered = gaussian(frame, size, size)
        difference = frame.astype(np.float64) - filtered
        frame = quantize(difference, frame.dtype)
    if settings['wiener']:
        frame = wiener(frame, settings['wienerSize'])
    return frame


def background_frames(files, mode, completed=0, dtype=None, acc=None):
    for index in range(completed, len(files)):
        name = files[index]
        frame = luminance(read_frame(name))
        if acc is None:
            dtype, acc = frame.dtype, frame.astype(np.float64)
        else:
            if frame.shape != acc.shape or frame.dtype != dtype:
                raise ValueError(f'Background sequence contains different image sizes or pixel types: {name}')
            if mode == 'mean':
                acc += frame
            else:
                np.minimum(acc, frame, out=acc)
        yield index+1, dtype, acc


def finish_background(acc, dtype, mode, count):
    if mode == 'mean':
        acc /= count
    return quantize(acc, dtype)


def background(files, mode, groups, frame_read):
    if not files:
        return [None, None]
    result = []
    for group in range(groups):
        for count, dtype, acc in background_frames(files[group::groups], mode):
            frame_read()
        result.append(finish_background(acc, dtype, mode, count))
    return result if groups == 2 else result * 2


def write_preview(frame, index, label):
    name = f'{label}-{index}'
    h, w = frame.shape[:2]
    histogram = np.bincount(bins(luminance(frame), 256).ravel(), minlength=256)
    image = Image.fromarray(bins(frame, 256).astype(np.uint8))
    image.thumbnail((960, 720), Image.Resampling.LANCZOS)
    image.save(f'{name}.png', compress_level=1)
    Path(f'{name}.json').write_text(json.dumps({'height': h, 'width': w, 'histogram': histogram.tolist()}), encoding='utf-8')


def load_native_roi():
    import h5py

    with h5py.File('roi_mask.mat', 'r') as geometry:
        size = geometry['expected_image_size'][()].ravel()
        roi = geometry['roirect']
        values = [] if roi.attrs.get('MATLAB_empty', 0) else roi[()].ravel().tolist()
    if len(size) != 2 or not all(value > 0 and float(value).is_integer() for value in size):
        raise ValueError('Invalid expected_image_size in roi_mask.mat')
    if values:
        if len(values) != 4 or not all(value > 0 and float(value).is_integer() for value in values):
            raise ValueError('Invalid roirect in roi_mask.mat')
        x, y, w, h = values
        if x + w > size[1] or y + h > size[0]:
            raise ValueError('ROI exceeds image dimensions in roi_mask.mat')
    return {'rect': [int(value) for value in values], 'imageSize': size.tolist()}


def process_frame(path, settings, bg, roi):
    frame = read_frame(path)
    if frame.ndim == 3 and frame.shape[2] > 3:
        frame = frame[..., :3]
    if roi and tuple(roi['imageSize']) != frame.shape[:2]:
        raise ValueError(f'ROI size does not match the source image: {path}')
    if not roi or not roi['rect']:
        return frame, preprocess(frame, settings, bg)
    x, y, width, height = roi['rect']
    region = np.s_[y-1:y+height, x-1:x+width]
    result = luminance(frame).copy()
    if bg is not None:
        result = quantize(np.maximum(result.astype(np.float64) - bg, 0), result.dtype)
    # PIVlab computes contrast limits from the full frame and applies them within the ROI.
    source = contrast(result) if settings['autoContrast'] else result
    result[region] = preprocess(source[region], {**settings, 'autoContrast': False})
    return frame, result


PIXEL_TYPES = (np.dtype('u1'), np.dtype('<u2'), np.dtype('<f4'), np.dtype('<f8'))


def write_prepared(path, frame):
    dtype = frame.dtype.newbyteorder('<')
    if frame.ndim != 2 or dtype not in PIXEL_TYPES:
        raise ValueError(f'Unsupported prepared pixel data: {frame.dtype}')
    with Path(path).open('wb') as handle:
        handle.write(struct.pack('<III', *frame.shape, PIXEL_TYPES.index(dtype) + 1))
        handle.write(memoryview(np.ascontiguousarray(frame, dtype=dtype)).cast('B'))


def read_prepared(directory, index):
    path = Path(directory) / f'{index+1:08}.pixels'
    with path.open('rb') as handle:
        header = handle.read(12)
        if len(header) != 12:
            raise ValueError(f'Incomplete prepared frame: {path}')
        rows, columns, kind = struct.unpack('<III', header)
        if not (rows and columns and 1 <= kind <= len(PIXEL_TYPES)):
            raise ValueError(f'Invalid prepared frame: {path}')
        data = handle.read()
    dtype = PIXEL_TYPES[kind - 1]
    if len(data) != rows * columns * dtype.itemsize:
        raise ValueError(f'Incomplete prepared frame: {path}')
    return np.frombuffer(data, dtype=dtype).reshape(rows, columns)


def prepare_series(request):
    started = monotonic()
    files, settings = request['files'], request['settings']
    groups = 2 if settings['pairing'] == 'pairwise' else 1
    start, count = request['firstFrame'], request['prepareImages']
    if start < 0 or count < 2 or start + count > len(files):
        raise ValueError('The requested frames are outside the source sequence.')
    sources = files[:len(files)//groups*groups]
    last_report = -float('inf')
    completed = 0

    def report(phase, done, total):
        print(json.dumps(dict(phase=phase, completed=done, total=total,
                              elapsedSeconds=monotonic()-started)), flush=True)

    def frame_read():
        nonlocal completed, last_report
        completed += 1
        now = monotonic()
        if now-last_report >= .3 or completed == len(sources):
            report('background', completed, len(sources))
            last_report = now

    if settings['background'] != 'off':
        report('background', 0, len(sources))
    refs = background(sources if settings['background'] != 'off' else [], settings['background'], groups, frame_read)
    if refs[0] is not None:
        for group in range(groups):
            write_prepared(f'background-{group}.pixels', refs[group])
    roi = load_native_roi() if request['nativeGeometry'] else request.get('roi')
    report('preprocess', 0, count)
    for index in range(start, start + count):
        processed = process_frame(files[index], settings, refs[index%2], roi)[1]
        write_prepared(f'{index+1:08}.pixels', processed)
        now = monotonic()
        if now-last_report >= .3 or index + 1 == start + count:
            report('preprocess', index+1-start, count)
            last_report = now


def main():
    request = json.loads(Path('request.json').read_text(encoding='utf-8'))
    if 'prepareImages' in request:
        return prepare_series(request)
    files, settings = request['files'], request['settings']
    groups = 2 if settings['pairing'] == 'pairwise' else 1
    prepared = request.get('prepared')
    start = request.get('firstFrame', 0)
    calculation = request.get('calculation')
    sources = files if calculation else request.get('backgroundFiles', files)
    background_files = sources[:len(sources) // groups * groups] if settings['background'] != 'off' and not prepared else []
    preview_files = files[start:start+2] if calculation else files[:10]
    total = len(background_files) + len(preview_files)
    completed = 0
    last_report = monotonic()

    def report(phase):
        print(json.dumps({'phase': phase, 'completed': completed, 'total': total}), flush=True)

    def frame_read():
        nonlocal completed, last_report
        completed += 1
        now = monotonic()
        if now - last_report >= 0.1:
            report('background')
            last_report = now

    if background_files:
        report('background')
    reference = background(background_files, settings['background'], groups, frame_read)
    if background_files and not calculation:
        for index, image in enumerate(reference[:groups], 1):
            write_preview(image, index, 'background')

    report('frames')
    roi = load_native_roi() if request.get('nativeGeometry') else request.get('roi')
    if calculation:
        if prepared:
            frames = [read_prepared(prepared, start+index) for index in range(2)]
        else:
            frames = [process_frame(path, settings, reference[(start+index) % 2], roi)[1]
                      for index, path in enumerate(preview_files)]
        run_path('jasmine_vector_trial.py')['trial'](frames, calculation, roi, request.get('nativeGeometry'))
        image = Image.fromarray(bins(frames[0], 256).astype(np.uint8))
        image.thumbnail((4096, 4096), Image.Resampling.LANCZOS)
        image.save('overlay.png', compress_level=1)
        return
    for index, path in enumerate(preview_files, 1):
        frame, result = process_frame(path, settings, reference[(index-1) % 2], roi)
        write_preview(frame, index, 'raw')
        write_preview(result, index, 'processed')
        completed += 1
        report('frames')


if __name__ == '__main__':
    main()
