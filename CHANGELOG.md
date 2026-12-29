# CHANGELOG

本文件是 **SEKAI Simulator 1.1.3**（Memory Optimization & Technical Refinement，正式发行）与 1.1.2、1.1.1、1.1.0 的完整演进记录（含 v1.0.3、v1.0.2 与更早的 Stage 1–6 历史），面向维护者与后续 Agent。目标不是罗列测试流水账或原始 Debug 日志，而是让读者快速理解：

- 每个阶段交付了什么功能与机制；
- 每个重要 Bug 的症状、根因与修复方式；
- 做过哪些架构迁移、为什么迁移；
- 哪些设计已经废弃、替代方案是什么（**不要重新引入**）；
- 兼容性与旧数据处理方式；
- 重要设计决策、机制边界、最终验收结果与已知限制。

> 阅读顺序建议：先看「快速索引」与「重要设计决策与机制边界」，再按 Stage 查阅。
> 当前状态：**v1.1.3 — Memory Optimization & Technical Refinement（正式发行）**，已通过 [GitHub Release v1.1.3](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.3) 发布，tag `v1.1.3`；冻结源码 `617952a578a96dfb364e43c4d655a023df2112e5`，最终 TGZ `local-dsh-sekai-simulator-1.1.3.tgz`（1,132,282 B，SHA-256 `161b47ee2896df51cc6b1ef95caecaac1d4457a47701f490dc799ed764eb123e`）。发行四件套为 TGZ、`SHA256SUMS.txt`、`release-lock-1.1.3.json` 与 `SOURCE_CORRESPONDENCE-1.1.3.json`，同步归档在本仓库 `release/`，并以 GitHub Release v1.1.3 附件为准；包内不写自身 TGZ 哈希。上一正式版 [v1.1.2](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.2) 及更早的 v1.1.1、v1.0.3、v1.0.2、v1.0.1、v1.0.1-beta.2 与 v1.1.0 的 Tag、Release 与资产全部冻结。v1.1.3 基于已公开正式发行的 v1.1.2，仅声明并验证 DeepSeek Harness Desktop **0.4.0-rc.1 / Windows**；保留 R3 生产规则、World v0.5-R2 世界附录、Formal/Pure 运行模式锁定、作者权限与 Stage 2 接入边界，完成记忆与认知权限、后台语义整理调度、知识缓存、Fork 恢复、界面可访问性与发行工程的技术收口。
> 生产规则包：`author-production-r3-2026-12-15@2026-12-15.r3`。
> 最终验证（v1.1.0）：**1192 项测试 / 24 套件**（1190 通过、0 失败、2 显式跳过——M8-H 历史 wire 证据缺失与 `R2-FX2` 缺作者本地规则夹具；未新增 skip、未放宽断言）。真实模型覆盖 3 个原创故事、Formal 与 Pure 共 21 轮（12 / 6 / 3）及 Round 1 的 12 个对照样本；真实 DSH 桌面完成安装、规则部署、新建故事和两轮聊天。正式 TGZ 为 80 个普通文件的白名单包；字节数、SHA-256 与发布锁以 GitHub Release v1.1.0 和随附 `SHA256SUMS.txt`、`release-lock-1.1.0.json` 为准（包内不写自身哈希）。v1.0.1、v1.0.2、v1.0.3 的 Tag、Release 与资产保持冻结；其历史验收记录与适用范围不与 v1.1.0 混用。
> 最终验证（v1.1.1）：在 DSH 0.4.0-rc.1 对应依赖（`@deepseek-ai/cordis` 4.3.0，dsh-* 0.4.0-rc.1，Node 24.22.3）下实际收集 **1192 项测试 / 24 套件**（1190 通过、0 失败、2 显式跳过，与 v1.1.0 基线一致；未新增 skip、未放宽断言）。隔离 `DSH_HOME` 的 DSH 0.4.0-rc.1 真实 web 宿主完成插件安装、预设加载、生产规则部署、原生模型目录读取、五区故事设定保存、建故事与 **2 轮**真实主模型回合（DeepSeek V4.1 Flash 1214 High），并打开故事面板与故事记忆记录；另在隔离宿主中与 Prompt Inject 1.1.10 同时启用并完成 1 轮 Formal 真实主模型回合（Prompt Inject 的 `user:prompt-inject` 模板经 order 50 进入 system prompt，模型回复回显验证标记，SEKAI 规则完整性核验通过并提交账本 1 回合）；v1.1.1 未重跑 v1.1.0 的 21 轮真实模型样本。
> 最终验证（v1.1.2，正式发行）：在 DSH 0.4.0-rc.1 对应依赖、Node 24.22.3 下实际收集 **1224 项测试 / 24 套件**（1222 通过、0 失败、2 显式跳过；新增 R-1、外层引号/缺省下标、同句/受族长句/末主语换人说话人归属、动作冒号与跨段引介、双说话人冲突、听者非说话人、转述拒绝、损坏 pass 覆盖/水位、失败恢复与发行前复核第8轮的连接词后主语/上一引语标签不回灌/当前段未具名发言主体回归，未放宽断言）。隔离 `DSH_HOME` + 隔离 Profile 中完成 v1.1.1 / v1.1.2 各 6 回合 Formal 真实主模型对照与独立盲评；修复带外层引号、缺省下标的语义门禁误拒后，另以全新隔离故事重跑 6 回合并完成真实语义整理，8/8 候选接受；隔离真实宿主中完成设置页、数据维护两段确认及合成故事清理验证（浅色 / 深色 / 窄窗口）。发行前预审另完成一组 10 回合真实对照，记录了语义整理失败、speaker 归属错误与质量风险；最终 F1（10 回合、3 次语义 pass、存储 56 条 perception / 40 个唯一引语，逐条核对未发现硬 speaker 归属错误，自动与手动 pass 覆盖全部 10 回合；发行前复核第6轮发现旧的预审批次门禁曾误拒 2 条正确候选，未入库）与 P1（8 回合、2 次语义 pass 因 `max-tokens` 无结果，1 次成功 accepted 19 条、归属正确，但旧门禁曾误拒 1 条正确候选未入库；仅覆盖 T4–T8、T1–T3 无有效语义覆盖；最终故事仍有“多的两万”账目错误），并完成多轮独立审阅；其后按独立审阅继续修复跨段未具名主体、多引语边界、声音线索、换主语句法，再按发行前复核第7轮修复受话对象为无名者/多人误拒、逗号后置归属串到下一引语、受话例外加第三具名主语与代词后置归属边界，最终字节由全量自动化和合成回归覆盖（发行前复核第12轮的 P1-A 代词宾语中间动作主语、P1-B 已列时间短语修复后，语义 26 项、全量 1224/1222；未再消耗真实模型复跑），详见 v1.1.2 节。两版最终故事仍有显式指令漏项（F1 的 T2 电话内容、T6 工人来电/出门过程、T3 提前透露；P1 的 T2 姜汤、T5 失言台词），质量不能据此宣称等同或优于基线。样本有限，质量与效率结论仅限受测条件。
> 安装、升级、回退与删除边界见 [docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md)。
>
> **修订说明：** 2026-12-19：首次发布后在线文档勘误（未改资产）→ 默认语义修正与 v1.0.1 发行替换 → 运行模式不可变性修正（v1.0.1 发布的候选修正）→ **v1.0.2 最终机制接入与正式发行**（Stage 2 实际接入核对、自动语义整理无用户开关默认运行、并发锁收口、独立 v1.0.2 发行；v1.0.1 的 Tag、Release 与资产保持冻结）→ **v1.0.3 面向 DSH 0.3.0-rc.4 的最小兼容维护**（宿主声明与发行元数据对齐，并做 rc.4 工具注册/发现接口、首轮工具注册顺序、规则 section 比较与客户端 inject 包名的最小运行源码适配；推演规则、机制与数据不变）→ **v1.1.0 — World Simulation 正式发行**（独立世界规则、人物—世界统一因果、Scene Seed 与带可见性治理的历史叙事证据；真实宿主语义整理、状态来源与 Fork 恢复修复；普通 NPC 检索效率改善）→ **v1.1.1 — DSH 0.4.0-rc.1 兼容维护（正式发行）**（宿主/依赖声明与 0.4.0 原生接口最小适配；生产规则、世界附录、故事数据与推演机制不变；通过 GitHub Release v1.1.1 正式发行，未更新历史 Tag/Release/资产）→ **v1.1.2 — Simulation Optimization（正式发行）**（CUA 说明段按需收敛、正文一致帧复用、语义整理低推理且有界回退、带外层引号/缺省下标的语义门禁修复；修复恢复守卫 R-1；修复并完善设置/数据维护界面；发行前预审修复 speaker/归属/听者门禁、恢复未决与水位、自动覆盖与跨段引介，并同步最终文档）。各历史节中“默认关闭”“可逐故事关闭”“运行中切换模式”“候选待发行”等均为相应时点的历史记录；**当前行为以 v1.1.2 节、产品文档与各机制边界为准**。

## v1.1.3 — Memory Optimization & Technical Refinement（正式发行）

> 状态：**已正式发行（2026-12-30）**。冻结源码 `617952a578a96dfb364e43c4d655a023df2112e5`，最终包 `local-dsh-sekai-simulator-1.1.3.tgz`（1,132,282 B / SHA-256 `161b47ee2896df51cc6b1ef95caecaac1d4457a47701f490dc799ed764eb123e`），已通过 [GitHub Release v1.1.3](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.3) 发行；v1.1.2 及更早 Tag、Release 与资产保持冻结。本版本基于 v1.1.2 正式源码与 `6b0c955` 基线；宿主仍为 DeepSeek Harness Desktop `0.4.0-rc.1` / Windows，生产规则 `author-production-r3-2026-12-15@2026-12-15.r3`、World v0.5-R2 世界附录、Formal / Pure 运行模式不可变、作者主权与 Stage 2 接入边界不变。本节变更与验证依据 2026-12-29/30 的审计、冻结工作树、release6 发行构建及 Final Check 实测整理，覆盖限制已在「已知边界」如实披露。

### 变更

- **授权契约（A01）：** 新增纯函数模块 `source/semantic/authority.js`（`authorityContract` / `proofBasis` / `permissionAuthority` / `attributionBasis` 等有限值域与证据映射）；生成端 `semantic/gate.js` 写入契约字段，消费端 `store.js` 以 `assessHeardAuthority` 逐条裁决，未知值、伪造来源、弱证据、接收不符与旧批次一律 fail-closed；`KNOWLEDGE_DERIVATION_VERSION` 由 7 升至 8（旧派生缓存按版本重建，不批量改写历史记录）。`source/test/phase04-authority.test.mjs` 新增 11 项，A01 相关 4 套件 33/33 通过（详见 `audit/A01_AUTHORITY.md`）。
- **语义证据范围与听闻归属（A02、B01、B04）：** `dialogue.js` 提供共享的 `utterance-scope/1` 证据范围契约，`gate.js` / `communication.js` 等接入：当前引语的授权与否决只取当前引语所在句/引语范围，不再由整段 `requestMessage.text`、相邻句、后文事件或后置移动/计划越权决定；同一分句先接收后出现将来/移动标记时按首个标记截断为"前缀可用 + 后缀不可用"。修复历史正文坐标（B02）：`communication.js` 经 `resolveEventText` / 原生全文核验后的正文定位，heard 的 `start/end` 与语义 gate 的 `body.slice(start,end)` 使用同一坐标，不跨缺口拼证据。新增引文 occurrence 锚点（B01）：`gate.js` 导出 `quoteOccurrence`，accepted 行写入 `quoteOccurrence`，`store.js` 以 `hearingSourceKey`/`occurrenceOf` 按同一引语的 occurrence 归组，同一发言的整句/子串/重锚 span 不再被当作独立发言，嵌套引语与不同事件相同命题不合并。跨批次 partial/full 聚合（B04）：代表来源取事件时间序中有效的最强接收（不再固定取首到 partial），`sources`/`eventIds` 去重并按事件排序，`memory.js` 的 heard 文档 `seq` 与 `evidenceId` 对齐代表事件；撤回 full 仅保留 partial 历史且不放大 `currentAccess`，不把无效/旧批次/弱证据/partial/伪造/later-barrier 的听闻变为可解除。`source/test/phase04-b01-b04.test.mjs` 9/9、`phase04-evidence.test.mjs`（A02）12/12 通过（详见 `audit/A02_EVIDENCE.md`、`audit/B01_B04.md`）。B01 内层嵌套引语归属仍为已记录残余风险。
- **听闻位置屏障（P0 回归，P3-01b）：** 状态帧中的“长期离场”等政策文案不再作为听闻位置障碍，位置屏障只来自本轮正文；`dialogue.js` 仅从状态帧取耳罩/听不见/部分听到等听闻条件，不把其中的位置词带入裁决。`source/test/phase03-semantic-regressions.test.mjs` 新增 P3-01b 回归（定向 24/24 通过）。
- **后台语义整理调度（A03）：** `scheduler.js` / `runner.js` / `autopilot.js` / `pass.js` 增加事件级尝试与全排除窗口：批次无可交给模型的候选时仍追加 `status:'excluded'` 审计 pass（`eventIds=[]`、逐事件 `excluded` 明细与指纹），不推进覆盖、不占模型 batch；同指纹达到上限后为 `deferred-unverifiable`，指纹（原文/证据）变化时计数重置回 pending；`autopilot` 全排除为软结果，链式重试受每事件指纹上限约束，坏项 deferred 后让出窗口；自适应预算以 frontier + digest 解锁，预算耗尽保持终态，手动整理先偿还正常欠账。旧队列仅在真正缺少 `eventIds` / `failureFrontierSeq` 字段时兼容，不用 `[]`/`null` 冒充全量覆盖。`source/test/phase04-scheduler.test.mjs` 8/8 通过（详见 `audit/A03_SCHEDULER.md`）。
- **知识派生缓存的实际依赖（A04）与长故事装配性能（C01）：** `source/index.js` 新增稳定 JSON 与 payload 摘要、权威依赖快照 `knowledgeSnapshot` 并重写 `knowledgeIsFresh`：每次按权威源现读故事范围、有效人物卡哈希、动态卡/开局资料、别名顺序、账本（含摘要）、语义批次（含 corrupt）、宿主证据、渠道状态等全部依赖并与写入的 `payload.rebuiltFrom.dependencies` 逐字段重算比对；暖路径仍返回同一内存对象且不重写磁盘，校验成本为 O(依赖数据量)。最终候选让单次装配共享同一次已验证的 knowledge snapshot：480 回合暖装配由中间版 126.2 ms（上一版 129.6 ms）降至 **59.4 ms**，但相对 v1.1.2 基线 47.8 ms 仍高 **11.6 ms（1.24×）**，其中 `knowledgeView` 占 39.2 ms（3 次快照摘要/新鲜度校验），是为保证宿主证据、账本、卡等依赖可证明新鲜所付的代价，冻结前不再为此放宽缓存。同一 final 版 `index.js` 下叠加 C01 可见性预计算（`attachSecretVisibility` 与 `evidence-link` 形状复用）后，480 回合冷装配 2006.3→214.9 ms（9.34×）、追加 2016.8→233.3 ms（8.64×）、撤回 1945.4→151.4 ms（12.85×）、语义批次 2198.2→244.1 ms（9.00×）、卡变更 2126.4→251.6 ms（8.45×）；相对 v1.1.2 基线：冷装配 3389.2→214.9 ms（15.77×）、追加 2134.8→233.3 ms（9.15×）、撤回 1962.6→151.4 ms（12.96×）、语义批次 2736.8→244.1 ms（11.21×）、卡变更 3354.8→251.6 ms（13.33×）；微基准 `attachSecretVisibility` 2254→54 ms（约 41.7×）、narrative docs 831→18 ms（约 46.2×），逐字段深度相等。第二层原型 `fast-visibility.mjs` 无实测收益（0.93×/1.13×，噪声内），未合入源码，仅保留差分等价回归（8/8 通过）。测量边界：合成长故事生成器、本机墙钟、机器同时有其他代理并行工作、冷装配仅单样本、无置信区间，无模型/工具/网络调用与真实宿主会话；Fork 只测到空子故事首次装配（9.4–13.9 ms），不代表大型子故事的 Fork 恢复成本（详见 `audit/A04_CACHE.md`、`perf/PERF_REPORT.md`）。`source/test/phase04-knowledge-cache.test.mjs` 6/6 通过。
- **提案与 Fork 恢复的一致性（A05、B05）：** `/native-fork/adopt-official` 不再因 `inspectOfficialFork` 返回 `existing:true` 直接成功，而是先按最新宿主快照重做校验（`status:'restored'`、`existing:true` 且 `storyId/parentStoryId/atSeq` 与发现时一致），再对已有绑定子故事做一致性返回或补写 claim；`/native-fork/claim`（M3-A）对"binding 已写、claim 未落盘"的崩溃残留做同证据对账重试，成功后 claim/registry 已落盘且与 `sessionSendRefusal` 一致，重放参数/父/切点/宿主快照变化仍拒绝；提案 accept 的校验全部在任何写入（`appendEvent`/状态/账本）之前完成，被拒无副作用。`phase04-fork` 等 7 个 Fork 套件 134/134 通过（详见 `audit/B05_FIX.md`、`audit/B05_B10.md`）。
- **界面可访问性（B11）：** `source/client.js` 三项修复——①确认层与故事设定面板焦点：将脏数据确认层样式随 `STORY_NATIVE_CSS` 注入（修复确认层 portal 到 `.sekai-sheet` 旁后遮罩/卡片/按钮样式丢失，F-UI-05），并将 `StorySetupSheet` 的 `inert` 从 `''` 改为 `true` 以符合 React 19 / 浏览器 inert 布尔语义（F-UI-08，背景不可聚焦）；②维护原生 dialog 焦点：打开后首帧及 180ms 时各检查一次，仅在焦点不在该原生 dialog 内（含落到 `body`）时恢复到初始关闭按钮，避免与宿主 settings overlay 关闭后的焦点还原竞争，不抢用户已移入弹窗内的焦点；③维护读取失败：已归档故事读取失败、列表刷新失败与无数据可读时的状态/错误提示使用 `role="alert"`（成功反馈保持 `role="status"`），并提供重试。`phase03-ui-a11y.test.mjs` 不放宽原断言并新增断言，现共 10/10 通过。F-UI-05/F-UI-08 在旧候选真实浏览器中先复现；最终候选 release5 真实浏览器复验通过（a11y-sheet 78/78、b11-surfaces 41/41、narrow390 13/13、768 16/16），详见 Final Check 报告与 `ui/UI-VERIFICATION.md`。
- **发行测试门禁（A06，本版本实现）：** 新增 `scripts/release-test-manifest.json`，固定测试文件清单（当前 143 个）、最低测试总数（当前 1413）与**仅有的两项允许跳过**——`scene-presentation.test.mjs` M8-H 历史 wire 锚点（原始证据缺失）与 `R2-FX2`（本地作者规则夹具不在公开仓库）；`scripts/release-test-gate.ps1` 以 `--test-reporter=tap --test-concurrency=1` 串行运行全量测试，核对 TAP 顶层套件计数、`# pass/# fail/# skipped/# todo/# cancelled` 汇总与 skip/todo 明细：拒绝未授权新增的 skip/todo、拒绝测试文件遗漏或未登记的 `*.test.mjs`、拒绝测试数低于清单最低值；门禁通过后将 TAP 原文与含实际计数/跳过名称/清单 SHA-256 的 `v1.1.3-test-gate.audit.json` 写入 `.release-audit/v1.1.3/`（`build-release.ps1` 另复制为 `v1.1.3.audit.json`；已被 `.gitignore` 忽略，仅开发环境证据，不随包分发）。门禁未通过时 `build-release.ps1` 终止，不进入打包；无跳过门禁的开关。
- **构建、包体校验与对应关系（A06，本版本实现）：** `build-release.ps1` 全量测试先于 `pnpm pack`；当 `-OutDir` 已存在同名 `local-dsh-sekai-simulator-1.1.3.tgz`、`release-lock-1.1.3.json` 或 `SOURCE_CORRESPONDENCE-1.1.3.json` 时直接拒绝覆盖；打包后以 `check-package.mjs --tarball` 实算 TGZ 并校验包体白名单、`registry/rules` 与 `production-world` 清单、`package.json` 身份与版本、依赖实际解析（`zod` 运行时导入与全部 peer 自 `node_modules` 解析及版本一致）、MIT LICENSE 与 `THIRD_PARTY_NOTICES.md` / 捆绑第三方许可证逐字节一致性、隐私路径/凭据/未授权历史故事 ID 扫描（仅放行 CHANGELOG 已公开的 2 个历史故事 ID），并支持 `--audit-out` 写出机器可读包体审计；`verify-release.mjs` 实算 TGZ 字节与 SHA-256、核对 `release-lock` 的 `name`/`build`（`phase06-v1.1.3`）/`host`，并对 `SOURCE_CORRESPONDENCE-1.1.3.json` 重算核对包内每个普通文件与当前工作树（或基线 `6b0c955`）的字节对应关系。`verify-release.mjs` 保留对已冻结 v1.1.2 历史锁（`build=phase06-v1.1.2`、无 `sourceCorrespondence`）的明确兼容读取，不修改历史资产；v1.1.3 锁含 `sourceCorrespondence` 与源码/包内 `package.json` 双哈希。`release/SHA256SUMS.txt` 与 release-lock 由构建实算生成，不沿用旧值。
- **版本与文档：** `package.json` 版本升级为 `1.1.3`（本次未改 `name`、`engines`、`peerDependencies`、导出与入口，未新增运行依赖）；README、`docs/INSTALL.zh-CN.md`、`AGENTS.md`、版本徽章与本 CHANGELOG 标记 **v1.1.3 正式发行**，v1.1.2 正式发行说明、Tag、Release 与历史 `release/` 资产保持冻结不变；v1.1.3 四件套同步归档在 `release/`。
- **Final Check（API 契约与收尾）：** `POST /x-rp-lab/stories/:id/semantic/pass` 现将请求体中的 `provider`/`model` 转发到手动语义整理，并覆盖本次调用的模型目标；两者必须同时提供非空字符串，缺一或类型不符返回 HTTP 400，不再出现“提示可显式提供但路由未转发”的契约不一致。`source/test/m14-rule-integrity.test.mjs` 新增 2 项（HTTP 转发/部分参数拒绝、无已加载会话时显式模型目标），全量测试由 1406 增至 1408 项；随后 Fork 自动认领回归加入，最终全量为 1413 项。
- **Final Check（真实 Fork 自动认领）：** `source/official-fork-automation.js` 的 `session/created` 与 `agent/created` 监听器补 `{ global: true }`，修复 DSH 0.4.0-rc.1 以 carrier scope 过滤后插件子作用域收不到原生 Fork 事件、discover 成功但子会话不自动生成 story/binding 的缺陷。`source/test/fork-restore.test.mjs` 新增 `BETA2-F8b`，以带 carrier filter 语义的 fake ctx 覆盖两个事件；7 个 Fork 套件 134/134 通过。真实宿主自动认领复验见 Final Check 报告。
- **Final Check（Fork 切点身份证明）：** 真实 Fork 复验发现父故事后续 `updateScene` 后，旧 turn 的 `atState.sceneVersion` 会高于当时已生成快照的 `sceneVersion`，导致 `selectSnapshot` 找不到切点快照而转人工确认。`source/fork-restore.js` 增加只读 `proveCurrentStateAsCut`：仅当无快照、证据为 candidate、`atState.inheritDigest` 为 64 位小写 hex、`stateVersion/sceneVersion` 为有限非负整数且与当前 `story.json` 严格相等、`forkInheritDigest(parentDir,currentStory)` 与切点 digest 完全一致时，才以 `current-identity` 把当前父内容作为切点内容；否则仍 `confirmation-required`，不写绑定、claim 或子目录。`phase04-fork.test.mjs` 新增 4 项（stale snapshot 自动 ready、切点后父状态改变仍拒绝、缺 digest 仍拒绝、历史快照路径不变），现 13/13，Fork+snapshot 9 套件 118/118。该修复不改变正常历史快照路径，也不放宽缺证据 fail-closed。

