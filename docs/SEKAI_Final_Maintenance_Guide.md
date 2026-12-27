# SEKAI Simulator v1.1.0 维护指南

## 接手时先确认什么

- 产品：**SEKAI Simulator v1.1.0 — World Simulation**，面向 DeepSeek Harness Desktop `0.3.0-rc.4` / Windows 的二次创作、Roleplay 与长期人物—世界统一推演插件。`engines.dsh` 精确声明 `0.3.0-rc.4`，未声明 macOS/Linux 或其他宿主版本。
- 先读 [README](../README.md)、[CHANGELOG](../CHANGELOG.md)、[安装指南](INSTALL.zh-CN.md) 与 [维护者约束](../AGENTS.md)。设计原因、已废弃方案和真实验收数字以 CHANGELOG 为准，不重新开启 Phase 06 的理论研究。
- 运行数据在 `$DSH_HOME/roleplay-lab`；公开生产规则包为 `author-production-r3-2026-12-15@2026-12-15.r3`；世界规则是随包分发的 `production-world/` World R2 附录，不写入作者 `rules/`。两者分别做完整性核验，不混成一份自由编辑的文本。
- 当前发行白名单只包含运行源码、正式规则与世附录、依赖声明、许可证与必要发行文档。内部报告、真实推演、实验脚本、缓存、凭据和旧候选不能提交到公开仓库或打进 TGZ。

## 改动的第一原则

1. 推演模型始终使用统一核心：Formal / Pure 是两种由冻结规则驱动的配置，不是两套引擎；世界模拟属于核心因果，不孤立添加“世界事件生成器”。
2. 人物仍只依据自身认知、经历与动机行动。作者设定权与人物认知边界、世界客观事实与人物主观认知必须分离；历史叙事证据也遵守同一可见性判定，不可判定就 fail-closed，不向模型泄漏秘密。
3. 世界模拟只依据既有条件自然补全与演化，不为证明功能有效强制制造事件；作者不解除世界约束。
4. 自动语义整理没有用户开关，后台静默运行，不自动写世界事实或驱动人物行动。宿主消息完成事件、usage、工具块投影、调度重试与恢复必须按真实 DSH 契约处理，不凭猜测改成另一套事件。
5. 能用确定性代码保证的数据完整性、重复查询识别、缓存失效、来源和幂等，不交给主模型“自觉遵守”。也不加入专门语义分类模型、全局调用数上限或限制正常资料检索。
6. 所有修改先读对应代码与测试；不要通过删除失败案例、增加 skip、伪造缺失夹具或放宽断言取得通过。

## 已知必须保持的回归边界

| 范围 | 必须保持的行为 |
| --- | --- |
| 规则装配 | rc.4 多段 `message.source.sections` 按有效段逐字核验；R3、World R2 附录与实际发送请求一致才允许出站；缺件/损坏 fail-closed。 |
| 历史叙事与 Scene Seed | narrative 原文证据与 scene seed 工具负载都受当前视角/秘密可见性过滤；不能核验的绑定不注入；索引缓存纳入宿主证据指纹，证据恢复后能失效重建。 |
| 状态与撤回 | 状态来源记录、replace 不叠加、撤回按来源原子处理、重复操作幂等；HTTP 等待真实落盘结果，失败可安全重试。 |
| Fork / 恢复 | “已过滤但为空”与“未过滤”区分；adopt 验证与 restore 使用同一份新鲜证据；空集合不能回灌被排除的动态卡身份；缺快照/歧义不放任继承最新状态。 |
| 宿主语义整理调度 | 处理真实 `msg_stream_end` / complete / usage / tool block 形态；同一宿主内全局监听器只安装一次；租约、孤儿恢复、取消、失败预算、未提交/已提交恢复、停用撤下都不破坏其他会话。 |
| 截断与恢复 | `max_tokens`/长度截断不是正常完成；采用有界、有限的恢复预算，耗尽时明确终态，避免尾窗无限重试或停滞；不能把部分输出当完整账本提交。 |
| 普通 NPC 资料 | 角色卡不存在与“存在但未收录”区分；明确无资料在发生实际资料版本/目录变化前不重复搜索；等价的名称/别名查询复用；资料更新后缓存失效；正常有卡人物查询不受影响。 |
| 工程与安全 | 不修改宿主程序、真实会话或用户数据；测试用专属故事/Data。发布身份、源码提交、规则、锁、SHA-256 与白名单缺一不可。 |

## 最小回归与完整回归

Node ≥24.9；本机已验证 Node 24.22.3 与 DSH `0.3.0-rc.4` 对应模块。在干净安装的开发依赖环境中，仓库根执行：

