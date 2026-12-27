"""Single-pair FFT preview following the local PIVlab calculation pipeline."""
import json
from collections import deque
from pathlib import Path
from typing import NamedTuple

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view


class VectorField(NamedTuple):
    x: np.ndarray
    y: np.ndarray
    u: np.ndarray
    v: np.ndarray
    raw_u: np.ndarray
    raw_v: np.ndarray
    status: np.ndarray
    auto_applied: bool
    correlation: np.ndarray
    derivative: np.ndarray | None


class CorrelationField(NamedTuple):
    x: np.ndarray
    y: np.ndarray
    u: np.ndarray
    v: np.ndarray
    correlation: np.ndarray
    excluded: np.ndarray


def native_mask(shape):
    import hdf5storage

    data = hdf5storage.loadmat('roi_mask.mat', variable_names=['masks_in_frame'])
    frames = data.get('masks_in_frame')
    mask = np.zeros(shape, bool)
    outlines = []
    if not isinstance(frames, np.ndarray) or not frames.size:
        return mask, outlines
    for row in frames.flat[0]:
        kind = str(np.asarray(row[0]).ravel()[0])
        points = np.asarray(row[1], dtype=float)
        if not points.size:
            continue
        if kind.endswith('_rectangle'):
            x, y, w, h = points.ravel()
            points = np.array([[x,y], [x+w,y], [x+w,y+h], [x,y+h]])
        elif kind.endswith('_circle'):
            x, y, radius = points.ravel()
            angle = np.linspace(0, 2*np.pi, max(12, int(np.sqrt(2*np.pi*radius))), endpoint=False)
            points = np.column_stack((x + radius*np.cos(angle), y + radius*np.sin(angle)))
        elif kind not in {'ROI_object_polygon', 'ROI_object_freehand', 'ROI_object_external'}:
            continue
        points = points.reshape(-1, 2)
        if len(points) < 3 or not np.isfinite(points).all():
            continue
        next_points = np.roll(points, -1, axis=0)
        x0, y0 = points.T
        x1, y1 = next_points.T
        top = max(0, int(np.ceil(y0.min()))-1)
        bottom = min(shape[0], int(np.ceil(y0.max()))-1)
        for row in range(top, bottom):
            center = row+1
            crosses = (y0 > center) != (y1 > center)
            intersections = x0[crosses] + (center-y0[crosses]) * (x1[crosses]-x0[crosses]) / (y1[crosses]-y0[crosses])
            boundaries = (np.ceil(np.sort(intersections)).astype(np.intp)-1).clip(0, shape[1])
            for start, stop in boundaries.reshape(-1,2):
                mask[row, start:stop] ^= True
        outlines.append(points.tolist())
    return mask, outlines


