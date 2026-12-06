# SEKAI Simulator 1.0.1 Beta 2 第二阶段工程实现与专项收尾报告

日期：2026-12-07  
基线：公开 `v1.0.1-beta.1`；上一候选源码 `517f621`  
工程：`J:\Agent工作区\sekai-simulator-1.0.1-beta2`  
分支：`feat/beta2-ux-lifecycle`  
最终源码 Commit：`f39c2a4 fix: complete beta2 lifecycle review hardening`
状态：**第二阶段专项收尾完成；未发布；未进入第三阶段真实模型 40 轮验收。**

## 1. 范围与安全边界

本报告逐项回应外部审查。没有开展新的视觉设计或开放研究，没有调用付费模型、修改生产环境、删除真实数据、清理工作文件、进入 DSH 0.2.3 或 Push/Release。公共生产规则原文未变。

## 2. 外部审查逐项回应

### 2.1 运行期间新人物：自动路径与手动纠错分开

原 `adoptMaterialCharacter()` 在 `lastSeq > 0` 时拒绝，确实不符合要求，已移除这一硬性限制。

现在的正常路径为：

1. 开局声明“出场人物的角色卡和身体卡按需读取”，该原文持续进入世界/资料上下文；
2. 模型依据剧情，或作者直接输入“剧情与反应……（请读取某角色卡/身体卡）”，调用 `sekai_material_search/read`；
3. 工具只检索已授权目录，读取身份与版本明确的资料，在同一原生回合继续；
4. 身份、版本唯一且授权有效时，自动把资料引用、SHA-256 和原生会话切点保存到 `dynamic-cards.json` / `material-receipts.json`，持续进入核心卡、Standing、认知及既有装配链。

**资料读取、版本持久化、核心参考持续可用、人物实际出场、作者确认事实不再是同一操作。** 自动保存只代表外部参考持续可用，不写 Scene 在场、人物关系或权威事实，不修改开局快照。只有身份歧义、同名多版本、权限问题或作者控制权不明时才转人工。

“我的故事”中的搜索/确认加入仅保留为补充和纠错入口，不是正常使用的必经流程。

主要源码：`source/material-library.js`、`source/material-tools.js`、`source/agent.js`、`source/index.js`、`source/client.js`。

### 2.2 动态资料去重：按真实原生派生消息判断

已删除所有回执正文无上限进入 `materialContext` 的行为。

- 已保留的核心角色：只走核心卡/Standing 等链路，不再作为动态资料重复注入。
- 当前原生工具结果：只有该结果仍能在原生 `deriveMessages()` 的实际派生视图中核对时，才省略同版本资料帧。
- 已读但未保留的历史参考：最多展示最近 4 份、约 48,000 字符；旧内容只提示可按需重取，不无限累积。
- 原生结果被压缩或无法确认是否仍在线：不假定模型仍看得到全文，保留/重取必要资料。

`promptPartsForStory()` 与实际 `prepareContext()` 使用同一资料投影；专项断言检查最终 `parts.card + parts.materialContext` 中同一角色正文只出现一次，而不是只检查辅助函数返回值。

主要源码：`source/material-tools.js`、`source/index.js`、`source/agent.js`。

### 2.3 官方分支：自动发现、切点和失败恢复

新增 `source/official-fork-automation.js`，在原生 `session/created` / `agent/created` 入口自动核验：证据充分且父故事唯一时自动恢复并进入“我的故事”，不再要求先手动检查。多父候选、证据缺失或真实冲突仍须确认。

- 不再把 `parentStory.cardIds` 整体复制给子故事；人物集合来自真实切点快照。
- 自动保留记录含原生位置边界；切点后的新人物不会泄漏。
- `previousMessageSeq` 不再单独作为充分条件；还检查读取回合开始位置和实际读取序号，切点回合尚未完成的读取不继承。
- State/Scene/世界/背景/人物及事实版本来自历史快照；`atState` 明确是“生成该轮前版本”，不是该轮结束后的最终状态保证。
- 缺快照时必须分别提供并确认历史 State 与 Scene；`confirmMissing:true` 不能创建空白状态直接继续。
- `adoptOfficial()` 只有 `status:'restored'` 才登记 claimed；重复认领返回既有记录；持久化失败撤销绑定，不留下 claimed，随后可重试。

主要源码：`source/fork-restore.js`、`source/native-fork.js`、`source/official-fork-automation.js`。

### 2.4 删除事务：异步核验、归属和并发

`executeDeletion()` 已修复未 `await handlers.verify()` 的缺陷。现在：

- 核验函数必须存在，且 `await` 后严格返回 `true`；`undefined`、异常、false 和无法读取都不是成功。
- 每个 job 串行执行，重复/并发执行不会重复删除已核验资源。
- 删除处理器返回成功但目标仍存在时任务失败，不标 completed。
- 准备后能力变化通过正式 `available()` 再核验，失败停在当前资源，不继续后续破坏。
- 故事核验检查目录、当前/历史/预留绑定和 Fork 记录，不再只比较 ID。
- 宿主会话查询异常会向上失败，不会当成“已不存在”。

