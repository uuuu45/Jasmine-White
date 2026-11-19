"""Appearance dialog: light/dark surfaces, local wallpapers and timed white mode."""
import json
import gradio as gr

from src.ui.appearance import AppearanceStore, DEFAULTS, LAYOUTS, MODES
from src.ui.extensions import ExtensionStore

CSS = """
#appearance-open {width:auto!important;flex:0 0 auto!important;min-width:120px!important;min-height:44px;font-size:16px;padding:10px 24px;}
#appearance-open[aria-expanded='true'] {border-color:var(--button-primary-border-color);}
#appearance-modal {
 position:fixed;top:var(--appearance-top,12px);right:var(--appearance-right,12px);
 width:min(440px,calc(100vw - 24px))!important;z-index:1100;
 background:var(--block-background-fill)!important;border:1px solid var(--border-color-primary);
 border-radius:var(--block-radius);box-shadow:0 8px 30px #0003;overflow:hidden;
}
#appearance-content {
 display:grid!important;grid-template-rows:auto minmax(0,1fr);gap:0!important;
 min-width:0!important;max-height:calc(100dvh - var(--appearance-top,12px) - 12px);
}
#appearance-header,#appearance-footer {padding:10px 14px;align-items:center;flex-wrap:nowrap!important;}
#appearance-header {border-bottom:1px solid var(--border-color-primary);}
#appearance-footer {border-top:1px solid var(--border-color-primary);justify-content:flex-end;}
#appearance-header h3 {margin:0;font-size:16px;}
#appearance-body {min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:12px 14px;gap:10px!important;}
#appearance-body > * {flex-shrink:0!important;}
#appearance-body .tab-nav button {font-size:14px!important;padding:8px 12px!important;}
#appearance-body .gap {gap:8px;}
#appearance-preview {max-height:105px;}
#workstation-wallpaper {position:fixed;inset:0;z-index:0;pointer-events:none;background-color:#fff;background-position:center;}
html[data-wallpaper='true'] body,html[data-wallpaper='true'] gradio-app {background:transparent!important;}
html[data-wallpaper='true'] gradio-app {position:relative;z-index:1;}
html[data-wallpaper='true'] .gradio-container {position:relative;min-height:100vh;background:rgba(255,255,255,var(--appearance-panel))!important;}
html.dark[data-wallpaper='true'] .gradio-container {background:rgba(16,19,24,var(--appearance-panel))!important;}
"""

# Runs in the browser even when Python is busy. The interval reads fresh local time,
# so a suspended browser also catches up on focus/visibility changes.
APPLY_JS = """(settings) => {
 if(typeof settings==='string')settings=JSON.parse(settings);
 if(!settings?.white_start)return [];
 const previous=window.cavityAppearance;
 if(previous) {clearInterval(previous.timer);document.removeEventListener('visibilitychange',previous.apply);window.removeEventListener('focus',previous.apply);}
 let layer=document.getElementById('workstation-wallpaper');
 if(!layer) {layer=document.createElement('div');layer.id='workstation-wallpaper';layer.setAttribute('aria-hidden','true');document.body.prepend(layer);}
 Object.assign(layer.style,{position:'fixed',inset:'0',zIndex:'0',pointerEvents:'none'});
 const minutes=t=>{const [h,m]=t.split(':').map(Number);return h*60+m;};
 let lastWhite;
 const apply=()=>{
  const now=new Date(),current=now.getHours()*60+now.getMinutes();
  const start=minutes(settings.white_start),end=minutes(settings.white_end);
  const white=settings.white_schedule&&(start<end ? current>=start&&current<end : current>=start||current<end);
  if(white===lastWhite)return;lastWhite=white;
  const dark=!white&&settings.mode==='深色',wallpaper=!white&&settings.background&&!!settings.url;
  for(const node of [document.documentElement,document.body,document.querySelector('gradio-app')]) {if(node)node.classList.toggle('dark',dark);}
  document.body.style.setProperty('background',dark?'#101318':'#fff','important');
  const app=document.querySelector('gradio-app');
  if(app){app.style.setProperty('background','transparent','important');app.style.position='relative';app.style.zIndex='1';}
  const container=document.querySelector('.gradio-container');
  if(container){container.style.setProperty('background',wallpaper?`rgba(${dark?'16,19,24':'255,255,255'},${settings.panel_opacity/100})`:(dark?'#101318':'#fff'),'important');container.style.minHeight='100vh';}
  document.documentElement.dataset.wallpaper=String(wallpaper);
  document.documentElement.style.setProperty('--appearance-panel',String(settings.panel_opacity/100));
  layer.style.display=wallpaper?'block':'none';
  const tint=dark?'0,0,0':'255,255,255';
  layer.style.backgroundImage=wallpaper?`linear-gradient(rgba(${tint},${settings.veil/100}),rgba(${tint},${settings.veil/100})),url(${JSON.stringify(settings.url)})`:'none';
  layer.style.backgroundColor=dark?'#101318':'#fff';
  layer.style.backgroundSize=settings.size==='stretch'?'100% 100%':(settings.size==='tile'||settings.size==='center'?'auto':settings.size);
  layer.style.backgroundRepeat=settings.size==='tile'?'repeat':'no-repeat';
  layer.style.backgroundPosition=`${settings.position_x}% ${settings.position_y}%`;
 };
 apply();document.addEventListener('visibilitychange',apply);window.addEventListener('focus',apply);
 window.cavityAppearance={apply,timer:setInterval(apply,1000)};
 return [];
}"""

