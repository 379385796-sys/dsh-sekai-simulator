# SEKAI Simulator 1.0.1：安装、升级、回退与删除边界

> 状态：**v1.0.1 Stable 正式发行**（公开资产见 [GitHub Release v1.0.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1)；未上传 DSH Market）。
> 宿主：DeepSeek Harness Desktop `0.2.2-rc.5` / Windows；不进入 DSH 0.2.3 / 0.3.0。
> 上一公开版本为 [v1.0.1-beta.2](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.2)。

## 一、安装

1. 先退出 DSH，备份目标隔离 Profile 的整个 `roleplay-lab` 数据目录。不要操作生产 `desktop` Profile。
2. 取得 `local-dsh-sekai-simulator-1.0.1.tgz`、`SHA256SUMS.txt` 与 `release-lock-1.0.1.json`。
3. 校验包：

```powershell
$expected = (Get-Content .\SHA256SUMS.txt).Split()[0].Trim()
$actual = (Get-FileHash .\local-dsh-sekai-simulator-1.0.1.tgz -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 mismatch" }
```

4. 在隔离 Profile 的插件管理器选择“从本地文件安装”；CLI 可用时：

```powershell
dsh plugin --profile <isolated-test-profile> add ".\local-dsh-sekai-simulator-1.0.1.tgz"
```

5. 打开宿主**新会话**，通过原生 Agent 选择器选择 `DSH Sekai Simulator`。界面保留原生新会话布局，只增加 SEKAI 标识、Formal/Pure 切换与“故事设定”入口；左侧没有独立“开启旅程”入口。会话的新建、切换、Fork、归档、恢复与 Rewind 等均由 DSH 原生会话系统提供；本插件不提供独立的故事列表、归档、恢复或分支管理界面，也不依赖 `dsh-archive-manager` 等第三方会话管理插件。Provider 与凭据由用户另行配置，本包不包含任何凭据、Token 或私人路径。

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
- 原生 Fork 由宿主发起；SEKAI 依据 Fork 的精确前缀与助手 `messageSeq` 见证定位历史 State/Scene 切点，并在恢复完成后绑定新会话。未认领的原生 Fork 子会话会在会话内显示“此会话是尚未认领的 SEKAI 原生分支”，认领前发送被可见阻止；点“核对并认领此分支”后，证据充分且父故事唯一时自动恢复并绑定，缺少历史快照时要求分别提供并确认 State 与 Scene；缺证据、前缀不符或父故事歧义时 fail-closed 拒绝。父故事最新世界、前置剧情、开局资料、身份和切点后动态人物不会被用作历史替代；未证明的开局资料会标记缺失。
- 标题是展示与索引，不替代作者确认的事实。
- 事实权威在 SEKAI 的故事账本与作者确认流程；Billion Context 只承担上下文压缩与召回，其摘要不作为权威事实。记忆召回与上下文压缩不承诺物理删除外部存储或无限上下文。
- 插件准入（`<dataDir>/plugin-admission.json`）：默认白名单为 `billion-context`、`dsh-prompt-inject`、`dsh-ai-exporter` 三类稳定包名；可用 `allow`/`deny` 自定义，显式 deny 优先；空白名单会剔除全部可稳定归因的第三方包（`dsh-mnemon`、`dsh-prompt-inject`）；`billion-context`、`dsh-ai-exporter` 的注入没有稳定归因段名或来源标签，默认授权但无法由 allow/deny 精准剔除——排除需禁用/卸载对应插件，或用策略中的显式 `promptPrefixes`/`toolPrefixes` 匹配，不能只凭空白名单；配置损坏时按最窄集合 fail-closed，并给出诊断。`@local/` 命名空间不会整体豁免（仅 SEKAI 自身确切包名例外）；SEKAI 自身上下文帧（`roleplay-lab/context`、`roleplay-lab/context-retired`）始终放行；`kind: "plugin:<pkg>"` 按其中 `<pkg>` 归属判定；`dsh-prompt-inject` 的 `user:prompt-inject` 已知段落归因到该包，`deny` 或空白名单时会被剔除。工具注册变化（`tools/change`）且在 `tools.resolve` 之前（`agent/created`、`agent/inbox/claimed`）按该 Agent 可见工具视图（`agent.ctx.tools.definitions`）收窄，晚注册的非白名单工具不会留在请求里。准入 pre-step 被提升到 agent 钩子最外层（`internal/dispatch`/`agent/created`/`agent/inbox/claimed`），`next()` 返回后先按准入策略过滤本轮全部注入消息再交给宿主落盘，因此默认策略下 `dsh-mnemon` 等插件追加的消息不会写入本轮请求、也不会触发不可变请求错误；冻结后的出站校验只做受控拒绝，不静默放行。作者若确需允许某插件注入，应在 `plugin-admission.json` 的 `allow` 中显式加入其稳定包名并自行评估内容。无法按包名归因（无 source/裸 kind）的全局 hook、全局 fetch 与模型流拦截不在本机制可拦截范围内，本插件不宣称进程级隔离能力。以上门控只作用于 `roleplay-lab` 预设会话；普通非 SEKAI 会话（standard 等）完全不进入准入、资料工具、开局与绑定路径，mnemon 等插件的注入与工具保持原样。

## 四、原生会话生命周期、归档与删除

日常的会话管理与故事生命周期由 DSH 原生会话系统承担：新建、切换、原生 Fork、归档、恢复、Rewind 等原生操作保持可用，本插件不复制独立的故事列表、归档、恢复或分支管理界面。

