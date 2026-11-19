# PIV Workstation 桌面 UI 实现与代码要求

> 版本：1.0 · 整理日期：2026-11-19  
> 文档性质：需求归并与框架无关的实现建议；可作为后续技术设计、开发拆解与验收的输入。  
> 当前交付：技术文档；不代表应用、插件或外部工具接口已经实现或通过运行测试。

## 1. 阅读约定与证据边界

本文采用以下标记，避免把示意方案写成已经决定的实现。

| 标记 | 含义 | 开发时如何处理 |
| --- | --- | --- |
| **【确认·本次】** | 用户本次请求明确要求的功能或约束 | 纳入需求基线 |
| **【确认·历史】** | 已读取对话中可直接核实的用户要求或纠正 | 纳入需求基线 |
| **【建议】** | 为落地而补充的架构、数据契约与行为规则，也包括旧助手尚未被明确批准的建议 | 作为设计提案评审，不宣称已确认 |
| **【待确认】** | 原始资料缺失，或存在影响行为、兼容性、成本的选择 | 明确决定后再实现相应细节 |

### 1.1 资料来源

1. 当前请求：明确指定 C/D/E 三套可切换主题、渐变按钮、桌面外壳、各业务模块、插件、执行、安全与验收等内容。
2. 引用对话：[设计PIV界面建议](chatgpt-conversation://6afdbb30-0690-83ee-8c1d-8371a4bcdec7)。当前接口实际返回最后五轮文字，且没有更早记录游标。可核实内容集中在设置中心、插件开关与文档整理要求。
3. 当前工作目录：未发现应用源码、既有需求文件、真实配置或测试工程。因此本文不推断已有代码结构、实现进度或工具版本。

**资料限制：**早期页面讨论、完整效果图和 C/D/E 原始色值未能核验。本文对这些功能的确认依据是本次明确请求，而不是声称已复原全部历史设计。原对话中助手说“已渲染”只说明其展示声明，不证明当前有可用实现。

### 1.2 需求基线

| 编号 | 确认的范围 | 依据 |
| --- | --- | --- |
| C01 | 桌面应用，具备应用外壳、导航和一致的页面结构 | 【确认·本次】 |
| C02 | 三套主题 C/D/E 可切换，包含渐变按钮 | 【确认·本次】；具体视觉参数待确认 |
| C03 | 实验准备、工况管理、参数配置、ROI/Mask、运行工作站、图像转视频、归档/清理、设置 | 【确认·本次】 |
| C04 | 参数配置有 PIVlab 与 Tecplot 子页；ROI/Mask 是集成编辑体验 | 【确认·本次】 |
| C05 | 运行工作站可选择 PIVlab/Tecplot 工作流，支持 case/resume 执行入口 | 【确认·本次】；组合关系与语义边界待确认 |
| C06 | 图像转视频页面不提供预览 | 【确认·本次】 |
| C07 | 设置中心“背景设置”“插件管理”是互斥标签，同一时刻只显示选中的内容 | 【确认·本次】【确认·历史】 |
| C08 | 插件管理面向多个插件的启用/停用，不能仅作为 Mask Pro 专属设置 | 【确认·历史】用户“还是有别的插件，作为插件的开启开关类似的功能” |
| C09 | 实现方案不预设语言或框架；框架选择列为开放决定 | 【确认·本次】 |

以下均不是已经确认的事实：C/D/E 分别对应什么颜色或明暗模式、具体按钮尺寸、实际安装插件清单、外部程序版本、CLI 参数、数据库类型、安装包形式、运行平台范围。

## 2. 产品结构与桌面应用外壳

### 2.1 导航树

业务模块存在性为 **【确认·本次】**；以下顺序、路由名称和层级为 **【建议】**。

```text
PIV Workstation
├─ 实验准备
├─ 工况管理
├─ 参数配置
│  ├─ PIVlab
│  │  └─ ROI / Mask 编辑区（同一配置上下文）
│  └─ Tecplot
├─ 运行工作站
├─ 图像转视频
├─ 归档 / 清理
└─ 设置
   ├─ 背景设置
   └─ 插件管理
```

**【建议】桌面外壳分为四个稳定区域：**

- 顶部：应用名称、当前项目/实验、保存状态；窗口控制交由所选桌面宿主实现。
- 左侧：业务导航、当前模块高亮；折叠后仍可辨识图标含义。
- 主区：页面标题、当前工况/配置上下文、页面工具栏、内容区。
- 底部：后台任务摘要、当前阶段、异常提示与日志入口。切换页面不销毁后台任务。

导航状态与执行状态相互独立。活动任务不能依赖“运行工作站页面仍然打开”才能存活。页面离开时，如有未提交的表单或 ROI/Mask 编辑，应提供保存、放弃、取消离开三个明确动作。

**【待确认】**目标操作系统、最小窗口尺寸、标题栏是否自定义、是否允许多项目同时打开、导航是否支持多窗口。禁止因当前整理环境是 Windows 就直接认定产品只支持 Windows。

### 2.2 设置中心的强约束

**【确认】只能有一个活动标签，禁止两个内容区上下堆叠或同时显示。**原对话已明确纠正这一问题。进入“插件管理”后，背景图库、透明度等背景设置内容必须隐藏；返回“背景设置”后，插件卡片必须隐藏。

**【建议】**保持两个标签的窗口尺寸、标题区、底部操作区一致；插件独立配置在插件详情内部展示，不新增设置中心一级标签。

```text
SettingsViewState:
  activeTab: background | plugins
  backgroundDraft: ...
  pluginConfigDrafts: map<PluginId, Draft>

renderSettings(state):
  renderTabBar(selected = state.activeTab)
  match state.activeTab:
    background -> renderBackgroundSettings(state.backgroundDraft)
    plugins    -> renderPluginManager(state.pluginConfigDrafts)
  # 只能进入一个分支；不得并列渲染两个页面
```

保留草稿可以在状态层实现；不要求为了保留输入而同时挂载两个可交互页面。非活动页面不能进入键盘焦点序列或继续拦截快捷键。

## 3. 设计系统、主题令牌与渐变按钮

### 3.1 三套主题与背景的关系

**【确认·本次】**主题标识为 C、D、E，支持切换；关键操作包含渐变按钮。

**【待确认】**三套主题的名称、色板、默认主题，以及 C/D/E 与“浅色/深色”的映射。历史助手曾提出浅色/深色选项，但不能据此把三套主题擅自合并为两套。可选方案是每套主题自带固定明暗，或主题与明暗模式分开；确定方案前不建立隐含映射。

**【建议】**视觉分成三个层次：

1. 语义令牌：背景、面板、文字、边框、主操作、危险状态等用途。
2. 主题包：C/D/E 分别提供全部语义令牌值。
3. 背景偏好：图片开关、图库、显示方式、透明度、轮换规则；作为独立设置覆盖背景层，不覆盖文字与状态语义。

下面是结构示例。尖括号内容是待提供的设计值，不能直接作为生产配置。

```yaml
themeSchemaVersion: 1
themeId: C                  # C | D | E
tokens:
  surface:
    app: <应用背景>
    panel: <主面板背景>
    elevated: <弹层背景>
    input: <输入框背景>
  text:
    primary: <主要文字>
    secondary: <次要文字>
    disabled: <禁用文字>
    onPrimary: <主按钮文字>
  border:
    subtle: <普通边界>
    focus: <焦点边界>
  status:
    success: <成功>
    warning: <警告>
    error: <错误>
    info: <提示>
  action:
    primaryGradient:
      angle: <渐变角度>
      stops: [<起点色>, <终点色>]
    primaryHover: <悬停处理>
    primaryPressed: <按下处理>
    disabledSurface: <禁用背景>
    dangerSurface: <危险动作背景>
  geometry:
    spacingScale: <间距阶梯>
    controlHeight: <标准控件高度>
    panelRadius: <面板圆角>
    shadow: <层级阴影>
  typography:
    uiFamily: <界面字体及回退字体>
    numericFamily: <数值/日志字体>
    sizeScale: <字号层级>
```

### 3.2 组件使用规范

以下为 **【建议】**：

- 页面只能使用语义令牌，不散落硬编码颜色；图表、弹窗和插件卡片也使用同一套令牌。
- 渐变用于主操作，例如开始运行、生成视频、保存关键配置；次级操作保持清楚的层级。
- 删除、覆盖、强制停止使用明确的危险语义与文字，避免复用主按钮渐变导致误读。
- 渐变按钮覆盖默认、悬停、按下、焦点、禁用、执行中状态。执行中保留动作含义，阻止重复提交。
- 按钮文字与渐变各处、背景图最亮/最暗处都应可读。主题验收需包括对比度、焦点可见性及非颜色提示；量化可访问性目标待选定。
- 背景图片位于独立层；内容面板用稳定遮罩/不透明度保证可读性。透明度影响背景层，不整体降低表单文字透明度。
- 大数据表、日志和编辑画布优先可读与稳定；动效遵循系统“减少动态效果”偏好。
- 切换主题不重建任务、丢弃表单或改变运行参数；同一时刻只提交一份完整主题令牌快照。

**【待确认】**背景图库来源、内置图片、轮换间隔、裁切模式、透明度范围、图标库、字体授权与高 DPI 目标。背景文件丢失时建议回退到纯色并显示非阻塞提示。

## 4. 页面与业务模块要求

各模块的存在与用户指定的特殊行为属于确认范围；下面的字段、布局和具体交互除另有标注外均为 **【建议】**，需与真实数据格式核对。

### 4.1 实验准备

**职责：**建立后续工况、参数和运行共享的实验上下文。

- 输入：实验名称、工作目录、图像来源、必要的实验元数据；物理标定、采样信息的具体字段待与分析需求确认。
- 展示：路径是否有效、可读写状态、数据扫描摘要、缺失信息、准备检查结果。
- 动作：选择目录、扫描数据、保存实验、进入工况管理。
- 输出：实验标识、数据源引用、检查报告；扫描只建立索引，不移动或改名原始图像。
- 校验：必填、路径权限、格式支持、重复数据和命名冲突；长扫描应能取消。

### 4.2 工况管理

**职责：**管理一个实验中的工况及其关联数据、配置与执行历史。

- 建议列表字段：工况名称、数据路径、帧数摘要、参数版本、最近任务状态、更新时间。
- 支持选中工况后查看详情；批量操作需明确选中范围与跳过原因。
- 工况 ID 与名称、目录名分离。改名不得改变历史任务身份或断开结果关联。
- 复制工况时显式选择只复制配置还是复制数据引用，不默认复制大体积原始图像。
- 删除工况记录与删除磁盘数据是不同操作；后者必须进入清理计划与安全校验。

**【待确认】**“工况”与 case 是否严格一一对应；是否支持自动识别子目录、批量导入、标签与排序规则。

### 4.3 参数配置：PIVlab / Tecplot

**【确认·本次】**提供 PIVlab、Tecplot 两个子页。PIVlab 参数、Tecplot 参数分别保存，切换子页不互相覆盖。

| 子页 | 建议组织 | 输出 |
| --- | --- | --- |
| PIVlab | 数据配对/选择、预处理、计算参数、标定、ROI/Mask、结果输出 | 版本化的 PIVlab 配置快照 |
| Tecplot | 输入结果映射、变量/区域选择、模板或处理规则、导出规则 | 版本化的 Tecplot 配置快照 |

这些分组只是信息组织建议，**不表示已核实外部软件支持哪些字段或自动化接口**。实际参数名称、范围、单位、默认值、必填项由对应适配器的版本化参数描述提供，不在页面中凭经验固化。

建议提供保存、还原已保存版本、错误定位和参数摘要。切换工况时明确显示所编辑对象；有未保存改动时不能悄悄将草稿应用到另一个工况。

**【待确认】**PIVlab/Tecplot 的版本、调用方式、授权环境、输入输出格式、模板格式、单位约定与参数导入导出规则。

### 4.4 集成 ROI / Mask 编辑器

**【确认·本次】**在配置流程中集成 ROI 与 Mask 编辑，不把它们割裂成互不共享状态的两个工具。历史助手将 Mask Pro 定位为高级编辑插件；具体能力仍是建议。

**【建议】布局：**左侧工具与图层，中间同一图像画布，右侧属性与校验。ROI 和 Mask 是不同图层，共享图像、缩放、平移、坐标变换和撤销/重做历史。

- ROI 表示参与分析的区域；Mask 表示排除区域。多个 ROI/Mask 的并集、交集和优先级需形成明确规则。
- 基础工具建议含矩形、多边形、选择、移动、删除、缩放、平移；笔刷、自动分割等高级能力由需求或插件扩展。
- Mask Pro 启停不得破坏已保存的通用几何数据。插件专有数据保留原始载荷与版本，不能识别时标记只读/不可执行。
- 保存前校验边界、退化形状、空区域、自交、图像尺寸一致性及非空有效分析区；不能静默修复并覆盖原几何。
- 形状选择、隐藏、锁定和撤销等操作只作用于明确的活动图层。切换工具时保留未提交绘制的处理规则。

以下是建议坐标契约，不是某个绘图库或 PIVlab API 的既定格式：

```text
ImageGeometry:
  width, height: 原始图像像素尺寸
  origin: top-left
  axes: x-right, y-down
  coordinateSpace: original-image-continuous
  bounds: [0, width] × [0, height]  # 几何边界
  pixelCenter(i, j): (i + 0.5, j + 0.5)

pointerToImage(screenPoint):
  localPoint = screenPoint - canvasOrigin
  return inverse(viewTransform).apply(localPoint)

# 保存原图坐标；不保存屏幕缩放后的坐标
# 适配器单独转换到外部工具所需的索引、坐标原点与格式
```

**【待确认】**单帧/全序列/逐帧生效范围，分辨率变化策略，静态/动态 Mask，像素中心或边界约定、栅格化规则、Mask 布尔值含义、基础编辑与 Mask Pro 的能力边界。建议内部 `excluded=true` 表示屏蔽，但在适配器边界显式转换，不能推断外部格式相同。

### 4.5 运行工作站

**【确认·本次】**能够选择 PIVlab/Tecplot 工作流，提供 case 与 resume 两种执行入口。

**【建议】页面信息层级：**

1. 任务范围：当前实验、工况选择、输出位置。
2. 工作流选择：PIVlab / Tecplot，以及相应参数版本和环境可用性。
3. 执行模式：case / resume；resume 显示可恢复记录、兼容检查及恢复起点。
4. 启动前摘要：输入、预计处理范围、输出冲突、依赖、校验结果。
5. 运行区：队列、当前阶段、进度、耗时、日志、取消/停止操作与结果入口。

**【建议·暂定语义】**case 表示为选定工况创建一次新的执行记录；resume 表示基于已有记录，从经验证的检查点继续。这里不假定它们就是某个现有命令行参数。

**【待确认】**实际 case/resume 含义；PIVlab 与 Tecplot 是单选替代、可多选独立执行，还是允许 PIVlab→Tecplot 串联；是否支持仅用已有结果运行 Tecplot。UI 可先使用工作流注册表，但不得未经确认自动启动两个程序。

resume 不是简单的“重新点击运行”。检查点能力、已完成输出的可信度和参数兼容性必须由执行层判断，详见第 9、10 节。

### 4.6 图像转视频：无预览

**【确认·本次】不提供预览。**页面不放图像缩略图、帧预览、视频播放器、自动播放或预览画布，也不后台生成预览文件。

**【建议】**使用表单与元数据摘要完成任务：

- 输入目录/文件清单、排序方式、文件数量、尺寸与缺帧检查。
- 帧率、输出路径、容器/编码选项；只有适配器确认支持的选项才可选择。
- 排序应可解释，避免文件名 `1, 10, 2` 被误当成时间顺序；最终顺序固化进任务输入清单。
- 生成前检查尺寸不一致、读取失败、输出覆盖、空间不足；不自动改变原图。
- 运行时显示进度、耗时、日志；完成后提供输出路径、打开所在目录或复制路径。
- 禁止为了“检查设置”自动渲染一段预览视频。若后续新增预览，需要单独变更需求。

**【待确认】**编码后端、支持格式、尺寸不一致时拒绝还是显式转换、奇数尺寸策略、变帧率/恒定帧率、取消后的临时文件处理。

### 4.7 归档 / 清理

**【确认·本次】**提供归档与清理入口，执行前有删除安全规则。

**【建议】**归档与清理分为独立操作。归档将选定记录、配置、必要产物和清单形成可核验归档；归档成功不等于自动获得删除源数据的授权。

- 先扫描并展示候选：类型、路径、数量、大小、归属工况、是否被活动任务引用。
- 清理按明确类别与白名单选择，默认不选原始图像、用户配置、检查点和未知文件。
- 显示精确范围与不可恢复性，确认后再执行；计划变化必须重新确认。
- 优先考虑回收站/隔离区等可恢复方案，但实际机制取决于平台与体积，待确认。
- 归档建议先写临时目标、校验清单与内容，再发布最终归档；失败不得删除源文件。
- 打开中的归档、运行中的工况目录和检查点不能被并发清理；共享同一资源锁策略。

### 4.8 设置：背景设置 / 插件管理

**【确认】**二者互斥；插件管理是通用管理入口。

**【历史建议，待确认】背景设置字段：**主题、图片背景开关、本地图库、显示方式、透明度、定时切换。主题必须包含 C/D/E；浅色/深色如何表达另行决定。

**【历史建议，待确认】插件卡片：**名称、图标、用途、版本、运行状态、启用开关、配置入口、依赖问题。关闭插件只停用功能，保留文件和配置；卸载若未来需要，应作为独立操作设计。

历史效果图说明中的 Mask Pro、Tecplot 扩展、视频处理增强、图像预处理及其开关状态，均为**示例**。不得将它们硬编码为真实已安装插件、承诺交付清单或默认启用状态。

**【建议】**底部提供应用、取消、恢复默认等动作时，必须规定每个动作作用于哪个标签/配置范围。主题可即时预览，取消时恢复原值；插件运行态变更不能假装像颜色预览一样可随时回滚，详见第 8 节。

## 5. 组件架构与职责边界

本节为 **【建议】**，适用于不同语言、桌面工具包或 WebView 宿主；名称代表职责，不代表真实类名、文件扩展名或框架约定。

### 5.1 分层

```text
表现层 UI
  AppShell / Pages / Components / EditorCanvas
            ↓ 调用用例；订阅状态与事件
应用层 Application
  SaveConfig / SubmitRun / ResumeRun / TogglePlugin / PlanCleanup
            ↓ 组织领域规则与事务
领域层 Domain
  Experiment / Condition / Geometry / Workflow / Run / SafetyPolicy
            ↑ 由端口隔离具体实现
基础设施 Infrastructure
  Repositories / FileSystem / ToolAdapters / PluginHost / TaskWorkers
```

- UI 不直接拼接命令、删除目录、写数据库或启动外部进程。
- 应用层负责权限范围、预检、任务提交、资源锁与状态发布。
- 领域层保存与框架无关的规则；不依赖窗口、控件或第三方 UI 生命周期。
- 基础设施实现文件、配置、插件、进程与外部工具访问；异常转换为统一错误类型。
- 渲染/交互线程与扫描、编码、分析等耗时工作分离。具体线程/进程/消息机制随框架决定。

### 5.2 推荐组件清单

| 组件 | 职责 | 不应承担 |
| --- | --- | --- |
| AppShell / Navigation | 布局、路由、全局任务摘要 | 管理算法进程 |
| PageHeader / ActionBar | 标题、上下文、主次动作 | 自行保存领域对象 |
| SchemaForm / PathPicker | 参数输入、单位、字段错误、目录选择 | 执行磁盘变更 |
| ConditionList / ConditionDetail | 工况选择与详情 | 以列表序号作为业务身份 |
| ParameterPanel | 渲染适配器参数描述 | 猜测外部工具默认值 |
| GeometryEditor / LayerPanel | ROI/Mask 交互、命令历史、图层 | 直接转换所有外部格式 |
| WorkflowSelector / RunSummary | 工作流、模式、启动摘要 | 把选择状态当作已运行状态 |
| TaskQueue / ProgressPanel / LogViewer | 任务状态、阶段、事件展示 | 根据日志颜色猜测成功 |
| SettingsTabs / BackgroundPanel | 互斥标签与背景草稿 | 改变插件实际生命周期 |
| PluginCard / PluginDetail | 插件元信息、状态与操作 | 直接执行插件入口文件 |
| ValidationSummary / SafetyDialog | 错误定位、风险范围、确认摘要 | 代替后端校验 |

### 5.3 推荐逻辑目录

```text
application/
  shell/  pages/  components/  editor/
  use-cases/  state/
domain/
  experiments/  conditions/  geometry/  workflows/  runs/  safety/
ports/
  file-system/  repositories/  tool-adapters/  plugin-host/
infrastructure/
  persistence/  processes/  plugins/  events/
resources/
  themes/  parameter-schemas/
verification/
  domain-checks/  adapter-contracts/  workflow-scenarios/  ui-scenarios/
```

这是职责映射，不要求机械建立每个文件夹。小型实现可以合并文件，但应保持依赖方向与可替换边界。

## 6. 状态与数据模型

本节为 **【建议】**。模型采用概念字段和伪类型；实际序列化方案、数据库和语言尚未确定。

### 6.1 四类状态

| 状态类型 | 例子 | 生命周期与保存建议 |
| --- | --- | --- |
| 界面临时态 | 活动页、选中行、缩放、对话框 | 页面/会话；少量用户偏好可持久化 |
| 编辑草稿 | 参数输入、ROI/Mask 未保存修改 | 与已保存配置隔离，显示 dirty 状态 |
| 领域数据 | 实验、工况、配置版本、几何数据 | 明确提交后持久化，支持版本迁移 |
| 执行状态 | 队列、任务、阶段、检查点、事件 | 执行服务拥有，页面订阅；进程退出后可恢复核对 |

同一字段应有一个权威来源。表单、插件卡片和后台任务不能分别维护互不一致的“启用/运行/已保存”布尔值。

### 6.2 核心实体

```text
Experiment:
  id, name, workspaceRootRef, metadata, createdAt, updatedAt

Condition:
  id, experimentId, name, inputManifestRef
  pivlabConfigRevision?, tecplotConfigRevision?, geometryRevision?

InputManifest:
  id, schemaVersion, orderedFiles[], imageMetadata
  fingerprintPolicy, fingerprint, createdAt

ConfigRevision:
  id, schemaVersion, toolId, toolVersionConstraint?
  parameters, unitDefinitions, geometryRef?, createdAt

GeometryRevision:
  id, schemaVersion, imageWidth, imageHeight, coordinateConvention
  scope, roiShapes[], maskShapes[], pluginPayloads[]

WorkflowDefinition:
  id, version, parameterSchemaVersion, stages[], requiredCapabilities[]

RunRecord:
  id, experimentId, conditionIds[], workflowId, workflowVersion
  mode: case | resume
  parentRunId?, resumeCheckpointRef?, immutableSnapshotRef
  status, stages[], artifactRefs[], error?, startedAt?, endedAt?

ExecutionSnapshot:
  inputManifestRefs[], configRevisionRefs[], geometryRevisionRefs[]
  resolvedParameters, workflowVersion, adapterVersions, toolVersions
  pluginVersions, outputPlan, snapshotFingerprint

Checkpoint:
  id, schemaVersion, runId, stageId, committedUnit?
  snapshotFingerprint, inputFingerprint, artifactManifestRef
  adapterVersion, toolVersion, pluginVersions, resumePayloadRef?

Artifact:
  id, runId, stageId, kind, workspaceRelativePath
  size, integrityEvidence, committedAt
```

要求体现为建议契约：稳定 ID 不随重命名改变；时间使用可排序的统一格式；单位显式记录；文件路径具有明确基准；输出拥有工况、任务与阶段归属；历史执行引用不可变配置版本。

**【待确认】**输入指纹使用内容哈希还是分层校验、超大数据校验成本、时间格式、物理单位体系、几何格式、任务粒度与配置版本保留策略。

### 6.3 操作与事件

```text
Command:
  requestId, actorContext, targetId, expectedRevision?, payload

DomainEvent:
  eventId, schemaVersion, runId?, conditionId?, stageId?
  sequence, occurredAt, type, severity, payload

StructuredError:
  code, userMessage, fieldPath?, recoverable
  technicalDetailsRef?, suggestedAction?
```

`expectedRevision` 用于发现并发编辑；`requestId` 用于去重重复提交；事件序号用于重连后的补齐。UI 展示友好错误，同时保留诊断关联信息。

## 7. 外部工具与参数适配器

本节为 **【建议】**。PIVlab、Tecplot、视频编码后端使用统一的能力描述，但保留各自的参数和运行差异。不把外部工具名称等同于某种固定的进程调用方式。

```text
ToolAdapter:
  describeCapabilities() -> CapabilityDescriptor
  inspectEnvironment() -> EnvironmentReport
  parameterSchema(version) -> ParameterSchema
  validate(snapshot) -> ValidationReport
  buildExecutionPlan(snapshot) -> ExecutionPlan
  execute(plan, eventSink, cancellationToken) -> ExecutionResult
  inspectCheckpoint(checkpoint, snapshot) -> ResumeReport
  resume(plan, checkpoint, eventSink, cancellationToken) -> ExecutionResult
  verifyArtifacts(manifest) -> ArtifactReport
```

能力描述至少区分：是否可取消、是否可安全暂停、是否能从阶段/帧等粒度恢复、是否支持无界面执行、是否需要独占资源。某个能力不存在时，界面应解释原因并禁用对应动作，不用空实现伪装成功。

**【待确认】**实际通过 API、脚本、外部进程还是其他桥接方式调用。本文中的 `execute`、`resume` 是内部端口名称，**不是 PIVlab 或 Tecplot 已存在的函数**，也不提供未经验证的真实命令行。

参数描述建议包含：字段 ID、类型、单位、范围、可选值、默认值来源、依赖条件、适配器版本、是否影响恢复兼容性。复杂跨字段规则仍在适配器/领域层校验，不能只靠表单控件。

## 8. 插件架构与生命周期

**【确认】**支持多个插件的开关管理。以下注册契约、生命周期和隔离方案均为 **【建议】**，需要结合未来插件来源及宿主能力评审。

### 8.1 插件清单与扩展点

插件管理器根据清单生成卡片，不为每个插件在设置中心写一套分支。示例清单如下，不表示存在对应插件包：

```yaml
schemaVersion: 1
id: example.geometry-tools
name: 几何编辑示例插件
version: <插件版本>
hostApiRange: <支持的宿主接口范围>
entryPoint: <由宿主规则解析的入口>
description: <用途说明>
capabilities:
  - geometry.editor.tool
dependencies: []
permissions:
  - project.geometry.read
  - project.geometry.write
configurationSchemaRef: <配置描述引用>
```

建议扩展点：几何编辑工具、参数分组、输入/输出转换器、工作流阶段、后处理、插件独立配置。扩展点是否首版全部实现待确认；不为了未来扩展提前暴露任意主程序内部对象。

### 8.2 “想启用”与“已启用”分开

```text
PluginRuntime:
  pluginId
  desiredEnabled: boolean             # 用户偏好
  runtimeState:
    discovered | disabled | enabling | enabled
    disabling | blocked | error
  activeLeaseCount: integer
  dependencyReport, lastError?, configRevision
```

插件卡片显示实际状态，不仅显示用户开关位置。启用失败时，不得仍标“已启用”；偏好是否保留为“下次重试”需明确表现。

推荐生命周期：发现清单 → 校验宿主兼容性与依赖 → 初始化 → 注册扩展 → 可用；停用时停止接收新调用 → 等待活动使用结束 → 注销扩展 → 释放资源。停用保留插件文件与配置，是历史助手建议，应在采用后写入正式需求。

```text
enablePlugin(id):
  acquire(pluginLifecycleLock(id))
  report = validateManifestDependenciesAndCompatibility(id)
  if report.hasBlockingIssue:
    publishState(id, blocked, report)
    return failure(report)
  publishState(id, enabling)
  try:
    handle = pluginHost.initializeWithScopedServices(id)
    registrations = registerExtensionsTransactionally(handle)
    persistDesiredState(id, true)
    publishState(id, enabled)
  catch failure:
    rollbackRegistrationsAndDisposePartialResources(id)
    publishState(id, error, structuredError(failure))

disablePlugin(id):
  acquire(pluginLifecycleLock(id))
  if activeLeaseCount(id) > 0:
    return blocked("插件正在被任务或编辑器使用，请先结束使用")
  publishState(id, disabling)
  unregisterAndDispose(id)
  persistDesiredState(id, false)
  publishState(id, disabled)
```

伪代码省略了重复调用的幂等处理、超时与持久化失败分支；实际实现必须补齐。插件启停与任务申请使用权需要同一套同步机制，避免“刚检查没人使用，就被新任务使用”的竞态。

### 8.3 运行规则

- **依赖：**检测缺失、版本不兼容与循环依赖；依赖插件有活动使用者时不能被悄悄停用。
- **异常：**故障插件标记异常并撤销其扩展，保留诊断；影响当前分析结果时任务必须失败或阻塞，不能继续产出“成功”结论。
- **资源：**事件订阅、文件句柄、工具栏项、后台工作在停用时释放，重复启停不重复注册。
- **数据：**插件配置按插件 ID 与 schema 版本隔离；不删除尚不能解释的旧配置和几何载荷。
- **更新：**活动任务固定插件版本；升级/卸载不能改变当前执行环境，具体重启生效或热更新策略待确认。
- **隔离：**第一方受控插件可先采用受限接口；若允许第三方不可信代码，应评估独立进程和操作系统级权限控制。同进程接口约束不是安全沙箱。

### 8.4 设置页的提交语义

**【建议】**插件开关作为立即执行的明确命令，旁边显示处理中/失败/被占用；插件参数表单另有保存/取消。背景设置的取消只回退背景草稿，不声称能撤销已经发生的插件运行副作用。

若采用“全部设置统一应用”，必须改成先编辑 `desiredEnabled`，再由应用动作触发生命周期，并逐项报告结果；不能同时混用两种语义。

**【待确认】**首版插件清单、分发渠道、手动安装/卸载能力、可信范围、签名策略、宿主 API 版本策略、热加载能力，以及 Mask Pro 是内置模块还是独立分发插件。

## 9. 工作流编排、case 与 resume

以下实现方案为 **【建议】**，不将未知的外部工具行为写成保证。

### 9.1 显式工作流计划

每个工作流由版本化定义生成阶段计划。示意：

```text
选择范围 → 解析参数快照 → 预检 → 建立执行计划
        → 排队/申请资源 → 执行阶段 → 校验并提交产物 → 完成

可选阶段示例：
  prepare-input → analyze → export
  import-existing-result → postprocess → export
```

这些阶段名称不是外部软件的真实函数。仅在用户确认串联需求且依赖契约成立后，才注册 PIVlab→Tecplot 工作流。阶段可用有向依赖图表达，但首版若只有顺序执行，可采用简单有序阶段列表。

### 9.2 推荐任务状态机

```text
draft → validating → queued → running → succeeded
                  ↘ rejected          ↘ failed
queued → canceled
running → cancel_requested → canceled | failed | succeeded

# 若完成提交先于取消生效，允许最终为 succeeded，并解释取消未生效
# 工作者丢失/应用异常退出：标记 interrupted，核对产物后再决定恢复
# pause / paused 只在适配器确认支持安全暂停时出现
```

任务最终状态与阶段最终状态分开记录；成功必须满足计划内必要阶段完成且产物校验通过。日志里出现“完成”一词不构成成功依据。禁止页面重新挂载就再次提交同一任务。

### 9.3 case 新执行建议

```text
submitCase(command):
  deduplicateBy(command.requestId)
  validateSelectionAndSavedRevisions(command)
  snapshot = freezeInputsConfigsGeometryAndVersions(command)
  plan = workflowRegistry.buildPlan(snapshot)
  require(preflight(plan).isRunnable)
  reserveOutputNamespace(plan)         # 防重复目标与并发冲突
  run = repository.createRun(snapshot, plan, mode = case)
  queue.enqueueOnce(run.id)
  return run.id
```

提交后修改表单只影响后续任务，不修改该任务快照。默认建议生成新的运行目录，而不是覆盖上一轮结果。若允许覆盖，需独立、明确的冲突处理规则。

### 9.4 resume 恢复建议

恢复预检应比较：输入清单与指纹、参数/几何版本、工作流版本、适配器/工具/插件版本、检查点完整性、已提交产物、资源占用、输出空间与写入权限。

| 检查结果 | 推荐动作 |
| --- | --- |
| 完全兼容，检查点与产物有效 | 展示恢复起点与将跳过的工作，经用户启动后恢复 |
| 仅部分阶段有可靠产物 | 在适配器支持且用户确认时，从最近有效阶段边界重启 |
| 输入、参数或几何已改变 | 默认禁止续用旧检查点；建议创建新的 case |
| 工具/插件版本变化 | 按显式兼容矩阵处理；没有规则时默认阻止 |
| 检查点损坏、缺失、无法解释 | 不静默当作可恢复；解释原因并提供新执行入口 |
| 原任务仍有活跃工作者/资源锁 | 禁止并发恢复，先核对运行状态 |

**关键区分：**从已完成阶段之后继续，与从某一帧/某次迭代继续不是同一能力。外部工具没有细粒度检查点时，只能承诺已验证的阶段级恢复，或明确说明只能重新执行该阶段。

```text
resumeRun(request):
  deduplicateBy(request.requestId)
  with resourceLease(request.sourceRunId, request.outputRoot):
    previous = loadRunAndCheckpoint(request.sourceRunId)
    current = resolveCandidateSnapshot(request)
    report = adapter.inspectCheckpoint(previous.checkpoint, current)
    verifyCommittedArtifacts(previous.artifactManifest)
    if not report.canResume:
      return rejected(report.reasons)
    child = createRun(
      mode = resume,
      parentRunId = previous.runId,
      immutableSnapshot = report.approvedSnapshot,
      resumeCheckpoint = report.approvedCheckpoint
    )
    enqueueWithTransferredLease(child, report.resumePlan)
    return child.id
```

建议每次恢复形成可追溯的新执行记录并关联源记录；是否采用同一 run 的 attempt 序号也可评审，但不能覆盖之前的失败事实。资源租约需要跨排队和执行持续生效，不能在提交函数返回时就失去防并发保护。

### 9.5 检查点与产物提交

**【建议】**阶段先生成临时产物，再验证、发布最终产物与清单，最后提交检查点。恢复只信任已提交清单，不把“目录存在”当作完成。

```text
writeTemporaryArtifacts()
verifyTemporaryArtifacts()
publishArtifactsAccordingToStorageGuarantees()
commitArtifactManifest()
commitCheckpointReferencingManifest()
emitStageCommittedEvent()
```

文件系统与数据库通常不能凭这段伪代码形成一次原子事务，实际实现应设计提交标记/日志与崩溃恢复对账。检查点必须引用可验证的产物清单；崩溃后孤立临时文件不自动变成有效结果。

## 10. 校验与删除安全

用户要求安全规则为 **【确认·本次】**；本节具体策略为 **【建议】**，应在实现评审中升级为明确规则后验收。

### 10.1 三层校验

1. 字段层：类型、必填、范围、单位、路径基本格式，及时定位到字段。
2. 业务层：跨字段依赖、图像配对、ROI/Mask 一致性、工况与配置关联、工作流能力。
3. 执行层：真实路径与权限、外部环境、输出冲突、空间、锁、检查点与版本兼容。

UI 禁用按钮只是体验提示，不能代替执行层的最终校验。错误是阻断还是警告需有明确代码与规则；不能用笼统的“参数不正确”。

### 10.2 删除采用“生成计划 → 确认 → 重新核验 → 执行”

**建议安全底线：**

- 默认只处理明确受应用管理的可清理文件，不从空路径、项目名或用户输入拼出递归删除命令。
- 将目标解析为规范绝对路径，并确认其位于已批准的清理根目录下；路径比较必须使用路径段与平台语义，不能只用字符串前缀。
- 拒绝磁盘根、用户目录根、工作区根本身、根目录外目标；外部目录若确需支持，必须另行指定与评审，不自动推导。
- 识别符号链接、junction/reparse point 等重定向；默认拒绝跨越边界，不能沿链接递归进入未知目录。
- 清理清单列出文件身份/版本证据、大小、类别、归属和理由；保护原始数据、有效检查点、被引用产物及活动任务资源。
- 确认对话框展示精确根路径、数量、大小与处理方式。计划范围变化则失效并重新确认，不能在用户确认后扩展候选。
- 执行前再次核验路径、文件身份和占用状态，使用与运行/恢复共享的资源锁。
- 逐项记录成功、失败和未执行；部分失败不得报告全部完成。未知文件不纳入默认规则。

```text
planCleanup(request):
  approvedRoot = resolveApprovedCleanupRoot(request.rootId)
  candidates = scanManagedCandidates(approvedRoot, request.categories)
  safeItems = []
  for candidate in candidates:
    target = resolveCanonicalTargetWithoutFollowingUnsafeLinks(candidate)
    require(isStrictDescendantByPathSegments(target, approvedRoot))
    require(not isProtectedOrReferencedOrActive(target))
    safeItems.append(captureIdentityAndReason(target))
  return immutablePlan(safeItems, revision, expiresAt, scopeSummary)

executeCleanup(confirmedPlanToken):
  plan = loadPlanBoundToUserConfirmedScope(confirmedPlanToken)
  require(not plan.expired)
  with cleanupAndRunResourceLocks(plan):
    revalidateEntirePlanOrRequireNewConfirmation(plan)
    for item in plan.items:
      revalidateTargetIdentityAndBoundary(item)
      performApprovedRemovalOrQuarantine(item)
      auditItemOutcome(item)
```

上述是流程要求，不能单靠一次路径检查消除检查与执行之间的竞态。平台实现需要安全文件操作、句柄/身份核验或等价保护；不支持时应限制可清理范围，而不是声称已经保证安全。

### 10.3 其他执行安全

- 外部进程应通过结构化参数调用，避免把用户路径拼接进 shell 字符串；保留中文、空格与特殊字符路径的验证用例。
- 取消与强制终止分开。优先协作取消；强制终止可能留下不完整产物，必须标记并阻止其成为有效检查点。
- 没有确认的暂停能力不显示“暂停”；不把停止按钮当作可安全恢复的保证。
- 关闭应用时若任务仍运行，明确提供保持运行、取消关闭、停止任务等与宿主能力匹配的动作。
- 磁盘写失败、空间不足、外部工具崩溃时保留已有有效产物与诊断，不覆盖原始输入。

## 11. 日志、进度与运行可观测性

本节为 **【建议】**。

### 11.1 结构化事件驱动 UI

```text
ProgressEvent:
  runId, stageId, sequence, occurredAt
  state, messageCode, messageArguments
  completedUnits?, totalUnits?, unit?
  progressKind: determinate | indeterminate
  currentItem?, elapsedDuration?, eta?
```

- 有可靠总量才显示百分比；否则显示阶段、已处理数量与不确定进度。不能用定时器制造假进度。
- 总体进度只在权重有依据时按阶段聚合；没有依据时分别显示阶段进度和整体状态。
- ETA 是估算值，数据不足时不显示；排队时间与执行时间分开。
- 进度可节流刷新以保持 UI 流畅；错误、状态切换、检查点与审计事件必须可靠记录。
- 事件使用 run/stage/condition 关联，序号去重与补齐；重新打开页面后先读快照，再补事件。
- UI 暂时断开不影响任务执行；重连不能重复触发启动。

### 11.2 日志体验与保存

建议日志字段：时间、级别、模块、任务/工况/阶段、事件码、可读说明、诊断引用。外部 stdout/stderr 可作为原始诊断流保留，但适配器应将重要状态转换为结构化事件。

日志查看器支持级别与任务过滤、搜索、复制/导出、自动滚动开关。大量日志分页或虚拟化；UI 缓冲有上限，完整日志按持久化策略存储。

运行事件、诊断日志、删除审计分开定义保留期。导出诊断时处理敏感路径、实验标识及可能的密钥；不把授权信息写入普通配置和日志。

**【待确认】**日志格式、保留天数/容量、导出范围、是否需要跨进程事件通道及具体性能预算。

## 12. 持久化、配置与恢复

本节为 **【建议】**。JSON、YAML、数据库或其他存储方式均未选定；示例只表达配置语义。

### 12.1 配置作用域

| 作用域 | 建议保存内容 | 不建议混入 |
| --- | --- | --- |
| 用户级 | C/D/E 主题选择、背景偏好、窗口/导航偏好、工具位置 | 某次运行的可变中间状态 |
| 项目级 | 实验、工况索引、数据根引用、共享配置 | 仅适用于另一台机器的绝对工具路径 |
| 工况/配置版本 | PIVlab/Tecplot 参数、单位、ROI/Mask 引用 | 未提交的临时表单输入 |
| 插件级 | 启用偏好、插件参数、schema 版本 | 任意宿主内部对象或明文密钥 |
| 任务级 | 不可变快照、状态、产物清单、检查点、事件索引 | 随用户改表单而变化的参数引用 |

```yaml
# 概念示例；不是实际产品配置文件规范
schemaVersion: 1
appearance:
  themeId: C
  background:
    enabled: false
    libraryRef: null
    displayMode: <待确认>
    opacity: <待确认>
    rotationPolicy: <待确认>
plugins:
  desiredEnabledById: {}
tools:
  localEnvironmentRefs: {}
```

示例里的 `themeId: C`、背景关闭只是占位示例，不代表最终默认值。

### 12.2 写入、迁移与重启

- 配置保存采用临时写入与原子替换或等效事务，失败时保留上一个有效版本，并向 UI 报错。
- 每类数据有 `schemaVersion`；迁移先备份，逐版本执行并验证。遇到未来版本不能擅自降级覆盖。
- 配置损坏应说明路径与原因，可回退备份或默认值；不静默丢弃用户数据。
- 相对路径明确基准；机器相关路径单独保存。移动项目后可重新定位数据根并核验引用。
- 活动任务重启后先核对工作者、资源锁、检查点与产物，再标记 interrupted 或恢复连接；不能一概标成功或自动重跑。
- 草稿若采用自动恢复，应独立存储并带时间、对象 ID、基准版本；不能覆盖明确保存的配置。
- 背景定时轮换是外观行为，不写入业务任务快照；工具/插件参数变化则必须形成新配置版本。

**【待确认】**存储引擎、配置位置、备份与回收策略、跨机器共享、项目搬移、敏感配置存储，以及应用关闭后任务是否继续运行。

## 13. UI 交互与桌面体验要求

除确认项外，本节为 **【建议】**，交互细节应结合最终框架与视觉稿确定。

| 场景 | 交互要求 |
| --- | --- |
| 页面首次进入 | 显示加载、空态或内容；不短暂显示伪造默认数据 |
| 数据为空 | 说明缺少什么，并提供单一明确的下一步动作 |
| 扫描/校验中 | 显示正在处理的范围，可取消时提供取消；防重复启动 |
| 表单错误 | 字段旁显示原因，顶部汇总可定位；用户已输入内容保留 |
| 主操作不可用 | 给出缺失条件或依赖，不只让按钮灰掉 |
| 保存 | 显示未保存/保存中/已保存/失败；失败不能清除 dirty 状态 |
| 离开含草稿页面 | 保存、放弃、取消离开；切换工况同样适用 |
| 任务运行时切页 | 后台继续，底部摘要可返回当前任务 |
| 设置切换 | 【确认】背景与插件互斥；焦点与活动标签一致 |
| 图像转视频 | 【确认】无缩略图、帧预览或播放器；只使用元数据与运行反馈 |
| 插件被占用 | 说明由哪个任务/编辑器使用，避免假装停用成功 |
| 删除/覆盖 | 显示具体对象、范围、后果；二次确认不扩大范围 |
| 快捷键 | 遵循宿主常见习惯；画布快捷键只在编辑上下文生效 |
| 高 DPI / 窗口缩放 | 文字、控件、画布与弹层不裁切；关键操作始终可达 |
| 错误反馈 | 提供可执行下一步，如定位字段、重新选择路径、查看日志 |

建议支持键盘遍历、明确焦点、屏幕阅读语义、颜色之外的状态文字。表格、日志和长列表应采用与数据规模匹配的渲染方式，输入与拖拽反馈不受长任务阻塞。

**【待确认】**具体快捷键、字体/字号、最小尺寸、缩放档位、拖放导入、国际化需求、交互性能目标。首版不因“可能有用”就加入未要求的预览、云同步或在线插件商店。

## 14. 实施顺序与阶段交付

以下为 **【建议】**。按依赖顺序推进，每阶段提供可检查产物；本次仅交付本文，不表示下面开发已开始。

| 阶段 | 工作 | 可检查的交付与退出条件 |
| --- | --- | --- |
| 0. 决定与接口核验 | 补齐原始视觉稿；决定框架/宿主；核实工具接口；明确 case/resume、工作流组合 | 决策记录、能力矩阵、输入输出样例、风险与验收基线 |
| 1. 桌面骨架与主题 | 外壳、导航、语义令牌、C/D/E 主题包、渐变按钮、设置互斥标签 | 各主题下页面骨架可切换；无业务执行也能验收标签互斥 |
| 2. 领域数据与持久化 | 实验、工况、配置版本、草稿、路径引用、schema 迁移 | 保存/重启/损坏回退/并发版本检查可验证 |
| 3. 参数与几何编辑 | 两个参数子页、参数描述契约、ROI/Mask 统一画布、撤销与保存 | 原图坐标往返正确，参数与工况不串用，错误定位清楚 |
| 4. 插件框架 | 清单发现、卡片、启停、依赖、占用保护、配置隔离 | 用示例插件验证生命周期与故障释放；不宣称真实插件可用 |
| 5. 最小真实执行闭环 | 选定一种已核实工作流，预检、队列、真实适配器、事件与产物校验 | 对一组受控样例完成可追溯的 case 执行 |
| 6. 工作流扩展与恢复 | 其他已确认工作流、检查点、resume、取消、崩溃对账 | 明确支持的恢复粒度；不兼容恢复被正确拒绝 |
| 7. 视频与归档清理 | 无预览转视频、归档校验、清理计划/确认/审计 | 不生成预览；删除边界、占用与部分失败场景通过验证 |
| 8. 集成验收 | 主题、高 DPI、交互、异常、恢复、长日志和大数据量 | 完整验收记录；实际测量性能并记录未达项 |

可先使用模拟适配器验证界面与状态机，但模拟结果必须明确标识。真实适配器、真实插件和外部软件授权环境未验证前，不得声称完成端到端集成。

## 15. 验收标准与验证场景

### 15.1 使用方式

- **确认基线项**直接源于 C01–C09，必须覆盖。
- **建议验收项**对应本文推荐实现，采用该方案后应纳入验收；并不意味着用户已经批准全部技术细节。
- 只有实际执行并记录结果的检查才能写“通过”；设计检查不能代替真实工具集成测试。

### 15.2 确认基线验收

| 编号 | 对应需求 | 验收方法与预期 |
| --- | --- | --- |
| A01 | C01/C03 | 进入各模块，导航高亮与内容一致；包含实验准备、工况、参数、运行、视频、归档/清理、设置 |
| A02 | C02 | 在 C/D/E 之间切换，所有公共组件使用完整主题；主操作有渐变按钮。色值与细节以补齐的主题稿为准 |
| A03 | C04 | 参数配置可分别进入 PIVlab 与 Tecplot，二者数据相互独立；ROI/Mask 在同一配置上下文集成编辑 |
| A04 | C05 | 运行页可选择已确认的 PIVlab/Tecplot 工作流；case/resume 入口清楚，执行语义与已批准决定一致 |
| A05 | C06 | 检查转视频页面与生成流程，无缩略图、帧预览、播放器或后台预览生成；元数据和执行反馈正常 |
| A06 | C07 | 选背景设置时只显示背景内容；选插件管理时只显示插件内容，键盘也不能进入非活动页 |
| A07 | C08 | 插件列表由已安装插件信息生成，可管理多个插件；不是仅服务 Mask Pro 的硬编码页面 |
| A08 | C09 | 技术文档与实现决策记录明确语言/框架来源；未决前不把任何语言或框架当成既定需求 |

### 15.3 建议验收：状态、编辑与插件

| 编号 | 场景 | 预期 |
| --- | --- | --- |
| R01 | 切换工况/页面，存在草稿 | 保存、放弃、取消路径正确；不串用其他工况草稿 |
| R02 | 不同缩放和平移后画同一 ROI | 保存坐标回到原图空间，重开位置一致；边界和栅格化有明确规则 |
| R03 | 非法/退化 ROI、全屏蔽 Mask、尺寸不一致 | 明确报错，不静默保存为可执行配置 |
| R04 | 主题切换、背景切换与减少动效 | 输入、任务和焦点不丢失；状态可读，不依赖单一颜色 |
| R05 | 插件依赖缺失、循环依赖或版本不符 | 显示原因，禁止假启用；其他无关插件仍可正常使用 |
| R06 | 插件正在被任务/编辑器使用 | 依据已批准策略阻止停用或排队停用；不破坏任务 |
| R07 | 插件反复启停、初始化中途失败 | 注册回滚、资源释放，无重复工具和事件订阅 |
| R08 | 停用插件后重启应用 | 文件与配置保留，偏好与实际状态正确区分 |
| R09 | 未来 schema 或损坏配置 | 不覆盖未知数据；可解释错误、备份/回退行为可核验 |

### 15.4 建议验收：运行、恢复与失败

| 编号 | 场景 | 预期 |
| --- | --- | --- |
| R10 | 连续点击启动、网络/界面重连 | 同一 requestId 只创建一次执行；重连不重复启动 |
| R11 | 运行中修改参数或切换主题/页面 | 当前快照不变，后台执行持续，页面能重新订阅 |
| R12 | 外部工具缺失、授权环境不可用、权限不足 | 预检阻断并指出缺失条件，不留下假运行状态 |
| R13 | 有效检查点恢复 | 显示来源、恢复粒度和跳过范围；仅跳过已校验的工作 |
| R14 | 输入/参数/ROI 变化、插件/工具版本不兼容 | 阻止不安全 resume，解释原因并允许新建 case |
| R15 | 检查点损坏、输出缺失、残留临时文件 | 不把目录存在当成功；按兼容能力重启阶段或拒绝恢复 |
| R16 | 同一任务被并发恢复、清理与运行冲突 | 资源锁/租约阻止冲突，并说明占用者 |
| R17 | 取消与成功提交同时发生 | 终态一致且可解释；不出现“已取消但又继续写入” |
| R18 | 强制结束或应用崩溃后重启 | 标记 interrupted 并对账；不完整产物不能形成有效检查点 |
| R19 | 总量未知、长日志、大量进度事件 | 无假百分比，关键事件可靠，界面响应与日志内存受控 |
| R20 | 中文/空格/特殊字符路径、空间不足、写入失败 | 参数安全传递，失败可定位，原始输入与有效旧结果保留 |

### 15.5 建议验收：视频、归档与清理

| 编号 | 场景 | 预期 |
| --- | --- | --- |
| R21 | 图像自然排序、缺帧、混合尺寸 | 按已批准规则检查并固化顺序，不自动生成预览 |
| R22 | 转视频取消/失败/输出冲突 | 临时与最终文件可区分；不覆盖未获授权的现有文件 |
| R23 | 归档中断或校验失败 | 源文件保留；只有校验通过的归档才标成功 |
| R24 | 空路径、根路径、目录前缀相似、`..`、链接指向外部 | 拒绝越界清理；不进入未知目录 |
| R25 | 确认后文件被替换、候选发生变化、资源被占用 | 原确认失效或操作被阻止，不扩大删除范围 |
| R26 | 删除中部分失败 | 列出成功/失败/未执行项及原因，审计完整，不报全部成功 |
| R27 | 原始图像、检查点、未知文件 | 默认受保护；不能被普通缓存清理顺手删除 |

### 15.6 验证层次与记录

建议覆盖领域规则检查、适配器契约测试、受控临时目录中的清理安全测试、UI 交互测试，以及真实工具样例集成测试。删除与 resume 是高影响逻辑，应重点验证异常路径；不在真实原始实验数据上执行破坏性测试。

验收记录至少包含：构建版本、平台、工具/插件版本、输入样例、步骤、预期/实际结果、日志或截图、结论、未通过原因。性能目标应先确定数据规模和硬件，再记录测量值，本文不编造响应时长或吞吐量。

## 16. 开放决定清单

以下决定影响实现，不能由本文的伪代码自行代替确认。可先推进不依赖这些决定的内容；例如先做互斥标签和语义令牌结构，等视觉稿补齐后再验收配色。

| 编号 | 待确认问题 | 建议确认时机/影响 |
| --- | --- | --- |
| D01 | 实现语言、桌面框架、宿主方式、目标操作系统与打包形式 | 开发前；影响进程模型、窗口与发布 |
| D02 | C/D/E 原始主题稿、色值、渐变、默认主题、浅深模式关系 | 视觉实现前；不能擅自命名或映射 |
| D03 | 页面最终布局、导航顺序、最小窗口、高 DPI/字体目标 | 页面验收前 |
| D04 | PIVlab/Tecplot 版本、授权环境、桥接方式、参数与输入输出格式 | 适配器实现前；需真实样例验证 |
| D05 | 两种工作流的选择方式、是否串联、Tecplot 是否可独立消费已有结果 | 工作流实现前 |
| D06 | case/resume 精确定义、恢复粒度、参数/版本兼容矩阵 | 调度与恢复实现前 |
| D07 | 工况与 case 映射、输入配对/排序、物理单位与标定规则 | 数据模型及参数冻结前 |
| D08 | ROI/Mask 坐标、组合规则、栅格化、帧范围与动态 Mask | 编辑器与导出实现前 |
| D09 | Mask Pro 的定位、实际插件清单、依赖与首版扩展点 | 插件集成前 |
| D10 | 插件可信范围、安装更新卸载、热加载/重启、签名/隔离 | 开放第三方插件之前 |
| D11 | 插件开关立即生效还是统一应用；背景预览的取消范围 | 设置交互实现前 |
| D12 | 视频后端、编码/容器、帧率、尺寸不一致策略 | 视频集成前；无预览要求不变 |
| D13 | 归档格式、原始数据是否可删、回收/隔离机制、保留期 | 清理实现前；默认保护原始数据 |
| D14 | 持久化引擎、配置位置、备份/迁移、跨机器路径与密钥存储 | 持久化实现前 |
| D15 | 并发任务数、资源调度、关闭应用行为、日志与性能预算 | 运行集成验收前 |

## 17. 交付与后续开发记录要求

**【确认·本次】**交付中文 Markdown。本文中的示例都是框架无关的概念模型或伪代码，没有选择实际语言/框架，没有承诺外部软件存在示例接口。

**本次已完成的文档工作：**需求归并、可核实历史纠正、主题/页面/架构/数据/插件/执行/安全/持久化/交互建议、实施顺序、验收清单与开放决定整理。

**本次验证范围：**文件存在性、UTF-8 可读性、Markdown 代码围栏与章节结构、需求主题覆盖和确认/建议标签一致性。未进行应用编译、插件启停、PIVlab/Tecplot 调用、视频编码、真实删除或 resume 测试，因为没有相应工程与运行输入。

后续开发应把 D01–D15 的决定写入项目文件，更新当前任务与已完成记录，并以实际代码、配置和测试证据为准。出现方案变更时同步维护需求编号与验收项，保证后续 Agent 不依赖聊天记录也能继续工作。
