"""Build instantaneous velocity arrow zones at advected positions."""
import math
import re
from pathlib import Path

import numpy as np

from src.tecplot.particles import Flow, advance
from src.tecplot.task_store import atomic_write
from src.tecplot.vector_overlay import vector_commands


def settings(options, unit_mode):
    pixel = unit_mode == 'pixel'
    key = 'frame_step' if pixel else 'frame_dt_seconds'
    value = options.get(key, 1 if pixel else None)
    dt = float(value) if value is not None and not isinstance(value, bool) else 0
    if not math.isfinite(dt) or dt <= 0:
        raise ValueError('移动速度矢量需要正的帧间隔。像素模式填写采集帧数，物理模式填写秒。')
    skip = options.get('skip', 8)
    style = dict(enabled=True, skip=skip, length_mode='relative',
                 scale=float(options.get('scale', 170 if pixel else .05)),
                 reference=float(options.get('reference', .2 if pixel else 100)),
                 line_thickness=float(options.get('line_thickness', .16)))
    vector_commands(style, unit_mode)
    return dict(dt=dt, style=style)


def commands(recipe, unit_mode):
    result = vector_commands(dict(recipe['style'], skip=1), unit_mode)
    return result + [
        '$!FIELDMAP [1] VECTOR {SHOW=NO}',
        '$!FIELDMAP [2] CONTOUR {SHOW=NO} MESH {SHOW=NO} SHADE {SHOW=NO} EDGELAYER {SHOW=NO} SCATTER {SHOW=NO}',
    ]


def prepare(files, session, unit_mode, recipe, folder, stopped, progress):
    from src.tecplot.mean_products import read_frame

    def read(source):
        names, shape, data, _ = read_frame(source, session, unit_mode)
        return names, Flow(names, shape, data)

    if stopped():
        return None
    names, flow = read(files[0])
    skip = recipe['style']['skip']
    x = (flow.x[:-1] + flow.x[1:]) / 2
    y = (flow.y[:-1] + flow.y[1:]) / 2
    xx, yy = np.meshgrid(x[min(skip // 2, len(x) - 1)::skip],
                         y[min(skip // 2, len(y) - 1)::skip])
    candidates = np.column_stack((xx.ravel(), yy.ravel()))
    _, valid = flow.sample(candidates)
    points = candidates[valid]
    if not len(points):
        raise ValueError('移动速度矢量没有有效的初始箭尾，请减小抽稀间隔或检查掩膜。')
    survives = np.ones(len(points), dtype=bool)
    history = [(points, flow.sample(points)[0])]
    previous_image = None
    for index, source in enumerate(files):
        if stopped():
            return None
        # A known discontinuity invalidates the default one-camera-frame step.
        if unit_mode == 'pixel' and recipe['dt'] == 1:
            with source.open(encoding='utf-8-sig') as stream:
                header = ''.join(line for _, line in zip(range(3), stream))
            pair = re.search(r'A: (.*?) & B: (.*?), conversion factor', header)
            if pair and previous_image is not None and pair[1] != previous_image:
                raise ValueError(f'{source.name} 的图像对不连续，请检查选帧和移动矢量帧间隔。')
            previous_image = pair[2] if pair else None
        if index:
            next_names, next_flow = read(source)
            if next_names != names:
                raise ValueError(f'{source.name} 的变量顺序与首帧不同。')
            points, alive = advance(points, flow, next_flow, recipe['dt'], substeps=4)
            survives &= alive
            flow = next_flow
            history.append((points, flow.sample(points)[0]))
        if (index + 1) % 10 == 0 or index + 1 == len(files):
            progress(dict(event='moving_vectors_preparing', label='计算移动速度矢量',
                          prepared=index + 1, batch_size=len(files)))

    count = int(survives.sum())
    if not count:
        raise ValueError('整段序列没有连续有效的移动箭尾，请检查帧间隔、掩膜和抽稀间隔。')
    columns = [names.index(name) for name in ('x', 'y', 'u', 'v')]
    variables = ', '.join(f'"{name}"' for name in names)
    tracks = {}
    for index, (source, (positions, velocities)) in enumerate(zip(files, history)):
        if stopped():
            return None
        path = Path(folder) / f'{index:06d}.dat'
        values = np.zeros((count, len(names)))
        values[:, columns] = np.column_stack((positions[survives], velocities[survives]))

        def write(stream):
            stream.write(f'VARIABLES = {variables}\n')
            stream.write(f'ZONE T="Advected velocity arrows", I={count}, J=1, K=1, F=POINT\n')
            np.savetxt(stream, values, fmt='%.12g')

        atomic_write(path, write)
        tracks[source.name] = path
    return tracks
