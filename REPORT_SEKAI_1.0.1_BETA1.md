# SEKAI Simulator 1.0.1 Beta 1 工程报告

**版本：** 1.0.1-beta.1（Simulation Core Update）  
**正式工程：** `J:\Agent工作区\sekai-simulator-1.0.1-beta1`  
**报告日期：** 2026-12-06  
**发布状态：** 本地候选；未 Push、未远程 Tag/Release、未生产安装  
**新增模型请求：** 0

---

## 1. 现有插件架构与能力审查

SEKAI 已不是 Prompt 管理器，而是“权威故事状态 + DSH 原生会话/模型 + 可审计上下文投影”的组合系统。

| 层 | 既有能力 | 本次结论 |
|---|---|---|
| 宿主与 preset | `roleplay-lab` 独立 preset，普通 Agent 不加载；宿主 rc5 组合可安装 | 保留，不重写 |
| 请求边界 | 原生作者白名单、规则完整性、上下文准入、帧恢复与退休 | 保留并修复派生视图失效 |
| 事实与认知 | append-only ledger、来源/权限、认知隔离、候选不直接入帧 | 保留，不增加人物心理事实 |
| standing | 当前在场人物的作者目标投影、过期来源、玩家排除、预算 | 已有，不重复开发 |
| 世界与记忆 | 作者世界资料、按当前查询激活、BM25/证据选择、去重和预算 | 修复查询驱动视图的帧身份 |
| 上下文生命周期 | 单帧可校验、可退休、可复用、分支隔离、恢复检查 | 保留架构，做最小缓存修复 |
| Fork/Resume | 宿主历史切点核对、稳定资料继承、可变状态分离、来源审计 | 保留，未伪造全状态回放 |
| 语义整理 | 队列、租约、预算、去重、恢复与证据边界 | 未改，不接入新意图状态机 |
| 规则部署 | 固定 manifest/hash、原子目录发布、不同版本不覆盖 | 扩展为新旧策略并存与显式回退 |

## 2. 研究成果与既有实现的对应关系

- **静态人物目标前景化：** `standing.js` 已实现。本次未新增动态人物意图，也不把角色卡目标当成当前场景决定。
- **跨轮截回：** 研究支持“最小总则候选局部有效但不稳定”。本次以新公共默认副本提供，不实现完整 pending_beat。
- **当前作者输入识别：** `author-input-binding.js` 只接受原生 `source.kind=user`，能隔离 runtime-context、插件帧和维护消息，未放宽。
- **长程信息组织缺陷：** 发现世界/记忆派生视图随作者查询变化，但旧生命周期 revisions 未覆盖，导致旧帧复用。属于确定性工程缺陷，可独立修复，不需要用模型实验证明。
- **压缩与分支：** DSH 原生 compaction、Billion Context、SEKAI 生命周期是不同层。本次不改外部插件，不将条件性放大器写成根因。
- **质量验收边界：** 不以字数证明质量，继续保护沉默、拒绝、暂缓、作者控制权和真回球。

## 3. 发现的实际工程问题

### 3.1 派生上下文帧错误复用（主要修复）

`promptPartsForStory()` 用当前作者查询派生世界与记忆，但旧 `revisions` 只看 world.json、账本、场景、人物卡、规则等版本。作者改道或推进时间后，文本已经变化，revision 却可能不变，旧帧继续复用。

影响：当前有效资料没有稳定进入生成前景，形成长期连续性风险。它不是“模型疲劳”，也不需要新增人物状态机。

**历史来源：** 公开 1.0.0 提交 `4ec3f30` 已有同一缺陷：世界 revision 只含 `world.json` 版本/哈希，记忆没有 revision；作者查询驱动派生已存在。后续三次 1.0.1 提交只改安装包装，未引入或修复该业务缺陷。更早逐提交来源无法由现有 Git 历史继续拆分。

### 3.2 默认规则升级缺少新旧并存路径

直接替换默认总则会使旧用户已部署规则在新白名单下失效。需要版本化策略和回退，而不是静默迁移。

### 3.3 检查/实验装配与生产不一致

Inspector 和 `abTurn` 漏掉 standing/world，导致检查器和实验系统看不到生产主链已有信息，可能误判投影是否生效。

### 3.4 构建与测试可维护性

- 构建脚本在未设置 `DSH_HOME` 时直接 `Join-Path` 报错。
- 历史 `production-rule-fixture` 未随公开仓库提供，影响部署回归。
- 历史 probes/corpus/fixture 另缺，旧测试报告已注明；本次不伪造。

## 4. 本次完成的源码修改及原因

### 上下文与投影

- `source/context-lifecycle.js`
  - `revisions.world` 加入投影哈希、时间条件和当前地点；
  - `revisions.memory` 仅含实际帧哈希和命中 ID；
  - 查询不同但有效结果相同仍复用，排除候选词面差异不触发刷新。
- `source/index.js`
  - 计算世界投影与记忆投影摘要；
  - 不把作者原文写入 revision；
  - Inspector 和 `abTurn` 补 standing/world。

