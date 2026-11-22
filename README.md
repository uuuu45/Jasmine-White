# Jasmine White · PIV 实验工作站

Jasmine White 是一款 Windows 桌面应用，支持 PIV 实验准备、工况管理、矢量计算、Tecplot 出图及产物归档。当前版本为 `3.5.0`，采用 Tauri 2、React、TypeScript 和 Rust。

## 当前可用功能

| 模块 | 功能 |
| --- | --- |
| 实验准备 | 可选实验父目录、校验参数、预览目录树、创建目录并设为当前实验。预览和生成共用规则，生成可重试并保留已有数据。 |
| 工况管理 | 可扫描当前实验或打开已有实验，按工况统计原图、DAT 和发布 PNG。支持搜索、筛选、排序、分页、批量选择，以及原图翻页、帧号跳转和悬停放大。清理仅适用于选中的空工况。 |
| 参数配置 | 支持预处理预览及 MAT 参数、原生 ROI / Mask、FFT 多轮窗口与重叠率、单对矢量试算，以及 Tecplot 配置校验和保存。 |
| 运行工作站 | 支持仅 PIV 分析、仅 Tecplot 出图、PIV → Tecplot。工作站按工况检查输入与配置，并从可执行的阶段开始运行。使用 MATLAB 矢量计算时保存两份原生 PIVlab Session。 |
| 图像转视频 | 可扫描 Raw 原图与 Tecplot 瞬态序列、抽帧、配置播放帧率并通过 FFmpeg 批量导出 H.264 MP4。 |
| 实验归档 | 可扫描 DAT 和结果图，按预处理 → 矢量计算显示已有 DAT 批次的运行引擎，统计占用空间及预览清理计划。 |
| 设置 | 支持主题切换、工作区人物背景、内置资源监控、Python 图像预处理和 Python PIV 矢量计算插件启停、重启软件及 MATLAB、PIVlab、Tecplot 360 一键检测。 |

「归档清理」用不同颜色和图标区分 Python、MATLAB 及两种混合流程。混合标签从左到右表示预处理引擎和矢量计算引擎。旧批次缺少来源记录时，相应阶段显示为未知。

应用提供 C「海军蓝 + 科技蓝」、D「暖灰 + 赤陶铜」、E「全深色 + 柔和琥珀」三套主题，默认 E。窗口基准为 1440×900，最小为 760×420，均为逻辑像素。启动时重新读取上次成功打开的实验目录。该目录已删除时，工况管理的目录输入框留空。未保存的表单草稿保留在应用会话内。

## PIVlab 预处理与工具链

1. 在「设置 → 工具链」点击「一键检测」。「设置 → 插件管理」可独立启停「Python 图像预处理」和「Python PIV 矢量计算」。关闭某个插件，该阶段使用 MATLAB / PIVlab。Python 图像预处理默认启用。预览沿用图像预处理引擎。Python 处理使用应用内置的运行环境。使用 MATLAB 阶段需要 MATLAB、Image Processing Toolbox 和包含 `+preproc/PIVlab_preproc.m` 的 PIVlab。检测会查找系统安装记录、`PATH`、常见安装目录和 MATLAB Add-Ons。PIVlab 装在其他目录时，可设定 `PIVLAB_ROOT` 后重启应用。
2. 在「工况管理」打开实验。在「参数配置 → PIVlab → 图像与预处理」选择工况，点击「生成预览」，查看该工况按文件名排序的前 10 张原图和处理后图。使用已保存的 ROI。平均背景和最小背景均使用当前工况的全部有效帧。隔组配对使用完整图像对，按奇偶帧分别计算背景。生成预览后可点击「背景图」查看对应的背景。页面切换时保留预览进度、所选帧和会话内编辑状态。
3. 在「ROI 与 Mask」选择工况，直接在页面画布拖绘 ROI 或逐点绘制排除 Mask。支持坐标输入、顶点与边线编辑、显示与校核、撤销和重做。几何校验、栅格化与导出复用 `reference/PIV_mask_pro` 中 `88ba323` 的几何实现。「应用配置」在实验的 `00_config/roi_mask_shared/` 保存编辑稿和原生 v7.3 `roi_mask.mat`。切换工况可在同尺寸原图上检查这套配置。首次应用前，可继续读入工况原有的 Mask Pro 工程或旧 `roi.mat`。保存编辑稿后，批处理仍使用最近一次应用的配置。
4. 「保存 MAT」生成实验的 `00_config/pivlab_preprocessing.mat`。预处理优先读取实验共享 ROI / Mask，并保留原图尺寸。共享配置的尺寸与工况原图不匹配时需检查，批处理不会自动缩放坐标。工作站启动任务时会最小化 MATLAB 桌面，可从任务栏打开查看。

