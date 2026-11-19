"""Optional PIVlab session calibration for single-zone POINT DAT copies.

Only ordinary, positive scalar unit conversions are supported. Coordinate
reflection/offset and velocity subtraction need the original export settings,
which a later session alone cannot establish, so they are rejected.
"""
import argparse
import io
import json
from pathlib import Path
import re
import struct
import zlib
import os
import shutil
import subprocess
import tempfile
from functools import lru_cache

import numpy as np


FIELDS = ("calxy", "calu", "calv", "displacement_only", "x_axis_direction",
          "y_axis_direction", "offset_x_true", "offset_y_true", "subtr_u", "subtr_v")
NUMBER = r"([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)"
UNITS = dict(x="m", y="m", u="m/s", v="m/s", magnitude="m/s",
             vorticity="1/s", divergence="1/s", Q_criterion="1/s^2",
             shear_rate="1/s", simple_strain="1/s", vector_direction="degrees",
             isNaN="-", correlation_map="-", uncertainty_map="m/s")


def load_mat5_scalars(path):
    """Read only requested top-level numeric scalars, including compressed MAT v5.

    Cells/structs/arrays are deliberately not traversed or treated as calibration.
    scipy remains the preferred reader when installed.
    """
    blob = Path(path).read_bytes()
    if len(blob) < 128 or blob[126:128] not in (b'IM', b'MI'):
        raise ValueError('Not a MATLAB v5 MAT file; install scipy/h5py for other versions.')
    order = '<' if blob[126:128] == b'IM' else '>'

    def elements(data):
        pos = 0
        while pos + 8 <= len(data):
            kind, size = struct.unpack_from(order + 'II', data, pos)
            small_kind, small_size = struct.unpack_from(order + 'HH', data, pos)
            if 0 < small_size <= 4 and small_kind <= 18:
                yield small_kind, data[pos+4:pos+4+small_size]
                pos += 8
            else:
                if pos + 8 + size > len(data):
                    raise ValueError('Truncated MAT data element')
                yield kind, data[pos+8:pos+8+size]
                # MATLAB compressed elements do not require eight-byte padding.
                pos += 8 + size if kind == 15 else 8 + ((size + 7) // 8) * 8

    formats = {1: 'b', 2: 'B', 3: 'h', 4: 'H', 5: 'i', 6: 'I', 7: 'f', 9: 'd', 12: 'q', 13: 'Q'}
    result = {}

    def visit(data):
        for kind, payload in elements(data):
            if kind == 15:
                visit(zlib.decompress(payload))
            elif kind == 14:
                parts = list(elements(payload))
                if len(parts) < 4:
                    continue
                name = parts[2][1].decode('utf-8', errors='strict')
                if name not in FIELDS:
                    continue
                flags = struct.unpack_from(order + 'I', parts[0][1])[0]
                dimensions = struct.unpack(order + 'i' * (len(parts[1][1]) // 4), parts[1][1])
                datatype, raw = parts[3]
                if flags & 0x800 or np.prod(dimensions) != 1 or datatype not in formats:
                    raise ValueError(f'Session {name} must be a real numeric scalar')
                result[name] = np.asarray(struct.unpack(order + formats[datatype], raw)[0])
    visit(blob[128:])
    return result


def load_with_matlab(path):
    """Use installed MATLAB when HDF5 Python support is unavailable."""
    candidates = [os.environ.get('TECPLOT_MATLAB_EXE'), shutil.which('matlab')]
    for base in ('C:/Program Files/MATLAB',):
        candidates += [str(p) for p in sorted(Path(base).glob('*/bin/matlab.exe'), reverse=True)]
    exe = next((p for p in candidates if p and Path(p).is_file()), None)
    if not exe:
        raise ValueError('MAT v7.3 requires h5py or installed MATLAB (set TECPLOT_MATLAB_EXE).')
    def quote(value):
        return str(value).replace("'", "''")
    with tempfile.TemporaryDirectory(prefix='tecplot_mat_') as folder:
        out = Path(folder) / 'scalars.json'
        fields = ','.join("'" + k + "'" for k in FIELDS)
        code = (f"s=load('{quote(Path(path).resolve())}',{fields});"
                f"f=fopen('{quote(out)}','w');fwrite(f,jsonencode(s));fclose(f);")
        startup = None
        if os.name == 'nt':
            startup = subprocess.STARTUPINFO()
            startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startup.wShowWindow = 0
        result = subprocess.run([exe, '-batch', code], capture_output=True, timeout=180, startupinfo=startup)
        if result.returncode or not out.is_file():
            raise ValueError('MATLAB could not read calibration: ' + result.stdout.decode(errors='replace')[-2000:])
        return {key: np.asarray(value) for key, value in json.loads(out.read_text(encoding='utf-8')).items()}


def load_calibration(path):
    stat = Path(path).stat()
    return _load_calibration(str(Path(path).resolve()), stat.st_size, stat.st_mtime_ns)


@lru_cache(maxsize=32)
def _load_calibration(path, size, mtime):
    with Path(path).open('rb') as f:
        prefix = f.read(128)
    if prefix.startswith(b'\x89HDF') or prefix.startswith(b'MATLAB 7.3 MAT-file'):
        try:
            import h5py
        except ImportError:
            values = load_with_matlab(path)
        else:
            with h5py.File(path, "r") as session:
                values = {key: np.asarray(session[key]) for key in FIELDS if key in session}
    else:
        try:
            from scipy.io import loadmat
        except ImportError:
            values = load_mat5_scalars(path)
        else:
            values = loadmat(path, variable_names=list(FIELDS))

    def scalar(key, default=None):
        value = values.get(key)
        if value is None or np.size(value) == 0:
            if default is None:
                raise ValueError(f"Session is missing {key}.")
            return default
        a = np.asarray(value)
        if a.size != 1 or a.dtype.kind not in "biuf" or not np.isfinite(a.item()):
            raise ValueError(f"Session {key} must be a finite numeric scalar.")
        return float(a.item())

    xy, u, v = (scalar(key) for key in ("calxy", "calu", "calv"))
    if min(xy, u, v) <= 0 or not np.isclose(u, v, rtol=1e-10, atol=0):
        raise ValueError("Only positive isotropic calibration is supported (calu = calv > 0).")
    if xy == 1 and u == 1:
        raise ValueError("Session contains the uncalibrated default factors, not a physical calibration.")
    if scalar("displacement_only", 0) != 0:
        raise ValueError("Displacement-only session (zero time interval) cannot produce m/s.")
    for key in ("x_axis_direction", "y_axis_direction"):
        if scalar(key, 1) != 1:
            raise ValueError(f"{key}: reflected coordinates are not supported for post-export unit conversion.")
    for key in ("offset_x_true", "offset_y_true", "subtr_u", "subtr_v"):
        if scalar(key, 0) != 0:
            raise ValueError(f"{key}: coordinate offsets / velocity subtraction require re-export from PIVlab.")
    return dict(calxy=xy, calu=u, calv=v, delta_t_seconds=xy / u)


def convert_dat(source, destination, calibration):
    lines = Path(source).read_text(encoding="utf-8-sig").splitlines()
    zones = [i for i, line in enumerate(lines) if re.match(r"\s*ZONE\s+", line, re.I)]
    variables = [line for line in lines if re.match(r"\s*VARIABLES\s*=", line, re.I)]
    if len(zones) != 1 or len(variables) != 1:
        raise ValueError(f"{source}: expected one ZONE and a single VARIABLES line.")
    z = zones[0]
    header = "\n".join(lines[:z])
    names = re.findall(r'"([^\"]+)"', variables[0])
    if len(set(names)) != len(names) or set(names) - UNITS.keys():
        raise ValueError(f"{source}: duplicate or unsupported variables; no calibration rule available.")
    if not {"x", "y", "u", "v", "magnitude"}.issubset(names):
        raise ValueError(f"{source}: missing x/y/u/v/magnitude.")
    # Do not trust PIVlab's m/frame comment: some releases swap its SI labels.
    # Require BOTH the explicit pixel units and the original identity factors.
    for label in (r"conversion factor xy \(px -> m\):\s*", r"conversion factor uv \(px/frame -> m/s\):\s*"):
        found = re.findall(label + NUMBER, header)
        if len(found) != 1 or float(found[0]) != 1:
            raise ValueError(f"{source}: DAT is already calibrated or lacks unambiguous raw calibration factors; refused to scale twice.")
    for label in (r"x\s*\[px\]", r"y\s*\[px\]", r"u\s*\[px/frame\]", r"v\s*\[px/frame\]"):
        if not re.search(label, header):
            raise ValueError(f"{source}: raw pixel units are not explicit.")
    if not re.search(r"\b(?:F\s*=\s*POINT|DATAPACKING\s*=\s*POINT)\b", lines[z], re.I):
        raise ValueError(f"{source}: only POINT data are supported.")
    dims = [re.search(rf"\b{axis}\s*=\s*(\d+)", lines[z], re.I) for axis in "IJK"]
    if dims[0] is None or dims[1] is None:
        raise ValueError(f"{source}: missing ordered grid dimensions.")
    count = int(dims[0][1]) * int(dims[1][1]) * (int(dims[2][1]) if dims[2] else 1)
    if dims[2] and int(dims[2][1]) != 1:
        raise ValueError(f"{source}: only 2D K=1 is supported.")
    data = np.loadtxt(io.StringIO("\n".join(lines[z+1:])), ndmin=2)
    if data.shape != (count, len(names)) or np.isinf(data).any():
        raise ValueError(f"{source}: grid/column count mismatch or infinite values.")
    xy, uv = calibration["calxy"], calibration["calu"]
    gradient = uv / xy
    factors = dict.fromkeys(names, 1.0)
    factors.update(x=xy, y=xy, u=uv, v=uv, magnitude=uv, uncertainty_map=uv,
                   vorticity=gradient, divergence=gradient, shear_rate=gradient,
                   simple_strain=gradient, Q_criterion=gradient ** 2)
    for i, name in enumerate(names):
        data[:, i] *= factors[name]
    if np.isinf(data).any():
        raise ValueError(f"{source}: calibration caused numerical overflow.")
    # Keep variable names/order for name-based matching to existing LPK templates.
    clean = [line for line in lines[:z] if not line.lstrip().startswith("#")]
    new_header = ["# PIVlab DAT calibrated by Tecplot batch tool",
                  f"# conversion factor xy (px -> m): {xy:.17g}, conversion factor uv (px/frame -> m/s): {uv:.17g}",
                  "# " + " ".join(f"{n} [{UNITS[n]}]" for n in names)]
    provenance = [line for line in lines[:z] if line.startswith("# FRAME:")]
    new_header += ["# Original " + line[2:] for line in provenance]
    with Path(destination).open("w", encoding="utf-8", newline="\n") as out:
        out.write("\n".join(new_header + clean + [lines[z]]) + "\n")
        np.savetxt(out, data, fmt="%.17g")
    return dict(source=str(source), calibrated=str(destination), rows=count,
                factors={name: factors[name] for name in names})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", required=True)
    parser.add_argument("--plan", required=True)
    parser.add_argument("--report", required=True)
    args = parser.parse_args()
    calibration = load_calibration(args.session)
    plan = json.loads(Path(args.plan).read_text(encoding="utf-8-sig"))
    rows = [convert_dat(row["Source"], row["Destination"], calibration) for row in plan]
    report = dict(session=str(Path(args.session).resolve()), calibration=calibration,
                  coordinate_unit="m", velocity_unit="m/s", files=rows)
    Path(args.report).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Calibrated {len(rows)} DAT copies: xy={calibration['calxy']:.10g} m/px, uv={calibration['calu']:.10g} (m/s)/(px/frame)")


if __name__ == "__main__":
    main()