OPEN_PANEL_JS = """async () => {
 const trigger = document.getElementById('appearance-open');
 let panel = document.getElementById('appearance-modal');
 for (let frame = 0; !panel && frame < 30; frame++) {
  await new Promise(requestAnimationFrame);
  panel = document.getElementById('appearance-modal');
 }
 if (!panel || !trigger) return [];
 window.closeCavityAppearancePanel?.(false);
 panel.setAttribute('role', 'dialog');
 panel.setAttribute('aria-label', '设置');
 trigger.setAttribute('aria-expanded', 'true');
 trigger.setAttribute('aria-controls', panel.id);
 const position = () => {
  const rect = trigger.getBoundingClientRect();
  const top = Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - 220));
  panel.style.setProperty('--appearance-top', top + 'px');
  const right = document.documentElement.clientWidth - rect.right;
  panel.style.setProperty('--appearance-right', Math.max(12, right) + 'px');
 };
 const close = document.getElementById('appearance-close');
 const onKey = event => {
  if (event.key === 'Escape' && (panel.contains(event.target) || event.target === trigger)) {
   event.preventDefault();
   close?.click();
  }
 };
 window.closeCavityAppearancePanel = (restoreFocus = true) => {
  window.removeEventListener('resize', position);
  window.removeEventListener('scroll', position, true);
  document.removeEventListener('keydown', onKey);
  trigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus) trigger.focus({preventScroll: true});
  delete window.closeCavityAppearancePanel;
 };
 position();
 window.addEventListener('resize', position);
 window.addEventListener('scroll', position, true);
 document.addEventListener('keydown', onKey);
 close?.focus({preventScroll: true});
 return [];
}"""

CLOSE_PANEL_JS = """() => {
 window.closeCavityAppearancePanel?.();
 return [];
}"""

APPLY_AND_CLOSE_JS = f"""(settings) => {{
 ({APPLY_JS})(settings);
 return ({CLOSE_PANEL_JS})();
}}"""


def load_appearance(app, store_dir):
    store = AppearanceStore(store_dir)
    payload = gr.Textbox(json.dumps(store.payload(store.load())), visible=False)
    app.load(lambda: json.dumps(store.payload(store.load())), outputs=payload, queue=False).then(None, payload, [], js=APPLY_JS, queue=False)
    return payload


