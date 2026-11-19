# Jasmine White · 项目交接

交接日期 2026-11-19。Jasmine White 是用于管理 PIV 实验的 Windows 桌面应用。当前版本为 `0.1.0`，采用 Tauri 2、React、TypeScript 和 Rust。桌面应用启动后进入「实验准备」。

## 当前可用功能

| 模块 | 交接状态 |
| --- | --- |
| 实验准备 | 可选实验父目录、校验参数、预览目录树、创建目录并设为当前实验。预览和生成共用规则，生成可重试并保留已有数据。 |
| 工况管理 | 可扫描当前实验或打开已有实验，按工况统计原图、DAT 和发布 PNG。支持搜索、筛选、排序、分页、批量选择，以及原图翻页、帧号跳转和悬停放大。清理仅适用于选中的空工况。 |
| 参数配置 | 已有 PIVlab、ROI/Mask 和 Tecplot 的页面布局。参数保存、原图坐标编辑和外部工具调用待接入。 |
| 运行工作站、图片转视频、实验归档 | 已有页面布局。任务执行、恢复、视频导出及归档待接入。 |
| 设置 | 支持主题切换和内置资源监控插件启停。背景保存待接入。 |

应用提供 C「海军蓝 + 科技蓝」、D「暖灰 + 赤陶铜」、E「全深色 + 柔和琥珀」三套主题，默认 E。窗口基准为 1440×900，最小为 760×420，均为逻辑像素。当前实验和表单草稿保留在应用会话中，重启后需重新选取实验。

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

1. 将当前实验、选中的工况与参数配置衔接起来，确定跨重启恢复的字段和保存位置。
2. 逐项对照 Gradio 的 PIVlab、ROI/Mask 和 Tecplot 参数与回调，再接入参数校验、原图坐标和工具适配器。
3. 接入运行队列的任务输入、日志、进度与恢复逻辑。继续按技术文档实现视频、归档及设置模块。

接手后更新 [当前任务](当前任务.md) 和 [已完成内容](已完成内容.md)，记录实际变更、验证结果与待办。
