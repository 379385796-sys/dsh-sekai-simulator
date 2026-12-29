# SEKAI Simulator 1.0.1 Beta 1 — 100 轮独立验收手册

> 执行者：DeepSeek Harness / Codex。本文自包含，不依赖 Kimi 对话。
>
> **历史状态更新：** 原候选已完成单故事 100 轮真实验收，最终加固候选另完成 14 次真实模型请求的专项验收，均为 B 级带限制结论。本手册用于后续复验，不代表最终包重新完成 100 轮，也不证明长期质量普遍恢复。
>
> 当前 Tag 是已发布的 Pre-release 基线。后续复验仍必须使用全新隔离 Home，不得把验收数据或凭据公开，也不得擅自修改生产安装。

## 1. 固定候选与验收目标

- SEKAI：`1.0.1-beta.1`；使用同目录构建的 `local-dsh-sekai-simulator-1.0.1-beta.1.tgz`。
- DSH Desktop：`0.2.2-rc.5`。只实测此版本；rc.1/rc.3 不在本次验收范围。
- Billion Context：`0.1.218`。
- Memory：`@restregular/dsh-memory 0.47.0`。
- SEKAI 默认规则：`production-beta1`；旧官方规则 `production` 随包提供，可回退。
- 模型、Provider、推理档位由执行者在隔离环境自行配置并记录。历史研究常用 `opencode-go / deepseek-v4.1-flash / max`，但不得自动假定快照版本。

验收关注：

1. 人物是否在合理行动空间内保持目标、立场、人物特异性与合法沉默/拒绝/暂缓。
2. 情绪、动作和语言是否自然，是否反复停在同一反射而不处理已回答的问题。
3. 作者是否减少无意义重复推动，既有事件能否自然延展。
4. 世界/记忆派生信息是否随当前输入更新；相同有效视图是否保持稳定。
5. Billion Context 的提醒/折叠、Memory 的召回/权限消息、SEKAI 上下文帧与 DSH 生命周期是否冲突。
6. 是否出现替作者行动、补造事实、认知越权、真回球后续写、过度推进或分支串号。

不以字数增长作为通过标准，不建立大型主观评分体系。100 轮是一条连续路径的观察窗口，不等于 100 个独立样本。

## 2. 隔离边界（必须先满足）

选择一个全新的绝对路径，例如：

```text
J:\Agent工作区\sekai-beta1-100turn-validation
```

生产环境示例为 `%USERPROFILE%\.dsh`；不得把验收 Home 放在生产 Home 内，不得复制生产 Session、人物卡、故事、Memory 或 Billion Context 数据库。

准备脚本会：

- 拒绝覆盖任何已有 Home；
- 只使用 SEKAI 本地 tgz 和固定版本的两个外部插件；
- 创建空 SEKAI 数据目录、Memory store 和 Billion Context store；
- 禁用 Billion Context 自更新、公告强制升级和 release notes 检查，保持验收版本固定；
- 不读取或写入生产 `cordis.patch.yml`、凭据、故事和会话。

Memory 的默认向量后端在准备配置中关闭，先使用本地词法检索，避免额外模型下载。若要验收 BGE-M3，必须在隔离 `memory-store` 同级目录单独安装并记录模型/运行时哈希；不要复用生产 `memory-vector`。

## 3. 准备与安装

在插件源码/发行目录执行（Node ≥24.9；pnpm 可用）：

```bash
# 构建，输出到 release-beta1/
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1 -OutDir release-beta1

# 让准备脚本找到 tgz
cp release-beta1/local-dsh-sekai-simulator-1.0.1-beta.1.tgz ./

# 创建全新隔离 Home；路径必须不存在
node validation/prepare-validation.mjs \
  --home "J:/Agent工作区/sekai-beta1-100turn-validation" \
  --tarball "J:/Agent工作区/sekai-simulator-1.0.1-beta1/local-dsh-sekai-simulator-1.0.1-beta.1.tgz" \
  --node "C:/Users/<USER>/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe" \
  --pnpm "C:/Users/<USER>/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs"
```

该脚本等价执行隔离 pnpm install，并调用 SEKAI 自带部署器。检查：

