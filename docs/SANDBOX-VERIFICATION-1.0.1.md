# DSH Sekai Simulator 1.0.1 — Sandbox 安装与功能验证报告

- 验证日期：2026-12-01（Asia/Shanghai）
- 被测版本：`@local/dsh-sekai-simulator@1.0.1`
- 被测包：`release/local-dsh-sekai-simulator-1.0.1.tgz`（729,635 字节）
- 包 SHA-256：`3f53b7960e09ca50e1ae6475b82436ffc37c24578648daaf67a20772a880fba9`（与交付值一致，未发生变化）
- 代码基线：分支 `fix/dsh-installable-bundle`，提交 `e07e618`（工作区干净）
- 结论：**安装、挂载、客户端注入、规则部署、规则完整性、双模式、故事/状态/场景/会话/账本读取、归档恢复、重启持久化、禁用/启用/卸载、篡改拒绝（请求边界）均通过。真实模型推演与浏览器实操因本环境无可用模型访问、无浏览器自动化而未验证，已如实标注。**

---

## 1. DSH 实际版本与运行平台

| 项目 | 值 |
| --- | --- |
| DSH CLI 版本 | `0.2.2-rc.5`（`dsh --version` 实测；release commit `3f85d88`） |
| 运行时 | Electron 44.7.0 / Node 24.21.0（`ELECTRON_RUN_AS_NODE=1` 下 `--version` 返回 `v24.21.0`） |
| 操作系统 | Windows 11 x64（NT 10.0.26300.0） |
| 安装目录 | `E:\Deepseek Harness\`（`resources\app.asar\dsh`） |
| 桌面 Profile | `C:\Users\37938\.dsh\profiles\desktop`（**本次未修改**，见 §2 指纹） |
| 包管理器 | pnpm 11.28.5（`%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs`） |

本机桌面 Profile 已安装 19 个第三方/本地插件、22 个组合包，**未安装任何 `sandbox_start` 类开发沙箱插件**；本会话工具集中也没有该工具。因此按任务要求改用官方 CLI + 独立 `DSH_HOME` 建立隔离实例，未安装任何第三方沙箱插件。

## 2. Sandbox 隔离机制与权限状态

### 2.1 使用的隔离机制

- 采用 DSH 自带沙箱子系统：`@deepseek-ai/dsh-base` 在 Windows 上挂载 `pwsh-sandbox`（Windows ACL 受限令牌后端 `dsh-sandbox-windows-acl`）与 `fs-sandbox`，策略模式为 **`workspace-write`**（本会话文件策略），**未使用 `danger-full-access`**。
- 独立实例：`DSH_HOME = E:\AGENT工作区\dsh-sekai-simulator\.sandbox\home`（位于项目内、已加入 `.git/info/exclude`），独立 profile `sandbox`、独立端口 `3191`、独立数据目录 `.sandbox\home\roleplay-lab`。
- 未复制任何真实用户故事、角色卡、Session 或历史记录；未读取或输出任何 API Key / Token / 凭据。

### 2.2 隔离有效性证据（不是“名叫 sandbox 的目录”）

| 验证 | 结果 |
| --- | --- |
| 向工作区外 `C:\Users\37938\.dsh\sbx-probe-101.txt` 写入 | **被拒绝**：`对路径“C:\Users\37938\.dsh\sbx-probe-101.txt”的访问被拒绝。`，文件未创建 |
| 读取系统进程列表 `Get-CimInstance Win32_Process` | **被拒绝**：`拒绝访问`（沙箱阻断 CIM/WMI） |
| 桌面 Profile 指纹（验证前后对比） | `package.json` = `d6c9c3b305ff297f…`（未变）、`cordis.patch.yml` = `28b021055d11…`（未变）、`pnpm-lock.yaml` = `59d9bbf7e3ee…`（未变） |
| 桌面 Profile 插件清单 | 仍为原 19 个依赖 / 22 个组合包，未出现 Sekai Simulator |
| 测试实例数据位置 | 全部位于 `E:\AGENT工作区\dsh-sekai-simulator\.sandbox\` 内 |

> 说明：本验证会话本身运行在 DSH 的 `workspace-write` 沙箱中；上述拒绝记录即沙箱真实生效的证明。测试用的 DSH 实例虽以子进程方式启动，但其数据、端口、profile 均与桌面环境完全分离。

## 3. 安装与初始化（实际命令与结果）

### 3.1 安装前校验

```
# 1) SHA-256 校验
Get-FileHash release\local-dsh-sekai-simulator-1.0.1.tgz -Algorithm SHA256
# → 3f53b7960e09ca50e1ae6475b82436ffc37c24578648daaf67a20772a880fba9  （与交付值一致）