### 规则与回退

- `production-rules/角色推演总则 v6.1.3.txt`：只追加 D 版“同一节点的跨轮处理”。
- `production-rules/manifest.json`：新 ID/version/hash。
- `source/rule-pack.js`：新 `production-beta1`，旧 `production` 完整保留；新版默认配置对完整旧官方包自动沿用旧策略，损坏或未知包不放松。
- `source/index.js`：`rulePack.effectiveProfile` 显示实际策略，运行中重载同步更新有效策略。
- `source/cordis.patch.yml`：新 bundle 默认新策略。
- `source/deploy-production-rules.mjs`：默认新包，支持 `--policy production` 回退，已有不同版本不覆盖。
- `legacy-production-rules/`：随 Git 和 tgz 发行的旧公共包回退副本，不依赖 Git 忽略的开发 fixture。

### 构建与文档

- `scripts/build-release.ps1`：空 `DSH_HOME` 安全回退；build 标记更新。
- `scripts/check-package.mjs`：支持新旧 production 策略声明。
- `package.json`、`source/package.json`：1.0.1-beta.1。
- `README.md`、`source/README.md`、`docs/CHANGES-1.0.1.md`、`docs/INSTALL.zh-CN.md`：当前行为、兼容、回退与限制。
- `AGENTS.md`：Codex 接续、测试、发布和 Beta 2 边界。
- `RELEASE_NOTES_1.0.1-beta.1.md`：候选 Release Notes。
- `LICENSE`、`THIRD_PARTY_NOTICES.md`、`THIRD_PARTY_LICENSES/zod-LICENSE`：发行许可与固定 Zod 4.4.3 的第三方许可。
- `validation/`：DSH 独立 100 轮验收手册、三插件固定版本模板、隔离准备/检查/采集脚本。

## 5. 修改前后的实际差异

| 场景 | 修改前 | 修改后 |
|---|---|---|
| 作者查询改变世界激活结果 | world 文本变了，revision 可能不变，旧帧复用 | 投影哈希变化，退休旧帧并重新准入 |
| 作者查询改变记忆命中 | 新命中可能仍用旧帧 | 实际帧/命中变化才更新 |
| 查询文字不同但有效结果相同 | 应复用，但缺少明确契约 | 保持 revision，避免无意义重建 |
| 用户已有旧规则 | 替换默认包会 wrong-pack | 完整旧官方包自动沿用旧策略，损坏仍拒发，可显式回退 |
| 新安装 | 原公共包无跨轮语义 | formal 新包含候选，pure 不变 |
| 检查与实验 | standing/world 缺失 | 与生产装配一致 |
| 构建无 DSH_HOME | Join-Path 报错 | 正确回退到系统/显式工具 |

## 6. 已实现而无需重复开发的能力

- 角色卡与静态 standing 投影；
- 事实账本、认知隔离、作者来源与秘密可见性；
- 单帧生命周期、恢复/退休、分支隔离与请求准入；
- 原子规则部署、规则哈希门禁；
- 原生会话绑定、宿主 fork/resume 证据；
- 语义队列的恢复、去重、预算和停用；
- 客户端安装与既有 UI。

本次没有把这些模块重写一遍。

## 7. 未采用的研究建议及原因

- **完整 pending_beat / 动态人物意图状态机：** 未验证必要性和效果，复杂度高，可能把模型判断错误固化为事实。
- **自动摘要或 Memory 写人物内心：** 权威与补造风险，违背事实边界。
- **改 DSH 请求构建、历史 Reasoning、压缩阈值：** 没有证据支持作为首选修复。
- **强制 NPC 每轮行动、增加神态/字数：** 会把规则问题换成机械性，损害自主性。
- **同时修改多个插件：** 无法判断有效因素，超出本版本责任边界。
- **继续消耗剩余 4 条研究请求：** 当前是工程实现与本地回归，不需要模型实验。

## 8. 测试与兼容性结果

### 基线与回归

工具：DSH Node 24.21.0、pnpm 11.28.5；rc5 归档依赖，仅测试用，Git 忽略。

