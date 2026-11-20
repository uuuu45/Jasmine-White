"""Analyze a selected series and publish a MATLAB Level 5 result."""
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
import json
import os
import struct
import sys
import time

# The packaged scripts share a private job directory, including in spawned workers.
sys.path.insert(0, str(Path(__file__).resolve().parent))

import numpy as np
from numpy.lib.format import open_memmap
from PIL import Image

from jasmine_preview import background, bins, load_native_roi, process_frame
from jasmine_vector_trial import native_mask, vector_field, write_trial

FIELDS = {'u': '<f4', 'v': '<f4', 'u_raw': '<f4', 'v_raw': '<f4', 'status': 'u1'}
WORK = {}


def start_worker(request, roi):
    WORK.update(request)
    WORK['roi'] = roi
    groups = 2 if request['settings']['pairing'] == 'pairwise' else 1
    refs = [np.load(f'background-{i}.npy', mmap_mode='r') for i in range(groups)] if Path('background-0.npy').is_file() else [None]*groups
    WORK['backgrounds'] = refs * (2//groups)
    WORK['mask'] = None


def calculate(indices, sample=False):
    files, settings, roi = (WORK[key] for key in ('files', 'settings', 'roi'))
    stride = 2 if settings['pairing'] == 'pairwise' else 1
    previous = None
    previous_index = -1
    results = []
    for pair in indices:
        index = pair*stride
        try:
            first = previous if index == previous_index else process_frame(files[index], settings, WORK['backgrounds'][index%2], roi)[1]
            last = process_frame(files[index+1], settings, WORK['backgrounds'][(index+1)%2], roi)[1]
            if WORK['nativeGeometry'] and WORK['mask'] is None:
                WORK['mask'], WORK['outlines'] = native_mask(first.shape)
            field = vector_field([first,last], WORK['calculation'], roi, WORK['mask'])
            if sample:
                write_trial(first, roi, WORK.get('outlines', []), field)
                image = Image.fromarray(bins(first,256).astype(np.uint8))
                image.thumbnail((1800,1400), Image.Resampling.LANCZOS)
                image.save('overlay.png', compress_level=1)
        except Exception as exc:
            raise RuntimeError(f'图像对 {pair+1}：{exc}') from exc
        results.append((pair, field))
        previous, previous_index = last, index+1
    return results


def mat_variable(handle, name, value):
    if isinstance(value, str):
        matrix = np.frombuffer(value.encode('utf-16-le'), dtype='<u2').reshape(1,-1)
        kind, matlab_class = 4, 4
    else:
        matrix = np.asanyarray(value)
        kind, matlab_class = {'<f4':(7,7), '|u1':(2,9), '<u4':(6,13)}[matrix.dtype.str]
    if matrix.ndim == 1:
        matrix = matrix.reshape(-1,1)
    dimensions = struct.pack(f'<{matrix.ndim}i', *matrix.shape)
    label = name.encode('ascii')

    def length(size):
        return 8 + size + (-size)%8

    def element(tag, data):
        size = len(data)
        handle.write(struct.pack('<II', tag, size))
        handle.write(data)
        handle.write(b'\0' * ((-size)%8))

    size = length(8)+length(len(dimensions))+length(len(label))+length(matrix.nbytes)
    if size > 0x7fffffff:
        raise ValueError(f'MAT 变量 {name} 过大，请减少图像数量。')
    handle.write(struct.pack('<II',14,size))
    element(6, struct.pack('<II',matlab_class,0))
    element(5, dimensions)
    element(1, label)
    element(kind, memoryview(matrix.ravel(order='F')).cast('B'))


def write_results(fields):
    with Path('vectors.mat').open('wb') as handle:
        header = b'MATLAB 5.0 MAT-file, Platform: Jasmine White, Python PIV analysis'
        handle.write(header.ljust(116,b' ') + b'\0'*8 + b'\0\1IM')
        for name, field in fields.items():
            mat_variable(handle, name, field)
        handle.flush()
        os.fsync(handle.fileno())


def main():
    started = time.monotonic()
    request = json.loads(Path('request.json').read_text(encoding='utf-8'))
    files, settings = request['files'], request['settings']
    stride = 2 if settings['pairing'] == 'pairwise' else 1
    pair_count = (len(files)-2)//stride + 1

    def progress(phase, completed, total=pair_count):
        elapsed = round(time.monotonic()-started,1)
        print(json.dumps(dict(phase=phase,completed=completed,total=total,elapsedSeconds=elapsed)),flush=True)

    roi = load_native_roi() if request['nativeGeometry'] else request.get('roi')
    if settings['background'] != 'off':
        sources = request['backgroundFiles']
        sources = sources[:len(sources)//stride*stride]
        read = 0
        last = 0.0

        def frame_read():
            nonlocal read,last
            read += 1
            now = time.monotonic()
            if now-last >= .35 or read == len(sources):
                progress('background',read,len(sources))
                last = now

        refs = background(sources,settings['background'],stride,frame_read)
        for index, frame in enumerate(refs[:stride]):
            np.save(f'background-{index}.npy',frame)

    progress('analysis',0)
    start_worker(request,roi)
    first_result = calculate([0],sample=True)[0]
    x, y = [matrix.astype('<f4') for matrix in first_result[1][:2]]
    shape = (*x.shape,pair_count)
    if np.prod(shape,dtype=np.int64)*4 > 2_000_000_000:
        raise ValueError('图像数量与矢量网格过大，请分段分析。')
    maps = {name: open_memmap(f'{name}.npy',mode='w+',dtype=dtype,shape=shape,fortran_order=True)
            for name,dtype in FIELDS.items()}
    counts = np.zeros((pair_count,4),'<u4')
    auto = np.zeros(pair_count,'u1')

    def save(result):
        index,(gx,gy,u,v,raw_u,raw_v,status,applied) = result
        if not np.array_equal(gx,x) or not np.array_equal(gy,y):
            raise ValueError(f'图像对 {index+1} 的图像尺寸或网格已变化。')
        for name,matrix in zip(FIELDS,(u,v,raw_u,raw_v,status)):
            maps[name][:,:,index] = matrix
        counts[index] = np.bincount(status.ravel(),minlength=4)
        auto[index] = applied

    save(first_result)
    completed = 1
    progress('sample',completed)
    if pair_count > 1:
        chunks = [list(range(i,min(i+4,pair_count))) for i in range(1,pair_count,4)]
        workers = min(len(chunks),8,max(1,(os.cpu_count() or 2)//2))
        with ProcessPoolExecutor(max_workers=workers,initializer=start_worker,initargs=(request,roi)) as pool:
            futures = {pool.submit(calculate,indices) for indices in chunks}
            for future in as_completed(futures):
                futures.remove(future)
                for result in future.result():
                    save(result)
                    completed += 1
                progress('analysis',completed)

    if completed != pair_count or not np.all(counts.sum(axis=1)==x.size):
        raise RuntimeError('矢量结果不完整。')
    progress('export',completed)
    indices = np.arange(pair_count,dtype='<u4')*stride+1
    source_root = Path(request['sourceDirectory'])
    fields = dict(x=x,y=y,**maps,frame_pairs=np.column_stack((indices,indices+1)),pair_status_counts=counts,
                  status_labels_json=json.dumps(['mask excluded','valid','rejected','interpolated']),
                  velocity_auto_applied=auto, source_frame_names_json=json.dumps([Path(file).name for file in files],ensure_ascii=False),
                  source_frame_paths_json=json.dumps([str(Path(file).relative_to(source_root)) for file in files],ensure_ascii=False),
                  source_directory=str(source_root), preprocessing_json=json.dumps(settings),
                  calculation_json=json.dumps(request['calculation']),displacement_unit='px / image pair',
                  coordinate_origin='upper left, 1-based, y down')
    write_results(fields)
    Path('summary.json').write_text(json.dumps(dict(
        images=len(files),pairs=pair_count,counts=counts.sum(axis=0).tolist(),
        elapsedSeconds=round(time.monotonic()-started,1))),encoding='utf-8')


if __name__ == '__main__':
    main()
