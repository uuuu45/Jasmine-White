"""Launch the original desktop editor; retain the workstation's native MAT form."""
from pathlib import Path
import gradio as gr

from src.pivlab.desktop_bridge import DesktopBridge, apply_result


def build_mask_pro(store, root, selected, initial, guarded, workflow_outputs, preview_image):
    roi_mode, roi_session, mask_frame = workflow_outputs
    bridge = DesktopBridge(store)
    state = gr.State({})
    with gr.Group(elem_id='mask-pro-extension'):
        open_button = gr.Button('启动ROI编辑器', variant='primary')
        message = gr.Markdown(visible=False)
        files = gr.File(label='本次桌面结果 · MAT / 可编辑 JSON', file_count='multiple', visible=False)
        timer = gr.Timer(1, active=False)

    def start(experiment, names, mode, mat):
        folder = bridge.start(experiment, names, mat if mode == 'session' else '')
        return dict(folder=str(folder), sequence=0), '桌面编辑器已启动。应用后自动读取 MAT；关闭且未应用不会改变配置。', gr.Timer(active=True)

    def poll(current, experiment, names):
        if not current.get('folder'): return (gr.skip(),) * 8
        folder = current['folder']
        try:
            result = bridge.consume(folder, experiment, names, current['sequence'])
            if result is not None:
                apply_result(result, store)
                return (dict(current, sequence=result['sequence']), 'session', result['workflow_mat'], 1,
                        '已应用桌面 ROI / Mask，MAT 已作为预处理输入保存。预览结果已更新。',
                        gr.update(value=[result['mat'], result['project']], visible=True),
                        gr.Timer(active=not bridge.finished(folder)), result['preview'])
            if bridge.finished(folder):
                code = bridge.exit_code(folder)
                if code:
                    log = Path(folder) / 'desktop.log'
                    detail = log.read_text(encoding='utf-8', errors='replace')[-1500:] if log.exists() else ''
                    return (gr.skip(), gr.skip(), gr.skip(), gr.skip(),
                            f'桌面编辑器异常退出（错误码 {code}），未自动替换 MAT。\n\n```text\n{detail}\n```',
                            gr.update(value=[str(log)] if log.exists() else None, visible=log.exists()), gr.Timer(active=False), gr.skip())
                return (gr.skip(), gr.skip(), gr.skip(), gr.skip(),
                        '桌面窗口已关闭；工作流保留最近一次应用的 MAT。未应用的编辑不会进入工作流。',
                        gr.skip(), gr.Timer(active=False), gr.skip())
            return (gr.skip(),) * 8
        except (OSError, ValueError, KeyError, TypeError) as exc:
            gr.Warning(str(exc))
            try:
                result = bridge.read(folder)
                download = gr.update(value=[result['mat'], result['project']], visible=True) if result else gr.skip()
            except (OSError, ValueError, KeyError, TypeError):
                download = gr.skip()
            return (gr.skip(), gr.skip(), gr.skip(), gr.skip(), f'未应用桌面结果：{exc}', download, gr.Timer(active=False), gr.skip())

    open_button.click(guarded(start), [root, selected, roi_mode, roi_session], [state, message, timer],
                      concurrency_id='mask-desktop', concurrency_limit=1)
    timer.tick(poll, [state, root, selected], [state, roi_mode, roi_session, mask_frame, message, files, timer, preview_image],
               concurrency_id='mask-desktop', concurrency_limit=1, show_progress='hidden', api_name=False)
