"""Gradio entry point for the cavity experiment workstation."""
from __future__ import annotations

import argparse
import copy
from functools import wraps
from datetime import datetime
import json
import inspect
import os
from pathlib import Path
import warnings
import webbrowser

os.environ.setdefault('GRADIO_ANALYTICS_ENABLED', 'False')
os.environ['NO_PROXY'] = ','.join(filter(None,[os.environ.get('NO_PROXY',''), '127.0.0.1,localhost,::1']))
import gradio as gr
from src.core.services import (HERE, WORKSPACE, STORE, MANAGER, folders, folder_preview,
                         settings_for_folders, load_settings, save_settings, scan, directory,
                         piv_job_parameters, roi_source, tec_case_settings)
from src.core.startup import TITLE, available_ports, existing_server
from src.core.paths import normalize_path, checked_path
from src.pivlab.roi_file import read_roi_mat
from src.tecplot.color_scale import normalize_ranges
from src.tecplot.result_browser import iter_result_pngs
from src.tecplot.task_store import remove_tracer_settings
from src.tecplot.instant_products import OVERLAY_LABELS
from src.core.layout import RAW, PIVLAB, TECPLOT, RESULTS, stage_path, normalized_tec, migrate_single_template
from src.core.license import MIT_TEXT
from src.ui.appearance_ui import CSS as APPEARANCE_CSS, build_appearance, load_appearance
from src.ui.extensions import ExtensionStore

CSS = """
.gradio-container {width: 100% !important; max-width: 1800px !important; margin: auto; padding: 20px !important; color-scheme: light;}
.dark .gradio-container {color-scheme:dark;}
.tab-nav button {font-size:16px !important; padding:10px 20px !important; border-radius:8px 8px 0 0 !important;}
.tab-nav button.selected {background:var(--background-fill-primary) !important; color:var(--body-text-color) !important; border:1px solid var(--border-color-primary) !important; border-bottom-color:var(--background-fill-primary) !important;}
#processing-columns, #run-columns {gap:24px; align-items:stretch;}
#piv-panel, #tec-panel, #piv-run, #tec-run {flex:1 1 0 !important; min-width:0 !important; padding:18px; border:1px solid var(--border-color-primary); border-radius:10px; background:var(--block-background-fill); box-shadow:0 1px 3px #00000008;}
#piv-panel > *, #tec-panel > *, #piv-run > *, #tec-run > * {flex-grow:0 !important;}
#processing-columns .tab-nav button {font-size:14px !important; padding:8px 10px !important;}
#roi-preview-card {border:1px solid var(--block-border-color);border-radius:8px;padding:0!important;gap:0!important;overflow:hidden;background:var(--block-background-fill);}
#roi-preview-card > .styler {gap:0!important;}
#roi-preview-title {flex:0 0 auto!important;min-height:0!important;padding:12px 16px!important;margin:0!important;border-bottom:1px solid #cfd5dd!important;background:#f0f2f5!important;color:#20252b;}
#roi-preview-title h3 {font-size:22px!important;font-weight:700;line-height:1.4;margin:0!important;}
#roi-preview-image {flex:0 0 auto!important;border:0!important;box-shadow:none!important;margin:0!important;border-radius:0!important;padding:0!important;}
#roi-preview-image {--background-fill-primary:#fff;--background-fill-secondary:#fff;--block-background-fill:#fff;background:#fff!important;}
#roi-preview-image > div, #roi-preview-image .image-container, #roi-preview-image .image-frame, #roi-preview-image .upload-container, #roi-preview-image .empty {background:#fff!important;}
#web-path-browser {border:2px solid #eab66e; padding:16px; margin-bottom:16px;}
button.primary {min-height:48px; font-weight:600;}
#directory-setup {display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));align-items:stretch;}
#directory-setup > * {min-width:0!important;}
#directory-preview-column {align-self:stretch;}
#directory-preview {flex:1!important;display:flex;flex-direction:column;}
#directory-preview label {flex:1;display:flex;flex-direction:column;min-height:0;}
#directory-preview .input-container {flex:1;display:flex;min-height:0;}
#directory-preview textarea {flex:1!important;height:100%!important;resize:none;}
#directory-actions button {height:48px;min-height:48px;}
#workflow-actions {display:grid!important;grid-template-columns:repeat(5,minmax(0,1fr));gap:16px;align-items:stretch;}
#workflow-actions button {width:100%;min-width:0!important;height:56px;min-height:56px;box-sizing:border-box;margin:0;}
#case-selection-actions {display:grid!important;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;align-items:stretch;}
#case-selection-actions button {width:100%;min-width:0!important;height:48px;min-height:48px;box-sizing:border-box;margin:0;}
#processing-columns button.primary {min-height:68px;}
#video-sequence-actions button {min-height:48px; font-size:15px;}
#video-queue-messages label > span, #video-queue-messages textarea {font-size:16px; line-height:1.5;}
#video-queue-messages textarea {min-height:5.5em;}
#video-export-setup {padding:16px; gap:20px; border:1px solid var(--border-color-primary); border-radius:10px; background:var(--block-background-fill);}
#video-export-setup #video-setup-columns {align-items:stretch;}
#video-export-setup .video-setup-section {padding:14px; border:1px solid var(--border-color-primary); border-radius:8px;}
#video-setup-columns > .video-setup-section > * {flex-grow:0;}
#video-setup-columns #video-sequence-actions {margin-top:auto;}
#video-sequence-options [data-testid="checkbox-group"] {display:flex; flex-flow:row wrap; gap:8px;}
#video-sequence-options [data-testid="checkbox-group"] > label {flex:0 1 auto; min-width:0; max-width:100%;}
#video-sequence-options [data-testid="checkbox-group"] > label span {overflow-wrap:anywhere;}
@media(max-width:850px) {#video-export-setup .video-setup-section {min-width:0 !important; flex-basis:100% !important;}}
@media(max-width:1000px) {#processing-columns, #run-columns {flex-direction:column;} #piv-panel, #tec-panel, #piv-run, #tec-run {width:100% !important;}}
#console textarea {font-family:Consolas,monospace; font-size:12px;}
#mask-pro-canvas .image-frame img {object-fit:contain;}
.path-input {overflow:hidden !important; padding:12px 14px !important; border:1px solid var(--border-color-primary) !important; border-radius:10px !important; background:var(--block-background-fill) !important; gap:8px !important; box-shadow:none !important;}
.path-input .path-label {min-height:0 !important; margin:0 !important; padding:0 !important;}
.path-input .path-label p {margin:0 !important; font-size:13px; font-weight:600; color:var(--body-text-color);}
.path-input .path-row {gap:8px !important; align-items:center !important; background:transparent !important;}
.path-input .path-row > .form {min-width:0 !important; border:none !important; background:transparent !important; box-shadow:none !important;}
.path-input .path-row textarea {white-space:nowrap !important; overflow-x:auto !important; resize:none !important; font-size:13px !important; line-height:20px !important; height:40px !important; min-height:40px !important; padding:9px 11px !important; border:1px solid var(--border-color-primary) !important; border-radius:7px !important;}
.path-input .path-browse {flex:0 0 76px !important; min-width:76px !important; min-height:40px !important; height:40px !important; padding:0 12px !important; border-radius:7px !important; font-size:13px !important; background:var(--button-secondary-background-fill) !important; box-shadow:none !important;}
.path-input .path-upload {overflow:hidden !important; min-width:0 !important; border:none !important; background:transparent !important; box-shadow:none !important; padding:0 !important;}
.path-input .path-upload > .label-wrap {padding:2px 0 !important; font-size:12px !important; color:var(--body-text-color-subdued);}
.path-input .path-upload .wrap {border-radius:7px !important;}
.path-input .path-help p {font-size:12px !important; color:var(--body-text-color-subdued); margin:0 !important;}
#web-path-browser {position:fixed;top:10vh;left:50%;transform:translateX(-50%);width:min(850px,90vw);max-height:80vh;overflow:auto;z-index:1000;background:var(--block-background-fill);box-shadow:0 16px 64px #0005;}
#theme-bar {flex-wrap:nowrap!important; align-items:center; gap:12px;}
#workstation-title {width:auto!important; flex:1 1 0!important; min-width:0!important; padding:0!important;}
#workstation-title h1 {font-size:24px; margin:0; line-height:1.4;}
#workstation-title small {font-size:16px; font-weight:400; color:var(--body-text-color-subdued); margin-left:12px; white-space:nowrap;}
#mit-license {max-width:900px; margin:24px auto; line-height:1.8;}
#workstation-copyright {text-align:center; border-top:1px solid var(--border-color-primary); margin-top:24px; padding-top:16px; color:var(--body-text-color-subdued); font-size:13px;}
#workstation-copyright a {color:inherit; text-decoration:none;}
#workstation-copyright a:hover {color:var(--link-text-color); text-decoration:underline;}
footer {display:none !important;}
.nav-holder {display:none !important;}
"""