def build_appearance(app, store_dir, open_button, guarded, mask_pro_enabled=False):
    store = AppearanceStore(store_dir)
    extensions = ExtensionStore(store_dir)
    settings = store.load()
    fields = list(DEFAULTS)

    def choices():
        # Names do not contain original file paths or user-supplied markup.
        return [('背景 '+name[:8], name) for name in store.images()]

    def preview(name):
        return str(store.image_path(name)) if name else None

    def preview_update(name):
        return gr.update(value=preview(name), visible=bool(name))

    payload = load_appearance(app, store_dir)
    with gr.Column(visible=False, min_width=0, elem_id='appearance-modal') as modal:
        with gr.Column(min_width=0, elem_id='appearance-content'):
            with gr.Row(elem_id='appearance-header'):
                gr.Markdown('### 设置', padding=False)
                close = gr.Button('关闭', size='sm', scale=0, min_width=54, elem_id='appearance-close')
            with gr.Column(min_width=0, elem_id='appearance-body'):
                with gr.Tabs():
                    with gr.Tab('背景设置'):
                        mode = gr.Radio(MODES, value=settings['mode'], label='界面颜色', container=False)
                        enabled = gr.Checkbox(settings['background'], label='启用图片背景', container=False)
                        with gr.Row():
                            selected = gr.Dropdown(choices(), value=settings['selected'] or None, label='本地背景库')
                        with gr.Row():
                            upload = gr.UploadButton('添加图片', size='sm', file_types=['.png', '.jpg', '.jpeg', '.webp', '.bmp'])
                            delete = gr.Button('删除副本', size='sm', interactive=bool(settings['selected']))
                        image = gr.Image(preview(settings['selected']), show_label=False, height=96,
                                         visible=bool(settings['selected']), interactive=False,
                                         show_download_button=False, show_fullscreen_button=False, elem_id='appearance-preview')
                        message = gr.Markdown(padding=False)
                        with gr.Accordion('图片显示与透明度', open=False):
                            layout = gr.Dropdown(list(LAYOUTS), value=settings['layout'], label='图片显示方式')
                            veil = gr.Slider(0, 100, value=settings['veil'], step=1, label='背景遮罩（%）')
                            x = gr.Slider(0, 100, value=settings['position_x'], step=1, label='水平位置（%）')
                            y = gr.Slider(0, 100, value=settings['position_y'], step=1, label='垂直位置（%）')
                            opacity = gr.Slider(0, 100, value=settings['panel_opacity'], step=1, label='工作区底色不透明度（%）')
                        schedule = gr.Checkbox(settings['white_schedule'], label='定时纯白', container=False)
                        with gr.Row(visible=settings['white_schedule']) as times:
                            start = gr.Textbox(settings['white_start'], label='开始 HH:MM', min_width=0)
                            end = gr.Textbox(settings['white_end'], label='结束 HH:MM', min_width=0)
                        gr.Markdown('按本机时间每日切换，支持跨午夜。', padding=False)
                        with gr.Row(elem_id='appearance-footer'):
                            save = gr.Button('保存并应用', variant='primary', size='sm', scale=0, min_width=112)
                    with gr.Tab('扩展设置'):
                        mask_pro = gr.Checkbox(extensions.mask_pro_enabled(), label='启用 Mask Pro',
                                               info='在 PIVlab 的「ROI 与 Mask」页加载 Mask Pro 编辑器。')
                        extension_status = gr.Markdown()

    controls = [mode, enabled, selected, layout, x, y, veil, opacity, schedule, start, end]
    assert len(controls) == len(fields)

    def values(args):
        result = dict(zip(fields, args))
        result['selected'] = result['selected'] or ''
        return result

    def extension_message(next_enabled):
        active = '已启用' if mask_pro_enabled else '已停用'
        text = f'当前工作站：{active}。'
        if next_enabled != mask_pro_enabled:
            future = '启用' if next_enabled else '停用'
            text += f' 已保存，退出并重新启动工作站后{future}。'
        return text

    def save_extension(value):
        extensions.set_mask_pro(value)
        return extension_message(value) + (' 设置已保存。' if value == mask_pro_enabled else '')

    mask_pro.input(guarded(save_extension), mask_pro, extension_status, queue=False)

    def open_appearance():
        current = store.load()
        name = current['selected']
        next_enabled = extensions.mask_pro_enabled()
        return [gr.update(visible=True), *[gr.update(value=name or None, choices=choices())
                if k == 'selected' else current[k] for k in fields], preview_update(name),
                gr.update(interactive=bool(name)), gr.update(visible=current['white_schedule']), '',
                next_enabled, extension_message(next_enabled)]

    def save_appearance(*args):
        current = store.save(values(args))
        return json.dumps(store.payload(current)), gr.update(visible=False)

    def add_background(source, *args):
        if not source:
            raise ValueError('请先选择背景图片。')
        name = store.add(source)
        current = values(args)
        current.update(selected=name, background=True)
        current = store.save(current)
        return (gr.update(choices=choices(), value=name), True, preview_update(name),
                json.dumps(store.payload(current)), None, '背景已添加。', gr.update(interactive=True))

    def switch_background(name):
        current = store.load()
        if name:
            current.update(selected=name, background=True)
            current = store.save(current)
        return preview_update(name), current['background'], json.dumps(store.payload(current)), gr.update(interactive=bool(name))

    def delete_background(name):
        current = store.delete(name)
        name = current['selected']
        return (gr.update(choices=choices(), value=name or None), current['background'], preview_update(name),
                json.dumps(store.payload(current)), '背景副本已删除。', gr.update(interactive=bool(name)))

    open_button.click(
        guarded(open_appearance), outputs=[modal, *controls, image, delete, times, message, mask_pro, extension_status],
        queue=False, show_progress='hidden',
    ).success(None, [], [], js=OPEN_PANEL_JS, queue=False)
    close.click(lambda: gr.update(visible=False), outputs=modal, queue=False,
                js=CLOSE_PANEL_JS, show_progress='hidden')
    schedule.input(lambda active: gr.update(visible=active), inputs=schedule, outputs=times, queue=False)
    save.click(guarded(save_appearance), controls, [payload, modal], queue=False, show_progress='hidden').success(
        None, payload, [], js=APPLY_AND_CLOSE_JS, queue=False,
    )
    upload.upload(guarded(add_background), [upload, *controls], [selected, enabled, image, payload, upload, message, delete],
                  queue=False).success(None, payload, [], js=APPLY_JS, queue=False)
    selected.input(guarded(switch_background), selected, [image, enabled, payload, delete],
                   queue=False).success(None, payload, [], js=APPLY_JS, queue=False)
    delete.click(guarded(delete_background), selected, [selected, enabled, image, payload, message, delete],
                 queue=False).success(None, payload, [], js=APPLY_JS, queue=False)
