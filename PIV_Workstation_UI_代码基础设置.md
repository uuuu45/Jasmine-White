# PIV Workstation UI 代码基础设置

> 版本：1.0  
> 日期：2026-11-19  
> 用途：作为 UI 工程初始化与界面编码的技术基线，供开发者或后续 Agent 使用。  
> 本次交付为文档，未创建应用工程、安装依赖或执行应用构建。

## 1. 采用的技术路线

推荐组合：**React + TypeScript + Vite + 自定义 CSS**；ROI/Mask 画布使用 **React-Konva**；界面完成后接入 **Tauri 2**，形成桌面应用。**Tailwind CSS 为可选辅助，不是基础依赖。**

| 技术 | 用途 | 接入阶段 |
| --- | --- | --- |
| React | 导航、页面、表单、表格、设置与公共组件 | 前端初始化 |
| TypeScript | 界面代码与交互数据的类型约束 | 前端初始化 |
| Vite | 本地开发、热更新与前端构建 | 前端初始化 |
| 自定义 CSS | 配色、渐变、布局、圆角、阴影与三套主题 | 页面开发 |
| React-Konva + Konva | 图像、ROI/Mask 几何对象及画布交互 | 开始开发画布时 |
| Tauri 2 | 桌面窗口、桌面端接入与应用打包 | 前端可以独立运行后 |
| Tailwind CSS 4 | 辅助编写布局、间距与状态样式 | 可选，见第 10 节 |

