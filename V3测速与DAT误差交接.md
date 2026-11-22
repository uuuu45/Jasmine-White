# 茉莉白 V3 MATLAB PIV 测速与 DAT 误差对比

交接日期 2026-11-21。本文记录 `d090_gain_v012_r02` 的 V3.0.0 对照方案。该方案完成了基线 EXE 构建和试验准备，尚未开始计时和 DAT 对比。此前 32 对图像的运行核对过结果一致性，4 进程请求当时触发了串行回退。仓库另收录了 `d090_gain_v015_r03` 的 V3.0.3 实测结果。[V3.0.3 涡量误差复测](docs/benchmarks/2026-11-22/结论.md)

## 用户要的结果

- 选一个真实工况做同源 A/B 测试，给出 V3 优化前后的实际用时和提速比例。两边都使用已安装的原版 MATLAB / PIVlab，并导出原始 FFT Session、图像校核 Session 和 Tecplot DAT。
- 逐帧、逐网格点比较两边的 DAT，以旧版输出为基线。交付可打开的误差图、整体统计表和逐帧统计 CSV。这里的误差指新旧版本数值差。
- 保护已有工况。只在本交接目录下的实验副本跑任务，原实验路径仅用于读取输入和前后检查。继续使用现有 V3 发布文件，测速本身无需提交代码或升版。

## 在另一台电脑复现

