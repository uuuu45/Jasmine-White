"""Persist small configuration uploads; experiment folders stay on disk."""
import hashlib
from pathlib import Path
from src.core.paths import checked_path


def store_upload(value,extensions):
    from src.core.services import STORE
    from src.tecplot.task_store import atomic_copy
    source=Path(checked_path(value,'file',extensions))
    hasher=hashlib.sha256()
    with source.open('rb') as stream:
        for block in iter(lambda:stream.read(1024*1024),b''):hasher.update(block)
    digest=hasher.hexdigest()
    destination=STORE/'inputs'/digest/source.name
    if not destination.exists():atomic_copy(source,destination)
    return str(destination)