def grid(length, window, step):
    count = length // step - (window + step - 1) // step + 1
    if count < 1:
        # A single complete window may still fit when the step exceeds the remaining margin.
        return np.array([(length-window)//2 + window//2])
    margin = max(0, (length % step - 1) // 2)
    return np.arange(count) * step + margin + window // 2


def median_filter(values):
    padded = np.pad(values, 2, mode='symmetric')
    return np.median(sliding_window_view(padded, (5, 5)), axis=(-2, -1))


def inpaint(u, v, valid):
    fields = np.stack((u, v)).astype(np.float32)
    if not valid.any():
        return np.zeros_like(fields)
    unknown = ~valid
    if not unknown.any():
        return fields

    # Diffuse valid neighbors into holes, then relax the four-neighbor Laplacian.
    fields[:, unknown] = 0
    known = valid.copy()
    for _ in range(32):
        if known.all():
            break
        padded = np.pad(fields, ((0, 0), (1, 1), (1, 1)))
        weights = np.pad(known.astype(np.uint8), 1)
        counts = weights[2:, 1:-1]+weights[:-2, 1:-1]+weights[1:-1, 2:]+weights[1:-1, :-2]
        total = padded[:, 2:, 1:-1]+padded[:, :-2, 1:-1]+padded[:, 1:-1, 2:]+padded[:, 1:-1, :-2]
        added = ~known & (counts > 0)
        fields[:, added] = total[:, added] / counts[added]
        known |= added
    fields[:, ~known] = np.median(fields[:, valid], axis=1)[:, None]
    for _ in range(16):
        padded = np.pad(fields, ((0, 0), (1, 1), (1, 1)), mode='edge')
        average = (padded[:, 2:, 1:-1]+padded[:, :-2, 1:-1]+padded[:, 1:-1, 2:]+padded[:, 1:-1, :-2]) * .25
        fields[:, unknown] = average[:, unknown]
    return fields


def local_score(u, v, valid):
    u, v = inpaint(u, v, valid)
    du = u - median_filter(u)
    dv = v - median_filter(v)
    return np.hypot(du / (median_filter(np.abs(du)) + .1),
                    dv / (median_filter(np.abs(dv)) + .1))


def smooth(fields, strength):
    _, height, width = fields.shape
    reflected = np.pad(fields, ((0, 0), (0, height), (0, width)), mode='symmetric')
    eigen = 4 * (np.sin(np.pi*np.fft.fftfreq(2*height))[:, None]**2
                 + np.sin(np.pi*np.fft.rfftfreq(2*width))[None, :]**2)
    filtered = np.fft.irfft2(np.fft.rfft2(reflected) / (1 + strength * eigen**2),
                            s=reflected.shape[-2:], axes=(-2, -1))
    return filtered[:, :height, :width].astype(np.float32)


def interpolation_axis(centers, length):
    points = np.arange(length).clip(centers[0], centers[-1])
    if len(centers) == 1:
        same = np.zeros(length, dtype=np.intp)
        return same, same, points-centers[0], np.ones(length)
    upper = np.searchsorted(centers, points, side='right').clip(1,len(centers)-1)
    lower = upper-1
    return lower, upper, points-centers[lower], centers[upper]-centers[lower]


def dense_prediction(fields, x, y, width, height):
    left, right, dx, width_span = interpolation_axis(x,width)
    above, below, dy, height_span = interpolation_axis(y,height)
    fields = fields.astype(np.float64)
    start = fields[:,:,left]
    horizontal = ((fields[:,:,right]-start) / width_span) * dx + start
    prediction = np.empty((2,height,width),np.float32)
    for top in range(0,height,96):
        section = slice(top,top+96)
        start = horizontal[:,above[section],:]
        prediction[:,section,:] = ((horizontal[:,below[section],:]-start) / height_span[section,None]) * dy[section,None] + start
    return prediction


def warp(frame, fields):
    dx, dy = fields
    height, width = frame.shape
    result = np.empty_like(frame)
    source = frame.ravel()
    columns = np.arange(width, dtype=np.float32)[None, :]
    rows = np.arange(height, dtype=np.float32)[:,None]
    for top in range(0, height, 96):
        section = slice(top, top+96)
        xx = columns + dx[section]
        yy = rows[section] + dy[section]
        outside = (xx < 0) | (xx > width-1) | (yy < 0) | (yy > height-1)
        np.clip(xx, 0, width-1, out=xx)
        np.clip(yy, 0, height-1, out=yy)
        xi, yi = xx.astype(np.intp), yy.astype(np.intp)
        start = yi*width + xi
        right = xi < width-1
        bottom = (yi < height-1)*width
        ax, ay = xx-xi, yy-yi
        values = ((1-ax)*source[start]+ax*source[start+right])*(1-ay)
        values += ((1-ax)*source[start+bottom]+ax*source[start+bottom+right])*ay
        values[outside] = 0
        result[section] = values
    return result

def gaussian_peak(surface, x, y):
    index = np.arange(len(x))
    height, width = surface.shape[-2:]
    # Log only the five samples used by the fit, using the same surface minimum.
    minimum = surface.min(axis=(-2,-1))
    values = np.stack((surface[index,y,x], surface[index,y,(x-1)%width],
                       surface[index,y,(x+1)%width], surface[index,(y-1)%height,x],
                       surface[index,(y+1)%height,x]))
    z, u0, u1, v0, v1 = np.log(np.maximum(values-minimum,1e-12))

    def refine(before, after):
        divisor = 2*(before-2*z+after)
        shift = np.divide(before-after, divisor, out=np.zeros_like(z), where=divisor < -1e-12)
        return np.clip(shift, -.5, .5)

    curvature = 2*(v0-2*z+v1)
    sigma = np.sqrt(np.divide(-2, curvature, out=np.full_like(z, np.nan), where=curvature < -1e-12))
    return x-width//2+refine(u0,u1), y-height//2+refine(v0,v1), sigma


def second_peaks(correlation, ix, iy, sigma):
    window = correlation.shape[-1]
    ay = np.arange(window)[None,:,None] - iy[:,None,None]
    ax = np.arange(window)[None,None,:] - ix[:,None,None]
    sigma = np.where(np.isfinite(sigma) & (sigma > 0), sigma, (window//2-1)/3)
    positive = correlation-correlation.min(axis=(-2,-1), keepdims=True)
    suppressed = positive * (1-np.exp(-(ax**2+ay**2)/(2*sigma[:,None,None]**2)))
    suppressed[:,[0,-1],:] = 0
    suppressed[:,:,[0,-1]] = 0
    sy, sx = np.divmod(suppressed.reshape(len(ix), -1).argmax(axis=1), window)
    strong = suppressed[np.arange(len(ix)),sy,sx] > 0
    u, v, _ = gaussian_peak(correlation[strong], sx[strong], sy[strong])
    return strong, u, v


def correlate(a, b, x, y, window, excluded, refinement, alternatives):
    usable = np.flatnonzero(~excluded.ravel())
    u = np.full(excluded.size, np.nan, np.float32)
    v, quality, alt_u, alt_v = (u.copy() for _ in range(4))
    offsets = np.arange(window) - window//2
    count_x = len(x)
    a_windows = sliding_window_view(a, (window,window))
    b_windows = sliding_window_view(b, (window,window))
    batch_size = max(1, min(128, (1 << 18) // (window*window)))
    deferred = alternatives and excluded.size*window*window*4 <= 64*1024**2
    if deferred:
        planes = np.empty((excluded.size,window,window),np.float32)
        peak_x = np.full(excluded.size,-1,np.intp)
        peak_y = np.empty(excluded.size,np.intp)
        peak_sigma = np.empty(excluded.size,np.float32)
    if refinement and window//3 >= 3:
        radius = window//3
        region = offsets[:, None]**2 + offsets[None, :]**2 <= radius**2

    for start in range(0, len(usable), batch_size):
        batch = usable[start:start+batch_size]
        row, column = np.divmod(batch,count_x)
        rx = x[column]-window//2
        ry = y[row]-window//2
        first, second = a_windows[ry,rx], b_windows[ry,rx]
        first -= first.mean(axis=(-2,-1), keepdims=True)
        second -= second.mean(axis=(-2,-1), keepdims=True)
        norm = np.sqrt(np.sum(first**2, axis=(-2,-1))*np.sum(second**2, axis=(-2,-1)))
        useful = norm > 1e-12
        if not useful.any():
            continue
        if not useful.all():
            first, second, batch, norm = first[useful], second[useful], batch[useful], norm[useful]
        quality[batch] = np.sum(first*second, axis=(-2,-1))/norm
        correlation = np.fft.fftshift(np.fft.irfft2(
            np.conj(np.fft.rfft2(first))*np.fft.rfft2(second), s=(window,window), axes=(-2,-1)), axes=(-2,-1))
        search = correlation
        if refinement and window//3 >= 3:
            search = np.where(region, correlation, correlation.mean(axis=(-2,-1), keepdims=True))
        picks = search.copy()
        picks[:,[0,-1],:] = -np.inf
        picks[:,:,[0,-1]] = -np.inf
        iy, ix = np.divmod(picks.reshape(len(batch), -1).argmax(axis=1), window)
        u[batch], v[batch], sigma = gaussian_peak(search, ix, iy)
        if deferred:
            planes[batch] = correlation
            peak_x[batch], peak_y[batch], peak_sigma[batch] = ix, iy, sigma
        elif alternatives:
            strong, su, sv = second_peaks(correlation, ix, iy, sigma)
            alt_u[batch[strong]], alt_v[batch[strong]] = su, sv

    deferred_peaks = (planes,peak_x,peak_y,peak_sigma,batch_size) if deferred else None
    return *(array.reshape(excluded.shape) for array in (u,v,quality,alt_u,alt_v)), deferred_peaks


def fill_alternates(deferred_peaks, rejected, alternate_u, alternate_v):
    planes, peak_x, peak_y, peak_sigma, batch_size = deferred_peaks
    indices = np.flatnonzero(rejected.ravel() & (peak_x >= 0))
    for start in range(0,len(indices),batch_size):
        batch = indices[start:start+batch_size]
        strong, u, v = second_peaks(planes[batch], peak_x[batch], peak_y[batch], peak_sigma[batch])
        alternate_u.flat[batch[strong]] = u
        alternate_v.flat[batch[strong]] = v


def largest_region(mask):
    remaining = set(map(tuple, np.argwhere(mask)))
    largest = []
    while remaining:
        point = remaining.pop()
        queue = deque([point])
        component = [point]
        while queue:
            y, x = queue.popleft()
            for dy in (-1,0,1):
                for dx in (-1,0,1):
                    neighbor = (y+dy,x+dx)
                    if neighbor in remaining:
                        remaining.remove(neighbor)
                        component.append(neighbor)
                        queue.append(neighbor)
        if len(component) > len(largest):
            largest = component
    region = np.zeros_like(mask)
    if largest:
        y, x = np.array(largest).T
        region[y,x] = True
    return region


def velocity_bounds(u, v, valid, scale=1.0):
    if valid.sum() < 5:
        return None
    data = np.stack((u[valid], v[valid])).astype(float)
    low = data.min(axis=1)
    span = data.max(axis=1) - low
    if np.any(span < 1e-8):
        return None
    n = int(np.ceil(np.sqrt(max(valid.sum(), 625)))) + 30
    x, y = np.rint((data-low[:,None])/span[:,None]*(n-1)).astype(np.intp).clip(0,n-1)
    occupied = np.zeros((n,n), bool)
    occupied[y,x] = True
    disk = np.add.outer(np.arange(-2,3)**2, np.arange(-2,3)**2) <= 4

    def morph(mask, dilate):
        padded = np.pad(mask, 2, constant_values=not dilate)
        neighbors = sliding_window_view(padded,(5,5))[:,:,disk]
        return neighbors.any(axis=-1) if dilate else neighbors.all(axis=-1)

    closed = morph(morph(occupied, True), False)
    opened = morph(morph(closed, False), True)
    sigma = int(np.ceil(np.sqrt(max(valid.sum(),625))/25))
    xx = np.arange(-2*sigma, 2*sigma+1)
    kernel = np.exp(-xx**2/(2*sigma**2))
    kernel /= kernel.sum()
    density = opened.astype(float)
    for axis in (0,1):
        density = np.apply_along_axis(
            lambda vector: np.convolve(np.pad(vector, 2*sigma, mode='edge'),kernel,mode='valid'), axis, density)
    region = largest_region(density > .333)
    if not region.any():
        return None
    scale = min(2.0, max(1.0, float(scale)))
    if scale > 1.0 + 1e-9:
        from scipy.ndimage import distance_transform_edt
        ys, xs = np.nonzero(region)
        rx = max((xs.max() - xs.min()) / 2.0, 0.5)
        ry = max((ys.max() - ys.min()) / 2.0, 0.5)
        pad_x = int(np.ceil((scale - 1.0) * rx)) + 1
        pad_y = int(np.ceil((scale - 1.0) * ry)) + 1
        step_x = span[0] / (n - 1)
        step_y = span[1] / (n - 1)
        padded = np.pad(region, ((pad_y, pad_y), (pad_x, pad_x)), constant_values=False)
        dist = distance_transform_edt(~padded, sampling=(1.0 / ry, 1.0 / rx))
        region = dist <= (scale - 1.0)
        low = np.array([low[0] - pad_x * step_x, low[1] - pad_y * step_y], dtype=float)
        span = np.array([span[0] + 2 * pad_x * step_x, span[1] + 2 * pad_y * step_y], dtype=float)
    return (region, low, span)


def inside_bounds(u,v,bounds):
    region, low, span = bounds
    h, w = region.shape
    uu = (u-low[0])/span[0]
    vv = (v-low[1])/span[1]
    finite = np.isfinite(uu) & np.isfinite(vv)
    x = np.rint(np.where(finite,uu,0).clip(0,1)*(w-1)).astype(np.intp)
    y = np.rint(np.where(finite,vv,0).clip(0,1)*(h-1)).astype(np.intp)
    return region[y,x] & finite & (uu >= 0) & (uu <= 1) & (vv >= 0) & (vv <= 1)


def validate_field(raw_u, raw_v, valid, excluded, bounds, options, find_alternates):
    u, v = raw_u.copy(), raw_v.copy()
    if bounds is not None:
        valid &= inside_bounds(u,v,bounds)
    if options['localMedian']:
        valid &= local_score(u,v,valid) <= options['medianThreshold']
    rejected = ~valid & ~excluded
    alternate_u, alternate_v = find_alternates(rejected)
    candidates = rejected & np.isfinite(alternate_u) & np.isfinite(alternate_v)
    if bounds is not None:
        candidates &= inside_bounds(alternate_u,alternate_v,bounds)
    if options['localMedian'] and valid.any() and candidates.any():
        base_u, base_v = inpaint(u,v,valid)
        mid_u, mid_v = median_filter(base_u), median_filter(base_v)
        scale_u, scale_v = median_filter(np.abs(base_u-mid_u))+.1, median_filter(np.abs(base_v-mid_v))+.1
        candidates &= np.hypot((alternate_u-mid_u)/scale_u,(alternate_v-mid_v)/scale_v) <= options['medianThreshold']
    u[candidates], v[candidates] = alternate_u[candidates], alternate_v[candidates]
    valid |= candidates
    status = np.where(excluded, 0, np.where(valid,1,2)).astype(np.uint8)
    derivative = None
    if options['interpolate'] and valid.any():
        derivative = inpaint(u,v,valid)
        u, v = derivative.copy()
        status[~valid & ~excluded] = 3
    invalid = (status == 0) | (status == 2)
    u[invalid] = v[invalid] = np.nan
    return u, v, status, derivative


def correlation_field(frames, options, roi, mask):
    first, second = [frame.astype(np.float32) for frame in frames]
    if first.shape != second.shape:
        raise ValueError('A、B 两张图的尺寸不同。')
    height, width = first.shape
    rect = roi['rect'] if roi and roi.get('rect') else []
    left, top, right, bottom = 0, 0, width, height
    if rect:
        x, y, w, h = rect
        left, top, right, bottom = x-1, y-1, x+w, y+h
    first, second = first[top:bottom,left:right], second[top:bottom,left:right]
    h, w = first.shape
    windows = options['windows']
    if min(h,w) < windows[0]:
        raise ValueError(f'首轮 FFT 窗口（{windows[0]} px）超出图像或 ROI 尺寸。')
    prediction = None
    for index, window in enumerate(windows):
        step = options['firstStep'] if index == 0 else window//2
        x, y = grid(w,window,step), grid(h,window,step)
        if len(x)*len(y) > 300_000:
            raise ValueError('试算网格过密。请降低首轮重叠率或缩小 ROI。')
        excluded = mask[np.ix_(y+top, x+left)] if mask is not None else np.zeros((len(y),len(x)), bool)
        deformed = warp(second, prediction) if prediction is not None else second
        last = index + 1 == len(windows)
        u, v, quality, alternate_u, alternate_v, deferred_peaks = correlate(
            first, deformed, x, y, window, excluded, index > 0, last)
        if prediction is not None:
            du, dv = prediction[:, y[:,None], x[None,:]]
            u += du
            v += dv
            if deferred_peaks is None:
                alternate_u += du
                alternate_v += dv
        measured = np.isfinite(u) & np.isfinite(v) & ~excluded
        if not last:
            clean = measured & (local_score(u, v, measured) <= 5)
            if clean.any():
                clean &= (np.abs(u-np.mean(u[clean])) <= max(8*np.std(u[clean]), .1)) & (
                    np.abs(v-np.mean(v[clean])) <= max(8*np.std(v[clean]), .1))
            smoothed = smooth(inpaint(u,v,clean), 4 if index + 2 < len(windows) else 1)
            prediction = dense_prediction(smoothed,x,y,w,h)

    checked_peaks = np.zeros_like(excluded)

    def find_alternates(rejected):
        if deferred_peaks is not None:
            pending = rejected & ~checked_peaks
            fill_alternates(deferred_peaks, pending, alternate_u, alternate_v)
            if prediction is not None:
                alternate_u[pending] += du[pending]
                alternate_v[pending] += dv[pending]
            checked_peaks[pending] = True
        return alternate_u, alternate_v

    # PIVlab adds the one-based ROI origin to the one-based local center.
    # Image sampling and mask lookup still use zero-based array indices.
    origin_x = rect[0] if rect else 0
    origin_y = rect[1] if rect else 0
    xx, yy = np.meshgrid(x + origin_x + 1, y + origin_y + 1)
    return CorrelationField(xx, yy, u, v, quality, excluded), find_alternates


def uses_velocity_validation(options):
    return options['velocityAuto'] or options['localMedian'] or options['interpolate']


def measured_vectors(raw):
    return np.isfinite(raw.u) & np.isfinite(raw.v) & ~raw.excluded


def correlation_velocity_bounds(raw, options):
    if not options['velocityAuto']:
        return None
    return velocity_bounds(raw.u, raw.v, measured_vectors(raw), options.get('velocityAutoScale', 1.0))


def validate_correlation(raw, options, bounds, find_alternates, *, image_validation=False):
    valid = measured_vectors(raw)
    if image_validation:
        valid &= raw.correlation >= options['correlationThreshold']
    u, v, status, derivative = validate_field(raw.u, raw.v, valid, raw.excluded, bounds, options, find_alternates)
    return VectorField(raw.x, raw.y, u, v, raw.u, raw.v, status, bounds is not None, raw.correlation, derivative)


def vector_field(frames, options, roi, mask, report=None):
    raw, find_alternates = correlation_field(frames, options, roi, mask)
    if report is not None:
        report('analysis')
    bounds = correlation_velocity_bounds(raw, options)
    velocity_stage = uses_velocity_validation(options)
    if velocity_stage or not options['correlation']:
        field = validate_correlation(raw, options, bounds, find_alternates)
        if velocity_stage and report is not None:
            report('velocityValidation')
    if options['correlation']:
        # Rerun the combined filters from the raw vectors, as in PIVlab's image validation.
        field = validate_correlation(raw, options, bounds, find_alternates, image_validation=True)
        if report is not None:
            report('imageValidation')
    return field


def write_trial(frame, roi, outlines, field):
    height, width = frame.shape
    rect = roi['rect'] if roi and roi.get('rect') else []
    values = np.stack((field.x,field.y,field.u,field.v,field.raw_u,field.raw_v,field.status), axis=-1).reshape(-1,7)
    rows = [[None if not np.isfinite(value) else value for value in row] for row in values.tolist()]
    payload = dict(width=width, height=height, roi=rect, masks=outlines, autoApplied=field.auto_applied, vectors=rows)
    Path('trial.json').write_text(json.dumps(payload, separators=(',',':'), allow_nan=False), encoding='utf-8')


def trial(frames, options, roi, use_mask):
    mask, outlines = native_mask(frames[0].shape) if use_mask else (None, [])
    field = vector_field(frames, options, roi, mask)
    write_trial(frames[0], roi, outlines, field)
