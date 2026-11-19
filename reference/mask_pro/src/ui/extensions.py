"""Optional extensions, read once when the workstation builds its UI."""
from pathlib import Path

from src.tecplot.task_store import atomic_json, read_json


class ExtensionStore:
    def __init__(self, store):
        self.path = Path(store) / 'extensions.json'

    def mask_pro_enabled(self):
        try:
            data = read_json(self.path)
        except (FileNotFoundError, ValueError):
            return False
        return isinstance(data, dict) and data.get('mask_pro') is True

    def set_mask_pro(self, enabled):
        atomic_json(self.path, {'mask_pro': enabled is True})
