# SEKAI 最终工程交接

**执行体**　Codex  
**核验日期**　2026-11-19  
**开发状态**　UI3 作为拟冻结的插件本体。公开发布暂缓，UI3 未正式安装。

## 一、接手时先区分两个版本

| 对象 | 路径 | 本轮核验 |
| --- | --- | --- |
| 唯一维护基线 | `E:\Agent工作区\sekai-m16-ui3-final-20261119\source` | 117 文件，源码清单 SHA-256 `04a5f8adc288ce163459af567edfa9389beeec01ca1bfe2299e0428b94e44093` |
| 已安装的正式实例 | `E:\Agent工作区\sekai-rc5-final-20261119\runtime` | 仍为 M16-P / rc.5，已装源码清单 `1a22d470db08b10b65516a1c1c744c42ecbb504b908aee3f91976852cfcb649f`。本次查询未匹配到该实例进程，安装及数据保护仍然适用 |
| 可重建 M16-P 的发行根 | `E:\Agent工作区\sekai-rc5-final-20261119` | 离线包、规则与旧发行元数据通过交付验证。发行锁属于 M16-P |
| 实际宿主 | `D:\deepseek harness\DeepSeek Harness.exe` 及其 `resources` | rc.5 EXE 和 ASAR 匹配双指纹。日常 DSH 可共用此宿主，但有独立 Home/Profile/userData |

保全证据记录本轮对源码、安装副本、规则、宿主与交付工具的实测结果。维护说明涵盖后续隔离回归、发行和回退。  
[保全核验](FINAL-H1-audit/preservation-evidence.json) · [维护说明](SEKAI_Final_Maintenance_Guide.md) · [归档清单](SEKAI_Final_Archive_Manifest.md)

## 二、用途与架构

SEKAI 是 DSH Desktop 的私人故事推演插件。作者负责角色、世界和故事事实，模型负责受规则约束的叙事与候选整理。DSH 继续负责 Session、Workspace、原生 Composer、模型选择和流式发送。插件从同一个 `@local/dsh-roleplay-lab` 包加载三个面。

| 面 | 源码与职责 |
| --- | --- |
| 宿主 | `index.js:5056` 的 `apply` 注册 Session projection，启动 `RoleplayLabService`，挂全局发送与规则闸门、受控停用和调度，再注册仅回环的 `/x-rp-lab` 路由。路由随插件 fiber 注销 |
| Preset | `cordis.patch.yml` 只有一个 SEKAI Preset `roleplay-lab`，以 `ruleIntegrity: production` 部署。Session 面 `agent.js` 只装到该 Preset，普通聊天用宿主 `standard`。设置页的独立 standard 入口显式创建新会话 |
| UI | `client.js` 接入左栏、主区、设置、Composer dock 和右栏「故事信息」。UI3 继承 UI2 的主区、四个分区与 Portal。默认选中是管理读取，显式「开始／继续推演」才打开会话。前置剧情、场景和记忆等旧入口定位原故事。跨宿主主区切换保留编辑树，跨故事丢弃走确认。新建和确认各自使用原生模态框 |

故事 ID 区分角色群、当前主视角、作者称呼及场景。Session ID 属于 DSH，映射由 SEKAI 的 `bindings.json` 管理；有效绑定还要求真实宿主 Session 及 Preset 核对通过。正常在原生 Composer 推演，叙事正文来自真实宿主事件，日志索引或手改 Session ID 不能构成身份依据。

`formal` 对应生产规则的 `general`、`calltable`。 `pure` 对应 `pure-guide`、`pure-calltable`。按锁定 manifest 顺序读取原文，空场景等条件成立时加入 `scene-seed`。两种模式都有规则门禁。前置剧情和角色卡属于独立资料段，既不等同新用户输入，也不等同已入账事实。

## 三、核心调用链

