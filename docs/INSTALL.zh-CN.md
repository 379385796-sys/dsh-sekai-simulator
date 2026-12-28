# SEKAI Simulator 1.1.1：安装、升级、回退与删除边界

> 状态：**v1.1.1 — DSH 0.4.0-rc.1 兼容维护（正式发行）**。发行资产见 [GitHub Release v1.1.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.1)（`local-dsh-sekai-simulator-1.1.1.tgz`、`SHA256SUMS.txt`、`release-lock-1.1.1.json`），本仓库 `release/` 保留同版三件套；历史 [GitHub Release v1.1.0](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.0) 与 v1.0.3、v1.0.2、v1.0.1 的 Tag、Release 与资产保持冻结。
> 宿主：DeepSeek Harness Desktop `0.4.0-rc.1` / Windows；`engines.dsh` 精确声明 `0.4.0-rc.1`，`engines.node` 为 `^24.22.3 || >=26.13.1`；peer 依赖对齐 `@deepseek-ai/cordis` `4.3.0` 与 `@deepseek-ai/dsh-llm` / `dsh-home-paths` / `dsh-scope` / `dsh-tools` `0.4.0-rc.1`。本包只适用于 0.4.0-rc.1，不适用于 0.3.0-rc.4（继续使用 0.3.0-rc.4 请安装冻结的 v1.1.0）、0.2.2 系列或其他 0.4.0 预发布/未来正式版。
> v1.1.1 基于 v1.1.0 正式源码，仅更新宿主/依赖声明与 0.4.0-rc.1 原生接口的最小适配：工作区主目录改由 `defaultEnvironmentId` + `environments.mainDirectory(...)` 获取、预设读取优先 `agentPresets.presetForSession`、客户端服务键与模型目录改为 `remote:session` / `remote:agentTeams` / `remote:models` + `remote.models.catalog()`。v1.1.0 既有的人物推演、独立世界模拟、人物—世界统一因果推演、Scene Seed 与历史叙事证据能力不变：基础规则仍为 R3，世界附录随包提供，Formal/Pure 创建后仍不可变。旧故事无需手工迁移，规则与数据目录不变；升级前请备份。实际修复、性能数据与已知边界见“六、验证边界”及 [CHANGELOG](../CHANGELOG.md)。
> 历史公开版本：[v1.0.3](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.3)（面向 DSH 0.3.0-rc.4 的兼容维护）、[v1.0.2](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.2)、[v1.0.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1)（保持冻结）；更早为 [v1.0.1-beta.2](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.2)。

## 一、安装

1. 先备份 `$DSH_HOME`（至少含整个 `$DSH_HOME/roleplay-lab` 数据目录）。确认宿主为 DSH Desktop `0.4.0-rc.1` / Windows；升级时先退出 DSH。首次安装到现有个人环境前，建议先用隔离 Profile 验证你的自定义规则与工作区组合。不要在未备份时进行实验性或破坏性测试。
2. 从 GitHub Release v1.1.1 取得 `local-dsh-sekai-simulator-1.1.1.tgz`、`SHA256SUMS.txt` 与 `release-lock-1.1.1.json`（仓库 `release/` 目录保留同版副本），可与 `release-lock-1.1.1.json` 交叉核对。
3. 校验包：

```powershell
$expected = (Get-Content .\SHA256SUMS.txt).Split()[0].Trim()
$actual = (Get-FileHash .\local-dsh-sekai-simulator-1.1.1.tgz -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 mismatch" }
```

4. 在 DSH 插件管理器选择“从本地文件安装”；命令行也可执行（示例使用隔离 Profile；日常安装换成你的 Profile 名）：

```powershell
   dsh plugin --profile <your-profile> add ".\local-dsh-sekai-simulator-1.1.1.tgz"
```

