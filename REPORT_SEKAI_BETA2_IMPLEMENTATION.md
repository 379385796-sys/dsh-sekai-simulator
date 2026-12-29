# SEKAI Simulator 1.0.1 Beta 2 — 集中缺陷修复与真实宿主集成验收报告

日期：2026-12-07  
工程：`J:\Agent工作区\sekai-simulator-1.0.1-beta2`  
分支：`feat/beta2-ux-lifecycle`  
审计输入：`J:\Agent工作区\sekai-beta2-acceptance\REPORT_SEKAI_BETA2_FULL_DEFECT_AUDIT.md`（319 行最新版）  
失败基线：实现 `f733504`，候选 SHA-256 `394cf3ab0b0a72b9086ff0d8fd76beb7eb3244b194a66cb7acfe27da2b8168cd`。审计 HEAD `f15b43b` 与其仅差两行文档。  
状态：**集中工程修复与真实 rc5 隔离宿主集成验收完成；未发布；尚未进行 DeepSeek 真实模型 40 轮剧情验收。**

## 1. 范围、身份与安全边界

本轮直接复用 DeepSeek 的 `audit\harness`、离线 scripted provider、真实 DSH Desktop 0.2.2-rc.5、独立 `DSH_HOME`、Edge CDP 和合成资料，不再开展重复开放调查。没有新增付费请求，没有修改生产 Profile、生产规则、其他插件源码或数据库，没有 Push/Tag/Release，没有清理工作区。破坏性测试只针对隔离 Sandbox 中新建的故事和会话。

SEKAI 删除职责保持最终产品决策：只删除目标 SEKAI 故事专属数据，以及用户明确选择的对应 DSH 原生会话。Memory、Billion Context、其他故事、独立分支、公共规则、授权目录、原始角色卡/身体卡/图片均不属于删除范围。

## 2. B2-001—B2-020 最终关闭矩阵

| 编号 | 最终结论 | 实现与验证 |
|---|---|---|
| B2-001 | 已修复并真实验证 | 工具在 Agent 创建/恢复时安装到 `agent.ctx`，pre-step 只幂等补齐；按真实 Cordis Scope/Session 去重，处理器每次读取当前绑定。原始 run5、run7 均通过，连续三轮、多 Step 和核心工具共存无重名错误。 |
| B2-002 | 已修复并真实验证 | 注册早于宿主 `tools.resolve`；真实离线请求 seq0—4 每次均有 `sekai_material_search/read`。普通 DSH 会话请求中两项均不存在。原始 run6 纯文本对照通过。 |
| B2-003 | 已修复并真实验证 | `purgeArchived` 使用参数 `story.deletionJob`；两种 UI 分别产生 `/archive/purge` 与 `/deletion-jobs`。归档列表打开时不再显示旧故事详情，失败有错误提示。 |
| B2-004 | 已修复并真实验证 | 幂等检查读取子故事的绑定、`story.json` 和 `fork-restore.json`，并在 inspect 前短路。真实官方分支重复认领返回同一 storyId 且 `existing:true`；宿主重启后仍入列并保留故事分支入口。 |
| B2-005 | 已修复并真实验证 | discover 统一返回 `reason`；Dock 使用宿主实际传入的 `session.sessionId`，错误/成功就地显示，不再由空回调吞掉。真实 UI 可见 `already-bound` 等反馈。 |
| B2-006 | 已修复并真实验证；原宿主能力判断不成立 | 实际安装并挂载的 archive-manager 1.4.1 通过正式 workspaceRegistry 扩展提供 `deleteSession()` 与 `sessionKnown()`。真实 UI 完整任务 `delete-8a30ca27…` 完成；目标故事目录、原生投影和转录工件均不存在。缺失公开能力时仍安全阻断，不私改宿主。 |
| B2-007 | 已修复并工程/真实路径验证 | 无账本/宿主见证时拒绝；无 `atState` 不使用默认版本号；空账本前缀拒绝。缺快照时须分别确认 State 与 Scene，并明确标为 `author-confirmed-manual-history`，不冒充精确快照。 |
| B2-008 | 已修复 | 父 `evidence.sessionId` 作为原始证据来源保留，新增 `inheritedFrom` 明示继承；当前故事归属独立。快照 story 仅复制白名单字段，身份、版本和卡片集合重新构造，不切点后展开。 |
| B2-009 | 已修复 | 图片 `note/section` 进入 `journeyUserMessage`，明确标为参考；只有图片的开局也有有效文本。原生图片字节仍按既有附件链提交。 |
| B2-010 | 已修复并真实验证 | 自动采纳在真实故事写锁中先 `snapshotStory` 再持久化，同版本重复读取不重复快照；真实离线套件验证快照、核心卡、身体卡与后续装配。 |
| B2-011 | 已修复 | 临时目录构建、原子 rename、旧目录回滚保护；按真实父绑定锁 `story → binding`，外层 `nativeForks` 顺序不变，与归档/恢复/删除互斥。失败不混写旧文件。 |
| B2-012 | 已修复产品侧；保留宿主边界 | 多父候选按宿主继承长度选择最近祖先；open cut 识别并拒绝作为完整历史恢复，确认参数也不能把 forked 结束事件当正文。工程反例覆盖，真实 UI 无有效切点时明确说明。 |
| B2-013 | 已修复可达来源；保留旧只读模块边界 | 正式 discover/adopt 使用同一实现，`official-ui` 只在有 `assistant-messageSeq-witness` 时被只读历史视图接受；旧 SEKAI 接口仍可用，不重写架构。 |
| B2-014 | 已撤回 | 审计已确认 world 无变化时不重写、不升版本；未修改正确代码。 |
| B2-015 | 已修复 | 已删除且退休墓碑匹配时 purge 返回 `already:true`；绑定/Fork/故事核验和异步失败重试保持严格。 |
| B2-016 | 已修复 | 主视角使用真实 `viewpointCardId ?? ''`，未设置时不再回退到第一张卡；作者角色/视角一致性规则不变。 |
| B2-017 | 已修复 | 按 manifest `files[].path` 计算额外文件；公共规则有效时仅提示额外文件，不覆盖、不删除。新增断言确认部署后无误报，作者额外文件被提示且内容不变。 |
| B2-018 | 复核不是产品缺陷 | CDP 选择器/遮挡曾造成点击问题；修正为真实可见元素和鼠标事件后，“开启旅程”“开始旅程”均成功，实际 `/journey/start` 和正文完成，无需 `requestSubmit`。 |
| B2-019 | 复核为合理设计 | 归档是可恢复软删除，UI 明示归档与恢复，不与永久删除混淆；真实归档恢复通过。 |
| B2-020 | 已补充解释 | 无已提交轮次/无有效切点时 discover 返回明确 reason，界面解释已恢复、无切点或证据不足，不伪造可认领项。 |