### 验证

- **全量自动化与门禁审计（冻结构建由 `build-release.ps1` 执行）：** `scripts/release-test-gate.ps1` 对 143 个测试文件串行运行（`--test-concurrency=1`），实收集 **1413 项 / 24 套件**：1411 通过、0 失败、0 取消、2 跳过、0 todo；两项跳过与清单完全一致（`M8-H` 历史 wire 锚点、`R2-FX2` 本地作者规则夹具），无未授权 skip/todo；审计写入 `.release-audit/v1.1.3/`（TAP 原文与门禁审计，最低总数 1413，files 143/143，auditFailures 为空）。该轮包含 B11 三项修复后的 `phase03-ui-a11y.test.mjs` 10/10（新增 4 项）、P3-01b 回归、Final Check 新增的 2 项 API 契约测试、`BETA2-F8b` Fork 自动认领回归与 4 项 Fork 切点身份测试。**冻结之后运行时代码、测试与清单未再改动；仅同步正式发行文档并追加发布提交。**
- **发行产物：** release6 全链路（全量测试 → `pnpm pack` → `check-package --tarball --audit-out` → `SOURCE_CORRESPONDENCE-1.1.3.json` → `release-lock-1.1.3.json`/`SHA256SUMS.txt` 实算 → `verify-release`）由 `scripts/build-release.ps1` 输出为 `local-dsh-sekai-simulator-1.1.3.tgz` 及配套文件，并已复制归档到 `release/`；v1.1.2 历史资产未被覆盖。**包内文档不写自身 TGZ 的字节数或 SHA-256**（避免自引用）；实际 TGZ 字节数、SHA-256、条目数与对应关系以 `release/SHA256SUMS.txt`、`release-lock-1.1.3.json` 与 GitHub Release v1.1.3 附件为准。
- **真实模型 / 真实宿主验证（release6 最终候选）：** DeepSeek V4.1 Flash 1214 / OpenCode Go 默认配置下，开篇 + 1 作者回合正常完成，idle 自动语义 `sp-1-2-76d0fb7e` 为 `ran/stop`、5/5 accepted；Hy4 flash 显式 provider/model 手动整理 5/5 accepted；归档/恢复/冷重启、Fork 自动认领、真实浏览器 148/148 与 v1.1.2 往返兼容均在隔离宿主通过。release4 曾出现 4 回合自动语义 4/4 `max-tokens`、accepted 0，为另一候选的失败样本，不计入本版本通过；release5/6 未重跑完整 4 回合矩阵与 Pure。覆盖限制见下。

### 已知边界

- v1.1.2 节的全部机制边界与已知限制继续适用（含 Stage 2 接入边界、Formal / Pure 模式锁定、Fork 证据不足 fail-closed、未验证其他宿主版本/供应商/平台）；本版本未放宽上述任何边界。
- **A04 缓存成本：** 知识视图暖路径每次仍按权威源重读并哈希全部依赖，成本为 O(依赖数据量) 而非旧实现的 O(1) 文件戳；合成 480 回合长故事暖装配实测 59.4 ms，仍比 v1.1.2 的 47.8 ms 高 11.6 ms（1.24×），其中 `knowledgeView` 39.2 ms 为可证明新鲜的校验代价；仅本机墙钟单样本，无置信区间，冻结前不再为追平该差距放宽缓存。
- **DeepSeek 1214 / OpenCode Go 的推理参数与稳定性（Final Check 核实）：** 宿主模型元数据中 `opencode-go` 的 `deepseek-v4.1-flash` 的 `thinkingLevelMap.off=null`；插件按设计请求 `roleplay-semantic` 关闭推理时，宿主预检可返回 `UNSUPPORTED_REASONING_EFFORT`，插件回退默认推理。release4 候选曾观测到默认推理耗尽 6144 输出上限（`incomplete-output:max-tokens`、空正文，有界重试后 abandoned，不提交部分输出）；release5 与 release6 在相同默认配置下未复现：release5 真实 idle 自动整理 `sp-1-3-999a3554` 为 `ran/stop`、4/4 accepted，release6 `sp-1-2-76d0fb7e` 为 `ran/stop`、5/5 accepted。另在非默认的 off 声明实验 `{off:none,low:low,high:high,max:max}` 中，wire 实际发送 `thinking:{"type":"disabled"}` 并省略 `reasoning_effort`（并非 `reasoning_effort:"none"`），自动 pass `ran/stop`、4/5 accepted。故不能把 release4 的 max-tokens 归因于 off 参数，也不宣称该组合永不截断；provider/网关/时序波动仍可能导致语义调用失败，失败时按有界预算终止。此为宿主模型元数据与供应商组合的实际行为，不修改宿主、不绕过 API 契约、不无限增加预算。
- **B01 残余：** 旧 accepted 行缺 `quoteOccurrence` 且原文不可核验（excerpt-only/历史夹具缺失）时退回 exact span，旧式异 span 同引语冲突可能仍无法归组。
- **真实环境验收边界：** release6 在隔离 DSH 0.4.0-rc.1 / Windows 完成开篇 + 1 作者回合、默认自动语义与手动整理、归档/恢复/冷重启、Fork 自动认领、浏览器 148/148 与 v1.1.2 往返兼容；未重跑完整 4 回合矩阵与 Pure，未验证其他宿主版本、其他供应商默认配置或 macOS/Linux，真实模型输出质量与所有场景稳定性不作保证。真实环境不包含未授权安装；发行本体的远程资产、Market 与安装状态另行如实记录。

## v1.1.2 — Simulation Optimization（正式发行）

> 本版本基于 v1.1.1 正式源码，是 **v1.1.2 正式发行版**：宿主仍为 DSH `0.4.0-rc.1` / Windows，生产规则 `author-production-r3-2026-12-15@2026-12-15.r3`、World v0.5-R2 附录、Formal/Pure 运行模式锁定、作者主权、R3/世界统一推演与 Stage 2 接入边界均保持不变；`language-check` 语言硬闸按作者指示保持冻结；未开发自定义输入语义与 Light 模式。已通过 [GitHub Release v1.1.2](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.2) 正式发行，**未改动 v1.1.1 及更早的正式发行资产**。

**背景与实证问题。** 隔离真实宿主实测（DSH 0.4.0-rc.1 提取宿主、隔离 NTFS `DSH_HOME`、真实账号 `deepseek-account` / `deepseek-flash`，profile 含 `billion-context`、`dsh-cost-meter` 等既有 bundles）确认三项浪费，并区分了一项旧假设：
- `roleplay-lab` preset 不挂载 `tool-skill`，CUA 渐进披露 `canDisclose` 恒为 `false`：宿主每轮把完整 CUA 操作手册（`computer-use:dsh-cua` 段 **18,300 chars**）内联进 system prompt。首步 system 总字符 48,407 中 CUA 占 37.8%，整个基线推演模型从未调用 CUA。
- 帧 `revision` 绑定账本摘要、`{story, cards}` 与 `turnsSinceConfirm` 等宽泛输入：实测 Turn 1 step 2 → Turn 2 step 1 正文 **2,426 chars 逐字节相同（`textHash` 相同）**，仅元数据变化就退休旧帧并追加新帧，徒增持久化事件并破坏旧帧位置后的前缀缓存。
- 旧 `.some` 语义失败在当前生产组合下未复现：失败现场原始事件 prompt 连续 3 次真实调用均 `finish=stop`、`usage` 非空。真实 6 回合多角色故事的语义批次在默认推理强度（隐式 `high`）下 4/4 因推理烧满 `maxTokens` 而 `incomplete-output:max-tokens`，`'low'` 也 3/3 截断；改为 `reasoningEffort: 'off'` 后 5/5 `finish=stop` 且输出完整合法 JSON。

**实际改动。**
- **CUA 说明段按需收敛（仅 SEKAI Agent）**：新增纯函数模块 `source/roleplay-platform-hygiene.js`（`filterRoleplayPlatformSections`），在 `source/agent.js` 已有的 SEKAI 门控 `system-prompt/assemble` 分支中仅对 SEKAI Agent 移除 `computer-use:dsh-cua` 段；非 SEKAI Agent 原样 `return next()`，无匹配时保留原对象。首步 system 实测 **48,407 → 30,107 chars（-18,300 / -37.8%）**，R3 rules 等其余段不变。`cua_run_code` 工具 schema 有意保留：0.4.0-rc.1 下 CUA 用 `tools.include()` 挂在 agent 自身层，`tools.restrict()` 明文豁免该层（实测调用成功但工具仍在），外层提示又覆写回预计算 assembly、`buildRequest` 冻结 tools；因此不 monkey-patch、不伪造空壳工具隐藏。6 回合真实候选推演中 CUA 误调用 **0 次**；同宿主 `standard` Agent 仍正常持有该工具，CUA 权限闸门未改。
- **正文逐字一致时的安全帧复用**：`context-lifecycle.js` 新增 `contextTextOf` / `contextTextHashOf` 与 `reusableContentIdenticalContext`，`verifyReusedContext` 增加可选 `expectedTextHash`。`prepareContextView` 在严格 `reusableContext` 未命中时允许按 `textHash` 复用；`reconcileContextView` 在请求前用当前 `parts` 现算 hash 强校验留存正文逐字一致，通过才零写入复用（`desiredRevision` 取保留帧 revision），不通过仍 fail-closed 记 `unresolved`。严格复用、`isOwnedContext`、单活跃帧、session/story/分支隔离、请求准入、证据与通信引用、停用/退休逻辑保持原契约。独立复核确认新鲜上下文、证据定位、通信、撤回、Fork、长期推演均成立；同时发现并修复下述 R-1。
- **语义整理低推理与一次有界回退**：`defaultSemanticCall` 仅对 `purpose === 'roleplay-semantic'` 传 `reasoningEffort: 'off'`，不改门禁、watermark 与 maxTokens，不并入主回合；`completeText` 透传可选参数并保留 `failure.code`。仅当本地预检返回 `UNSUPPORTED_REASONING_EFFORT`、`text === ''` 且 `usage == null`（尚未分发、未消耗 token）时，回退一次不带该参数的原请求；已产生 usage 或文本的错误绝不重试。`character-consider` 与普通 `completeText` 请求不变；自动语义仍只写可失效派生知识，不写世界事实、不驱动人物行动。
- **语义门禁对带外层引号、缺省下标引文的修复**：真实复验发现语义模型可在省略 `start`/`end` 时把原话连同外层引号（如 `“……。”`）一并填入 `quote`；旧 `trimQuoteMarks` 先判断 `end - start < 2`，对 `null` 下标直接跳过剥离，后续把含引号的引用作为原话匹配而误拒。修复为先识别缺失/非整数下标，成对剥离一层引号后再走原有“全篇唯一原文定位”路径；有合法下标时仍同步修正区间，不做模糊匹配、不放松引号内/现实发言/在场/认知边界。同时将 `accepted` 记录写回门禁实际核验过的 `quote`、`start`、`end`；`modelSpan` 仅在确实需要修复/剥离引号时保留模型原始下标（`spanRepaired || trimmed.trimmed`），避免把已通过的门禁值重复覆盖或把未修复原文误记为模型值，避免下游听闻区间沿用模型偏移。`semantic.test.mjs` 增加缺省下标带引号、合法下标带引号、引号外叙述不得洗白以及 runner 落盘核验字段与 `modelSpan` 保留等断言。
- **发行前预审的语义门禁、恢复与长期整理修复（2026-12-28）**：真实预审对照中，语义模型会漏写归属或把引语开头的呼唤对象当作说话人；旧门禁只核对 `speakerId` 是否在 cast 中，导致“程砚称呼许棠”被记成“许棠说”、段首引语后的“苗婆婆吸着气”被忽略。`source/semantic/gate.js` 现按同一句判断说话人：优先采用引语前最近的直接言语主体（排除否定、呼语/介引、认知与听闻感知词、复合动词及“的/得/地”结构）；受族长句只在句首或“的”字定语后以具名主语指向引语时归属，并在分句开头先去掉“然后/随后/接着/于是”等连接词，再从右向左查看逗号后的最后主语分句：最后一分句给出具名新主语且后面仍有发言谓词时直接换人；末分句为“她/他”等代词时不推断新具名说话人；当前段发言主语为未具名者（含“有人/其中一个居民/一名居民/其中一人/旁边的男人/门外的男人/人群里有人/大家”等修饰或限定主语，以及“笑了一声/笑了笑/点了点头，说”等动作停顿后跨逗号发言、连接词/副词插入的“随后说/然后说/才说/又低声说/慢慢说”等发言）时整组拒绝为 `current-unnamed-speaker`；如果句中是具名感知者本人发言、未具名/多人只是其感知宾语（如“许诚听见有人叫他，回头说”“周婶看见大家笑了，说”），则接受该具名者，其余候选以 `speaker-conflict` 拒绝，不整组拒绝；“周婶听见有人笑，说”这类“说”既可归具名感知者也可归未具名者的真歧义结构除外，保留全候选；末分句为代词且旧分句只有一个具名宾语（如“程砚问沈知夏，她才说”）时推断该对象；受话/介引句在无第三具名主语或后续发言时保留该受话对象推断；中间出现另一具名主语（如“程砚对沈知夏说，叶宁低下头，她才说”，或该主语前带“过了一会儿/片刻之后/半晌/沉默片刻后”等时间状语）时，若旧分句为受话/发言句，则不再把旧受话对象当作唯一说话人，只排除旧主语、不推断新具名说话人；若旧分句只是动作/神态、末句“他/她”可能回指旧主语且前文没有其他具名换人代词宾语（如“程砚站起身，叶宁跟在后面，他才说”“程砚笑了笑，叶宁点了点头，他才说”），则不排除旧主语；没有换人线索的代词复现/铺垫（如“沈知夏抬起头，她才说”“沈知夏把本子合上，他才说”）按同主语回退。动作句后直接用冒号引出引语（且整句只有一个具名角色）时采用 `pre-action-tag`；其次用人物名后的“声音/嗓门”线索；再仅引语在段首时把上一段末句的唯一具名发言主体作为 `pre-paragraph-attribution`；引介句的受话/观察对象为无名者或多人（“站在门口的男人/两个孩子/大家/+说”）时只作为宾语跳过，不把发言者误判为无名主体；上一段以引语结束或没有具名发言主体时只阻断跨段归属，不因此拒绝全部候选。上一引语后的逗号后置归属只在它后面直接接新引语时归入新引语（`previous-post-tag`），同人续说保留；但标签后的 after-tag 一旦出现新主语起句（如“叶宁低头”），旧标签只归前一引语，不得回灌为后一引语的 `pre`；若标签后还有其他发言，则按正常最近前置主语判断；后置标签为“她/他”类代词且无法确定新主体时，不猜测新说话人，只排除已由前面具名换人线索排除的旧主语，否则保留候选供身份/在场/引文核验。最后仅在段首引语且无其他归属时采用引语后的直接反应动作/状态。多个强信号互相矛盾时 `localSpeaker` 返回 `null` 而不猜测；只有推断明确且与模型候选的 `speakerId` 不一致，或明确排除该候选时，才拒绝并记录 `inferredSpeakerId`、`inferredRule`、`inferredEvidence`，因此“强信号冲突”本身不构成拒绝理由（见已知边界）。同一处引语的候选若出现多个不同说话人，整组拒绝为 `speaker-conflict`；听者不得等于说话人；`reception` 只接受直接听闻，模型给出的 `reported`/`inferred` 不再归一为直接听闻。引号内“如果/准备/打算/心想”等非现实或认知内容不再被引号外叙述的过滤逻辑误伤。整理提示只增补一条最小规则：引语以称呼开头时，该称呼对象不是说话人。`semantic.test.mjs` 新增同句/受族长句/最后主语换人（具名换人、旧分句对象、同主语复现、代词/“有人”排除）、动作冒号、跨段引介、相邻逗号后置归属、受话/观察对象为无名或多人的介引、受话例外加第三具名主语、上一段引语后仅阻断跨段归属、双说话人冲突、听者非说话人、认知/听闻感知排除、转述拒绝与真实 P1 错例回归。发行前复核第11轮再修正：未具名主语跨多个动作分句仍整组拒绝；`叫/喊 + 了一声/着他的名字` 等动作或受事不再当作直接引语谓词；已列时间短语（含无逗号及分钟/秒等变体）可剥离；动作旧主语与“叶宁看了他一眼/把杯子递给他”等代词宾语并存时保留歧义候选（无性别/角色元数据）；具名感知者后接受话短语（“对许诚说”等）时接受该观察者而非把受话名当新主语；`semantic.test.mjs` 现 26 项。发行前复核第12轮再修正：中间动作主语带代词宾语（“叶宁看了他一眼，她才说”）不再排除旧主语，仅在无其他具名换人线索时保留旧主语候选；时间短语扩充为显式词表（“过了好一阵子/过了好半天/不一会儿/顿了一下/没过多久”等及无逗号变体；后续补分钟/秒/小时/钟头/刻钟/会儿工夫/小会儿/阵子/一阵子/久/多会儿与“工夫”后缀），仍非任意句子解析；新增 10 种“她才…”变体和 15 个时间短语循环回归。
- **R-1 恢复守卫修复（独立复核发现）**：冷恢复时旧帧因 revision 变化被判 stale、`applyRestoreGuard` 排定退休，但正文相同复用路径会提前 return，跳过 restore 收尾，导致退休永不执行、每步重复 deferred。修复在 `source/index.js` 的 `prepareContextView` 中检测 `restoreRetirements` 与 `state.active` 是否有交集；存在待执行 restore 退休时不走正文复用，按既有“写新帧 + 带原因退休旧帧”路径完成，`source/context-lifecycle.js` 仅补注释。`source/agent.js` 生成执行计划时同时传递 `restoreRetirements`，避免计划路径漏掉恢复退休。另修复 `reconcileContextView` 在 `result.unresolved` 非空时仍把恢复标记为完成的问题：未决帧存在时保持 `deferred` 并记录 `restore-checked-unresolved`，后续步骤继续结算。`restore-guard.test.mjs` 新增 R2b 与未决恢复回归。
- **长期语义整理覆盖/水位边界修复**：`autopilot.js` 只把经 `verifyPass` 校验的 `ran` 记录计入已覆盖窗口与覆盖水位，损坏、截断或封印不完整的 pass 不再吞掉真实待整理事件；手动整理成功后（含知识重建抛错路径）通过 `syncQueueWatermark` 同步既有队列水位，队列不存在时不凭空创建；`source/index.js` 同时保留失败时的原错误传播。
- **设置页面与故事数据维护完善**：`source/client.js` 在既有原生设置页 `/settings/roleplay-lab` 上重构视觉与交互，不新增独立工作台/设置项。设置页增加页头层级、数据范围说明与故事数/活跃/封存统计，清理入口继续打开宿主原生 `dialogs` 模态（Esc、焦点回退仍由宿主管理）。数据维护改用主列表 + 刷新 + 分段加载/错误重试；两段确认改为独立 fixed 自定义确认层，支持 Esc、遮罩取消、Tab 焦点圈、取消默认聚焦、危险主按钮与 160ms 关闭过渡，不再嵌套宿主原生 `<dialog>`；维护弹窗双向 200ms 淡入/缩放过渡并尊重 reduced-motion。清理按钮在请求中禁用并原位显示“清理中…”，成功/失败均有 `role=status` 行内反馈，失败后刷新列表并允许重试。后端清理接口、封存与安全契约未改变：仅清理 SEKAI 自有故事文件/账本/快照/绑定，保留原生会话与聊天、Memory、Billion Context、授权资料、角色卡与图片。

