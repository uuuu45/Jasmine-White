"""Shallow, human-readable image delivery; rendering state stays private to its jobs."""
import json
import os
from pathlib import Path

from src.tecplot.task_store import atomic_copy, atomic_json


MODES = {'mean_speed': '01_速度流线', 'mean_u': '02_U速度',
         'mean_v': '03_V速度', 'mean_vorticity': '04_涡量', 'mean_four': '00_四图组合'}


def iter_result_pngs(results):
    """Yield published PNGs and legacy outputs without their render copies."""
    results = Path(results).absolute()
    render_copies = set()
    for record in results.glob('时均*/设置与来源.json'):
        try:
            manifest = json.loads(record.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        if not isinstance(manifest, dict) or not isinstance(manifest.get('images'), list):
            continue
        for image in manifest['images']:
            if isinstance(image, dict) and isinstance(image.get('source'), str):
                render_copies.add(Path(image['source']).absolute())

    for folder, subdirs, filenames in os.walk(results):
        folder = Path(folder)
        subdirs[:] = [name for name in subdirs if not name.startswith('.')]
        if folder.parent == results and (folder.name == 'mean' or folder.name.startswith('mean_first_')):
            # Working panels for combined figures live under mean/data/render.
            if 'data' in subdirs:
                subdirs.remove('data')
        for filename in filenames:
            path = folder / filename
            if path.suffix.lower() == '.png' and path not in render_copies and path.is_file():
                yield path


def publish_mean_images(base, output, recipe):
    """Publish every available panel directly inside one settings directory."""
    from src.tecplot.figure_output import readable_output
    from src.tecplot.tecplot_queue import digest
    base, output = Path(base), Path(output)
    layout = {'independent': '独立图', 'combined': '组合图', 'both': '独立+组合'}[recipe['layout']]
    sizes = '+'.join(str(width) for _, width in recipe['qualities'])
    scope = '时均' if base.name == 'mean' else '时均_' + base.name.removeprefix('mean_')
    destination = readable_output(base.parent, recipe, f'{scope}_{layout}_{sizes}px')
    images = []
    for quality, width in recipe['qualities']:
        for source in sorted((output / quality).rglob('*.png')):
            if source.stem not in MODES:
                continue
            label = '高清' if quality == 'png_high' else '普通'
            target = destination / f'{MODES[source.stem]}_{label}{width}px.png'
            if not target.is_file() or digest(source) != digest(target):
                atomic_copy(source, target)
            images.append(dict(file=target.name, source=str(source), sha256=digest(target)))
    atomic_json(destination / '设置与来源.json', dict(recipe=recipe, source=str(output), images=images))
    return destination


def migrate(root):
    """Add browse directories for existing completed figure manifests, without moving sources."""
    results = []
    for manifest in sorted(Path(root).rglob('figure_manifest.json')):
        if manifest.parent.parent.name != 'figures':
            continue
        report = json.loads(manifest.read_text(encoding='utf-8'))
        if report.get('status') != 'complete':
            continue
        destination = publish_mean_images(manifest.parent.parent.parent, manifest.parent, report['recipe'])
        results.append(str(destination))
    return results


if __name__ == '__main__':
    import sys
    print(json.dumps(migrate(sys.argv[1]), ensure_ascii=False, indent=2))
