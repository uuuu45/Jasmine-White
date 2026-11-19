"""Loopback server discovery and port selection; no Gradio import required."""
import json
import socket
from urllib.request import ProxyHandler, build_opener
from src import __version__

TITLE = f'pivlab工作站 v{__version__ if "." in __version__ else __version__ + ".0"}'
MARKER = 'CAVITY / EXPERIMENT WORKSTATION'


def is_workstation(port):
    if not 1 <= port <= 65535:
        return False
    try:
        # Loopback requests must not use the Windows system proxy.
        opener = build_opener(ProxyHandler({}))
        with opener.open(f'http://127.0.0.1:{port}/config', timeout=0.8) as response:
            config = json.loads(response.read(2_000_000))
        title=config.get('title','')
        return (title==TITLE or title=='Cavity · 实验工作站' or title.startswith(('pivlab工作站 v','Cavity · 实验工作站 v'))) and any(
            (component.get('props', {}).get('elem_id') == 'cavity-workstation'
             or MARKER in str(component.get('props', {}).get('value', '')))
            for component in config.get('components', [])
        )
    except (OSError, ValueError, TypeError, AttributeError):
        return False


def existing_server(preferred, record):
    candidates = [preferred]
    try:
        candidates.append(int(json.loads(record.read_text(encoding='utf-8'))['port']))
    except (OSError, ValueError, KeyError, TypeError):
        pass
    for port in dict.fromkeys(candidates):
        if is_workstation(port):
            return f'http://127.0.0.1:{port}'
    return None


def available_ports(preferred, count=100):
    if not 1 <= preferred <= 65535:
        raise ValueError('端口需在 1–65535 之间。')
    for port in range(preferred, min(65536, preferred + count)):
        with socket.socket() as sock:
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            try:
                sock.bind(('127.0.0.1', port))
            except OSError:
                continue
        yield port
