# SEKAI Simulator v1.1.2 — 维护者接续

**当前状态：** **v1.1.2 — Simulation Optimization（2026-12-29 正式发行）**，公开仓库 `379385796-sys/dsh-sekai-simulator`；发行提交 `488bded`，附注标签 `v1.1.2` 指向该提交，GitHub Release 为 `https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.2`。三件套位于仓库 `release/`（`local-dsh-sekai-simulator-1.1.2.tgz` 1,071,597 字节、SHA-256 `5bfaf2ee…`；`SHA256SUMS.txt`；`release-lock-1.1.2.json`）；公开正式版为 v1.1.2。v1.1.1、v1.1.0、v1.0.3、v1.0.2、v1.0.1 的 Tag、Release 与资产保持冻结，不得移动、替换或覆盖。DSH Market 条目更新 PR 为 `awesome-dsh-plugin/awesome-dsh-plugin#27839`（待审核，以审核结果为准）。
**2026-12-29 语义记忆架构专项：** 已完成实验与真实对照，但成本、复核可用性、听者正确性与召回综合收益不足，**不采用实验架构**；正式发行包沿用 `3840de1e…` 候选的全部运行时代码、规则与世界文件，仅更新三份公开文档（README/CHANGELOG/INSTALL）后重建，最终 TGZ 为 `5bfaf2ee…`；旧 `localSpeaker` 路径仍是正式版的语义实现。实验源码归档于 `_SEKAI_v112_Research/PHASE04-PREQUAL/semantic-architecture/experiment-20261229-code/`，报告与审计见该目录 `ARCHITECTURE_REVIEW.md` 与 `audits/`。
**验证宿主：** DeepSeek Harness Desktop 0.4.0-rc.1 / Windows（`engines.dsh` 精确 `0.4.0-rc.1`）。v1.1.2 与 v1.1.1 只声明与验证该宿主版本；v1.1.0 的历史真实验证记录仍限于 0.3.0-rc.4。均只用过作者账户的 DeepSeek V4.1 Flash 1214；不得假设其他宿主预发布、未来正式版、其他供应商或 macOS/Linux 兼容。v1.1.2 既有两套各 6 回合 Formal 样本，发行前预审另补充 F1 10 回合与 P1 8 回合真实对照；均不构成稳定质量优势结论，盲评存在分歧且两版用户指令响应均有缺口。不得把 v1.1.2 的样本表述为重跑 v1.1.0 的 21 轮样本，也不得把 v1.1.1 的 2 轮表述为 v1.1.2 的复验。
**生产规则：** 基础规则 `author-production-r3-2026-12-15@2026-12-15.r3`；世界附录为随包分发的 `production-world/` World R2，两者分别核验、共同装配，不把世界规则写入作者 `rules/`。
**发布边界：** v1.1.2 已按作者 2026-12-29 授权正式发行；历史版本的 Tag、Release 与资产保持冻结，不得移动或覆盖。发布范围为干净 TGZ、SHA256SUMS 与 release-lock；不升级宿主，不在本版本恢复旧路线图或增加后续版本计划。DSH Market 更新沿用既有条目提交 PR（当前 #27839），以外部审核结果为准，不直接改写市场数据；后续修改或新发行仍须作者授权。内部验收报告、审计原稿、真实推演、测试证据与旧候选包只留开发环境，不随安装包分发、不提交公开仓库。
**最终核对记录（2026-12-29，final-review14 GO 后按 P2 修正 CHANGELOG 措辞、删除包内残留内部报告路径并重建；final-review15 对最终字节判 GO；作者随后授权正式发行）：** 最终候选在发行前预审的语义门禁（严格同句归属、`clause-subject-shift`、连接词后最后主语、上一引语 post-tag 不回灌、当前段未具名发言主体、同一引语冲突拦截、`pre-action-tag`、`pre-paragraph-attribution`、段首未具名/多引语/声音线索/换主语边界、`reception` 收紧、受话/观察对象为无名者或多人时的介引、相邻逗号后置归属、受话例外加第三具名主语与代词后置归属边界、未具名修饰/动作逗号主语与具名观察者前文、时间状语后第三具名主语边界、final-review10 的未具名/连接词/副词跨逗号、具名感知者与宾语、动作旧主语“他才说”边界、final-review11 的未具名跨动作分句/叫喊受事/时间状语变体/动作旧主语代词宾语/具名感知者受话结构边界、final-review12 的代词宾语中间动作主语与已列时间短语边界、final-review13 的分钟/秒/小时/工夫等时间短语与冲/对着/朝着/向着/看着/望着等受话结构边界）、恢复守卫 F5/F6、自动调度 D1/D2 与文档更新后重新构建并校验：候选 TGZ `1,072,112` 字节、SHA-256 `3840de1ecaf621e4752b23002666010850d1c325f8d2af6647f2ff164b38b787`，81 个普通文件逐字节核对通过（仅 `package.json` 末尾换行由 pack 规范化）；全量自动化为 **1224 项 / 24 套件，1222 通过 / 0 失败 / 2 显式跳过**（`final-tests18.tap`）。在隔离目录 `E:\sekai-v112-qa\final-install-home`（profile `finalweb`）通过 `dsh plugin --profile finalweb add <tgz>` 安装最终 TGZ，包内 `gate.js`、`protocol.js`、`autopilot.js` SHA-256 与工作树一致（`304ccc2e…` / `afc6ad12…` / `3d70795f…`），README/CHANGELOG/INSTALL 与工作树一致；真实宿主 Web 启动后 `/x-rp-lab/status` 返回 HTTP 200、`ok:true`、`presetId:roleplay-lab`、World R2 `valid:true`、语义调度器已安装，页面无 pageerror/console error，截图 `E:\sekai-v112-qa\final-install-ui-review15.png`（`final-install-smoke-review15.log`）（此隔离 profile 未部署规则包，故状态中 `rulePack` 为 missing，属预期待部署状态）。最终包未重跑设置页/清理两段确认（该 UI 路径在更早候选及此前构建已实测；终审后仅改语义门禁、恢复/调度与文档，未改 UI 与清理逻辑）；报告与证据在 `_SEKAI_v112_Research\PHASE04-PREQUAL\` 与 `FINAL_QA/`。预审的最终独立审阅另提出 1 项假设性 P2（嵌套确认层焦点圈）；在候选与此前构建中均未复现，切换确认层后焦点被正确拉回第一按钮，故未据此修改源码。final-review15 独立收口对最终字节判 GO（无 P0/P1；包内三份文档私有路径 0 命中；SHA256SUMS/lock、全量 1224/1222、隔离安装/状态复核通过）。**正式发行复核（2026-12-29）：** 以最终公开文档重建 TGZ **1,071,597 字节、SHA-256 `5bfaf2eebbb3e5951393a05a87fd844eea62190191c3ef2d3d2a10f6913578a0`**，81 个普通文件核对通过、check-package/verify-release/lock 通过；发布树全量测试 **1224 项 / 1222 通过 / 0 失败 / 2 跳过**；与已验收候选逐文件比较仅 README/CHANGELOG/INSTALL 三份文档更新，运行时代码、package manifest、规则与 World 文件逐字节一致；隔离 `E:\sekai-v112-qa\release-install-home`（profile `releaseweb`）安装正式 TGZ 后真实宿主状态检查 HTTP 200、`ok:true`、`presetId:roleplay-lab`、World R2 valid、语义调度器 installed、无页面错误（`rulePack` 缺失属未部署规则，预期）；三件套已随 GitHub Release 上传，Market 条目更新 PR 已提交（#27839，待审核）。内部验收报告、日志与截图不随安装包分发。

## 1. 先读什么

1. [CHANGELOG.md](CHANGELOG.md)：Stage 1–6、v1.1.2 正式发行与 v1.1.1/v1.1.0 发行节，包含功能/机制、Bug 根因与修复、架构迁移、**已废弃设计（禁止恢复）**、兼容性、设计决策与机制边界、最终验收与已知限制。修改机制前必须先读对应节。
2. [README.md](README.md)：产品定位、真实界面、下载安装与模式说明。
3. [docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md)：安装、首次规则部署、升级、回退、删除边界。
4. 源码入口：`source/index.js`、`source/store.js`、`source/agent.js`、`source/client.js`、`source/plugin-admission.js`、`source/story-title.js`、`source/fork-restore.js`、`source/deletion.js`；模块职责表见 CHANGELOG「模块与文件职责索引」。

## 2. 硬约束（不得违反）

- 不恢复独立故事工作台/旅程列表/手动综合 Prompt 输入框；故事管理走宿主原生会话（新建、切换、原生 Fork、归档、恢复、Rewind）。
- Formal / Pure 运行模式仅在故事创建（`story.json` 写入）前选择；创建后不可变（draft、bound-empty、started 均锁定），不与初始故事设定锁定混淆；Fork（含旧 M3-A `/native-fork/prepare`+`/claim`）、归档、恢复、重启、规则升级与插件升级均继承原模式；已创建故事仅只读展示；不得通过清绑定、重建记忆、替换规则等转换模式；既有故事跨模式 API 请求返回 HTTP 409，同模式幂等；不主动迁移/改写已有故事数据。
- 不引入 `pending_beat`、动态意图状态机、自动心理事实、强制 NPC 主动行动、自动卸载离场人物核心卡；不把资料读取写成事实；不把 formal 规则扩展到 pure。
- 不依赖 `dsh-archive-manager` 作为默认路径；rc.5 无公开永久删除会话 API 时“删除故事及原生会话”保持 fail-closed；不直接删原生会话文件；不主动删除外部 Memory/BC/第三方数据。
- Fork 不得继承父故事最新状态；缺历史证据必须分别确认 State/Scene；证据不足/歧义 fail-closed；不能用最新状态冒充切点。
- 账本、索引、规则损坏一律 fail-closed；不伪造缺失历史夹具、不以放宽断言换通过率。
- 不在包内放测试卡/测试规则/夹具/探针/内部报告/凭据/私有路径/旧候选包；`source/cards` 不再存在（测试卡仅 `source/test/fixtures/cards/orin.md`）。
- 不重新引入 `source/semantic/lifecycle-probe.js` 探针；不恢复 `RELEASE_NOTES_1.0.1.md`、`docs/DEVELOPMENT_HANDOFF.md`、`docs/ARCHITECTURE.md` 这类多份并行文档。
- 自动语义记忆整理为基础后台机制，默认静默运行：不得改回默认关闭、不得恢复用户开关/设置接口/环境变量关闭入口（`SEKAI_SEMANTIC_ENABLED` 已不再生效）；历史故事 `semantic.enabled=false` 等记录不再阻止运行且不批量迁移/改写；内部调度 `enabled` 配置仅保留给测试/故障保护；不得让它自动写世界事实或驱动人物行动。
- Stage 2 机制接入边界（2026-12-19 作者授权核对结论）：实际运行的是前台推演装配、`character_consider`、静态目标/立场、认知与证据隔离、自动语义整理；动态状态自动写入、目标/计划/承诺持久更新、通信渠道与逐人接收回执、后台状态维护任务、后台 Worker、后台人物自主行动/剧情尚未接入或未实现，不得用配置或空壳入口伪装已运行，不得新增后台自主行动系统或机械化触发规则。
- 世界模拟属于统一核心因果，不是独立事件生成器；不得为了证明世界有效强行制造事件。世界规则、人物—世界统一推演、Scene Seed 与历史叙事证据按 CHANGELOG v1.1.0 的边界协作；世界未知信息只作合理补全，不能改写已确立事实、作者权限或人物认知边界。
- `buildNarrativeFactDocs`/`narrativeFactView`/`sceneSeedToolPayload` 等原文叙事链路必须沿用与记忆主链路同源的当前视角/秘密可见性裁决；无法证明绑定可见就 fail-closed 不注入。叙事索引缓存必须包含会影响宿主原文可验证性的证据指纹，证据恢复后不能继续使用缺证的旧索引。
- 真实 DSH 语义调度必须遵循实际 `llm/stream`、`msg_stream_end`、usage、工具块投影与 `completeText` 终止协议；全局监听器同一宿主只安装一次并正确撤下。`max_tokens`/长度截断不是正常完成，允许有界有限恢复，预算耗尽明确终态，不能恢复为无限尾窗重试或把部分输出提交为完整结果。
- 状态来源、撤回、Fork 与普通 NPC 检索的确定性修复不得回退：空集合不等同未过滤；Fork 校验与恢复使用同一份新鲜快照；撤回/替换幂等且来源可追溯；无卡/未收录 NPC 的明确缺失结果在资料版本或目录实际变化前安全复用，正常资料查询不受限制。
- 语义门禁不得因先前的真实 0/6 accepted 而放宽：模型省略 `start`/`end` 且照抄外层引号时，只剥离一层成对引号后继续要求全篇唯一原文定位；引号外叙述、现实发言、在场、认知、作者身份与引号内区间边界均不得放宽。接受记录必须写回门禁核验后的 `quote`/`start`/`end`，模型原始值保留在 `modelSpan`。
- 当前正式版的语义归属仍由旧 `source/semantic/gate.js` 的 `localSpeaker` 中文归属词表/句法推断执行；**不得把 2026-12-29 的 attribution/review 实验架构描述为已发布或已采用**。该实验已证明旧词表在真实 speaker 错误和 span 偏移上并非安全；按“任一场内听者”口径，F1 已证实硬错由基线 3 条降为 0，但该口径把 H 放宽为任一听者，按主要受话人口径仍有 25/69（36.2%）非主受话人，17 条纠正中 1 条错纠、1 条理由矛盾。其余问题：F1 成本 6.30×（对齐 10 回合 9.42×）、多 JSON 解析失败一次丢失 8 条裁决（约 7 条 H 本正确）、4 条真实话语因引语合并被拒（1 条 S/H 全对）、主受话人口径下 25/69 非对象、多听者未改善；P1 19 条全对但仅 1.91×，且仍有 1 failed pass、1 条证据误伤。综合收益不足，已按作者“无法证明合理综合收益则保留原候选”收口。实验归档不得进入发行包；若未来重启该方向，必须先完成报告第 5.3 节的成本封顶、多对象容错/重试、证据重试、受话身份规则、合并引语拆分与多听者语义定义，再以同故事真实对照重新验收。

## 3. 验证命令

在仓库根目录（Node ≥24.9，Windows PowerShell 5.1 用 `powershell -NoProfile -ExecutionPolicy Bypass -File …`）：

```powershell
$env:SEKAI_RULE_INTEGRITY_TEST='1'
$env:D1B_RUNTIME_REQUIRE="$PWD/node_modules/@deepseek-ai/dsh-llm/package.json"
node --test --test-concurrency=1 --test-reporter=tap "source/test/*.test.mjs"
```

- 安静环境运行；v1.1.2 在 DSH 0.4.0-rc.1 对应依赖（`@deepseek-ai/cordis` 4.3.0、`@deepseek-ai/dsh-*` 0.4.0-rc.1）、Node 24.22.3 下实际收集 **1224 项 / 24 套件，1222 通过 / 0 失败 / 2 显式跳过**（含 R-1、语义门禁外层引号缺省下标、合法下标包引号、`modelSpan` 落盘保留与接受记录核验值写回、受话/观察对象为无名者或多人时的介引、相邻逗号后置归属、连接词后最后主语、上一引语 post-tag 不回灌、当前段未具名发言主体、代词后置边界、未具名修饰/动作逗号主语与具名观察者前文、时间状语后第三具名主语、未具名连接词/副词跨逗号、具名感知者发言与宾语、动作旧主语“他才说”、final-review11 与 final-review12 的代词宾语中间动作主语/已列时间短语回归、final-review13 的时间短语与受话结构回归）；v1.1.1 与 v1.1.0 分别为 1192 项 / 24 套件、1190 通过 / 0 失败 / 2 跳过。两项固定跳过仍为 `scene-presentation.test.mjs` M8-H 历史 wire 锚点（9/9 原始证据缺失）与 `R2-FX2`（本地作者规则夹具不在公开仓库）。未放宽断言、未伪造夹具；历史基线与真实模型证据详见 CHANGELOG v1.1.2、v1.1.1、v1.1.0、v1.0.3 节。使用 `--test-concurrency=1` 串行运行，避免并行计时断言在 Windows 负载下假失败；不使用 `--test-isolation=none`（共享模块状态会互相污染，产生大量假失败）。并发功能锁专项与性能 A/B 分开，不要混为吞吐或质量结论。**必须用仓库根目录运行并核对 TAP 非零用例数**；本轮曾因工作目录错误得到 `tests 0` 空跑，未采信为回归结果。
- 历史缺件：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`truth-conflict-extension.json`、`fixture/m8c-story-beats.json` 及相关 wire 不可恢复；替代夹具为合成等价物，不计为通过。
- 构建正式包：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1`（等价于 pnpm pack + `check-package --tarball` + 实算 lock/SHA256SUMS + `verify-release`）。该脚本包含 `Remove-Item -Recurse -Force` 清理临时 stage；在执行删除受限的会话中，请手工以全新暂存目录执行等价步骤（不删除已有目录）；被替代的旧候选可移入内部 QA 留档，不删除历史正式资产。v1.1.2 最终构建在最终源码/文档上重新实算 TGZ、SHA256SUMS 与 lock，并以全新隔离目录安装验证 TGZ 内文件与工作树一致。
- 任何候选构建后必须重新实算字节与 SHA-256，不能沿用旧值；最终提交前检查 `git diff --check`、工作树与包内文件一致性。

