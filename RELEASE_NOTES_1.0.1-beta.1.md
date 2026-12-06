# SEKAI Simulator 1.0.1 Beta 1 — Simulation Core Update

## 核心改动

- 修复作者查询派生世界资料与记忆检索的上下文帧缓存失效：有效视图变化才退休旧帧，相同有效结果继续复用，revision 不保存作者原文。
- formal 公共默认规则新增“同一节点的跨轮处理”候选，保留首次与新增重大刺激截回、沉默/拒绝/暂缓、真回球即停及不可逆关系边界。
- 新 `production-beta1` 与旧 `production` 并存；旧用户规则不被自动覆盖，支持显式回退。发行包实际包含 `legacy-production-rules/`。
- 新版默认配置识别完整旧官方包后自动沿用 `production`，损坏、篡改或未知包仍拒绝；`effectiveProfile` 显示实际策略。
- Inspector 与实验接口补齐人物目标和世界资料，与生产装配一致；诊断去除重复世界条目并完整统计尾部字段。
- State 与 Scene 独立计龄；较旧 State 的时间/地点/在场与较新 Scene 冲突时明确让位，关系/承诺/秘密等其他未冲突内容不自动改写。
- 修复构建脚本在 `DSH_HOME` 未设置时无法回退到系统 Node/pnpm 的问题。

## 不包含

- 不包含 pending_beat、动态人物意图状态机、UI/UX/Beta 2 产品功能。
- 不修改 DSH 请求构建、历史 Reasoning、压缩阈值、Memory 或 Billion Context。
- 不宣称跨人物或长期质量衰减已经解决；该条款只有局部改善证据，仍需真实使用验收。

## 兼容性

- 实测宿主：DeepSeek Harness Desktop 0.2.2-rc.5。
- rc.1/rc.3 仅保留声明，未实测。
- 旧 `production` 与当前 `production-beta1` 均可加载。新 bundle 默认新包；已有用户规则不被自动迁移。
- 部署器默认 `production-beta1`，回退可显式 `--policy production`。不同版本目录不会被覆盖。

## 验证

- 原候选已由 DSH 用 DeepSeek Flash 4.1 1017 独立完成单故事 100 轮，裁决 B；未发现问题不等于覆盖所有模型/题材。
- 最终加固回归：706 项，693 通过，13 个失败均为历史外部夹具缺失；新增 State/Scene/Standing 测试通过。
- 外部 Memory 在 100 轮中已加载，但没有充分实际召回证据；词法/向量正向能力仍需单独验收。自动压缩未覆盖。
- 新增世界/记忆 revision、规则新包/旧包/部署/回退/请求完整性测试通过。
- 发行包结构与 42 个服务端模块、119 条 import 检查通过。
- 在干净隔离 DSH Home 安装、挂载 preset、部署规则、`/x-rp-lab/status` 200、规则完整性正常。
- 另完成合成故事创建、场景保存、原生会话绑定、禁用 404、恢复后数据保留验证。
- 100 轮完成后增加了 State 来源注记和诊断加固；原 100 轮仍支持未改动的规则、世界/记忆 revision、请求边界与三插件路径，但不能直接证明新增注记的长期效果。
- 提供 `validation/README.md` 及隔离准备/检查/采集脚本，供 DSH 独立执行 100 轮 SEKAI + Billion Context 0.1.218 + Memory 0.47.0 验收；本次未代跑。

缺失历史夹具：`probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`。未伪造。

## 发行包

`local-dsh-sekai-simulator-1.0.1-beta.1.tgz`

- 字节与 SHA-256：见 Release 附件旁的 `SHA256SUMS.txt` 和 `release-lock-1.0.1-beta.1.json`；不在包内自嵌哈希，避免自引用变化。
- 规则 manifest SHA-256：`9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2`

安装与回退见 `docs/INSTALL.zh-CN.md` 和 `AGENTS.md`。

## 已知限制

- 跨人物/模型/题材、rc.1/rc.3、非 Windows、生产 1M 高占用、自动压缩与 Memory 向量模式仍未验证。
- 部分历史测试夹具未包含在公开仓库，相关测试无法原样执行。
- 正式发布仍须负责人批准；当前仅本地加固候选。