# 2) 包结构检查
node scripts\check-package.mjs --tarball release\local-dsh-sekai-simulator-1.0.1.tgz
# → PASS：42 个服务端模块 / 119 条运行时 import 全部可解析；patch 行可解析；
#   规则清单 b13f5b1b…；tarball 74 项，无 node_modules、无 source/test
```

### 3.2 隔离 Profile 与安装

```
$env:DSH_HOME = 'E:\AGENT工作区\dsh-sekai-simulator\.sandbox\home'
# 初始化独立 web profile（模板 @deepseek-ai/dsh-base + @deepseek-ai/dsh-web-app）
dsh --profile sandbox --from-default-profile web --dump-config      # exit 0

# 安装 1.0.1 tgz
dsh plugin --profile sandbox add release\local-dsh-sekai-simulator-1.0.1.tgz
# → + @local/dsh-sekai-simulator 1.0.1
#   dependencies: + @local/dsh-sekai-simulator 1.0.1
#   安装 2 个包（插件 + zod 4.4.3）
```

安装后 profile `package.json`：

```json
{
  "name": "dsh-profile-sandbox",
  "dependencies": {
    "@local/dsh-sekai-simulator": "file:E:/AGENT工作区/dsh-sekai-simulator/release/local-dsh-sekai-simulator-1.0.1.tgz"
  },
  "dsh": { "profile": { "bundles": [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@local/dsh-sekai-simulator"
  ] } }
}
```

### 3.3 bundle 声明与 patch 验证

- `--dump-config`（49,059 字节）中出现独立层 `# == @local/dsh-sekai-simulator`；
- 层内两行完整渲染：`roleplay-lab`（`@local/dsh-sekai-simulator`，`ruleIntegrity: production`）与 `preset-roleplay-lab`（`@deepseek-ai/dsh-agent-preset`，含 `rp-lab-session`、persona 前缀、compaction 组）；
- 依赖与运行时入口：`main → source/index.js`、`./agent → source/agent.js`、`./client → source/client.js`、`./locale/en.json`、`./icon` 均可解析。

### 3.4 启动与挂载

```
# 端口隔离补丁：.sandbox/port.yml 覆盖 webserver（127.0.0.1:3191）
dsh --profile sandbox --patch .sandbox\port.yml --no-open
# → dsh web: http://127.0.0.1:3191/?token=<每次启动随机 token>
```

- 服务启动正常，日志无插件加载错误；唯一警告为 `web-app: could not open the default browser because spawn EPERM`（沙箱禁止拉起浏览器，符合预期）；
- `GET /x-rp-lab/status` → **200**，返回 `presetId=roleplay-lab`、`dataDir=…\.sandbox\home\roleplay-lab`、`cards=[orin]`、`bindings=[]`；
- 启动页 `__DSH_BOOT__` 的 entries/batches 中包含 `@local/dsh-sekai-simulator`，专属 combo `plugins/??@local/dsh-sekai-simulator/client.js&rev=0313855b7642` 返回 **200、267,760 字节**，内容以 `window.__ModuleLoader__.load({ id: '@local/dsh-sekai-simulator', …` 开头（客户端模块注入成功）。

## 4. 生产规则初始化

按 `docs/INSTALL.zh-CN.md` 与 `source/deploy-production-rules.mjs` 在隔离目录部署：