## 4. 发布与文档边界

- 包内文档只含 `README.md`、`CHANGELOG.md`、`docs/INSTALL.zh-CN.md`；产品介绍 HTML 与维护指南留在公开仓库文档区，AGENTS 仅维护者可见，不随包分发。Release 摘要写在 GitHub Release 并链接 `CHANGELOG.md`。公开文档只陈述 v1.1.2 正式发行、v1.1.1 与 v1.1.0 已实现能力、已验证结果和已知边界；不公开未来版本路线图或开发承诺。
- 发布资产：v1.1.2 正式发行资产为本仓库 `release/local-dsh-sekai-simulator-1.1.2.tgz`、`release/SHA256SUMS.txt`、`release/release-lock-1.1.2.json`；已随 GitHub Release v1.1.2 发布，历史 Tag/Release/资产保持冻结，不得移动、替换或覆盖。v1.1.1 及更早正式资产以各自 GitHub Release 附件为准；不得覆盖或声明改写历史版本资产。`release/SHA256SUMS.txt` 为当前发行构建的单行文件（构建脚本行为），历史冻结版本的校验以各自 GitHub Release 附件为准。包内不写自身哈希。正式发行元数据或文案改变后必须重建并重新校验，不得沿用旧 TGZ 哈希。
- 公开仓库安全：只提交运行源码、公开测试、公开文档、截图、发布脚本与正式包；不提交内部报告/审计原稿/证据/真实故事记录/凭据/沙箱数据/旧候选包；不 force push、不改写历史；历史隐私风险单独报告。本轮隔离实验目录（`E:\sekai-v112-qa`、`_SEKAI_v112_Research`、真实运行日志与 Profile 快照）含环境标识/会话数据，不纳入提交或发行包。
- 本地未跟踪的内部工作目录、测试依赖、研究档案与实验日志不擅自删除，也不要 `git add -A`；正式发布只提交白名单公开内容。