**验证（正式发行）。**
- 自动化：NTFS 隔离目录、Node 24.22.3、`SEKAI_RULE_INTEGRITY_TEST=1`、`--test-concurrency=1` 下 **1224 项 / 24 套件，1222 通过 / 0 失败 / 2 显式跳过**（含 R-1、语义门禁带外层引号与缺省下标、同句/受族长句/最后主语换人说话人归属、动作冒号与跨段引介（含未具名主体与换主语边界）、多引语边界、声音线索、上一引语轮次拒绝、受话/观察对象为无名或多人的介引、相邻逗号后置归属、代词后置归属边界、听者不能是说话人、双说话人冲突、听者直接接收/转述拒绝、损坏 pass 覆盖与手动水位、恢复路径回归、发行前复核第8轮的连接词后主语/上一引语标签不回灌/当前段未具名发言主体回归、发行前复核第10轮的未具名+连接词/副词跨逗号发言、具名感知者发言与感知宾语、时间状语后第三具名主语、动作旧主语+“他才说”回归、发行前复核第12轮/13 的代词宾语中间动作主语、分钟/秒/小时/工夫等时间短语、冲/对着/朝着/向着/看着/望着等受话结构回归）；两项固定跳过仍为历史 wire 缺件与本地作者规则夹具；未放宽断言、未伪造夹具。最终安静环境全量 TAP 已核验；曾观察到并行度 4 或与真实 runner 并发时 `elastic` 计时断言受负载假失败、甚至 Node 测试进程异常退出，安静串行稳定通过，资源型失败不采信。
- 真实模型效率对照（隔离 `DSH_HOME`，相同 profile bundles、相同深推理参数、相同故事/6 回合作者输入；v1.1.1 与 v1.1.2 均 6 回合全部 `completed`）：首步 system 48,407 → 30,107 chars；总 prompt tokens **339,038 → 291,850（-13.9%）**，其中非缓存输入 40,542 → 38,538（-4.9%）、缓存读取 298,496 → 253,312（-15.1%）；输出 17,883 → 15,634（-12.6%）；总 tokens 356,921 → 307,484（-13.9%）；模型请求数均 8 次；6 回合累计墙钟 120,686 → 83,934 ms（-30.5%，仅本样本，不含延迟保证）。持久化帧由末步 7→6、退休 6→5（少 1 次无意义重写）。这是首步 system 字符与 provider 实计 token 两类不同量，不按字符数推算 token 或成本。
- 真实质量：同批 4 篇（两组各 2 篇、v1.1.1 与 v1.1.2 各一）由隔离盲评子代理按 R3/World 边界、人物独立性、因果、格式与收束打分（25 分制）。两组分别 v1.1.2 胜（21.5 vs 17.0）与基线胜（22.5 vs 15.5），均值 v1.1.2 18.5 / 基线 19.75；v1.1.2 两篇更短，其中一篇出现模型自行输出“候选结果/决定”系统回执格式，另一篇干净且收束更好。**结论：本样本未发现稳定单向质量差距，也未证明质量等同；v1.1.2 存在格式漂移风险，不能以消耗下降替代质量结论。** 盲评样本 n=2 对，仅探索性。
- 语义整理：修复前最终 A/B 的真实低推理 manual 批次中，v1.1.2 最终故事出现 0/6 accepted，同批基线故事为 10/10 accepted；独立复验确认 0/6 来自上述带外层引号且缺省下标的门禁误拒，而不是模型输出无效或语义质量差。修复后以全新隔离 `DSH_HOME`、全新故事完成 6 回合 Formal 推演，再执行一次真实 `semanticPass`：`status='ran'`、`finish.kind='stop'`、`error=null`、usage `{inputTokens:1635, outputTokens:1366, cacheReadTokens:256, totalTokens:3257}`、**candidates 8 / accepted 8 / rejected 0**、耗时 3,843 ms；该 manual pass 不推进队列水位。此前低推理真实批次 5/5 stop、输出完整合法 JSON，auto 队列 watermark 0→5 的记录保留为独立证据；回归覆盖 `semantic.test.mjs`（14 项）、`semantic-reasoning-effort.test.mjs`；`character_consider` 行为不变。修复后真实复验未重跑自动语义多批次长程注入，A/B 效率数字仍是修复前候选的测量值（该 A/B 的 manual 语义安排在 6 回合之后，不改变已测主回合用量）。
- 独立复核：上下文帧（含 R-1 最小复现）、语义整理与平台治理、宿主原生设置机制分别由独立子代理复核；对最终改动另做独立审阅（最终报告记录其结论/遗留）。UI 用隔离 profile 与隔离 `DSH_HOME` 的真实 DSH 0.4.0-rc.1 web 宿主在 1440px 浅色/深色与 900px 窄窗验证，生成 `v112-*.png` 证据；在一次性合成故事上走完“清理 SEKAI 数据 → 二次确认 → 清理中 → 成功”，清理后仅剩该实验的另一故事及其原生会话，外部数据未触碰。**未对作者真实故事进行任何删除测试。**
- 发行前预审最终真实对照（发行前预审批次，DeepSeek V4.1 Flash 1214，`reasoningEffort='off'`，隔离 `DSH_HOME`）：F1 10 回合、3 次语义 pass（auto T1–T8，manual T6–T10 两次）；存储 56 条 perception / 40 个唯一引语，0 事实/信念、0 多说话人冲突，逐条核对未发现硬 speaker 归属错误，自动与手动 pass 覆盖全部 10 回合；**但发行前复核第6轮发现，预审批次时旧门禁误拒 2 条正确候选（沈知夏“我先说清楚…”、罗大海“婶，您先别把话说满。”），未入库**。P1 8 回合、3 次语义 pass 中 2 次（manual 4–8 与 auto 1–8）因 `max-tokens` 无结果，另 1 次 manual 22 candidates / 19 accepted / 3 rejected；存储 19 条且归属正确，但**旧门禁误拒 1 条正确候选（苗婆婆“够了够了，本来也要摆齐了。”）未入库，且仅覆盖 T4–T8，T1–T3 无有效语义覆盖**。质量上仍有明确用户指令漏项：F1 的 T2 接电话与口头意见、T6 工人来电与罗大海出门过程未完整呈现，T3 提前透露三千八，T8/T9 瓦块数量不一致；P1 的 T2 姜汤与“多少年没坐一张桌”过程缺失、T5 苗婆婆“失言”不够明确，且 T6 许棠“汇款三万 + 卡里五万，多的两万我不收”存在明确账目错误（八万借款、已还三万，五万为余款）。该预审批次采集于复核第6轮的跨段未具名主体、多引语边界、声音线索与换主语句法修正，以及复核第7轮的受话无名/多人、相邻逗号与后置代词归属、受话例外加第三具名主语修正之前；上述误拒与误判边界（截至发行前复核第10轮）均已由对应轮次修复并通过全量测试与合成回归（当时 `semantic.test.mjs` 25 项）；发行前复核第8轮进一步指出的连接词后主语漏读、上一引语 post-tag 回灌/误拒与当前段未具名发言主体漏检亦已修复并加回归，未再消耗真实模型复跑。发行前复核第11轮的五组新边界、发行前复核第12轮的代词宾语中间动作主语、发行前复核第13轮的分钟/秒/小时/工夫等时间短语与冲/对着/朝着/向着/看着/望着等受话结构修复后，语义测试为 26 项、全量为 1224/1222；真实运行结论仍只对应预审批次快照。详见 v1.1.2 节。
- 并发/性能隔离：性能对照在无并发安静环境串行采集；并发相关功能测试在性能采集**之后另行单独运行**，不计入/不混入性能数字；未做吞吐压测或高并发 SLA 声明。

**已知边界。** ① 工具 schema 隐藏仍受 0.4.0-rc.1 宿主 `tools.include()`/`restrict()` 机制限制，未绕过宿主，故 `cua_run_code` schema 仍在请求中（仅移除 18,300 chars 冗余手册，且为 CUA 说明而非工具能力）。② 样本仅作者账户 DeepSeek V4.1 Flash 1214，A/B 为 1 对 6 回合、最终 P1 为 1 对 8 回合、F1 为 1 个 10 回合故事；盲评仅早期 2 位，不构成跨模型/长时/统计保证；耗时受网络与模型波动影响。③ v1.1.2 A/B 中缓存读取下降、帧复用与输入缩减同时发生，不能全部归因单一机制；推演文本长度和格式漂移需更大样本判断；未以增加规则压缩或人物裁剪换取数字。④ 修复后的真实语义复验为单个 6 回合故事、单次 manual pass（8/8 accepted、3,843 ms）；最终 F1/P1（该预审批次）显示长会话下仍可能多次 `max-tokens` 无结果：F1 3 次 pass 存储 56 条/40 个唯一引语并覆盖全部 10 回合，P1 3 次 pass 中仅 1 次成功（19 条，仅覆盖 T4–T8），且 accepted 仅表示在当前门禁下未发现 speaker 硬归属错误，不构成语义质量优势或零错误/全时覆盖保证。⑤ 未做进程级隔离、macOS/Linux、其他宿主版本验证，也未进行破坏性故障注入。所有测试清理仅使用合成故事；真实故事数据未触碰。⑥ `localSpeaker` 在多个强信号（前/后置直接归属、声音、动作冒号、受族长句/最后主语、跨段引介）互相矛盾时返回 `null` 而不推断，此时门禁仅继续校验候选的身份/在场/引文等并可能接受模型候选；这是为避免“不可靠推断误拒合法记忆”的已知取舍，尚未改为冲突即拒绝。末分句为“她/他”等代词时不猜测新具名说话人；当前段发言主语为“有人/其中一个居民/大家”等未具名者（含“笑了一声，说”等跨逗号结构）时整组拒绝为 `current-unnamed-speaker`，不因前文有具名角色而放行；只有旧分句可唯一确定具名宾语或明确具名换人时才推断或排除；无性别信息时，后置归属代词只排除前面具名换人线索已排除的旧主语，仍无法确定新主体时不额外拒绝（例如 `“Q1”许诚说，“Q2”她低声说。` 在沈知夏候选合法时保留）；动作冒号归属要求整句只有一个具名角色且无感知/书写类动词；跨段引介只在该引语位于段首、上一段末句有唯一具名发言主体、该发言主体不是受话/观察对象为无名者/多人的介引宾语，且以冒号收尾时成立；上一段以引语结束或没有具名发言主体时只阻断跨段归属，不拒绝全部候选；相邻引语只按各自最近的归属边界处理，上一引语后的逗号后置归属只在随后直接接新引语时归入新引语，同人续说保留；after-tag 已出现新主语起句时旧标签只归前一引语，不当作后一引语的 pre；否则不当作“上一引语的标签”去回灌或误拒后文；后一引语之前的多引语不把上一引语说话人当作当前说话人；受话/介引句在无第三具名主语或后续发言时保留受话对象推断，中间出现另一具名主语后不再把旧主语当作受话对象；上一引语 post-tag 后出现新主语动作、但后一引语没有自己的标签时（如 `“吃完再说。”许诚说，叶宁低头，“你先别走。”`），旧标签既不回灌也不据此推断，所有通过身份/在场/引文校验的候选均可接受。以上共同构成 `clause-subject-shift`、`pre-action-tag`、`pre-paragraph-attribution` 与相邻逗号后置归属的已知边界。⑦ 最终 P1/F1 叙事存在模型层面的用户指令响应缺口与连续性瑕疵：F1 T2 电话内容、T6 工人来电与出门过程未完整落地，T3 提前透露，T8/T9 瓦块数量不一致；P1 T2 姜汤与“多少年没坐一张桌”缺失、T5 失言不够明确，T6 许棠“多的两万”为明确账目错误。F1/P1 的听者定义是“感知/听到的人”，不保证等同于“直接对话对象”，如程砚与母亲通话时在场许棠被记为听者；这些是当前质量与口径边界，不是自动化可证明的“无退化”。⑧ 最终 F1/P1（该预审批次，见验证节）采集时点早于复核第6轮的跨段未具名主体、多引语边界、声音线索与换主语句法修正，以及复核第7轮的受话/观察对象为无名者或多人、相邻逗号后置归属、受话例外加第三具名主语与代词后置归属边界修正；这些修正另有合成回归与全量自动化覆盖，但未再消耗真实模型复跑，故真实运行结论仅对应该预审批次快照；发行前复核第7/8/9轮又修正受话/观察对象为无名者或多人、相邻逗号与后置代词归属、连接词后主语、上一引语 post-tag 不回灌、时间状语后第三具名主语及当前段未具名发言主体（含修饰主语与具名观察者）等边界；最终独立审阅记录其残余风险。⑨ 发行前复核第11轮指出并已修复的边界：未具名主语跨多个动作分句整组拒绝；`叫/喊 + 了一声/着他的名字` 等动作或受事不当作直接引语谓词；时间状语变体（含无逗号）可剥离；动作旧主语遇代词宾语时保留歧义候选（无性别/角色元数据）；具名感知者后接受话短语时接受该观察者。仍未覆盖的边界：观察者后接代词新主语（如“周婶看见大家笑了，她叹了口气，说”）会保留具名观察者候选；`叫/喊了一声“许诚”`等姓名宾语与引语两可的结构仍按直接引语处理；受话/被感知者不在 cast 或多说话人对受话/听者口径的选择仍由身份与在场校验处理。⑩ 发行前复核第12轮又修复：中间动作主语带代词宾语（“叶宁看了他一眼，她才说”）不再排除旧主语；发行前复核第13轮再补“分钟/秒/小时/工夫/多会儿/顿了一会儿”等 8 种时间短语与“冲着/对着/朝着/向着/看着/望着”等受话结构。该组情况下，6 个候选（包括中间具名动作主语叶宁）全部通过身份/在场/引文/听者校验（如“叶宁看了他一眼，她才说”中 cheng、ye 均可能被接受），故“不排除旧主语”不等于“只接受旧主语”，属于已知边界。

## v1.1.1 — DSH 0.4.0-rc.1 兼容维护（正式发行）

> v1.1.1 以正式 v1.1.0 源码与发行身份为基线，目标是让 SEKAI 在 DeepSeek Harness Desktop **0.4.0-rc.1 / Windows** 上以最小改动恢复原生产品能力。宿主声明精确为 `0.4.0-rc.1`，不再声明兼容 `0.3.0-rc.4`（继续使用 0.3.0-rc.4 请安装已冻结的 v1.1.0）。v1.1.1 已生成、校验并通过 GitHub Release v1.1.1 正式发行；v1.1.0 及更早版本的历史 Tag、Release 与资产保持冻结。DSH Market 更新以外部审核结果为准，不直接改写市场数据。

**宿主变化与实际改动。**

- **为何必须改**：DSH 0.4.0-rc.1 移除了 `Workspace.path`，工作区主目录需通过 `Workspace.defaultEnvironmentId` 与 `WorkspaceRegistry.environments.mainDirectory(...)` 获取；Cordis 服务键改为 `remote:<namespace>` 形式（旧点号在 0.4.0 中不再作为服务键，`ctx.inject(['remote.session', ...])` 无法取得 `remote` 服务）；模型目录从 `remote.session.modelCatalog` 迁移到 `remote.models.catalog()`；`SessionProjections.stateOf` 已标记弃用，原生命令为 `agentPresets.presetForSession(session)`；`SystemPrompt` 构造签名需要 `(ctx, config)`。
- **代码改动（仅 4 处运行源码逻辑 + 1 处测试夹具）**：`source/index.js`：`journeyWorkspace` 改用 `registry.environments.mainDirectory(workspace.defaultEnvironmentId)` 比较 `config.cwd`（对已移除/不可用的环境记录以 `try/catch` 视为不匹配，保持原有“无法确定唯一工作区”的 fail-closed 行为）；`sessionPreset` 在存在实时会话时优先调用 `ctx.get('agentPresets').presetForSession(session)`，不可用时回退旧的投影读取路径。`source/client.js`：远程服务注入改为 `['remote', 'remote:session', 'remote:agentTeams', 'remote:models']`；模型目录改为 `remoteFace.models.catalog()`（解包宿主 `{ok, value}`，失败时保持空目录与原 UI 提示），仍映射到原有 `groups[].id/models[].id,name,reasoning.efforts/defaultEffort`。`source/test/helpers/runtime.mjs`：测试用 `SystemPrompt` 子类补齐 `(ctx, config)` 构造签名。
- **未改动**：生产规则包 `author-production-r3-2026-12-15@2026-12-15.r3` 四文件与 manifest、`production-world/` 世界附录与 manifest、数据目录结构、故事数据、Formal/Pure 不可变与继承、统一主模型因果推演、Scene Seed、历史叙事证据与可见性治理、自动语义整理、出站规则核验、`llm/stream`/`agent/pre-step`/`agent/request`/`session/event` 等其余宿主边界（经 0.4.0-rc.1 源码核对不需要改动）、`source/cordis.patch.yml`、界面与交互。`package.json` 版本 1.1.0 → 1.1.1、`engines.dsh` `0.3.0-rc.4` → `0.4.0-rc.1`、`peerDependencies` 更新为宿主实际的 `@deepseek-ai/cordis` 4.3.0 与 `@deepseek-ai/dsh-llm` / `dsh-home-paths` / `dsh-scope` / `dsh-tools` `0.4.0-rc.1`；`scripts/build-release.ps1` 默认宿主元数据更新为 `0.4.0-rc.1`。

**兼容性调查结论（DSH 0.4.0-rc.1 源码与实际行为）。** `dsh-agent-loop` 的 `agent/inbox/claimed`、`agent/pre-step`（默认决策、可选 runtime-context 消息、`{prepend:true}` 监听）、`agent/request`（proposed config 必须与 selection 一致；SEKAI 仅核对并原样返回）、`agent/status`、`agent/disposed`；`dsh-agent` 的 `agent/created`、`assembleContextFor(...)`（仍含 `agent`/`session`/`scope`）；`dsh-llm` 的 `createUserMessage`、`isAgentLoopRequest`、`markAgentLoopRequest`、`llm/stream`（请求冻结导致越权消息无法就地改写时，SEKAI 仍按原逻辑 fail-closed 拒绝）；`dsh-session-store` 的 `session/event` 与 surfaceOp（追加为 `'append'`、替换为 `{op:'replace', startSeq, endSeq}`，SEKAI 上下文生命周期已按对象形式处理）；`dsh-system-prompt` 的 `section`/`context`/`variable`/`assemble`/`refreshContext` 与 `system-prompt/assemble` waterfall；`dsh-tools` 的 `defineTool`/`restrict`/`getAll` 与 `tools/change`；`dsh-session-projection` 的 `register`（兼容路径）；`dsh-agent-preset-registry` 的 `presetForSession`/`composedPreset`；`dsh-workspace` 的 `Workspace.sessionIds`/`attachSession`/`registry.get`；`dsh-api-session-controller` 的 `create`/`selectModel`/`rename`/`delete`/`searchStream`；`dsh-api-gateway` 的 `{ok, value}` 结果与 `RemoteError` 语义等，均保持 SEKAI 现有调用契约。确认不兼容并已适配的仅为上述宿主移除/迁移的 4 项接口与 1 处测试夹具构造。

**验证。**

- 自动化（0.4.0-rc.1 依赖，Node 24.22.3，`--test-reporter=tap`）：**1192 项 / 24 套件，1190 通过 / 0 失败 / 2 显式跳过**（M8-H 历史 wire 证据缺失、`R2-FX2` 缺作者本地规则夹具），与 v1.1.0 基线一致。
- 真实宿主（隔离 `DSH_HOME`，DSH Desktop 0.4.0-rc.1 `dsh web`，真实 DeepSeek V4.1 Flash 1214 High）：安装 v1.1.1 包、插件加载、选择 `DSH Sekai Simulator` 预设、五区故事设定保存、生产规则部署成功、原生模型目录正确列出模型、Formal 新故事创建并绑定（故事 `story-20261228014650-194c37`，会话 `session-<redacted>`）、**2 轮真实主回合**；第 2 轮实际触发 `roleplay-lab/context` 注入、`roleplay-lab/context-retired` 与 `roleplay-lab:scene-seed` 更新。故事面板正常打开，故事记忆记录显示两条来自推演正文的自动记忆与来源详情。
- 实际运行性能基线（仅作后续优化参照，非独立性能研究）：2 轮模型回合分别约 35 s / 24 s；界面显示 2 轮 2 步约 161 tok/s；首轮用量 29.9K tok（缓存命中 68%），两轮后 64.1K tok（缓存命中 73%）；故事账本 2 个已提交回合，自动语义整理队列产生对应记录。单样本、单模型、单机，不构成普遍性能承诺。
- **共存验证（Prompt Inject 1.1.10 × SEKAI 1.1.1）**：在隔离 `DSH_HOME` 的 DSH Desktop 0.4.0-rc.1 web 宿主同时启用两插件，完成 1 轮 Formal 真实主模型回合（DeepSeek V4.1 Flash 1214 High）。Prompt Inject 的 `user:prompt-inject`（order 50）正常进入 system prompt，模型回复原样回显测试标记；SEKAI 出站规则完整性核验通过，账本成功提交 1 回合（`reason.kind=completed`）。未修改生产 Profile 或用户既有故事；该单轮结果只证明此隔离环境下的共存链路。
- **未覆盖**：未重跑 v1.1.0 的 21 轮真实模型样本与对照实验；未验证 macOS / Linux、其他 DSH 版本或非作者账户的其他供应商/模型。v1.1.1 的 2 轮真实推演与 1 轮共存推演只证明 0.4.0-rc.1 兼容链路与原故事机制可用。

**发行与回退。** 正式发行资产：GitHub Release v1.1.1 附件与仓库 `release/local-dsh-sekai-simulator-1.1.1.tgz`、`release/SHA256SUMS.txt`、`release/release-lock-1.1.1.json`（实际字节数、SHA-256 与构建时间以文件及发布锁为准；包内不写自身哈希）。安装到 DSH Desktop Profile 后如遇异常，请退出 DSH，回退到已冻结的 v1.1.0 包/Profile 快照并继续使用 DSH 0.3.0-rc.4 宿主；v1.1.1 不改写故事数据，因此回退不需要数据迁移，但不得用旧宿主加载新宿主写出的其他宿主级数据。本轮未修改任何历史资产。

## v1.1.0 — World Simulation 正式发行

> SEKAI Simulator v1.1.0 是正式稳定版本。Phase 06 Round 1 独立代码审查与 Round 2 真实用户路径、真实模型推演均通过，最终验收源码为 `0d434e973e1009e38a8acc32a0b72b3964b52760`。正式发行只继续更新公开文档与包元数据，再由后继提交从干净工作树重建并校验，不复用候选哈希；验收源码与正式发行提交之间的差异不含运行逻辑、冻结规则或故事数据。宿主声明仍为 DSH Desktop **0.3.0-rc.4 / Windows**；R3 生产规则包 `author-production-r3-2026-12-15@2026-12-15.r3` 四文件与 manifest 一字节未改，v1.0.3 的 Tag、Release 与资产保持冻结。

**核心产品能力。** 人物与世界现在进入同一条主模型因果推演链路：人物按照自己的动机、知识边界和关系行动，独立于个别主体持续存在的物理、社会与环境秩序自然变化，并对未知信息给出有约束的合理补全；世界变化反过来改变人物面对的条件、风险与取舍。世界不是独立面板、额外后台 Agent 或可随意触发灾祸的表演工具；它没有让 Formal / Pure 退化为附属模式，也没有强制 NPC 主动剧情。

