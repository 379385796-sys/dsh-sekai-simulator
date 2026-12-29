# 第三方来源与许可说明

本插件（`@local/dsh-sekai-simulator`）的源码为原创实现，不包含第三方项目的源代码副本。项目许可证见根目录 `LICENSE`。

## 架构参考（仅阅读，未复制代码）

| 项目 | 版本 | 许可证 | 参考内容 |
|---|---|---|---|
| `chinosk6/dsh-roleplay` | 0.6.1 | MIT | 三面装配、storage/HTTP/slot 用法、preset 门控骨架 |
| `Amakurai/dsh-liketavern` | 0.5.9 | MIT | 状态/WAL/记忆检索的架构思路 |
| `hewzhew/dsh-agent-rp` | rc.252 | MIT | 认知范围与结算流程的设计参考 |
| `flizzywine/dsh-tavern` | 3.2.0 | AGPL-3.0 | 仅阅读架构（稳定前缀/前后台分工），未复制代码 |

`Amakurai/dsh-liketavern` commit `1723e3f18183c2a2f4fa6a9e45593f6847aabb13`（MIT）的 WAL、sessionLifecycle、hostForkAdoption 和 requestDiagnostics 曾用于设计研究；未复制其实现。

## 运行时依赖

| 包 | 固定版本 | 许可证 | 分发方式 |
|---|---|---|---|
| `zod` | 4.4.3 | MIT | 作为 npm 依赖由 DSH/pnpm 安装；原许可证随本包保存在 `THIRD_PARTY_LICENSES/zod-LICENSE` |

`@deepseek-ai/cordis`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-home-paths` 及其他 DSH 组件由宿主提供，属于声明的 peerDependencies，不随本 tgz 重复分发。其许可由 DSH Desktop 的发行材料管理。

预构建 `source/client.js` 通过 DSH `__ModuleLoader__` 使用宿主提供的 React，不把 React 源码打包进本插件。

## 测试与验收依赖

历史测试文档提及的 `dsh-prompt-inject 0.1.4-rc.5`（MIT，作者 H1a3x）仅用于外部隔离测试，不是生产依赖，不随本插件分发。

100 轮验收说明中的 Billion Context、Memory 均为独立安装的外部插件，不由本包捆绑或再分发。操作者需要分别确认其版本、许可证和配置。SEKAI 通过公开插件接口使用 DeepSeek Harness，不修改宿主本体或复制宿主源码。
