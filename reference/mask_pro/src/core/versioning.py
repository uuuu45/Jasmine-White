"""Stable UI release numbers derived from source commits, without personal metadata."""
from pathlib import Path
import re
import subprocess
from importlib.metadata import version,PackageNotFoundError

BASE_VERSION=(2,1)
BASE_COMMIT='48d99729dda3200414ac472fb4b12f542239b483'


def from_messages(messages):
    major,minor=BASE_VERSION
    for message in messages:
        subject=message.splitlines()[0] if message.splitlines() else ''
        if re.match(r'^[\w-]+(?:\([^)]*\))?!:',subject) or re.search(r'(?m)^BREAKING[ -]CHANGE:',message):
            major+=1;minor=0
        else:minor+=1
    return str(major) if minor==0 else f'{major}.{minor}'


def current_version():
    root=Path(__file__).resolve().parents[1]
    try:
        output=subprocess.check_output(['git','log','--reverse','--format=%B%x00',BASE_COMMIT+'..HEAD','--','cavity_workstation','src','pyproject.toml'],cwd=root,stderr=subprocess.DEVNULL,timeout=3)
        return from_messages([s.strip() for s in output.decode('utf-8').split('\0') if s.strip()])
    except (OSError,subprocess.SubprocessError,UnicodeError):
        pkginfo=root/'PKG-INFO'
        if pkginfo.is_file():
            for line in pkginfo.read_text(encoding='utf-8').splitlines():
                if line.startswith('Version: '):return line[9:].strip()
        try:return version('cavity-workstation')
        except PackageNotFoundError:pass
        return '.'.join(map(str,BASE_VERSION))