def guarded(fn):
    @wraps(fn)
    def call(*args):
        try:
            return fn(*args)
        except (ValueError, OSError, KeyError, TypeError, json.JSONDecodeError) as exc:
            raise gr.Error(str(exc)) from exc
    return call


def object_json(value, label):
    result = json.loads(value)
    if not isinstance(result, dict):
        raise ValueError(label + '必须是 JSON 对象。')
    return result


def style_options():
    theme = gr.themes.Base(primary_hue='orange', secondary_hue='blue',
                           font=['Microsoft YaHei UI','Segoe UI','Arial','sans-serif'])
    theme.set(button_primary_background_fill='linear-gradient(180deg, #ffebcc, #ffcd94)',
              button_primary_background_fill_hover='linear-gradient(180deg, #ffe2b8, #ffc47f)',
              button_primary_text_color='#c65a08', button_primary_text_color_hover='#a84906',
              button_primary_border_color='#f7d8ad', button_primary_border_color_hover='#f1c48e',
              button_secondary_background_fill='white', button_secondary_background_fill_hover='#f9fafb',
              button_secondary_text_color='#4b5563', button_secondary_border_color='#e5e7eb',
              block_background_fill='white', body_background_fill='white',
              input_background_fill='white', input_border_width='1px', input_border_color='#e5e7eb',
              input_shadow='inset 0 1px 3px #00000008', block_border_color='#e5e7eb',
              checkbox_background_color_selected='#2563eb', checkbox_border_color_selected='#2563eb',
              block_shadow='0 1px 3px #00000008')
    theme.set(body_background_fill_dark='#101318',body_text_color_dark='#e5e7eb',
              background_fill_primary_dark='#101318',background_fill_secondary_dark='#1a2029',
              block_background_fill_dark='#171d26',block_border_color_dark='#364152',
              border_color_primary_dark='#364152',input_background_fill_dark='#111722',
              input_border_color_dark='#435168',input_border_color_focus_dark='#7aa2db',
              input_shadow_dark='none',block_shadow_dark='none',
              button_primary_background_fill_dark='linear-gradient(180deg, #68411c, #8d511b)',
              button_primary_background_fill_hover_dark='linear-gradient(180deg, #805123, #a96222)',
              button_primary_text_color_dark='#ffdfb1',button_primary_text_color_hover_dark='#fff0d5',
              button_primary_border_color_dark='#b46d30',button_primary_border_color_hover_dark='#d38b45',
              button_secondary_background_fill_dark='#252e3c',button_secondary_background_fill_hover_dark='#334155',
              button_secondary_text_color_dark='#e5e7eb',button_secondary_border_color_dark='#435168',
              checkbox_background_color_selected_dark='#3b82f6',checkbox_border_color_selected_dark='#3b82f6')
    return dict(theme=theme, css=CSS + APPEARANCE_CSS)


def styles_at_launch():
    return 'theme' in inspect.signature(gr.Blocks.launch).parameters


def create_blocks():
    if styles_at_launch():
        return gr.Blocks(title=TITLE)
    # Gradio 5 only accepts these options in Blocks. Suppress exactly its two
    # migration notices here; Gradio 6 receives them through launch instead.
    with warnings.catch_warnings():
        warnings.filterwarnings('ignore', category=DeprecationWarning,
                                message=r"The '(theme|css)' parameter in the Blocks constructor will be removed in Gradio 6\.0\.")
        return gr.Blocks(title=TITLE, **style_options())