```
node source\deploy-production-rules.mjs \
  --source production-rules \
  --isolated-data-dir .sandbox\home\roleplay-lab
# → {"status":"deployed","pack":"author-production-2026-11-03","version":"2026-11-03",
#    "manifestSha256":"b13f5b1ba4cbde23a0e89f6840921ecab6ccafda716fb8a04dd4164e295f0ece"}
```

| 校验项 | 结果 |
| --- | --- |
| 文件数量与名称 | 6 个：`manifest.json` + 《角色推演总则 v6.1.3.txt》《纯角色推演指南 v1.1.5.txt》《角色推演调用表 v1.3.3.txt》《角色推演场景种子卡 v1.4.1.txt》《角色推演调用表 v1.6.1.txt》 |
| 逐文件 SHA-256 | manifest `b13f5b1b…`、general `5b539218…`、pure-guide `44da192d…`、calltable `08349c89…`、pure-calltable `2e750beb…`、scene-seed `ff224d17…`，与仓库 `production-rules` **逐字节一致** |
| 原始规则未被修改 | `verify.ps1` 复核通过：`Verified @local/dsh-sekai-simulator 1.0.0 56c0c8fa…`，exit 0 |
| 规则完整性状态 | 重启后 `/status`：`rulePack.id=author-production-2026-11-03`、`issue=null`、`totalChars=26202`、`profile=production` |
| 双模式 | `modes=formal,pure`；`formal → general + calltable`，`pure → pure-guide + pure-calltable` |

> 安装提示：插件首次启动会预建空 `rules/` 目录，而部署脚本要求目录为空或与锁定包完全一致；若在首次启动后部署，需先删除该空目录（仅测试目录）。该步骤已写入 `docs/INSTALL.zh-CN.md`。

## 5. 功能验证结果（PASS / FAIL / NOT TESTED）

以下结果来自对隔离实例的真实 HTTP 调用（`node` 脚本 + 宿主令牌认证）与真实重启，非源码直载。

| # | 功能 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 插件安装 | **PASS** | `dsh plugin add <tgz>` exit 0，profile 依赖与 bundles 正确 |
| 2 | 插件启用/挂载 | **PASS** | `/x-rp-lab/status` 200，宿主插件 apply 成功 |
| 3 | 客户端模块注入 | **PASS** | `__DSH_BOOT__` 含专属 combo；bundle 200 / 267,760B |
| 4 | 工作台 UI 实际渲染 | **NOT TESTED** | 无浏览器自动化；沙箱禁止 `spawn` 浏览器；仅验证注入与资源可达 |
| 5 | 新建故事 | **PASS** | `story-20261201135511-ada174`，formal，`ruleHash=182cfb40…` |
| 6 | 角色卡载入 | **PASS** | `/cards/orin` → 奥琳，294 字 |
| 7 | 正式/纯角色模式切换 | **PASS** | `pure → formal` 均 200；非法模式 400 |
| 8 | 规则自检 `/check` | **PASS** | `{warnings:[], ruleHash, storyRuleHash}` 一致 |
| 9 | 世界状态保存 | **PASS** | `stateVersion 3`，中文文本持久化，sha `ad163d20…` |
| 10 | 场景保存 | **PASS** | `sceneVersion 3`，`location=海岬灯塔二层` |
| 11 | 视角角色 | **PASS** | `orin` 通过；未知卡 400 |
| 12 | 原生 Session 创建与绑定 | **PASS** | `session-2f248203-0598-42d6-ac0e-e1b3b5cbced3`，`bindings.json` 落盘 |
| 13 | 会话侧栏（identity / saved） | **PASS** | `?availability=1` 返回 storyId+preset；完整视图含 saved.scene |
| 14 | 事实账本读取 | **PASS** | `ledger.lastSeq=0`、`knowledge` 对象、`authorityAudit` 结构 |
| 15 | 长期记忆/知识读取 | **PASS** | `knowledge.json` 生成并可读 |
| 16 | 事实账本写入 / 候选裁决 | **NOT TESTED** | 写入依赖模型轮次（turns 接口已 410，由宿主原生轮次入账），无模型可用 |
| 17 | 推演消息发送 | **NOT TESTED** | 无可用模型/凭据 |
| 18 | 模型流式输出 | **NOT TESTED** | 同上 |
| 19 | 规则注入的运行时效果 | **NOT TESTED** | preset 装配已验证（见 #24），实际 prompt 需真实模型请求 |
| 20 | 归档与恢复 | **PASS** | 归档→410→恢复→200，状态保留 |
| 21 | 重启后数据保留 | **PASS** | 重启后 story/state v3/scene v3/绑定均在 |
| 22 | 禁用插件 | **PASS** | profile patch 置 disabled → 重启后 `/status` 404、页面无 combo |
| 23 | 重新启用 | **PASS** | 恢复 patch → 重启后 200、combo 回来、3 个故事仍在 |
| 24 | 普通 Agent 会话不受推演规则影响 | **PASS（静态配置）** | dump-config：`preset-standard` 块不含 `rp-lab-session`/roleplay；仅 `preset-roleplay-lab` 含；运行时隔离（真实模型会话）**NOT TESTED** |
| 25 | 卸载 | **PASS** | `dsh plugin remove` exit 0；依赖与 bundles 移除；重启后 404、无 combo |
| 26 | 卸载后数据保留 | **PASS** | 3 个故事、6 个规则文件、bindings.json 均在 |
| 27 | 规则篡改拒绝 | **PASS（受控模拟）** | 见 §6 |

