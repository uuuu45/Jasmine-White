"""Analyze a selected series and stage its vector fields for Tecplot export."""
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from itertools import islice
from pathlib import Path
import hashlib
import json
import os
import struct
import sys
import time

# The packaged scripts share a private job directory, including in spawned workers.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import numpy as np
from PIL import Image

from jasmine_preview import (background_frames, bins, finish_background, load_native_roi,
                             process_frame, read_prepared)
from jasmine_vector_trial import (CorrelationField, correlation_field, correlation_velocity_bounds,
                                  native_mask, uses_velocity_validation, validate_correlation, write_trial)

CHECKPOINT = Path('batch-checkpoint.json')
GRID = Path('dat-grid.bin')
CHECKPOINT_VERSION = 4
WORK = {}


class PauseRequested(Exception):
    pass


def pause_requested():
    return Path('pause.request').is_file()


def start_worker(request, roi, stride):
    WORK.clear()
    WORK.update(request)
    WORK['roi'] = roi
    WORK['stride'] = stride
    use_background = request['settings']['background'] != 'off' and not request.get('prepared')
    refs = [np.load(f'background-{i}.npy', mmap_mode='r') for i in range(stride)] if use_background else [None]*stride
    WORK['backgrounds'] = refs
    WORK['mask'] = None
    WORK['previous_index'] = -1


def preprocessed_file(index):
    return Path(f'preprocessed-{index+1:08}.npy')


def fft_file(index):
    return Path(f'fft-{index+1:08}.npz')


def velocity_file(index):
    return Path(f'velocity-{index+1:08}.npz')


def result_file(index):
    return Path(f'result-{index+1:08}.npy')


def preprocessed_at(index):
    if prepared := WORK.get('prepared'):
        return read_prepared(prepared, index)
    return np.load(preprocessed_file(index), allow_pickle=False)


def preprocess_image(index):
    frame = process_frame(WORK['files'][index], WORK['settings'],
                          WORK['backgrounds'][index % WORK['stride']], WORK['roi'])[1]
    write_array(preprocessed_file(index), frame)


def image_mask(frame):
    if WORK['nativeGeometry'] and WORK['mask'] is None:
        WORK['mask'], WORK['outlines'] = native_mask(frame.shape)
    return WORK['mask']


def reference_grid():
    if 'grid' not in WORK:
        WORK['grid'] = read_grid()
    return WORK['grid']


def read_fft(index):
    x, y = reference_grid()
    with np.load(fft_file(index), allow_pickle=False) as state:
        raw = CorrelationField(x, y, state['u'], state['v'], state['correlation'], state['excluded'])
        alternates = state['alternate_u'], state['alternate_v']
    return raw, lambda _: alternates


def calculate_fft(index):
    if fft_file(index).is_file():
        # A prior attempt can already have durable FFT results but no final DAT.
        raw, find_alternates = read_fft(index)
    else:
        first_index = index*WORK['stride']
        first = WORK['previous_frame'] if first_index == WORK['previous_index'] else preprocessed_at(first_index)
        second = preprocessed_at(first_index+1)
        WORK['previous_index'], WORK['previous_frame'] = first_index+1, second
        raw, find_alternates = correlation_field([first,second], WORK['calculation'], WORK['roi'], image_mask(first))
        if index == 0 and not GRID.is_file():
            write_grid(raw.x, raw.y)
        x, y = reference_grid()
        if not np.array_equal(raw.x,x) or not np.array_equal(raw.y,y):
            raise ValueError('图像尺寸或矢量网格已变化。')
        # Keep the compact alternate vectors, without retaining the FFT correlation planes.
        alternate_u, alternate_v = find_alternates(~raw.excluded)
        write_arrays(fft_file(index), u=raw.u, v=raw.v, correlation=raw.correlation,
                     excluded=raw.excluded, alternate_u=alternate_u, alternate_v=alternate_v)
    options = WORK['calculation']
    if not uses_velocity_validation(options) and not options['correlation']:
        field = validate_correlation(raw, options, None, find_alternates)
        save_result(index, field)


