"""Independent raw-image video encoder; no scientific workflow dependencies."""
import math
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading

HOME = Path(__file__).resolve().parent
EXTENSIONS = {'.png', '.tif', '.tiff', '.jpg', '.jpeg', '.bmp'}


def natural(path):
    return [int(s) if s.isdigit() else s.lower() for s in re.split(r'(\d+)', path.name)]


def images(raw):
    return sorted((p for p in raw.iterdir() if p.is_file() and p.suffix.lower() in EXTENSIONS), key=natural)


def discover(root):
    result = []
    for case in sorted(root.iterdir(), key=natural):
        if case.is_dir():
            for name in ('00_raw', 'raw'):
                raw = case / name
                if raw.is_dir():
                    frames = images(raw)
                    if frames:
                        result.append((case.name, raw, len(frames)))
                    break
    return result


def ffmpeg_path(explicit=""):
    if explicit:
        candidate = Path(explicit)
        if not candidate.is_file():
            raise ValueError('FFmpeg 路径不存在')
        return str(candidate.resolve())
    found = shutil.which('ffmpeg')
    if found:
        return found
    bundled = HOME / 'ffmpeg.exe'
    if bundled.is_file():
        return str(bundled)
    raise ValueError('未找到 FFmpeg。请填写 FFmpeg 路径，或将其加入 PATH。')


def convert(raw, output, fps, stop, progress, limit=None, executable="", frame_paths=None):
    frames = images(raw) if frame_paths is None else frame_paths
    if limit:
        frames = frames[:limit]
    if not frames:
        raise ValueError('raw 中没有支持的图片')
    if not math.isfinite(fps) or fps <= 0:
        raise ValueError('帧率必须是有限正数')
    # Concat requires one codec; .tif/.tiff and .jpg/.jpeg are equivalent.
    codecs = { {'.tif': '.tiff', '.jpeg': '.jpg'}.get(p.suffix.lower(), p.suffix.lower()) for p in frames }
    if len(codecs) > 1:
        raise ValueError('同一 raw 混有不同图片格式，请先分为各自的图片序列')
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists():
        raise FileExistsError('输出已存在，已保留原视频')
    with tempfile.TemporaryDirectory(prefix='raw_video_') as tmp:
        listing = Path(tmp) / 'frames.txt'
        listing.write_text(''.join("file '" + p.resolve().as_posix().replace("'", "'\\''") + "'\n" for p in frames), encoding='utf-8')
        staging = output.with_name(output.stem + '.partial.mp4')
        if staging.exists():
            raise FileExistsError(f'发现未完成文件，请先检查或移走：{staging}')
        command = [ffmpeg_path(executable), '-hide_banner', '-nostdin', '-n', '-r', str(fps),
                   '-f', 'concat', '-safe', '0', '-i', str(listing),
                   '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '18',
                   '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p',
                   '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', str(staging)]
        log = Path(tmp) / 'ffmpeg.log'
        process = None
        try:
            with log.open('w', encoding='utf-8') as errors:
                process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors,
                                           text=True, encoding='utf-8', errors='replace',
                                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                def cancel_monitor():
                    while process.poll() is None:
                        if stop.wait(.2):
                            if process.poll() is None:
                                process.terminate()
                            return
                threading.Thread(target=cancel_monitor, daemon=True).start()
                for line in process.stdout:
                    if line.startswith('frame='):
                        progress(min(int(line.split('=')[1]), len(frames)), len(frames))
                process.wait()
            if stop.is_set():
                raise InterruptedError('已停止；未完成的视频已清理')
            if process.returncode:
                raise RuntimeError(log.read_text(encoding='utf-8')[-2500:])
            staging.rename(output)
            progress(len(frames), len(frames))
        finally:
            if process is not None and process.poll() is None:
                process.terminate()
                process.wait()
            if process is not None and process.stdout is not None:
                process.stdout.close()
            if staging.exists():
                staging.unlink()


def convert_resumable(raw, output, fps, stop, progress, checkpoint, committed,
                      executable='', chunk_size=120,frame_paths=None):
    """Commit immutable MP4 segments; interrupted segments alone are retried."""
    from src.tecplot.task_store import atomic_json
    frames = images(raw) if frame_paths is None else list(frame_paths)
    if not frames:
        raise ValueError('raw 中没有支持的图片')
    if not math.isfinite(fps) or fps <= 0 or chunk_size <= 0:
        raise ValueError('帧率和片段长度必须为正数')
    checkpoint = Path(checkpoint)
    checkpoint.mkdir(parents=True, exist_ok=True)
    signature = hashlib.sha256()
    signature.update(f'video-segments-v1:{fps}:{chunk_size}'.encode())
    for frame in frames:
        stat = frame.stat()
        signature.update(json.dumps([str(frame.resolve()), stat.st_size, stat.st_mtime_ns],
                                    ensure_ascii=False).encode('utf-8'))
    manifest = checkpoint / 'manifest.json'
    expected = dict(signature=signature.hexdigest(), total=len(frames), chunk_size=chunk_size)
    if manifest.exists():
        if json.loads(manifest.read_text(encoding='utf-8')) != expected:
            raise ValueError('原图清单或转换参数已改变，不能接用旧片段；请清空队列记录后重新加入工况。')
    else:
        atomic_json(manifest, expected)
    segments = []
    for index, start in enumerate(range(0, len(frames), chunk_size)):
        segment = checkpoint / f'{index:06d}.mp4'
        end = min(start + chunk_size, len(frames))
        if stop.is_set():
            raise InterruptedError('已暂停，已完成片段保留；继续时仅重做未完成片段')
        if not segment.exists():
            # Only this task owns files in its checkpoint directory.
            segment.with_suffix('.partial.mp4').unlink(missing_ok=True)
            convert(raw, segment, fps, stop,
                    lambda n, _: progress(start + n, len(frames)), executable=executable,
                    frame_paths=frames[start:end])
        segments.append(segment)
        committed(end, len(frames))
    if stop.is_set():
        raise InterruptedError('已暂停，已完成片段保留')
    listing = checkpoint / 'segments.txt'
    listing.write_text(''.join("file '" + p.resolve().as_posix().replace("'", "'\\''") + "'\n"
                               for p in segments), encoding='utf-8')
    output.parent.mkdir(parents=True, exist_ok=True)
    staging = output.with_name(f'.{output.stem}.{checkpoint.name}.partial.mp4')
    staging.unlink(missing_ok=True)
    process = None
    try:
        with (checkpoint / 'merge.log').open('w', encoding='utf-8') as log:
            process = subprocess.Popen([ffmpeg_path(executable), '-hide_banner', '-nostdin', '-n',
                                        '-f', 'concat', '-safe', '0', '-i', str(listing),
                                        '-c', 'copy', '-movflags', '+faststart', str(staging)],
                                       stdout=subprocess.DEVNULL, stderr=log,
                                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            while process.poll() is None:
                if stop.wait(.1):
                    process.terminate()
                    process.wait()
                    raise InterruptedError('已暂停，片段保留；继续时重新合并视频')
        if process.returncode:
            raise RuntimeError((checkpoint / 'merge.log').read_text(encoding='utf-8')[-2500:])
        if stop.is_set():
            raise InterruptedError('已暂停，片段保留')
        staging.rename(output)
        progress(len(frames), len(frames))
        # After final output is safely published, segment copies are no longer needed.
        for segment in segments:
            segment.unlink()
    finally:
        if process is not None and process.poll() is None:
            process.terminate()
            process.wait()
        staging.unlink(missing_ok=True)
