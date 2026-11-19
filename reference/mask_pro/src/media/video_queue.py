"""Persistent video queue, independent from the PIVlab/Tecplot manager."""
import copy
import json
import math
import re
from pathlib import Path
import threading
import uuid

from src.media.raw_video import convert_resumable, ffmpeg_path
from src.tecplot.task_store import atomic_json
from src.media.video_sources import sequences,manifest,output_path
from src.media.video_sampling import plan


def parse_rates(value):
    tokens = re.split(r'[,，;；\s]+', str(value).strip())
    try:
        rates = list(dict.fromkeys(float(token) for token in tokens if token))
    except ValueError:
        raise ValueError('播放帧率请填写数字，例如 200,400。') from None
    if not rates or any(not math.isfinite(rate) or rate <= 0 for rate in rates):
        raise ValueError('播放帧率必须是有限正数，例如 200,400。')
    return rates


def video_filename(case, fps):
    return f'{case}__{repr(float(fps)).removesuffix(".0")}fps.mp4'


class VideoQueue:
    def __init__(self, store):
        self.path = Path(store) / 'raw_video' / 'queue.json'
        self.lock = threading.RLock()
        self.stop = threading.Event()
        self.thread = None
        self.tasks = []
        self.message = '视频队列就绪'
        if self.path.exists():
            self.tasks = json.loads(self.path.read_text(encoding='utf-8'))
            for task in self.tasks:
                if task['status'] == '转换中':
                    task['status'] = '已暂停'
                    task['frame'] = task.get('committed', 0)
                    task['detail'] = '服务中断；继续时接用已保存片段'

    def save(self):
        atomic_json(self.path, self.tasks)

    def add(self, root, selected, fps, executable='',source_kind='raw',camera_fps=None,decimate=False,start_frame=1,frame_limit=0,frame_step=1,target_seconds=None):
        rates = parse_rates(fps)
        root = Path(root).resolve()
        cases = {s['key']:s for s in sequences(root,source_kind)}
        if not selected:
            raise ValueError('请在视频页选择图片序列。')
        if any(name not in cases for name in selected):
            raise ValueError('工况已改变，请重新扫描后选择。')
        executable = ffmpeg_path(executable.strip())
        planned=[]
        for name in selected:
            sequence=cases[name];facts=manifest(sequence['folder'])
            for rate in rates:
                sampling=plan(len(facts),rate,camera_fps,decimate,start_frame,frame_limit,frame_step,target_seconds)
                selected_names=[facts[i]['name'] for i in sampling.pop('indices')]
                output=output_path(root,sequence,rate)
                explicit=camera_fps is not None or decimate or start_frame!=1 or frame_limit!=0 or frame_step!=1
                if explicit:
                    import hashlib
                    token=hashlib.sha256(json.dumps(sampling,sort_keys=True).encode()).hexdigest()[:8]
                    kind='__target_time_' if decimate and target_seconds is not None else '__match_camera_' if decimate else '__all_frames_'
                    output=output.with_name(output.stem+kind+token+output.suffix)
                planned.append((name,sequence,rate,str(output),facts,sampling,selected_names,explicit))
        with self.lock:
            count = 0
            for name,sequence,rate,output,facts,sampling,selected_names,explicit in planned:
                if any(t['output'] == output and t['status'] in ('等待', '转换中', '已停止', '已暂停') for t in self.tasks):continue
                task=dict(id=uuid.uuid4().hex,case=name,raw=str(sequence['folder']),output=output,
                          source_kind=source_kind,input_manifest=facts,fps=rate,executable=executable,
                          total=len(selected_names),frame=0,committed=0,status='等待',detail='')
                if explicit:task.update(sampling=sampling,selected_names=selected_names)
                self.tasks.append(task);count+=1
            self.save()
            return f'已加入 {count} 个视频任务（{len(selected)} 组图片 × {len(rates)} 种播放帧率，重复等待任务已跳过）。'

    def start(self):
        with self.lock:
            if self.thread and self.thread.is_alive():
                return '视频队列正在运行。'
            for task in self.tasks:
                if task['status'] in ('已停止', '已暂停', '失败'):
                    task.update(status='等待', frame=task.get('committed', 0), detail='')
            if not any(t['status'] == '等待' for t in self.tasks):
                return '没有等待任务，请先加入工况。'
            self.stop.clear()
            self.save()
            self.thread = threading.Thread(target=self.worker, daemon=True)
            self.thread.start()
            return '视频队列已启动。'

    def pause(self):
        self.stop.set()
        return '正在暂停；已完成片段和剩余队列保留，继续时接着转换。'

    def clear(self):
        with self.lock:
            if self.thread and self.thread.is_alive():
                return '请先停止视频队列，再清空记录。'
            self.tasks.clear()
            self.save()
            return '视频队列记录已清空，视频文件保留。'

    def update(self, task, **values):
        with self.lock:
            task.update(values)
            self.save()

    def worker(self):
        try:
            while not self.stop.is_set():
                with self.lock:
                    task = next((t for t in self.tasks if t['status'] == '等待'), None)
                    if task is None:
                        break
                    self.update(task, status='转换中', frame=task.get('committed', 0), detail='')
                output = Path(task['output'])
                try:
                    if task.get('input_manifest') is not None and manifest(task['raw'])!=task['input_manifest']:
                        raise ValueError('该组图片自加入队列后已变化，请重新扫描并加入，避免拼入其他数据或遗漏新帧。')
                    if output.exists():
                        if task.get('source_kind')=='tecplot' or 'sampling' in task:
                            sidecar=output.with_suffix('.source.json')
                            expected=self.source_record(task)
                            if not sidecar.is_file() or json.loads(sidecar.read_text(encoding='utf-8'))!=expected:
                                raise ValueError('同名视频的来源记录不同或缺失，已保留旧视频；请另选输出版本或移走旧视频后重试。')
                        self.update(task, status='已跳过', detail='同名视频已存在，保留原文件')
                        continue
                    def progress(frame, total):
                        with self.lock:
                            task.update(frame=frame, total=total)
                    def committed(frame, total):
                        self.update(task, frame=frame, total=total, committed=frame)
                    convert_resumable(Path(task['raw']), output, task['fps'], self.stop, progress,
                                      self.path.parent / 'checkpoints' / task['id'], committed,
                                      executable=task['executable'],**self.selection(task))
                    if task.get('input_manifest') is not None and manifest(task['raw'])!=task['input_manifest']:
                        output.unlink(missing_ok=True)
                        raise ValueError('转换期间该组图片发生变化，已丢弃本次视频；请等出图完成后重新加入队列。')
                    if task.get('source_kind')=='tecplot' or 'sampling' in task:
                        atomic_json(output.with_suffix('.source.json'),self.source_record(task))
                    self.update(task, status='完成', detail=str(output))
                except InterruptedError as exc:
                    self.update(task, status='已暂停', frame=task.get('committed', 0), detail=str(exc))
                    break
                except Exception as exc:
                    self.update(task, status='失败', frame=task.get('committed', 0), detail=str(exc))
        except Exception as exc:
            with self.lock:
                self.message = f'视频队列异常：{exc}'

    @staticmethod
    def source_record(task):
        record=dict(source=task['raw'],frames=task['input_manifest'],fps=task['fps'])
        if 'sampling' in task:record.update(sampling=task['sampling'],selected_names=task['selected_names'])
        return record

    @staticmethod
    def selection(task):
        if 'selected_names' not in task:return {}
        names={r['name'] for r in task['input_manifest']}
        if any(n not in names or Path(n).name!=n for n in task['selected_names']):raise ValueError('视频选帧清单无效')
        return dict(frame_paths=[Path(task['raw'])/n for n in task['selected_names']])

    def panel(self):
        with self.lock:
            tasks = copy.deepcopy(self.tasks)
            running = self.thread is not None and self.thread.is_alive()
            message = self.message
        rows = [[t['case'], t['fps'], t['status'],
                 f"{t['frame']} / {t['total']}（已保存 {t.get('committed', 0)}）", t['output'],
                 str(t.get('sampling',{}).get('camera_fps','未记录')),
                 ('按目标时长均匀抽帧' if 'target_seconds' in t.get('sampling',{}) else '按拍摄时间抽帧' if t.get('sampling',{}).get('decimate') else '保留全部所选帧'),
                 f"{t.get('sampling',{}).get('output_seconds',t['total']/t['fps']):.3f} 秒"] for t in tasks]
        paused = self.stop.is_set() or any(t['status'] == '已暂停' for t in tasks)
        summary = ('运行中' if running else '已暂停' if paused else '空闲')
        summary += f" · 共 {len(tasks)} 项 · 完成 {sum(t['status'] == '完成' for t in tasks)} 项"
        details = '\n\n'.join(f"{t['case']} · {t['fps']:g} FPS · {t['status']}\n{t['detail']}" for t in tasks if t['detail'])
        return rows, f'{summary}\n{message}', details
