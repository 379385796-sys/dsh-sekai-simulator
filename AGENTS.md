# SEKAI Simulator v1.0.3 — 维护者接续

**当前状态：** v1.0.3 **DSH 0.3.0-rc.4 兼容维护**（公开仓库 `379385796-sys/dsh-sekai-simulator`；tag `v1.0.3` 与 GitHub Release v1.0.3）。正式发布完成前不得在文档或提交中称 v1.0.3 已发布/Stable。`v1.0.2`、`v1.0.1` 的 Tag、Release 与资产保持冻结，不得移动或替换。
**验证宿主：** DeepSeek Harness Desktop 0.3.0-rc.4 / Windows（`engines.dsh` 精确 `0.3.0-rc.4`）。v1.0.3 只在 rc.4 下验证；v1.0.2 及更早的完整真实模型验收宿主为 0.2.2-rc.5。不得假设其他 0.3.0 预发布、未来 0.3.0 正式版或 macOS/Linux 兼容。
**生产规则包：** `author-production-r3-2026-12-15@2026-12-15.r3`。
**发布边界：** 不直接发布或改写 DSH Market、不升级宿主；市场收录与条目更新通过 `awesome-dsh-plugin` 的 PR 提交，以外部审核结果为准（本轮不发 Market PR）。内部验收报告、审计原稿、测试证据与旧候选包保留在开发环境，等待 Stage 7 统一处理，不随安装包分发、不提交公开仓库。v1.0.3 仅做 rc.4 最小兼容维护，不新增机制、不改推演规则，Formal/Pure 不可变与统一引擎边界不变。

## 1. 先读什么

1. [CHANGELOG.md](CHANGELOG.md)：Stage 1–6 完整演进记录，包含功能/机制、Bug 根因与修复、架构迁移、**已废弃设计（禁止恢复）**、兼容性、设计决策与机制边界、最终验收与已知限制。修改机制前必须先读对应 Stage 与「已废弃设计」「重要设计决策与机制边界」。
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

## 3. 验证命令

在仓库根目录（Node ≥24.9，Windows PowerShell 5.1 用 `powershell -NoProfile -ExecutionPolicy Bypass -File …`）：

```powershell
$env:SEKAI_RULE_INTEGRITY_TEST='1'
$env:D1B_RUNTIME_REQUIRE="$PWD/node_modules/@deepseek-ai/dsh-llm/package.json"
node --test --test-reporter=tap "source/test/*.test.mjs"
```

- 安静环境运行；历史全量基线（v1.0.2，rc.5 依赖）：**1143 项 / 24 套件 / 公开工作树 1141 通过 / 0 失败 / 2 显式跳过**（M8-H 历史 wire 与 `R2-FX2` 缺作者本地规则夹具）。v1.0.3 在 DSH 0.3.0-rc.4 对应依赖下实际收集 **1147 项 / 24 套件，1145 通过 / 0 失败 / 2 跳过**；两项固定跳过仍为 `scene-presentation.test.mjs` M8-H 历史 wire 锚点（9/9 原始证据缺失）与 `R2-FX2`（本地作者规则夹具不在公开仓库）。未放宽断言、未伪造夹具；详见 CHANGELOG v1.0.3 节。
- 历史缺件：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`truth-conflict-extension.json`、`fixture/m8c-story-beats.json` 及相关 wire 不可恢复；替代夹具为合成等价物，不计为通过。
- 构建正式包：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1`（等价于 pnpm pack + `check-package --tarball` + 实算 lock/SHA256SUMS + `verify-release`）。
- 任何候选构建后必须重新实算字节与 SHA-256，不能沿用旧值；最终提交前检查 `git diff --check`、工作树与包内文件一致性。

## 4. 发布与文档边界

- 包内根文档：`README.md`、`CHANGELOG.md`、`docs/INSTALL.zh-CN.md`；Release 摘要写在 GitHub Release 并链接 `CHANGELOG.md`。
- 发布资产：`release/local-dsh-sekai-simulator-1.0.3.tgz`、`release/SHA256SUMS.txt`、`release/release-lock-1.0.3.json`；包内不写自身哈希。`v1.0.2`、`v1.0.1` 的 Tag、Release 与资产保持冻结，不再覆盖。
- 公开仓库安全：只提交运行源码、公开测试、公开文档、截图、发布脚本与正式包；不提交内部报告/审计原稿/证据/真实故事记录/凭据/沙箱数据/旧候选包；不 force push、不改写历史；历史隐私风险单独报告。
- 本地未跟踪的内部工作目录（如 `_stage6_work/`、`_r2_work/`、`_stage3_memory_audit/`、`corpus/`、`fixture/`、`probes/`）保留到 Stage 7 处理，不擅自删除，也不要 `git add -A`。