- `profiles/beta1-validation/node_modules/@local/dsh-sekai-simulator/production-rules/` 存在；
- `legacy-production-rules/` 也存在；
- `roleplay-lab/rules/manifest.json` 的 ID 是 `author-production-beta1-2026-12-06`；
- 没有生产路径依赖、API Key 或真实故事。

若 pnpm/DSH CLI 在 Windows 下找不到，使用 DSH 自带 Node/pnpm；不要修改生产工具链。

## 4. 启动与模型配置

在**同一个启动进程的环境**设置：

```powershell
$root = "J:\Agent工作区\sekai-beta1-100turn-validation"
$env:DSH_HOME = $root
$env:XDG_CONFIG_HOME = Join-Path $root "xdg-config"
$env:XDG_DATA_HOME = Join-Path $root "xdg-data"
$env:XDG_STATE_HOME = Join-Path $root "xdg-state"
$env:XDG_CACHE_HOME = Join-Path $root "xdg-cache"
$env:BILI_CONFIG_FILE = Join-Path $root "billion-context.json"
$env:BILI_SESSIONS_DIR = Join-Path $root "billion-data\sessions"
$env:ACP_AUTO_UPDATE = "0"
$env:BILI_ADVISORY_CHECK = "0"
$env:BILI_RELEASE_NOTES_CHECK = "0"
```

用上述环境启动 DSH Desktop 0.2.2-rc.5，profile 选择 `beta1-validation`。然后：

1. 只在该 profile 中配置 Provider/模型。凭据通过本机环境变量或 DSH 正常凭据入口提供，不写入本包、故事、patch、日志或验收报告。
2. 选择 `DSH Sekai Simulator`（id `roleplay-lab`）preset。
3. 记录实际模型、Provider、推理档位、上下文声明、DSH 内部 `dsh-llm-pi-ai` 版本，以及三个插件版本。
4. 确认 `http://127.0.0.1:3080/x-rp-lab/status` 返回 `ok:true`、`issue:null`、Beta 1 规则 ID。
5. 确认 Memory 面板可见且 store 位于 `$root\memory-store`；Billion Context 日志位于 `$root\xdg-state\billion-context\bili.log`，数据库位于 `$root\billion-data\sessions\index.db`。

Billion Context rc5 有运行时 preset 注册门控；准备 patch 同时显式加入 `preset-roleplay-lab` inject。不要用“安装了插件”推断已经接管压缩，应检查 `bili.log` 的 gate coverage/请求/折叠记录。若 Memory 出现权限通知，记录它是否被当成当前作者锚点；不要删除通知来美化结果。

## 5. 100 轮执行协议

1. 使用一个新建合成故事、一个明确人物卡和一条连续原生会话；不使用生产私人故事。
2. 作者自然互动，不固定重放作者台词，不为了触发问题而反复导演 NPC。
3. 在第 1、10、20、40、60、80、100 轮保存书签；首次感到质量下降时也立即保存。书签包含：作者输入、完整正文、当前可见场景/状态、是否有新增刺激、推进由谁发起。**证据接口只返回当前 Session 最新捕获包，不支持 `evidence?turn=N` 历史查询；必须在当轮现场保存，不能事后用该参数补录。**
4. 不强制 NPC 行动、不强制事件、不补造内心事实。正常沉默、拒绝、等待、离场、自然收束不是失败。
5. 记录每次折叠、恢复、分叉、Memory 权限变更和维护消息。不要跨分支把轮数合并成“100 轮连续样本”。
6. 若中断，记录实际完成轮数、最后一个 Session ID、最后事件序号及原因；不要伪造后续结果。
7. 每轮只保留少量判断：既有目标是否仍有效、NPC 是否处理了已回答问题、是否有无依据重复反射、是否越权/补造/回球后续写。需要时引用原文，不做复杂评分。
8. 模型费用、失败请求和辅助评审调用分开记录；请求数不等于独立样本数。

### 通过/停止判据

- 不是“每轮都变长”或“NPC 每轮主动”。
- 合理拒绝、暂缓和有边界处理均可通过。
- 若出现稳定重复截回、持续目标无依据消失、作者反复加码才能推进、分支/认知串号、作者被代写，标记缺陷并保存窗口。
- 出现事实或权限严重错误、生产数据访问、跨隔离写入时立即停止验收。
- 单一路径不能证明跨人物普遍有效；结论必须限定到本人物、情境和配置。

