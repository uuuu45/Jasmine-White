# Jasmine White · PIV 实验工作站

Jasmine White 是一款 Windows 桌面应用，支持 PIV 实验准备、工况管理、矢量计算、Tecplot 出图及产物归档。当前版本为 `5.1.0`，采用 Tauri 2、React、TypeScript 和 Rust。关闭主窗口时会显示随 C、D、E 主题变化的退出确认。按 Esc、点击取消或弹窗的关闭按钮可返回工作站。

## 当前可用功能

| 模块 | 功能 |
| --- | --- |
| 实验准备 | 可按原有参数批量生成工况，也可填写实验目录名和自定义工况列表。预览和生成共用规则，生成可重试并保留已有数据。 |
| 工况管理 | 可打开已有实验，逐工况填写相机拍摄频率，查看原图、DAT 和发布 PNG 的统计。支持搜索、筛选、排序、分页、批量选择，以及原图翻页、帧号跳转和悬停放大。清理仅适用于选中的空工况。 |
| 参数配置 | 支持预处理预览及 MAT 参数、原生 ROI / Mask、FFT 多轮窗口与重叠率、单对矢量试算，以及 Tecplot 配置校验和保存。 |
| 运行工作站 | 支持仅 PIV 分析、仅 Tecplot 出图、PIV → Tecplot。工作站按工况检查输入与配置，并从可执行的阶段开始运行。使用 MATLAB 矢量计算时保存两份原生 PIVlab Session。 |
| 图像转视频 | 可扫描 RAW 原图、MATLAB 预处理图像和 Tecplot 瞬态序列，按播放 FPS 或每段视频的时长通过 FFmpeg 批量导出 H.264 MP4。按时长导出保留指定范围内的每帧，按 FPS 导出时可选均匀抽帧。 |
| 实验归档 | 可扫描 DAT 和结果图，按预处理 → 矢量计算显示已有 DAT 批次的运行引擎，查看清理计划并确认删除所选产物。 |
| 设置 | 支持主题切换、工作区人物背景、内置资源监控、Python 图像预处理和 Python PIV 矢量计算插件启停、重启软件及 MATLAB、PIVlab、Tecplot 360 一键检测。 |

「归档清理」用不同颜色和图标区分 Python、MATLAB 及两种混合流程。混合标签从左到右表示预处理引擎和矢量计算引擎。旧批次缺少来源记录时，相应阶段显示为未知。

在「归档清理」勾选工况和文件类型，点击「清理所选产物」，核对计划中的文件数和大小后点击「确认清理」。确认后永久删除，待清理文件有变化时需要重新确认。完成后刷新文件统计，删除失败的文件会在操作记录中显示。

应用提供 C「海军蓝 + 科技蓝」、D「暖灰 + 赤陶铜」、E「全深色 + 柔和琥珀」三套主题，默认 E。窗口基准为 1440×900，最小为 760×420，均为逻辑像素。启动时重新读取上次成功打开的实验目录。该目录已删除时，工况管理的目录输入框留空。未保存的表单草稿保留在应用会话内。

## 与 PIVPOD 联动

「实验准备」在实验根目录创建 `04_pod`、`05_pod_reconstruction`、`06_spod`，与 `01_raw_videos` 同级。PIVPOD 在每个分析目录中按工况名归档，例如 `261201/04_pod/d090_gain_v010_r01/`。`00_raw`、`01_pivlab`、`02_tecplot` 和 `03_result` 由各工况保存。历史工况内的分析产物仍可读取。

选择「按参数生成」后，分别输入前缀 A、前缀 B 和对应编号，目录名按 `前缀A编号_gain或nogain_前缀B编号_r组号` 生成。编号和步长支持最多两位小数，新目录的编号固定为两位小数，例如 `d090.25_gain_v010.50_r01`。生成时沿用同一实验中匹配的旧整数目录。两个前缀框各自记住输入记录，按 Enter 或离开输入框时保存，下次打开可从下拉框选用，点击记录旁的 × 可删除。

选择「自定义工况」后，每行填写工况名称、组数和增益前缀。名称栏支持一次粘贴多行，每行也可以手动添加或移除。选择增益前缀后，目录名形如 `gain_工况名_r01` 或 `nogain_工况名_r01`。选择两种会分别生成指定组数。无前缀且只有一组时沿用原名，多组追加组号。预览会检查最终目录名的重名和冲突。

