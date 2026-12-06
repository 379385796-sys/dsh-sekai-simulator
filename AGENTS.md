# SEKAI Simulator 1.0.1 Beta 1 — 维护者接续

**公开基线：** Tag `v1.0.1-beta.1`，Pre-release。
**固定 Release：** https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.1
**实测兼容：** DeepSeek Harness Desktop 0.2.2-rc.5 / Windows；rc.1/rc.3 仅声明，未实测。
**当前阶段：** Beta 1 已验收并发布；Beta 2 未开始。

## 1. 新 Agent 的最短接续路径

1. 从固定 Release 获取安装包、`SHA256SUMS.txt` 和 `release-lock-1.0.1-beta.1.json`。
2. 普通安装只读本 Tag 的 `README.md` 与 `docs/INSTALL.zh-CN.md`。
3. 开发时检出 Tag 对应 Commit，再读本文件、`source/README.md`、`docs/CHANGES-1.0.1.md`。
4. 深入理解研究背景时才读 `REPORT_SEKAI_1.0.1_BETA1.md`、`REPORT_SEKAI_BETA1_FINAL_HARDENING.md` 和私有研究档案；这些不是定位正式版本的前置依赖。
5. 不得使用历史开发目录、E 盘研究工程或私有验收资料作为公开安装依赖。

## 2. Beta 1 实际改动

### 派生上下文生命周期

- `source/context-lifecycle.js`：`revisions.world` 包含派生投影视图、时间条件和当前地点信息；`revisions.memory` 只含实际帧哈希和命中 ID。
- 查询改变且有效视图改变才更新 revision；有效视图相同则复用。作者原文不写入 revision 或账本。
- State/Scene 分别读取账本 `atState` 独立计龄。旧 State 的时间/地点/在场让位于作者输入、后续正文和较新 Scene；其他未冲突内容不自动改写。

### 生产、检查与实验装配

- `source/index.js` 计算世界/记忆派生摘要，并让 Inspector 与 abTurn 使用 standing/world。
- Inspector 去除重复 world-context，按实际帧字段统计 StateNote/Standing。

### 规则、兼容与回退

- 新默认 `production-beta1`：包 ID `author-production-beta1-2026-12-06`；formal 总则只追加同一节点跨轮处理候选，pure 不变。
- 旧策略 `production` 与旧 manifest/hash 完整保留。
- `compatibleRulePack()` 在新版默认配置下识别完整旧官方包并沿用旧策略；损坏/未知包不放松。`status.rulePack.effectiveProfile` 显示实际策略。
- `production-rules/` 是当前默认，`legacy-production-rules/` 是随 tgz 与 Git 分发的旧包实体。
- 部署器默认新包；`--policy production` 显式回退。不同版本目录不被覆盖。

### 构建与许可

- 构建脚本在未设置 `DSH_HOME` 时可回退到可用 Node/pnpm。
- MIT LICENSE、THIRD_PARTY_NOTICES 与 Zod 4.4.3 许可随源码和发行包提供。

## 3. 研究建议的采用边界

采用：最小总则候选、静态目标前景化、确定性上下文组织、旧版回退、原生作者来源隔离。

未采用：完整 pending_beat、动态意图库、自动摘要写入剧情状态、强制 NPC 每轮行动、修改历史 Reasoning/压缩阈值、扩大主观评分体系。它们缺乏充分验证，或会扩大架构并威胁人物自主性/作者控制权。

## 4. 测试基线与当前结果

使用 DSH 自带 Node 24.21.0 和 pnpm 11.28.5；测试依赖来自归档 rc5 ASAR，属于本地测试资产，Git 忽略。

- 修改前可执行基线：694 项，678 通过，16 失败。
- 最终加固前：703 项，686 通过，17 失败。
- 当前最终：706 项，693 通过，13 失败；新增 State/Scene/Standing 3 项通过，另恢复 4 个可执行断言。
- 当前 13 项仍全部为历史夹具缺失，不是新增产品断言失败。
- 缺件：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`。不得伪造。

在仓库根目录准备测试依赖后，可运行：

```powershell
$env:SEKAI_RULE_INTEGRITY_TEST = "1"
$env:D1B_RUNTIME_REQUIRE = "<repo>\node_modules\@deepseek-ai\dsh-llm\package.json"
node --test "source/test/*.test.mjs"
```

## 5. 安装与回退命令

公开、可移植的命令以 `docs/INSTALL.zh-CN.md` 为准。核心形式：

```powershell
node "$pkg\source\deploy-production-rules.mjs" `
  --source "$pkg\production-rules" `
  --isolated-data-dir $data
```

回退时先退出 DSH、备份整个数据目录并重命名当前 `rules`，然后：

```powershell
node "$pkg\source\deploy-production-rules.mjs" `
  --source "$pkg\legacy-production-rules" `
  --isolated-data-dir $data `
  --policy production
```

不得直接覆盖用户规则或生产数据。任何生产安装、升级与回退由用户明确批准后执行。

## 6. 真实验收状态

- 原候选 `a0696523…`：独立 DSH / DeepSeek Flash 4.1 1017 完成单故事 100 轮，B 级。
- 最终加固候选 `2750416a…30e176`：另完成 14 次真实模型请求专项验收（1 标题 + 13 推演/工程），B 级通过，允许带限制发布。
- 两者不可混称为“最终包重新完成 100 轮”。
- 最终专项证明 StateNote、外部 Memory 词法召回/scope 隔离及显式 Billion Context 折叠恢复；I2 carrier-drift 仍为非阻断已知限制。
- 原候选包和原始验收数据只保留在私有保全位置，不进入 GitHub。

## 7. 已知限制与后续触发条件

I2 carrier-drift、等长地点歧义、State 需作者维护、长时间多次老化、自然自动压缩、Memory 向量、真实长程 Fork/Resume、其他 DSH/非 Windows、高占用、无旧版同步对照及跨人物/模型/题材外推限制，完整见 `RELEASE_NOTES_1.0.1-beta.1.md`。

不要为消除所有限制自动开启新开发循环。出现可复现的阻断缺陷时，先从 Tag 建立最小修复分支并补回归。Beta 2 的 UI、交互和功能升级需要项目负责人另行授权。