下载 ZIP 后解压到新的测速目录。包内有 `261120/00_config` 和 `261120/d090_gain_v012_r02/00_raw`，包含 129 张 TIFF 和 6 份配置文件，SHA-256 清单与使用说明在 ZIP 根目录。需要登录能访问本私有仓库的 GitHub 账号。[下载测速数据包](https://github.com/uuuu45/Jasmine-White/releases/download/v3.0.0/jasmine-white-v3-piv-benchmark-data.zip)

把解压出的 `261120` 复制到各轮独立目录，再在对应 EXE 中打开该轮目录。两版都处理全部 129 张图，背景输入也是这 129 张图。本机有完整 3000 张副本，若需跨电脑比较，请两边都使用 ZIP 的 129 张输入。

没有对应 EXE 时，在两份独立的仓库副本分别检出 `2c329aced01faa09b8e2b1d6b74d444172d3b0fd` 和 `v3.0.0`，按仓库 README 的 Windows 构建步骤生成，用各自目录的 `src-tauri/target/release/Jasmine White.exe`。MATLAB 与 PIVlab 在测速电脑上沿用本机安装。

数据包的 SHA-256 为 `b9c76857c0d0b29d7d0216b26d597103172dd7383e345a7548794a8c0b2b3902`。

## 本机路径与已准备的资产

| 项目 | 路径或值 |
| --- | --- |
| 代码仓库 | `E:/_EXP_Date/20260704_cavity/Jasmine-White` |
| 试验根目录 | `E:/_EXP_Date/20260704_cavity/_benchmarks/PIV-speed-261121-v3` |
| 原实验，仅供读取 | `E:/_EXP_Date/20260704_cavity/01_exp/261120` |
| 选中工况 | `d090_gain_v012_r02`，原工况有 3000 张 TIFF |
| 旧版 | 本目录 `baseline-2c329ac.exe`，由 `2c329aced01faa09b8e2b1d6b74d444172d3b0fd` 实际编译 |
| V3 | `E:/_EXP_Date/20260704_cavity/Jasmine-White/src-tauri/target/release/Jasmine White.exe`，版本 3.0.0，提交 `997a14b2d1bd7f8f3ed4be4fcbe1cfbd25ee0759` |
| MATLAB | `D:/Program/MATLAB/R2022b/bin/matlab.exe`；此前运行确认 PIVlab 3.14 |
| Python | `E:/_EXP_Date/20260704_cavity/piv-flowlab/.venv/Scripts/python.exe`，已确认有 NumPy、h5py、Pillow；该环境暂无 Matplotlib |

本目录的 `fixture.py` 先记录原实验所有目录及文件的路径、大小和修改时间，以及选中工况原有两份 Session 的 SHA-256，保存为 `original-before.json`。接着把 3000 张 TIFF 复制到 `source-copy`，核对前 129 张图片的 SHA-256。三个副本 `baseline/261120`、`v3-serial/261120`、`v3-parallel/261120` 的原图只链接到本目录的 `source-copy`，与原工况文件没有硬链接，MAT 和 ROI 配置各自复制。三个副本已准备完成。准备后核验了原实验 33,088 条路径的元数据，选中工况的两份原始 Session 哈希也均一致。开始跑测前再确认副本没有遗留 DAT 或 Session。需要重跑时另建空试验目录。

## 跑测顺序与计时

1. 用同一选中工况的前 129 张原图计算 128 个连续图像对。读取副本保存的预处理、ROI / Mask 和计算参数。副本保留 3000 张图，因此实际参数如有全序列背景计算，可以使用完整背景输入。记录实际配对、背景方式、ROI、FFT 窗口、速度校核和相关性校核参数。
2. 同机顺序执行旧版、V3 设为 1 个进程、V3 请求 4 个进程，均为全 MATLAB 路径，使用各自的空试验副本。V3 串行可单独看算法流程改动，V3 并行可看额外收益。运行期间不要并行启动另一组测速。机器为 i7-12700、32 GB RAM，前期检查约 21 GB 可用。MATLAB 日志可能报告资源限制、工具箱缺失、回退或重试，表里应写实际进程数与状态。可以先对 129 张样本报告结论，边界写明只覆盖这个工况和这 128 对，整组 2999 对耗时需要另测。
3. 可从两个 EXE 的工作站界面跑；也可通过隔离的 WebView2 测试窗口调用同一个 Tauri 命令，采集阶段事件以便计时。每次用独立 `WEBVIEW2_USER_DATA_FOLDER`，只启动自己的测试进程。界面测试的本机示例是 `%TEMP%/jasmine-workbench-qa-4f5d2eee06f84e009f6d08b204015765/run-smoke.ps1` 和同目录的 `check-workbench.mjs`，其中的实验路径和测试流程须换成本试验副本。可用回环端口 CDP 记录事件，结束后只关闭测试启动的进程。
4. 直接调用时先执行 `load_piv_configuration({ root })` 获取 `settings`。用 `analyze_pivlab_batch` 传 `{ root, case: 'd090_gain_v012_r02', images: 129, preprocessing: settings, pythonPreprocessing: false, onProgress }`。V3 额外传 `matlabWorkers: 1` 或 `4`；旧版该参数不存在。Tauri 的进度字段和参数以 `src-tauri/src/piv_batch.rs` 及旧提交相同路径为准，前端调用示例在 `src/plugins/python-piv-preview/index.ts`。事件通道是 Tauri `Channel`，如果通过隔离 WebView2 的 `__TAURI_INTERNALS__` 调用，可参照本地 `node_modules/@tauri-apps/api/core.js` 的序列化和回调实现。启动任务前校验解析后的 root 位于本试验目录，且每轮输出目录为空。
5. 从提交分析任务到返回 DAT 成功记录墙钟总耗时，另记读取/背景/预处理、FFT、FFT Session 保存、速度/图像校核、图像校核 Session 保存和 DAT 导出耗时。保留原始时间戳及 `notice` 事件。V3 合并校核时，速度扫描与图像校核用合计口径对比。 MATLAB 进度中 FFT 的阶段耗时需含进程池启动，若只能分开测就在表中分别标注。导出后确认每轮都有 128 个 DAT 和两个可读、非空的 MAT Session。用 `(旧耗时 - 新耗时) / 旧耗时` 算耗时降幅，用 `旧耗时 / 新耗时` 算加速倍数。发生回退、重试、明显冷热缓存差异时在结果旁标注。

## DAT 对比及交付

- 主对照为旧版与 V3 请求 4 进程的实际产出，V3 串行可作为补充。按文件中的原图 A/B 或帧号配对，校验 128 对齐全、14 列变量一致、ZONE 的 I/J 与数据点数吻合、同一帧的 x/y 网格一致。先做 SHA-256 或内容逐文件比较，再解析和统计数值差，避免把表头差当成数值差。
- 旧版及 V3 的 DAT 格式见 `src-tauri/src/piv_dat.rs`。先独立统计 `isNaN` 标记变化和有效覆盖率，速度和导数误差使用两边共同有效的有限值。报告差值方向为 V3 减旧版，至少给 U、V、速度大小、涡量的 MAE、RMSE、P95 绝对误差及最大绝对误差。U/V/速度大小单位为 px/frame，涡量为 1/frame。表内说明样本点数，若对比方向角差使用环形角距离。其余列可列出全量一致性或差异统计。
- 给出逐帧 RMSE/最大绝对误差趋势，以及最明显差异帧的空间误差图，明确帧号、x/y、变量与单位。颜色范围按实际差值明确标注。若全数值相同，图和表明确显示零差异，不用人为制造波动或放大色标。可用 MATLAB 绘图并导出 PNG，或在试验目录的隔离 Python 环境绘图，无需改应用运行环境。
- 建议在试验目录交付 `测速与误差报告.md`、`DAT误差图.png`、`DAT逐帧误差.csv` 和原始计时日志。最终给用户实际测试结果、误差和工况保护核验结论，并链接可查看的文件。

## 原工况保护核验

跑测前确认快照仍代表原实验当前状态，若期间用户的独立作业改动了原实验，记录差异并在正式跑测前另存新快照。跑完后从本目录执行以下只读核验。它会在本目录写 `original-after.json`，并比较整个实验的文件/目录清单、大小、修改时间及所选工况两份原始 Session 哈希。任何差异都先定位，不对原实验执行删除、重置或回写。

```powershell
& 'E:/_EXP_Date/20260704_cavity/piv-flowlab/.venv/Scripts/python.exe' -B fixture.py verify
```