勾选公用设置并预览目录后，可以逐工况填写相邻 DAT 速度场的采样频率。点击生成时将修改的行写入 `实验目录/00_config/pivpod.json` 的 `caseSettings`。例如 `"d090_gain_v010_r01": {"velocitySampleRateHz": 125}`。未填的工况按帧序绘图，清空已有值后重新生成可删除该工况的采样率。PIVPOD v0.2.1 只读取工况自身的设置。

在 PIVPOD 可直接选择实验目录，查看每个工况的 POD 输入和时均结果，再选择工况执行分析。完成计算后回到「工况管理」刷新，工况状态显示「POD 已完成」，悬停可查看帧数与保留模态数。

在「工况管理 → 工况列表」的「拍摄频率 (Hz)」列输入各工况的相机采集频率，点该行的保存按钮或按 Enter。清空后保存可移除设置。该字段存为同一配置文件中对应工况的 `captureFps`，与 PIVPOD 读取的 `velocitySampleRateHz` 独立。

「参数配置 → Tecplot」下有「出图设置」和「工况校准」两个分页。打开「工况校准」，选工况原图和校准方式。两点测距使用参考长度。三点取圆在同一圆边上点三个分散的点，点完前两点后移动鼠标可预览圆，确认第三点后输入真实直径。程序用实际尺寸除以像素距离或像素直径计算空间分辨率。A/B 图像间隔可手填，也可按该工况的拍摄频率填入。保存会写入工况的 `piv_calibration.json`。切回「出图设置」可保存同一工况的物理单位配置。PIVPOD 读取同一校准，可在计算页勾选换算到 mm 和 mm/s。

## PIVlab 预处理与工具链

在「ROI 与 Mask」可从画布留白处取点，超出原图的坐标会贴到最近边界。「应用到所选工况」将当前 ROI 和全部 Mask 保存为勾选工况的专用配置，尺寸不同的工况置灰。专用结果保存在工况的 `roi_mask_case/`，优先于实验共享配置。

1. 在「设置 → 工具链」点击「一键检测」。「设置 → 插件管理」可独立启停「Python 图像预处理」和「Python PIV 矢量计算」。关闭某个插件，该阶段使用 MATLAB / PIVlab。Python 图像预处理默认启用。预览沿用图像预处理引擎。Python 处理使用应用内置的运行环境。使用 MATLAB 阶段需要 MATLAB、Image Processing Toolbox 和包含 `+preproc/PIVlab_preproc.m` 的 PIVlab。检测会查找系统安装记录、`PATH`、常见安装目录和 MATLAB Add-Ons。PIVlab 装在其他目录时，可设定 `PIVLAB_ROOT` 后重启应用。
2. 在「工况管理」打开实验。在「参数配置 → PIVlab → 图像与预处理」选择工况，点击「生成预览」，查看该工况按文件名排序的前 10 张原图和处理后图。使用已保存的 ROI。平均背景和最小背景预览在有效原图不超过 500 张时全用，超过 500 张时随机抽取 30% 且至少取 500 张。间隔配对按整对抽取，按奇偶帧分别计算背景。同一序列在 Python 和 MATLAB 使用同一批预览样本。「背景图」显示估算结果，摘要显示使用张数。正式处理按工况完整有效序列计算背景。
3. 在「ROI 与 Mask」选择工况，直接在页面画布拖绘 ROI 或逐点绘制排除 Mask。支持坐标输入、顶点与边线编辑、显示与校核、撤销和重做。几何校验、栅格化与导出复用 `reference/PIV_mask_pro` 中 `88ba323` 的几何实现。「应用配置」在实验的 `00_config/roi_mask_shared/` 保存编辑稿和原生 v7.3 `roi_mask.mat`，供同尺寸工况使用。其他尺寸的工况可单独编辑并应用到工况目录，不缩放共享坐标，也不改写共享配置；计算前需先应用独立配置。首次应用前，可继续读入工况原有的 Mask Pro 工程或旧 `roi.mat`。保存编辑稿后，批处理仍使用最近一次应用的配置。
4. 「保存 MAT」生成实验的 `00_config/pivlab_preprocessing.mat`。预处理优先读取实验共享 ROI / Mask，并保留原图尺寸。共享配置的尺寸与工况原图不匹配时需检查，批处理不会自动缩放坐标。工作站启动任务时会最小化 MATLAB 桌面，可从任务栏打开查看。

