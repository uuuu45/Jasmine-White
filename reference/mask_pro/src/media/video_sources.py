"""One selectable image directory is one video; never merge result versions."""
import os
import json
from pathlib import Path
from src.media.raw_video import images,natural
from src.core.layout import stage_path


def sequences(root,kind='raw'):
    root=Path(root).resolve()
    if kind=='raw':
        result=[]
        for case in sorted(root.iterdir(),key=natural):
            if not case.is_dir() or case.is_symlink():continue
            raw=next((case/n for n in ('00_raw','raw') if (case/n).is_dir()),None)
            if raw is None or raw.is_symlink():continue
            for current,dirs,_ in os.walk(raw):
                dirs[:]=sorted(d for d in dirs if not d.startswith('.') and not (Path(current)/d).is_symlink())
                folder=Path(current);frames=images(folder)
                if not frames:continue
                key=case.name if folder==raw else folder.relative_to(root).as_posix()
                result.append(dict(key=key,label=f'{key} · Raw · {len(frames)} 帧',folder=folder,count=len(frames),case=case.name,kind=kind))
        return result
    if kind!='tecplot':raise ValueError('视频来源应为 raw 或 tecplot')
    result=[]
    for case in sorted(root.iterdir(),key=natural):
        if not case.is_dir() or case.is_symlink():continue
        base=stage_path(case,'results')
        if not base.is_dir() or base.is_symlink():continue
        for current,dirs,_ in os.walk(base):
            dirs[:]=sorted(d for d in dirs if not d.startswith('.') and not (Path(current)/d).is_symlink())
            folder=Path(current)
            # Modern instantaneous deliveries have one parameter/resolution per directory.
            # Hidden render caches, mean composites and unrelated images stay out.
            if not folder.name.startswith(('png_','png_high_')):continue
            if not folder.resolve().is_relative_to(case.resolve()):continue
            frames=images(folder)
            if not frames:continue
            key=folder.relative_to(root).as_posix()
            expected=None;meta=folder.parent.parent/'设置与来源.json'
            if meta.is_file():
                try:expected=json.loads(meta.read_text(encoding='utf-8')).get('frame_count')
                except (OSError,ValueError):pass
            count_label=f'{len(frames)}/{expected} 帧'+(' · 帧数齐全' if len(frames)==expected else ' · 出图未齐') if expected else f'{len(frames)} 帧'
            result.append(dict(key=key,label=f'{key} · {count_label}',folder=folder,
                               count=len(frames),case=case.name,kind=kind))
    return result


def manifest(folder):
    return [dict(name=p.name,size=p.stat().st_size,mtime_ns=p.stat().st_mtime_ns) for p in images(Path(folder))]


def output_path(root,sequence,fps):
    from src.media.video_queue import video_filename
    if sequence['kind']=='raw':
        parts=Path(sequence['key']).parts
        if len(parts)==1:return Path(root)/'01_raw_videos'/video_filename(sequence['case'],fps)
        return Path(root)/'01_raw_videos'/parts[0]/Path(*parts[2:-1])/video_filename(parts[-1],fps)
    parts=Path(sequence['key']).parts
    # Keep the source's case/version/parameter hierarchy, omitting only 03_result.
    return Path(root)/'02_tecplot_videos'/parts[0]/Path(*parts[2:-1])/video_filename(parts[-1],fps)