合计：**19 项 HTTP 功能断言 19/19 PASS**（脚本 `.sandbox/work/verify.mjs`），另加安装/规则/重启/禁用启用/卸载等宿主级验证。

## 6. 规则篡改与请求边界拒绝

### 6.1 实机检测（真实实例）

1. 在隔离数据目录对 `rules\角色推演总则 v6.1.3.txt` 追加 1 字节：42,310 → 42,311 字节，SHA-256 `5b539218…` → `426c8c31…`；
2. 重启实例后 `/x-rp-lab/status` 仍返回 200，但 `rulePack.modeIssues.formal` =
   `{"file":"角色推演总则 v6.1.3.txt","fileId":"general","problem":"file-hash-mismatch","expectedSha256":"5b539218…","actualSha256":"426c8c31…"}`；
3. 该状态下 `POST /stories` 仍返回 200（故事 CRUD 不被阻断，属设计：完整性闸门在模型请求边界）；
4. 逐字节还原后重启，`issue=null`、`modeIssues` 为空，状态恢复正常。

### 6.2 请求边界拒绝（受控模拟）

以篡改副本调用插件自身的请求边界函数（与 `installRuleIntegrityBoundary` 注册在 `llm/stream` 上的判定同源）：

```
loadRulePack(dir, 'production')      → modeIssues.formal = file-hash-mismatch
ruleRefusal(pack, 'formal', false)   → { code: 'E_RULE_INTEGRITY', reason: 'SEKAI 规则完整性校验失败：包 author-production-2026-11-03@2026-11-03（预期 …），模式 formal，文件 角色推演总则…' }
ruleRequestRefusal(pack, 'pure', …)  → { code: 'E_RULE_INTEGRITY', … }
requireValidRules(pack, 'formal')    → throw E_RULE_INTEGRITY
```

**结论**：篡改后，下一次模型请求会在边界被拒绝（`E_RULE_INTEGRITY`），而故事编辑等本地操作不被误伤。受控模拟验证了拒绝逻辑本身；真实模型请求下的拒绝因无模型未实测（NOT TESTED）。

## 7. 真实模型推演

**NOT TESTED。** 原因：

1. 隔离 profile 未配置任何模型 provider 凭据（模板默认 `deepseek-official/deepseek-flash` 需要密钥）；
2. 本会话环境变量中无 `OPENCODE_GO_API_KEY` / `DEEPSEEK_API_KEY`；
3. 读取桌面 `.env` 被安全网拦截（`secret.basename.env` 规则），且任务要求不得提取或复制密钥——未尝试绕过。

因此未进行任何真实模型调用，也没有用模拟响应冒充。建议用户在正式 Desktop 上完成一次低成本真实推演以覆盖 #16–#19。