| 机制 | 入口与维护约束 |
| --- | --- |
| 创建、绑定、续写 | `index.js:1808` `createStory` 建故事元数据，`bind` 在 3648 附近处理会话对应。开始流程由宿主创建或打开指定会话；续写走 `client.js` 的 `openBoundNativeStory` 核对 Preset、绑定及打开状态。已结束且可信的轮次在 `recordTurnFromSession` 与 `recordTurn` 入账，失败、截断、回退与不完整轮不应伪造正文事实 |
| N4 第一层 | `session-send-boundary.js:157` 在全局且 prepend 的 `llm/stream` 监听上核对目标 Session、路径及可验证宿主历史。覆盖标题等外层调度。身份不符或核验出错返回终止流，跳过下游 Adapter |
| N4 规则与专用准入 | `rule-integrity.js:16`、`rule-pack.js:140`、`index.js:3961` 区分具标记的叙事、已认得的辅助请求与无法核验请求，并核对规则原文、模式和按需场景种子。生产规则缺失、校验损坏或规则未出现在应有的请求位置均拒发。 `agent.js:125` 运行专用准入 `request-admission.js:138`，只有通过后才观察证据并进入后续链路 |
| Prompt 帧与证据 | `agent.js:47` 共用组装 snapshot，inbox claim 只读取本轮原生作者输入。 `agent/pre-step` 恢复门禁 → `prepareContextView` → 宿主提交 → `agent/request` 协调旧帧。 `index.js:3909` `promptParts`、4180 `promptPartsForStory` 装配原文和派生资料，3926 `captureEvidence` 核对绑定与 `evidenceInputs.consistent`。 `evidence.js` 封存来源、正文哈希和引用，`observeEvidenceRequest` 读取真实分发路径。账本、场景、故事元数据和语义 pass 漂移仍要触发最终复验 |
| 事实、记忆与世界 | `store.js` 以追加账本为事实源；`memory.js`、`memory-visibility.js`、`cognition.js` 从有效来源按视角、可见性与预算派生。 `index.js:2502` `memoryDocsFor` 按 story 及证据修订缓存，最多 32 个故事。显式作者事实和采纳的候选与模型叙事证据分权。作者原文须与原生身份、轮次和哈希匹配。 `index.js:2853` `writeWorld` 仅供作者写，保留预期版本与写前快照；模型、结算和 Autopilot 无世界写权限 |
| Semantic Autopilot | `index.js:4512` `installAutopilot` 把宿主生命周期和入账接到 `semantic/autopilot.js` 的 `noteTurn → evaluate → plan/settlePlan → enqueue`。队列记录 lease、尝试、冷却和状态，pass 日志记录批次和封印。R1 在受控停用停止新工作并移交任务，恢复先查已提交的 `ran`、批次 ID、窗口、水位及孤儿租约，已有提交或预算已耗尽不重复发 Provider。模型前后或持久化边界仍复验。手动整理可重访有效已覆盖窗口，但过滤未提交、撤回内容；畸形原生内容只授摘录权威 |
| 重检、分支与撤回 | `index.js:807` `revalidateDeactivated`、`restore-guard.js`、`deactivation.js` 区分显式停用、干净关闭及崩溃后启动重检。R2 用 Session 映射到拒绝码集合，成功重检清理整组，同码日后可再次记录。 `branchStory` 及 `native-fork.js`、`host-history-prefix.js` 核对父子历史切点和实际宿主记录；已回退且切点不可证时拒发/拒分支，独立分支和零继承新故事分别处理。撤回给原事件追加撤回记录，派生仅使用有效条目，宿主聊天正文保留供对账 |

rc.5 基础组合在原生验收中观察到的 `llm/stream` 次序为 SEKAI Session 边界 → 宿主标题 → session-checkpoint-policy → bili-native → SEKAI 规则完整性 → SEKAI Preset 准入和观察。升级时重新取得监听顺序证据，同时验证拒发时 Adapter 和账号均未收到请求、账本无增量。  
[rc.5 原生集成验收](SEKAI_RC5_Final_Integration_Acceptance_Report.md) · [N4 身份验收](SEKAI_M14_N5_Request_Identity_Report.md) · [自动恢复](SEKAI_M16_R1_Autopilot_Recovery_Report.md) · [R2 重检](SEKAI_M16_R2_Quality_Closure_Report.md)

### 持久化目录与主要接口

正式实例中，`runtime/home/profiles/desktop` 保存插件装配与设置，`runtime/userdata` 是 Electron 用户态，`runtime/home/sessions` 与 `runtime/home/storages` 是宿主会话及工作区。 `runtime/home/roleplay-lab` 保存 SEKAI 的 `rules`、角色和故事，正式规则同时在已验发行的 `offline/rules` 保存离线原文与清单。故事子目录 `stories/<id>` 典型文件包括 `story.json`、`state.md`、`prologue.md`、`scene.json`、`world.json`、`ledger.jsonl`、`proposals.jsonl`、`knowledge.json`、`semantic-queue.json`、`semantic-passes.jsonl` 与 `snapshots`。宿主事件与故事账本共同参与审计，不能只备份其中之一。 `deactivation.jsonl` 与启动/恢复标记保留重检语义。

