# Jasmine White · 项目交接

交接日期 2026-11-21。Jasmine White 是用于管理 PIV 实验的 Windows 桌面应用。当前版本为 `2.0.0`，采用 Tauri 2、React、TypeScript 和 Rust。桌面应用启动后进入「实验准备」。

## 当前可用功能

| 模块 | 交接状态 |
| --- | --- |
| 实验准备 | 可选实验父目录、校验参数、预览目录树、创建目录并设为当前实验。预览和生成共用规则，生成可重试并保留已有数据。 |
| 工况管理 | 可扫描当前实验或打开已有实验，按工况统计原图、DAT 和发布 PNG。支持搜索、筛选、排序、分页、批量选择，以及原图翻页、帧号跳转和悬停放大。清理仅适用于选中的空工况。 |
| 参数配置 | 支持预处理预览及 MAT 参数、原生 ROI / Mask、FFT 多轮窗口与重叠率、单对矢量试算，以及 Tecplot 配置校验和保存。 |
| 运行工作站 | 支持 MATLAB / PIVlab 批量预处理，以及通过 Python 矢量试算 DLC 分析图像序列、观看进度和首对矢量、导出 MAT。 |
| 图像转视频 | 可扫描 Raw 原图与 Tecplot 瞬态序列、抽帧、配置播放帧率并通过 FFmpeg 批量导出 H.264 MP4。 |
| 实验归档 | 已有页面布局。 |
| 设置 | 支持主题切换、内置资源监控、Python 预处理预览与 Python 矢量试算插件启停及 Python、ROI / Mask 编辑环境、MATLAB、PIVlab、Tecplot 360 一键检测。 |

应用提供 C「海军蓝 + 科技蓝」、D「暖灰 + 赤陶铜」、E「全深色 + 柔和琥珀」三套主题，默认 E。窗口基准为 1440×900，最小为 760×420，均为逻辑像素。启动时重新读取上次成功打开的实验目录。该目录已删除时，工况管理的目录输入框留空。未保存的表单草稿保留在应用会话内。

## PIVlab 预处理与工具链

1. 在「设置 → 工具链」点击「一键检测」。「设置 → 插件管理」中的 Python 预处理预览默认启用。停用后可继续保存预处理参数及运行 PIVlab 批处理。快速预览使用装有 NumPy 和 Pillow 的 Python。可在已有 Python 环境运行 `python -m pip install numpy pillow`，也可将 `JASMINE_PREVIEW_PYTHON` 指向该环境的 `python.exe`。批量预处理需要 MATLAB、Image Processing Toolbox 和包含 `+preproc/PIVlab_preproc.m` 的 PIVlab。检测会查找系统安装记录、`PATH`、常见安装目录和 MATLAB Add-Ons。PIVlab 装在其他目录时，可设定 `PIVLAB_ROOT` 后重启应用。
2. 在「工况管理」打开实验。在「参数配置 → PIVlab → 图像与预处理」选择工况，点击「生成预览」，查看该工况按文件名排序的前 10 张原图和处理后图。使用已保存的 ROI。平均背景和最小背景均使用当前工况的全部有效帧。隔组配对使用完整图像对，按奇偶帧分别计算背景。生成预览后可点击「背景图」查看对应的背景。页面切换时保留预览进度、所选帧和会话内编辑状态。
3. 在「ROI 与 Mask」选择工况，直接在页面画布拖绘 ROI 或逐点绘制排除 Mask。支持坐标输入、顶点与边线编辑、显示与校核、撤销和重做。几何校验、栅格化与导出使用 `tools/PIV_mask_pro` 的 `88ba323` 版本实现。「保存编辑稿」写入 `piv_mask_project.json`，「应用配置」同步生成原生 v7.3 `roi_mask.mat`。可读入之前保存的 Mask Pro 工程或旧 `roi.mat`。
4. 「保存 MAT」生成实验目录下的 `00_config/pivlab_preprocessing.mat`。MATLAB 桌面在批处理开始时最小化，可从任务栏打开查看进度。批处理优先读取工况的 `roi_mask.mat`，用其中的矩形 ROI 调用 PIVlab 预处理，保留原图尺寸。结果写到 `01_pivlab/preprocess-*/` 或对应的历史阶段目录，其中包含本次使用的 MAT 文件、预处理 TIFF 与 `preprocessing.json`。导入后续 PIVlab 矢量分析时，可载入同一 MAT 中的遮罩，再按需要复制到其他帧。

5. 「计算与校验」保存实验或工况级计算 MAT。单对试算默认用 MATLAB / PIVlab。开启「设置 → 插件管理 → Python 矢量试算」后，单对试算改用 Python，并在「运行工作站」提供「Python PIV 分析」工作流。批量矢量结果写入工况的 `01_pivlab`，MAT 内含图像配对、像素位移、校验状态和实际参数。

### ROI / Mask 编辑环境

工具链可复用工作区 `tools/PIV_mask_pro` 的现有虚拟环境。几何和 MAT 导出服务随主 EXE 构建，换电脑时可单独设置 Python 运行环境。

```powershell
py -3.10 -m venv "$env:LOCALAPPDATA/JasmineWhiteMask/venv"
& "$env:LOCALAPPDATA/JasmineWhiteMask/venv/Scripts/python.exe" -m pip install "scipy==1.15.3" "numpy==2.2.6" "Pillow==11.3.0" "h5py==3.15.1" "hdf5storage==0.2.2" "Shapely==2.1.2"
```

