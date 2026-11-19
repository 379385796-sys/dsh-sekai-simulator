# SEKAI 最终维护指南

## 一、接手的第一小时

1. 读 [工程交接](SEKAI_Final_Engineering_Handoff.md)、[UI3 验收](SEKAI_M16_UI3_Final_Visual_Closure_Report.md) 和 [归档清单](SEKAI_Final_Archive_Manifest.md)。核对唯一源码是 `sekai-m16-ui3-final-20261119/source`，正式实例仍是 M16-P。
2. 核对 UI3 的 117 文件清单、原版宿主双指纹和生产规则的完整性。已有 M16-P 发行树在原路径可以运行下面的只读命令。对 UI3 重新排序相对路径、逐文件取 SHA-256，与 `qa/UI3-source.sha256` 逐行比较，再对清单 UTF-8/LF 字节求哈希。
3. 定位改动所属层。UI 走 `client.js`，Prompt 与会话适配走 `agent.js`，数据、绑定及回环 API 走 `index.js`，发送守卫走 `session-send-boundary.js`、`rule-integrity.js`、`request-admission.js`，调度走 `semantic/`。持久化路径和关键函数见交接表。
4. 将下一次改动置于另行授权的隔离源码副本。每个测试实例使用独立 DSH Home、Profile、Electron userData、Workspace、依赖和端口。先使用合成角色和回环 Stub，设定独立工作目录和密钥占位。日常 DSH、正式 Runtime、真实故事及角色卡保持独立。

```powershell
# 在已验 M16-P 发行根执行
node tools/runtime.mjs verify
node tools/runtime.mjs status
```

## 二、最小回归及前提

发行工具声明 Windows 上 Node.js 24+；本地开发和原生验收的已知样本为 v26.12.1。Node 单测依赖 rc.5 宿主模块，UI3 产品包自身没有 `node_modules`。仍可按历史布局使用 UI3 的 QA resolver，它向 `sekai-m16-r2/source/index.js` 寻址并实际解析到 `sekai-m16-r2/node_modules`。归档重组后，用保全的 rc.5 测试依赖根定向调整**隔离副本**的 resolver。用 `createRequire(...).resolve` 逐项确认 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-system-prompt`、`zod` 与相对路径均可用。发行包的运行依赖树和原生宿主装载机制与 Node 测试依赖树分开。

部分 `source/test` 使用源码外部的 `production-rule-fixture` 和 `probes/lib/bound.mjs`。在隔离测试根保留已核验生产规则测试副本及探针，避免引用用户的正式规则数据。签名 fixture 与发布的 `offline/rules` 字节一致性应单独复核。QA 的 `host.mjs`、`native.mjs`、`visual.mjs`、`navigation.mjs` 及产物因历史相对路径不同，应先阅读和核对目标路径。CDP 仅绑定 loopback，正式实例不开放测试调试端口。完整保全的测试依赖包尚未在工作区外重放，本轮未运行测试。

| 改动 | 最低复测 |
| --- | --- |
| 视觉或槽位 | `node --check source/client.js`；`m12-1a-native-chat`、`m12-2-sidebar`、`m12-1b-send-boundary`；皮肤开关、明暗和 800/1280/1920 的真实指针、键盘、焦点、Portal、草稿确认、Composer 往返 |
| Preset、规则、宿主或插件升级 | `m14-rule-integrity`、`m14-n5-request-identity`、`request-admission`、`restore-guard`、`startup-revalidation`；在真实 rc.5 Desktop 的隔离 Profile 验证 N4 缺失／损坏／身份不符均零正文请求、零入账，合法路径通过；核对监听顺序、Preset、原始模板开关和侧栏 |
| 账本、记忆或证据 | `store`、`memory`、`evidence`、`cognition`、`native-fork`；对比来源、顺序、哈希、正文、回退与旧状态，保留最终一致性复验。绝对别把 `knowledge.json` 当唯一可恢复数据 |
| 调度、冷启与停用 | `autopilot`、`semantic`、`startup-revalidation`、`deactivation`；覆盖租约、孤儿任务、未提交／已提交恢复、取消、失败预算和 R2 重检去重 |
| 性能修改 | 接手后确有变更时才使用保全的 M16-P 夹具复测同输入/同输出/源漂移，保留同步快照与 Provider 前后复验。开发结束的 H1 不重做全量基准 |

上述名称对应 `source/test/*.test.mjs`。例如在已有冻结布局的隔离副本，可执行：

```powershell
node --import ./qa/resolve-tests.mjs --test source/test/m12-1a-native-chat.test.mjs source/test/m12-2-sidebar.test.mjs source/test/m12-1b-send-boundary.test.mjs source/test/m14-rule-integrity.test.mjs source/test/m14-n5-request-identity.test.mjs
```

使用原生 Stub 时，至少记录正文/标题分类、账本边界、工作区/Session ID 是否保持、拒发无下游调用。视觉测试使用真实鼠标和键盘，避免只比较截图。运行依赖及测试路径指向 R2 的事实已复核，不能以 R2 是旧源码为由零风险删除整目录。

## 三、下一次私人候选的制作

保持现有 M16-P 发行树与锁用于回退。单独复制发行模板布局，在**新**发行根装配 117 文件 UI3 或经过授权的新源码、原版离线依赖与生产规则。使用原清单排序和内容校验算法在新根重生成 `release-lock.json`、`SEKAI_Beta_Candidate.sha256`、`SEKAI_Beta_Delivery.sha256` 和相应说明。UI3 源码清单与 M16-P 锁不同，不直接把 UI3 复制进旧发行根或原已安装依赖位置。

先在全新隔离路径安装并执行 `verify`，确认 EXE 和 ASAR、规则文件、安装回执、唯一 Preset、离线组件版本一致，再装载原生 Desktop。初次 Workspace、冷启动保留、安装／退出、备份／回退、带与不带 Claude Style、N4、合法发送、分支与恢复都通过，才考虑进入下一阶段。宿主版本更换、第三方版本或监听顺序更换、规则来源更换、数据路径迁移或发送／恢复链修改，都需要重新开展相关原生集成验收。只改文档或视觉时无需重跑全量，仍要核对作用域及已冻结业务文件指纹。

## 四、原路径备份、恢复与回退

以下是后续授权后的操作说明。本轮不执行。先在正式故事暂停写入、等当前轮及调度安全收束，再退出**目标**独立 Desktop。用发行工具 `status` 确认目标实例的进程清单为空，另做系统级路径核对。备份包含用户资料和可能的凭据，应放在用户认可的私有安全位置，保持访问边界。

```powershell
node tools/runtime.mjs verify
node tools/runtime.mjs status
node tools/runtime.mjs backup --label pre-upgrade
# 回滚经授权后，在原发行根且原 Runtime 路径使用
node tools/runtime.mjs restore --label pre-upgrade
node tools/runtime.mjs verify
```

工具产生 `backups/runtime/<label>/snapshot` 和 `snapshot.sha256`，备份按完整目录校验。恢复同卷分阶段核验后替换，保留恢复前副本。该工具要求回执原始 `root` 且核对 M16-P 原锁。不能把它用于跨路径搬家；对应方案见工作区清理计划。保留宿主 Session、SEKAI 账本、规则、工作区、源配置和凭据的版本对应关系，避免从旧配置配接新的账本。
 
[当前发行安装运行说明](sekai-rc5-final-20261119/README_安装与运行.md) · [原生安装验收](SEKAI_Final_Installation_Report.md) · [迁移与清理计划](Agent_Workspace_Cleanup_Plan.md)
