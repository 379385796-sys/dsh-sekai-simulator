# 第三方来源说明

本插件（`@local/dsh-sekai-simulator`）的源码为原创实现，**不包含**任何第三方项目的源代码。

## 架构参考（仅阅读，未复制代码）

| 项目 | 版本 | 许可证 | 参考内容 |
|---|---|---|---|
| `chinosk6/dsh-roleplay` | 0.6.1 | MIT | 三面装配、storage/HTTP/slot 用法、preset 门控骨架 |
| `Amakurai/dsh-liketavern` | 0.5.9 | MIT | 状态/WAL/记忆检索的架构思路（本轮未移植） |
| `hewzhew/dsh-agent-rp` | rc.252 | MIT | 认知范围与结算流程的设计参考（本轮未实现） |
| `flizzywine/dsh-tavern` | 3.2.0 | AGPL-3.0 | 仅阅读架构（稳定前缀/前后台分工），**未复制任何代码** |

## 测试夹具中的第三方副本（不随插件分发）

`E:\ZCode工作区\test-harness\dsh-prompt-inject` 是 `dsh-prompt-inject 0.1.4-rc.5`（MIT，作者 H1a3x）的本地副本，仅用于隔离 profile 的兼容性集成测试；其 `LICENSE` 与 `THIRD_PARTY_NOTICES.md` 随副本保留。生产插件不依赖、不打包该副本。

## DSH 宿主

D-1b 定向阅读 `Amakurai/dsh-liketavern` commit `1723e3f18183c2a2f4fa6a9e45593f6847aabb13`（MIT）的 WAL、sessionLifecycle、hostForkAdoption 和 requestDiagnostics。借鉴“冻结来源身份、持久化先于恢复、派发边界只读诊断”的通用思路，未复制其实现。研究文件及原许可证仅保存在研究目录，不随本插件分发。

本插件通过公开插件接口（`systemPrompt`、`webServer`、Cordis 服务、客户端 slots/`sessions`）使用 DeepSeek Harness；未修改宿主本体或复制宿主源码。
