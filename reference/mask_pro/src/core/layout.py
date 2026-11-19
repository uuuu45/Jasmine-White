"""One directory contract shared by the workstation and its adapters."""
import json
from pathlib import Path

LAYOUT_FILE = Path(__file__).resolve().parents[1] / 'config' / 'directory_layout.json'
LAYOUT = json.loads(LAYOUT_FILE.read_text(encoding='utf-8'))
RAW, PIVLAB, TECPLOT, RESULTS = (LAYOUT[k]['name'] for k in ('raw','pivlab','tecplot','results'))
CASE_DIRECTORIES = (RAW, PIVLAB, TECPLOT, RESULTS)
VIDEO_OUTPUT = '01_raw_videos'  # Shared at the date root, not inside each case.
EXPERIMENT_CONFIG = '00_config'


def stage_path(case, stage):
    """Reuse an existing legacy path so saved session/checkpoint paths stay valid."""
    case = Path(case)
    entry = LAYOUT[stage]
    matches = [case/name for name in [entry['name'], *entry['aliases']] if (case/name).exists()]
    if len(matches) > 1:
        raise ValueError(f'{case.name} 同时存在同一阶段的新旧目录，请先确认数据归属：' + ', '.join(p.name for p in matches))
    return matches[0] if matches else case/entry['name']


def normalized_tec(config):
    result = dict(config)
    for key, stage in [('input_folder','tecplot'),('output_folder','results')]:
        entry = LAYOUT[stage]
        if result.get(key,entry['name']) not in [entry['name'],*entry['aliases']]:
            raise ValueError(f'{key} 统一使用 {entry["name"]}；阶段目录由工作站管理。')
        result[key] = entry['name']
    return result


def migrate_single_template(config):
    """Translate old single-template settings when creating a new render task."""
    products = ('speed', 'u', 'v', 'vorticity')

    def migrate(options):
        template = options.get('template', '')
        templates = options.get('instant_templates', {})
        product = next((key for key in products if template and templates.get(key) == template), None)
        if product is None:
            product = next((key for key in (options.get('instant_modes') or []) if key in products), 'speed')
        return dict(export_mode='instant_four', instant_modes=[product],
                    instant_templates={**templates, **({product: template} if template else {})})

    result = dict(config)
    cases = {}
    for name, overrides in config.get('cases', {}).items():
        effective = config | overrides
        if effective.get('export_mode', 'instantaneous') == 'instantaneous' and (
                'export_mode' in overrides or 'template' in overrides):
            overrides = overrides | migrate(effective)
        cases[name] = overrides
    if config.get('export_mode', 'instantaneous') == 'instantaneous':
        result.update(migrate(config))
    if 'cases' in config:
        result['cases'] = cases
    return result