5. 「计算与校验」保存实验或工况级计算 MAT。「运行工作站 → PIV 批处理」读取已保存的预处理和计算配置，缺省时使用默认值。每工况图像数填 0 使用全部可配对图像。同一工况的整批图像按预处理、FFT、速度校核与插补、图像校核和 Tecplot DAT 导出的顺序执行。当前阶段完成后再进入下一阶段，阶段临时文件保存在工况的工作目录。每对图像生成一个包含 14 列像素单位数据的 `PIVlab_NNNN.dat`。首次导出使用工况的 `02_tecplot`（兼容旧目录名），已有数据时写入独立批次子目录。混用引擎时，临时文件无损传递预处理像素。
   MATLAB / PIVlab 矢量任务在全部图像对完成 FFT 后保存原始 Session，在图像校核后保存最终 Session。两份文件各自完成后立即出现在「输出文件」，不必等 DAT 导出。Session 位于工况的 `01_pivlab/session/<批次ID>/`，引用工况原图，可通过 PIVlab 的 Load Session 打开。
   全 MATLAB 任务遇到 Windows 堆损坏退出（`0xC0000374`）时，若还没完成矢量计算，会从检查点自动重试一次；若矢量摘要和两份 Session 已保存，则继续核验并导出 DAT。仍失败时可勾选该工况，点击「开始运行」。运行日志按本地时间记录阶段和输出。
   重新选择同一实验目录时，工作站会读取磁盘上的全 MATLAB 断点，即使界面的历史记录丢失，也可以从最近一次已保存的进度继续。若原图、ROI 或计算配置已经变化，不会复用旧断点。
   工况的状态、日志和输出列表独立保存。点击工况名称只查看任务监控，点击方框才勾选。点击「开始运行」后，未运行的所选工况从头开始，失败或暂停的尽量从各自的断点继续，已完成的不会重复运行。
   在任务监控中选定工况，点击「重置进度」并确认后，将删除该工况由工作站生成的断点、预处理及矢量缓存、日志、Session 和 Tecplot DAT。不会删除原图、共享配置、ROI / Mask、其他工况或未标记为软件导出的文件。
   「MATLAB 并行数」用于 FFT 和校核。`0` 根据本机资源自动分配，`1` 串行，`2–32` 请求相应数量的 MATLAB 工作进程。工作站分块读取图像，并调用已安装的 PIVlab 执行 FFT 和校核。没有 Parallel Computing Toolbox 或进程池无法启动时，日志会注明并回退到串行。启用图像相关性校核时，速度校核和插补在同一遍执行，继续使用已保存的过滤参数。
6. 在「参数配置 → Tecplot」点击「全局设置」，将当前参数应用为本实验的默认值。选择工况后，点击「单工况配置」只保存该工况的差异。未单独配置的工况自动使用全局设置。要取消某工况的自定义，点击「恢复继承全局」，再点击「单工况配置」。模板留空时，工作站用该工况第一个有效 DAT 生成 LPK。瞬态涡量图使用无叠加，Tecplot 并发默认 `0`（自动）。出图写入工况的 `03_result`，每次运行保留独立目录，所选图种、PNG 分辨率和 LPK 分目录保存。
   瞬态按工况出图时，默认随机抽取所选 DAT 的 5%，按每帧有效数值的 P99 估计色标，整段序列共用同一范围。可选「全范围」使用抽样帧的极值，或改用手动范围。「使用实验统一色标」继续使用全局范围。
   「批次与高级设置 → 涡量后处理」可分别启用二维速度平滑和自定义涡量差分半径。平滑强度为 0.01–1，建议起点 0.2。差分半径为单侧 1–8 个矢量网格，默认 2。比如 8 px 网格上半径 2 表示两侧各取 16 px。两项都默认关闭，可保存为全局设置或用单工况配置覆盖。
   后处理使用已有 DAT，两项同时启用时先平滑速度再对速度求导。瞬态自动色标使用处理后的涡量。时均模式先计算时均速度，再做平滑和差分。涡量差分取点跨越 Mask 或超出有效网格时留空。原始 DAT、Session 和其他出图变量保留原样。
7. 在「运行工作站」选择执行流程。仅 Tecplot 出图需要已有的有效 DAT。PIV → Tecplot 会直接使用已有 DAT，缺少 DAT 时先检查原图和 PIV 配置，再从 PIV 开始。使用物理单位处理像素 DAT 时需要有效的空间与时间校准。Tecplot 任务详情显示配置来源、选用帧数、出图参数、执行阶段和输出路径。新任务保留开始出图时实际采用的配置，并显示抽样计算出的瞬态色标。不可选的工况会显示原因。

### 工作站输出命名

