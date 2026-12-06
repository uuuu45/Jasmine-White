# Jasmine White

Jasmine White（茉莉白）是用于粒子图像测速（PIV）的 Windows 桌面工作站。前端使用 React 和 TypeScript，桌面进程使用 Tauri 2 和 Rust，图像与矢量处理由 Python 或 MATLAB / PIVlab 执行。

## 本地开发

准备 Node.js 24、npm、Rust stable MSVC 工具链、Visual Studio Build Tools 的「使用 C++ 的桌面开发」组件和 WebView2 Runtime。

在仓库根目录准备完整的 Windows x64 CPython 3.10.11（含标准库、DLL 和 pip）。将运行目录放到 `runtime/mask-python/`，使 `python.exe` 位于该目录顶层。然后安装依赖并启动桌面开发版。

```powershell
npm.cmd ci
& './runtime/mask-python/python.exe' -I -m pip install 'scipy==1.15.3' 'numpy==2.2.6' 'Pillow==11.3.0' 'h5py==3.15.1' 'hdf5storage==0.2.2' 'Shapely==2.1.2'
npm.cmd run tauri dev
```

单独开发前端时可运行 `npm.cmd run dev`。目录选择、文件读写和外部工具调用由 Tauri 进程提供。

| 功能 | 外部依赖 |
| --- | --- |
| MATLAB 预处理或矢量计算 | MATLAB、Image Processing Toolbox 和包含 `+preproc/PIVlab_preproc.m` 的 PIVlab。可通过 `PIVLAB_ROOT` 指定 PIVlab 安装目录。 |
| Tecplot 出图 | Tecplot 360 |
| MP4 导出 | 带 `libx264` 的 FFmpeg |

## 构建

```powershell
# 生成主程序
npm.cmd run tauri build -- --no-bundle -- --locked

# 生成包含 Python 环境的 Windows 安装包
npm.cmd run tauri build -- --bundles nsis -- --locked
```

主程序位于 `src-tauri/target/release/Jasmine White.exe`。NSIS 安装包位于 `src-tauri/target/release/bundle/nsis/`，已发布的安装包见 [GitHub Releases](https://github.com/uuuu45/Jasmine-White/releases)。

## 源码入口

| 模块 | 前端 | 桌面后端 |
| --- | --- | --- |
| 应用和命令注册 | [App.tsx](src/App.tsx) | [main.rs](src-tauri/src/main.rs)、[Tauri 配置](src-tauri/tauri.conf.json) |
| 实验准备和工况管理 | [ExperimentPreparation.tsx](src/pages/ExperimentPreparation.tsx)、[Conditions.tsx](src/pages/Conditions.tsx) | [experiment.rs](src-tauri/src/experiment.rs)、[conditions.rs](src-tauri/src/conditions.rs) |
| ROI、Mask 与预处理 | [PivRoi.tsx](src/pages/PivRoi.tsx)、[PivPreprocessing.tsx](src/pages/PivPreprocessing.tsx) | [mask_editor.rs](src-tauri/src/mask_editor.rs)、[pivlab.rs](src-tauri/src/pivlab.rs) |
| 矢量计算与批处理 | [PivCalculation.tsx](src/pages/PivCalculation.tsx)、[PivBatch.tsx](src/pages/PivBatch.tsx) | [Python PIV](src-tauri/src/plugins/python_piv_preview/)、[MATLAB 批处理](src-tauri/src/jasmine_batch_vectors.m) |
| Tecplot 与工况校准 | [TecplotParameters.tsx](src/pages/TecplotParameters.tsx)、[CaseCalibration.tsx](src/pages/CaseCalibration.tsx) | [tecplot_config.rs](src-tauri/src/tecplot_config.rs)、[tecplot_worker.py](src-tauri/src/tecplot_worker.py) |
| 视频导出 | [Video.tsx](src/pages/Video.tsx) | [video.rs](src-tauri/src/video.rs) |

## 实验目录与 PIVPOD

- 实验根目录包含 `00_config/`、`01_raw_videos/` 和各工况目录。POD、重构和 SPOD 分别写入同级的 `04_pod/<工况名>/`、`05_pod_reconstruction/<工况名>/`、`06_spod/<工况名>/`。
- 每个工况包含 `00_raw/`、`01_pivlab/`、`02_tecplot/` 和 `03_result/`，分别用于原图、PIVlab 输出、DAT 和出图结果。
- `00_config/pivpod.json` 的 `caseSettings` 以工况目录名为键。`captureFps` 为相机拍摄频率，`velocitySampleRateHz` 为相邻 DAT 速度场的采样频率，两者单位均为 Hz。
- 工况目录下的 `piv_calibration.json` 记录空间分辨率 `mm_per_px` 和 A/B 图像间隔 `interval_ms`。Tecplot 与 PIVPOD 共用这份校准。
- 共享 ROI / Mask 位于 `00_config/roi_mask_shared/`。工况内的 `roi_mask_case/` 优先于共享配置。

## 第三方素材与代码

- `piv_mask` 几何模块来自 PIV Mask Pro，保留原始 [MIT 许可声明](src-tauri/src/mask_editor/piv_mask/LICENSE)。
- 归档页蛇形图标来自 Microsoft 的 [VS Code Codicons](https://github.com/microsoft/vscode-codicons/blob/main/src/icons/snake.svg)，按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用，调整了尺寸和颜色。
- Windows 应用图标根据用户提供的《环世界》角色参考图重绘，加入白茉莉胸针和流线。
