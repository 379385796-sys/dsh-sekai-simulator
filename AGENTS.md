# SEKAI Simulator v1.1.0 — 维护者接续

**当前状态：** **v1.1.2 — Simulation Optimization（正式发行；GitHub Release v1.1.2，tag `v1.1.2`）**，以已公开发行的 **v1.1.0 — World Simulation**（公开仓库 `379385796-sys/dsh-sekai-simulator`；正式发行身份以 tag `v1.1.0` 与对应 GitHub Release 为准）为基线。**v1.1.3 为 Phase 04 发行候选，尚未发行（无 tag、无 GitHub Release、无 `release/` v1.1.3 资产）**；候选工作树基于 v1.1.2 正式源码，不改变已冻结的 v1.1.0、v1.1.1、v1.1.2 的 Tag、Release 与资产。
**验证宿主：** DeepSeek Harness Desktop 0.4.0-rc.1 / Windows（`engines.dsh` 精确 `0.4.0-rc.1`）。v1.1.2 与 v1.1.3 候选只声明与验证该宿主版本；v1.1.0 的历史真实验证记录仍限于 0.3.0-rc.4。均只用过作者账户的 DeepSeek V4.1 Flash 1214；不得假设其他宿主预发布、未来正式版、其他供应商或 macOS/Linux 兼容，也不得把 v1.1.1 的 2 轮真实推演表述为重跑了 v1.1.0 的 21 轮样本。
**生产规则：** 基础规则 `author-production-r3-2026-12-15@2026-12-15.r3`；世界附录为随包分发的 `production-world/` World R2，两者分别核验、共同装配，不把世界规则写入作者 `rules/`。
**发布边界：** v1.1.0 发布范围为干净 TGZ、SHA256SUMS 与 release-lock；不升级宿主，不在本版本恢复旧路线图或增加后续版本计划。DSH Market 更新沿用既有条目提交 PR，以外部审核结果为准，不直接改写市场数据。内部验收报告、审计原稿、真实推演、测试证据与旧候选包只留开发环境，不随安装包分发、不提交公开仓库。

## 1. 先读什么

1. [CHANGELOG.md](CHANGELOG.md)：Stage 1–6 与 v1.1.0 正式发行节，包含功能/机制、Bug 根因与修复、架构迁移、**已废弃设计（禁止恢复）**、兼容性、设计决策与机制边界、最终验收与已知限制。修改机制前必须先读对应节。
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

## 3. 验证命令

在仓库根目录（Node ≥24.9，Windows PowerShell 5.1 用 `powershell -NoProfile -ExecutionPolicy Bypass -File …`）：

```powershell
$env:SEKAI_RULE_INTEGRITY_TEST='1'
$env:D1B_RUNTIME_REQUIRE="$PWD/node_modules/@deepseek-ai/dsh-llm/package.json"
node --test --test-reporter=tap "source/test/*.test.mjs"
```