```powershell
$env:D1B_RUNTIME_REQUIRE="$PWD/node_modules/@deepseek-ai/dsh-llm/package.json"
$env:SEKAI_RULE_INTEGRITY_TEST='1'
node --test --test-reporter=tap "source/test/*.test.mjs"
```

v1.1.0 最终公开树全量结果为 **1192 项 / 24 套件，1190 通过、0 失败、2 显式跳过**。跳过仍为 `scene-presentation.test.mjs` 的 M8-H 历史 wire 证据缺失，以及 `R2-FX2` 缺少作者本地规则夹具；不要把它算作通过。只应运行已实际收集的测试；不要重复嵌套运行或漏设环境，否则可能出现假失败或重复文件。

按改动选择最小回归，最终候选仍以全量公开树为准：

- 规则或 DSH 接口：`m14-rule-integrity.test.mjs`、`m14-n5-request-identity.test.mjs`、`request-admission.test.mjs`、`startup-revalidation.test.mjs`、`beta1-rules.test.mjs`、`beta2-rules.test.mjs`。
- 世界 / 上下文 / 证据：`world-addendum-pack.test.mjs`、`world-context-continuity.test.mjs`、`context-lifecycle.test.mjs`、`history-prefix.test.mjs`、`host-history-prefix.test.mjs`、`memory.test.mjs`、`m9-world.test.mjs`。
- 状态 / 撤回 / 来源：`phase05-state-provenance-and-lock.test.mjs`、`store.test.mjs`、`cognition.test.mjs`、`evidence.test.mjs`、`stage5-r1-hardening.test.mjs`。
- 调度 / 截断 / 真实宿主适配：`stage2-b4.test.mjs`、`semantic.test.mjs`、`autopilot.test.mjs`、`deactivation.test.mjs`、`startup-revalidation.test.mjs`、`stage5-r1-hardening.test.mjs`。
- Fork / 恢复 / 发送：`fork-restore.test.mjs`、`native-fork.test.mjs`、`restore-guard.test.mjs`、`m12-1b-send-boundary.test.mjs`。
- 普通 NPC 检索与工具契约：`material-tools.test.mjs`、`material-library.test.mjs`、`stage5-r1-hardening.test.mjs`。

测试使用临时 `DSH_HOME`/合成数据；真实模型与真实桌面的证据、样本、限制在 CHANGELOG 的 v1.1.0 节。它们不能被离线 Stub 或少量测试替代或夸大。

## 构建与发布身份

从已审查、测试通过且提交后的源码在仓库根执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1
node scripts/verify-release.mjs --dir release --version 1.1.0
```

构建脚本执行白名单打包与检查、version/lock/archive 身份实算；如脚本不直接生成全部发行副本，使用对应验证命令并对 TGZ、`release-lock-1.1.0.json`、`SHA256SUMS.txt`、包内文件清单与真实版本逐项核对。源码、规则、包内版本、发布锁、大小和 SHA-256 必须一致。任何正式文案或发行元数据改动都可能改变 TGZ 字节：不能沿用旧哈希，必须重新构建、重新校验并提交对应源码。

发布只更新既定公开仓库的 `main` 和正式 `v1.1.0` Tag/Release；历史 Tag、Release 与资产保持冻结，不 force push。发布资产名固定为 `local-dsh-sekai-simulator-1.1.0.tgz`、`SHA256SUMS.txt`、`release-lock-1.1.0.json`。DSH Market 更新沿用既有条目提交 PR，不重复创建条目。

## 真实验证与维护边界

- 真实验证环境为 Windows 上 DSH Desktop `0.3.0-rc.4` 与 DeepSeek V4.1 Flash 1214（作者账户）；只代表这一已验证范围，不保证其他模型、供应商、视觉模型、OS 或宿主版本。
- 不把事件注入、故障注入或破坏性恢复实验放进作者真实数据。需要隔离时使用独立 `DSH_HOME`、Profile、端口、工作区和专属测试故事；真实宿主/真实模型测试可以程序化驱动，但真实前端路径必须另行通过正常 UI 验证，不能以后台接口替代。
- 真实桌面安装与两轮前端交互属于 Phase 06 Round 1 候选（修复仅服务端，`client.js` 未变）；最终包由最终验收源码重建并再次实际安装验证，真实模型与自动化在 Round 2 最终源码上重跑。不要把真实桌面的两轮历史说成同最终 TGZ 的长时间前端回归。
- v1.1.0 不提供独立故事工作台、外部归档管理插件依赖、跨模式转换、后台自主行动/剧情、后台 Worker 或自动状态机。不要用配置或空壳入口宣称它们已经运行。
- 长期、多供应商、跨平台、无限上下文、进程级故障隔离和未覆盖题材仍是边界；报告时以实际收集到的证据为限。