| 产物 | 保存位置和文件名 |
| --- | --- |
| MATLAB / Python 矢量 DAT | 工况 `02_tecplot/` 或其批次子目录下的 `PIVlab_0001.dat`、`PIVlab_0002.dat` 等。 |
| MATLAB / PIVlab Session | `01_pivlab/session/<批次ID>/01_fft_session.mat` 与 `02_image_validation_session.mat`。 |
| Tecplot 瞬态图与布局 | `03_result/Tecplot_01/` 下按图种分目录。PNG 为 `png_<宽度>px/frame_00001.png` 或 `png_high_<宽度>px/frame_00001.png`，布局为 `lpk/frame_00001.lpk`。 |
| Tecplot 时均图与布局 | 对应图种目录下的 `mean_speed`、`mean_u`、`mean_v` 和 `mean_vorticity`，扩展名为 `.png` 或 `.lpk`。四图组合名为 `mean_four.png`，保存在 `00_combined/` 下相应的 PNG 分辨率目录。 |
| Tecplot 模板与瞬态帧索引 | `template/vorticity_pixel.lpk` 或 `template/vorticity_physical.lpk`。瞬态结果的 `frame_index.json` 以 UTF-8 保留输出编号与原 DAT 文件名的对应关系。 |
| H.264 MP4 | 原图视频用 `raw_<工况>.mp4`，Tecplot 视频用 `tecplot_<工况>_<图种>_<分辨率>.mp4`。同名时追加 `_02`、`_03` 等短序号。默认保存到实验的 `01_raw_videos/` 或 `02_tecplot_videos/`，也可以选择其他输出目录。 |

Tecplot 图种目录依次为 `01_speed_streamlines`、`02_u_velocity`、`03_v_velocity` 和 `04_vorticity`。瞬态编号按每次出图使用的 DAT 顺序从 1 开始，跨并行分块连续。Tecplot 批次按 `Tecplot_01`、`Tecplot_02` 命名。预处理与校核缓存保存在任务工作区供运行与恢复，成功发布后删除中间数据，保留用于核验和重试的任务记录，Windows 默认隐藏断点目录。

### ROI / Mask 编辑环境

ROI / Mask 编辑界面、几何服务和 Python 运行时一起随安装包分发。Python 运行环境作为 Tauri 资源装在安装目录的 `runtime/mask-python/`，主程序直接调用其中的 `python.exe`，不再在本地应用数据目录解包。发布版请用安装包分发，不能只复制 EXE。

从源码构建时，准备完整的 Windows x64 CPython 3.10.11 运行目录（含标准库、DLL 与 pip），复制到项目根目录下的 `runtime/mask-python/`，确保 `python.exe` 位于该目录顶层。若持有本机参考包，可使用其中 `reference/PIV_mask_pro/.python-runtime/3.10.11/tools/` 的内容。该构建输入需在每台构建机单独准备。再安装固定版本的依赖。

```powershell
& './runtime/mask-python/python.exe' -I -m pip install "scipy==1.15.3" "numpy==2.2.6" "Pillow==11.3.0" "h5py==3.15.1" "hdf5storage==0.2.2" "Shapely==2.1.2"
```

## 图像转 MP4

