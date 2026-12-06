# SEKAI Simulator 1.0.1 Beta 1 — Simulation Core Update

**Pre-release。** 本版建立可下载、可校验、可回退、可由后续维护者直接继承的推演内核基线。

固定 Release：`https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.1`

## 核心改动

- 修复作者查询派生的世界资料与记忆检索帧缓存失效：有效视图变化才退休旧帧，相同有效结果继续复用，revision 不保存作者原文。
- formal 公共默认规则加入“同一节点的跨轮处理”候选，保留首次与新增重大刺激截回、沉默/拒绝/暂缓、真回球即停及不可逆关系边界。
- 新 `production-beta1` 与旧 `production` 并存；旧用户规则不被覆盖，发行包实际包含 `legacy-production-rules/` 供回退。
- 新版默认配置识别完整旧官方包后自动沿用 `production`；损坏、篡改或未知包仍拒绝。`effectiveProfile` 显示实际策略。
- State 与 Scene 独立计龄；StateNote 标明来源和拍数。旧 State 的时间/地点/在场与较新 Scene 冲突时明确让位，其他未冲突关系、承诺和秘密不自动改写。
- Inspector 与 abTurn 补齐人物目标和世界资料；诊断去除重复世界条目，并完整统计 StateNote/Standing 等尾部字段。
- 修复构建脚本在未设置 `DSH_HOME` 时的工具回退问题。

## 不包含

- 不包含 pending_beat、动态人物意图状态机、UI/UX 或 Beta 2 产品功能。
- 不修改 DSH 请求构建、历史 Reasoning、压缩阈值、Memory 或 Billion Context。
- 不把局部候选条款或当前验收解释为长期人物质量衰减已经普遍解决。

## 下载与安装

Release 附件：

- `local-dsh-sekai-simulator-1.0.1-beta.1.tgz`（780,313 字节）
- `SHA256SUMS.txt`
- `release-lock-1.0.1-beta.1.json`

安装包 SHA-256：

`2750416ab0122e976320abd9734321eadcb87bdf4ed6cddee8991cb22530e176`

规则 manifest SHA-256：

`9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2`

安装、校验、规则部署、状态检查与回退以本 Tag 的 `README.md` 和 `docs/INSTALL.zh-CN.md` 为准。实测宿主为 DSH Desktop 0.2.2-rc.5 / Windows；rc.1/rc.3 仅保留声明。

## 验证与验收证据边界

### 自动化与工程验证

- 最终回归：**706 项，693 通过，13 项失败**。13 项均来自历史外部夹具缺失；未伪造缺失材料。
- 缺失夹具：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`。
- 新旧规则、部署/回退、请求完整性、世界/内部记忆派生 revision、State/Scene 与 Standing 定向测试通过。
- 发行包结构、42 个服务端模块和 119 条 import 检查通过。
- 最终加固包通过 DSH rc5 隔离安装、三插件加载、规则部署与无模型状态检查。

### 原候选：100 轮真实连续验收

- 验收对象为旧候选 SHA-256 `a06965233443789f66bfc91ab866faa86ed0879eb1767e9bf17478960e3acd74`。
- DSH 使用 DeepSeek Flash 4.1 1017 独立完成单故事 100 轮，裁决 B。
- 覆盖长期推演、世界/内部记忆 revision、请求边界与 Billion Context 主动压缩路径。
- 旧 100 轮没有充分证明外部 Memory 正向召回；该项由后续专项补齐。
- 该结果不能被写成当前最终包重新完成 100 轮。

### 最终加固候选：14 次真实模型请求专项验收

- 验收对象即本次发布 tgz，SHA-256 `2750416a…30e176`。
- 共 14 次请求：1 次会话标题，13 次推演/工程回合；其中显式折叠回合占 3 次。
- State/Scene 独立计龄、StateNote 实际注入、状态更新后消失/再次老化、关系/承诺/秘密保真通过。
- 外部 Memory 0.47.0 的词法“存储→检索→注入→模型利用”正向链路和 scope 隔离负向对照通过。
- Billion Context 0.1.218 的显式工程折叠成功，折叠后剧情、规则和上下文帧恢复可用。
- 最终外审为 **B 级通过，允许带明确限制发布**；短窗口不等于长期普遍效果证明。

## 已知限制

1. **I2 carrier-drift**：Billion Context 在显式折叠后记录该警告；本次工具执行、后续回合及剧情恢复未见消息丢失或配对损坏，但不能证明所有工具排列都安全，需外部插件侧继续观察。
2. **等长度地点歧义**：如“站点+房间”的多个等长候选会被保守判为歧义，可能不激活世界资料。
3. **State 仍需作者维护**：StateNote 只提示来源与优先级，不自动更新或改写事实。
4. **老化覆盖有限**：专项仅验证短窗口内的状态更新与再次老化，未覆盖长时间多次老化。
5. **自然自动压缩未覆盖**：只完成显式工程折叠，不能宣称生产自动阈值/空闲压缩已验收。
6. **Memory 向量模式未覆盖**：本次固定词法检索。
7. **真实长程 Fork/Resume 未覆盖**：确定性测试通过不等于真实分支长期生成已验收。
8. **宿主与平台**：其他 DSH 版本、非 Windows、生产高占用未充分验证。
9. **无旧版同步 100 轮对照**：不能把差异全部归因于本版修复。
10. **人物质量不可普遍外推**：现有人物主动性、表现力和自然推进证据仅限已测人物、模型与题材。

## 发行包与外部说明的版本差异

验收 tgz 在发布前已冻结，发布过程未重新构建或修改它。包内 README/安装说明保留验收时版本；公开 Git Tag 上的 README、安装说明、Release Notes 和 AGENTS 额外提供固定 Release 下载入口、最终验收数字及上述已知限制。两者运行代码与规则内容一致；验收和回退应以 Release 附件及其外部 SHA/Release Lock 为准。

源码维护以 Tag `v1.0.1-beta.1` 对应 Commit 为基线。后续维护者从 `AGENTS.md` 接续，不需要从私有研究档案定位正式版本。