def calculate_velocity(index):
    options = WORK['calculation']
    raw, find_alternates = read_fft(index)
    bounds = correlation_velocity_bounds(raw, options)
    field = validate_correlation(raw, options, bounds, find_alternates)
    if options['correlation']:
        region, low, span = bounds if bounds is not None else (np.empty(0, bool), np.empty(0), np.empty(0))
        write_arrays(velocity_file(index), u=field.u, v=field.v, status=field.status,
                     region=region, low=low, span=span)
    else:
        save_result(index, field)


def calculate_image(index):
    options = WORK['calculation']
    raw, find_alternates = read_fft(index)
    bounds = None
    if options['velocityAuto']:
        with np.load(velocity_file(index), allow_pickle=False) as state:
            region = state['region']
            if region.size:
                bounds = region, state['low'], state['span']
    field = validate_correlation(raw, options, bounds, find_alternates, image_validation=True)
    save_result(index, field)


STAGE_WORK = {
    'preprocess': preprocess_image,
    'analysis': calculate_fft,
    'velocityValidation': calculate_velocity,
    'imageValidation': calculate_image,
}


def calculate_chunk(phase, indices):
    operation = STAGE_WORK[phase]
    complete = 0
    for index in indices:
        if pause_requested():
            break
        try:
            operation(index)
        except Exception as exc:
            label = '图像' if phase == 'preprocess' else '图像对'
            raise RuntimeError(f'{label} {index+1}：{exc}') from exc
        complete += 1
    return complete


def atomic_write(path, write):
    path = Path(path)
    temporary = path.with_name(path.name + '.tmp')
    with temporary.open('wb') as handle:
        write(handle)
        handle.flush()
        os.fsync(handle.fileno())
    temporary.replace(path)


def write_json(path, value):
    atomic_write(path, lambda handle: handle.write(json.dumps(value).encode('utf-8')))


def write_array(path, array):
    atomic_write(path, lambda handle: np.save(handle, array, allow_pickle=False))


def write_arrays(path, **arrays):
    atomic_write(path, lambda handle: np.savez(handle, **arrays))


def input_signature(request, sources):
    files = [*request['files'], *sources]
    if prepared := request.get('prepared'):
        files.extend(str(Path(prepared) / f'{index+1:08}.pixels') for index in range(len(request['files'])))
    metadata = {}
    for name in dict.fromkeys(files):
        info = Path(name).stat()
        metadata[name] = (info.st_size, info.st_mtime_ns)
    signature = dict(metadata=metadata, **{
        key: request.get(key) for key in ('files', 'settings', 'sourceDirectory', 'prepared',
                                         'roi', 'nativeGeometry', 'calculation')
    }, backgroundFiles=sources)
    if request['nativeGeometry']:
        signature['geometry'] = hashlib.sha256(Path('roi_mask.mat').read_bytes()).hexdigest()
    payload = json.dumps(signature, sort_keys=True, ensure_ascii=False).encode('utf-8')
    return hashlib.sha256(payload).hexdigest()


def prepare_background(sources, mode, groups, progress):
    if not sources:
        progress('background', 0, 0, skipped=True)
        return

    checkpoint = Path('background-progress.npz')
    frames_per_group = len(sources)//groups
    finished = [Path(f'background-{index}.npy').is_file() for index in range(groups)]
    saved_group, saved_count = None, 0
    if checkpoint.is_file():
        with np.load(checkpoint, allow_pickle=False) as state:
            saved_group, saved_count = int(state['group']), int(state['count'])
            if not 0 <= saved_group < groups or not 0 < saved_count <= frames_per_group:
                raise ValueError('背景检查点无效。')
    completed = sum(finished)*frames_per_group
    if completed == len(sources):
        progress('background', completed, completed)
        checkpoint.unlink(missing_ok=True)
        return
    retained = saved_count if saved_group is not None and not finished[saved_group] else 0
    progress('background', min(completed+retained, len(sources)-1), len(sources))
    last_report = last_save = time.monotonic()

    for group, done in enumerate(finished):
        if done:
            continue
        if pause_requested():
            raise PauseRequested
        start, dtype, acc = 0, None, None
        if group == saved_group:
            with np.load(checkpoint, allow_pickle=False) as state:
                start, dtype, acc = saved_count, np.dtype(str(state['dtype'])), state['accumulator']
        group_files = sources[group::groups]
        for count, dtype, acc in background_frames(group_files, mode, start, dtype, acc):
            now = time.monotonic()
            pausing = pause_requested()
            if pausing or now-last_save >= 30:
                atomic_write(checkpoint, lambda handle: np.savez(
                    handle, group=group, count=count, dtype=dtype.str, accumulator=acc))
                last_save = now
            if pausing or now-last_report >= .25 or count == frames_per_group:
                progress('background', min(completed+count, len(sources)-1), len(sources))
                last_report = now
            if pausing:
                raise PauseRequested
        write_array(f'background-{group}.npy', finish_background(acc, dtype, mode, frames_per_group))
        completed += frames_per_group
    checkpoint.unlink(missing_ok=True)
    progress('background', completed, len(sources))