- **原生 Fork**：按宿主 Fork 点与历史证据恢复 SEKAI 状态；见“使用边界”。
- **归档与恢复**：由 DSH 原生会话操作触发；SEKAI 随原生会话归档/恢复保持故事数据与绑定一致。归档保留所有故事、聊天和外部记忆，可从宿主原生入口恢复。
- **Rewind**：按原生回退点与历史证据校准故事状态，不使用父故事最新状态冒充历史切点。
- **仅删 SEKAI 数据（“清理 SEKAI 数据”）**：在设置页“故事世界 → 打开数据维护”中执行；先封存再只删除 SEKAI 自己的故事文件、账本、快照与绑定记录，保留原生会话、聊天记录与全部外置原始资料（Memory、Billion Context、授权目录、原始角色卡、图片等）。
- **删除故事及原生对话**：仅通过宿主公开的 `workspaceRegistry.deleteSession` 适配器删除作者明确选择的原生会话，并逐项核验；不直接删除宿主原生会话数据文件，不依赖 `dsh-archive-manager` 等第三方删除插件。DeepSeek Harness 0.2.2-rc.5 核心不提供该公开能力时，此任务保持 fail-closed 阻断（不删除任何内容，可改用“清理 SEKAI 数据”），并保留任务供重试。在独立 Sandbox 中单独安装具备该能力的第三方适配器时，可验证兼容路径、成功删除、对账与重试；该能力属于适配器，不属于 rc.5 原生能力。部分失败会保留原任务供重试，已核验资源不重复删除；删除成功必须由生产级身份与资源核验确认，不能只凭目录不存在推断。

## 五、升级与回退

从 Beta 4 或 Beta 2 升级到 1.0.1：

1. 停止推演并退出 DSH，备份完整数据目录。
2. 在插件管理器移除旧版本，再安装 `local-dsh-sekai-simulator-1.0.1.tgz`。故事数据、人物卡、事实账本、记忆与绑定保持兼容；新版本不会自动删除历史数据。

回退：

1. 停止隔离 Profile 中的推演，退出 DSH，备份完整数据目录。
2. 在插件管理器移除 1.0.1，安装上一公开版本或候选包（对应包文件名中的版本）：

```powershell
dsh plugin --profile <isolated-test-profile> remove @local/dsh-sekai-simulator
dsh plugin --profile <isolated-test-profile> add ".\local-dsh-sekai-simulator-1.0.1-beta.2.tgz"
```

3. 旧官方规则备份位于 `dataDir/rule-backups/<时间>-<旧ID>-<随机>/rules`；如需回退，先停止宿主并将现有 `rules` 重命名备份，再把旧备份复制回 `rules`，并把 Profile 的 `ruleIntegrity` 显式改为可识别该旧包的策略（`production-r3` 之前可用的 `production-r2`、`production-beta1` 或 `production` 中与实际旧包匹配者；当前包使用 `production-r3`）。新安装包不默认携带旧版规则原稿。
4. 1.0.1 的开局结构化字段、原生标题同步、绑定与故事数据需单独保留；旧版宿主/插件可能无法读取新字段。不得把隔离故事目录覆盖到生产数据。

## 六、验证边界

- 自动化回归：在 Node 24 与本地 rc.5 测试依赖下执行 `source/test/*.test.mjs`（测试环境变量见开发仓库 `AGENTS.md`）；最终轮 1130 项测试、24 个套件，1129 通过、0 失败、1 显式跳过（`scene-presentation.test.mjs` 的 M8-H 历史 wire 逐字锚点，因 9/9 份历史 wire 原始证据缺失且不可恢复而保留 skip；缺失夹具未伪造；替代夹具与等效验证保留在开发仓库证据中）。
- 真实宿主：在独立 Sandbox Profile 与全新 `DSH_HOME` 中以最终安装包完成全新安装、首次启动规则缺失提示与显式部署、首回合真实模型回复、故事标题与手动重命名、未认领原生 Fork 的可见阻止→核对认领→再次发送、归档/恢复、重启后绑定与标题一致、“删除故事及原生对话”在 rc.5 缺少公开删除能力时的 fail-closed、规则 manifest 损坏时发送被可见拒绝并保持账本不变。普通非 SEKAI 会话在真实宿主中不受本插件门控影响（48 个工具、含 17 个 mnemon 工具保持原样）；SEKAI 首轮仅暴露 4 个相关工具。
- 真实模型：最终包在干净 Sandbox 中完成 Formal 真实模型回合（mnemon lifecycle 默认开启、插件准入默认配置）、Pure 真实模型回合、图片真实模型回合（原生图片内容块，模型描述与图片像素一致）以及 Billion Context 0.1.219 压缩续写复验；历史证据包含《留影斋的底片》Formal 6 轮真实模型创作（含一次模型自主 `character_consider`）。真实模型覆盖为有限场景样本，不构成对所有模型、所有创作主题或所有视觉模型的普遍保证；离线/脚本化验证只证明宿主与插件工程链。
- 真实验证限于隔离 Sandbox、合成数据与正式发行包；未在生产 Profile 安装或修改，未执行 DSH Market 上传或宿主升级；正式环境由作者自行验收。完整演进、根因、验收数字与限制见仓库 `CHANGELOG.md` 与 GitHub Release v1.0.1；内部报告与证据不随发行包分发。
