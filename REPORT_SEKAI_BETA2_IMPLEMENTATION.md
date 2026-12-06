# SEKAI Simulator 1.0.1 Beta 2 第二阶段工程实现与专项收尾报告

日期：2026-12-07  
基线：公开 `v1.0.1-beta.1`；上一候选源码 `517f621`  
工程：`J:\Agent工作区\sekai-simulator-1.0.1-beta2`  
分支：`feat/beta2-ux-lifecycle`  
最终源码 Commit：`8a20923 fix: invalidate stale deletion and verify material evidence`
状态：**第二阶段最终工程收尾完成；未发布；未进入第三阶段真实模型 40 轮验收。**

## 1. 范围与安全边界

本报告逐项回应外部审查。没有开展新的视觉设计或开放研究，没有调用付费模型、修改生产环境、删除真实数据、清理工作文件、进入 DSH 0.2.3 或 Push/Release。公共生产规则原文未变。

## 2. 最终删除事务阻断修复

- **锁重入与全局顺序**：公开 `purgeArchivedStory()` 保留 `nativeForks → story → binding` 锁定；新增仅供已持锁事务调用的 `purgeArchivedStoryLocked()`，不再重入故事锁。完整删除、归档和恢复均采用同一顺序，官方 Fork 的注册表锁到绑定锁顺序一致。异常、失败及恢复竞争结束后锁可重新使用。
- **部分删除重试**：已核验删除的原生会话不重复执行，仍待退休的确认绑定允许随故事清理安全收尾；未核验资源必须仍属确认范围，意外新增/改绑严格阻断。持久化 job 可在重启后继续，未核验资源不会被标为完成。
- **真实锁测试**：新增 `deletion-locks.test.mjs` 使用实际 `RoleplayLabService`、Promise 排队锁与 `NativeForkRegistry`，覆盖完整删除调用链、Fork 并发、恢复竞争、失败释放、意外绑定、部分重试及重启恢复；6/6 通过，删除事务专项合计 13/13 通过。所有破坏性操作仅发生在合成临时目录，其他故事、用户源文件和外部插件模拟数据保持不变。

## 3. 最终四项明确缺陷修复

- **归档重试按钮**：`archiveRows.map(row => ...)` 内统一使用 `row.deletionJob`，不再引用不存在的 `story.deletionJob`；仅真实未完成任务显示重试。
- **旧删除任务与并发**：`executeDeletion()` 在与 `restoreArchivedStory()` 相同的故事写锁内重新读取归档标记、当前绑定、预留会话、独立分支及任务模式。恢复、改绑、缺失或分支变化时在任何处理器之前拒绝；已核验退休会话可安全跳过，新增/意外绑定仍阻断，重试不重复删除已核验资源。
- **正文存在性**：`nativeHistoryMaterials()` 解析原生工具结果并与回执保存的 `text` 精确比较。只有 ID/SHA、空正文、错误正文、非 JSON 或缺少派生消息均不视为当前出站正文，正常核心卡与身体资料继续装配。
- **关联资料切点**：删除 adopted 身体/补充资料的无条件放行，统一使用历史证据过滤；只有切点内核心人物版本存在时保留其关联资料，切点后版本不得进入子故事。

## 3. 最终三项专项修正

### 2.1 角色卡与身体卡自动调用闭环

`sekai_material_read` 对唯一人物组实际调用授权库 `read()` 读取角色、身体及补充正文，而不只返回 `readGroup()` 的文件名。工具主结果包含 `associatedMaterials`，模型可在同一原生回合继续；身份/版本歧义仍只保留参考并请求纠正，不自动加入核心集合。

- 角色卡进入动态核心卡与 Standing；关联身体/补充资料按 `associatedCharacterId + SHA-256` 持久保存，实际进入 `promptPartsForStory().bodyCards`，不再被 `materialProjection()` 过滤后无处装配。
- 故事内保留经过授权读取的版本正文，源文件暂时不可用后仍可按已保存版本装配；不会读取或删除源文件。
- 同一版本重复读取保留首次有效证据与时间，不以新读取覆盖分支边界；版本变化使用新的文档版本及独立边界。
- 只有原生 `deriveMessages()` 的工具消息文本块中确实存在同文档、同版本正文，才在当前装配中省略重复核心卡/Standing/身体卡；无法取得派生消息、结果被压缩或内容不符时立即恢复持续装配，不视为人物卸载。
- 已通过真实服务工具注册/执行和完整装配文本验证，而非只检查关联文件名或回执。

### 2.2 历史分支恢复边界

`fork-restore.js` 不再展开 `parentStory` 最新元数据，仅保留有来源的模式及分支身份信息，以真实历史快照元数据为基础。快照内的动态人物按快照回执与版本保留；切点后新增人物及其资料不得进入子故事。