5. 打开宿主**新会话**，通过原生 Agent 选择器选择 `DSH Sekai Simulator`。界面保留原生新会话布局，显示 SEKAI 标识、Formal/Pure 创建前选择与创建后的只读模式显示，以及“故事设定”入口；左侧没有独立“开启旅程”入口。故事创建后运行模式不可切换，界面只读展示当前模式；故事信息中不提供“自动记忆整理”用户开关。会话的新建、切换、Fork、归档、恢复与 Rewind 等均由 DSH 原生会话系统提供；本插件不提供独立的故事列表、归档、恢复或分支管理界面，也不依赖 `dsh-archive-manager` 等第三方会话管理插件。Provider 与凭据由用户另行配置，本包不包含任何凭据、Token 或私人路径。

首次开局有三种方式：

- 直接在原生输入框发送首条作者消息（可带宿主原生图片/文件）：系统自动创建故事、绑定当前原生会话，并以同一开局装配链路处理。
- 只填写“故事设定”的五个结构化分区并保存，点击设定栏的“开始推演”：由同一装配链路生成首条结构化开局消息。
- 保存结构化设定后，在原生输入框发送作者首条消息：结构化设定与原生输入联合装配，不伪造作者消息。

“故事设定”只包含背景历史、开场、时间与地点、世界补充、人物与资料；独立“综合 Prompt”由原生主输入框承担。五分区默认提示文字为中性描述，不绑定具体作品、人物或测试剧情。

故事标题从作者开局原文的第一句可读子句派生，并通过宿主公开的 `sessionTitle.rename` 以 `user` 来源钉住、与原生会话标题同步；已固定的标题不会被宿主自动 `fallback` 或 Provider 标题覆盖，作者手动重命名（宿主 `user` 来源标题）同步更新故事标题。标题不混入【分区】标签或 Markdown 标记，也不会被 40 字节截断在半句上。故事标题与原生会话标题保持一致，只用于展示与索引。

五个结构化分区的图片直接拖入对应分区的输入区域即可，不再提供常驻的“添加图片”按钮；图片预览、说明、移除及分区归属保留。“人物与资料”分区仅保留一个自然语言输入区域，用于描述人物、角色卡、身体卡、原作资料、工作区内文件路径及读取要求；正常开局不再显示授权资料库、授权并索引、独立搜索或手动添加资料文件控件。资料库、授权目录、索引与历史资料文件继续保留在数据与既有工具能力中，不会因界面精简而删除；本包不再提供独立的资料授权管理界面与旧版工作台入口，低频数据维护在设置页“故事世界 → 打开数据维护”中提供（仅“清理 SEKAI 数据”：先封存再只删除 SEKAI 自身数据，不删除原生会话与外部原始资料）。

## 二、首次规则部署

全新安装且公共规则尚未部署时，“故事设定”面板和输入栏会明确显示缺失文件，阻止发送并提供“确认部署公共规则”按钮；欢迎页保持可见，不会出现无提示的静默阻塞。若在规则未部署时仍进入推演，宿主会把失败显示为明确的错误回合，而不是显示“已完成”的空回合。只有作者显式点击后才写入：

- 只允许规则目录不存在或为空；非空目录、符号链接、未知或损坏规则不覆盖。
- 部署后重新加载并校验 formal/pure；失败时不继续开局。
- 也可按以下命令手工部署，但必须先备份，不得覆盖已有用户规则：

```powershell
node "$pkg\source\deploy-production-rules.mjs" --source "$pkg\production-rules" --isolated-data-dir $data
```

`ruleReadiness.valid:true` 且 `rulePack.issue:null` 才可继续。当前公共规则 ID 为 `author-production-r3-2026-12-15@2026-12-15.r3`。若检测到旧官方规则目录，界面显示“检测到旧版官方规则包”；作者确认后才先备份旧 `rules/` 再升级，故事规则基线随之更新，人物关系、事实、状态、记忆与绑定不变。非官方/自定义目录不覆盖。

## 三、使用边界