主要代码文件为 `.tsx`、`.ts` 和 `.css`。接入 Tauri 后增加 `src-tauri/` 下的 Rust 与配置文件；普通页面布局仍由 React 和 CSS 完成。Tauri 可接入现有前端工程。[Tauri 手动接入说明](https://v2.tauri.app/start/create-project/)

### 1.1 与已有文档的关系

- 《PIV Workstation UI 实现与代码要求》：继续承接产品范围与后续实现约束。
- 《PIV Workstation UI 视觉设计与审美规范》：继续承接页面构图、来源色板、组件层次与视觉验收。
- 本文：补充本轮推荐的具体前端路线与初始化方法，不修改前两份文档。

旧技术文档将框架留作开放决定；本文按本轮要求，把推荐方案整理成可执行的基础设置。本文中的目录、窗口尺寸和样式示例是开发起点，不代表已经搭建的工程或最终视觉批准值。

### 1.2 当前工作范围

当前先完成页面外观和必要的界面交互。算法、外部工具调用、真实插件加载、后台任务和磁盘操作另行接入；不在本文展开业务逻辑设计。

## 2. 开发环境与版本记录

### 2.1 前端阶段

准备 Node.js 的受支持 LTS 版本及其自带的 npm。按查阅时 Vite 官方要求，Node.js 需满足 20.19+ 或 22.12+；具体模板可能要求更高版本，应使用受支持的较新 LTS 并遵循安装提示。[Vite 环境要求](https://vite.dev/guide/)

在终端检查：

```powershell
node --version
npm --version
```

编辑器可以使用 VS Code 或其他支持 TypeScript、React 和 CSS 的编辑器，不绑定特定编辑器插件。

### 2.2 Tauri 桌面阶段

接入 Tauri 2 时，再准备 Rust stable 工具链。若在 Windows 上开发，还需 Microsoft C++ Build Tools 的“使用 C++ 的桌面开发”组件及 WebView2 Runtime；Windows Rust 工具链采用 MSVC 路线。其他操作系统按各自要求准备环境。[Tauri 各平台环境要求](https://v2.tauri.app/start/prerequisites/)

```powershell
rustc --version
cargo --version
```

能运行以上命令只说明命令可用，桌面编译工具和运行环境仍需通过实际 Tauri 构建核验。本文以 Windows 提供桌面环境说明，不将产品限定为 Windows。

### 2.3 依赖锁定

- 初次初始化允许使用官方生成器的 `@latest`；生成后以项目实际版本和锁文件为准。
- 同一工程统一使用 npm，保留 `package-lock.json`；不同时维护多种包管理器锁文件。
- 接入 Tauri 后同时保留 `src-tauri/Cargo.lock`。
- 已有有效锁文件的工程，日常复现环境使用 `npm ci`；新增依赖或首次安装使用 `npm install`。
- 升级依赖单独进行，不在每次开发前删除锁文件或自动升级。
- 记录实际 Node、npm、React、Vite、TypeScript、Konva、Tauri 与 Rust 版本；本文不提供未经实际安装验证的版本组合。

## 3. 初始化前端工程

以下命令适用于一个新的、独立的工程目录。进入自己选定的项目父目录后逐行执行；`piv-workstation` 为建议目录名。已有工程时先检查其配置，不重复执行生成器覆盖文件。

```powershell
npm create vite@latest piv-workstation -- --template react-ts
cd piv-workstation
npm install
npm run dev
```

该命令使用 Vite 的 React + TypeScript 模板；初始化方式依据 [Vite 官方指南](https://vite.dev/guide/)。

确认浏览器显示模板页面后，可停止开发服务器，进行一次基础检查：

```powershell
npm run lint
npm run build
```

保留模板生成的 ESLint、TypeScript 与构建配置。若所用模板没有 `lint` 脚本，应先补齐检查配置，并在记录中说明，不能把“未运行”写成“通过”。

### 3.1 固定开发地址

把工程根目录的 `vite.config.ts` 设置为：

```ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
});
```

本文统一使用 `http://127.0.0.1:5173`。固定端口是为了与后续 Tauri 配置保持一致；端口占用时直接报错，处理占用后重试。该简化配置面向本机桌面开发，移动设备与其他系统的兼容设置应按目标平台补充。[Vite 端口选项](https://vite.dev/config/server-options.html#server-strictport)、[Tauri 的 Vite 接入说明](https://v2.tauri.app/start/frontend/vite/)

### 3.2 保留模板检查，替换模板外观

开始搭建工作站布局时，移除模板示例 Logo、计数器，以及模板 CSS 中用于居中展示的 `#root` 最大宽度、全局居中和示例按钮样式，避免覆盖工作站样式。不要为替换外观删除 TypeScript、ESLint 或 Vite 配置。

## 4. 建议目录结构

以下是按职责划分的建议，随页面开发逐步建立，不要求预先创建所有空目录。

```text
piv-workstation/
├─ public/                         静态文件
├─ src/
│  ├─ app/
│  │  └─ AppShell.tsx              应用外壳与页面组合
│  ├─ components/
│  │  ├─ layout/                  导航、顶部栏、状态栏、操作带
│  │  └─ ui/                      按钮、输入框、Tab、面板、表格基础组件
│  ├─ pages/
│  │  ├─ experiment/              实验准备
│  │  ├─ conditions/              工况管理
│  │  ├─ parameters/              PIVlab 三页及 Tecplot 页面
│  │  ├─ workstation/             运行工作站
│  │  ├─ video/                   图像转视频
│  │  ├─ archive/                 归档与清理
│  │  └─ settings/                背景设置、插件管理
│  ├─ canvas/                     ROI/Mask 画布与图层组件
│  ├─ themes/                     主题标识和主题切换辅助代码
│  ├─ styles/                     tokens.css、global.css、components.css
│  ├─ assets/                     标志、图标、示例图等本地资源
│  ├─ mocks/                      明确标记的 UI 演示数据
│  ├─ types/                      共享的界面类型
│  ├─ App.tsx                     应用入口组件
│  └─ main.tsx                    React 挂载与全局样式导入
├─ src-tauri/                     第 9 节接入后生成
├─ package.json
├─ package-lock.json
├─ vite.config.ts
└─ tsconfig*.json
```

- 组件文件使用 PascalCase，例如 `PrimaryButton.tsx`；普通辅助模块使用可辨识的名称，例如 `theme.ts`。
- 页面负责组合，公共组件负责一致的外观与基础交互。重复出现的控件应复用，避免每页独立复制样式。
- 使用模板默认相对导入即可；如果以后添加 `@/` 别名，需要同步配置 Vite 与 TypeScript。
- 少量页面切换可先用明确的页面标识；需要路由时再加入统一方案，不提前堆叠状态与路由依赖。

## 5. 样式与三主题基础设置

### 5.1 CSS 分工

| 文件 | 内容 |
| --- | --- |
| `tokens.css` | 主题颜色、尺寸、间距、圆角等变量 |
| `global.css` | 盒模型、字体、根容器和基础页面规则 |
| `components.css` | 公共按钮、面板、表单和状态样式 |
| 页面局部 CSS | 该页特有的分栏、排版和布局 |

在 `src/main.tsx` 中，按以下顺序导入全局样式，其余 React 挂载代码保留模板内容：

```ts
import './styles/tokens.css';
import './styles/global.css';
import './styles/components.css';
```

避免把完整效果图设为背景来冒充可交互界面。布局、按钮、输入框和文字均应成为实际组件；科学图像与装饰背景单独管理。

### 5.2 主题变量示例

以下 C/D/E 核心颜色取自已有视觉规范的来源色板；按钮文字、焦点样式及尺寸为本文建议起点。暖黑铜橙是否调整 E，仍沿用原文档的待确认状态。

`src/styles/tokens.css`：

```css
:root {
  --sidebar-width: 220px;
  --topbar-height: 60px;
  --statusbar-height: 30px;
  --page-padding: 24px;
  --panel-gap: 16px;
  --control-height: 38px;
  --radius: 8px;
}

/* C 同时提供未设置 data-theme 时的基础回退，不代表产品默认项已决定。 */
:root,
:root[data-theme='C'] {
  color-scheme: light;
  --surface-app: #f3f6fb;
  --surface-sidebar: #1d2738;
  --surface-panel: #ffffff;
  --text-main: #1e2a36;
  --text-secondary: #6a7a8c;
  --border: #dfe6f0;
  --accent: #477bd1;
  --primary-top: #5a8fe6;
  --primary-bottom: #3e73c9;
  --primary-text: #ffffff;
  --focus-ring: #477bd1;
}

:root[data-theme='D'] {
  color-scheme: light;
  --surface-app: #f6f3ef;
  --surface-sidebar: #302c29;
  --surface-panel: #fffffc;
  --text-main: #2f2a26;
  --text-secondary: #7c7068;
  --border: #e6e0d9;
  --accent: #b96d4b;
  --primary-top: #cd835f;
  --primary-bottom: #b96d4b;
  --primary-text: #ffffff;
  --focus-ring: #b96d4b;
}

:root[data-theme='E'] {
  color-scheme: dark;
  --surface-app: #1d222a;
  --surface-sidebar: #171b21;
  --surface-panel: #262d37;
  --text-main: #f2f4f7;
  --text-secondary: #aab3bf;
  --border: #353e49;
  --accent: #e5a05a;
  --primary-top: #f0b26d;
  --primary-bottom: #e5a05a;
  --primary-text: #171b21;
  --focus-ring: #e5a05a;
}
```

这些是最小主题变量，还需在组件状态页中补齐输入框、禁用、选中、成功、警告、错误等语义变量。示例文字颜色未经实机验收，尤其应检查 C/D 按钮渐变较亮位置；若不足，调整文字或背景，不为复刻截图牺牲可读性。

`src/themes/theme.ts`：

```ts
export type ThemeId = 'C' | 'D' | 'E';

export function applyTheme(theme: ThemeId): void {
  document.documentElement.dataset.theme = theme;
}
```

在主题选择控件中调用 `applyTheme('C')`、`applyTheme('D')` 或 `applyTheme('E')`。上例只负责即时切换，未实现偏好保存；默认主题和是否记忆选择按后续决定补充。

### 5.3 基础 CSS 示例

`src/styles/global.css`：

```css
* {
  box-sizing: border-box;
}

html,
body,
#root {
  width: 100%;
  min-width: 0;
  min-height: 100%;
  margin: 0;
}

body {
  background: var(--surface-app);
  color: var(--text-main);
  font-family: 'Segoe UI', 'Microsoft YaHei', sans-serif;
  font-size: 14px;
  line-height: 1.5;
}

button,
input,
select,
textarea {
  font: inherit;
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
textarea:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}
```

该字体列表是以 Windows 为例的系统字体回退，最终字体与其他平台回退按视觉规范确定。表格数值可使用 `font-variant-numeric: tabular-nums` 保持列内对齐。

`src/styles/components.css` 的主按钮起点：

```css
.button-primary {
  min-height: var(--control-height);
  padding: 0 18px;
  border: 1px solid transparent;
  border-radius: var(--radius);
  background: linear-gradient(
    to bottom,
    var(--primary-top),
    var(--primary-bottom)
  );
  color: var(--primary-text);
  font-weight: 600;
  box-shadow: 0 2px 4px rgb(0 0 0 / 12%);
  cursor: pointer;
}

.button-primary:not(:disabled):hover {
  box-shadow: 0 3px 6px rgb(0 0 0 / 20%);
}

.button-primary:not(:disabled):active {
  box-shadow: inset 0 1px 3px rgb(0 0 0 / 24%);
}

.button-primary:disabled {
  box-shadow: none;
  cursor: not-allowed;
  opacity: 0.55;
}
```

这是样式示例，完整组件仍需补充执行中、尺寸与图标组合。次级按钮和危险按钮使用独立样式，不能所有动作都套用主按钮。通用按钮默认采用 `type="button"`，仅明确提交表单时使用 `type="submit"`。

## 6. 页面与公共组件约定

### 6.1 先做公共外壳

先实现侧栏、顶部上下文栏、主内容区、底部状态栏和页面操作带，再放入各页面内容。不要在每个页面各写一套导航和状态栏。

推荐首先实现的公共组件：

- 按钮、图标按钮、输入框、数值框、下拉框、复选框、开关。
- Tab、面板、状态标签、表格、空态和加载态。
- 页面标题、分栏容器、画布工具栏、底部操作带。

图标采用统一的矢量图标来源或项目 SVG；不混用 emoji、不同笔画风格的图标和截图裁切图标。大型组件库暂不作为基线依赖；如引入，应核对定制能力与已有视觉风格。

### 6.2 页面范围

| 模块 | UI 页面/内容 |
| --- | --- |
| 实验准备 | 实验生成表单、目录结构展示 |
| 工况管理 | 工况表格、筛选、详情 |
| 参数配置 | PIVlab/Tecplot 上层切换；PIVlab 下的图像与预处理、ROI 与 Mask、计算与校验 |
| 运行工作站 | 流程选择、队列、阶段、日志与操作区 |
| 图像转视频 | 来源、序列元数据、输出参数与队列；不提供媒体预览 |
| 归档清理 | 范围、文件类别、工况清单与结果展示 |
| 设置 | 背景设置、插件管理互斥标签 |

Tecplot 独立页缺少完整定稿图，先沿用公共外壳；内容以已有规范与后续材料为准，不凭空填入参数。

### 6.3 布局编码

- 主体布局使用 CSS Grid，工具栏和短操作组使用 Flexbox。
- 可收缩的内容列使用 `minmax(0, 1fr)`，必要时给子项设置 `min-width: 0`，避免长路径撑破页面。
- 画布占据主要弹性空间；窗口变小时先收起辅助面板，不等比例缩小所有文字。
- 弹层、下拉菜单、提示和固定操作带使用统一层级规则。
- 背景图片只属于装饰层，不为科学画布或整个根容器设置统一透明度。

## 7. ROI/Mask 画布基础

开始做画布时，在前端工程根目录安装：

```powershell
npm install react-konva konva
```

React-Konva 为 Konva 提供 React 组件绑定；可用图形、事件和 Transformer 作为选中及尺寸调整的基础。[React-Konva 入门](https://konvajs.org/docs/react/index.html)、[Transformer 示例](https://konvajs.org/docs/react/Transformer.html)

建议职责划分：

- `Stage`：画布容器与视图尺寸。
- `Layer`：图像、几何叠加和编辑辅助等图层。
- `Image`：显示实际科学图像。
- `Rect`、`Line` 等：ROI 与 Mask 几何对象。
- `Transformer` 或自定义控制点：对象选择与调整。

画布工具栏、图层列表与属性面板继续使用普通 React 组件。几何对象保存原图坐标；缩放和平移属于视图变换。DOM 尺寸变化时同步调整 Stage，不能只放大画布外层 CSS。

Konva 是绘图基础库，不是已完成的 PIV 编辑器。多边形顶点编辑、历史操作及几何约束需要后续自行实现；具体规则仍由已有技术规范和产品决定承接。

## 8. TypeScript 与开发数据约定

- 保留模板的 TypeScript 严格检查，不通过关闭检查或大面积使用 `any` 解决类型错误。
- 共享界面对象使用明确类型；页面特有类型可与页面放在一起。
- 纯 UI 阶段用 `src/mocks/` 提供演示数据，并在界面或演示说明中明确标记。
- 不把截图中的数值、路径、插件清单和状态写成真实环境的默认事实。
- 主题切换、Tab、图层显示等 UI 交互先在前端实现；浏览器演示阶段不依赖 Tauri API 才能打开页面。
- 不向前端代码或 `VITE_*` 环境变量写入私密凭据；前端资源会随应用分发。

## 9. 后续接入 Tauri 2

### 9.1 在现有前端目录增加桌面外壳

完成第 2.2 节环境准备后，在 `piv-workstation` 根目录执行：

```powershell
npm install --save-dev @tauri-apps/cli@^2
npm pkg set scripts.tauri=tauri
npx tauri init
```

使用 Tauri CLI 给现有前端增加桌面工程，不再在同一目录重复运行另一套前端生成器。[Tauri CLI](https://v2.tauri.app/reference/cli/)

如果前端需要调用 Tauri 的 JavaScript API，再安装：

```powershell
npm install @tauri-apps/api@^2
```

CLI/API 均限定 Tauri 2 系列；保留生成的 Cargo 配置与锁文件，核对实际依赖兼容性。本文不添加文件系统、Shell 等插件。

### 9.2 初始化时核对的值

| 项目 | 本文建议 |
| --- | --- |
| 应用名/窗口标题 | PIV Workstation |
| 前端产物目录 | `../dist`，相对于 `src-tauri/` |
| 开发地址 | `http://127.0.0.1:5173` |
| 前端开发命令 | `npm run dev` |
| 前端构建命令 | `npm run build` |

在生成的 `src-tauri/tauri.conf.json` 中，合并以下 `build` 部分，保留其他生成内容：

```json
{
  "build": {
    "beforeDevCommand": "npm run dev",
    "beforeBuildCommand": "npm run build",
    "devUrl": "http://127.0.0.1:5173",
    "frontendDist": "../dist"
  }
}
```

这是配置片段，不是可以单独替换整个文件的完整配置。字段和目录关系依据 [Tauri Vite 接入说明](https://v2.tauri.app/start/frontend/vite/) 与 [Tauri 配置参考](https://v2.tauri.app/reference/config/)。

### 9.3 窗口设置起点

在生成配置已有的主窗口对象中设置以下字段，其他窗口属性保留：

```json
{
  "title": "PIV Workstation",
  "width": 1440,
  "height": 900,
  "minWidth": 1280,
  "minHeight": 800,
  "resizable": true,
  "decorations": true
}
```

尺寸只是本文建议起点，需按实际屏幕、DPI 和内容调整。当前保留系统标题栏；前端不要再绘制一套相同的最小化、最大化、关闭按钮。自定义标题栏留到需要时再单独实现。

沿用生成器的基础权限配置，业务能力需要时再按范围添加；不为界面原型一次性开放全部系统能力。

### 9.4 开发与构建

先停止单独运行的 Vite 服务，再执行：

```powershell
npm run tauri dev
```

Tauri 会根据 `beforeDevCommand` 启动前端服务，不必另开一个使用相同端口的服务。桌面发布构建使用：

```powershell
npm run tauri build
```

最终构建结果以终端实际输出为准，可能需要下载构建依赖。Windows 安装包通常位于默认配置下的 `src-tauri/target/release/bundle/`；具体形式由打包配置和环境决定。[Tauri Windows 打包说明](https://v2.tauri.app/distribute/windows-installer/)

## 10. 可选：加入 Tailwind CSS 4

如果团队倾向使用工具类编写布局，可以在现有工程加入 Tailwind；自定义主题仍集中管理，避免每页散写颜色。

```powershell
npm install tailwindcss@^4 @tailwindcss/vite@^4
```

在第 3.1 节 `vite.config.ts` 原有配置中新增导入，并将插件数组改为下面形式，其他设置保留：

```ts
import tailwindcss from '@tailwindcss/vite';

// 现有配置中的 plugins 字段：
plugins: [react(), tailwindcss()],
```

上例是修改片段，不是完整配置文件。在 `src/styles/global.css` 第一行、任何普通规则之前加入：

```css
@import 'tailwindcss';
```

上述为 Tailwind 4 的 Vite 插件方式，不使用 Tailwind 3 的 `init -p` 和旧版指令组合。加入后重新检查表单、按钮和基础样式的变化。[Tailwind Vite 安装说明](https://tailwindcss.com/docs/installation/using-vite)

## 11. 开发顺序与检查清单

建议顺序：**工程初始化 → 公共外壳 → 主题与组件状态页 → 普通页面 → 参数画布 → Tauri 桌面接入。** 画布可先使用受控示例图，UI 数据明确标为演示；完成视觉界面不等于外部功能已接通。

### 11.1 基础工程检查

- [ ] `npm run dev` 能打开前端，开发端口与配置一致。
- [ ] `npm run lint`、`npm run build` 通过，并记录实际结果。
- [ ] 样式不受 Vite 模板的居中、最大宽度和示例按钮规则干扰。
- [ ] 锁文件、环境版本和运行说明已保存。

### 11.2 UI 检查

- [ ] 公共外壳跨页一致，所有约定页面均可进入。
- [ ] C/D/E 可切换，按钮、输入框、Tab、表格和弹层使用统一变量。
- [ ] 按钮默认、悬停、按下、焦点、禁用状态可辨识。
- [ ] 背景设置与插件管理同一时刻只显示一个内容区。
- [ ] 转视频页没有缩略图、帧预览、播放器或时间轴。
- [ ] 原图与科学叠加不因外观主题改变。
- [ ] 缩小窗口和使用目标 DPI 时，画布、长路径与关键操作仍可用。
- [ ] 画布缩放/平移后几何位置正确，控制点清楚，当前工具与界面反馈一致。

### 11.3 桌面阶段检查

- [ ] `npm run tauri dev` 打开桌面窗口，前端热更新正常。
- [ ] 窗口标题栏没有系统控件与自绘控件重复。
- [ ] `npm run tauri build` 成功；检查实际产物，不仅检查前端 `dist/`。
- [ ] 在目标机器验证字体、WebView、缩放与本地资源加载。

本节所有复选框均为后续工程验收项，本文交付时未执行，不能视为已通过。

## 12. 本次交付与后续交接

本次完成技术路线整理、环境与初始化说明、目录建议、主题和样式示例、画布基础、Tauri 2 接入步骤、可选 Tailwind 4 以及检查清单。

本次仅对文档进行静态检查，并对安装和配置方式查阅官方资料。未执行文档中的安装、初始化或构建命令，未修改已有规范、参考图或系统设置；尚无实际应用运行结果。

后续接手时先读本文与已有两份规范，检查目标目录是否已有工程，再进行初始化。把实际安装版本、创建文件、验证结果与未完成事项写入目标工程的状态文件，避免把本文示例当成已存在的代码。
