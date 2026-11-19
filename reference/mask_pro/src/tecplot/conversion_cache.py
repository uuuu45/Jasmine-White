"""Bounded per-case temporary cache; never changes source DAT files."""
from pathlib import Path
import shutil
import threading


class ConversionCache:
    def __init__(self, folder, session, convert, budget=1024**3):
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)
        self.session = session
        self.convert = convert
        self.budget = budget
        self.used = 0
        self.entries = {}
        self.metadata = {}
        self.hits = 0
        self.lock = threading.RLock()

    def prepare(self, source, destination, session):
        with self.lock:
            return self._prepare(source,destination,session)

    def _prepare(self, source, destination, session):
        stat = source.stat()
        key = (str(source.resolve()), stat.st_size, stat.st_mtime_ns)
        # Cache lifetime is one case run, with a single immutable calibration.
        if session != self.session:
            return self.convert(source, destination, session)
        if key in self.entries:
            cached, metadata = self.entries[key]
            shutil.copyfile(cached, destination)
            self.hits += 1
            return metadata
        if key in self.metadata and self.metadata[key].get('passthrough'):
            shutil.copyfile(source,destination)
            self.hits+=1
            return self.metadata[key]
        metadata = self.convert(source, destination, session)
        self.metadata[key]=metadata
        size = destination.stat().st_size
        if self.used + size <= self.budget and shutil.disk_usage(self.folder).free > size + 1024**3:
            cached = self.folder / f'{len(self.entries)}.dat'
            shutil.copyfile(destination, cached)
            self.entries[key] = (cached, metadata)
            self.used += size
        return metadata