- 开局由原生输入框承载完整综合 Prompt；五个结构化分区是可选的专业补充。原生输入框中的图片/文件保持宿主附件归属；结构化设定中的图片直接在对应分区的输入区域拖入，由“开始推演”随设定发送。五分区已有图片的预览、说明、移除与分区归属保留，不再显示常驻“添加图片”按钮。
- 若结构化设定已保存图片而作者此时直接发送原生消息，界面会阻止发送并提示：点击“开始推演”发送已保存设定，或移除设定中的图片后再直接发送。旧版宿主下不额外实现“结构化图片 + 原生文本”的复杂附件桥接，避免静默丢失作者资料。
- 公共规则未部署或无法确认时，输入栏会显示阻止原因，作者可在“故事设定”中部署或重试；部署完成并通过完整性校验后自动恢复发送。不会跳过规则校验。
- 正常开局不再显示授权资料库、授权并索引、独立搜索或手动添加资料文件控件。“人物与资料”仅填写一个自然语言输入区域，可直接描述人物、角色卡、身体卡、原作资料及读取要求，也可写明工作区内文件路径。本地资料优先使用路径引用，由宿主工作区/文件权限与既有 SEKAI 资料治理边界约束读取；工作区权限不代表自动采用全部本地文件。当前未新增将本地文件拖入后自动转为路径引用的宿主桥接，作者需手动写出路径；资料库、授权目录、索引与历史文件的数据继续保留，不因界面精简而删除。
- 开局声明、剧情需要及作者自然语言中的路径或资料读取要求可触发宿主原生工作区工具及既有资料工具；身份/版本唯一时自动保存并持续装配，角色卡读取会实际取得关联身体卡/补充正文，身体卡按版本持续进入装配。歧义、权限或作者控制权问题才需要手动确认。读取结果标为外部参考，不等于出场、关系或作者事实。
- pure 无固定视角，不默认第一张角色卡；formal 的作者角色和主视角保留。
- Formal / Pure 运行模式仅在故事创建（`story.json` 写入）前选择；创建后即锁定（draft、bound-empty、started 均不可变），已创建故事仅只读展示当前模式。Fork（官方原生 Fork、历史快照继承、copyBranch 与旧 M3-A Fork）、归档、恢复、重启、规则升级与插件升级均继承原模式；既有故事的跨模式 API 请求返回 HTTP 409 且不产生快照或部分写入，同模式请求幂等；不存在通过清除人物绑定、重建记忆或替换规则转换既有故事模式的机制，也不主动迁移或改写既有故事数据。运行模式锁定与初始故事设定锁定相互独立：已创建但尚未开始推演的故事，五个设定分区等原本允许编辑的内容仍可正常编辑。
- 原生 Fork 由宿主发起；SEKAI 依据 Fork 的精确前缀与助手 `messageSeq` 见证定位历史 State/Scene 切点，并在恢复完成后绑定新会话。未认领的原生 Fork 子会话会在会话内显示“此会话是尚未认领的 SEKAI 原生分支”，认领前发送被可见阻止；点“核对并认领此分支”后，证据充分且父故事唯一时自动恢复并绑定，缺少历史快照时要求分别提供并确认 State 与 Scene；缺证据、前缀不符或父故事歧义时 fail-closed 拒绝。父故事最新世界、前置剧情、开局资料、身份和切点后动态人物不会被用作历史替代；未证明的开局资料会标记缺失。
- 标题是展示与索引，不替代作者确认的事实。
- 事实权威在 SEKAI 的故事账本与作者确认流程；Billion Context 只承担上下文压缩与召回，其摘要不作为权威事实。记忆召回与上下文压缩不承诺物理删除外部存储或无限上下文。
- 自动语义记忆整理为基础后台机制，默认静默运行：宿主已配置模型时，按每 5 轮、5–7 轮批次年龄约 180 秒或空闲约 120 秒的既有弹性调度整理已落账对白，只生成可失效的派生知识，不写事实账本、不驱动人物行动。无需用户开启或逐故事设置；v1.0.2 移除“自动记忆整理”用户开关、设置接口与环境变量入口。历史故事中的语义关闭记录不再阻止运行且不被批量迁移/改写；内部调度配置仅用于测试与故障保护。自动整理会产生额外模型调用与费用，证据不完整时不产生派生知识。
- 插件准入（`<dataDir>/plugin-admission.json`）：默认白名单为 `billion-context`、`dsh-prompt-inject` 两类稳定包名；可用 `allow`/`deny` 自定义，显式 deny 优先；空白名单会剔除全部可稳定归因的第三方包（`dsh-mnemon`、`dsh-prompt-inject`）；`billion-context` 的注入没有稳定归因段名或来源标签，默认授权但无法由 allow/deny 精准剔除——排除需禁用/卸载对应插件，或用策略中的显式 `promptPrefixes`/`toolPrefixes` 匹配，不能只凭空白名单；配置损坏时按最窄集合 fail-closed，并给出诊断。`@local/` 命名空间不会整体豁免（仅 SEKAI 自身确切包名例外）；SEKAI 自身上下文帧（`roleplay-lab/context`、`roleplay-lab/context-retired`）始终放行；`kind: "plugin:<pkg>"` 按其中 `<pkg>` 归属判定；`dsh-prompt-inject` 的 `user:prompt-inject` 已知段落归因到该包，`deny` 或空白名单时会被剔除。工具注册变化（`tools/change`）且在 `tools.resolve` 之前（`agent/created`、`agent/inbox/claimed`）按该 Agent 可见工具视图（`agent.ctx.tools.definitions`）收窄，晚注册的非白名单工具不会留在请求里。准入 pre-step 被提升到 agent 钩子最外层（`internal/dispatch`/`agent/created`/`agent/inbox/claimed`），`next()` 返回后先按准入策略过滤本轮全部注入消息再交给宿主落盘，因此默认策略下 `dsh-mnemon` 等插件追加的消息不会写入本轮请求、也不会触发不可变请求错误；冻结后的出站校验只做受控拒绝，不静默放行。作者若确需允许某插件注入，应在 `plugin-admission.json` 的 `allow` 中显式加入其稳定包名并自行评估内容。无法按包名归因（无 source/裸 kind）的全局 hook、全局 fetch 与模型流拦截不在本机制可拦截范围内，本插件不宣称进程级隔离能力。以上门控只作用于 `roleplay-lab` 预设会话；普通非 SEKAI 会话（standard 等）完全不进入准入、资料工具、开局与绑定路径，mnemon 等插件的注入与工具保持原样。