def build_app():
    initial = load_settings()
    p = initial['piv']
    t = initial['tec'] = migrate_single_template(initial['tec'])
    remove_tracer_settings(t)
    mask_pro_enabled = ExtensionStore(STORE).mask_pro_enabled()
    with create_blocks() as app:
        state = gr.State(initial)
        with gr.Row(elem_id='theme-bar'):
            gr.HTML(f'<h1>{TITLE}</h1>',elem_id='workstation-title')
            appearance_open = gr.Button('设置', elem_id='appearance-open', size='lg', scale=0, min_width=120)
        build_appearance(app, STORE, appearance_open, guarded, mask_pro_enabled)
        path_bindings = []

        def path_input(value, *, label, kind='file', extensions=(), info=None, scale=1, elem_id=None,
                       browse=True):
            with gr.Column(scale=scale,min_width=0,elem_classes=['path-input']):
                gr.Markdown(label, elem_classes=['path-label'])
                with gr.Row(equal_height=False,elem_classes=['path-row']):
                    box = gr.Textbox(value, label=label, show_label=False, container=False,
                                     lines=1, max_lines=1, scale=1, min_width=0, elem_id=elem_id,
                                     placeholder='输入路径或点击浏览…' if browse else '输入或粘贴文件夹路径…')
                    if browse and kind == 'file':
                        choose = gr.File(label='浏览', show_label=False, file_types=list(extensions), type='filepath',
                                         file_count='single', height=40, scale=0, min_width=76, elem_classes=['path-browse'])
                    elif browse:
                        choose = gr.Button('浏览',size='sm',scale=0,min_width=76,elem_classes=['path-browse'])
                if info:
                    gr.Markdown(info,elem_classes=['path-help'])
                if browse and kind=='file' and extensions:
                    def store_upload(value,extensions=extensions):
                        from src.ui.web_files import store_upload
                        return store_upload(value,extensions)
                    choose.upload(guarded(store_upload),choose,box)
            if browse:
                path_bindings.append((box,choose,kind,extensions))
            return box

        browser_target=gr.State(None)
        with gr.Group(visible=False,elem_id='web-path-browser') as path_browser:
            browser_title=gr.Markdown('### 网页路径选择')
            with gr.Row():
                browser_dir=gr.Textbox(label='浏览目录')
                browser_go=gr.Button('读取目录')
                browser_up=gr.Button('上一级')
            browser_entries=gr.Dropdown(label='文件和文件夹',choices=[],value=None)
            with gr.Row():
                browser_enter=gr.Button('进入所选文件夹')
                browser_use=gr.Button('采用当前目录／所选文件',variant='primary')
                browser_cancel=gr.Button('关闭')
        with gr.Tabs() as tabs:
            with gr.Tab('01 · 实验准备', id='prepare'):
                with gr.Row():
                    root = path_input(initial['root'], kind='directory', label='当前实验目录',
                                      elem_id='cavity-workstation', browse=False)
                with gr.Row(equal_height=True, elem_id='directory-setup'):
                    with gr.Column():
                        output = path_input(str(Path(initial['root']).parent), label='实验父目录',
                                            kind='directory', browse=False)
                        with gr.Row():
                            date = gr.Textbox(datetime.now().strftime('%y%m%d'), label='日期 YYMMDD')
                            angle = gr.Number(90, precision=0, label='角度 °')
                        with gr.Row():
                            start = gr.Number(10, precision=0, label='起始功率编号')
                            maximum = gr.Number(40, precision=0, label='最大功率编号')
                            step = gr.Number(10, precision=0, label='功率步长')
                            repeats = gr.Number(2, precision=0, label='每工况组数')
                        modes = gr.CheckboxGroup(['gain', 'nogain'], value=['gain','nogain'], label='增益状态')
                        config_dir = gr.Checkbox(True, label='创建当天公用 00_config 目录')
                        with gr.Row(equal_height=True, elem_id='directory-actions'):
                            preview_folders = gr.Button('预览目录结构')
                            generate = gr.Button('生成目录并设为当前实验', variant='primary')
                    with gr.Column(elem_id='directory-preview-column'):
                        folder_tree = gr.Textbox(label='目录预览', lines=1, interactive=False, elem_id='directory-preview')
                gr.Markdown('### 工况读取与选择')
                with gr.Row(equal_height=True, elem_id='case-selection-actions'):
                    refresh = gr.Button('刷新工况（重新读取文件夹）', variant='primary')
                    clean_empty = gr.Button('删除空工况文件夹', variant='stop')
                    select_all = gr.Button('全选')
                    clear_all = gr.Button('清空选择')
                summary = gr.Markdown('读取当前实验目录，选择本次要处理的工况。')
                overview = gr.Dataframe(headers=['工况', '原始图片', 'DAT 帧数', '出图 PNG 数', '阶段'], datatype=['str','number','number','number','str'], interactive=False, wrap=True, max_height=280)
                selected = gr.CheckboxGroup(choices=[], value=[], label='本次工况')
                with gr.Accordion('软件路径与工作站配置', open=False):
                    matlab = path_input(initial.get('matlab',''), extensions=('.exe',) if os.name=='nt' else (), label='MATLAB 可执行文件')
                    pivlab = path_input(initial.get('pivlab',''), kind='directory', label='PIVlab 安装目录')
                    tec_exe = path_input(t.get('tecplot_exe',''), extensions=('.exe',) if os.name=='nt' else (), label='tec360.exe')
                    save = gr.Button('保存全部配置')
                    saved_file = gr.File(label='配置文件下载', interactive=False)
                    gr.Markdown('配置和运行记录保存在本项目的 `workstation_state`。继续任务使用启动时冻结的参数与输入清单。')
            with gr.Tab('02 · 参数配置', id='process'):
                with gr.Row(equal_height=True, elem_id='processing-columns'):
                    with gr.Column(scale=1, min_width=0, variant='panel', elem_id='piv-panel'):
                        gr.Markdown('### PIVlab · 图像分析')
                        with gr.Tabs():
                            with gr.Tab('图像与预处理'):
                                with gr.Row():
                                    max_images = gr.Number(p.get('maxImages', 0), precision=0, label='每工况前 N 张图像（0 = 全部）', minimum=0)
                                    clahe_size = gr.Number(p.get('claheSize',64), precision=0, label='CLAHE 窗口')
                                with gr.Row():
                                    clahe = gr.Checkbox(p.get('clahe',True), label='CLAHE')
                                    contrast = gr.Checkbox(p.get('autoContrast',True), label='自动对比度')
                            with gr.Tab('ROI 与 Mask'):
                                # Legacy fields remain the input contract for jobs and saved settings.
                                with gr.Group(visible=not mask_pro_enabled, elem_id='legacy-roi-settings'):
                                    initial_roi_source = roi_source(p)
                                    roi_mode = gr.Radio([('ROI + Mask Session', 'session'), ('独立 ROI 与 Mask', 'manual')],
                                                        value=initial_roi_source, label='ROI 与 Mask 来源')
                                    with gr.Group(visible=initial_roi_source == 'session') as session_group:
                                        roi_session = path_input(p.get('roiMaskSession',''), extensions=('.mat',), label='ROI + Mask Session MAT')
                                    with gr.Group(visible=initial_roi_source == 'manual') as manual_group:
                                        def validate_roi_import(value, experiment):
                                            try:
                                                if not normalize_path(value):
                                                    return gr.update(visible=True), ''
                                                _, rect, _ = read_roi_mat(value, experiment)
                                            except (OSError, ValueError) as exc:
                                                return gr.update(visible=False), f'**ROI MAT 无法使用** · {exc}'
                                            return gr.update(visible=False), f'已读取 ROI `[x, y, 宽, 高]` · `{list(rect)}`。运行前会检查工况图像尺寸。'

                                        roi_path = path_input(p.get('roiPath',''), extensions=('.mat',),
                                                              label='独立 ROI MAT（可选）', info='留空可手动输入 ROI 坐标。')
                                        initial_roi_file = p.get('roiPath', '')
                                        with gr.Group(visible=not bool(normalize_path(initial_roi_file))) as manual_coordinates:
                                            roi_enabled = gr.Checkbox(p.get('roiEnabled',True), label='启用手动 ROI')
                                            with gr.Row(visible=p.get('roiEnabled',True)) as roi_coordinates:
                                                roi_start = gr.Textbox(' '.join(map(str,p.get('roiStart',[1,1]))), label='起点 x y')
                                                roi_end = gr.Textbox(' '.join(map(str,p.get('roiEnd',[]))), label='终点 x y（空 = 图像右下角）')
                                        roi_validation = gr.Markdown(validate_roi_import(initial_roi_file, initial['root'])[1])
                                        mask = path_input(p.get('maskPath',''), extensions=('.mat','.png','.tif','.tiff','.bmp','.jpg','.jpeg'), label='独立 Mask（可选 MAT / 二值图像）')
                                    for trigger in (roi_path, root):
                                        trigger.change(validate_roi_import, [roi_path, root], [manual_coordinates, roi_validation], queue=False)
                                    def refresh_roi(mode, mask_path):
                                        native_mask = Path(normalize_path(mask_path)).suffix.lower() == '.mat'
                                        return (gr.update(visible=mode == 'session'), gr.update(visible=mode == 'manual'),
                                                gr.update(visible=mode == 'session' or (mode == 'manual' and native_mask)))
                                    mask_frame = gr.Number(p.get('maskSourceFrame',1), precision=0, minimum=1,
                                        label='MAT 的 Mask 源图像对',
                                        visible=initial_roi_source == 'session' or Path(p.get('maskPath','')).suffix.lower() == '.mat')
                                    for trigger in (roi_mode, mask):
                                        trigger.change(refresh_roi, [roi_mode, mask], [session_group, manual_group, mask_frame], queue=False)
                                    roi_enabled.change(lambda enabled: gr.update(visible=enabled), roi_enabled, roi_coordinates, queue=False)
                                if mask_pro_enabled:
                                    from src.ui.mask_pro_ui import build_mask_pro
                                    preview_roi = None
                                    roi_image = gr.Image(label='预览结果', show_label=False, interactive=False,
                                                         type='filepath', height=380, render=False,
                                                         container=False, elem_id='roi-preview-image')
                                    current = p.get('roiMaskSession', '') if initial_roi_source == 'session' else ''
                                    build_mask_pro(STORE, root, selected, current, guarded,
                                                   (roi_mode, roi_session, mask_frame), roi_image)
                                    with gr.Group(elem_id='roi-preview-card'):
                                        gr.Markdown('### 预览结果', elem_id='roi-preview-title')
                                        roi_image.render()
                                else:
                                    preview_roi = gr.Button('预览 ROI / Mask')
                                    roi_image = gr.Image(label='首个勾选工况 · 绿框 ROI / 红色排除 Mask',
                                                         interactive=False, type='filepath', height=380)
                            with gr.Tab('计算与校验'):
                                with gr.Row():
                                    windows = gr.Textbox(' '.join(map(str,p.get('passWindows',[64,32,16]))), label='FFT 多轮窗口')
                                    first_step = gr.Number(p.get('firstStep',32), precision=0, label='首轮步长')
                                with gr.Group(elem_id='piv-velocity-validation'):
                                    gr.Markdown('#### 速度校验')
                                    with gr.Row():
                                        velocity = gr.Checkbox(p.get('velocityAuto',True), label='速度 Auto 校验')
                                        interpolate = gr.Checkbox(p.get('interpolate',True), label='缺失数据插补')
                                    with gr.Row():
                                        median_filter = gr.Checkbox(p.get('medianFilter',False), label='Local median filter（局部中值校验）')
                                        median_threshold = gr.Number(p.get('medianThreshold',3), label='局部中值阈值（0.5–10）', minimum=0.5, maximum=10, step=0.1, interactive=p.get('medianFilter',False), info='默认 3；数值越小，过滤越严格。')
                                with gr.Group(elem_id='piv-image-validation'):
                                    gr.Markdown('#### 图像校验')
                                    with gr.Row():
                                        correlation = gr.Checkbox(p.get('imageCorrelation',True), label='图像相关校验')
                                        threshold = gr.Number(p.get('correlationThreshold',0.5), label='相关系数阈值（0–1）', minimum=0, maximum=1,
                                                              interactive=p.get('imageCorrelation',True), info='默认 0.5')
                                correlation.change(lambda enabled: gr.update(interactive=enabled), correlation, threshold, queue=False)
                                median_filter.change(lambda enabled: gr.update(interactive=enabled), inputs=median_filter, outputs=median_threshold)
                    with gr.Column(scale=1, min_width=0, variant='panel', elem_id='tec-panel'):
                        gr.Markdown('### Tecplot · 校准与出图')
                        export_mode = gr.Radio([('瞬态','instant_four'),('平均 · 时均四图','mean_four')], value=t.get('export_mode','mean_four'), label='出图类型', elem_id='tec-export-mode')
                        with gr.Group(visible=t.get('export_mode','mean_four')=='instant_four') as instant_group:
                            instant_modes = gr.CheckboxGroup([('速度大小 + 流线','speed'),('U 速度','u'),('V 速度','v'),('涡量','vorticity')], value=t.get('instant_modes',['speed','u','v','vorticity']), label='选择瞬态出图参数（可多选）', elem_id='tec-instant-modes')
                        with gr.Tabs():
                            with gr.Tab('模板与校准'):
                                with gr.Group(visible=t.get('export_mode','mean_four')=='mean_four') as common_template_group:
                                    template = path_input(t.get('template',''), extensions=('.lpk',), label='LPK 模板')
                                instant_paths, instant_path_groups = [], []
                                for key, label in [('speed','速度流线'),('u','U 速度'),('v','V 速度'),('vorticity','涡量')]:
                                    with gr.Group(visible=t.get('export_mode','mean_four')=='instant_four' and key in t.get('instant_modes',['speed','u','v','vorticity'])) as path_group:
                                        instant_paths.append(path_input(t.get('instant_templates',{}).get(key) or t.get('template',''), extensions=('.lpk',), label=label+' LPK 模板路径', elem_id='tec-template-'+key))
                                    instant_path_groups.append(path_group)
                                unit_mode = gr.Radio([('物理单位 · 使用校准','physical'),('像素单位 · 无校准（瞬态）','pixel')], value=t.get('unit_mode','physical'), label='出图单位')
                                with gr.Group(visible=t.get('unit_mode','physical')=='physical') as calibration_group:
                                    calibration = path_input(t.get('calibration_session',''), extensions=('.mat',), label='校准 Session MAT')
                                    read_cal = gr.Button('读取校准信息')
                                    with gr.Accordion('校准信息 · 只读', open=False) as cal_info_group:
                                        cal_info = gr.JSON(show_label=False)
                                unit_mode.change(lambda mode: gr.update(visible=mode == 'physical'),
                                                 unit_mode, calibration_group, queue=False)
                            with gr.Tab('图像与色标'):
                                with gr.Group(visible=t.get('export_mode','mean_four')=='instant_four') as instant_color_group:
                                    instant_scale_mode = gr.Radio([('全部工况统一色标','shared'),('按工况分别设置色标','per_case')], value=t.get('instant_scale_mode','per_case'), label='瞬态跨工况色标')
                                    gr.Markdown('各参数独立设置范围，整段序列固定色标。跨工况定量比较用统一色标；单工况播放可按工况分别设置。')
                                with gr.Group(visible=t.get('export_mode')=='instant_four' and 'vorticity' in t.get('instant_modes',['speed','u','v','vorticity']),elem_id='tec-vorticity-overlays') as overlay_group:
                                    overlay = t.get('vorticity_overlay',
                                                    'fixed' if t.get('vorticity_vectors', {}).get('enabled') else 'none')
                                    vort_vectors = gr.Radio([('无叠加', 'none'), *((label, key) for key, label in OVERLAY_LABELS.items())],
                                                            value=overlay, label='瞬态涡量图速度矢量')
                                    gr.Markdown('选择叠加后，每批先导出原涡量图，再导出带矢量的涡量图。')
                                    moving_config = t.get('moving_vectors', {})
                                    with gr.Group(visible=overlay == 'moving') as moving_style_group:
                                        with gr.Row():
                                            moving_skip = gr.Number(moving_config.get('skip',8), label='移动箭尾初始网格间隔', minimum=1, maximum=100, precision=0)
                                            moving_frames = gr.Number(moving_config.get('frame_step',1), label='相邻 DAT 的采集帧间隔',
                                                                      visible=t.get('unit_mode')=='pixel', minimum=1, precision=0)
                                            moving_seconds = gr.Number(moving_config.get('frame_dt_seconds'), label='相邻 DAT 的时间间隔（秒）',
                                                                       visible=t.get('unit_mode','physical')=='physical')
                                    vort_vectors.change(lambda mode: gr.update(visible=mode == 'moving'),
                                                        vort_vectors, moving_style_group, queue=False)
                                    unit_mode.change(lambda unit: (gr.update(visible=unit == 'pixel'), gr.update(visible=unit == 'physical')),
                                                     unit_mode, [moving_frames,moving_seconds], queue=False)
                                def refresh_overlay_visibility(mode,modes):
                                    instant=mode=='instant_four'
                                    return gr.update(visible=instant and 'vorticity' in (modes or [])),gr.update(visible=instant)
                                for trigger in (export_mode,instant_modes):
                                    trigger.change(refresh_overlay_visibility,[export_mode,instant_modes],[overlay_group,instant_color_group],queue=False)
                                with gr.Row():
                                    layout = gr.Dropdown([('独立图','independent'),('组合图','combined'),('独立图 + 组合图','both')], value=t.get('figure_layout','independent'), label='时均图排版', visible=t.get('export_mode','mean_four')=='mean_four')
                                    range_mode = gr.Dropdown([('手动色标','manual'),('自动抽样 5% · 稳健范围','auto_robust'),('自动抽样 5% · 全范围','auto_full')], value=t.get('mean_range_mode','manual'), label='时均色标方式', visible=t.get('export_mode','mean_four')=='mean_four')
                                with gr.Accordion('时均手动色标 JSON', open=False,
                                                  visible=t.get('export_mode','mean_four')=='mean_four' and t.get('mean_range_mode','manual')=='manual') as mean_ranges_group:
                                    ranges = gr.Code(json.dumps(t.get('mean_ranges',{}),indent=2), language='json', label='手动范围（自动外扩为 12 段，刻度为整数或 x.5）')
                                with gr.Accordion('瞬态固定色标', open=False,
                                                  visible=t.get('export_mode','mean_four')=='instant_four') as instant_ranges_group:
                                    instant_range_fields = []
                                    for key, title, fallback in [('magnitude','速度大小',[0,600]), ('u','U 速度',[-600,600]),
                                                                 ('v','V 速度',[-600,600]), ('vorticity','涡量',[-300,300])]:
                                        low, high_limit = t.get('instant_ranges', {}).get(key, fallback)
                                        with gr.Row():
                                            instant_range_fields.extend([
                                                gr.Number(low, label=f'{title}最小值', elem_id=f'tec-range-{key}-min'),
                                                gr.Number(high_limit, label=f'{title}最大值', elem_id=f'tec-range-{key}-max')])
                                def refresh_tec_fields(mode, modes, range_choice):
                                    mean = mode == 'mean_four'
                                    instant = mode == 'instant_four'
                                    return ([gr.update(visible=instant),gr.update(visible=mean),
                                             gr.update(visible=mean),gr.update(visible=mean),
                                             gr.update(visible=mean and range_choice=='manual'),
                                             gr.update(visible=instant)] +
                                            [gr.update(visible=instant and key in (modes or [])) for key in ('speed','u','v','vorticity')])
                                with gr.Row():
                                    normal = gr.Checkbox(t.get('png_normal',True), label='普通 PNG')
                                    width = gr.Number(t.get('width',1600), precision=0, label='普通版宽度 px')
                                    high = gr.Checkbox(t.get('png_high',True), label='高分辨 PNG')
                                    high_width = gr.Number(t.get('high_width',4000), precision=0, label='高分辨宽度 px')
                                visibility_outputs=[instant_group,common_template_group,layout,range_mode,mean_ranges_group,instant_ranges_group,*instant_path_groups]
                                for trigger in (export_mode,instant_modes,range_mode):
                                    trigger.change(refresh_tec_fields, inputs=[export_mode,instant_modes,range_mode], outputs=visibility_outputs, queue=False)

                            with gr.Tab('批次与高级设置'):
                                with gr.Row():
                                    limit = gr.Number(t.get('limit',0), precision=0, minimum=0, label='处理图片数')
                                    chunk = gr.Number(t.get('chunk_size',25), precision=0, label='批处理数')
                                    timeout = gr.Number(t.get('timeout_seconds',600), precision=0, label='超时时间')
                                    parallel_workers = gr.Number(t.get('parallel_workers',1),precision=0,minimum=0,maximum=32,label='并发进程数')
                                save_lpk = gr.Checkbox(t.get('save_lpk',False), label='同时保存 LPK')
                                with gr.Accordion('其他 Tecplot 参数 JSON', open=False):
                                    tec_extra = gr.Code(json.dumps({k:v for k,v in t.items() if k not in {'experiment_root','template','calibration_session','tecplot_exe','export_mode','figure_layout','mean_range_mode','mean_ranges','png_normal','png_high','width','high_width','limit','chunk_size','timeout_seconds','save_lpk','cases','instant_modes','instant_templates','instant_ranges','unit_mode','instant_scale_mode','vorticity_vectors','vorticity_overlay','moving_vectors','vorticity_particles','parallel_workers'}},ensure_ascii=False,indent=2), language='json', show_label=False)
                config_to_run=gr.Button('配置完成 → 进入运行工作站',variant='primary')
            with gr.Tab('03 · 运行工作站', id='console'):
                with gr.Row(equal_height=True,elem_id='run-columns'):
                    with gr.Column(scale=1,min_width=0,variant='panel',elem_id='piv-run'):
                        gr.Markdown('### PIVlab · 运行与项目')
                        piv_live=gr.HTML('<p>尚无项目。配置后保存或启动。</p>')
                        with gr.Row():
                            piv_save=gr.Button('保存项目 / 进度')
                            piv_pause=gr.Button('保存后暂停')
                            piv_cancel=gr.Button('取消任务', variant='stop')
                            piv_resume=gr.Button('继续所选 / 上次项目')
                        piv_message=gr.Textbox(label='PIVlab 操作消息',lines=2,interactive=False,visible=False)
                        with gr.Accordion('历史项目与运行日志',open=False,visible=False):
                            piv_projects=gr.Dropdown(label='已保存的 PIVlab 项目',choices=[],value=None)
                            piv_refresh=gr.Button('刷新项目')
                            piv_log=gr.Textbox(label='PIVlab 实时日志',lines=6,interactive=False)
                            piv_config=gr.File(label='项目配置下载',interactive=False)
                        with gr.Row():
                            check_piv = gr.Button('检查全部输入')
                            run_piv = gr.Button('运行 PIVlab 分析 + DAT 导出', variant='primary')
                    with gr.Column(scale=1,min_width=0,variant='panel',elem_id='tec-run'):
                        gr.Markdown('### Tecplot · 运行与出图')
                        tec_live=gr.HTML('<p>尚无项目。配置后保存或启动。</p>')
                        with gr.Row():
                            tec_save=gr.Button('保存项目 / 进度')
                            tec_pause=gr.Button('保存后暂停')
                            tec_cancel=gr.Button('取消任务', variant='stop')
                            tec_emergency=gr.Button('立即急停 · 丢弃本批',variant='stop')
                            tec_resume=gr.Button('继续所选 / 上次项目')
                        tec_message=gr.Textbox(label='Tecplot 操作消息',lines=2,interactive=False,visible=False)
                        with gr.Accordion('历史项目与运行日志',open=False,visible=False):
                            tec_projects=gr.Dropdown(label='已保存的 Tecplot 项目',choices=[],value=None)
                            tec_refresh=gr.Button('刷新项目')
                            tec_log=gr.Textbox(label='Tecplot 实时日志',lines=6,interactive=False)
                            tec_config_file=gr.File(label='项目配置下载',interactive=False)
                        with gr.Row():
                            plan = gr.Button('查看队列计划')
                            run_tec = gr.Button('开始 Tecplot 出图', variant='primary')
                        with gr.Accordion('结果浏览', open=False):
                            results_refresh = gr.Button('刷新所选工况结果')
                            results_gallery = gr.Gallery(label='最近修改的 24 张 PNG', columns=4, height=400)
                            result_files = gr.File(label='预览图下载', file_count='multiple', interactive=False)
                gr.Markdown('### 工作流控制台')
                with gr.Row(equal_height=True, elem_id='workflow-actions'):
                    run_all = gr.Button('连续运行：PIVlab → Tecplot', variant='primary', scale=1)
                    pause = gr.Button('保存后暂停', scale=1)
                    cancel = gr.Button('取消任务', variant='stop', scale=1)
                    emergency = gr.Button('Tecplot 立即急停',variant='stop',scale=1)
                    resume = gr.Button('继续上次任务', scale=1)
                status = gr.Textbox('就绪 · 等待选择工况', label='当前任务', interactive=False, elem_id='task-status')
                notice = gr.Textbox(label='操作消息', interactive=False)
                logs = gr.Textbox(label='实时运行日志', lines=10, max_lines=18, interactive=False, elem_id='console')
                log_download = gr.File(label='完整日志下载', interactive=False)
            from src.ui.video_ui import build_video_tab
            video_manager, video_outputs = build_video_tab(initial['root'], STORE, path_input, guarded)
            app.load(video_manager.panel, outputs=list(video_outputs))
            with gr.Tab('05 · 归档', id='archive'):
                gr.Markdown('### 清理生成数据\n清空所选 DAT / 结果目录中的文件，保留目录结构。`00_raw` 原始图片始终保留；运行中的工况请先暂停或急停。')
                archive_cases = gr.CheckboxGroup([], label='选择要归档的工况（可多选）')
                with gr.Row():
                    archive_dat = gr.Checkbox(True, label='删除 DAT（02_tecplot）')
                    archive_png = gr.Checkbox(True, label='删除结果图（03_result）')
                with gr.Row():
                    archive_refresh = gr.Button('刷新工况列表')
                    archive_run = gr.Button('删除并释放空间', variant='stop')
                archive_message = gr.Textbox(label='删除结果', lines=4, interactive=False)
        gr.HTML('<div><a href="./mit" target="_blank" rel="noopener noreferrer">Copyright &copy; 2026 · MIT License</a></div>',elem_id='workstation-copyright')
        timer = gr.Timer(2)

        controls = [root,selected,matlab,pivlab, max_images,clahe,clahe_size,contrast,roi_mode,roi_session,roi_path,roi_enabled,roi_start,roi_end,mask,mask_frame,windows,first_step,velocity,correlation,threshold,interpolate,median_filter,median_threshold,template,calibration,tec_exe,export_mode,layout,range_mode,ranges,normal,width,high,high_width,limit,chunk,timeout,save_lpk,tec_extra,instant_modes,*instant_paths,parallel_workers,vort_vectors,moving_skip,moving_frames,moving_seconds,*instant_range_fields,unit_mode,instant_scale_mode]

        def collect(base, *values):
            (r,sel,mat,piv, n,cl,cls,con,roi_kind,session,roi_filename,enabled,rs,re,ma,mf,win,fs,vel,corr,th,inter,med,med_th,
             tpl,cal,exe,mode,lay,rm,ran,norm,w,hi,hw,lim,ch,to,sl,tx,im,isp,iup,ivp,iwp,workers,
             vectors,motion_skip,motion_frames,motion_seconds,*range_values,units,scale_mode) = values
            result = copy.deepcopy(base)
            result.update(root=str(directory(r)), selected=sel, matlab=normalize_path(mat), pivlab=normalize_path(piv))
            integers = [n,cls,fs,w,hw,lim,ch,to,workers]
            if any(float(v) != int(v) for v in integers):
                raise ValueError('图像数、窗口、步长、尺寸、帧数与超时必须为整数。')
            parse_vector = lambda text: [int(x) for x in text.replace(',', ' ').split()]
            roi_filename = normalize_path(roi_filename)
            manual_roi = roi_kind == 'manual' and enabled and not roi_filename
            result['piv'].update(dict(
                maxImages=int(n),clahe=cl,claheSize=int(cls),autoContrast=con,
                roiSource=roi_kind, roiMaskSession=normalize_path(session), roiPath=roi_filename, roiEnabled=enabled,
                maskPath=normalize_path(ma), maskSourceFrame=mf, passWindows=parse_vector(win), firstStep=int(fs),
                velocityAuto=vel,imageCorrelation=corr,correlationThreshold=th,interpolate=inter,
                medianFilter=med,medianThreshold=med_th))
            if manual_roi:
                result['piv'].update(roiStart=parse_vector(rs), roiEnd=parse_vector(re))
            piv_job_parameters(result['piv'])
            if n < 0 or (n != 0 and n < 2):
                raise ValueError('图像数应为 0（全部）或至少 2。')
            previous_tec = base.get('tec', {})
            result['tec'] = normalized_tec(object_json(tx, 'Tecplot 参数')) | dict(experiment_root=result['root'],template=normalize_path(tpl),calibration_session=normalize_path(cal) if units=='physical' else '',tecplot_exe=normalize_path(exe),export_mode=mode,figure_layout=lay,mean_range_mode=rm,mean_ranges=normalize_ranges(object_json(ran,'色标')) if mode=='mean_four' and rm=='manual' else previous_tec.get('mean_ranges',{}),png_normal=norm,width=int(w),png_high=hi,high_width=int(hw),limit=int(lim),chunk_size=int(ch),timeout_seconds=int(to),save_lpk=sl,cases=tec_case_settings(previous_tec.get('cases', {})))
            if not norm and not hi:
                raise ValueError('请至少选择一档 PNG。')
            result['tec']['unit_mode'] = units
            result['tec']['instant_scale_mode'] = scale_mode
            if not 0<=workers<=32:raise ValueError('并发渲染进程应为 0–32；0 自动。')
            result['tec']['parallel_workers']=int(workers)
            overlay_active=mode=='instant_four' and 'vorticity' in (im or [])
            if vectors not in ('none', *OVERLAY_LABELS):
                raise ValueError('请选择一种涡量速度矢量叠加方式。')
            overlay = vectors if overlay_active else 'none'
            result['tec']['vorticity_overlay'] = overlay
            vector_style=dict(previous_tec.get('vorticity_vectors', {}))
            if overlay == 'fixed':
                vector_style.pop('regions', None)
                vector_style['sampling_mode'] = 'grid'
            vector_style.pop('uniform_length',None)
            result['tec']['vorticity_vectors']=vector_style | dict(length_mode='relative',enabled=overlay == 'fixed')
            motion = dict(previous_tec.get('moving_vectors', {}))
            if overlay == 'moving':
                motion.update(skip=motion_skip, frame_step=motion_frames, frame_dt_seconds=motion_seconds)
            result['tec']['moving_vectors'] = motion
            remove_tracer_settings(result['tec'])
            if overlay == 'moving':
                from src.tecplot.moving_vectors import settings as moving_settings
                moving_settings(motion, units)
            if units == 'pixel' and mode == 'mean_four':
                raise ValueError('像素模式当前用于瞬态出图。')
            fixed_ranges = previous_tec.get('instant_ranges', {})
            if mode == 'instant_four':
                fixed_ranges = normalize_ranges(dict(zip(('magnitude','u','v','vorticity'),
                                                          zip(range_values[::2], range_values[1::2]))), unit_mode=units)
            result['tec'].update(instant_modes=im, instant_templates={key:normalize_path(value) for key,value in zip(('speed','u','v','vorticity'),(isp,iup,ivp,iwp)) if normalize_path(value)}, instant_ranges=fixed_ranges)
            if mode=='instant_four' and not im:
                raise ValueError('请至少勾选一个瞬态参数。')
            if mode=='instant_four':
                paths=result['tec']['instant_templates']
                for key in im:
                    if not paths.get(key):
                        raise ValueError(f'请选择 {key.upper()} 的 LPK 模板路径。')
                result['tec']['template']=next(paths[key] for key in ('speed','u','v','vorticity') if key in im)

            return result

        def scan_ui(r, current):
            rows = scan(r)
            resolved = str(directory(r))
            if resolved not in app.allowed_paths:
                app.allowed_paths.append(resolved)
            names = [row[0] for row in rows]
            keep = names if current is None else [name for name in current if name in names]
            MANAGER.refresh_cases(resolved, keep, rows)
            stamp = datetime.now().astimezone().strftime('%Y-%m-%d %H:%M:%S')
            message = f'**{len(rows)} 个有图像的工况** · {sum(x[1] for x in rows)} 张图像 · {sum(x[2] for x in rows)} 帧 DAT · {sum(x[3] for x in rows)} 张出图 PNG\n\n实时扫描时间：`{stamp}`'
            return rows, gr.update(choices=names,value=keep), message

        def clean_empty_ui(r):
            from src.core.services import delete_empty_case_folders
            result = delete_empty_case_folders(r)
            rows, choices, summary = scan_ui(r, [])
            return rows, choices, result + '\n' + summary

        def entries(value):
            directory_path=directory(value)
            children=sorted(directory_path.iterdir(),key=lambda p:(not p.is_dir(),p.name.lower()))
            return str(directory_path),gr.update(choices=[(('目录 · ' if p.is_dir() else '文件 · ')+p.name,str(p)) for p in children],value=None)
        for index,(box,choose,kind,extensions) in enumerate(path_bindings):
            def browse(current,base,index=index,kind=kind):
                candidate=Path(normalize_path(current) or normalize_path(base))
                if not candidate.is_absolute():candidate=Path(normalize_path(base))/candidate
                if not candidate.is_dir():candidate=candidate.parent
                if not candidate.is_dir():candidate=Path.home()
                folder,choices=entries(str(candidate))
                return index,gr.update(visible=True),f'### {path_bindings[index][0].label} · 网页选择',folder,choices
            if kind == 'directory':
                choose.click(guarded(browse),[box,root],[browser_target,path_browser,browser_title,browser_dir,browser_entries])
        browser_go.click(guarded(entries),browser_dir,[browser_dir,browser_entries])
        browser_up.click(guarded(lambda d:entries(str(directory(d).parent))),browser_dir,[browser_dir,browser_entries])
        browser_enter.click(guarded(lambda value:entries(value)),browser_entries,[browser_dir,browser_entries])
        browser_cancel.click(lambda:gr.update(visible=False),outputs=path_browser)
        def use_path(target,folder,value):
            outputs=[gr.skip() for _ in path_bindings]
            box,_,kind,extensions=path_bindings[target]
            outputs[target]=checked_path(folder if kind=='directory' else value,kind,extensions)
            return [gr.update(visible=False),*outputs]
        browser_use.click(guarded(use_path),[browser_target,browser_dir,browser_entries],[path_browser,*[binding[0] for binding in path_bindings]])

        def refresh_workstation_ui(r, current):
            scanned = scan_ui(r, current)
            return (*scanned, *MANAGER.panel('pivlab'), *MANAGER.panel('tecplot'),
                    *MANAGER.snapshot(), '', '')
        refresh.click(guarded(refresh_workstation_ui), [root,selected],
                      [overview,selected,summary,piv_live,piv_log,piv_config,
                       tec_live,tec_log,tec_config_file,status,logs,roi_image,log_download,
                       piv_message,tec_message])
        clean_empty.click(guarded(clean_empty_ui), root, [overview,selected,summary])
        root.input(lambda: ([], gr.update(choices=[],value=[]), '目录已修改，按回车读取工况。'), outputs=[overview,selected,summary])
        root.submit(guarded(scan_ui), [root,selected], [overview,selected,summary])
        select_all.click(guarded(lambda r: scan_ui(r, None)), root, [overview,selected,summary])
        clear_all.click(lambda: [], outputs=selected)
        selected.change(MANAGER.update_case_selection, [root,selected], outputs=[], queue=False)
        folder_inputs = [date,angle,start,maximum,step,repeats,modes,output,config_dir]
        preview_folders.click(guarded(folder_preview), folder_inputs, folder_tree)

        def generate_ui(*args):
            s = settings_for_folders(*args)
            made, skipped = folders.generate(s)
            return str(s.output / s.date), folder_preview(*args), f'生成完成：新建 {made} 个目录，保留 {skipped} 个已有目录。已重新读取工况；空目录会在导入图片并刷新后显示。', gr.update(choices=[],value=[])
        generate.click(guarded(generate_ui),folder_inputs,[root,folder_tree,notice,selected]).success(
            guarded(scan_ui),[root,selected],[overview,selected,summary])

        def persist_ui(base,*args):
            s = collect(base,*args)
            save_settings(s)
            return s, '全部参数已保存。', str(STORE/'settings.json')
        save.click(guarded(persist_ui),[state,*controls],[state,notice,saved_file])

        def launch(kind):
            def fn(base,*args):
                s = collect(base,*args)
                message = MANAGER.start(s,kind)
                save_settings(s)
                return s,message,gr.update()
            return guarded(fn)
        for button,kind in [(check_piv,'检查输入'),(preview_roi,'预览 ROI / Mask'),(run_piv,'PIVlab 分析'),(plan,'Tecplot 计划'),(run_tec,'Tecplot 出图'),(run_all,'完整流程')]:
            if button is None: continue
            button.click(launch(kind),[state,*controls],[state,notice,tabs], concurrency_limit=1, concurrency_id='launch')
        for engine,save_button,pause_button,resume_button,refresh_button,projects,message,live,live_log,config_file in [
            ('pivlab',piv_save,piv_pause,piv_resume,piv_refresh,piv_projects,piv_message,piv_live,piv_log,piv_config),
            ('tecplot',tec_save,tec_pause,tec_resume,tec_refresh,tec_projects,tec_message,tec_live,tec_log,tec_config_file)]:
            def save_project(base,*args,engine=engine):
                if MANAGER.busy():return base,MANAGER.save_progress(engine)
                settings=collect(base,*args)
                result=MANAGER.start(settings,'PIVlab 分析' if engine=='pivlab' else 'Tecplot 出图',run=False)
                save_settings(settings)
                return settings,result
            save_button.click(guarded(save_project),[state,*controls],[state,message]).success(
                lambda engine=engine:gr.update(choices=MANAGER.projects(engine),value=MANAGER.current['folder']),outputs=projects)
            pause_button.click(guarded(lambda engine=engine:MANAGER.pause(engine)),outputs=message,queue=False)
            def resume_project(value,workers,engine=engine):
                return MANAGER.resume(engine,value,workers=workers)
            resume_button.click(guarded(resume_project),[projects,parallel_workers],message)
            refresh_button.click(lambda engine=engine:gr.update(choices=MANAGER.projects(engine)),outputs=projects)
            timer.tick(guarded(lambda engine=engine:MANAGER.panel(engine)),outputs=[live,live_log,config_file],queue=False)
            app.load(lambda engine=engine:gr.update(choices=MANAGER.projects(engine)),outputs=projects)
            timer.tick(lambda engine=engine:gr.update(choices=MANAGER.projects(engine)),outputs=projects,queue=False)

        piv_cancel.click(guarded(lambda:MANAGER.cancel('pivlab')),outputs=piv_message,queue=False)
        tec_cancel.click(guarded(lambda:MANAGER.cancel('tecplot')),outputs=tec_message,queue=False)
        tec_emergency.click(guarded(MANAGER.emergency_stop),outputs=tec_message,queue=False)

        def prepare_run_page(base,*values):
            settings=collect(base,*values)
            save_settings(settings)
            return settings,gr.update(selected='console'),'参数已保存；请确认工况后在独立运行框中检查或启动。'
        config_to_run.click(guarded(prepare_run_page),[state,*controls],[state,tabs,notice])
        pause.click(guarded(MANAGER.pause),outputs=notice,queue=False)
        cancel.click(guarded(MANAGER.cancel),outputs=notice,queue=False)
        emergency.click(guarded(MANAGER.emergency_stop),outputs=notice,queue=False)
        resume.click(guarded(lambda workers:MANAGER.resume(workers=workers)),parallel_workers,outputs=notice)
        def snapshot_with_preview(current_image):
            status_value, log_value, image_value, download_value = MANAGER.snapshot()
            if image_value and current_image:
                try:
                    if Path(image_value).stat().st_mtime_ns <= Path(current_image).stat().st_mtime_ns:
                        image_value = None
                except OSError:
                    pass
            return status_value, log_value, image_value or gr.skip(), download_value
        timer.tick(snapshot_with_preview,inputs=roi_image,outputs=[status,logs,roi_image,log_download],queue=False)

        def calibration_ui(r,value,unit):
            from src.tecplot.calibration_info import read_calibration_info
            if unit != 'physical':
                return None, gr.update(open=False)
            value = normalize_path(value)
            path = Path(value)
            if not value:
                raise ValueError('请填写校准 Session MAT。')
            info = read_calibration_info(path if path.is_absolute() else directory(r)/path, STORE/'calibration_cache')
            return info, gr.update(open=True)
        read_cal.click(guarded(calibration_ui), [root,calibration,unit_mode], [cal_info,cal_info_group])

        def gallery_ui(r,sel):
            base = directory(r)
            paths = []
            for name in sel:
                case = (base/name).resolve()
                if case.parent != base:
                    raise ValueError('非法工况路径。')
                paths.extend(iter_result_pngs(stage_path(case,'results')))
            paths = sorted(paths,key=lambda p:p.stat().st_mtime,reverse=True)[:24]
            return [(str(p),str(p.relative_to(base))) for p in paths], [str(p) for p in paths]
        results_refresh.click(guarded(gallery_ui),[root,selected],[results_gallery,result_files])

        def archive_choices(r):
            names = [row[0] for row in scan(r)]
            return gr.update(choices=names, value=[])

        def archive_ui(r, names, dat, png):
            from src.core.services import archive_case_artifacts
            message, count = archive_case_artifacts(r, names, dat, png)
            rows, selected_update, summary = scan_ui(r, [])
            return message, gr.update(choices=[row[0] for row in rows], value=[]), rows, selected_update, summary

        archive_refresh.click(guarded(archive_choices), root, archive_cases)
        archive_run.click(guarded(archive_ui), [root,archive_cases,archive_dat,archive_png],
                          [archive_message,archive_cases,overview,selected,summary])
        selected.change(lambda names: gr.update(value=list(names or [])), selected, archive_cases)
        app.load(guarded(archive_choices), root, archive_cases)
        app.load(guarded(lambda r: scan_ui(r, initial.get('selected', []))),root,[overview,selected,summary])
    with app.route('MIT License', '/mit', show_in_navbar=False):
        gr.Markdown('[← 返回工作站](./)\n\n# MIT License\n\n' + MIT_TEXT, elem_id='mit-license')
        load_appearance(app, STORE)
    return app