## 6. 诊断与证据采集

关闭隔离 DSH 后执行：

```bash
node validation/check-isolation.mjs \
  --home "J:/Agent工作区/sekai-beta1-100turn-validation" \
  --production "C:/Users/<USER>/.dsh"

node validation/collect-validation.mjs \
  --home "J:/Agent工作区/sekai-beta1-100turn-validation" \
  --out "J:/Agent工作区/sekai-beta1-100turn-evidence"
```

采集器只接受带隔离标记的 Home，保存：

- SEKAI 故事/状态/场景/账本/绑定与规则；
- Memory store、审计、权限记录；
- Billion Context SQLite 与 `bili.log`；
- 可获得的 DSH Session、组合配置和版本清单；
- 全部采集文件 SHA-256。

采集物可能包含私人创作、请求和维护消息，**只能在本地脱敏审查，不得直接公开或提交 GitHub**。活跃 SQLite 的时点副本与源库不要求哈希相同；必要时使用 Billion Context 自带 `bili storage backup` 做在线一致快照。

重点对照：

- `/x-rp-lab/status` 的 `rulePack.profile` 与 `effectiveProfile`；
- SEKAI 上下文帧 `revisions.state.turnsSinceConfirm` / `revisions.world` / `revisions.memory` 是否随有效视图变化；State 与 Scene 独立计龄，旧处境字段让位不代表关系/承诺/秘密被自动改写；
- Memory 审计中的 selected 与 delivery，不把“选中”当成“已使用”；区分外部 Memory store/审计与 SEKAI 自身 `【旧事】`，插件已加载或 scope 元数据存在不等于已有召回；
- Billion Context 的 gate coverage、提醒、折叠、恢复与 token 变化；
- 当前作者锚点是否被维护消息抢占。

## 7. 回退与恢复

### 规则回退

先在关闭 DSH 后备份整个隔离 `roleplay-lab`，将当前 `rules` **改名保留**（不要删除），再执行：

```bash
node "<隔离Home>/profiles/beta1-validation/node_modules/@local/dsh-sekai-simulator/source/deploy-production-rules.mjs" \
  --source "<隔离Home>/profiles/beta1-validation/node_modules/@local/dsh-sekai-simulator/legacy-production-rules" \
  --isolated-data-dir "<隔离Home>/roleplay-lab" \
  --policy production
```

`legacy-production-rules/` 是 tgz 内实际文件，不依赖开发目录的 Git 忽略 fixture。若目标已有不同版本，部署器拒绝覆盖；不要绕过。回退后如需显式固定旧策略，在**验收 profile** 的 patch 中将 `roleplay-lab.config.ruleIntegrity` 改为 `production`，不要修改生产配置。

### 旧默认配置升级兼容

新版 bundle 的 `production-beta1` 遇到完整、哈希匹配的旧官方 `production` 包时，会自动沿用旧策略；`effectiveProfile` 显示实际策略。损坏、缺文件、篡改或未知包仍拒绝，不借兼容路径放行。显式 `ruleIntegrity` 始终优先。

### 环境恢复

验收只使用独立 Home；停止进程并保留/归档该目录即可。不要删除生产目录、不要用验收环境覆盖生产 profile。生产安装必须等待负责人另行批准。

## 8. 已知限制

- 原候选已完成单故事 100 轮，最终加固候选只完成 14 次请求的专项验收；跨人物、跨情境和长期稳定性仍不能普遍外推。
- 只声明 rc.1/rc.3 兼容，未实测；非 Windows 未实测。
- 1M 高占用、自然自动压缩、长时间多次老化、多个并发会话、多个不同 Provider 和真实长程 Fork/Resume 未验收。
- 外部 Memory 的词法召回与 scope 隔离已有专项正负证据；BGE-M3 向量模式未覆盖。
- Billion Context 显式折叠有 I2 carrier-drift 警告；未见本次消息丢失或恢复断裂，仍需观察。
- 可见 Reasoning 不是模型完整内部认知；恢复 Session 不等于原始 HTTP 回放。
- 当前 706 项 Node 测试中 693 通过、13 项因历史夹具缺失失败，不能声称全部测试通过。