## 四、原生会话生命周期、归档与删除

日常的会话管理与故事生命周期由 DSH 原生会话系统承担：新建、切换、原生 Fork、归档、恢复、Rewind 等原生操作保持可用，本插件不复制独立的故事列表、归档、恢复或分支管理界面。

- **原生 Fork**：按宿主 Fork 点与历史证据恢复 SEKAI 状态；见“使用边界”。
- **归档与恢复**：由 DSH 原生会话操作触发；SEKAI 随原生会话归档/恢复保持故事数据与绑定一致。归档保留所有故事、聊天和外部记忆，可从宿主原生入口恢复。
- **Rewind**：按原生回退点与历史证据校准故事状态，不使用父故事最新状态冒充历史切点。
- **仅删 SEKAI 数据（“清理 SEKAI 数据”）**：在设置页“故事世界 → 打开数据维护”中执行；先封存再只删除 SEKAI 自己的故事文件、账本、快照与绑定记录，保留原生会话、聊天记录与全部外置原始资料（Memory、Billion Context、授权目录、原始角色卡、图片等）。
- **删除故事及原生对话**：仅通过宿主公开的 `workspaceRegistry.deleteSession` 适配器删除作者明确选择的原生会话，并逐项核验；不直接删除宿主原生会话数据文件，不依赖 `dsh-archive-manager` 等第三方删除插件。DeepSeek Harness 0.2.2-rc.5 核心不提供该公开能力时，此任务保持 fail-closed 阻断（不删除任何内容，可改用“清理 SEKAI 数据”），并保留任务供重试。在独立 Sandbox 中单独安装具备该能力的第三方适配器时，可验证兼容路径、成功删除、对账与重试；该能力属于适配器，不属于 rc.5 原生能力。部分失败会保留原任务供重试，已核验资源不重复删除；删除成功必须由生产级身份与资源核验确认，不能只凭目录不存在推断。

