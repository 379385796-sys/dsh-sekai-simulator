# SEKAI Simulator v1.0.1 — 维护者接续

**当前版本：** v1.0.1 Stable（公开仓库 `379385796-sys/dsh-sekai-simulator`，tag `v1.0.1`，GitHub Release v1.0.1）。
**实测宿主：** DeepSeek Harness Desktop 0.2.2-rc.5 / Windows。不得假设 0.2.3 / 0.3.0 兼容。
**生产规则包：** `author-production-r3-2026-12-15@2026-12-15.r3`。
**发布边界：** 不发布 DSH Market、不升级宿主、不开启 v1.0.2；内部验收报告、审计原稿、测试证据与旧候选包保留在开发环境，等待 Stage 7 统一处理，不随安装包分发、不提交公开仓库。

## 1. 先读什么

1. [CHANGELOG.md](CHANGELOG.md)：Stage 1–6 完整演进记录，包含功能/机制、Bug 根因与修复、架构迁移、**已废弃设计（禁止恢复）**、兼容性、设计决策与机制边界、最终验收与已知限制。修改机制前必须先读对应 Stage 与「已废弃设计」「重要设计决策与机制边界」。
2. [README.md](README.md)：产品定位、真实界面、下载安装与模式说明。
3. [docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md)：安装、首次规则部署、升级、回退、删除边界。
4. 源码入口：`source/index.js`、`source/store.js`、`source/agent.js`、`source/client.js`、`source/plugin-admission.js`、`source/story-title.js`、`source/fork-restore.js`、`source/deletion.js`；模块职责表见 CHANGELOG「模块与文件职责索引」。

## 2. 硬约束（不得违反）

- 不恢复独立故事工作台/旅程列表/手动综合 Prompt 输入框；故事管理走宿主原生会话（新建、切换、原生 Fork、归档、恢复、Rewind）。
- 不引入 `pending_beat`、动态意图状态机、自动心理事实、强制 NPC 主动行动、自动卸载离场人物核心卡；不把资料读取写成事实；不把 formal 规则扩展到 pure。
- 不依赖 `dsh-archive-manager` 作为默认路径；rc.5 无公开永久删除会话 API 时“删除故事及原生会话”保持 fail-closed；不直接删原生会话文件；不主动删除外部 Memory/BC/第三方数据。
- Fork 不得继承父故事最新状态；缺历史证据必须分别确认 State/Scene；证据不足/歧义 fail-closed；不能用最新状态冒充切点。
- 账本、索引、规则损坏一律 fail-closed；不伪造缺失历史夹具、不以放宽断言换通过率。
- 不在包内放测试卡/测试规则/夹具/探针/内部报告/凭据/私有路径/旧候选包；`source/cards` 不再存在（测试卡仅 `source/test/fixtures/cards/orin.md`）。
- 不重新引入 `source/semantic/lifecycle-probe.js` 探针；不恢复 `RELEASE_NOTES_1.0.1.md`、`docs/DEVELOPMENT_HANDOFF.md`、`docs/ARCHITECTURE.md` 这类多份并行文档。
- 低频语义记忆整理默认开启（`explicit.enabled ?? semanticDefaultEnabled()`，`SEKAI_SEMANTIC_ENABLED=0|false|off|no` 可全局关闭，故事信息中可逐故事关闭）；不得改回默认关闭，不得让它自动写世界事实或驱动人物行动；旧故事缺 `semantic` 字段默认开启且不改写旧数据。

## 3. 验证命令

在仓库根目录（Node ≥24.9，Windows PowerShell 5.1 用 `powershell -NoProfile -ExecutionPolicy Bypass -File …`）：

```powershell
$env:SEKAI_RULE_INTEGRITY_TEST='1'
$env:D1B_RUNTIME_REQUIRE="$PWD/node_modules/@deepseek-ai/dsh-llm/package.json"
node --test --reporter=tap "source/test/*.test.mjs"
```

- 安静环境运行；全量基线：**1132 项 / 24 套件 / 1131 通过 / 0 失败 / 1 显式跳过**（本地开发树；公开干净克隆不含作者本地规则夹具，为 1130 通过 / 0 失败 / 2 显式跳过——多出 `R2-FX2`）。唯一固定跳过为 `scene-presentation.test.mjs` M8-H 历史 wire 锚点（9/9 原始证据缺失，保留 skip，不伪造）。
- 历史缺件：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`truth-conflict-extension.json`、`fixture/m8c-story-beats.json` 及相关 wire 不可恢复；替代夹具为合成等价物，不计为通过。
- 构建正式包：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1`（等价于 pnpm pack + `check-package --tarball` + 实算 lock/SHA256SUMS + `verify-release`）。
- 任何候选构建后必须重新实算字节与 SHA-256，不能沿用旧值；最终提交前检查 `git diff --check`、工作树与包内文件一致性。

## 4. 发布与文档边界

- 包内根文档：`README.md`、`CHANGELOG.md`、`docs/INSTALL.zh-CN.md`；Release 摘要写在 GitHub Release 并链接 `CHANGELOG.md`。
- 发布资产：`release/local-dsh-sekai-simulator-1.0.1.tgz`、`release/SHA256SUMS.txt`、`release/release-lock-1.0.1.json`；包内不写自身哈希。
- 公开仓库安全：只提交运行源码、公开测试、公开文档、截图、发布脚本与正式包；不提交内部报告/审计原稿/证据/真实故事记录/凭据/沙箱数据/旧候选包；不 force push、不改写历史；历史隐私风险单独报告。
- 本地未跟踪的内部工作目录（如 `_stage6_work/`、`_r2_work/`、`_stage3_memory_audit/`、`corpus/`、`fixture/`、`probes/`）保留到 Stage 7 处理，不擅自删除，也不要 `git add -A`。