主要源码：`source/deletion.js`、`source/deletion-adapters.js`。

### 2.5 真正删除的真实能力矩阵

| 资源 | 已核实的公开能力 | 当前结论 |
|---|---|---|
| 原生会话 | archive-manager 1.4.1 的 `workspaceRegistry.deleteSession()`；`sessionKnown`/持久化工件核验 | 可进入明确选择、逐项核验的删除任务 |
| Memory 会话 scope | `list/listSync/forget/flushSync`，逐条按 ID 删除 | 可用时必须验证 scope；归档状态枚举不明则停止，不能漏删后报完成 |
| Billion Context 会话资料 | 包内有内部 `deleteSession/listSessionIds` 实现 | 未发现 SEKAI 可依赖的稳定 Cordis 公开删除/维护服务；不能私接内部数据库或宣称清理完成 |
| SEKAI 故事 | `purgeArchivedStory()` + 目录/绑定/Fork 实际核验 | 可真正删除，并与外部派生资料分开报告 |

最小可行产品仍是分级任务：可以真正删除已归档 SEKAI 故事及原生会话，并逐项核验；外部插件派生资料只能在公开能力齐备时继续。**原定“全部痕迹彻底删除”在 Billion 未满足前仍不能宣布达成。** 没有自行降低验收标准，所有破坏性执行测试仅使用合成数据与模拟接口。

### 2.6 开局最后检查

- 开局资料声明、模型剧情自主检索、作者混合自然语言三条路径均接入同一工具契约；不要求固定命令、单独资料消息、重发剧情或进入管理界面。
- 作者整段原话保留在原生历史；工程性读取要求只形成工具边界，不自动解释为对白、事件或权威事实。
- 角色/身体关联基于稳定人物标识与版本候选，不依赖文件选择顺序。
- 仅综合 Prompt 保存并提交完整原文；分区仍按语义保存。
- 城市进入 Scene/世界上下文；`timeText/date/clock` 进入开局世界资料并持续装配。
- formal 明确选择的作者角色与主视角一致；pure 不绑定作者控制角色。
- 保留既有 Placeholder、合并身份/视角、图文开局与轻动画，不重做 UI。

## 3. 测试证据与断言口径

最终使用 DSH 自带 Node 24 执行全部 `source/test/*.test.mjs`：

- **741 项，733 通过，8 失败。**
- 上一候选为 729 项、721 通过、8 失败；原公开基线为 706 项、693 通过、13 失败。
- 本次新增 **12 项**定向测试：资料 T7/T8/T9、分支 F6/F7/F8/F9、删除 D5/D6，另有 3 项此前专项收尾新增用例；新增产品断言全部通过。
- 恢复的历史用例不计入新增。8 个失败仍全部是历史外部夹具缺失：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`。没有伪造夹具，也没有删除或弱化断言美化统计。
- 旧断言调整仅用于匹配已改变的安全语义：手动采纳改为“准备后显式提交”、同名多版本测试改为真正同名不同内容、删除模拟处理器补齐真实核验/绑定清除；测试头替换造成的旧测试体残留已修正，不计为产品缺陷。
- 出站资料去重使用真实 `promptParts` 与 `prepareContext` 同源装配，不只测独立模块。
- 原生会话事件测试证明唯一官方分支自动恢复、失败重试与幂等；没有伪造真实官方 UI 点击成功。

## 4. 候选包与冻结记录

目录：`release-beta2/`

- 文件：`local-dsh-sekai-simulator-1.0.1-beta.2.tgz`
- 大小：**802,483 字节**。
- SHA-256：`529d990b27731fa75f7c0488f51bfd10392ed62eecebbb4f19c98e4cdb1381ba`。
- 规则 manifest：`9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2`。
- 最终源码 Commit：`f39c2a4`（`fix: complete beta2 lifecycle review hardening`），取代上一候选 `517f621`。

包结构、依赖、包内关键文件与源码一致性均在构建后核验。交付仍只展示报告、候选包、`SHA256SUMS.txt` 三份文件。

## 5. 尚需第三阶段证明

- 真实模型是否会按自然语言稳定选择工具并完成同回合多 step；真实视觉模型是否理解图片。
- 真实 DSH 官方 UI 完整点击、自动发现与长程 Fork/Resume。
- 真实宿主外部 Memory/Billion 清理；在 Billion 公开能力缺失时，原定全部痕迹删除仍未满足。
- formal 父线 18、formal 官方分支 12、pure 独立故事 10 共 40 个作者驱动剧情回合，底层工具/标题/压缩/重试另计。

本次专项收尾到此停止，等待外部复审与项目负责人决定是否进入第三阶段。