## 五、升级与回退

从 1.0.3 升级到 1.1.0（继续使用 DSH 0.3.0-rc.4 的历史路径；当前 0.4.0-rc.1 请直接按 v1.1.1 安装/升级）：

1. 退出 DSH，备份 `$DSH_HOME`（至少含 `$DSH_HOME/roleplay-lab` 整个数据目录）。
2. 通过插件管理器安装 `local-dsh-sekai-simulator-1.1.0.tgz`（或按你的流程先移除旧插件再安装）；确认界面显示版本 1.1.0 并刷新客户端。
3. 本插件数据目录仍为 `$DSH_HOME/roleplay-lab`，生产规则包仍为 `author-production-r3-2026-12-15@2026-12-15.r3`；世界附录 `production-world/` 随插件提供并独立校验，不写入作者 `rules/` 目录，也不需要用户手工编辑规则。v1.1.0 不批量迁移、重写或删除旧故事、人物卡、账本、记忆、绑定与规则；旧故事保留原 Formal/Pure 模式，历史 `semantic.enabled=false` 等关闭记录仍不阻止自动整理且不被批量修改。升级前保留完整备份；自定义规则/旧 Profile 组合请先在隔离 Profile 中验证。

从 1.1.0 升级到 1.1.1（宿主需为 DSH 0.4.0-rc.1）：

1. 退出 DSH，备份 `$DSH_HOME`（至少含 `$DSH_HOME/roleplay-lab` 整个数据目录）与当前 Profile 快照（至少含 `package.json`、`cordis.patch.yml` 与已安装插件清单）。
2. 通过插件管理器或 `dsh plugin --profile <your-profile> add ".\local-dsh-sekai-simulator-1.1.1.tgz"` 安装 v1.1.1；确认界面显示版本 1.1.1、插件已启用且无 `engines.dsh` 不匹配错误（本包精确要求 `0.4.0-rc.1`），再刷新客户端。
3. 数据目录仍为 `$DSH_HOME/roleplay-lab`，生产规则包仍为 `author-production-r3-2026-12-15@2026-12-15.r3`，世界附录 `production-world/` 随包独立校验且不写入作者 `rules/`。v1.1.1 不批量迁移、重写或删除旧故事、人物卡、账本、记忆、绑定与规则；旧故事保留原 Formal/Pure 模式。
4. 回退：退出 DSH，按备份恢复 Profile 与已安装的 v1.1.0 包（同时将宿主退回 DSH 0.3.0-rc.4），或只回退插件而不改主机时保持宿主 0.4.0-rc.1 会因 `engines.dsh` 不匹配禁用旧包。故事数据未被 v1.1.1 改写，回退无需数据迁移；不得用旧宿主加载新宿主写出的其他宿主级数据。

从 1.0.2 升级到 1.0.3 的历史维护说明：需先将宿主升级到 DSH 0.3.0-rc.4，再用 `local-dsh-sekai-simulator-1.0.3.tgz`；该包不迁移旧故事数据、不改变 R3 规则。v1.0.2、v1.0.1 的 Tag、Release 与资产保持冻结。

从 Beta 4 或 Beta 2 升级到 1.0.1（历史说明，仅适用于旧宿主对应历史包）：

1. 停止推演并退出 DSH，备份完整数据目录。
2. 在插件管理器移除旧版本，再安装对应历史包。故事数据、人物卡、事实账本、记忆与绑定保持兼容；升级不会自动删除历史数据。v1.0.3 只支持 DSH 0.3.0-rc.4，不能安装到旧宿主；旧宿主继续使用 v1.0.2 等历史包并保持冻结。

回退：

1. 停止隔离 Profile 中的推演，退出 DSH，备份完整数据目录。
2. 如需回到历史包，先停止宿主并保留当前数据快照，再按该历史包的 Release/本指南操作；不要用旧包覆盖未备份的新版数据：