5. 「计算与校验」保存实验或工况级计算 MAT，计算预览可浏览工况全部图像对。「运行工作站」按文件名排序取前 N 张图像做矢量分析，N 至少为 2 且为偶数。输入留空时取每工况可用的最大偶数张；背景扣除使用工况完整有效序列计算的背景。实际处理 412 张时，相邻配对导出 411 份 DAT，间隔配对导出 206 份。任务监控合并显示「速度与图像校核」，每对图像生成一个包含 14 列像素单位数据的 `PIVlab_NNNN.dat`。首次导出使用工况的 `02_tecplot`（兼容旧目录名），已有数据时写入独立批次子目录。
   MATLAB / PIVlab 矢量任务在全部图像对完成 FFT 后保存原始 Session，在图像校核后保存最终 Session。两份文件各自完成后立即出现在「输出文件」，不必等 DAT 导出。Session 位于工况的 `01_pivlab/session/<批次ID>/`，引用工况原图，可通过 PIVlab 的 Load Session 打开。
   全 MATLAB 任务遇到 Windows 堆损坏退出（`0xC0000374`）时，若还没完成矢量计算，会从检查点自动重试一次；若矢量摘要和两份 Session 已保存，则继续核验并导出 DAT。仍失败时可勾选该工况，点击「开始运行」。运行日志按本地时间记录阶段和输出。
   重新选择同一实验目录时，工作站会读取磁盘上的全 MATLAB 断点，即使界面的历史记录丢失，也可以从最近一次已保存的进度继续。若原图、ROI 或计算配置已经变化，不会复用旧断点。
   工况的状态、日志和输出列表独立保存。点击工况名称只查看任务监控，点击方框才勾选。「运行顺序」默认按勾选顺序显示，可以用上移、下移调整，再点击「开始运行」。已有待继续的队列也能在继续前调整顺序。
   使用 MATLAB 图像预处理时，完整图像序列会在矢量计算前保存。重跑时先在任务监控中重置工况进度，再在「执行流程 → MATLAB 预处理图片」选择「复用已保存图片」或「删除旧图并重新预处理」。复用检查原图、预处理参数、ROI / Mask 和可用帧数。首次运行自动生成图片。重置进度清理工况的任务断点、运行缓存、日志、Session 和 Tecplot DAT，已发布的预处理序列由下一次运行的选择决定。
   「MATLAB 并行数」用于 FFT 和校核。`0` 根据本机资源自动分配，`1` 串行，`2–32` 请求相应数量的 MATLAB 工作进程。工作站分块读取图像，并调用已安装的 PIVlab 执行 FFT 和校核。没有 Parallel Computing Toolbox 或进程池无法启动时，日志会注明并回退到串行。启用图像相关性校核时，速度校核和插补在同一遍执行，继续使用已保存的过滤参数。
6. 在「参数配置 → Tecplot」选择全局或单工况配置。没有已保存起点时自动网格选点。有手动或继承起点时，可勾选并保存「优先使用自动网格选点」。自动模式先布置粗网格，在 DAT 的有效区边界和局部流动变化处加密，试积分后按轨迹覆盖补点，并在边界内侧分两层增加最多 32 个固定起点。角落与检测到的局部旋转区域优先填补空隙。同网格的工况在相同粗网格坐标放置可用的基础起点，并按各自的流场细化。
   已有正式 DAT 时，内置预览的色标和自动选点各最多抽取 10 帧。切离 Tecplot 参数页会撤销尚未发起的预览请求，正在读取的预览可与正式出图并行。正在运行 Tecplot 原生对照或 MATLAB 预跑时，正式出图会等当前预览结束后开始。
   暂无正式 DAT 时，点击「预跑并生成流线预览」。单工况模式只预跑当前工况。程序将整段可用图像对按时间顺序划分为最多 10 段，每段随机抽取一对，由 MATLAB / PIVlab 计算瞬时 DAT。沿用已保存的配对、ROI / Mask、FFT 和校核设置。相同序列复用同一抽样位置，启用背景扣除时仍使用完整序列。可用图像对不超过 10 对时全部使用。预览 DAT 保存在实验目录，每个 DAT 文件头记录原图 A/B 的文件名。原图或计算配置有变化时，重新生成预览。
   自动选点预览可勾选「显示选点网格」，在云图上叠加网格线和当前帧起点。速度大小由同一套 U/V 计算，Y 轴仅反转显示，云图使用蓝红分段色标。按工况默认抽取所选 DAT 的 5%，取样本各帧有效速度 P99 的最大值估计统一色标。可用抽样极值或通过「使用实验统一色标」保存实验手动范围。使用物理单位处理像素 DAT 时需要有效的空间与时间校准。