def write_dat_arrays(handle, *arrays):
    for array in arrays:
        matrix = np.ascontiguousarray(array, dtype='<f4')
        handle.write(memoryview(matrix).cast('B'))


def write_grid(x, y):
    rows, columns = x.shape

    def write(handle):
        handle.write(struct.pack('<II', columns, rows))
        write_dat_arrays(handle, x, y)

    atomic_write(GRID, write)


def read_grid():
    with GRID.open('rb') as handle:
        header = handle.read(8)
        if len(header) == 8:
            columns, rows = struct.unpack('<II', header)
            points = rows*columns
            if 0 < points <= 300_000 and GRID.stat().st_size == 8+8*points:
                return np.fromfile(handle, dtype='<f4').reshape(2, rows, columns)
    raise ValueError('矢量网格检查点无效。')


def save_result(index, field):
    uncertainty = np.zeros_like(field.u, dtype='<f4')
    atomic_write(f'dat-{index+1:08}.bin',
                 lambda handle: write_dat_arrays(handle, field.u, field.v, field.correlation, uncertainty))
    if WORK.get('datFormat') != 'compact5' and field.derivative is not None:
        atomic_write(f'derivative-{index+1:08}.bin',
                     lambda handle: write_dat_arrays(handle, *field.derivative))
    if index == 0:
        first = preprocessed_at(0)
        image_mask(first)
        write_trial(first, WORK['roi'], WORK.get('outlines', []), field)
        image = Image.fromarray(bins(first,256).astype(np.uint8))
        image.thumbnail((1800,1400), Image.Resampling.LANCZOS)
        atomic_write('overlay.png', lambda handle: image.save(handle, format='PNG', compress_level=1))
    # The count file marks a pair complete only after its corresponding DAT is durable.
    write_array(result_file(index), np.bincount(field.status.ravel(), minlength=4))


def run_stage(pool, workers, phase, total, checkpoint_file, progress, *, sample=False):
    remaining = [index for index in range(total) if not checkpoint_file(index).is_file()]
    completed = total-len(remaining)
    progress(phase, completed, total)

    def report_sample():
        nonlocal sample
        if sample and result_file(0).is_file():
            progress('sample', 1)
            sample = False

    report_sample()
    if phase == 'analysis' and remaining and remaining[0] == 0:
        # Establish the shared grid before parallel FFT jobs check it.
        first = calculate_chunk(phase, remaining[:1])
        completed += first
        remaining = remaining[first:]
        if first:
            progress(phase, completed, total)
            report_sample()

    indices = iter(remaining)
    pending = set()
    reported = completed
    last_report = time.monotonic()
    while True:
        while len(pending) < workers and not pause_requested():
            chunk = list(islice(indices, 4))
            if not chunk:
                break
            pending.add(pool.submit(calculate_chunk, phase, chunk))
        if not pending:
            break
        ready, pending = wait(pending, timeout=.1, return_when=FIRST_COMPLETED)
        newly_complete = sum(future.result() for future in ready)
        if newly_complete:
            completed += newly_complete
            now = time.monotonic()
            if completed == total or now-last_report >= .2:
                progress(phase, completed, total)
                reported, last_report = completed, now
        report_sample()

    if reported != completed:
        progress(phase, completed, total)
    if pause_requested():
        raise PauseRequested
    if completed != total:
        raise RuntimeError(f'{phase} 阶段的结果不完整。')


