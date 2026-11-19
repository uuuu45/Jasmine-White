# Gradio 逻辑参考

快照来自 `E:\Project\mask_pro`，Git 提交 `0da7894`。源码、源码内资源、入口、依赖清单、README 和许可证位于 `mask_pro/`。实际实验数据、运行状态、虚拟环境、构建输出、Git 元数据与测试保留在源项目。

| Jasmine White 区域 | Gradio 参考位置 |
| --- | --- |
| 页面与回调 | `mask_pro/src/ui/app.py` 的 `build_app` |
| 实验准备与工况管理 | `mask_pro/src/core/directories/generator.py` 及 `mask_pro/src/core/services.py` 的 `folder_preview`、`scan` |
| PIVlab 参数和调用 | `mask_pro/src/core/services.py` 的 `piv_job_parameters`、`piv_payload`，以及 `mask_pro/src/pivlab/matlab/` |
| ROI 与 Mask | `mask_pro/src/ui/mask_pro_ui.py`、`mask_pro/src/pivlab/desktop_bridge.py` 和 `mask_pro/src/pivlab/mask_pro/` |
| Tecplot 参数与执行 | `mask_pro/src/core/services.py` 的 `tec_config` 和 `mask_pro/src/tecplot/` |
| 运行工作站 | `mask_pro/src/core/services.py` 的 `TaskManager`，以及 `mask_pro/src/tecplot/tecplot_queue.py` |
| 图像转视频 | `mask_pro/src/ui/video_ui.py` 和 `mask_pro/src/media/` |
| 归档清理 | `mask_pro/src/core/services.py` 的 `archive_case_artifacts`、`delete_empty_case_folders` |
| 背景与插件 | `mask_pro/src/ui/appearance_ui.py`、`mask_pro/src/ui/appearance.py`、`mask_pro/src/ui/extensions.py` |

后续接入时，以原版服务和工具适配器的实际输入输出为依据。先核对目录、任务、ROI/Mask 和保存版本的数据契约，再定前端调用接口。清理动作还需按 Jasmine White 技术文档补齐清理计划、用户确认及执行前复核。此快照供阅读和迁移，前端没有调用它。

实验准备的目录预览和生成已按快照中的规则移植到 `src-tauri/src/experiment.rs`。工况递归扫描与安全空目录清理已移植到 `src-tauri/src/conditions.rs`。Jasmine White 的扫描为只读，并将已识别的无图工况列入可筛选结果。