- **独立世界规则与自然演化**：包内 `production-world/` 提供冻结的 World R2 校正规范（§1–§9 正文逐字节保留，另含作者确认的 Seed 桥接与通用方向中性输入权限核对文本），独立 manifest 与哈希固定；它参与统一提示装配和出站完整性核验，不写入作者规则目录，不改变故事 `ruleHash`。受已有环境、事件、人物行动和已知因果约束，未知信息可以被合理补全但不会被自动认证为客观事实，不靠频繁制造灾难显示存在。
- **Scene Seed 与历史叙事连续性**：当前场景、时间、地点、人物在场、可行动空间与作者已确定的边界由相关规则、只读 `sekai_scene_seed` 与上下文共同维护；`sekai_scene_seed` 不写 `scene.json` 或其他故事文件。历史叙事证据按当前地点、激活地名、事件与预算召回，返回原文、事件来源、时序与权威标签，不写入人物知识、不认证为世界客观事实。新增视角、在场与秘密范围过滤：叙事原文与 Seed 证据先做与记忆同源的可见性分类；redact / undetermined / 不可判定绑定不注入，避免绕过记忆主链路的认知边界。叙事索引缓存键覆盖影响可验证性的宿主原文与事件证据，恢复后不会永久卡在空索引。
- **基线 Bug 修复（出站规则核验）**：`ruleRequestRefusal` 改为按 rc.4 `message.source.sections` 折叠有效段并逐字比对，修复真实多块 SystemPrompt 与增量 delta 下合法请求被 `request-rules-mismatch` 误拒的问题；保留合成单字符串夹具兼容分支，篡改规则仍 fail-closed。真实隔离 `dsh web` rc.4 实测：官方 v1.0.3 首轮即被 `request-rules-mismatch` 拒绝（0 模型输出），v1.1.0 候选正常完成推演。
- **发布身份链**：`release-lock` 的 `packageJsonSha256` 指向 TGZ 内 `package/package.json` 打包后字节哈希，并单列 `sourcePackageJsonSha256`；`verify-release.mjs` 直接读取 tgz 内文件字节校验。规则/世界 manifest、版本、包清单、SHA256SUMS 与实际安装身份属于同一条可核验发布链。
- **普通 NPC 检索契约与效率（Round 1 对照验证）**：无角色卡不等于无资料命中。`sekai_material_search` 现在明确区分有效命中、`no_match`、空库/未授权与工具不可用，并返回当前资料快照、可用条目和停止指引；不把空结果伪装成命中或要求无限换词。模型可安全复用相同或等价查询的未变化结果，资料增加、修改、删除或授权/目录变化会改变快照并使旧结果失效；缓存与复用由确定性代码执行，不使用额外语义分类模型、不设武断的全局调用上限，也不妨碍普通 NPC 自然生成与自主行动。真实模型对照每臂每场景 n=3：无卡 NPC 场景平均检索由 2.333 次降到 1 次，已有卡人物的正常查询仍为 1 次检索 + 1 次读取。
- **状态来源、撤回与中断重试**：`writeState` 改为临时文件 + 原子替换，非摘要边车 `state-provenance.json` 记录精确行级 diff、上下文锚点、`beforeStateHash` 和写入前状态；拒绝锚点歧义或越界，幂等跳过不伪造来源。`retractFact` 在故事写锁内执行全有或全无逆变换：纯插入撤销仅当整份状态仍等于 `beforeStateHash`，否则返回 `conflict`；重复撤回幂等复用同一账本事件。账本已写/状态未写/来源未写的交错中断由同操作重试补偿，不叠加重复 replace；HTTP 撤回路由等待异步结果后再回应。
- **Fork 边界与恢复一致性**：修复官方 Fork 快照恢复把“过滤后允许集合为空”误当作“未过滤”而回灌不应继承动态卡的缺陷，明确区分未计算与已计算空集；adopt 的核验、前缀见证与恢复使用同一份新鲜快照，避免校验后宿主记录变化导致的 TOCTOU。既有原生 Fork 的父绑定/来源校验、禁用继承文件白名单、认领回滚与重启恢复保持有效。
- **真实 DSH / 自动语义整理修复**：修正资料读取使用会话权威 turn/step 证据、工具在 Agent 作用域注册且保持 `ToolStep` 定义对象身份、首次工具安装时序与规则 section 边沿比对，使 rc.4 不再误拒合法规则或丢失工具。语义整理调用按真实宿主流契约解析多类内容块与 `completeText` 结果，不再传不兼容的 `toolHistory: []`，并透传 `finish` / `usage` / 错误；后台以 `global: true` 订阅真实 `agent` 作用域生命周期，`running → idle` 能触发周期批量与 idle-settle。自动整理继续静默运行，不新增用户开关、不写世界事实或驱动人物行动。
- **截断输出、恢复与重试有界**：当 DSH 以 `max-tokens` 结束时，即使正文碰巧像可解析 JSON，也在调用层与 runner 层按不完整输出失败留痕，记录 finish/usage/error，不推进语义水位、不覆盖失败状态。自动整理使用独立、有限的截断自适应预算：缩小当前窗口、按正常冷却重试，成功后接续尚未覆盖的尾窗；非截断失败清除自适应状态，耗尽后按普通失败收口。批次归属、尾窗覆盖、终止、停止/处置与并发锁一并治理，避免半截成功、长期停滞、重复调度、尾窗遗漏或无限自动循环。
- **上下文与宿主协作**：上下文生命周期修订纳入 `worldAddendumHash` 与 `narrativeFacts` 身份，退休、重建与 Fork 继承不误复用旧投影；补齐历史前缀/证据来源能力门控、会话发送守卫及视图缺口的保守回退；真实多事件与结构化派发不因宿主对象序列化能力失败而中断其他监听者。
- **保持不变与发布边界**：`source/client.js` 不新增世界专属界面、报告面板或未来路线图展示；不实现 `【】` 特殊符号机制，普通文本兼容保持不变；默认统一主模型推演，不引入运行时世界辅助 Agent；自动语义整理仍为基础静默后台机制，不写世界事实或驱动人物行动。Stage 2 尚未接入的动态状态/目标自动写入、通信渠道与逐人回执、后台 Worker 与后台自主剧情没有被伪装启用。
- **最终验证。** 最终源码全量自动化为 **1192 项 / 24 套件 / 1190 通过 / 0 失败 / 2 显式跳过**。真实模型为当前作者账户的 DeepSeek V4.1 Flash（1214）：A（Formal，12 轮）围绕有卡人物、无卡普通 NPC、停电、闸门与传闻连续演进；B（Pure，6 轮）突出两个人的心理因果、伤害与自主取舍；C（Pure，3 轮）只有一位有卡人物与三位无卡街坊，仍自然生成并自主行动。三案共 21 个主回合，只有 1 次对已有卡人物的合法资料检索，B/C 共 9 轮零资料工具调用；每轮为 1 条作者输入、1 条真实正文、1 个新账本回合，无挂起、循环或重复回答。A/B 的初始语义窗口实际发生 `max-tokens` 截断，随后按失败留痕并自动缩窗完成全部尾窗（A：1 次失败 + 3 个 completed 批次；B：2 次失败 + 1 个 2 轮与 4 个 1 轮 completed），最终水位分别覆盖 12/12、6/6、3/3，无未完成调度。
- **正式包校验**：从最终提交干净工作树以唯一入口 `scripts/build-release.ps1` 构建；`check-package --tarball`、`verify-release`、文件白名单、规则/世界身份、发布锁、SHA256SUMS 与实际安装身份均校验。正式发行资产为 `local-dsh-sekai-simulator-1.1.0.tgz`、`SHA256SUMS.txt`、`release-lock-1.1.0.json`，精确字节数、SHA-256 与提交以 GitHub Release v1.1.0 为准；历史 Tag、Release 与资产不移动、不覆盖。

**已知边界。**

- 真实模型仅验证 DeepSeek V4.1 Flash（1214），非跨供应商/跨模型矩阵；21 轮为有目的覆盖（12/6/3）与 12 个 Round 1 对照，不是所有题材的统计穷举，耗时不构成固定延迟 SLA。A 的若干回合较凝练属于正常文风长度波动；没有观察到世界模拟造成人物失真、事实漂移、作者权受损或工具调用循环，也不因正常生成差异增加机械防御。
- 真实桌面交互的两轮位于 Round 1 候选安装；Round 2 修复均为服务端语义整理/生命周期且未改 `client.js`，最终 TGZ 已重新安装生效、源码逐文件一致并重新完成真实模型与全量工程回归；没有把纯后台脚本当作前端验收，也不宣称重装后重复了一轮同样的长时桌面对话。
- 真实桌面同时运行原生插件与 Billion Context 相关界面，未发生崩溃或现有故事改写；但真实模型测试的 21 轮通过隔离宿主流运行，未对外部模型供应商、其他 DSH 版本、其他压缩插件或跨供应商组合作普遍保证。
- 2 项显式跳过保持历史证据与作者本地夹具边界；未验证 macOS/Linux、其他 DSH 版本、进程级隔离或无限上下文；未执行破坏性故障注入。正式安装包不包含研究档案、测试夹具、日志、缓存或凭据，完整证据保留在发布之外的开发工作区。

## v1.0.3 — DSH 0.3.0-rc.4 最小兼容维护

**背景。** DeepSeek Harness Desktop 0.3.0-rc.4 的插件准入只读取 `engines.dsh`，不匹配即拒绝安装（只允许显式 allow-version 豁免；本包不使用）。v1.0.2 声明的 `0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5` 因此不能安装到 rc.4；其 peer 依赖也停留在旧宿主。v1.0.3 仅做让既有 v1.0.2 能力在 rc.4 上可安装、可加载、可启动的最小兼容维护。

**改动范围。**