本地 API 以 `index.js:4582`、`:4617` 和源码 README 为准。接手诊断优先用 `GET /status`、`GET /stories`、`GET /bindings` 及 `/sessions/<id>/story-sidebar?availability=1`。后者是轻量能力探测。实际读完整故事、规则和证据须遵守数据范围。创建、作者写入、分支/claim、撤回、主动语义整理与 reload 都是变更操作，仅在授权隔离实例执行。 `GET` 的生产路由也不是任意可重放的纯函数，例如某些视图会刷新派生数据，本轮 H1 没有向真实实例请求这些接口。

## 四、外部组件与升级风险

| 组件 | 锁定 | 职责及边界 |
| --- | --- | --- |
| DSH Desktop | 0.2.2-rc.5 | 提供 Session/Workspace、事件账、Preset、投影、UI 布局和模型 dispatch。EXE / ASAR 双固定；最早可观察恢复时点受宿主版本影响 |
| dsh-prompt-inject | 0.1.8 | 独立模板选择与设置持久化；SEKAI 不管理模板页或替代规则包。rc.5 原生加载，无 0.1.7 豁免。宿主或插件变更后验证 none 为 0、启用为 1，冷启维持编辑结果 |
| billion-context | 0.1.216 | 原版挂接压缩工具与宿主上下文支持。不是 SEKAI 的故事账本或证据权威。离线复现保存原版、嵌套 Zod 4.6.7 与顶层依赖；重新压缩后验证撤回/旧事实、隔离和历史前缀 |
| dsh-claude-style | 0.21.5，可选 | 皮肤、侧栏和宿主观感。插件源码由第三方维护。开关两态均需检查 Portal、命中、焦点、原生槽位与草稿。 |

[原始锁及依赖版本](sekai-rc5-final-20261119/release-lock.json) · [离线及宿主验证](FINAL-H1-audit/preservation-evidence.json)

## 五、最终决策与验收层级

| 阶段 | 保留决策与证据 |
| --- | --- |
| M15 | 原生聊天复用、独立 standard、新建与旧管理入口、N4 及侧栏边界进入最终发行。 |
| M16-R1/R2 | 可停止、可接管、可去重的语义恢复，以及重检拒绝码分组与成功清理。 |
| 质量收口 | P2-5 缓存限 32、P2-7 手动窗口保留合法来源、P3-9 畸形消息降权。 |
| M16-P | 同步装配复用初始账本与认知/记忆输入，独立证据包索引减少重复工作，保留最后的实时一致性核查。500 行合成账本装配 53.263 → 25.370 ms，读账本 6 → 2 次，属于本地合成基准。 |
| UI1–UI3 | UI1 修复只读等待误阻关闭与保存回包的草稿误报。UI2 合并故事首页和详情、保持草稿与原生入口。UI3 只调整展示层，开关皮肤、明暗与三尺寸 12 组合、48 次原生分区点击，48 项定向回归通过。 |

**原生验证**　rc.5 主机的启动、独立 Workspace、冷恢复、N4 真实监听链、Composer、插件集成、分支和 UI3 动线已分别用隔离 Home 实测。UI3 原生使用合成故事和本地 Stub。  
**Stub／单测**　M16-P 性能、完整一致性回归、R1 的乱序恢复/失败预算与证据边界，有合成场景与定向记录。  
**限制**　UI1 用户报告的右下角触发未在隔离环境复现。UI3 只就实测状态给出对比度，20 px 图标为原生侧栏临时尺寸。历史阶段有真实模型试验，不能替代最终 UI3＋正式 rc.5 组合的真实模型长篇、长期压缩与真实数据迁移验证。  
[M15](SEKAI_M15_Final_Freeze_Report.md) · [质量](SEKAI_M16_Remaining_Findings_Closure.md) · [M16-P](SEKAI_M16_Performance_Optimization_Report.md) · [UI1](SEKAI_M16_UI_Usability_Refinement_Report.md) · [UI2](SEKAI_M16_UI2_Unified_Workbench_Report.md) · [UI3](SEKAI_M16_UI3_Final_Visual_Closure_Report.md)

## 六、接手入口

先读本交接和 UI3 报告，再核对归档指纹，使用维护说明选择相应隔离测试。由源码函数名与路由定位业务，旧聊天和旧临时目录无需作为首要入口。维护前确认任务究竟是视觉、业务、宿主升级还是存储迁移，各自需要不同层级的定向回归。真实实例的备份、恢复、升级和路径变更需要另行授权。  
[维护执行手册](SEKAI_Final_Maintenance_Guide.md) · [最小资料包](SEKAI_Final_Archive_Manifest.md)