- 安静环境运行；v1.1.3 候选的测试文件清单、最低测试总数与**仅有的两项允许跳过**由 `scripts/release-test-manifest.json` 固定，`scripts/release-test-gate.ps1` 运行全量测试（串行、`--test-concurrency=1`）并审计 TAP 汇总计数，拒绝未授权新增的 skip/todo 或测试文件遗漏，将实际计数与 TAP 证据写入 `.release-audit/`（仅开发环境，不随包分发、不提交公开仓库）。v1.1.3 候选冻结构建实测 1408 项 / 24 套件（1406 通过、0 失败、0 取消、2 跳过、0 todo，143 个测试文件，清单最低总数 1408，清单 SHA-256 `2d7521ac…`），实际计数与 TAP 证据见 `.release-audit/v1.1.3/v1.1.3.audit.json`（v1.1.2 正式版为 1224 项，v1.1.1 为 1192 项）。两项固定跳过仍为 `scene-presentation.test.mjs` M8-H 历史 wire 锚点（9/9 原始证据缺失）与 `R2-FX2`（本地作者规则夹具不在公开仓库）。未放宽断言、未伪造夹具；历史基线与真实模型证据详见 CHANGELOG 与各阶段报告。发布/候选构建统一使用 `scripts/release-test-gate.ps1`（串行、`--test-concurrency=1`），避免并行测试在 Windows 上互相干扰产生假失败；全量测试先于打包，测试门禁失败时不进入打包。
- 历史缺件：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`truth-conflict-extension.json`、`fixture/m8c-story-beats.json` 及相关 wire 不可恢复；替代夹具为合成等价物，不计为通过。
- 构建正式包或隔离候选：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1`（先运行 `scripts/release-test-gate.ps1` 全量门禁：按 `scripts/release-test-manifest.json` 核对测试文件清单、最低总数与仅有的两项允许跳过，审计 TAP 计数并写入 `.release-audit/v1.1.3/`；全量测试通过后才执行 pnpm pack，再 `check-package --tarball --audit-out …`、生成 `SOURCE_CORRESPONDENCE-1.1.3.json`、实算 release-lock/SHA256SUMS 并运行 `verify-release`）。脚本不递归清理已有目录；可用 `-OutDir` 指向独立候选目录，避免覆盖 `release/` 中的正式资产；目标目录已存在同名 v1.1.3 资产（TGZ、release-lock 或对应关系文件）时脚本直接拒绝覆盖。
- 任何候选构建后必须重新实算字节与 SHA-256，不能沿用旧值；最终提交前检查 `git diff --check`、工作树与包内文件一致性。

## 4. 发布与文档边界

- 包内文档只含 `README.md`、`CHANGELOG.md`、`docs/INSTALL.zh-CN.md`；产品介绍 HTML 与维护指南留在公开仓库文档区，AGENTS 仅维护者可见，不随包分发。Release 摘要写在 GitHub Release 并链接 `CHANGELOG.md`。公开文档只陈述已正式发行的 v1.1.2 能力与已验证结果；v1.1.3 仅标记为发行候选（尚未发行），不构成发行承诺，其变更、验证与已知边界在 CHANGELOG v1.1.3 节由 lead 按已确认事实定稿（未确认项保持 `LEAD-TODO`，不得虚构性能、测试或真实验收结果）。
- 发布资产：v1.1.2 正式发行包见 GitHub Release v1.1.2 附件与仓库 `release/local-dsh-sekai-simulator-1.1.2.tgz`、`release/SHA256SUMS.txt`、`release/release-lock-1.1.2.json`；历史 v1.1.0、v1.1.1 及更早资产保持冻结。`release/SHA256SUMS.txt` 为当前版本单行文件（构建脚本行为），历史冻结版本的校验以各自 GitHub Release 附件为准。包内不写自身哈希。正式发行元数据或文案改变后必须重建并重新校验，不得沿用旧 TGZ 哈希；历史 Tag/Release/资产保持冻结，不覆盖。
- v1.1.3 候选尚未生成正式资产：在 lead 完成代码冻结、门禁与真实验证并执行发行构建前，`release/` 继续只保存 v1.1.2 及更早冻结资产，不得提前写入 v1.1.3 TGZ、`SHA256SUMS.txt` 或 release-lock。v1.1.3 发行资产为 TGZ、`SHA256SUMS.txt`（单行）、`release-lock-1.1.3.json` 与 `SOURCE_CORRESPONDENCE-1.1.3.json`（tgz 普通文件 ↔ 工作树/基线字节对应；锁内记录 `build`、`name`、`host`，由 `verify-release.mjs` 实算校验）；对应关系文件与审计证据不放入安装包。
- 公开仓库安全：只提交运行源码、公开测试、公开文档、截图、发布脚本与正式包；不提交内部报告/审计原稿/证据/真实故事记录/凭据/沙箱数据/旧候选包；不 force push、不改写历史；历史隐私风险单独报告。
- 本地未跟踪的内部工作目录、测试依赖、研究档案与实验日志不擅自删除，也不要 `git add -A`；正式发布只提交白名单公开内容。