def main():
    started = time.monotonic()
    request = json.loads(Path('request.json').read_text(encoding='utf-8'))
    files, settings = request['files'], request['settings']
    stride = 2 if settings['pairing'] == 'pairwise' else 1
    pair_count = (len(files)-2)//stride + 1
    prepared = request.get('prepared')
    sources = request.get('backgroundFiles', []) if settings['background'] != 'off' else []
    sources = sources[:len(sources)//stride*stride]
    if pair_count <= 0 or (settings['background'] != 'off' and not prepared and not sources):
        raise ValueError('图像序列不完整。')
    signature = input_signature(request, sources)
    if CHECKPOINT.is_file():
        checkpoint = json.loads(CHECKPOINT.read_text(encoding='utf-8'))
        if checkpoint.get('version') != CHECKPOINT_VERSION or checkpoint.get('signature') != signature:
            raise ValueError('图像序列、预处理、矢量计算参数或 ROI / Mask 已变化，无法继续此分析。')
    else:
        if Path('pairs-complete.npy').is_file() or GRID.is_file():
            raise ValueError('缺少图像对检查点的输入签名。')
        checkpoint = dict(version=CHECKPOINT_VERSION, signature=signature, elapsedSeconds=0)
        write_json(CHECKPOINT, checkpoint)

    elapsed_before = checkpoint['elapsedSeconds']

    def elapsed():
        return round(elapsed_before+time.monotonic()-started,1)

    def progress(phase, completed, total=pair_count, skipped=False):
        event = dict(phase=phase,completed=completed,total=total,elapsedSeconds=elapsed())
        if skipped:
            event['skipped'] = True
        print(json.dumps(event),flush=True)

    Path('summary.json').unlink(missing_ok=True)
    try:
        analyze(request, sources, stride, pair_count, progress, elapsed)
    except PauseRequested:
        checkpoint['elapsedSeconds'] = elapsed()
        write_json(CHECKPOINT, checkpoint)
        completed = sum(result_file(index).is_file() for index in range(pair_count))
        write_json('paused.json', dict(completed=completed, total=pair_count))


def analyze(request, sources, stride, pair_count, progress, elapsed):
    files, settings, options = (request[key] for key in ('files', 'settings', 'calculation'))
    prepared = request.get('prepared')
    if not prepared:
        prepare_background(sources,settings['background'],stride,progress)

    if pause_requested():
        raise PauseRequested
    roi = load_native_roi() if request['nativeGeometry'] else request.get('roi')
    start_worker(request,roi,stride)
    velocity = uses_velocity_validation(options)
    image = options['correlation']
    validation = velocity or image
    workers = min((len(files)+3)//4, 8, max(1,(os.cpu_count() or 2)//2))
    with ProcessPoolExecutor(max_workers=workers, initializer=start_worker, initargs=(request,roi,stride)) as pool:
        if not prepared:
            run_stage(pool, workers, 'preprocess', len(files), preprocessed_file, progress)
        run_stage(pool, workers, 'analysis', pair_count, fft_file if validation else result_file,
                  progress, sample=not validation)
        if velocity:
            run_stage(pool, workers, 'velocityValidation', pair_count, velocity_file if image else result_file,
                      progress, sample=not image)
        else:
            progress('velocityValidation', 0, skipped=True)
        if image:
            run_stage(pool, workers, 'imageValidation', pair_count, result_file, progress, sample=True)
        else:
            progress('imageValidation', 0, skipped=True)

    if pause_requested():
        raise PauseRequested
    x, _ = reference_grid()
    status_counts = np.zeros(4, np.uint64)
    for index in range(pair_count):
        counts = np.load(result_file(index), allow_pickle=False)
        if counts.shape != (4,) or counts.sum() != x.size:
            raise RuntimeError('矢量结果不完整。')
        status_counts += counts.astype(np.uint64)
    if pause_requested():
        raise PauseRequested
    write_json('summary.json', dict(
        images=len(files),pairs=pair_count,counts=status_counts.tolist(),
        elapsedSeconds=elapsed()))


if __name__ == '__main__':
    main()