7. 在「运行工作站」选择「仅 Tecplot 出图」或「PIV → Tecplot」。串联流程缺少 DAT 时先算 PIV，再用正式 DAT 自动选点并继续出图。自动选点对正式出图范围按时间分层抽取 10% 的 DAT，向上取整且至少取 10 份，数据不足 10 份时全部使用。用样本的有效区和流动结构生成统一网格和基础起点，在各帧自身的速度场上重新积分。遇到采样以外的新局部结构可按帧补点。失效起点按帧跳过，仍输出速度云图。启用手动起点时，网格、单位或校准变化仍需确认。正式 DAT 发布后，流线编辑器优先读取正式结果。

### 工作站输出命名

| 产物 | 保存位置和文件名 |
| --- | --- |
| MATLAB 预处理图像 | `01_pivlab/preprocessed/matlab/frames/00000001.png` 等。`matlab/` 同时保存可供矢量计算复用的原精度像素和背景。兼容旧工况的 `01_preprocessed`。 |
| MATLAB / Python 矢量 DAT | 工况 `02_tecplot/` 或其批次子目录下的 `PIVlab_0001.dat`、`PIVlab_0002.dat` 等。 |
| MATLAB 打点预览 DAT | 工况 `01_pivlab/tecplot_preview/` 的预览批次，用于 Tecplot 配置页。 |
| MATLAB / PIVlab Session | `01_pivlab/session/<批次ID>/01_fft_session.mat` 与 `02_image_validation_session.mat`。 |
| Tecplot 速度流线图与布局 | `03_result/Tecplot_01/01_speed_streamlines/` 下的 `png_<宽度>px/frame_00001.png`、`png_high_<宽度>px/frame_00001.png` 或 `lpk/frame_00001.lpk`。 |
| 自动选点记录 | Tecplot 批次下的 `seed_mesh.dat`、`streamline_seeds.json`，以及 `frame_index.json` 中的每帧有效起点数和补点。`streamline_seeds.json` 记录用于布点的 DAT 文件名。勾选「导出选点网格 PNG」可额外保存 `seed_mesh.png`，蓝点表示基础起点，橙点表示细化补点。 |
| Tecplot 模板与瞬态帧索引 | `template/speed_pixel.lpk` 或 `template/speed_physical.lpk`，`frame_index.json` 以 UTF-8 保留输出编号与原 DAT 文件名的对应关系。 |
| Tecplot 多 zone 布局 | 可选 `native_zones/speed_zones.lpk`，每帧 DAT 对应一个 zone，可在 Tecplot 的 `Animate → Zones` 播放或导出。有起点被跳过时，同目录的 `export_speed_zones.mcr` 可按帧重建有效流线并导出。 |
| H.264 MP4 | 原图、预处理、Tecplot 视频分别默认保存到实验的 `01_raw_videos/`、`03_preprocessed_videos/`、`02_tecplot_videos/`。文件名分别以 `raw_`、`preprocessed_`、`tecplot_` 开头，同名时追加 `_02`、`_03` 等短序号。 |

Tecplot 瞬态按 DAT 顺序从 1 编号，跨并行分块连续。批次按 `Tecplot_01`、`Tecplot_02` 命名。历史批次仍可查看和转视频。预处理与校核缓存保存在任务工作区供运行与恢复，成功发布后删除中间数据，保留用于核验和重试的任务记录，Windows 默认隐藏断点目录。

### ROI / Mask 编辑环境

ROI / Mask 编辑界面、几何服务和 Python 运行时一起随安装包分发。Python 运行环境作为 Tauri 资源装在安装目录的 `runtime/mask-python/`，主程序直接调用其中的 `python.exe`，不再在本地应用数据目录解包。发布版请用安装包分发，不能只复制 EXE。

