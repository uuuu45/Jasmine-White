"""Dedicated video tab; selections and execution never enter scientific controls."""
from pathlib import Path

import gradio as gr

from src.core.paths import checked_path
from src.media.video_sources import sequences
from src.media.video_queue import VideoQueue
from src.media.video_queue import parse_rates
from src.media.video_sampling import plan


def build_video_tab(initial_root, store, path_input, guarded):
    manager = VideoQueue(store)
    with gr.Tab('04 · 图片转视频', id='raw-video'):
        with gr.Column(elem_id='video-export-setup'):
            with gr.Row(elem_id='video-setup-columns', equal_height=False):
                with gr.Column(min_width=360, elem_classes=['video-setup-section']):
                    gr.Markdown('### 图片来源')
                    source_kind = gr.Radio([('Raw 原图','raw'),('Tecplot 瞬态结果','tecplot')], value='raw', label='视频图片来源')
                    folder = path_input(initial_root, label='视频源实验根目录', kind='directory')
                    with gr.Accordion('FFmpeg 路径', open=False):
                        executable = path_input('', label='FFmpeg 路径（留空自动查找）', extensions=('.exe',))
                    with gr.Row(elem_id='video-sequence-actions'):
                        scan = gr.Button('扫描图片序列', variant='primary')
                        all_cases = gr.Button('全选序列')
                        deselect = gr.Button('清空选择')
                with gr.Column(min_width=360, elem_classes=['video-setup-section']):
                    gr.Markdown('### 导出设置')
                    with gr.Row():
                        camera_fps = gr.Number(value=None, label='源图采集 FPS（必填）', minimum=0)
                        fps = gr.Textbox(value='30', label='视频播放 FPS（可填多个）')
                    with gr.Row():
                        start_frame = gr.Number(value=1, precision=0, minimum=1, label='源图起始序号')
                        frame_limit = gr.Number(value=0, precision=0, minimum=0, label='使用张数（0 = 全部剩余）')
                    timing_mode = gr.Checkbox(value=False, label='按目标时长均匀抽帧')
                    target_seconds = gr.Number(value=None, minimum=0, label='目标播放时长（秒）', visible=False,
                                               info='例如 30 FPS × 5 秒取 150 张，均匀选图并保留首尾。')
            with gr.Column(elem_id='video-scan-results', elem_classes=['video-setup-section']):
                gr.Markdown('### 扫描结果')
                scan_status = gr.Textbox(label='扫描结果', show_label=False, container=False, interactive=False)
                selected = gr.CheckboxGroup(choices=[], value=[], label='图片序列', container=False,
                                            elem_id='video-sequence-options',
                                            info='每组按文件名自然排序，各播放 FPS 单独导出。')
        estimate = gr.Textbox(label='导出预览 · 帧数 / 时长 / 播放倍速', lines=2, max_lines=4,
                              interactive=False, value='填写源图采集 FPS 并选择图片序列后显示。')
        timing_mode.change(lambda enabled:gr.update(visible=enabled),timing_mode,target_seconds,queue=False)

        def preview_timing(root,keys,rate_text,kind,camera,mode,start,limit,duration):
            if not camera:return '请填写源图采集 FPS。'
            if mode and duration is None:return '已勾选抽帧，请填写目标视频播放时长（秒）。'
            if not keys:return '请扫描并选择图片组。'
            groups={s['key']:s for s in sequences(Path(checked_path(root,'directory')),kind)}
            lines=[]
            for key in keys:
                if key not in groups:raise ValueError('图片组已变化，请重新扫描。')
                for rate in parse_rates(rate_text):
                    p=plan(groups[key]['count'],rate,camera,mode,start,limit,target_seconds=duration if mode else None)
                    target=f"目标 {duration:g} 秒 → " if mode else ''
                    lines.append(f"{key} · 使用 {p['source_count']} 张 → 导出 {p['output_count']} 帧 · {rate:g} FPS · {target}实际时长 {p['output_seconds']:.3f} 秒 · 原拍摄时长 {p['source_seconds']:.3f} 秒 · {p['speed']:.4f} 倍原速")
            return '\n'.join(lines)
        timing_inputs=[folder,selected,fps,source_kind,camera_fps,timing_mode,start_frame,frame_limit,target_seconds]
        for control in [selected,fps,camera_fps,timing_mode,start_frame,frame_limit,target_seconds]:
            control.change(guarded(preview_timing),timing_inputs,estimate,queue=False)
        gr.Markdown('### 导出队列')
        with gr.Row():
            add = gr.Button('加入视频队列')
            start = gr.Button('开始 / 继续视频队列', variant='primary')
            stop = gr.Button('保存并暂停视频队列')
            clear = gr.Button('清空队列记录')
        with gr.Row(elem_id='video-queue-messages'):
            notice = gr.Textbox(label='视频操作消息', lines=3, max_lines=6, interactive=False)
            status = gr.Textbox(label='视频队列状态', lines=3, max_lines=6, interactive=False)
        rows = gr.Dataframe(headers=['图片组', '播放 FPS', '状态', '已处理 / 总帧数', '输出文件','相机 FPS','选帧策略','预计时长'],
                            datatype=['str', 'number', 'str', 'str', 'str','str','str','str'], interactive=False, wrap=True)
        with gr.Accordion('完成记录与错误详情', open=False):
            details = gr.Textbox(show_label=False, lines=4, interactive=False)
            gr.Markdown('Raw 视频保存到 `01_raw_videos`，Tecplot 视频保存到 `02_tecplot_videos`。输出目录同时保存来源和帧清单 `.source.json`。')

        def scan_cases(value, kind, select_all=False):
            base = Path(checked_path(value, 'directory'))
            groups=sequences(base,kind);keys=[s['key'] for s in groups]
            return gr.update(choices=[(s['label'],s['key']) for s in groups], value=keys if select_all else []), f'{len(groups)} 组图片 · {sum(s["count"] for s in groups)} 帧；每组独立转换，不跨组连接。'

        scan.click(guarded(scan_cases), [folder,source_kind], [selected, scan_status])
        all_cases.click(guarded(lambda value,kind: scan_cases(value,kind,True)), [folder,source_kind], [selected, scan_status])
        deselect.click(lambda: [], outputs=selected)
        folder.change(lambda: (gr.update(choices=[], value=[]), '目录已更改，请扫描视频工况。'),
                      outputs=[selected, scan_status])
        source_kind.change(lambda:(gr.update(choices=[],value=[]),'来源已更改，请重新扫描。'),outputs=[selected,scan_status])
        def add_videos(root,keys,rates,exe,kind,camera,mode,start,limit,duration):
            if not camera:raise ValueError('请先填写源图采集 FPS，再加入队列。')
            if mode and duration is None:raise ValueError('已勾选抽帧，请先填写目标视频播放时长。')
            return manager.add(root,keys,rates,exe,kind,camera,mode,start,limit,target_seconds=duration if mode else None)
        add.click(guarded(add_videos), [folder,selected,fps,executable,source_kind,camera_fps,timing_mode,start_frame,frame_limit,target_seconds], notice, concurrency_id='video-controls')
        start.click(guarded(manager.start), outputs=notice, concurrency_id='video-controls')
        stop.click(manager.pause, outputs=notice, queue=False)
        clear.click(guarded(manager.clear), outputs=notice, concurrency_id='video-controls')
        timer = gr.Timer(1)
        timer.tick(manager.panel, outputs=[rows, status, details], queue=False)
    return manager, (rows, status, details)
