# SEKAI Simulator 1.0.1 Beta 1 — Simulation Core Update

**状态：** 本地候选；尚未远程 Push、Tag、Release 或生产安装。  
**基线：** `fix/dsh-installable-bundle` / `f32beea`（包含此前三次 1.0.1 可安装修复提交）。  
**兼容基线：** DSH Desktop 0.2.2-rc.5；rc.1/rc.3 仅保留声明，未实测。

## 1. 本次范围

只处理推演内核：

1. **修复作者查询派生帧的缓存失效。** 世界资料和记忆检索不仅取决于 world.json/ledger/scene，也取决于当前原生作者查询。旧实现会让这些派生变化复用旧上下文帧，导致作者已经改道或推进时间，模型仍收到上一输入的信息。
2. **提供带跨轮语义的公共默认规则副本。** 候选条款来自 44 次最小修复验证中的 D 版；只用于 formal，不进入 pure。它不是已证明长期稳定的修复。
3. **规则升级可回退。** 新 `production-beta1` 与旧 `production` 并存。旧用户的规则目录和配置不被隐式迁移，部署器拒绝覆盖不同版本。新版默认配置遇到完整旧官方包时沿用旧策略；损坏或未知包不放松。发行包同时携带 `legacy-production-rules/`。
4. **检查与实验路径同源。** Inspector 和 `abTurn` 现在包含 standing/world，避免生产主链有目标/世界段而检查与实验路径缺失。

不包含 UI/UX、Beta 2 产品功能、pending_beat、动态人物意图状态机、DSH 请求构建重写、Memory/Billion Context 修改。

## 2. 实际代码与行为变化

### `source/context-lifecycle.js`

- `revisions.world` 新增派生投影视图、时间条件、当前地点信息。
- `revisions.memory` 只含实际帧哈希和命中 ID。查询原文、排除候选的词面原因不决定身份。
- 查询改变且有效视图改变 → 新 revision；查询改变但有效视图相同 → 复用原帧。
- 不把作者原文写入 revision 或账本，不新增持久化人物心理字段。
- 100 轮后新增 State 独立计龄：State/Scene 分别读取账本 `atState`，旧 State 的时间/地点/在场让位于作者输入、后续正文和较新 Scene；其他未冲突关系/承诺/秘密不自动改写。
- Inspector 去重 world-context，并按实际帧字段统计 StateNote/Standing。

### `source/index.js`

- 计算世界投影哈希与记忆投影摘要，供上述生命周期使用。
- Inspector 尾部补 standing/world；`abTurn` 与生产同样注入 standing/world。

### `source/rule-pack.js`、`production-rules/`、`source/cordis.patch.yml`

- 新默认策略 `production-beta1`：包 ID `author-production-beta1-2026-12-06`。
- 总则只追加“同一节点的跨轮处理”条款；其他四份规则原文不变。
- 旧策略 `production` 与旧 manifest/hash 完整保留。
- `compatibleRulePack()` 只对新版默认配置下的完整旧官方包选择 `production`；`status.rulePack.effectiveProfile` 显示实际策略。
- `legacy-production-rules/` 是随 tgz 和 Git 分发的旧包实体；`production-rule-fixture/` 仅为本地测试备份。

### `source/deploy-production-rules.mjs`

- 默认部署 `production-beta1`。
- 可用 `--policy production` 显式部署旧包回退。
- 已有不同版本仍保留，不做静默覆盖或混合。

### 测试

- 新增世界/记忆 revision 正反测试、规则新包/旧包/部署/回退/请求完整性测试。
- 修复旧规则测试的夹具组织，不改变生产锁定或准入语义。
- `legacy-production-rules/` 固定旧版并随发行包提供，`production-rules/` 是当前默认新版，不再混用。

## 3. 研究结果如何采用