从源码构建时，准备完整的 Windows x64 CPython 3.10.11 运行目录（含标准库、DLL 与 pip），复制到项目根目录下的 `runtime/mask-python/`，确保 `python.exe` 位于该目录顶层。若持有本机参考包，可使用其中 `reference/PIV_mask_pro/.python-runtime/3.10.11/tools/` 的内容。该构建输入需在每台构建机单独准备。再安装固定版本的依赖。

```powershell
& './runtime/mask-python/python.exe' -I -m pip install "scipy==1.15.3" "numpy==2.2.6" "Pillow==11.3.0" "h5py==3.15.1" "hdf5storage==0.2.2" "Shapely==2.1.2"
```

## 图像转 MP4

在「图像转视频」选择实验目录和来源，扫描后勾选序列。RAW 原图会自动读取并显示各工况保存的拍摄频率，可把频率不同的序列一起加入队列。选中的序列都有采集频率时，预览会按各自的频率估算源图时长。「覆盖采集 FPS」可为本次入队的 RAW 序列统一指定临时值。视频播放速度由播放 FPS 或目标播放时长决定。需要包含 `libx264` 编码器的 FFmpeg。页面会检测本机 `ffmpeg.exe`，也可以浏览指定路径。加入队列后开始导出，输出为 H.264 MP4。暂停会在当前视频完成后生效。队列记录保存在本机，重开时可继续等待中的项目。MP4 文件名保留可用的英文或数字序列信息，其余字符变为分隔符。无法提取序列名称时使用 `sequence`。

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

- 实验准备支持日期和 `d090_gain_v010_r01` 形式的参数生成，也支持自定义目录和工况名。两种方式兼容历史阶段目录别名。预览只读，生成前检查文件和链接冲突。用临时目录核对预览、实际生成，以及切换到工况管理后的扫描结果。
- 工况刷新只读，已识别的无图工况可进入筛选。清理采用「生成计划 → 用户确认 → 执行前复核」，只移除空目录。回归时应覆盖同时选中空工况与有数据工况，以及确认前有新文件进入的情况。
- 已在 Windows x64 发布版验证实验目录生成、工况扫描、TIFF 预览、清理复核及窄窗布局。详细验证记录见 [已完成内容](已完成内容.md)。桌面开发热更新和多显示器混合 DPI 尚无实机验证记录。
- 本地实验数据应放在仓库外，或放在已忽略的 `experiments/` 中。依赖、应用构建目录和扫描记录由 [`.gitignore`](.gitignore) 排除。

## 测速与误差结论

[3.0.3 基准复测](docs/benchmarks/2026-11-22/结论.md) · [MATLAB FFT 测速、Python 分阶段误差与优化原型](docs/benchmarks/2026-11-22/二次诊断.md)。

## 待完成与建议顺序

1. 增加 Tecplot 出图的断点续跑。

开发与构建细节参见[交接文档](交接文档.md)，近期变更与后续工作参见[当前任务](当前任务.md)和[已完成内容](已完成内容.md)。

## 图标来源

Windows 应用与 NSIS 安装程序使用用户选定的青色重绘图标。鼠族角色造型来自用户提供的《环世界》参考图，重绘加入了白茉莉胸针和流线。[PNG 图稿](src-tauri/icons/icon.png) · [Windows ICO](src-tauri/icons/icon.ico)

界面侧栏的品牌标志取自胸针上的白茉莉花。[透明 PNG](src/assets/jasmine-flower.png)

「设置 → 背景设置 → 背景图库」内置红巾旧梦、罄竹难书和苦命鸳鸯，也可批量导入本地 PNG、JPG 或 WebP（每张最大 20 MB）。导入的图片可分别重命名。点击卡片切换立绘，再次点击当前卡片即可隐藏。默认以 38% 不透明度在工作区右下角显示红巾旧梦。

每张图可分别设置左右镜像、上下翻转、水平对齐和两个方向的偏移。偏移范围均为 ±400 px，正值向右或向上。「恢复默认位置」将选中图片放回右下角，两个偏移量归零。图片、摆放、开关与不透明度即时生效并在重启后恢复。

归档页的蛇形图标来自 Microsoft，调整了图标尺寸和颜色，按 CC BY 4.0 使用。[VS Code Codicons](https://github.com/microsoft/vscode-codicons/blob/main/src/icons/snake.svg) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
