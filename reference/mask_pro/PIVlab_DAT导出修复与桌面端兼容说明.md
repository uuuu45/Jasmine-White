# PIVlab DAT 导出修复与桌面端兼容说明

更新日期：2026-11-20。本文对应参考目录中的 MATLAB 实现，供 Jasmine White 桌面端后续接线。没有修改桌面端的 Rust、Tauri 或页面代码。

## 现象和修改

工况 `d090_gain_v012_r01` 的 8,000 张原图按相邻图像配对，应产生 7,999 个速度场。原自动化日志在提交第 4,727 帧后中断，只留下 MATLAB 退出码。原生 PIVlab 的派生量缓存在整段导出期间持续增长，会增加内存压力；现有日志不足以确认它就是当时进程退出的原因。

| 文件 | 修改 |
| --- | --- |
| [`pivlab_workflow_tecplot.m`](src/pivlab/matlab/pivlab_workflow_tecplot.m) | 开始导出前清除旧派生量缓存；每帧仍用原生 `export.file_save(..., 4)`，调用返回或抛错时都清理当帧缓存。读取网格尺寸后释放对整段结果的临时引用。 |
| [`run_pivlab_workflow.m`](src/pivlab/matlab/run_pivlab_workflow.m) | 检查点初检只加载用于验证的元数据，不再先加载一份未使用的 `resultslist`；仍执行原生 Session 重载验证。 |

## 桌面端接入契约

1. **启动与恢复。** 保留 MATLAB/PIVlab 作为计算引擎。桌面端可调用 [`workstation_bridge.m`](src/pivlab/matlab/workstation_bridge.m) 的 `run` 动作，传入 UTF-8 JSON：`jobs`、`project`、`continueOnError`、`stop`、`progress`、`result`。恢复时使用同一个 `project` 路径，保留原图顺序、阶段 Session 和日志目录。MATLAB 负责锁定项目；同一工况的同一输出目录不能并发写入。
2. **阶段与进度。** 阶段 7 保存图像校验后的 Session，阶段 8 导出 DAT。`progress` JSON 的 `done/total` 是已保存的**阶段数**；文件进度来自 `Tecplot 当前帧/总帧` 日志，包含已校验后跳过的帧。点击“保存后暂停”可创建本次运行指定的 `stop` 文件，由引擎在安全边界停止；进度显示应区分暂停、失败与完成。下次启动使用不存在的停止标记路径，或清除本次已消费的标记。
3. **文件和就绪条件。** 默认输出为工况 `02_tecplot/PIVlab_NNNN.dat`，实际目录由 `pivlab_workflow_output` 解析旧别名。`.writing_` 前缀表示未提交文件，不能交给渲染队列。正式文件采用 `POINT` 排列，字段顺序为 `x, y, u, v, isNaN, vorticity, magnitude, divergence, Q_criterion, shear_rate, simple_strain, vector_direction, correlation_map, uncertainty_map`。保留原生数值和 `isNaN` 掩膜语义；列存在不意味着源分析已计算可选的相关性或不确定度指标。
4. **校验与补写。** 由 MATLAB 校验帧号、列名、网格尺寸与数据行数后提交文件，再写入日志目录中的 `tecplot_export.mat`（清单版本 1）。恢复时按源 Session 的 SHA-256 匹配清单，再按文件大小和 SHA-256 跳过已验证帧；缺失或损坏的帧会重写。桌面端可使用任务结果和 `pivlab_workflow_tecplot('verify', receipt)` 的返回值作为启动下游出图的依据；不能仅凭目录非空或 MATLAB 进程退出判定完成。

本次未改变 DAT 格式、清单版本、科学参数或配对方式，也未实现 PIV 分批计算；分析和 Session 重载仍需为所选序列预留内存。

## 验收与复测

- 已核对 12r1 现存 7,999 个 DAT 的帧号和全部 14 列表头，并逐行抽查帧 1、2000、4727、4728、7999，每帧 34,020 个节点。未用修复后的代码重跑完整 8,000 张。
- 原生回归脚本 [`test_pivlab_tecplot_cache.m`](tests/test_pivlab_tecplot_cache.m) 生成五帧测试场，检查逐帧释放缓存、暂停续跑、删除一帧后补写，以及 14 列 DAT 与直接调用原生 PIVlab 的输出完全一致。使用本机 MATLAB R2022b 和 PIVlab 3.14；测试输出写入临时目录。
- 在此参考目录运行：

  ```powershell
  matlab -wait -nosplash -batch "addpath(fullfile(pwd,'tests')); test_pivlab_tecplot_cache"
  ```

- 桌面端接通后，建议在新输出目录验收：暂停一次再从同一项目续跑，确认 8,000 张输入最终产生 7,999 个正式 DAT；同时记录 MATLAB 内存峰值、最后提交帧和进程退出状态，以区分分析阶段和导出阶段的问题。