```powershell
dsh plugin --profile <isolated-test-profile> remove @local/dsh-sekai-simulator
dsh plugin --profile <isolated-test-profile> add ".\local-dsh-sekai-simulator-1.0.1-beta.2.tgz"
```

3. 旧官方规则备份位于 `dataDir/rule-backups/<时间>-<旧ID>-<随机>/rules`；如需回退，先停止宿主并将现有 `rules` 重命名备份，再把旧备份复制回 `rules`，并把 Profile 的 `ruleIntegrity` 显式改为可识别该旧包的策略（`production-r3` 之前可用的 `production-r2`、`production-beta1` 或 `production` 中与实际旧包匹配者；当前包使用 `production-r3`）。新安装包不默认携带旧版规则原稿。
4. 1.0.1 的开局结构化字段、原生标题同步、绑定与故事数据需单独保留；旧版宿主/插件可能无法读取新字段。不得把隔离故事目录覆盖到生产数据。

## 六、验证边界

- **v1.1.1 兼容维护验证**：在 DSH 0.4.0-rc.1 对应依赖（Node 24.22.3、`@deepseek-ai/cordis` 4.3.0、`@deepseek-ai/dsh-*` 0.4.0-rc.1）下全量自动化实际为 **1192 项 / 24 套件、1190 通过 / 0 失败 / 2 显式跳过**（与 v1.1.0 基线一致，未新增 skip、未放宽断言）。隔离 `DSH_HOME` 的 DSH 0.4.0-rc.1 真实 web 宿主完成安装、插件/预设加载、规则部署、原生模型目录读取、五区设定保存、建故事与 **2 轮**真实主模型回合（DeepSeek V4.1 Flash 1214 High），并打开故事面板与故事记忆记录。另在隔离宿主中与 Prompt Inject 1.1.10 同时启用并完成 1 轮 Formal 真实主模型回合：Prompt Inject 的 `user:prompt-inject`（order 50）进入 system prompt，模型回复回显验证标记，SEKAI 规则完整性核验通过并提交账本 1 回合（隔离环境，未修改生产 Profile 或既有故事）。v1.1.1 未重跑 v1.1.0 的 21 轮真实模型样本与对照实验；2 轮真实推演与 1 轮共存推演仅证明 0.4.0-rc.1 兼容链路与原故事机制可用；未验证 macOS/Linux、其他宿主版本或其他供应商/模型。
- **v1.1.0 自动化回归**：在 DSH 0.3.0-rc.4 对应依赖（Node 24.22.3、`@deepseek-ai/cordis` 4.2.1、`@deepseek-ai/dsh-*` 0.3.0-rc.4）下，使用仓库文档环境变量运行最终提交全量测试，实际为 **1192 项 / 24 套件、1190 通过 / 0 失败 / 2 显式跳过**。两项跳过仍为 M8-H 历史 wire 证据缺失与 `R2-FX2` 缺作者本地规则夹具；未新增 skip、未放宽断言、未伪造夹具。完整 TAP、源码提交与构建身份以 Release/CHANGELOG 为准。
- **v1.1.0 真实模型与真实前端**：真实模型（DeepSeek V4.1 Flash）完成 A/B/C 三套原创故事 21 个主回合（Formal 12 轮、Pure 6 轮、Pure 3 轮）和 Round 1 的 12 个对照样本，覆盖有卡人物、明确无卡普通 NPC、World R2、Scene Seed、历史证据、状态/账本连续、长链与截断语义整理恢复。实测工具效率见 CHANGELOG；属有限样本，不是跨模型/全题材 SLA。真实 DSH 桌面完成安装、规则部署、新建故事和两轮聊天；最终包从最终提交重建后重新安装生效，源码与包身份一致，并用最终源码重跑真实模型与自动化。真实桌面两轮交互发生在 Round 1 候选，Round 2 修复不改 `client.js`；不把它表述为同一最终包再次进行长时桌面回归。
- 真实宿主与真实模型（Stage 5 最终候选包，927,620 字节 / 77 文件）：在独立 Sandbox Profile 与全新 `DSH_HOME` 中完成全新安装、首次启动规则缺失提示与显式部署、首回合真实模型回复、故事标题与手动重命名、未认领原生 Fork 的可见阻止→核对认领→再次发送、归档/恢复、重启后绑定与标题一致、“删除故事及原生对话”在 rc.5 缺少公开删除能力时的 fail-closed、规则 manifest 损坏时发送被可见拒绝并保持账本不变；Formal 真实模型回合（mnemon lifecycle 默认开启、插件准入默认配置）、Pure 真实模型回合、图片真实模型回合（原生图片内容块，模型识别主要视觉特征；表盘时间“约 6:40”为模型估计，不宣称像素级还原）以及 Billion Context 0.1.219 压缩续写复验；历史证据包含《留影斋的底片》Formal 6 轮真实模型创作（含一次模型自主 `character_consider`）。普通非 SEKAI 会话在真实宿主中不受本插件门控影响（48 个工具、含 17 个 mnemon 工具保持原样）；SEKAI 首轮仅暴露 4 个相关工具。
- v1.0.2 历史正式包验证（76 文件）：全量自动化回归 1143 项 / 24 套件（公开工作树 1141 通过 / 0 失败 / 2 显式跳过）；`check-package --tarball`、`verify-release`、公开干净克隆全量测试与隔离安装/启动冒烟在最终树/正式包上执行。v1.0.2 针对性隔离宿主验证（故事信息无用户语义开关、历史关闭记录不阻止自动语义整理、Pure 创建前选择/创建后只读、bound-empty 编辑、开始推演、官方 Fork 继承与认领）在同源码候选包上完成，最终包仅再更新文档/发行记录后重建；并发锁回归由自动化测试覆盖。v1.0.2 正式包未重复运行全部 Stage 5 真实模型/图片/BC 长链路或大规模真实模型样本；相关历史证据来自 Stage 5 候选包、v1.0.1 期间的语义修正候选与模式修正候选，不能表述为同一个包的复验。
- v1.0.3 发行包验证（76 文件，面向 DSH 0.3.0-rc.4 / Windows）：`check-package --tarball`、`verify-release`、隔离 `DSH_HOME` 下 `dsh plugin --profile web add` 真实安装 v1.0.3 tgz 与加载/启动结果见 CHANGELOG「v1.0.3 — DSH 0.3.0-rc.4 最小兼容维护」与 Release 正文。运行源码仅做 rc.4 宿主接口的最小适配（工具注册/发现与首轮安装顺序、规则 section 边沿 trim、客户端 inject 完整包名），不改推演规则；在 rc.4 依赖下全量公开树测试实际为 1147 项 / 24 套件、1145 通过 / 0 失败 / 2 跳过（详见 CHANGELOG）；未在 rc.4 上重跑真实模型/图片/BC 全链路，旧 0.2.2 Profile 跨宿主迁移未验证。
- Stage 2 核对中未接入产品链路的机制（动态状态/目标自动写入、通信渠道与回执、后台状态维护、后台 Worker、后台自主剧情等）未启用；真实模型覆盖为有限场景样本，不构成对所有模型、供应商、创作主题或视觉模型的普遍保证；离线/脚本化验证只证明宿主与插件工程链。
- 真实模型验证限于当前作者账户的 DeepSeek V4.1 Flash 1214；未验证 macOS/Linux、其他 DSH 版本、进程级隔离或无限上下文，未进行破坏性故障注入。真实桌面验证在作者授权的本机安装与专属测试故事中进行，并使用隔离 `DSH_HOME`/独立宿主端口做真实模型回归；没有把作者既有故事作为风险实验。正式安装包是干净白名单，不含研究档案、测试夹具、日志、缓存、个人配置或凭据；内部报告与真实推演证据保留在开发工作区，不随包分发。完整演进、根因、验收数字与限制见仓库 `CHANGELOG.md` 与 GitHub Release v1.1.0。