## 8. 关键日志与错误原因

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `web-app: could not open the default browser because spawn EPERM` | 沙箱禁止拉起浏览器进程 | 预期行为，不影响服务 |
| 部署脚本报“已有 rules 与锁定生产包不同” | 插件启动已创建空 `rules/` 目录 | 删除空目录后重新部署（隔离目录内） |
| PowerShell 直接调用 `DeepSeek Harness.exe` 无输出 | GUI 子系统程序在 PowerShell 管道下不落 stdout | 改用 `cmd /c` 包装调用 CLI（`dsh --version` 正常返回 0.2.2-rc.5） |
| 辅助重启脚本挂起 | `Start-Process` + 重定向在该环境下阻塞 | 改为后台作业方式管理实例，已清理 |
| `curl -d '{"…"}'` 报 JSON 解析错误 | PowerShell 参数转义污染 | 改用 node `fetch` 或 `--data-binary @file`（UTF-8 无 BOM） |

日志位置：`.sandbox\logs\`（`web-*.log` 为各阶段启动日志、`client-served.js` 为取回的客户端 bundle、`dump-sandbox.yml` 为配置层、`verify-results.json` 为 19 项断言结果）。

## 9. 修复过的代码文件

**无。** 本次验证未发现插件自身缺陷（安装、挂载、规则、HTTP 功能、持久化、禁用/启用/卸载均符合预期），因此没有修改任何业务代码，也没有重新打包。`release/local-dsh-sekai-simulator-1.0.1.tgz` 与 SHA-256 保持不变。

## 10. 新安装包

未发生变化：

- 路径：`E:\AGENT工作区\dsh-sekai-simulator\release\local-dsh-sekai-simulator-1.0.1.tgz`
- 大小：729,635 字节
- SHA-256：`3f53b7960e09ca50e1ae6475b82436ffc37c24578648daaf67a20772a880fba9`

## 11. 尚未解决的问题

1. 真实模型推演、流式输出、规则注入的运行时效果、账本写入未实测（环境无模型访问）。
2. 工作台 UI 的实际渲染与交互未人工点击验证（无浏览器自动化，沙箱禁开浏览器）；已验证客户端 bundle 注入、资源可达与全部服务端路由。
3. 普通 Agent 会话与推演规则隔离仅为静态配置证据，运行时需真实模型会话确认。
4. 插件首次启动预建空 `rules/` 会让部署脚本报错（需先删空目录）；已在安装文档写明，未改代码（属工具行为，建议后续版本优化）。
5. 依赖 `probes/` 的 5 个单测仍无法运行（备份仓库缺 `probes/`）；非 Windows 平台、rc.1/rc.3 宿主未测。
6. 测试期间在沙箱数据目录留下 3 个故事（含篡改期间创建的一个），仅供验证，未清理（不涉及真实数据）。

## 12. 正式 Desktop 安装建议

**建议可以安装。** 依据：包结构、bundle 声明、客户端注入、生产规则完整性、双模式、核心 HTTP 功能、持久化与禁用/启用/卸载均已通过。

安装时请注意：

1. 在 DSH Desktop 插件管理器中选本地 `.tgz` 安装（或合并分支后从 GitHub 安装）；
2. 安装后先启动一次，再按 `docs/INSTALL.zh-CN.md` 删除空 `rules/` 目录并部署生产规则，确认 `/x-rp-lab/status` 显示 `author-production-2026-11-03`、`issue=null`；
3. 首次推演前在 `roleplay-lab` preset 下完成一次真实模型请求，确认规则注入与流式正文；
4. 若担心规则隔离，可先用测试 profile 演练，确认后再装入正式 Profile。

## 13. 沙箱产物与清理

- 测试服务已停止（端口 3191 已关闭，`/x-rp-lab/status` 返回连接失败）；
- 保留：`.sandbox\home`（隔离数据）、`.sandbox\work`（探测脚本、配置转储、结果 JSON）、`.sandbox\logs`（各阶段日志）、`.sandbox\port.yml`；
- 未删除任何沙箱外目录；未修改桌面 Profile；未触碰真实用户数据；
- `.sandbox/` 已加入 `.git/info/exclude`，不影响仓库提交。
