"""Headless Mask Pro geometry and export for the in-page editor."""
from base64 import b64encode
from dataclasses import asdict
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image

from piv_mask.core import Polygon, Project, rasterize, validate_project
from piv_mask.geometry import ensure_fixed_unchanged, make_edges_collinear, make_edges_parallel, offset_edge
from piv_mask.project import export_pivlab_mat, load_project, save_project


def apply_geometry(project, case):
    editable = case / 'piv_mask_project.json'
    native = case / 'roi_mask.mat'
    with TemporaryDirectory(prefix='.jasmine-mask-', dir=case) as directory:
        stage = Path(directory)
        pending = stage / native.name
        export_pivlab_mat(project, pending)
        previous = stage / editable.name
        if editable.exists():
            shutil.copy2(editable, previous)
        save_project(project, editable)
        try:
            os.utime(pending, None)
            os.replace(pending, native)
        except OSError:
            if previous.exists():
                os.replace(previous, editable)
            else:
                editable.unlink(missing_ok=True)
            raise


def geometry(project):
    return {'roi': project.roi, 'polygons': [asdict(polygon) for polygon in project.polygons]}


def execute(request):
    action = request['action']
    source = Path(request['image'])
    shared = Path(request['shared'])
    shared_native = shared / 'roi_mask.mat'
    shared_editable = shared / 'piv_mask_project.json'
    using_shared = shared_native.is_file()
    folder = shared if using_shared else Path(request['case'])
    editable = folder / 'piv_mask_project.json'
    native = folder / 'roi_mask.mat'
    with Image.open(source) as image:
        width, height = image.size
    if editable.is_file():
        project = load_project(editable)
        if (project.width, project.height) != (width, height) and not (action == 'load' and using_shared):
            raise ValueError('工程尺寸与工况原图不同。')
        project.image_path = str(source)
    else:
        project = Project(width, height, str(source))
        legacy = request.get('legacy')
        if legacy and legacy['rect'] and legacy['imageSize'] == [height, width]:
            x, y, w, h = legacy['rect']
            project.roi = (x - 1, y - 1, x + w - 1, y + h - 1)
    if action == 'load':
        applied = native.is_file() and editable.is_file() and native.stat().st_mtime_ns >= editable.stat().st_mtime_ns
        return {'geometry': geometry(project), 'saved': editable.is_file(), 'applied': applied,
                'orphanMat': native.is_file() and not editable.is_file(),
                'shared': using_shared, 'size': [project.width, project.height]}
    data = request['data']
    project.roi = tuple(data['geometry']['roi']) if data['geometry']['roi'] is not None else None
    project.polygons = [Polygon(p['kind'], [tuple(point) for point in p['points']], p['fixed_vertices'])
                        for p in data['geometry']['polygons']]
    validate_project(project)
    if action == 'offset':
        index, edge = data['selection'][0]
        project, _ = offset_edge(project, index, edge, *data['delta'], validate=True)
    if action in ('parallel', 'collinear'):
        fn = make_edges_parallel if action == 'parallel' else make_edges_collinear
        project = fn(project, *map(tuple, data['selection']))
    if action == 'align':
        from copy import deepcopy
        before = deepcopy(project)
        selection = data['selection']
        axis = data['axis']
        fixed = next(((i,j) for i,j in selection if j in project.polygons[i].fixed_vertices), selection[0])
        target = project.polygons[fixed[0]].points[fixed[1]][axis]
        for i,j in selection:
            point = list(project.polygons[i].points[j])
            point[axis] = target
            project.polygons[i].points[j] = tuple(point)
        ensure_fixed_unchanged(before, project)
        validate_project(project)
    if action == 'review':
        pixels = rasterize(project)
        if project.roi is not None:
            x,y,r,b = project.roi
            review = np.full_like(pixels, 127)
            review[y:b+1,x:r+1] = pixels[y:b+1,x:r+1]
            pixels = review
        preview = Image.fromarray(pixels)
        preview.thumbnail((1600, 1200), Image.Resampling.NEAREST)
        buffer = BytesIO()
        preview.save(buffer, format='PNG')
        return {'url': 'data:image/png;base64,' + b64encode(buffer.getvalue()).decode('ascii')}
    if action == 'apply':
        if using_shared and not shared_editable.is_file() and not data.get('replaceExisting'):
            raise ValueError('已有实验共享 ROI / Mask。请确认替换后再应用。')
        apply_geometry(project, shared)
        using_shared = True
    elif action == 'save':
        save_project(project, editable)
    return {'geometry': geometry(project), 'shared': using_shared}


try:
    request = json.loads(Path('request.json').read_text(encoding='utf-8'))
    print(json.dumps(execute(request), ensure_ascii=False, allow_nan=False))
except (OSError, ValueError, TypeError, KeyError, IndexError) as error:
    raise SystemExit(str(error))