也可将 `JASMINE_MASK_PYTHON` 指向已有编辑环境的 `python.exe`，启动应用后在「设置 → 工具链」检测。

## 图像转 MP4

在「图像转视频」选择实验目录和来源，扫描后勾选序列。设置采集 FPS、播放 FPS 和帧范围，按需开启目标时长抽帧。需要包含 `libx264` 编码器的 FFmpeg。页面会检测本机 `ffmpeg.exe`，也可以浏览指定路径。加入队列后开始导出，输出为 H.264 MP4。暂停会在当前视频完成后生效。队列记录保存在本机，重开时可继续等待中的项目。

## 在 Windows 上运行和构建

准备 Node.js 24、npm、Rust stable MSVC 工具链、Microsoft C++ Build Tools 的「使用 C++ 的桌面开发」组件和 WebView2 Runtime。仓库的 `package-lock.json` 和 `src-tauri/Cargo.lock` 固定依赖版本。

第一次在另一台电脑接手时，先克隆并进入项目目录。

```powershell
git clone https://github.com/uuuu45/Jasmine-White.git
Set-Location Jasmine-White
```

已有本地副本时，用 `git pull --ff-only origin main` 同步。拉取后在仓库根目录安装锁定的依赖并启动开发版。

```powershell
npm.cmd ci
npm.cmd run tauri dev
```

单独调整界面布局时可用 `npm.cmd run dev` 预览。目录选择、生成、扫描和清理由桌面进程提供，请在 Tauri 窗口验证这些操作。

```powershell
npm.cmd run lint
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
npm.cmd run tauri build -- --no-bundle -- --locked
```

构建输出为 `src-tauri/target/release/Jasmine White.exe`。若终端找不到 `cargo`，确认 Rust 工具链已安装并将 `%USERPROFILE%\.cargo\bin` 加入 `PATH`。当前配置生成可执行文件，安装包和其他操作系统尚未验证。

## 从哪里接手

| 工作内容 | 入口 |
| --- | --- |
| 导航、主题切换与当前实验 | [App.tsx](src/App.tsx)、[themes.ts](src/themes.ts)、[主题与布局样式](src/styles/) |
| 实验准备 | [页面](src/pages/ExperimentPreparation.tsx)、[交互逻辑](src/pages/useExperimentPreparation.ts)、[Rust 目录规划与生成](src-tauri/src/experiment.rs) |
| 工况管理 | [页面](src/pages/Conditions.tsx)、[交互逻辑](src/pages/useConditions.ts)、[Rust 扫描、预览与清理](src-tauri/src/conditions.rs) |
| 图像转视频 | [页面](src/pages/Video.tsx)、[扫描与 FFmpeg 导出](src-tauri/src/video.rs) |
| Python 矢量试算与分析 | [DLC 入口](src/plugins/python-piv-preview/)、[计算后端](src-tauri/src/plugins/python_piv_preview/) |
| 桌面命令与窗口配置 | [命令注册](src-tauri/src/main.rs)、[Tauri 配置](src-tauri/tauri.conf.json) |
| 内置资源监控插件 | [插件清单和界面入口](src/plugins/resource-monitor/index.ts)、[Tauri 插件入口](src-tauri/src/plugins/resource_monitor.rs) |
| 下一轮状态与验收历史 | [当前任务](当前任务.md)、[已完成内容](已完成内容.md) |

重构每个模块时同时对照 [编号参考图](PIV_UI_参考图/)、[UI 实现要求](PIV_Workstation_UI_实现与代码要求.md) 和 [Gradio 接线索引](reference/Gradio接线索引.md)。实验准备对应 `02-experiment-preparation.png`，工况管理对应 `03-condition-management.png`。主题以 `PIC/` 下的主题与组件规范图为准。Gradio 快照位于 `reference/mask_pro/`，来源提交为 `0da7894`，保留原许可证。当前桌面应用通过 Rust 完成实验准备与工况管理，快照用于核对参数、目录结构、回调及输入输出。

## 修改与回归时留意

- 实验准备沿用日期目录和 `d090_gain_v010_r01` 形式的工况名，并兼容历史阶段目录别名。预览只读，生成前检查文件和链接冲突。用临时目录核对预览、实际生成，以及切换到工况管理后的扫描结果。
- 工况刷新只读，已识别的无图工况可进入筛选。清理采用「生成计划 → 用户确认 → 执行前复核」，只移除空目录。回归时应覆盖同时选中空工况与有数据工况，以及确认前有新文件进入的情况。
- 已在 Windows x64 发布版验证实验目录生成、工况扫描、TIFF 预览、清理复核及窄窗布局。详细验证记录见 [已完成内容](已完成内容.md)。桌面开发热更新和多显示器混合 DPI 尚无实机验证记录。
- 本地实验数据应放在仓库外，或放在已忽略的 `experiments/` 中。依赖、应用构建目录和扫描记录由 [`.gitignore`](.gitignore) 排除。

## 待完成与建议顺序

1. 接入 Tecplot 出图执行和任务恢复。
2. 按技术文档接入实验归档、清理计划与产物核对。

接手后更新 [当前任务](当前任务.md) 和 [已完成内容](已完成内容.md)，记录实际变更、验证结果与待办。
