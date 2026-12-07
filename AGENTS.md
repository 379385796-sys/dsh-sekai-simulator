# SEKAI Simulator 1.0.1 Beta 2 — 维护者接续

**阶段：** 第二阶段本地工程候选，未发布，未完成第三阶段真实模型验收。
**基线：** 公开 `v1.0.1-beta.1` / `167511b41717dfae978fc64d3c20e53281065674`。
**分支：** `feat/beta2-ux-lifecycle`；独立工程，不改 Beta 1 生产安装。
**实测宿主：** DeepSeek Harness Desktop 0.2.2-rc.5 / Windows。不得进入 DSH 0.2.3。

## 1. 本阶段实现

- `deploy-production-rules.mjs` / `index.js`：首启规则缺失诊断；显式部署到不存在或空目录；完整性校验后重载。非空目录、链接和未知规则不覆盖。
- `opening-materials.js` / `client.js`：单界面分区与综合 Prompt、原生图片内容块、预览/排序/移除、Placeholder 和 reduced-motion。图片真实 Provider 效果留待第三阶段。
- `material-library.js` / `material-tools.js` / `agent.js`：持久授权目录、受限检索/读取、同回合工具注册、版本回执与派生帧 revision。身份和版本唯一时自动保存核心参考资料；关联角色/身体/补充正文实际读取并持续装配。读取不等于人物出场或作者确认事实。
- `memory-visibility.js`：pure 无固定视角使用第三人称公共连续历史；秘密与角色受限信息继续 fail-closed。formal 作者角色与视角保持独立。
- `fork-restore.js` / `native-fork.js` / `session-send-boundary.js`：官方 UI Fork 精确前缀、助手 `messageSeq` 见证、生成前 State/Scene 快照、账本/资料切点隔离、恢复完成后绑定。缺少证据必须确认，不能用父故事最新状态冒充切点。
- `deletion.js` / `deletion-adapters.js`：保留“仅删 SEKAI 资料”，另有“删除 SEKAI 故事及明确选择的原生对话”。仅调用公开 `workspaceRegistry.deleteSession`，逐项强制核验；不主动处理外部 Memory/Billion 或用户源资料。

## 2. 明确不做

不自动卸载离场人物核心卡；不遍历/后台模拟全部人物；不引入动态意图状态机或 `pending_beat`；不强制 NPC 主动行动；不把资料读取写成事实；不把 formal 规则扩展至 pure；不迁移宿主版本。

## 3. 验证边界

- 使用 DSH 自带 Node 24 与本地 rc5 测试依赖；设置 `SEKAI_RULE_INTEGRITY_TEST=1` 和 `D1B_RUNTIME_REQUIRE=<repo>/node_modules/@deepseek-ai/dsh-llm/package.json`，执行 `node --test source/test/*.test.mjs`。
- 修改前公开基线：706 项，693 通过，13 个历史夹具失败。
- 历史缺件仍为 `probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`，不得伪造。本轮在候选、Git 历史及可信历史工程中未找到可信原始 `bound.mjs`，8 个受影响文件登记为无法执行，不计为通过。
- 已复用 `J:\Agent工作区\sekai-beta2-acceptance\audit\harness` 的真实 DSH rc5 隔离宿主、离线 scripted provider 和 CDP 测试。`final-suite-report.json` 断言首轮工具表、同 Step 多工具、多 Step、连续三轮、资料正文、快照、压缩后装配、普通会话隔离、Formal/Pure、异常恢复和持久会话重建。真实 Web UI 已验证开局、归档/恢复、两种删除、官方分支发现/缺件确认恢复/重复认领及重启后识别。
- 离线假模型只证明宿主与插件工程链，不证明真实模型会自主选工具、理解图片或生成合格剧情。
- 第二阶段无付费模型调用，无生产改动，无真实数据删除，无 Push/Tag/Release。
- 合成服务/假模型接口验证不证明真实官方 UI 已点击通过，也不证明真实视觉模型已理解图片。
- 第三阶段须执行 formal 父线 18 + formal 官方分支 12 + pure 独立故事 10 共 40 个作者驱动剧情回合；底层工具、标题、压缩和重试另计。

## 4. 删除边界

只负责 SEKAI 数据与用户明确选择的对应原生会话。archive-manager 正式 `deleteSession` 不可用时阻断故事＋原生会话任务；“仅删 SEKAI 资料”仍独立可用。其他插件数据由其自身生命周期负责，不得主动删除；授权目录、原始卡片、图片、公共规则、其他故事和独立分支必须保留。退休身份墓碑不是活跃绑定，核验允许保留。只有合成数据可进入实际删除测试。

## 5. 安装与回退

`docs/INSTALL.zh-CN.md` 为本地候选安装/回退说明；`validation/BETA2_ACCEPTANCE.zh-CN.md` 为第三阶段 40 轮验收表。公开正式版仍为 Beta 1 固定 Release，不得把本地 Beta 2 包描述为已发布。

每次候选构建后必须重新执行包结构检查并实算 tgz 字节数与 SHA-256，不能沿用旧哈希。最终本地提交前检查 `git diff --check`、工作树和包内文件一致性。
