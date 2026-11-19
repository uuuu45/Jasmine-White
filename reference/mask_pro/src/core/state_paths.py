"""Repair internal state references after moving the workstation directory."""
import json
from pathlib import Path

from src.tecplot.task_store import atomic_json


def relocate_saved_paths(store):
    store = Path(store).resolve()
    roots = set()
    for record in (store / 'jobs').glob('*/workstation_task.json'):
        try:
            folder = Path(json.loads(record.read_text(encoding='utf-8'))['folder'])
        except (OSError, ValueError, KeyError, TypeError):
            continue
        old = folder.parent.parent
        if (folder.parent.name == 'jobs' and folder.name == record.parent.name
                and old != store and not old.exists()):
            roots.add(old)
    if not roots:
        return 0

    def relocate(value):
        if isinstance(value, dict):
            return {k: relocate(v) for k, v in value.items()}
        if isinstance(value, list):
            return [relocate(v) for v in value]
        if isinstance(value, str):
            path = Path(value)
            for old in roots:
                if path.is_relative_to(old):
                    return str(store / path.relative_to(old))
        return value

    changed = 0
    for record in store.rglob('*.json'):
        try:
            data = json.loads(record.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        updated = relocate(data)
        if updated != data:
            atomic_json(record, updated)
            changed += 1
    return changed