def startup_allowed_paths():
    paths = [str(STORE)]
    saved_root = load_settings()['root']
    try:
        root = directory(saved_root)
    except (ValueError, OSError):
        # The page can still open so the user can select an available directory.
        return paths
    return paths + [str(root)]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port',type=int,default=int(os.environ.get('GRADIO_SERVER_PORT', '7860')))
    parser.add_argument('--no-browser',action='store_true')
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error('--port must be 1..65535')
    record = STORE / 'server.json'
    existing = existing_server(args.port, record)
    if existing:
        print(f'工作站已运行，复用现有服务：{existing}', flush=True)
        if not args.no_browser:
            webbrowser.open(existing)
        return 0
    app = build_app().queue()
    styles = style_options() if styles_at_launch() else {}
    allowed_paths = startup_allowed_paths()
    for port in available_ports(args.port):
        try:
            _, url, _ = app.launch(server_name='127.0.0.1', server_port=port, share=False,
                                   inbrowser=False, prevent_thread_lock=True,
                                   allowed_paths=allowed_paths, **styles)
        except OSError as exc:
            # A concurrent process may bind a port after our probe. Only retry
            # this specific bind error; other failures must remain visible.
            if 'Cannot find empty port' not in str(exc):
                raise
            existing = existing_server(port, record)
            if existing:
                if not args.no_browser:
                    webbrowser.open(existing)
                print(f'工作站已运行：{existing}', flush=True)
                return 0
            continue
        from src.tecplot.task_store import atomic_json
        atomic_json(record, dict(port=port, url=url, pid=os.getpid()))
        print(f'工作站地址：{url}', flush=True)
        if port != args.port:
            print(f'端口 {args.port} 已被占用，已自动切换到 {port}。', flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        app.block_thread()
        return 0
    raise OSError(f'端口 {args.port} 起的 100 个候选端口均不可用。')


if __name__ == '__main__':
    raise SystemExit(main())