**核心功能未关闭项：无。** 尚需真实模型验证的行为不等同于已知工程缺陷，见第 7 节。

## 3. 集中代码修改

- **工具生命周期**：`source/agent.js`、`source/material-tools.js`。注册移至 Agent Scope，`when` 按当前绑定控制可见性，普通会话无权限；处理器从执行上下文取得 Session、故事与事件，不保留过期故事 ID。自动采纳纳入快照和锁，重复版本读取保留首次边界。
- **删除与界面**：`source/client.js`、`source/deletion.js`、`source/deletion-adapters.js`、既有锁实现。正确行对象、两种真实请求、退休墓碑、能力缺失阻断、部分失败重试、已完成资源跳过和锁顺序均保留。
- **官方分支**：`source/fork-restore.js`、`source/official-fork-automation.js`、`source/fork-history-view.js`、`source/index.js`。统一发现、最近祖先、结构化错误、真实会话身份、历史见证、白名单、原子目录与锁顺序。
- **开局与轻微问题**：`source/opening-materials.js`、`source/client.js`、`source/index.js`。图片说明/归属、真实视角、额外规则文件提示与生命周期反馈。

公共生产规则 manifest 与规则正文未变。

## 4. 真实 rc5 宿主与离线假模型证据

### 4.1 原始 run5/run6/run7 复跑

- `sekai-step2-crash`：search 工具结果后继续第二 Step，`turn/end completed`，连续三个作者回合完成。
- `sekai-step2-crash-core-tool`：第一步只调用 `todo_write`，第二 Step 正文与三个作者回合均完成，证明修复不依赖模型选择 SEKAI 工具。
- `text-only-control`：单 Step 与后续三轮均完成。
- 证据：`audit\harness\logs\run-20261207-133232-sekai-step2-crash.txt`、`run-20261207-133239-sekai-step2-crash-core-tool.txt`、`run-20261207-133246-text-only-control.txt` 及对应请求 JSONL。

### 4.2 固化的完整离线套件

`final-suite-report.json` 为 `ok:true`，断言：

1. 首个真实请求即含两个 SEKAI 工具；seq0—4 均为 `toolCount:39`。
2. 同 Step search＋todo_write、多 Step search→read→正文、连续三个作者回合完成。
3. 角色正文与关联身体正文实际返回；自动采纳产生快照；工具正文不可派生时核心卡与身体卡继续装配。
4. 普通 DSH 会话无 SEKAI 工具；Formal 与 Pure 均完成。
5. 合成 Provider 失败后下一回合恢复。
6. 公开生命周期 disposer 释放 Agent/Session 写句柄后，`agents.resume` 恢复同一持久会话并继续生成；绑定保留，授权源文件不变。

脚本是宿主执行的离线 provider，不证明真实模型行为。所有原始脚本、请求、日志保留在审计工作区；运行入口可复用现有 `run-harness.ps1`，套件配置保存在 `fake-llm/lib/driver.js`、`suite.js` 和 `scenarios/final-suite.json`。

## 5. 真实 Web UI、分支与删除证据