- 缺少历史快照时，必须分别提供并确认 State 与 Scene；不会复制父故事当前 `world.json`、`prologue.md`、`opening-materials.json` 作为替代。
- 未提供历史开局证据时，清除无法证明的 `openingHash`、作者身份/视角绑定并记录 `unavailableHistory`；不会声称恢复了完整开局。
- 如作者另行提供并明确确认历史开局、世界或前置剧情，可写入对应确认版本；没有静默回退路径。
- 自动发现、唯一认领、confirmation-required 不登记 claimed、幂等和持久化失败恢复机制均保留。

### 2.3 删除功能：只负责 SEKAI 与所选原生对话

按项目负责人最终决策，SEKAI 只保留归档、恢复、仅删除 SEKAI 资料、删除 SEKAI 资料及对应原生对话四种操作。已移除 Memory/Billion 资源、删除处理器与前置能力要求，不再研究跨插件完整清理。

- 故事＋原生会话任务仅含目标故事的 SEKAI 目录和用户明确选择的对应原生会话；通过 archive-manager 正式 `deleteSession()` 执行，随后强制异步实际核验。
- `formerBindings` 是防止身份重新使用的退休墓碑，不是活跃绑定；故事核验允许其保留，同时仍拒绝活跃/预留绑定或 Fork 归属残留。
- 准备任务复用未完成 job，不覆盖部分删除记录；能力恢复后可复用；每任务互斥，重试不重复已核验资源。
- 合成负向断言证明外部插件模拟数据、用户原始身体卡与授权源文件保持不变。其他插件是否响应宿主删除事件由其自身生命周期负责，SEKAI 不主动干预。

## 3. 上一轮外部审查逐项回应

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

### 2.5 最终删除能力矩阵

| 资源 | 最终产品职责与接口 | 当前结论 |
|---|---|---|
| 原生会话 | archive-manager 正式 `workspaceRegistry.deleteSession()`；`sessionKnown` 或持久化工件实际核验 | 可在明确选择的任务中删除，查询失败不算已删除 |
| SEKAI 故事 | `purgeArchivedStory()` + 目录/活跃绑定/Fork 核验；退休墓碑允许保留 | 可独立删除，或与所选会话组成可重试任务 |
| Memory / Billion Context | 不属于 SEKAI 删除职责；无主动处理器或前置能力 | 不读取、删除或修改，其他插件按自身生命周期处理 |
| 用户外置资料 | 授权只用于读取 | 永不删除原始角色卡、身体卡、图片或授权目录 |

此矩阵取代此前“跨插件全部痕迹清除”的方案。所有破坏性执行测试仅使用独立 Sandbox 合成数据与模拟接口；真实宿主完整 UI 删除流程仍需第三阶段验收。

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

- **750 项，742 通过，8 失败。**
- 上一候选为 741 项、733 通过、8 失败；原公开基线为 706 项、693 通过、13 失败。
- 本次最终收尾新增资料 T10、分支 F10 与删除 D7/D8；同时扩充 T5/T8、F4 及删除 D1—D6 的实际装配、历史边界、恢复竞争和负向保护断言。27 项三组定向测试全部通过。
- 恢复的历史用例不计入新增。8 个失败仍全部是历史外部夹具缺失：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`。没有伪造夹具，也没有删除或弱化断言美化统计。
- 旧断言调整仅用于匹配已改变的安全语义：原生去重夹具使用真实工具消息文本块与 SHA-256，部分重试在任务完成前复用并区分不同 job，缺失核验器确实删除 mock verify；未放宽产品的严格 `await verify === true` 要求。
- 出站资料去重使用真实 `promptParts` 与 `prepareContext` 同源装配，不只测独立模块。
- 原生会话事件测试证明唯一官方分支自动恢复、失败重试与幂等；没有伪造真实官方 UI 点击成功。

## 4. 候选包与冻结记录

目录：`release-beta2/`

- 文件：`local-dsh-sekai-simulator-1.0.1-beta.2.tgz`
- 大小：**805,077 字节**。
- SHA-256：`394cf3ab0b0a72b9086ff0d8fd76beb7eb3244b194a66cb7acfe27da2b8168cd`。
- 规则 manifest：`9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2`。
- 最终源码 Commit：`8a20923`（`fix: invalidate stale deletion and verify material evidence`），取代上一候选 `c4c4fa8`。

包结构、依赖、包内关键文件与源码一致性均在构建后核验。交付仍只展示报告、候选包、`SHA256SUMS.txt` 三份文件。

## 5. 尚需第三阶段证明

- 真实模型是否会按自然语言稳定选择工具并完成同回合多 step；真实视觉模型是否理解图片。
- 真实 DSH 官方 UI 完整点击、自动发现与长程 Fork/Resume。
- 真实 archive-manager 删除及界面重试流程；本轮只以正式接口的合成适配器验证，不宣称已操作真实会话。
- formal 父线 18、formal 官方分支 12、pure 独立故事 10 共 40 个作者驱动剧情回合，底层工具/标题/压缩/重试另计。

本次专项收尾到此停止，等待外部复审与项目负责人决定是否进入第三阶段。