在「图像转视频」选择实验目录和来源，扫描后勾选序列。设置采集 FPS、播放 FPS 和帧范围，按需开启目标时长抽帧。需要包含 `libx264` 编码器的 FFmpeg。页面会检测本机 `ffmpeg.exe`，也可以浏览指定路径。加入队列后开始导出，输出为 H.264 MP4。暂停会在当前视频完成后生效。队列记录保存在本机，重开时可继续等待中的项目。MP4 文件名保留可用的英文或数字序列信息，其余字符变为分隔符。无法提取序列名称时使用 `sequence`。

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
```

准备好上述内置运行环境后，在项目根目录执行 `npm.cmd run tauri dev`。单独调整界面布局时可用 `npm.cmd run dev` 预览。目录选择、生成、扫描和清理由桌面进程提供，请在 Tauri 窗口验证这些操作。

```powershell
npm.cmd run lint
npx.cmd --no-install tsc --noEmit
npm.cmd run tauri build -- --no-bundle -- --locked
```

常规构建生成 `src-tauri/target/release/Jasmine White.exe`。可直接双击运行，WebView2 数据保存在同目录的 `webview-data/`，Python 读取前面准备的 `runtime/mask-python/`。若终端找不到 `cargo`，确认 Rust 工具链已安装并将 `%USERPROFILE%\.cargo\bin` 加入 `PATH`。

需要交付安装包时，运行 `npm.cmd run tauri build -- -- --locked`，生成 `src-tauri/target/release/bundle/nsis/Jasmine White_<版本>_x64-setup.exe`。安装包采用简体中文和当前用户安装模式，随附 Python 运行环境。打包配置见 `tauri.conf.json`，安装包尚未做代码签名。

## 从哪里接手

| 工作内容 | 入口 |
| --- | --- |
| 导航、主题切换与当前实验 | [App.tsx](src/App.tsx)、[themes.ts](src/themes.ts)、[主题与布局样式](src/styles/) |
| 实验准备 | [页面](src/pages/ExperimentPreparation.tsx)、[交互逻辑](src/pages/useExperimentPreparation.ts)、[Rust 目录规划与生成](src-tauri/src/experiment.rs) |
| 工况管理 | [页面](src/pages/Conditions.tsx)、[交互逻辑](src/pages/useConditions.ts)、[Rust 扫描、预览与清理](src-tauri/src/conditions.rs) |
| 图像转视频 | [页面](src/pages/Video.tsx)、[扫描与 FFmpeg 导出](src-tauri/src/video.rs) |
| Python PIV 矢量计算 | [DLC 入口](src/plugins/python-piv-preview/)、[计算后端](src-tauri/src/plugins/python_piv_preview/) |
| 桌面命令与窗口配置 | [命令注册](src-tauri/src/main.rs)、[Tauri 配置](src-tauri/tauri.conf.json) |
| 内置资源监控插件 | [插件清单和界面入口](src/plugins/resource-monitor/index.ts)、[Tauri 插件入口](src-tauri/src/plugins/resource_monitor.rs) |
| 交接、下一轮状态与验收历史 | [交接文档](交接文档.md)、[当前任务](当前任务.md)、[已完成内容](已完成内容.md) |

重构每个模块时同时对照 [编号参考图](PIV_UI_参考图/)、[UI 实现要求](PIV_Workstation_UI_实现与代码要求.md) 和 [Gradio 接线索引](reference/Gradio接线索引.md)。实验准备对应 `02-experiment-preparation.png`，工况管理对应 `03-condition-management.png`。主题以 `PIC/` 下的主题与组件规范图为准。Gradio 快照位于 `reference/mask_pro/`，来源提交为 `0da7894`，保留原许可证。当前桌面应用通过 Rust 完成实验准备与工况管理，快照用于核对参数、目录结构、回调及输入输出。

## 修改与回归时留意

- 实验准备沿用日期目录和 `d090_gain_v010_r01` 形式的工况名，并兼容历史阶段目录别名。预览只读，生成前检查文件和链接冲突。用临时目录核对预览、实际生成，以及切换到工况管理后的扫描结果。
- 工况刷新只读，已识别的无图工况可进入筛选。清理采用「生成计划 → 用户确认 → 执行前复核」，只移除空目录。回归时应覆盖同时选中空工况与有数据工况，以及确认前有新文件进入的情况。
- 已在 Windows x64 发布版验证实验目录生成、工况扫描、TIFF 预览、清理复核及窄窗布局。详细验证记录见 [已完成内容](已完成内容.md)。桌面开发热更新和多显示器混合 DPI 尚无实机验证记录。
- 本地实验数据应放在仓库外，或放在已忽略的 `experiments/` 中。依赖、应用构建目录和扫描记录由 [`.gitignore`](.gitignore) 排除。

## 测速与误差结论

[3.0.3 基准复测](docs/benchmarks/2026-11-22/结论.md) · [MATLAB FFT 测速、Python 分阶段误差与优化原型](docs/benchmarks/2026-11-22/二次诊断.md)。

## 待完成与建议顺序

1. 增加 Tecplot 出图的断点续跑。
2. 在现有归档盘点与计划预览上接入确认后的清理执行和复核。

开发与构建细节参见[交接文档](交接文档.md)，近期变更与后续工作参见[当前任务](当前任务.md)和[已完成内容](已完成内容.md)。

## 图标来源

Windows 应用与 NSIS 安装程序使用用户选定的青色重绘图标。鼠族角色造型来自用户提供的《环世界》参考图，重绘加入了白茉莉胸针和流线。[PNG 图稿](src-tauri/icons/icon.png) · [Windows ICO](src-tauri/icons/icon.ico)

界面侧栏的品牌标志取自胸针上的白茉莉花。[透明 PNG](src/assets/jasmine-flower.png)

「设置 → 背景设置 → 背景图库」可选白茉莉和卷轴两张人物图。默认以 38% 不透明度显示白茉莉，图片固定在工作区右下角。开关、人物与不透明度即时生效，软件重启后恢复上次选择。

归档页的蛇形图标来自 Microsoft，调整了图标尺寸和颜色，按 CC BY 4.0 使用。[VS Code Codicons](https://github.com/microsoft/vscode-codicons/blob/main/src/icons/snake.svg) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