- 修改前：694 项，678 通过，16 失败。
- 初次候选：702 项，685 通过，17 失败。
- 最终：703 项，686 通过，17 失败；相对基线新增 9 项全部通过。
- 最终失败的文件集合与基线完全相同，均来自缺失历史外部夹具的 7 个测试文件，没有新增产品断言失败。新增第 17 项来自 `m14-rule-integrity` 中同样依赖缺失 `probes/lib/bound.mjs` 的语义测试；测试总数增长使该项被单独计数，并非新回归。
- 旧规则测试仍覆盖缺文件、哈希篡改、错误 manifest/版本、错误模式请求零网络、合成策略隔离、冷启动不后退、场景 seed 边界、既有目录逐字节保留。已开始故事的初始模式锁定保留，formal/pure 在各自未开始故事中独立验证。
- 缺件：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`。未伪造。
- 受影响：`autopilot`、`communication`、`dialogue`、`elastic`、`m8k-scene-credibility`、`scene-presentation`、`semantic`；`m14-rule-integrity` 的一个语义测试也依赖 bound.mjs。

### 定向结果

- 世界与记忆 revision 正反测试：通过。
- 新旧规则、部署、回退、请求完整性：通过。
- 规则相关可执行旧测试：通过（仅 probes 依赖的语义测试除外）。
- 发行包：101 项，42 个服务端模块、119 条 import 全部可解析，无 node_modules/source/test。
- 从实际 tgz 解包后，旧规则 formal/pure 校验和独立回退部署通过。

### 隔离安装与宿主

- 在独立 DSH Home 安装最终 tgz，挂载 roleplay-lab，默认 production-beta1。
- 部署规则后 `/x-rp-lab/status` 200，新规则包 `author-production-beta1-2026-12-06`，`issue:null`。
- 另完成合成故事创建、场景保存、原生会话绑定；禁用 404；恢复后故事/场景/绑定/规则保留。
- 未复制真实故事、角色卡、Session 或生产 profile。
- 从 tgz 的验收脚本在 J 盘 exFAT 新 Home 安装 SEKAI + Billion Context 0.1.218 + Memory 0.47.0 并部署规则成功；显式 hoisted 解决 exFAT 无 symlink 限制。
- 三插件隔离宿主实际加载：SEKAI status 200、Memory 路由已注册且未授权 API 401、Billion Context 隔离日志/SQLite 生成；组合配置含 gate，更新通道关闭；隔离检查通过。
- 验收采集器生成 25 文件、三插件版本清单与 SHA-256。未执行真实模型请求或 100 轮。

### 未验证

- 真实模型生成与长期使用、跨人物/题材改善；
- DSH rc.1/rc.3、非 Windows；
- 生产 1M 高占用压缩、真实用户数据迁移；
- 公开 GitHub 托管安装、远程 Release、生产安装。

## 9. 已验证与尚未验证的实际效果

**已验证：** 确定性帧失效被修复；相同有效视图可复用；新规则可部署；旧规则可回退；篡改仍拒发；包可安装加载；数据在禁用/恢复后保留。

**未验证：** 候选条款是否稳定改善人物主动性、表现力、剧情推进；是否减少重复截回且不引入解释化/停轮代价；跨人物和长期是否有效。不能把本次工程结果写成“长程衰减已解决”。

## 10. 版本、构建与 GitHub Release 准备

- 目标版本：`1.0.1-beta.1`
- 拟 Tag：`v1.0.1-beta.1`
- 拟 Release：`SEKAI Simulator 1.0.1 Beta 1 — Simulation Core Update`（Pre-release）
- 发行包：`release-beta1/local-dsh-sekai-simulator-1.0.1-beta.1.tgz`
- 字节：778,730
- SHA-256：`a06965233443789f66bfc91ab866faa86ed0879eb1767e9bf17478960e3acd74`（以 `release-beta1/SHA256SUMS.txt` 为发布校验源）
- 规则 manifest：`9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2`
- Release Notes：`RELEASE_NOTES_1.0.1-beta.1.md`

远程当前仅 1.0.0 `main`，无 Tag/Release。origin 已核验，不推送。研究档案、`.sandbox`、测试依赖、日志与本地 fixture 不进入公开提交；`legacy-production-rules/` 是需要公开发行的旧规则实体，明确纳入包和 Git。100 轮验收及外部审查通过前不远程发布或生产安装。

## 11. Codex 接续方式

正式根目录固定为 `J:\Agent工作区\sekai-simulator-1.0.1-beta1`。先读 `AGENTS.md`、`docs/CHANGES-1.0.1.md`、`docs/INSTALL.zh-CN.md` 与本报告。

- E 盘仅作历史来源，不建立正式依赖。
- 研究档案只读，不进入 Git。
- `production-rules/` 是当前默认；`legacy-production-rules/` 是随包旧规则回退。
- DSH 按包内 `validation/README.md` 独立执行 100 轮；未验收前不进入 pending_beat 或 Beta 2。
- 远程 Push、Tag、Release、生产安装和规则替换须负责人批准。

## 12. 已知风险与需批准事项

1. 规则候选跨人物/长期稳定性未知，可能仍有重复截回、解释化和停轮代价。
2. 旧历史夹具缺失使部分语义/恢复测试不可执行，需原夹具恢复后补验。
3. 当前 pnpm/DSH 插件包装器在本机路径转发上有工具链限制；验收脚本显式使用 `file:J:/...` 与 hoisted，已在中文 exFAT 路径实测。其他文件系统/pnpm 版本未验证。
4. Memory 初始验收使用词法检索，BGE-M3 向量模式需另行隔离安装并记录版本；三插件协作只完成无模型预检，真实压缩/召回效果待 100 轮。
5. 生产规则更新必须保留旧包与备份，不能直接覆盖用户 dataDir。
6. 发布前需再次审查 Git 历史与 Release 附件；本报告不包含任何凭据值。

**批准前停止：不 Push、不远程 Tag、不 Release、不生产安装、不进入 Beta 2。**