- 通过 CDP 实际鼠标事件完成规则检查、开局按钮、表单提交和原生会话正文；没有使用 `requestSubmit` 替代按钮。Formal/Pure、分区/综合 Prompt 与图片内容由工程和宿主链共同验证。
- 真实官方 UI“在新对话中分支”创建子会话；SEKAI discover 返回唯一父故事及 atSeq。缺快照先返回 `state-scene-snapshot`，没有使用父故事最新 State。作者确认后恢复入列，重复认领 `existing:true`。宿主重启后“我的故事”仍有分支，原生页显示故事信息/管理/分支，客户端无运行时异常。
- 真实归档 `POST /archive`、恢复 `DELETE /archive`、仅删 `POST /archive/purge` 均实际发出；最终仅删页面显示成功，目标目录不存在。
- 完整删除经真实 UI 创建并执行任务 `delete-8a30ca27-ed1f-42ef-90b8-0a7c32efccb1`；原生会话 `session-63ba6091…` 与故事 `story-journey-f274402c…` 均 `done:true`。最终磁盘核验：故事目录不存在、原生投影不存在、转录工件数为 0。
- 工程负向断言继续证明部分失败/重试、恢复竞争、新增意外绑定、符号链接、其他故事、外部插件模拟数据和用户源文件保护。没有主动删除其他插件数据。

证据索引：`audit\harness\logs\final-suite-report.json`、`audit\final-integration\final-restart-evidence.json`、`final-ui-only-evidence.json`、`fork-confirmed-result.json`、`deletion-disk-evidence.json`、`final-package-verification.json` 与同名 PNG/TXT。

## 6. 工程回归与历史夹具

使用 DSH 自带 Node 24、`SEKAI_RULE_INTEGRITY_TEST=1` 和本地 rc5 依赖运行全部 `source/test/*.test.mjs`。

- 本轮集中修改前：750 项，742 通过，8 个测试文件因历史模块缺失失败。
- 最终：**751 项，743 通过，8 个测试文件无法执行**；新增 1 个客户端生命周期回归，未出现新的产品断言失败。
- 新增/扩充：真实客户端会话身份、规则额外文件、同版本重复采纳快照、真实父故事锁顺序；既有删除锁 6/6、资料/分支/删除/开局/规则定向 40/40 通过。
- 8 项根因均为缺失 `probes/lib/bound.mjs`，导致相关文件无法加载；其中另有旧报告提到的 `corpus` 与 `fixture` 资产也未找到。已检查候选、Git 历史、Beta 1 和可信历史工程，未找到可信原件，故**登记为无法执行，不伪造、不重写、不计通过**。

## 7. 仍需 DeepSeek 真实模型验收

- 自然语言下真实模型能否稳定自主选择 search/read、处理多工具与同回合续写。
- 真实视觉模型是否理解图片及其说明；Formal/Pure 长程文本质量、人物自主性、秘密边界与离场人物资料保持。
- 真实 Billion Context 自然压缩后资料重取，以及 40 轮父子时间线与故事质量。工程链已覆盖，但不代替真实模型观察。
- 40 轮计划保持 formal 父线 18、formal 官方分支 12、pure 独立故事 10；工具、标题、压缩与重试另计。

## 8. 最终候选与安装后冒烟

最终候选已构建并从干净隔离环境实际安装：

- 实现 Commit：`8536c3f fix: close beta2 defects with real host integration`；审计基线为 `f15b43b` / 实现 `f733504`。
- 文件：`local-dsh-sekai-simulator-1.0.1-beta.2.tgz`。
- 大小：**807,969 字节**。
- SHA-256：`46b7048f981c38d67171b4b71eb7a1dd4961e0c8d4807600bcb57bcb5ff54817`。
- 规则 manifest：`9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2`。
- 包结构、108 项内容和运行依赖检查通过；新增 `@deepseek-ai/dsh-scope` 已按 rc5 声明 peerDependency。5 个修改源码的安装后 SHA-256 与工程一致，manifest 语义一致。
- 干净目录：`E:\AGENT工作区\_sekai_final_package_clean`，没有复制旧 `node_modules` 或故事数据；实际解析并安装上述 tgz，使用与验收 Profile 相同的 `nodeLinker:hoisted` 共享宿主模块布局。
- 安装后首启公共规则部署通过；`final-package-smoke-report.json` 为 `ok:true`。同一安装包上的首轮工具表、同 Step 多工具、多 Step、连续三轮、角色/身体正文、快照、压缩后装配、普通会话隔离、Formal/Pure、异常恢复和同一持久会话销毁重建全部通过。
- 完整回归：**751 项，743 通过，8 个历史缺件无法执行**。

旧候选 `394cf3ab…` 不再使用。交付仍仅为本报告、`release-beta2\local-dsh-sekai-simulator-1.0.1-beta.2.tgz` 与 `release-beta2\SHA256SUMS.txt`。未发布，等待 GPT 整体复审、DeepSeek 独立集成复核和后续真实模型授权。