- `package.json`：版本 `1.0.2` → `1.0.3`；`engines.dsh` → 精确 `0.3.0-rc.4`；`engines.node` → `^24.22.3 || >=26.13.1`（对齐目标宿主自身 engines；本机实际 Node `24.22.3`）；`peerDependencies` → `@deepseek-ai/cordis` `4.2.1`，`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-home-paths`、`@deepseek-ai/dsh-scope`、`@deepseek-ai/dsh-tools` 均 `0.3.0-rc.4`（与本机 rc.4 宿主实际携带版本一致；均为与 rc.4 宿主实际携带版本一致的必选 peer，`peerDependenciesMeta` 已整体移除（rc.4 不再接受该元数据），不新增 devDependencies 或运行依赖）。无必要的旧范围已删除，不声明未来版本。
- `scripts/build-release.ps1`：默认宿主元数据 `host.desktop` 从 `0.2.2-rc.5` 更新为 `0.3.0-rc.4`；发布锁结构、校验顺序、白名单检查与 `SHA256SUMS.txt` 格式保持旧资产先例不变。
- `source/material-tools.js`：rc.4 的 `ctx.tools.register` 只接受 `definition`（旧第二参 `{ when }` 已移除），且按 Agent 取工具定义的入口改为根注册表/Scope 模型。迁移为在实际使用该 Agent 的 `ctx.tools` 作用域注册 rc.4 definition（保留原 `when` 准入条件与工具定义/权限隔离）；`ToolStep.capture` 在 `agent/pre-step` 前记录精确 definition 对象且宿主按对象身份校验，已符合准入的注册**不因 turn/step 推进被替换**（仅在首次符合条件时注册、不再符合时 dispose，避免本步调用变成 `UNKNOWN_TOOL`）；资料读取回执的 `evidence` 改为按 `exec.callId` 从会话 `tool/call` 事件读取权威 turn/step（`turnStart` 仍按该 turn 的 `turn/start` 定位；`turnContext` 仅作 fallback），使延迟到后续回合的采纳或回读仍记录当前读取的 turn/step/turnStartSeq，不被早先无 turn 的旧回执覆盖。未改变资料读取规则、账本写入或叙事权限。
- `source/agent.js`：工具准入扫描将已移除的 `agent.ctx.tools.definitions(agent)` 改为 `ctx.tools.getAll(agent)`，语义仍是以该 Agent 实际可见工具匹配被拒绝工具名，不放宽准入；并将 `agent/inbox/claimed` 中已认领会话的首次 `installMaterialTools` 移到 `startNativeJourney` 同步置位 `pendingNativeStarts` 之后，使 rc.4 `ToolStep.capture` 在 `inbox/claim` 返回后捕获的快照包含三件资料工具；seeded/null 启动及失败回退仍由绑定完成或 `agent/pre-step` 超时前二次安装保证。
- `source/rule-pack.js`：`hasSection` 比较规则 section 时，对 prompt 文本与规则块两端执行与 rc.4 `renderPrompt` 一致的 section 首尾 `trim()`（仅边沿空白，不删除内部字节、不改变 `renderPrompt` 拼接后的其他内容），修复 rc.4 下 `roleplay-lab:rules` 末尾换行被宿主 trim 后导致的 `request-rules-mismatch` 误报；未放宽规则哈希、账本或任何内容断言。
- `package.json` 的 `dsh.client.inject`：10 个短名改为 rc.4 要求的完整包名（`@deepseek-ai/dsh-client-ui-session`、`@deepseek-ai/dsh-client-ui-workspace`、`@deepseek-ai/dsh-client-ui-layout`、`@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-ui-chat`、`@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-client-ui-sidebar-right`、`@deepseek-ai/dsh-client-ui-tool`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-primitives`）。rc.4 按完整包名查加载图，短名不报错但被静默忽略。
- `README.md`、`docs/INSTALL.zh-CN.md`、本文件：版本、宿主/依赖声明、资产名、升级说明与验证边界同步到 v1.0.3；保留核心理念“让人物成为自己，让故事拥有无限可能。”“你可以决定故事如何开始，却不必决定故事如何结束。”与既有机制说明，不宣传未实现机制。历史 Stage 1–6 记录保持原文，仅加历史版本限定，不重写演进事实。
- `source/material-tools.js` 配套测试 `material-tools.test.mjs`：在 rc.4 真实 `ToolsService`/`NativeToolRegistry`/`ToolStep`/`createScope` 上验证资料工具注册与按 Agent 隔离、捕获的 `ToolStep` 定义对象身份保持，以及首步/step=2 的 pre-step 安装后实际执行与回执 turn/step；新增「旧 `ToolStep.capture` 在前、pre-step 安装在后仍以同一对象执行（首步与 step=2）」与「已认领会话在 `ToolStep.capture` 快照即见三件资料工具并用捕获步骤实际执行」定向回归。`source/test/fixtures/rc4-session.mjs` 为公开 rc.4 测试夹具；其余受影响套件完成 rc.4 会话/投影夹具迁移（`context-lifecycle`、`deactivation`、`m14-n5-request-identity`、`m14-rule-integrity`、`m8j-scene-state`、`m9-world`、`multistep-idempotency`、`request-admission`、`restore-guard`、`scene-presentation`、`stage2-residency-integration`、`stage5-r2-admission-fixes`、`stage5-r2-non-sekai-gate`），保留原断言与可见性/权限语义，未放宽断言、未伪造历史夹具。
- 发行资产：`release/local-dsh-sekai-simulator-1.0.3.tgz`（76 文件）、`release/SHA256SUMS.txt`、`release/release-lock-1.0.3.json`；v1.0.2 与 v1.0.1 的 Tag、Release 与资产保持冻结，不移动、不覆盖。
- **发布记录（v1.0.3 tag 发布前纠正）**：本轮新创建的 annotated tag `v1.0.3` 初指本地发布提交 `7005ffa0a7d4bbfbf3401ac87b2b52c8551062a8`；因该提交包内文档仍使用旧版发布前状态措辞，而当时 GitHub Release 尚未创建、未上传任何资产，发布前经授权删除并从包含中性文档与本记录的最终发布提交重建同一 tag `v1.0.3`（main 仅向前追加提交，不 force push、不改写分支历史）。旧 `7005ffa` 未创建任何 Release 或上传资产；`v1.0.1`、`v1.0.2` 的 Tag、Release 与资产字节始终未移动。最终发布提交哈希以 GitHub 的 `v1.0.3` tag 与 Release 为准（包内不内嵌自身提交哈希）；Release 创建后不再移动 tag 或替换资产。

**运行源码与机制边界。** 经对照 rc.4 宿主源码（`packages/boot/app-boot` 准入、Cordis 4.2.1 API、`dsh-tools` 根注册表/Scope、`SystemPrompt`/`ToolStep` 与原生会话/模型/设置接口）及实际生产调用链，运行源码只修改 rc.4 已移除、改名或行为收紧的宿主接口：`source/material-tools.js` 的资料工具注册/定义对象身份保持/回执 turn/step 取证，`source/agent.js` 的工具准入发现与首次安装顺序，`source/rule-pack.js` 的 section 边沿 trim 兼容；`package.json` 的客户端 inject 改用完整包名、移除 `peerDependenciesMeta`。插件入口、`cordis.patch.yml` 预设/Agent 注册、原生会话绑定、工具权限隔离、systemPrompt/context 注入、辅助模型调用、config/settings、slot/UI 与数据目录逻辑保持 v1.0.2 语义。本轮**不新增机制、不改推演规则、不改变数据**：生产规则包仍为 `author-production-r3-2026-12-15@2026-12-15.r3`；Formal / Pure 创建前选择、创建后不可变；统一引擎不可开关；Stage 2 中未接入产品链路的动态状态/目标写入、通信渠道与回执、后台状态维护、后台 Worker、后台自主行动/剧情仍未启用，不因兼容维护而伪装启用。数据目录仍为 `$DSH_HOME/roleplay-lab`，不迁移或改写既有故事数据。

**验证。** 在 DSH 0.3.0-rc.4 对应依赖（本机 `@deepseek-ai/cordis` 4.2.1、`@deepseek-ai/dsh-*` 0.3.0-rc.4、Node 24.22.3）下，公开树全量 `node --test --test-reporter=tap "source/test/*.test.mjs"` 实际结果：**1147 项测试 / 24 套件，1145 通过 / 0 失败 / 2 显式跳过**（1147 为本轮实际收集口径，含新增 rc.4 定向回归与迁移后的测试，不复用 v1.0.2 的 1143 口径）。两项跳过保持原样：`scene-presentation.test.mjs` M8-H 历史 wire 锚点（9/9 原始证据缺失）与 `R2-FX2`（本地作者规则夹具不在公开仓库）。本轮先定位并修复了 rc.4 下旧夹具 `createSession` 导入/遮蔽导致的 14 项 deactivation 归零、rc.4 `SystemPrompt.renderPrompt` 的 section 首尾 trim 引发的 rules-mismatch、按 Agent 工具注册与首轮 `ToolStep.capture` 顺序问题，以及独立复核发现的 pre-step 重注册破坏 `ToolStep` 定义对象身份问题；未通过删除测试或放宽断言换取通过率。隔离 `DSH_HOME` 安装/加载/启动与构建校验结果见 GitHub Release v1.0.3 正文；内部报告保存在开发环境、不随包分发。历史 rc.5 真实模型/图片/BC 证据仍归属 0.2.2-rc.5 对应候选包，不表述为 v1.0.3 包复验。

## 发布后在线文档勘误（首次，2026-12-19；资产未变更）

- **真实验证对象**：区分 Stage 5 候选包上的真实宿主/模型/BC 证据与 Stage 6 正式包实际执行的全量单测、干净克隆、包校验、隔离安装/启动冒烟；不再笼统表述为“最终安装包已完成全部真实模型复验”。
- **图片与视觉证据**：按实际证据改为“识别主要视觉特征”；表盘时间明确为模型估计，不再使用“与真实像素一致”的绝对措辞。
- **语义默认与写入（历史表述，已被「Stage 6 默认功能修正与发行替换」及 v1.0.2 节取代）**：当时按代码现状记录为语义辅助默认关闭；作者随后裁定核心语义整理应默认运行，v1.0.1 期间改为默认开启并可逐故事关闭、设置接口要求 `confirm:true`；v1.0.2 进一步将自动语义整理确定为基础后台机制，移除用户开关/设置接口/环境变量入口，历史关闭记录不再阻止运行且不迁移旧数据。默认运行无需任何用户配置或手动 `confirm`；证据完整只生成可失效的派生知识，不写事实账本。
- **原生智能体协作**：当前原生会话界面不提供 Team 切换入口；旧工作台中的 Team 开关未挂载，不是当前已交付功能。
- **兼容性**：区分包声明宿主范围与实际完整验收基线（rc.5 / Windows）；rc.1/rc.3、macOS/Linux 与 0.3.0 未验证。
- **历史公开材料与发行记录**：现有公开树与历史提交仍含早期内部资料，v1.0.2 新增提交与正式包未混入内部报告/审计原稿/证据/真实故事记录/凭据/私有路径；`v1.0.1` tag 曾在创建 Release 前由 `9662166` 修正到 `30539e5`（历史一次性预发布修正），首次发布后默认功能修正经一次性授权再次移动并替换资产；`v1.0.2` 为独立新版本与新 Tag/Release，不移动或替换 `v1.0.1`。历史隐私问题留待 Stage 7，不在本轮删除或改写历史。
- **统计与机制口径**：测试区分本地/公开克隆与 skip 原因；BC 字符数下降标明为请求字符口径（非 Token/费用/普遍性能）；快照身份为内容哈希清单而非密钥签名；账本为唯一事实权威，派生知识/上下文/BC 摘要不是较低级客观事实；写入锁为进程内异步串行化而非跨进程事务或进程级隔离；模块路径与资源位置按正式 tag 校正。

## 快速索引

| 阶段 | 主题 | 关键结果 |
|---|---|---|
| Stage 1 | 规则体系、事实/认知/记忆基础、Formal/Pure | 生产规则 R3 与旧策略升级；9 项真实链缺陷修复 |
| Stage 2 | 动态人物、旅程、资料、分支、归档、删除 | 五分区开局；31 条编号修复（复核后 3 条撤回/改判，保留 28 条）；40 轮真实推演 |
| Stage 3 | 四系统协作、统一上下文、安全边界 | 3 项 P0、6 项 P1、P7/P8；Billion Context 独立性与真实压缩验证 |
| Stage 4 | 原生会话产品化、标题、生命周期、删除边界 | 原生新会话融合、三种开局；独立工作台/旅程列表废弃 |
| Stage 5 | 真实宿主/真实模型验收、准入根因、工程收尾 | 最终候选包（927,620 字节 / 77 文件）真实验证；普通会话隔离；标题/规则/分支/删除；最终 1130 项测试 |
| Stage 6（v1.0.1 发布与修订） | 正式发行、发布后勘误、默认语义修正与发行替换、运行模式不可变修正 | 首次发布 945,351 字节 / 76 文件；v1.0.1 资产后替换为 971,591 字节；语义默认真实验收与模式不可变 UI 验证；v1.0.1 现保持冻结 |
| Stage 6 — v1.0.2 | 最终机制接入、语义整理无用户开关默认运行、并发锁收口与独立发行 | Stage 2 十二项核对（实际运行与未接入/未实现如实区分）；移除语义用户开关/接口/环境变量入口；锁缺陷修复；全量 1143 项（公开 1141/0/2）；v1.0.2 正式发行（76 文件） |
| v1.0.3 | 面向 DSH 0.3.0-rc.4 的最小兼容维护 | `engines.dsh` 精确 `0.3.0-rc.4`，peer 对齐 cordis 4.2.1 / dsh-* 0.3.0-rc.4；运行源码、规则、模式与机制边界不变；rc.4 接口最小适配与自动化回归见「v1.0.3 — DSH 0.3.0-rc.4 最小兼容维护」 |
| v1.1.0 — World Simulation | 独立世界模拟、人物—世界统一因果、Scene Seed、历史叙事证据与真实宿主语义整理 | 冻结 World R2 附录与 R3 装配；rc.4 多段规则误拒修复；NPC 查询契约/缓存与失效；状态来源/撤回、Fork 空集合/快照修复；真实 DSH 调度与截断恢复。全量 1192 项（1190/0/2）；21 个真实主回合与 12 个对照；正式稳定发行 |

## 模块与文件职责索引

| 位置 | 职责 |
|---|---|
| `source/index.js` | 插件服务入口、故事/账本/场景/人物/资料/考虑/分支/删除等核心服务与装配；旧版巨型入口逐步拆分后的总装 |
| `source/store.js` | 故事目录、账本、锁、原子写、完整性、快照与历史证据读取；损坏/缺失 fail-closed |
| `source/agent.js` | `roleplay-lab` 预置 agent：请求装配、准入 pre-step、工具注册、上下文装配与生命周期挂接 |
| `source/client.js` | 预构建客户端 bundle：原生槽位、五分区故事设定、故事侧栏、规则部署提示、Fork 认领横幅、数据维护、Fork/归档/删除交互 |
| `source/plugin-admission.js` / `source/request-admission.js` | 插件准入策略（已知来源、`plugin:<pkg>` 归属、默认白名单、显式 deny、空 allow、提示段/工具/消息过滤）与冻结请求边界只读准入（`llm/stream` 最前校验；拒绝不调用 `next()`、不改消息、不写文件） |
| `source/story-title.js` | 从作者原文派生确定性短标题、标题规范化与比较 |
| `source/opening-materials.js` / `source/material-library.js` / `source/material-tools.js` | 开局资料、授权资料库、检索/读取、版本回执与工具 |
| `source/semantic/*`（`pass.js`、`runner.js`、`model.js`、`resolve.js`、`gate.js`、`scheduler.js`、`autopilot.js`、`protocol.js`、`elastic.js`） | 自动运行的语义整理批次、模型调用与证据闸门、派生知识、调度/自动辅助/弹性预算与失败边界（`lifecycle-probe.js` 已移除；v1.0.2 起无用户开关） |
| `source/context-lifecycle.js` / `source/communication.js` / `source/memory.js` / `source/memory-visibility.js` / `source/evidence-link.js` / `source/speaker-audit.js` | 上下文帧退役、通信渠道、记忆与可见性、证据关联、说话人审计 |
| `source/fork-restore.js` / `source/snapshot-identity.js` / `source/session-send-boundary.js` | 原生 Fork 认领、切点与快照身份、发送边界拒绝 |
| `source/deletion.js` / `source/deletion-adapters.js` | “清理 SEKAI 数据”与“删除故事及所选原生会话”的边界、对账、重试与 fail-closed |
| `source/stage2/*`（`character-state.js`、`consideration.js`、`channels.js`、`jobs.js`、`presence.js`、`residency.js`、`runtime-materials.js`） | Stage 2 动态人物组件：状态/证据、考虑候选、通信、后台任务租约/超时/恢复、驻留与资料。实际接入范围见 v1.0.2 节：`character_consider`、认知/静态目标/驻留进入产品链；状态自动写入、通信渠道/回执、后台 Worker 与后台自主行动/剧情未接入或未实现 |
| 根 `production-rules/`、`source/cordis.patch.yml`、`source/locale/en.json`、`source/sekai-ui/*.webp` | 编译规则运行时（formal/pure/scene-seed + manifest，位于包根 `production-rules/`）、宿主组合补丁、locale 与界面图片资源；`source/rules/` 是开发/测试用合成规则源，不随包分发 |
| `source/test/` | 工程测试（不随包分发）：Stage 1–6 回归、真实宿主夹具、合成卡夹具 |
| `scripts/` | `build-release.ps1`、`check-package.mjs`、`verify-release.mjs`（开发工具，不随包分发） |

---

## Stage 1 — 规则体系、事实/认知/记忆基础与 Formal/Pure

### 新增功能与机制

- **Formal / Pure 双模式**：Formal 支持作者角色与主视角；Pure 无固定视角，按第三人称公共连续历史推演。共享规则流水线中 Pure 不再携带 Formal 专属表述（回球/刻度/作者操控角色/戏剧节点等）。
- **生产规则 R3**：`author-production-r3-2026-12-15@2026-12-15.r3`；安装包仅携带编译后的 `formal.runtime.txt`、`pure.runtime.txt`、`scene-seed.runtime.txt` 与 `manifest.json`，研究原稿不随包分发。
- **规则策略与升级**：识别 `production-r2`、`production-beta1` 与 `production` 旧策略并升级；旧规则部署前备份到 `dataDir/rule-backups/…`，`rule-upgrades.jsonl` 留痕；故事状态与场景逐字保留；`ruleBaselineStatus: rule-upgraded` 与 `ruleUpgradeHistory` 记录来源。默认策略 `production-r3`。
- **事实与证据基础**：Append-only Ledger 与哈希完整性保护；作者确认事实、候选事实、事实撤回与修正；客观事实/主观信念/误信/听闻/秘密/未知区分；证据关联；损坏数据安全拒绝。
- **人物认知与可见性**：`CharacterView` 独立知识边界；人物只依据自身可见信息行动；秘密不自动成为共同记忆；传闻、误解与真相分离。
- **动态人物与场景基础**：核心人物卡、在场/离场、场景 `present`、`viewpointCardId`、离场核心角色目标投影、人物状态与关系；出现、离场、回归不靠强制行动伪造。
- **语义辅助默认关闭（Stage 1 历史状态；Stage 6 已按作者裁定改为默认开启，见「Stage 6 默认功能修正与发行替换」）**：每个故事的语义后台辅助默认不启用，未开启时不会自动调用模型或写入派生知识。开启或修改后台认知模型设置需显式 `confirm:true`；证据完整时只生成可失效的派生知识（不写事实账本），预算内无完整证据时拒绝，不静默补全。
- **语言告警**：逐回合语言/规则告警，经会话 dock 的 `StoryTurnWarnings` 展示，而不是只存在于工作台挂载时。
- **资料与身体卡**：人物卡、身体卡、资料读取与引用；资料读取不等于人物出场，也不等于作者确认事实。

### 重要架构迁移

- 旧规则原稿（总则 v6.x、指南、调用表、场景种子卡）→ R3 编译运行时三文件 + manifest 清单；规则包身份成为部署/校验/发布锁的硬约束。
- 规则策略从“单文件/全量覆盖”迁移为“manifest 清单 + 备份 + 升级记录”；非空、未知或损坏规则目录不覆盖。
- 人物视角从“取 cast 首卡”迁移为显式 `story.viewpointCardId`（Pure 无固定视角）。

### 已修复 Bug

| 症状 | 根因 | 解决 |
|---|---|---|
| 含 UTF-8 BOM 的角色卡名称变成 `\uFEFF# 角色卡：…`，破坏在场匹配、目标投影、说话人审计与侧栏展示 | `parseCard` 未剥离 BOM | 仅在解析标题时剥离 BOM；卡片 `raw`/SHA-256 不变 |
| Pure 故事把首张核心卡当视角写进侧栏与 Prompt meta | 旧代码以 cast 首卡冒充视角 | 严格读取显式 `viewpointCardId`；Pure 无固定视角 |
| 快速开局写入城市/时间后，核心角色被误标离场 | 空 `present` 被当成“作者确认无人” | “已确认场景但未列出在场名单”不判定任何核心角色离场，不阻断 Standing |
| 场景把未确认地点写成已确认地点 | 开局字段缺省被当成确认 | 未确认字段保持未确认 |
| UI 核心卡数量误标“在场角色” | 统计口径混用 | 区分核心卡数量与在场名单 |
| 离场核心角色目标投影丢失 | 投影只覆盖在场名单 | 独立离场目标投影 + 预算约束 |
| 语言/规则告警在工作台挂载时可见、会话中不可见 | 告警仅挂在旧工作台 | 会话 dock 挂载 `StoryTurnWarnings` |
| 旧规则/旧包升级、部署、包检查、文档与发布锁不一致 | 多入口规则身份 | 统一 manifest/策略/备份/锁校验 |
| Pure 规则残留 Formal 表述 | 共享模块未清理 | 编译器新增 Pure 残留扫描（真回球/回球点、刻度、作者操控角色、戏剧节点），R3 运行包重新编译并通过 |

### 重要设计决策与边界

- **Formal 与 Pure 的规则边界互不污染**：Formal 的作者角色/主视角与 Pure 的第三人称公共历史分开；共享机制不等于共享规则表述。
- **不实现 `pending_beat`、动态意图状态机、自动心理事实写入**；不强制 NPC 主动行动；人物独立性通过认知、关系、目标与自主考虑实现，而不是强制剧本。
- **作者意图不等于人物选择**：人物可以拒绝、误解、偏离作者期待；但必须建立在自身可见依据上。
- **资料读取 ≠ 出场 ≠ 事实确认**；只有账本中经过确认的事实才具有客观世界权威。
- **语义辅助默认关闭（历史决策；Stage 6 改为默认开启、可显式关闭）**；修改后台模型设置需显式确认；不确定时拒绝写入派生知识，而不是猜测；派生知识不提升为账本事实。

### 验收结果（历史基线）

- 阶段内工程测试：770 项，761 通过、9 项因历史夹具缺失失败；历史缺件（`bound.mjs`、`corpus/cases.json` 等）**不伪造、不计为通过**。
- 真实用户链：Pure 4 轮、Formal 4 轮（Formal 第 3 轮 2 次资料工具 search+read）；规则包硬件校验、旧规则升级、备份回退与 1214 角色卡 BOM 解析均已验证。
- 未做全人物 40 轮质量验收（留待 Stage 2 及之后）。

---

## Stage 2 — 动态人物、旅程与长期记忆

### 新增功能与机制

- **单界面五分区开局**：背景历史、开场、时间与地点（城市/时间/原作时间点）、世界补充、人物与资料（外置资料及读取要求）；综合 Prompt 由五区与作者角色/视角/资料要求组成；空分区不提交、Placeholder 不入正文、混合合并。
- **原生图文**：宿主文件、拖拽、粘贴；预览/排序/移除；图片说明；原生图片内容块；附件 id 为 SHA-256；参考信息不是事实。
- **资料工具与授权**：仅已绑定 SEKAI 会话可用 `sekai_material_search` / `sekai_material_read`；自然语言读取要求触发“先检索再读取”；授权目录持久化、受限检索/读取、版本回执与派生帧 revision；同版本不重复采纳；生成前快照与资料采纳在同一写锁内。
- **动态人物**：核心卡、Runtime Small Card、逐人物状态/关系/情绪/目标/习惯、在场与离场、长期缺席与回归、人物考虑与自主行动；资料更新与身份连续性。
- **官方 Fork**：以宿主 `messageSeq` 与生成前 State/Scene 快照绑定精确前缀；资料切点隔离；不可变资料哈希复用；证据不足时要求分别确认 State 与 Scene；幂等认领。
- **归档/恢复/删除**：归档为可恢复软删除（保留目录/账本/快照/会话）；“仅删 SEKAI 资料”保留原生聊天与外部原始资料；“删除故事及所选原生会话”按明确选择逐项核验、可重试；删除能力缺失时阻断。
- **安装体验**：首启规则缺失诊断、用户确认部署、不覆盖非空/未知目录、完整性校验后重载、分支自检结构化原因、损坏会话仍可管理。
- **会话生命周期**：故事与原生会话绑定、重启恢复、多工具多 Step；标题标识 `[SEKAI·formal]` / `[SEKAI·pure]`（后续 Stage 4/5 改为作者可见短标题与原生同步）。
- **长期记忆与上下文**：记忆索引、检索、证据关联、人物可见性、事实撤回后的记忆失效；上下文帧复用、退休与 revision；语义整理与派生知识；后台任务租约与恢复。

### 关键架构迁移

- 开局从“多步向导/独立工作台”迁移为“单界面五分区 + 综合 Prompt”，并最终在 Stage 4 并入原生新会话。
- 资料目录与版本引用从零散路径参数迁移为持久化授权目录 + 受限检索/读取 + 版本回执 + revision。
- 官方 Fork 从“继承当前最新状态”迁移为“精确前缀 + 生成前快照 + 资料切点隔离 + 证据不足要求确认”。
- 删除从直接删除改为“范围明确 + 能力探测 + 逐项核验 + 部分失败重试”；Stage 4/5 进一步与原生会话生命周期对齐。
- 人物卡/身体卡/资料更新采用版本与身份绑定，重新采纳旧版本时以当前绑定为准，历史版本保留为证据。

### 已修复 Bug（开发候选内部回归，31 条编号修复；复核后撤回/改判 3 条，保留 28 条）

**工具调用与资料读取（6）**

1. 每步重复注册工具导致失败 → Agent 创建/恢复时注册一次。
2. 工具注册晚于工具表冻结 → 提前注册。
3. `INVALID_TOOL_OUTPUT`（undefined 输出）→ 清洗输出。
4. 中英文前后缀/版本命名解析失败 → 统一解析规则。
5. 自动采纳绕过快照事务 → 在同一写锁内创建快照。
6. 授权目录新增不刷新 → TTL 刷新与扫描。

**开局与上下文装配（6）**

7. 图片 note/section 未进入请求 → 统一装配。
8. 图片分区硬编码 → 按分区渲染。
9. 部分分区缺图片按钮 → 统一附件入口。
10. 城市/世界补充重复装配 → 去重。
11. 来源漂移误报 → 与本轮实际装配比较。
12. 压缩后开局世界上下文失效 → 独立持有世界上下文并在后续轮次重注入。

**官方历史分支（9）**

13. 幂等检查读错字段/短路 → 修正认领状态判定。
14. 自检失败态为空、无原因 → 结构化失败原因。
15. 缺快照确认后空账本假成功 → 拒绝并分别确认 State/Scene。
16. 账本继承父身份/整对象展开快照 → 白名单字段 + 继承标注。
17. 目录恢复非原子 → 临时目录 + rename + 回滚 + 锁。
18. 未闭合切点/多父候选 → 拒绝或取最近祖先。
19. 只读视图入口/口径不一 → 统一只读口径。
20. 无已提交轮次时无解释 → 结构化原因。
21. 开局哈希导致分支全回合拒绝 → 快照含则校验；不含则用不可变哈希证明，否则移除并标记历史不可用。

**故事生命周期与数据安全（7）**

22. `row is not defined` 导致删除不可用 → 修复作用域与路径。
23. rc.5 核心无 `deleteSession` → 通过 archive-manager 扩展适配与能力探测；缺失时阻断（Stage 5 起明确该能力属于适配器而非 rc.5 原生能力）。
24. 已有删除任务时“仅删资料”走错流程 → 任务类型隔离。
25. 重复删除返回 400 → 墓碑幂等“已完成”。
26. 删除锁重入/部分失败无法续做 → 锁与断点续做。
27. 归档恢复后旧删除任务残留 → 失效旧任务。
28. 损坏会话不可管理 → 可读原因 + 保留清理入口。

**安装与界面（3）**

29. 主视角回填/回退第一张卡 → 使用真实字段，不猜测。
30. 额外规则文件无提示 → 按 manifest 清单提示。
31. 资料人物计数不刷新 → 实时状态刷新。

**复核后撤回或改判（3，不计入修复数）**

- 世界文件重复重写：实际为幂等/必要写入，非缺陷。
- “开始旅程无响应”：脚本选择器问题，非产品缺陷。
- 归档不立即删除：有意的可恢复软删除，非缺陷。

### 设计决策与边界

- **人物自主行动不是强制 NPC 行动**：是否主动行动由人物目标、处境与模型判断决定；不引入每回合强制事件。
- **动态资料采纳不等于事实**：采纳只建立资料引用与版本；人物出场、事实确认仍需各自证据。
- **分支需要人工确认**：证据不足时不能自动选择 State/Scene；缺失快照必须分别确认，不能用父故事最新状态冒充切点。
- **删除范围最小化**：不主动删除外部 Memory、Billion Context、第三方便签或用户源资料；只处理 SEKAI 数据与作者明确选择的原生会话。

### 验收结果与限制

- 8 个候选包迭代；审计 20 条编号（编号数不等于全部为缺陷或修复数）；3 个修复批次。
- **40 轮真实推演**：Formal 父线 18 + Formal 官方分支 12 + Pure 独立故事 10（约 94 次请求）。
- 4 项发布前补验：真实视觉理解通过；自然语言读取 3 步 2 读通过；真实压缩后连续性 13%→5% 通过；删除范围部分通过（前候选全链路；最终候选确认框未自动点击，人工确认步骤未自动化）。
- 测试：759 项，751 通过、8 项历史夹具无法执行（不伪造、不计通过）。
- 已知限制：模型可能不调用资料工具；图片理解依赖模型/Provider；宿主版本变化可能导致 Fork/删除能力差异；分支需人工确认；删除能力依赖宿主/适配器；不宣称“真实意识”或人物连续性全面提升。

---

## Stage 3 — 协作性、统一上下文与安全边界

### 四系统职责与权威

| 系统 | 职责 | 不做什么 |
|---|---|---|
| **故事账本/事实** | 客观事实、候选事实、撤回、修正、作者确认；唯一事实权威 | 不把语义猜测、模型摘要或传闻直接写成事实 |
| **Memory** | 来源化经历、召回与证据关联 | 不把 semantic heard 当作 confirmed；不替代账本裁决事实 |
| **动态人物** | 完整卡/小卡/人物状态/关系/情绪/目标 | 完整卡人格是最高人物权威；状态不是世界事实；小卡不是事实权威 |
| **上下文生命周期** | 活动帧、revision、hash、当前装配与退休 | 以 live `cardIds` 与活动帧为准，不裁决事实真伪 |
| **Billion Context** | 会话历史压缩、摘要与检索 | 只处理会话历史；不进 SEKAI 权威；不替代账本、人物认知或资料可见性 |

### 修复与收口

**P0（3）**

| 项 | 症状/风险 | 根因与解决 |
|---|---|---|
| P0-1 | 秘密经 turn 摘要/旁白进入不知情角色的记忆与 consideration | 叙事摘要/旁白被当作可传播经历；修复后摘要与旁白只作叙事来源，不进入人物亲历证据；记忆写入与 consideration 读取两端都执行可见性过滤（`stage3-p0-1-secret-narration.test.mjs`） |
| P0-2 | Fork 快照切点错误/继承未来状态 | 快照身份未绑定，切点可以越过分支点；引入 `snapshot-identity.js` 与切点/证据校验，未来状态不继承（`stage3-p0-2-snapshot-identity.test.mjs`） |
| P0-3 | 归档后仍可写入、场景半写 | 归档与写入无共同守卫、场景写入非原子；归档/删除状态参与写入守卫，场景原子写与回滚（`stage3-p0-3-archive-write-guards.test.mjs`） |

**P1（6）**

- **P1-1 撤回操作与词面绑定**：撤回必须绑定明确事实/词面，不得按模糊语义误撤；撤回后记忆/派生知识失效可追踪。
- **P1-2 损坏账本 fail-closed 与 ID 安全**：损坏/截断账本拒绝继续写入；ID 生成与校验避免冲突/越权引用。
- **P1-3 长正文中间事实检索与恢复**：长正文中间段落事实可定位、恢复，不因正文截断丢失关键证据。
- **P1-4 召回分类、候选预算与重复占位**：分类与预算受控；重复项不占位、不挤掉有效证据。
- **P1-5 semantic heard 与 Fork 分支连续性**：派生“听闻”不跨分支污染；Fork 后语义状态按分支切点恢复。
- **P1-6 后台任务超时、租约与恢复闭环**：任务超时释放租约，崩溃后可恢复；避免永久占用或静默丢失。

**其它修复**

- 重新采纳人物资料后旧版本仍可能留在当前绑定 → 以当前绑定/版本为准，旧版本只作历史证据。
- **P7**：旧开场快照 id 不再被当前写入口接受（仅 live cast），避免旧快照覆盖当前人物集合。
- **P8**：考虑视图联系人/频道枚举收窄，需显式 `contactChannels`，避免默认暴露全部频道。

### 架构迁移与决策

- 权威关系：**账本（事实的最终权威）**、语义派生知识（可失效的派生视图）、上下文装配与 BC 摘要（会话历史层）。派生知识不是“较低级客观事实”，BC 摘要也不是事实；三者不能反向覆盖账本。
- 语义“heard”与人物亲历/确认事实分离；Fork 后语义状态随分支隔离。
- 快照身份为内容哈希清单与继承声明（`snapshot-identity.js`、`writeSnapshotManifest`），用于 Fork 恢复与写入口核验；**不是密钥签名或加密**；缺少证据时 fail-closed。
- 写入锁是进程内异步串行化（`withStoryWrite` 的异步上下文重入 + promise 链、`withBindingWrite` 全局链），用于同进程写入排序，**不是跨进程锁、分布式事务或进程级隔离**；归档/删除状态是写入前置守卫的一部分，不再依赖“UI 不提供入口”来保证安全。
- 不引入 BC 作为必需依赖；BC 用于压缩时，SEKAI 仍保留完整卡/小卡/Memory 与事实权威。

### 验收结果

- Gate 1：147/147；P1：574/574；B1/B2：50/50。
- 全量：950 项，941 通过、9 项历史夹具无法执行（`bound.mjs` 等缺失，不伪造、不计通过）。
- **A7 真实 rc.5 + BC 0.1.219 压缩补验**：nudge → compress 后请求字符 135,924 → 78,290（messages 105,619 → 47,985；tools 30,231 固定；字符口径，约 −42.4%，**不是 Token、费用或普遍性能指标**）；摘要 3,115 字符未独立注入，但保留在助手 compress 工具参数内；压缩后 Stage 2 完整卡/小卡/Memory 仍在。这是受控条件下的单次测量，不代表所有模式组合或所有会话的收益。
- 独立 Reviewer 结论：Stage 3 收尾 PASS（历史阶段结论，最终验收以 Stage 5/6 为准）。
- 限制：缺失历史夹具不补造；BC 版本与注入位置变化可能影响协同效果，需要按实际宿主复验。

---

## Stage 4 — 产品化与原生体验

### 核心迁移：原生新会话融合

- 故事管理与交互全面并入 DSH 原生会话：
  - 保留原生输入框、模型/思考强度、附件工具栏、会话列表、历史与分支。当前原生会话界面**不提供 Team/智能体协作切换入口**；旧工作台中的 Team 开关只存在于未挂载的旧组件，不是当前已交付功能，SEKAI 也不额外增加该入口。
  - 仅通过公开槽位增加：`DSH Sekai Simulator` Agent 选择、Formal/Pure 切换、“开始新故事”、“故事设定”五分区、故事信息侧栏、故事标记与「故事」入口。
  - 取消独立综合 Prompt 入口与常驻标题输入框；原生主输入承担完整 Prompt；标题随 `session/title` 同步。
- **三种开局路径**：
  1. 仅原生完整 Prompt 自动绑定（自动创建/绑定故事）；
  2. 仅结构化五分区 +「开始推演」；
  3. 结构化五分区 + 原生首条消息（共用现有装配与原生链路，原生消息保持为真实作者消息）。
- **标题**：由作者开局原文第一句可读子句派生短标题，经宿主 `sessionTitle.rename` 钉为 `user` 来源；忽略 fallback 回写；宿主自动 fallback/Provider 标题不再覆盖；作者手动 `user` 重命名后以宿主标题为准；标题不混入分区标签、不截断半句。
- **生命周期**：
  - 原生新建/切换/Fork/归档/恢复/Rewind 均走宿主能力；
  - 本插件不建设独立故事列表、归档、恢复或分支管理界面；
  - 不依赖 `dsh-archive-manager`；第三方适配器仅作为可选删除能力来源；
  - 设置页保留低频“故事数据维护”（“清理 SEKAI 数据”：先封存再只删 SEKAI 自身数据）；
  - 删除“故事及所选原生会话”在删除 API 不可用时 fail-closed 阻断并保留任务。
- **删除边界**：rc.5 核心没有公开的永久删除会话 API；该能力属于适配器而非 rc.5 原生能力；不直接删除宿主原生会话文件。

### 修复

| 症状 | 根因 | 解决 |
|---|---|---|
| 世界补充内容重复装配 | 原生输入与结构化世界补充未对齐 | 统一装配入口按来源合并 |
| `placeTime` 遗漏 | 原生融合后结构化字段丢失 | 统一字段映射与装配 |
| 自动绑定强制改写标题 | 绑定时总是 rename | 只在确有作者原文标题时固定；尊重已有 `user` 标题 |
| 混合路径结构化图片静默丢失 | 结构化图片与原生消息无法桥接 | 阻止直接发送并提示改用「开始推演」或移除图片（不静默丢图） |

### 废弃设计（不要恢复）

- 独立故事工作台 / 旅程管理页 / 左侧“开启旅程” / 手动综合 Prompt 输入框 / 标题常驻输入框。
- 自建故事列表、归档、恢复、分支管理 UI。
- 强制依赖 `dsh-archive-manager` 或第三方删除插件；自建删除适配作为默认路径。
- 旧版“开始旅程”脚本选择器/多步向导口径。
- 旧规则原稿与旧策略作为默认运行规则（仅保留兼容识别与备份升级）。
- `source/cards` 合成测试卡随包分发（Stage 6 完成移除）。

### 验收与限制

- 候选包通过真实 rc.5 宿主验证原生新会话、三种开局、标题、归档/恢复、删除边界与资料桥接限制。
- Stage 4 收尾时真实模型未在完整产品 UI 中执行（当时受凭据/环境限制）；该缺口在 Stage 5 的隔离宿主上以真实 Provider 与正式规则补齐（Formal 多轮、Pure、图片与 BC 压缩续写），但样本仍有限，不构成对所有模型/题材的保证。
- 混合“结构化图片 + 原生首条消息”仍无桥接，保持显式阻止而非静默丢图。
- 未执行 commit/push/tag/Release；发布与公开仓库治理留待 Stage 6。

---

## Stage 5 — 真实宿主/真实模型验收与工程收尾

### Round 1：工程质量审查与 Debug（S5-001～S5-020）

- 独立复核 Round 0 静态审计 20 条，修复确认项：删除任务并发丢失、重试断点、仓库损坏；权威账本读取错误分类；语义批次日志容错；插件准入命名空间豁免与空 allow 语义；认知新鲜度与资料证据读取。
- 补足动态人物、通信、人物状态、资料采用、分支恢复、记忆、语义调度、上下文生命周期与后台任务调用链审查，并做局部精简与有测量依据的效率优化；未新增产品功能、未改动已验收 UI、未改变核心契约。
- 发行包补齐 beta.3/beta.4 公告链接；`check-package --tarball` 改为逐字节核对包内普通文件与工作树（仅允许根 `package.json` 的 pack 末尾换行规范化）。
- 真实模型推演、完整产品体验与效率验证留待 Round 2。

### Round 2：旧机制、准入与产品缺陷

**旧机制 7 项**

| 症状/风险 | 根因 | 解决 |
|---|---|---|
| 历史账本缺失/为空仍继续 | 账本历史证据未强制 | `store.js` 增加 `ledgerHistoryEvidence`/`assertLedgerInitializable` fail-closed；工件计数仅统计 post-ledger-commit，排除 semantic queue/log |
| 语义正文损坏仍通过 | `passRevision` 未纳入校验 | `passRevision` 纳入 verifyPass；正文完整性失败即拒绝 |
| 语义截断后状态不一致 | 截断与提交未同事务判定 | 截断视为安全失败并回滚/拒绝提交 |
| 删除重试对账不一致 | 部分失败后状态漂移 | 逐项对账、幂等墓碑、断点续做 |
| 资料索引损坏被覆盖 | 读失败后重建覆盖原 bytes | 损坏时保留原始 bytes，报 `E_MATERIAL_LIBRARY_CORRUPT` |
| 伪造 `ran` 仍推 coveredSeq | 仅看运行标记 | `coveredSeq` 必须要求 `verifyPass` |
| 定时语义任务后知识未重建 | 调度与知识重建脱节 | 任务完成后重建并校验 |

**真实宿主插件准入**

- **根因 D1**：首步工具表在 agent 钩子挂接前冻结，导致 17 个 `mnemon_*` 工具泄漏到首步；改为按 `agent.ctx.tools.definitions(agent)` 视图收窄，并在 `created`/`inbox`/`tools.change` 晚注册时重新收窄。
- **根因 D2**：mnemon lifecycle 在 pre-step 的 `next()` 之后追加消息并落盘；SEKAI 若只在 pre-step 前过滤会漏掉。修复：准入 pre-step 经 `internal/dispatch` + `agent/created` + `agent/inbox/claimed` 提升到钩子最外层；`next()` 后再次过滤 mnemon 追加消息，过滤后再落盘；mnemon lifecycle 保持默认开启。
- **own sources 放行**：`roleplay-lab/context`、`roleplay-lab/context-retired` 不再被误判为未知贡献（修复 beta.4 首回合 `E_ADMISSION_IMMUTABLE_REQUEST`）。
- **`kind:plugin:<pkg>` 归属**：归因到已知第三方包；显式 deny 优先；空白名单剔除全部可归因贡献；损坏配置按最窄集合 fail-closed。
- **prompt-inject 已知来源**（`user:prompt-inject`）与 `toolPrefixes`/`promptPrefixes` 策略；提示段、工具、插件消息按归属过滤。
- **普通会话隔离**：非 `roleplay-lab` 预设会话（standard 等）完全不进入准入、资料工具、开局与绑定路径，其 mnemon 消息与工具保持原样；修复“标准会话被全局 `llm/stream` 兜底误伤 `E_ADMISSION_IMMUTABLE_REQUEST`”。
- **归因边界**：`billion-context`、`dsh-ai-exporter` 默认授权，但其注入没有稳定归因段名；排除需禁用/卸载或显式 `promptPrefixes`/`toolPrefixes`，不能只靠空白名单。无 source/裸 kind 的全局 hook、全局 fetch 与模型流拦截不在可识别范围；**不宣称进程级隔离**。

**产品与生命周期缺陷**

- **规则未部署静默阻塞**：dock 显示缺失/未知提示 +「确认部署公共规则」+ composer 阻断；服务端 `startError` 改为可见报错（`SEKAI 故事尚未准备完成：…`），不再静默 blocked；损坏 manifest 报 `E_RULE_INTEGRITY`。
- **标题**：`story-title.js` 确定性短标题；`sessionTitle.rename` 固定 `user` 来源；忽略 fallback 回写；手动 `user` 重命名同步；`stage5-r2-title.test.mjs` 覆盖。
- **Fork 未认领**：会话内 `ForkClaimBanner` 提示 + 核对并认领；缺证据/歧义 fail-closed；服务端 `E_SEKAI_FORK_UNCLAIMED` 可见拒绝；seeded/claimed 子会话跳过误开新旅程。
- **`character_consider` ID**：完整 ID 或唯一前缀（≥8）可解析；未知/歧义错误列出可用 ID+姓名；`stage5-r2-consider-id.test.mjs`。
- **语义年龄钟**：`autopilot.js` 延迟截断为 0 后仍挂 0ms 定时器，避免永久丢失；`elastic.test.mjs` 偶发根因修复。
- **生命周期探针**：删除 `source/semantic/lifecycle-probe.js` 与 import，符合“无探针”契约。
- **删除**：rc.5 无公开删除 API 时“删除故事及原生会话”fail-closed 阻断；`deleteSession` 不可用不阻断“清理 SEKAI 数据”。

### 夹具最终处理

- 历史缺件 15 个文件 / 8 组（`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`truth-conflict-extension.json`、`fixture/m8c-story-beats.json`、9 份历史 wire 等）**不伪造**，相关历史回归登记为无法执行或显式 skip；`scene-presentation.test.mjs` 的 M8-H 为显式 skip（9/9 份历史 wire 原始证据缺失）。
- 可等效验证的夹具转为合成等价物；`production-rule-fixture` 由 legacy 规则逐字节恢复；合成测试人物卡迁至 `source/test/fixtures/cards/orin.md`（Stage 6 从运行包移除）。
- 测试从 1128 增补到 1130，全部新增回归为确定性测试；缺失夹具不被算作通过。

### 最终验收结果

- **自动化回归**：1130 项 / 24 套件，1129 通过、0 失败、1 显式跳过（M8-H 历史 wire 锚点）。
- **真实宿主与真实模型验证（隔离 rc.5 / Windows，Stage 5 最终候选包 927,620 字节 / 77 文件）**：
  - 普通非 SEKAI 会话：发送成功；工具表 48 个（含 17 个 mnemon 工具，未被误裁剪）。
  - SEKAI 新会话：规则未部署提示 → 部署 → 阻断 → 首轮真实模型成功；无 `E_ADMISSION`；工具表 4 个（`character_consider`、`sekai_material_read`、`sekai_material_search`、`working_directory`），实际 2 次 `sekai_material_search`；标题「停在六点」来源 `user`；mnemon 默认开启、不泄漏、不阻塞（D1/D2 在真实宿主验证）。
  - Formal 真实模型成功；Pure 真实模型成功并进入 `pure` 轮；图片真实模型成功：作者消息含原生图片内容块，模型识别了图片的主要视觉特征（铜色表圈、米白表盘、12/3/6/9 粗条刻度、斜向刻度与指针），并给出“约 6:40”的时间估计——该读数为模型估计，不能视为与原图完全一致。
  - 规则部署首启提示/部署/阻断、标题生成与重命名、Fork 未认领可见报错→认领→ledger 1→2、归档/恢复、删除 fail-closed、规则 manifest 损坏可见报错均在真实宿主验证。
- **Billion Context 真实压缩复验**：BC 0.1.219 + Stage 5 候选包真实模型下共执行 4 个作者轮次（开局 + 3 轮续写），第 2 个续写轮触发 3 次受控压缩（foldRequests=3 / foldAcks=3）；压缩后故事连续性保持、摘要未提升为事实，最终报告判定 PASS；限制见 BC 报告（单场景、无多场景统计因果外推）。注意此处的 135,924 → 78,290 请求字符口径来自 Stage 3 的受控测试，与此轮真实模型证据不是同一实验。
- **Stage 5 最终候选包**：白名单构建（77 个文件，仍含合成测试人物卡 `source/cards/orin.md` 与 `ensureLayout` 自动播种）；`check-package --tarball`、`verify-release` 实算字节/SHA 通过；含运行时源码、规则包、许可证、文档与资源；不含测试规则、其他夹具、测试源码、报告、凭据、沙箱数据、旧包。Stage 6 移除合成测试人物卡后重建为 76 文件正式包（945,351 字节）；正式包上重新执行全量单测、包检查、干净克隆与隔离安装/启动冒烟，**未在正式包上重新跑全部真实模型链路**（真实模型/BC 证据来自 927,620 字节候选包）。
- **结论**：Stage 5 最终交付 **PASS**（历史补充报告结论）；实际残留限制见下。

### 已知限制与未覆盖边界

- 真实模型证据覆盖有限：Formal 单场景多轮、Pure 与图片各一轮、BC 复验单场景（4 个作者轮次，第 2 个续写轮 3 次受控压缩）；不构成 40 轮全人物质量或统计显著性结论。
- 删除“故事及原生会话”依赖适配器/宿主公开 API；rc.5 核心缺失时 fail-closed；不直接删原生会话文件。
- 插件准入只能处理可归因贡献；无法归因的全局 hook/fetch/流拦截不在范围；不宣称进程级隔离。
- 混合“结构化图片 + 原生首条消息”仍无桥接（显式阻止而非丢图）。
- 历史缺件夹具未恢复；M8-H 1 项 skip 保留；缺失夹具相关历史回归不计为通过。
- 旧开发交接/维护文档与部分历史报告已过时；由本 `CHANGELOG.md` 与 `README.md` 取代。
- 长期故事不承诺无限上下文、绝对不遗忘或人物独立性可量化提升；图片理解与推演质量依赖模型/Provider。

---

## Stage 6 — 公开发布工程化与清理

### 发布前清理

- **移除合成测试人物卡**：`source/cards/orin.md`（Phase 1 合成测试人物）从运行包迁出到 `source/test/fixtures/cards/orin.md`；`ensureLayout` 不再向数据目录自动部署任何测试卡；`source/cards` 目录从包与运行源码中取消；`package.json` 不再包含 `source/**/*.md`。
- **防回归**：`check-package` 禁止 `source/cards/`、`/cards/*.md|txt` 路径以及 Phase 1 卡片标记与合成测试人物内容文本；新增 Stage 6 发布清理测试；包内仅保留必要运行源码/资源、编译规则、宿主配置、安装说明、README、CHANGELOG 与许可证。
- **扫描其它测试材料**：`source/rules`（合成测试规则）、`source/test`、`fixtures`、`probes`、`corpus`、`validation`、`scripts`、内部报告均不入包；根 `package.json` 白名单与 tarball 白名单双向校验。
- **不改变功能与规则**：仅清理资源与打包边界；生产规则包、运行机制、UI 契约不变。

### 文档收敛（按作者最终裁定）

- **取消独立开发交接文档**：不建立 `docs/DEVELOPMENT_HANDOFF.md`、`docs/ARCHITECTURE.md`、`RELEASE_NOTES_1.0.1.md`；各 Stage 重要成果统一沉淀至本 `CHANGELOG.md`。
- **README**：以作者确认的完整产品介绍（逐字保留）为正文，追加真实界面截图、下载与安装、两种模式、兼容性与升级、文档与开发入口；链接 `CHANGELOG.md`、`docs/INSTALL.zh-CN.md` 与产品介绍独立页面 `docs/SEKAI_Simulator_Introduction.html`。**发布后在线修订**：作者认为初始 README 对使用指南、工作原理、兼容与协作说明不足，要求将 `main` 上的 README 扩充为完整产品主页（导航、核心功能、工作原理、Formal/Pure、安装升级、快速开始、人物与资料、长期故事、BC/插件、FAQ、限制、版本与相关项目）；该次修订只改 `main` 在线文档，正式包内 README 保持发行时快照。
- **GitHub Release**：v1.0.1 初始发布正文为面向用户的版本摘要（六项要点 + 安装/校验/边界）；**发布后在线修订**：作者要求将现有 Release 正文扩为详细版本更新公告，按功能领域说明“旧版/候选的问题或行为 → 具体变化 → 对用户的影响”，覆盖规则、事实/认知、动态人物、资料、Memory/语义、上下文、BC、UI 重构、生命周期、插件准入、数据完整性、具体 Bug 修复、已移除设计、官方发行、升级兼容、验收与限制、下载校验与相关链接。Release ID、tag 与三件套资产均未改动；不向仓库新增独立 `RELEASE_NOTES_1.0.1.md`。
- **发行记录（历史）**：`v1.0.1` tag 首次推送指向 `9662166`，随后在创建 GitHub Release 前经用户授权修正到 `30539e5`（`9662166..30539e5` 含 CHANGELOG 行尾空白、INSTALL 文字与最终包锁/SHA 更新）；main 未改写，仅 fast-forward。正式 Release 创建后，tag 与三件套资产保持不可变。该预发布移动属于历史一次性修正，不改变“正式发布后不移动 tag、不替换资产”的原则；公开文档不复述安全拦截操作细节。
- **内部工程资料**：历史报告、审计原稿、测试证据与旧草稿暂时保留在开发环境，等待 Stage 7 统一处理；本阶段不擅自删除，也不将其混入安装包。
- **AGENTS.md** 更新为当前公开维护指针（版本、环境、测试/构建/校验命令、CHANGELOG 优先、禁止恢复废弃设计、内部资料边界）。

### 发布工程化

- 修复 `scripts/build-release.ps1` 在 Windows PowerShell 5.1 下把 pnpm/Node 的 stderr 提示误判为终止错误的问题（仅以退出码判定失败）；构建锁 `build` 标记 `stage6`。
- 发布链：`pnpm pack` → `check-package --tarball`（白名单 + 逐字节比对）→ 实算字节/SHA → `SHA256SUMS.txt` + `release-lock-1.0.1.json` → `verify-release` → Git 提交/推送 → `v1.0.1` tag → GitHub Release 资产 → 独立下载复算 SHA-256。
- 公开仓库安全：仅提交运行源码、测试（公开仓库允许）、公开文档、截图、发布脚本与正式包；不提交内部报告、审计原稿、真实故事记录、凭据、沙箱数据、历史候选包。历史提交中的旧材料不做 force push/历史改写；若发现历史隐私风险单独报告。
- 正式安装包**不包含**：内部开发报告、审计原稿、测试证据、私人资料、旧候选包、测试卡/规则、调试脚本、凭据或私有路径。
- 发布范围边界：不发布 DSH Market、不升级宿主、不进入 Stage 7 清理、不开启 v1.0.2；正式 DSH 环境与用户数据不做改动；作者自行下载与安装。

### 最终验收与产物（首次发布记录，随后被修正版替换）

- 初始发布包（`local-dsh-sekai-simulator-1.0.1.tgz`，76 个文件，945,351 字节，SHA-256 `0b9e2b6ae3186b9e3f74442bf2aaaff05a67d2cec894e3d04b4a2976873286df`；已归档于开发环境并停止作为公开下载）：`SHA256SUMS.txt`（102 字节，SHA-256 `d4742f6ccb2246de1be0b04e2445f89f780c6b89375b363869e55f0233d0a553`）与 `release-lock-1.0.1.json`（865 字节，SHA-256 `cf74cc74f44b2196b75e03271c6d404ca7995a0b262f3b927c008aec0f9412c8`）随 GitHub Release v1.0.1 首次发布；独立下载复算与 Release 资产 digest 一致。
- Tag 与 Release：`v1.0.1` tag 对象 `2ed9919e84ecd65960f5691b07c89117d61a14d2` 解引用到 commit `30539e5b2981de97b243adc0474e3b25c4f8226c`；GitHub Release v1.0.1（release databaseId `488750173`，publishedAt `2026-12-19T03:45:23Z`，非 Draft、非 Pre-release）与该 commit 对应；`package.json` 版本 `1.0.1`、规则清单 `author-production-r3-2026-12-15@2026-12-15.r3`。
- 回归：最终源码下全套 1130 项 / 24 套件 / 1129 通过 / 0 失败 / 1 显式跳过（本地开发树含作者规则夹具）；公开克隆不含该 gitignored 夹具时为 1128 通过 / 0 失败 / 2 显式跳过（多出 `R2-FX2` 本地作者规则夹具逐字节等价检查），两种统计均不伪造缺失材料；`check-package --tarball`、`verify-release` 通过；`git -c core.whitespace=cr-at-eol diff --check` 无错误。
- **正式包验证对象**：Stage 6 在最终源码下实际执行的是全量单测（本地 1130/1129/0/1，公开克隆 1130/1128/0/2）、`check-package --tarball`、`verify-release`、干净克隆与隔离安装/启动冒烟（76 文件，无测试卡/规则/故事）；**没有**在 76 文件正式包上重新运行全部真实模型/BC 长链路，相关真实模型、图片与 BC 证据来自 Stage 5 的 927,620 字节候选包。两者通过同一份运行源码与同一规则清单关联，但不能说成同一个包的复验。
- 公开仓库：README、Release、Tag、版本、下载链接与文档交叉链接验证；仓库描述与 topics 更新为 SEKAI Simulator 产品定位。**历史公开树与历史提交仍含早期内部资料**（旧报告/审计摘要等，开发环境决定保留至 Stage 7 处理）；本次新增提交与正式包未混入内部报告、审计原稿、测试证据、真实故事记录、凭据或沙箱数据，不删除历史、不 force push，历史隐私问题单独报告。
- 发布后在线文档勘误（2026-12-19）：README、CHANGELOG 在 `main` 上新增纯文档修订，GitHub Release 正文同步扩写；正式 tag `v1.0.1`、commit `30539e5`、Release ID、三件套资产及其 SHA-256 均保持不变；`main` 最新文档与 tag/安装包内文档是不同时间快照。
- 发布结论：**Stage 6 工程发行 PASS**（发布前校验与发布后独立下载复算、资产一致性均通过）；发布后文档勘误不改变正式发行物。

---

## Stage 6 默认功能修正与发行替换（2026-12-19，发布后）

### 背景与作者裁定

- 首次 v1.0.1 发布后，作者复核指出：不能把“把已交付的核心记忆机制默认关闭”当作长期默认状态。低频语义记忆整理（后台认知辅助）属于已交付的核心记忆机制，产品要求**默认运行**：用户不需要设置环境变量、调用内部接口或逐故事手动开启；同时保留显式关闭能力、证据闸门与全部安全边界，不把语义整理等同于后台自主剧情或人物行动。
- 范围仅限默认状态、实际调用链、相关文案/测试与发行替换，不新增架构研究、不开启新阶段、不改动 v1.0.1 的产品版本或机制边界；已正常运行的基础 Memory、事实账本、认知边界、Stage 2 动态人物、上下文生命周期等保持原状。本阶段同时完成历史开发分支清理（仅保留 `main` 作为公开维护分支）。
- 本次为作者一次性授权的 v1.0.1 发行替换：旧包归档、修正版重建、tag 移动到修正源码、GitHub Release 三资产原位替换并提醒旧下载者重新下载；不产生 v1.0.2，不留两个同名公开包。

### 默认状态审计（发布版复核 + 修正）

| 机制 | 发布版默认/实际 | 本次处理 |
|---|---|---|
| 基础 Memory（`recordTurn`/`recall` 注入） | 开；不依赖语义开关 | 保持 |
| 事实账本与知识派生（作者侧） | 开；`rebuildStoryKnowledge` 按账本/语义版本重建 | 保持；语义派生的仍是可失效派生视图，不写账本事实 |
| 人物认知/信念/秘密/旁白边界 | 开；单点视角解析、standing 注入，正文不合规仅告警 | 保持 |
| Stage 2 动态人物（完整卡/小卡、驻留、`consider`） | 开；新老故事缺 `stage2` 字段按开处理；驻留由 `PUT /scene` 的 presence 与 `residencyAfterScene` 自动更新；`character_consider` 由模型按需调用 | 保持 |
| 上下文生命周期（活动帧、退休、重装、预算） | 开；`config.contextLifecycle !== false` | 保持 |
| 低频语义记忆整理（scheduler / autopilot / elastic） | **发布版默认关**：`semanticConfigFor` 仅认故事 `semantic.enabled` 或 `SEKAI_SEMANTIC_ENABLED=1`，而 `createStory` 不写 `semantic`、`semanticSettings` 从未赋值；autopilot 已安装，但 `#enqueue`/`noteTurn`/`noteIdle` 先判 enabled，故默认不调用模型 | **改为默认开**（见下）；旧故事缺字段继承默认开，不改写旧数据；显式 `false` 仍生效；env 只覆盖未显式设置故事的默认开启值 |
| 语义证据提取/校验/派生知识 | 随语义关闭休眠；证据完整才生成派生知识，不足拒绝 | 随默认开恢复；闸门与账本边界不变 |
| 后台自主剧情、自动人物行动、未确认写事实、未授权资料/插件 | 无默认开启路径 | 保持关闭，不因本次改动打开 |
| 手动 `POST /stories/:id/semantic/pass` | 路由未做 `enabled` 前置校验，仍需已配置模型与证据闸门；仅手动触发 | 未改；不构成自动调用，列为已知限制 |

- 同批审计确认、但**不属默认开关问题**的既有产品细节（本次按“只修默认行为最小范围”记录为已知限制，未扩大范围）：`stage2.backgroundAssist` 为只写不读的失效字段；`semanticSettings` 全局字段未赋值；`updateMode` 切 Pure 时未清空 `viewpointCardId`/`playerCardId`，Formal→Pure 会残留旧绑定（该运行中切换路径已由「Stage 6 运行模式不可变性修正」废止并修复，既有故事不再允许切换模式）；Stage 2 人物状态/目标/通信/后台 jobs 的服务方法没有产品路由或 UI 入口（`recordCharacterState` 无生产调用者，`startBackgroundWorker` 只定义不启动），`consider` 经工具可用；这与“不引入后台自主人物行动”的硬边界一致，但相关服务层入口仍属未产品化能力，不要误认为默认后台循环已运行。

### 本次修正点

- `source/index.js`：新增 `semanticDefaultEnabled()`（`SEKAI_SEMANTIC_ENABLED` 未设或非 `0/false/off/no` 时为开；这些值只覆盖未显式设置故事的默认开启值，故事显式设置优先，非强制全局关闭），`semanticConfigFor` 改为 `explicit.enabled ?? semanticDefaultEnabled()`，`semanticRuntimeStatus` 同步默认值、关闭方式与说明文案，相关注释更新；未显式开启也不依赖 `confirm` 即可自动走 idle-settle。
- `source/semantic/autopilot.js`：`#enqueue` 对关闭的故事返回 `disabled` 不入队，`pump` 跳过关闭的故事，避免关闭后残留队列继续触发模型调用。
- `source/client.js`：右侧“故事信息”中的「自动记忆整理」区显示开启/关闭状态与费用/边界说明，提供「关闭自动记忆整理」/「开启自动记忆整理」按钮（逐故事切换，走既有 `POST /stories/:id/semantic/settings {confirm:true, enabled}`）；不新增环境变量配置项。
- 测试：`source/test/r2-upgrade.test.mjs` 的 `R2-U5` 更新为“旧故事缺字段默认开、显式关闭、重新开启”；新增 `source/test/stage6-semantic-defaults.test.mjs`（`S6-D1` 默认/显式关闭/环境关闭优先级与旧故事兼容；`S6-D2` autopilot 关闭故事入队返回 disabled），共 2 项。
- 文档：README 使用指南与工作原理、INSTALL 使用边界/验证数字、Release 公告同步“默认开启 + 逐故事/环境关闭 + 费用与调用边界”。

### 真实宿主 + 真实模型验收（隔离环境、合成数据）

- 环境：全新隔离的 Sandbox Profile（独立 `home`、DSH Desktop 0.2.2-rc.5 / Windows、宿主已配置的真实 Provider 模型），安装含本次修正的中间包；**不设置 `SEKAI_SEMANTIC_ENABLED`、不调用手动 confirm、不手动触发 pass**；新开故事 `story-20261219075312-85affd`、会话 `session-<redacted>`。
- 默认开启（ON）证据：作者发送 2 轮（t1/t2）后，等待 131 秒，idle-settle 自动触发第一章语义整理 `sp-1-2-9827dd1d`（`trigger: idle-settle / idle-120000ms`，窗口 `fromSeq:1,toSeq:2`），模型 1 次调用，用量 1,532 输入 / 338 输出 / 1,870 tokens；`semantic-calls` 出现该批次目录，队列 `completed`，`counts {candidates:0, accepted:0, beliefs:0, rejected:0}`，`knowledge.json` 重建含 `semanticRevision` 与 `semanticEnabled:true`；两轮纯叙事没有足以通过证据闸门的候选，故未写派生知识。
- 继续发送 t3/t4（此时仍未关闭）后第二个 idle-settle 自动触发 `sp-3-4-b3be11a0`（窗口 `fromSeq:3,toSeq:4`，1,021 输入 / 115 输出 / 1,520 tokens，含 cacheRead 384）；总计 2 次自动语义 pass、2 次模型调用，无报错、无事实/世界线写入。
- 显式关闭（OFF）证据：在右侧“故事信息 → 自动记忆整理”点击「关闭自动记忆整理」后，`GET /stories/<id>/semantic` 返回 `config.enabled:false`（页面提示“已关闭 · 不再自动调用模型”）；在关闭后发送 t5/t6 并等待 150 秒观察窗，`semantic-passes.jsonl` 保持 2 条、`semantic-calls` 保持 2 个批次、队列无新任务、无新模型调用，`config.enabled` 保持 false；两轮推演正常完成。
- 结论：默认无需任何用户配置即可真实调用宿主已配置模型；用户显式关闭后不再自动调用；语义整理只运行低频知识整理、受证据闸门约束，不产生自动人物行动或未确认世界事实。样本有限（1 个合成故事、6 轮消息、2 次自动 pass），不构成统计质量结论。

### 发行替换与归档

- 旧包归档：首次发布的 76 文件包（945,351 字节，SHA-256 `0b9e2b6ae3186b9e3f74442bf2aaaff05a67d2cec894e3d04b4a2976873286df`）及其 `SHA256SUMS.txt`、`release-lock-1.0.1.json` 归档在开发环境（未随仓库或安装包分发），不再作为公开下载；新包为 76 文件（白名单不变，仅源码、文档与发布记录更新），最终字节与 SHA-256 以 GitHub Release v1.0.1 资产、`release/SHA256SUMS.txt` 与 `release/release-lock-1.0.1.json` 为准。
- 公开文档清理：替换后的复核发现本新节（验证环境与旧包归档说明）曾误带本地隔离环境目录名、具体 Provider/模型标识与内部归档目录名（不涉及凭据、密钥、真实故事数据或作者资料）；已移除这些内部标识并据此重建最终包。公开提交历史中更早的文档/资产快照保留不改写；本 CHANGELOG 与最终资产以当前 `main`/Release 为准。
- `main` 将源码、测试、README/CHANGELOG/INSTALL 修正与发布记录作为文档/修正提交 fast-forward 推送；`v1.0.1` tag 移动到修正后的最终源码 commit；GitHub Release v1.0.1 原位更新：三资产替换为修正版 `local-dsh-sekai-simulator-1.0.1.tgz`、`SHA256SUMS.txt`、`release-lock-1.0.1.json`（旧资产归档开发环境），正文更新默认语义行为、关闭方式、验证对象区别、新包校验值，并提示已下载旧包的用户重新下载；不创建 v1.0.2、不发布第二个同名公开包；独立下载三资产复算 SHA-256 与字节一致。
- 验证对象：真实语义 ON/OFF 验收发生在“含修正的中间候选包”上；最终发行包在其后又包含 CHANGELOG 私有路径清理、发行记录与三件套更新并重建，单测、`check-package --tarball`、`verify-release`、干净克隆与隔离安装冒烟在最终包/最终源码上重跑；**没有在最终 76 文件包上重新跑全部 Stage 5 真实模型/图片/BC 长链路**，该部分真实模型证据仍来自 Stage 5 的 927,620 字节 / 77 文件候选包；Stage 5 候选包、语义修正中间候选包与最终发行包在源码、规则、文档与发行记录上并非完全相同，不能表述为同一个包的复验。
- 历史发布记录（上节 945,351 字节、tag 30539e5、Release 首次发布时间）保留为首次发布史实；本次移动 tag 与替换资产属于作者一次性修正授权，不构成“发布后随意移动 tag/替换资产”的先例，后续正式发布仍保持不可变原则。

---

## Stage 6 运行模式不可变性修正（2026-12-19；已纳入 v1.0.2 正式发行）

### 背景与作者裁定

作者在发布后确认：Formal / Pure 是故事创建时确定的基础运行机制，不是运行期间可切换的用户设置。仅允许在故事正式创建（`story.json` 首次写入）前选择；`story.json` 创建后运行模式立即锁定（draft、bound-empty、started 均不可变，不以首轮模型请求成功作为锁定条件）。Fork、归档、恢复、重启、规则升级与插件升级必须继承原模式；既有故事仅只读展示当前模式；不提供跨模式转换机制，不得通过清除人物绑定、重建记忆、替换规则等方式实现转换，也不主动扫描、迁移或修改既有故事数据。

运行模式锁定与初始故事设定锁定是两项独立约束：本次修正不提前锁定 bound-empty 故事的五个设定分区、人物资料等原本允许编辑的内容。

### 只读审计结论（修正前）

审计确认当时的正式版存在真实跨模式路径（P1–P6）：

| 编号 | 路径 | 问题 |
|---|---|---|
| P1 | bound-empty 故事 dock“正式/纯粹”按钮 → `POST /journey/mode` → `setJourneyMode` → `writeMode` | 已创建并绑定故事可切换模式、重算 `ruleHash`、生成快照 |
| P2 | “编辑故事设定”`savedModeControl` → `PUT /stories/:id/mode` → `updateMode` → `writeMode` | draft 与 bound-empty 均可切换；started 下拉仍可点但服务拒绝 |
| P3 | `POST /journey/session` 的 `saveJourneyDraft` 对 bound-empty 传入不同 `mode` | 直接重写 `story.json` 的 `mode/ruleHash`，按新模式清空/重算人物绑定，无需 `updateMode` 即跨模式转换 |
| P4 | started 故事在编辑工作台中的模式下拉仍 enabled | UI 误导；服务层 `requireInitialEdit` 拒绝，数据不变 |
| P5 | 旧 M3-A `/native-fork/prepare`+`/claim` 的 `createNativeForkStory` | 硬编码 `formal` 与 Formal 规则哈希、复制父视角卡，Pure 父故事 Fork 不继承 |
| P6 | `setJourneyMode` 先写内存 `journeyModes` 再写盘 | 失败不回滚，API 未前置拒绝 |

官方原生 Fork（快照含 `story.json`，按 `snapshotStory?.mode ?? parentStory.mode` 恢复）、`copyBranch`（继承源故事模式）、归档/恢复/重启与规则升级此前已正确保留模式；服务层 `requireInitialEdit` 仅允许 draft/bound-empty 编辑初始设定。

### 修正内容

- `source/index.js`：新增 `STORY_MODE_LOCKED_CODE`（`E_STORY_MODE_LOCKED`，HTTP 409）。`writeMode`/`updateMode` 对既有故事不再写入：跨模式请求在快照、写盘、规则哈希与绑定修改之前拒绝；同模式请求幂等返回当前只读状态，不产生快照、不改规则哈希或人物绑定。`setJourneyMode` 仅在会话尚未绑定故事时设置创建前偏好，已绑定故事不修改 `journeyModes`。`saveJourneyDraft` 对既有故事始终使用原模式，显式传入不同模式整请求拒绝且无部分写入；同模式保存初始设定能力不变（不写 `mode`/`ruleHash`，按原模式重算 `openingHash` 并保留人物设定编辑）。`startNativeJourneyTask` 与 `prepareJourney` 的创建/绑定路径在绑定写锁与故事写锁内串行化，保留三个正常启动路径的创建前选择；`withBindingWrite` 复用同一故事写锁，不新增独立锁系统。`createNativeForkStory`（旧 M3-A Fork API）继承 `parentStory.mode`（缺省 `formal`），`ruleHash` 按继承模式计算，Pure 子故事不引入 Formal 视角或玩家绑定（`viewpointCardId:null`/`playerCardId:null`）。
- `source/fork-restore.js`：官方原生 Fork 将继承模式规范化为 `pure`/`formal`，Pure 子故事清空视角/玩家绑定；快照缺少 `mode` 时沿用父故事当前模式的既有兼容策略，不重写历史快照。`copyBranch` 继续继承源故事模式。
- `source/client.js`：创建前在「故事设定」保留 Formal/Pure 选择；已创建故事（draft/bound-empty/started）的 dock 模式按钮、故事信息与“编辑故事设定”中的模式控件统一只读展示；移除不再需要的模式修改事件调用；不恢复旧 `JourneyForm`、`StoryDock` 或独立故事管理工作台，不改变原生会话布局、主题、五分区与三个启动路径。
- 测试：新增 `source/test/stage6-mode-immutability.test.mjs`（MODE-01～MODE-09），覆盖双向拒绝、draft/bound-empty/started、同模式幂等、所有模式修改 API、`saveJourneyDraft` 跨模式无部分写入、拒绝后 `story.json`/规则哈希/人物绑定/快照/内存偏好不变、创建前选择与三个启动路径、bound-empty 初始设定编辑、官方 Fork/旧 M3-A Fork/`copyBranch` 双模式继承、归档/恢复/重启/规则升级保留、创建与模式选择并发边界，以及 UI 创建前可选/创建后只读。
- 文档：README、CHANGELOG、INSTALL、AGENTS、`source/README.md` 与语义默认说明同步修正；历史测试报告中的“模式切换”记录明确标注为旧版本行为，不宣传为当前能力，不覆盖原始历史结果；旧 Stage 6 报告中两处准确性问题（语义环境变量默认值覆盖与强制全局关闭的区别；Stage 5 真实模型候选包、语义修正中间候选包与最终发行包并非同一源码/文档对象）同步修正。

### 验证（候选包，未发行）

- 定向测试：`stage6-mode-immutability.test.mjs` MODE-01～MODE-09 全部通过；相关既有套件通过。
- 全量回归：1141 项 / 24 套件（公开工作树 1139 通过 / 0 失败 / 2 显式跳过；本地含作者夹具 1140 通过 / 0 失败 / 1 显式跳过）。
- 隔离 Sandbox 实际 UI 验证：在隔离 DSH 0.2.2-rc.5 / Windows Sandbox 中完成创建前 Formal/Pure 选择、保存后模式锁定、bound-empty 五个设定分区继续编辑、开始推演、故事信息与“编辑故事设定”只读展示，以及官方原生 Fork 认领后继承 Pure 模式与规则哈希的验证；详细证据留存开发环境，不随包分发。该 UI 验证在最终候选包重建前的同源码候选上完成；最终候选包仅更新 README/CHANGELOG 等文档与发行记录后重建，运行源码不变。
- 候选包（历史时点）：本轮本地候选（白名单 76 文件）已通过 `check-package --tarball` 与 `verify-release`，字节数、SHA-256 与发布记录见执行报告及当时的 `release/SHA256SUMS.txt`、`release/release-lock-1.0.1.json`；按包内不写自身哈希的约定，本文件不内嵌候选包哈希。该时候选尚未推送、未移动 `v1.0.1` Tag、未替换 GitHub Release 资产。**后续：该修正源码与验证已纳入 v1.0.2 正式发行（见上节与 v1.0.2 节）；v1.0.1 不包含该修正。**

---

## Stage 6 — v1.0.2 最终机制接入与正式发行（2026-12-19，v1.0.2 发行时）

### 背景与作者裁定

作者核对 Stage 2 机制实际接入与历史交接后确认：已完整开发并具备实际运行条件的 SEKAI 基础机制应默认运行，用户无需理解内部架构或逐个开启；已正常运行者保持，已完整实现但缺少注册/启动/调用入口者完成最小必要接入，因历史交接或后续集成遗漏而失效者恢复运行。同时不得通过简单开启配置伪装未完成机制，不得新增后台自主行动/剧情系统、机械化人物触发规则或无依据的事实/行动；仅做本轮新增接入、默认行为与实际修复的针对性验证，源码完成后跑全量自动化回归，并对 v1.0.2 发行包做隔离安装冒烟。v1.0.1 的 Tag、Release 与三份资产保持冻结；生产规则包不变；创建独立 v1.0.2 Stable Release。

随后作者授权“机制接入与 v1.0.2 正式发行”（Stage 6 收尾，不开启新阶段），并明确自动语义记忆整理属于基础运行机制、不再是用户可选功能。

### 只读核对结论：Stage 2 十二项机制的实际接入

核对对象为 v1.0.2 修正前源码（`1f55357`）、Stage 2/3/4/5/6 报告与保留分支。结论：**没有发现“曾完整接入后被移除/丢失”的 F 类机制**；缺口集中在后台任务 wiring 与部分组件的产品入口。

| 机制 | 状态 | 实际调用链 / 缺口 |
|---|---|---|
| 人物动态状态档案 | 组件完整，未接产品写入 | `source/stage2/character-state.js` 提供证据约束的状态条目/读写；`index.js` 的 `recordCharacterState` 无生产调用者，正常 `recordTurn`/`applyCharacterState` 不自动写入；现有状态文件/资料读取仍在认知/装配中可见 |
| 人物目标、计划、承诺及未完成事项 | 静态目标运行；动态持久更新未接入 | `state.md`/`standing` 的静态作者目标与 `commitment`/`intention` 认知字段进入装配；动态目标的自动新增/更新/完结没有产品写入调用链 |
| 逐人物 CharacterView | 已运行 | 按人物视角与小卡/完整卡装配 Prompt，`character_consider` 读取 CharacterView；属视图级隔离，不是进程级/模型内部绝对隔离 |
| 人物认知与状态证据隔离 | 已运行（视图边界） | 人物认知/信念/秘密与账本事实分离，`knownBy`、`heard` 等按可见性过滤；旁白、摘要、其他人物所知不自动成为共同知识 |
| 人物通信渠道 | 数据/读取层存在，未接自动写入 | `stage2/channels.js` 与 `character.channels` 读取/格式/ Prompt 摘要可用；正常推演不会自动生成/更新渠道或写入接触记录；`contactChannels` 仅作为兼容数据读取，创建故事不写入 |
| 逐人物通信接收证据 | 组件存在，未接产品写入 | `communication.js` 可从宿主事件捕获请求并派生 `heard`/接收回执，供认知/记忆读取；没有自动持久化逐人接收证据的生产调用链 |
| `character_consider` 前台人物自主考量 | 已运行（模型按需调用） | `source/material-tools.js` 注册工具，`agent.js` 安装；模型在需要时调用，读取当前场面/人物/认知/关系/静态目标，返回候选考虑；只读不写世界事实；历史真实模型中有 1 次自主调用 |
| 后台状态维护任务 | 未接入 | 后台任务类型/队列存在，但没有注册任务 handler、生产者或启动入口；正常推演不会产生 state-review 等后台任务 |
| 后台任务队列及 Worker | 底层组件完整，未启动 | `stage2/jobs.js` 实现租约/超时/恢复/对账；`index.js` 的 `startBackgroundWorker` 仅定义、无生产调用者；`claimJobs`/任务恢复可由显式服务方法调用，但无 Worker 循环与 handler 接管 |
| 后台人物自主行动 | 未实现 / 明确不做 | 无后台自主行动循环、触发或写回；与“不引入自动心理事实、强制 NPC 主动行动、后台自主剧情”的产品硬边界一致 |
| 后台自主剧情推进 | 未实现 / 明确不做 | 无后台自主剧情生成/提交机制；剧情推进仍由作者输入与模型推演驱动 |
| 自动语义记忆整理 | 已运行，v1.0.2 起无用户开关 | `autopilot` 在 `installAutopilot` 接入会话事件/空闲调度，`scheduler`/`pass`/`gate`/`model`/`resolve` 完成批次调用、逐字证据校验与可失效派生知识；不写事实账本、不驱动人物行动。v1.0.2 移除用户开关/设置接口/环境变量入口；历史关闭记录不阻止运行且不迁移旧数据；内部调度 `enabled` 仅保留测试/故障保护 |

以上“未接入/未实现”项本轮**没有**通过配置、空壳工具或假 Worker 伪装为已运行；后续需要时按独立工程完成。`character_consider`、静态目标/立场、认知/状态证据隔离、动态驻留与自动语义整理构成当前实际运行范围。

### v1.0.2 修正内容

- **自动语义记忆整理默认静默运行、无用户开关**：
  - `source/index.js`：移除 `semanticDefaultEnabled()` 与环境变量/故事默认值回退；`semanticConfigFor` 不再读取 `semantic.enabled` 作为关闭条件；`semanticRuntimeStatus` 始终为默认运行；删除 `updateSemanticSettings` 与 `POST /semantic/settings`；历史 `semantic.enabled=false`、旧环境变量不再阻止自动整理，且不扫描/迁移/改写旧故事；内部 `autopilot.config.enabled` 仍可被测试/故障保护显式关闭，不是用户路径。
  - `source/client.js`：移除“故事信息 → 自动记忆整理”用户开关（`SemanticAssistSection` 与设置调用）及对应入口；状态文案改为自动运行说明。
  - 证据闸门、逐字引文/场景校验、派生知识失效/重建、失败退避、预算与并发上限保持；仍不写世界事实、不驱动人物行动。
- **Stage 2 接入边界**：保持实际运行链不变；未接入的自动状态/目标写入、通信渠道与回执、后台状态维护、后台 Worker、后台自主行动/剧情不启用、不伪装；文档如实记录（见上表）。
- **并发与锁收口（Stage 6 收尾）**：
  - `prepareJourney` 将“创建故事→绑定会话”置于同一故事写锁内，并在锁内重新核对会话绑定，消除创建/绑定窗口竞争；`launchBoundJourney` 的恢复在故事写锁内完成（锁可重入）；`saveJourneyDraft` 新故事路径与 `startNativeJourneyTask` 的标题钉住在故事写锁内串行化，`pinStoryTitle` 写标题与 `sessionTitle.rename` 同锁；会话/标题宿主事件路径使用同一故事写锁（`AsyncLocalStorage` 可重入），不新增独立锁系统。
  - 运行模式不可变修正（P1–P6）已纳入本发行：`story.json` 创建即锁定；跨模式请求 409、同模式幂等、无部分写入；旧 M3-A Fork 继承父模式，官方 Fork/`copyBranch` 继承；UI 创建前可选、创建后只读；详见前一节（其“候选待发行”表述为该节历史时点）。
- **文档与历史记录**：
  - README / INSTALL / AGENTS / `source/README.md` / 本 CHANGELOG 更新为 v1.0.2；明确自动语义整理无用户开关、最终验证对象与历史证据边界、Stage 2 未接入机制。
  - 修正上一份 Stage 6 报告两处准确性：语义环境变量只是默认值覆盖而非强制全局关闭（v1.0.2 起该环境变量入口已移除，历史关闭记录不再阻止运行且不迁移）；Stage 5 真实模型候选包（927,620 字节 / 77 文件）、语义修正中间候选包与最终发行包在源码/规则/文档/发行记录上并非同一对象，不能表述为同一包复验。
  - 历史测试报告中“模式切换”PASS 属旧版本行为，不作为当前能力宣传、不覆盖原始历史记录；历史真实模型/图片/BC 证据保留其原始候选包口径。

### 验证（v1.0.2 正式包）

- 自动化回归（最终源码、公开工作树）：**1143 项 / 24 套件 / 1141 通过 / 0 失败 / 2 显式跳过**（M8-H 历史 wire 缺失与 `R2-FX2` 缺作者本地规则夹具）。新增 `stage6-v102-locks.test.mjs`（并发/锁回归）并更新语义无开关与模式不可变相关测试；本轮未在本地含作者夹具树复跑，不虚报该口径。
- 隔离宿主验证（v1.0.2 同源码候选包，独立 Sandbox Profile/`DSH_HOME`）：安装与启动、故事信息无“自动记忆整理”用户开关、历史 `semantic.enabled=false` 记录保留且不阻止自动语义整理（空闲结算新批次成功）、Pure 创建前选择/创建后只读、bound-empty 编辑、开始推演、官方 Fork 继承 Pure 模式并完成核对认领；并发与锁场景由自动化回归覆盖（`stage6-v102-locks.test.mjs` 等）；使用合成故事与隔离环境，真实模型调用仅限必要范围（证据留存开发环境）。
- 构建/发布校验：`check-package --tarball`、`verify-release`、公开干净克隆全量回归、最终正式包隔离安装/启动冒烟、独立下载三资产复算与 Release/tag 一致性；最终正式包在针对性隔离宿主验证后仅更新文档/发行记录并重建，运行源码不变。
- **未在 v1.0.2 正式包上重复全部 Stage 5 真实模型/图片/BC 长链路或大规模真实模型样本**；这些历史证据来自 Stage 5 候选包（927,620 字节 / 77 文件），v1.0.1 期间语义与模式修正的真实证据来自各自中间候选包。v1.0.2 验证聚焦本轮新增接入/默认行为变化/修复，样本有限，不构成对所有模型、题材或视觉模型的普遍保证。

### 发行记录（v1.0.2）

- 版本：`package.json` `1.0.2`；生产规则包保持 `author-production-r3-2026-12-15@2026-12-15.r3`。
- 独立创建 `v1.0.2` Tag 与 GitHub Release v1.0.2（非 Draft、非 Pre-release），发布 `local-dsh-sekai-simulator-1.0.2.tgz`、`SHA256SUMS.txt`、`release-lock-1.0.2.json`；包内不写自身哈希，字节数/SHA-256 以 Release 资产、`release/SHA256SUMS.txt` 与发布锁为准。发布后独立下载复算一致。
- `v1.0.1` 的 Tag、Release、资产与历史提交保持不变；不 force push、不改写历史。公开仓库历史中的早期内部资料仍按既有边界留待 Stage 7，不在本轮处理。

---

## 兼容性与旧数据处理

### 版本与升级

| 来源版本 | 升级方式 | 数据/规则处理 |
|---|---|---|
| 1.0.1-beta.2（公开）/ 本地 beta.3、beta.4 候选 | 卸载/替换插件后安装 1.0.1；保留 `$DSH_HOME/roleplay-lab` | 数据目录不变；旧规则策略识别并按部署器备份升级；非空/未知/损坏规则目录不覆盖 |
| 1.0.1（上一公开版，资产冻结） | 卸载旧插件后安装 1.0.2；保留 `$DSH_HOME/roleplay-lab` | 数据目录、故事、账本、记忆、绑定与运行模式兼容；自动语义整理无用户开关，旧 `semantic.enabled=false` 不阻止运行且不迁移；模式继续不可变；v1.0.1 Tag/Release/资产不改动 |
| 1.0.0 | 建议卸载 1.0.0 后安装当前 1.0.2 | 修复组合包缺根 `package.json` 的安装问题；数据目录与故事数据保留 |
| 旧规则包（production/production-r2/production-beta1） | 部署器检测并升级 | 备份到 `dataDir/rule-backups/…`；`rule-upgrades.jsonl` 记录；故事状态/场景逐字保留 |
| 旧阶段 UI 数据/会话 | 走宿主原生会话与故事绑定 | 不自动删除旧故事数据；旧独立工作台数据保留，入口废弃；通过“故事数据维护”清理 |

### 运行时与配置

- 宿主支持：`package.json` 声明 `0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5`；**实际完整验收仅 DeepSeek Harness Desktop 0.2.2-rc.5 / Windows**。rc.1、rc.3、macOS、Linux 与 0.3.0 未在本轮完整验收，不承诺兼容。
- 包身份：根 `package.json`（`main`/`exports` 指向 `source/*`、`dsh.bundle.patch` 指向 `source/cordis.patch.yml`、`dsh.client` 注入列表、`engines`、peers、`files` 白名单）；`source/` 不再作为独立子包。
- 依赖：`zod@4.4.3`；宿主运行时 peer（cordis、dsh-llm、dsh-home-paths、dsh-scope、dsh-tools）不随包提供。
- 数据目录：`$DSH_HOME/roleplay-lab`；故事目录、账本、快照、资料库、规则备份与删除/归档状态均在此；结构与字段在 1.0.1→1.0.2 内保持兼容。
- 规则策略配置：`production` / `production-beta1` / `production-r2` / `production-r3` 均被识别；默认 `production-r3`；非法/损坏配置 fail-closed 或保持最窄集合。
- 插件准入配置：`plugin-admission.json`（默认白名单 + 显式 deny + `promptPrefixes`/`toolPrefixes`）；损坏配置按最窄集合 fail-closed。
- 运行模式兼容：既有故事保留 `story.json` 中当前 `mode`，升级不扫描、不迁移、不改写；跨模式 API 请求返回 HTTP 409，同模式请求幂等；历史快照缺 `mode` 的继承兼容策略保持原样（沿用父故事当前模式），不重写旧快照。
- 语义整理兼容：v1.0.2 起自动语义整理为基础后台机制，历史 `semantic.enabled=false`、`SEKAI_SEMANTIC_ENABLED=0|false|off|no` 与旧设置接口不再阻止运行；不批量迁移或改写旧故事数据；内部 `autopilot.config.enabled` 仅用于测试/故障保护，不是用户开关。
- 删除的旧文件：`source/semantic/lifecycle-probe.js`（探针，已移除）；`source/cards/orin.md`（迁为测试夹具，不在运行包/数据目录自动部署）。
- 旧开发文档（`SEKAI_Final_Engineering_Handoff.md`、`SEKAI_Final_Maintenance_Guide.md` 等）仅作历史参考，内容可能过时；开发与发布以 `CHANGELOG.md`、`README.md`、`docs/INSTALL.zh-CN.md` 为准。

---

## 已废弃设计与替代方案（禁止重新引入）

1. **独立故事工作台 / 旅程列表 / 左侧“开启旅程” / 手动综合 Prompt 输入框 / 标题常驻输入框**
   → 替代：DSH 原生会话 + `DSH Sekai Simulator` Agent + 五分区「故事设定」+「开始新故事」+ 原生输入；故事信息在右侧栏。
2. **自建故事列表/归档/恢复/分支管理 UI，或强制依赖 `dsh-archive-manager` 等第三方会话管理插件**
   → 替代：宿主原生生命周期；rc.5 无公开删除 API 时 fail-closed；第三方适配器仅作可选删除能力来源。
3. **`pending_beat`、动态意图状态机、自动心理事实、每回合强制 NPC 行动**
   → 替代：人物目标/处境/认知驱动；自主考虑；不强制；不通过强制行动伪造“自主性”。
4. **旧规则原稿/旧策略作为默认运行规则**（角色推演总则 v6.x、指南、调用表、场景种子卡；Formal 回球/刻度等专属表述混入 Pure）
   → 替代：`author-production-r3` 编译运行时（formal/pure/scene-seed）+ manifest；Pure 残留扫描；旧策略仅兼容识别与备份升级。
5. **语义探针 `lifecycle-probe.js` / 自动补全式事实写入 / 未确认语义直接写账本 / 以用户开关、设置接口或环境变量关闭自动语义整理**
   → 替代：自动语义整理作为基础后台机制默认静默运行，无需用户开启或逐故事设置；证据完整只生成可失效派生知识（不写事实账本），不足时拒绝；生命周期探针、用户开关/设置接口与环境变量入口均已移除；内部 `autopilot.config.enabled` 仅测试/故障保护；历史关闭记录不阻止运行且不迁移/改写旧数据。
6. **`source/cards` 合成测试卡随运行包分发，或 `ensureLayout` 自动向数据目录播种测试卡**
   → 替代：仅 `source/test/fixtures/cards/orin.md` 作为测试夹具；正式数据目录不自动出现测试人物；包白名单禁止卡片/测试资源。
7. **旧 `source/package.json` 子包清单 / 以开发文档冻结包内容 / 将内部报告与测试证据打包**
   → 替代：根 `package.json` 唯一包身份；`source.sha256` 历史校验保留但不作为包身份；白名单 + 逐字节校验；公开文档仅 README/CHANGELOG/INSTALL + 公开截图/介绍页。
8. **Fork 继承父故事最新状态、自动猜测 State/Scene、无证据认领**
   → 替代：`messageSeq` 证据 + 精确前缀 + 生成前快照；缺证据必须分别确认；歧义/缺件 fail-closed；不可忽略的 `E_SEKAI_FORK_UNCLAIMED`。
9. **“归档后仍可写/场景半写”或“以 UI 不提供入口代替写入守卫”**
   → 替代：归档/删除状态参与写入守卫；场景原子写；账本/索引损坏 fail-closed。
10. **空白名单只隐藏工具、不声明归因边界，或宣称“进程级隔离”**
    → 替代：`plugin:pkg` 归属、显式 deny 优先、own sources 放行、普通会话完全不门控；归因范围之外明确声明不覆盖，不夸大隔离。
11. **混合“结构化图片 + 原生首条消息”静默丢图**
    → 替代：显式阻止并提示改用「开始推演」或移除图片；不静默丢附件。
12. **`RELEASE_NOTES_1.0.1.md` / 独立 `DEVELOPMENT_HANDOFF.md` / `docs/ARCHITECTURE.md` 多份并行开发文档**
    → 替代：GitHub Release 面向用户摘要 + `CHANGELOG.md` 完整演进记录 + README 产品介绍 + `docs/INSTALL.zh-CN.md` 安装指南。
13. **已创建故事的运行中 Formal/Pure 切换，或通过清空人物绑定、重建记忆、替换规则等方式转换既有故事模式**
    → 替代：运行模式仅在 `story.json` 创建前选择；创建后不可变（draft、bound-empty、started 均锁定），只读展示；Fork（含旧 M3-A Fork）、归档、恢复、重启、规则升级与插件升级继承原模式；既有故事跨模式 API 请求返回 HTTP 409，同模式幂等，无部分写入；不主动迁移/改写存量故事；运行模式锁定与初始故事设定锁定相互独立。
14. **把已完整实现的基础机制当作可选功能默认关闭，要求用户配置环境变量/逐故事开关/显式 confirm 才运行；或把历史关闭记录批量迁移**
    → 替代：自动语义整理等基础后台机制默认静默运行，用户无需理解内部架构或逐个开启；不迁移/改写旧故事数据；自动整理仅生成可失效派生知识，不写事实、不驱动行动；测试/故障保护配置不暴露为用户开关。
15. **以配置、空壳入口或局部开关把缺少 handler/调用链的 Stage 2 机制伪装为已运行；为“自主性”新增后台自主行动/剧情系统或机械化人物触发规则**
    → 替代：仅实际运行的前台装配、`character_consider`、静态目标/立场、认知/证据隔离与自动语义整理；未接入的状态/目标写入、通信渠道/回执、后台状态维护、后台 Worker、后台自主行动/剧情如实列为未启用/未实现，待独立工程；不得用配置伪装完成度。

---

## 重要设计决策与机制边界

### 产品与交互（作者裁定）

- 不恢复独立故事管理 UI；会话新建、切换、Fork、归档、恢复、Rewind、删除边界统一遵循宿主原生。
- 保留三种开局（原生整句自动绑定 / 结构化五区 / 结构化 + 原生首条）；原生输入始终承担完整 Prompt。
- 标题由原文派生并钉 `user` 来源；忽略 fallback；作者手动重命名优先；不混入分区标签。
- 仅保留低频“故事世界 → 打开数据维护”；不把清理入口做成日常故事管理列表。
- 不依赖第三方 archive-manager；删除“故事及原生会话”依赖宿主公开 API/适配器，缺失时 fail-closed；不直接删原生会话文件。
- 设置页与主题、Formal/Pure 简化保持可用；旧工作台/旅程设计标记废弃。
- Formal / Pure 运行模式只在创建故事前选择；`story.json` 创建后即锁定，既有故事仅只读展示；运行模式锁定与初始故事设定锁定相互独立；不提供跨模式转换机制，不主动改写存量故事数据。
- 自动语义整理属于基础后台机制，不是用户可选功能：默认静默运行，无用户开关/设置接口/环境变量关闭入口；历史关闭记录不阻止运行，不迁移/改写旧故事；仍只生成可失效派生知识，不写事实账本、不驱动人物行动。
- Stage 2 实际运行边界（2026-12-19 核对）：前台推演装配、`character_consider`、静态目标/立场、认知与状态证据隔离、驻留与自动语义整理实际运行；动态状态自动写入、目标/计划/承诺持久更新、通信渠道与逐人回执、后台状态维护任务、后台 Worker、后台自主行动/剧情未接入或未实现，不以配置或空壳入口伪装。

### 事实、认知与记忆权威链

- **账本（作者确认事实）**是客观世界唯一权威；候选事实、撤回、修正、证据关联都在账本治理内。
- 人物完整卡是人物人格最高权威；人物状态/关系/情绪/目标是运行态，**不是**世界事实；Runtime Small Card 是临时视图。
- Memory 是来源化经历与召回；**semantic heard 不等于 confirmed**；记忆失效随事实撤回与可见性更新。
- 上下文生命周期只决定“当前装配/退役/复用”，不裁决事实真伪；活动帧与 live `cardIds` 为准。
- **Billion Context 只处理会话历史压缩/摘要/检索**，不是事实权威；摘要、派生知识不自动升级为事实；SEKAI 不导入 BC 内部实现，BC 非必需依赖。
- 资料读取/采纳 ≠ 人物出场 ≠ 作者确认事实；外置资料与图片说明是参考信息，必须经账本/人物可见规则才进入事实或认知。
- 秘密、误会、传闻、旁白、turn 摘要不得自动进入不知情角色的记忆/consideration；写入与读取两端过滤。

### 规则与部署

- 公共规则**不自动部署**；首启/缺失时明确诊断与一键部署，未部署时阻断并给可见报错，不静默吞首回合。
- 部署前校验 manifest/文件哈希/编码/禁用旧机制；非空、未知或损坏目录不覆盖；旧策略备份后升级；完整性失败拒绝重载。
- 生产包只含三个编译运行文件 + manifest；原稿、旧规则 TXT、合成测试规则不进正式包。

### 插件准入

- 默认白名单 + 作者自定义策略；显式 deny 优先；损坏配置按最窄集合 fail-closed；空白名单剔除全部可归因于已知第三方包的贡献。
- 自身上下文帧（`roleplay-lab/context`、`roleplay-lab/context-retired`）始终放行；提示段、工具、插件消息按归属过滤；工具表按 agent 可见视图在晚注册时收窄。
- pre-step 在 agent 钩子最外层执行；`next()` 后追加的 mnemon 消息再次过滤后落盘；mnemon lifecycle 保持默认开启。
- 仅 `roleplay-lab` 会话进入门控；standard 等普通会话完全不进入准入/资料工具/开局/绑定，工具与 mnemon 保持原样。
- `billion-context` 默认授权但其注入无可稳定归因段名；需禁用/卸载或显式前缀策略；无 source/裸 kind 的全局 hook/fetch/流拦截不在可识别范围；**不宣称进程级隔离**。

### 生命周期、Fork 与删除

- 原生会话与故事绑定；重启后恢复；原生 Fork 以 `messageSeq` + 生成前 State/Scene 快照精确切点，证据不足要求分别确认，缺件/歧义 fail-closed。Fork（官方原生 Fork、历史快照继承、`copyBranch` 与旧 M3-A `/native-fork/prepare`+`/claim`）、归档、恢复、重启、规则升级与插件升级均继承原运行模式；Pure 子故事不引入 Formal 视角/玩家绑定。
- 未认领 Fork 子会话在会话内横幅提示并拒绝发送（`E_SEKAI_FORK_UNCLAIMED` 可见）；认领后才建立绑定；已认领/seeded 子会话不误开新旅程。
- 归档/恢复、Rewind 与原生能力一致；不自动删除旧数据；删除任务可重试、逐项核验、墓碑幂等；损坏会话仍可读原因并保留维护入口。
- “清理 SEKAI 数据”：先封存快照，再仅删除 SEKAI 自身数据；原生会话、外部 Memory/BC、第三方便签、授权原始资料、未选故事/分支必须保留；退休身份墓碑不是活跃绑定，核验允许保留。
- 删除能力缺失时不静默降级为“只删一部分”；保留任务并阻断“删除故事及原生会话”；“清理 SEKAI 数据”独立可用。

### 持久化与安全

- 账本 append-only + 哈希/完整性；损坏/截断/缺失历史证据 fail-closed；不自动猜测修复。
- 写入采用锁与原子替换；场景/目录恢复有回滚；后台任务租约/超时/恢复闭环（任务/Worker 未接入正常产品运行链路的边界见 v1.0.2 节）。v1.0.2 将创建/绑定、故事标题/session/title 事件与故事写锁串行化，复用同一故事写锁与 `AsyncLocalStorage` 可重入，不新增独立锁系统。
- 无头/无凭据模式：Provider、密钥、Billion Context、Memory 不随包提供；图片与推演质量依赖模型；不打印凭据、不向正式环境复制沙箱数据。
- 沙箱测试仅用合成故事/合成人物/合成资料；真实 DSH 正式环境与用户数据在测试期间不被修改。

### 发布与包边界

- 正式包白名单只含运行所需源码/资源、编译规则、宿主配置、README、CHANGELOG、INSTALL、许可证；不含测试/夹具/探针/验证材料/报告/旧包/凭据/私有路径。
- 发布锁记录包字节、SHA-256、规则清单、package.json 哈希、宿主版本；`check-package --tarball` 逐字节比对工作树；`verify-release` 实算校验。
- 公开仓库提交与 Release 资产必须对应同一最终源码；独立下载复算 SHA-256；不 force push、不改写历史；历史隐私风险单独报告。

---

## 开发、测试与发布流程

### 环境

- Node 24（宿主运行时或等价 Node ≥24.9）；Windows PowerShell 5.1 可用 `powershell -NoProfile -ExecutionPolicy Bypass -File …`；无需全局安装额外依赖（测试使用仓库 `node_modules` 与 DSH rc.5 运行时依赖）。
- 生产规则部署/校验测试需设置：
  - `SEKAI_RULE_INTEGRITY_TEST=1`
  - `D1B_RUNTIME_REQUIRE=<repo>/node_modules/@deepseek-ai/dsh-llm/package.json`
- 全量回归（安静环境，避免计时类测试受负载影响）：
  - `node --test --test-reporter=tap "source/test/*.test.mjs"`
- v1.0.2 全量基线：1143 项 / 24 套件；公开工作树 1141 通过 / 0 失败 / 2 显式跳过（M8-H 历史 wire 缺失、`R2-FX2` 缺作者本地规则夹具）；本轮未在本地含作者夹具树复跑。
- 历史缺件夹具不伪造；M8-H 显式 skip 保持；新增回归优先确定性测试与合成夹具。

### 构建与校验

- 构建：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1`（产出 `release/local-dsh-sekai-simulator-1.0.2.tgz`、`release/SHA256SUMS.txt`、`release/release-lock-1.0.2.json`，并执行 `check-package --tarball` 与 `verify-release`）。
- 结构/白名单检查：`node scripts/check-package.mjs --tarball release/local-dsh-sekai-simulator-1.0.2.tgz`。
- 发布一致性：`node scripts/verify-release.mjs`。
- 发布文档边界：包内根文档为 `README.md`、`CHANGELOG.md`、`docs/INSTALL.zh-CN.md`；没有 `RELEASE_NOTES_1.0.1.md` 或独立交接/架构文档；Release 摘要写入 GitHub Release。
- 任何候选构建后必须重算字节与 SHA-256，不能沿用旧值；最终提交前检查 `git diff --check`、工作树与包内文件一致性。

### 内部工程资料

- 历史 Stage 报告、审计原稿、真实宿主/模型/BC 证据、测试夹具与旧候选包保留在开发环境，**等待 Stage 7 统一处理**；不随安装包分发，也不再新增提交到公开仓库；既有公开树与历史提交中的早期内部资料不在此次处理范围（不删除历史、不 force push，历史隐私风险单独报告），`CHANGELOG.md` 已沉淀其可公开的结论、根因、限制与决策。
- 后续 Agent 若需修改机制：先读本文件对应 Stage 与「已废弃设计」「重要设计决策与机制边界」，再改源码与测试；不得重新引入已废弃设计，不得用缺失夹具或放宽断言换通过率，不得把真实报告/证据/私有数据带入公开仓库或安装包。

---

## 最终验收摘要（v1.0.2 Stable）

| 项 | 结果 |
|---|---|
| 开发回归（最终源码，公开工作树） | 1143 项 / 24 套件：**1141 通过 / 0 失败 / 2 显式跳过**（M8-H 历史 wire 缺失、`R2-FX2` 缺作者本地规则夹具）；本轮未在本地含作者夹具树复跑 |
| 当前发行包结构 | v1.0.2 白名单 76 文件；`check-package --tarball` PASS；工作树逐字节一致（仅根 package.json pack 换行规范化）；字节数/SHA-256 以 GitHub Release v1.0.2、`release/SHA256SUMS.txt` 与 `release-lock-1.0.2.json` 为准（包内不写自身哈希） |
| 发布一致性 | `verify-release` PASS；三资产实际字节/SHA-256 与 lock/SUMS 一致；独立下载复算一致；v1.0.2 Tag 与 Release 对应同一最终 commit；v1.0.1 Tag/Release/资产冻结未动 |
| 机制接入（v1.0.2 核对） | 实际运行：前台推演装配、`character_consider`、静态目标/立场、认知与状态证据隔离、驻留、自动语义整理；未接入/未实现：动态状态自动写入、目标/计划/承诺持久更新、通信渠道/逐人回执、后台状态维护、后台 Worker、后台自主行动/剧情（未伪装启用） |
| 自动语义整理（v1.0.2） | 默认静默运行，无用户开关/设置接口/环境变量入口；历史 `semantic.enabled=false` 不再阻止运行且不迁移/改写旧数据；内部 `autopilot.config.enabled` 仅测试/故障保护；输出仅可失效派生知识，不写事实账本、不驱动行动 |
| 模式不可变（纳入 v1.0.2） | 创建前选择、`story.json` 创建即锁定；跨模式 409、同模式幂等；官方/M3-A Fork、copyBranch、归档/恢复/重启/升级继承；UI 只读；P1–P6 修正纳入正式发行 |
| 并发/锁收口（v1.0.2） | `prepareJourney` 创建+绑定同故事写锁、锁内绑定复核；`saveJourneyDraft`/`startNativeJourneyTask` 标题在故事写锁内钉住；会话/标题事件与故事锁串行；新增 `stage6-v102-locks.test.mjs` |
| 真实宿主/模型历史证据（Stage 5 候选 927,620 字节 / 77 文件等） | Formal/Pure/图片/BC/标题/Fork/删除等证据来自 Stage 5 候选；v1.0.1 语义默认验收与模式 UI 验证来自各自中间候选；v1.0.2 正式包执行自动化回归、构建校验、干净克隆、隔离安装/启动与针对性宿主验证，**未重跑全部真实模型/图片/BC 长链路或大规模样本**；不能表述为同一包复验 |
| 公开交付 | GitHub main + tag `v1.0.2` + Release v1.0.2（独立新发行）；`v1.0.1` 冻结；不发布 DSH Market、不升级宿主、不进入 Stage 7、不开启 v1.0.3 |
| 未做/边界 | 历史报告/审计原稿/证据/旧候选包保留开发环境待 Stage 7；真实模型覆盖有限；不宣称无限上下文/进程级隔离；Stage 2 未接入机制留待后续工程；后台自主行动/剧情未实现 |

**Stage 6 / v1.0.2 最终结论：PASS**（前提是 v1.0.2 发布后独立下载复算与资产一致性校验通过；若校验失败则 FAIL 并停止发布）。`v1.0.1` 的 Tag、Release 与资产保持冻结。

---

*本文件随安装包与公开仓库分发。内部验收报告、审计原稿、测试证据与私人资料不进入安装包；其可公开的结论已汇总于此。*
