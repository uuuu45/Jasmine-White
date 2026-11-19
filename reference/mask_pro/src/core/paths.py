"""Path text normalization and WebUI path validation."""
import os
from pathlib import Path
import re
from urllib.parse import unquote, urlparse


def normalize_path(value):
    value = str(value or '').strip()
    if len(value) >= 2 and (value[0],value[-1]) in [('"','"'),("'","'"),('{','}')]:
        value = value[1:-1].strip()
    if value.lower().startswith('file:'):
        uri = urlparse(value)
        value = unquote(uri.path)
        if uri.netloc and uri.netloc.lower() != 'localhost':
            value = '//' + uri.netloc + value
        elif re.match(r'^/[a-zA-Z]:/',value):
            value = value[1:]
    if '\n' in value or '\r' in value:
        raise ValueError('每个路径框只接受一个文件或文件夹。')
    return os.path.expandvars(os.path.expanduser(value))


def checked_path(value, kind, extensions=(), base=''):
    text = normalize_path(value)
    if not text:
        raise ValueError('请选择或拖入一个路径。')
    path = Path(text)
    if not path.is_absolute():
        path = Path(normalize_path(base) or Path.cwd())/path
    path = path.resolve()
    if kind == 'directory' and not path.is_dir():
        raise ValueError('请选择文件夹。')
    if kind == 'file' and not path.is_file():
        raise ValueError('请选择文件。')
    if kind == 'file' and extensions and path.suffix.lower() not in extensions:
        raise ValueError('支持的文件类型：'+', '.join(extensions))
    return str(path)