- 采用：最小总则候选、静态目标前景化、可审计的确定性上下文组织、旧版本回退、原生作者来源隔离。
- 未采用：完整 pending_beat、动态意图库、自动摘要/记忆写剧情状态、强制 NPC 每轮行动、改 Reasoning/压缩阈值、增加主观质量评分体系。
- 原因：这些研究建议未验证、会扩大架构或威胁作者控制权/人物自主性。跨人物与长期稳定性只能在真实使用中验收。

## 4. 测试基线与当前结果

使用 DSH 自带 Node 24.21.0 与 pnpm 11.28.5；测试依赖复制自归档 rc5 ASAR，Git 忽略。

```bash
SEKAI_RULE_INTEGRITY_TEST=1 \
D1B_RUNTIME_REQUIRE="J:/Agent工作区/sekai-simulator-1.0.1-beta1/node_modules/@deepseek-ai/dsh-llm/package.json" \
node --test "J:/Agent工作区/sekai-simulator-1.0.1-beta1/source/test/*.test.mjs"
```

- 修改前可执行基线：694 项，678 通过，16 失败。
- 最终加固前：703 项，686 通过，17 失败；相对基线新增 9 项均通过。
- 100 轮后加固：706 项，693 通过，13 失败；新增 State/Scene/Standing 3 项通过，另恢复 4 个可执行断言。13 项仍全部为历史夹具缺失。
- 两组失败都来自缺少历史外部夹具的 7 个测试文件，不是新增产品断言失败。
- 缺件：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`。未伪造。
- 受影响文件：`autopilot`、`communication`、`dialogue`、`elastic`、`m8k-scene-credibility`、`scene-presentation`、`semantic`。另 `m14-rule-integrity` 的语义测试也依赖 bound.mjs。

`legacy-production-rules/` 已从仓库内同哈希旧 `production-rules` 恢复，随公开发行；`production-rule-fixture/` 仅作本地备份。真实模型生成、跨人物长期使用、rc.1/rc.3、非 Windows 与生产 1M 高占用压缩未验证。

## 5. 安装、升级与回退

新隔离环境部署：

```bash
node source/deploy-production-rules.mjs \
  --source "J:/Agent工作区/sekai-simulator-1.0.1-beta1/production-rules" \
  --isolated-data-dir "J:/path/to/isolated/home/roleplay-lab"
```

旧包回退（先按负责人批准备份并移开当前 `rules`，不得直接覆盖）：

```bash
node source/deploy-production-rules.mjs \
  --source "J:/Agent工作区/sekai-simulator-1.0.1-beta1/legacy-production-rules" \
  --isolated-data-dir "J:/path/to/isolated/home/roleplay-lab" \
  --policy production
```

- 已有不同版本会拒绝部署，原目录保留。
- 正式升级/回退/生产安装都需要负责人批准；不得直接操作用户 dataDir。
- 旧 `ruleIntegrity: production` 配置仍有效；新 bundle 默认 `production-beta1`。
- 旧版默认配置升级后，完整旧官方包自动按 `production` 使用；`status.rulePack.profile` 是配置值，`effectiveProfile` 是实际校验策略。
- 用户私人总则不在 E 盘或外部资料中被修改。

## 6. Codex 接续

先读：

1. 本文件；
2. `docs/CHANGES-1.0.1.md`；
3. `docs/INSTALL.zh-CN.md`；
4. `REPORT_SEKAI_1.0.1_BETA1.md` 与 `REPORT_SEKAI_BETA1_FINAL_HARDENING.md`（100 轮后加固）。

开发根目录固定：`J:\Agent工作区\sekai-simulator-1.0.1-beta1`。不得把 E 盘研究工程当正式依赖。研究档案只读，不进入 Git。正式 origin 是公开 GitHub；不得远程 Push/Tag/Release，除非负责人批准。

未开始：UI/UX、Beta 2、pending_beat、动态意图。独立 DSH 已对原哈希 `a0696523…` 候选完成 100 轮，裁决 B；最终加固只改 State 来源提示与诊断，原包保存在 Git 忽略的 `release-history/accepted-a0696523/`。新包须用独立短窗口验证 State 注记与压缩后帧行为，不默认重跑 100 轮。正式发布仍须负责人批准。
