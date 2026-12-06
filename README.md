# 茉莉白 Jasmine White

茉莉白是一款用于粒子图像测速（PIV）的 Windows 桌面工作站，支持管理实验工况、计算速度场、用 Tecplot 出图和导出视频。

## 下载与安装

**[下载 Windows 64 位安装包（v5.1.1）](https://github.com/uuuu45/Jasmine-White/releases/download/v5.1.1/Jasmine-White_5.1.1_x64-setup.exe)**

下载 `.exe` 后双击安装。安装包自带 Python 运行环境，可在「设置 → 插件管理」启用 Python 图像预处理和 PIV 矢量计算。

[更新说明与历史版本](https://github.com/uuuu45/Jasmine-White/releases)

## 开始使用

1. 在「实验准备」创建实验，或在「工况管理」打开已有实验的根目录。各工况的原图放在自己的 `00_raw/` 文件夹中。

2. 在「参数配置 → PIVlab」设置图像预处理、ROI / Mask 和矢量计算参数。

3. 需要按实际尺寸和速度出图时，在「参数配置 → Tecplot → 工况校准」选择两点测距或三点取圆，填写实际长度或直径及 A/B 图像间隔。已记录该工况的相机拍摄频率时，可以用它自动填入间隔。

4. 在「运行工作站」勾选工况，运行 PIV 分析、Tecplot 出图或两者串联。需要 MP4 时，可在「图像转视频」选择原图、预处理图或 Tecplot 图像序列导出。

- 使用 MATLAB 方案时需安装 MATLAB、Image Processing Toolbox 和 PIVlab。
- Tecplot 出图需要 Tecplot 360。
- MP4 导出需要支持 `libx264` 的 FFmpeg。

可在「设置 → 工具链」检查 MATLAB、PIVlab 和 Tecplot 360。

## 界面预览

以下为首次启动的默认界面，尚未打开实验目录。

### 实验准备

![实验准备界面，显示工况命名参数和目录结构预览区](docs/screenshots/experiment-setup.png)

### Tecplot 出图设置

![Tecplot 出图设置界面，显示工况选择、出图单位和 PNG 输出选项](docs/screenshots/tecplot-setup.png)

### 主题与背景设置

![主题与背景设置界面，显示蓝白碗、小克橙、嘉豪灰三个主题及内置背景图库](docs/screenshots/settings.png)

## 与 PIVPOD 联动

在 PIVPOD 中选择同一个实验根目录，即可查看哪些工况可做 POD 分析，以及哪些工况已有时均流场。POD、重构和 SPOD 的结果分别保存在实验根目录下的 `04_pod/`、`05_pod_reconstruction/` 和 `06_spod/`。

## 许可证

项目原创源码采用 MIT 许可证。第三方素材和代码按各自的许可使用。

[查看许可证](LICENSE)

## 素材来源

- 归档页蛇形图标来自 Microsoft 的 VS Code Codicons，调整了尺寸和颜色。[图标来源](https://github.com/microsoft/vscode-codicons/blob/main/src/icons/snake.svg) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- 应用图标根据《环世界》鼠族与萌塬mod图片AI重绘。（~~可爱捏~~）

[源码构建说明](docs/development.md)
