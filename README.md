# SEKAI Simulator

面向 DeepSeek Harness 的原生故事工作台与长期人物推演插件。包名：`@local/dsh-sekai-simulator`。

## 当前版本

- **v1.0.1-beta.2**（Pre-release）：已完成 40 轮真实推演验收（Formal 18 / 官方分支 12 / Pure 10）与发布前补验，裁决 B 级（核心可用，已知限制见 Release Notes）。
- 正式支持宿主：DeepSeek Harness Desktop **0.2.2-rc.5** / Windows。**未适配 DSH 0.2.3**。
- 上一公开版本：[v1.0.1-beta.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.1)；Beta 1 推演规则保持不变。
- 下载：[v1.0.1-beta.2 Release](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.2)（`local-dsh-sekai-simulator-1.0.1-beta.2.tgz` 与 `SHA256SUMS.txt`，SHA-256 `9add576c431b7c00ae3cfd8640edf7892aeeb25f0fa64043dbc68348497c5135`）。

## Beta 2 亮点

- 自然语言分区输入与综合 Prompt 开局，占位说明不进入正文。
- 原生图文输入：粘贴、拖拽、选择、预览、排序、移除与分区归属。
- 角色卡/身体卡按需自动检索读取；作者自然语言读取请求可触发同回合工具调用。
- 动态人物资料、版本回执与持续上下文装配；压缩后可重新取得。
- Formal/Pure 体验改善：Formal 保留作者角色与主视角，Pure 第三人称多人物。
- 官方历史分支自动认领与切点恢复（按宿主见证与快照，缺证据时明确提示）。
- 故事归档、恢复与分级删除：仅删 SEKAI 资料 / 删除资料及所选原生对话。
- 首次安装规则诊断与用户确认部署；非空规则目录不覆盖。
- 官方分支空结果、损坏原生会话、授权目录增量刷新均有明确反馈。

## 文档

- [完整版本更新公告](RELEASE_NOTES_1.0.1-beta.2.md)（功能、完整修复清单、已知限制与升级说明）
- [安装、回退与删除边界](docs/INSTALL.zh-CN.md)
- [第三阶段 40 轮验收手册](validation/BETA2_ACCEPTANCE.zh-CN.md)
- [维护者接续与验证边界](AGENTS.md)
- [插件架构与数据格式](source/README.md)

模型 Provider、凭据、Billion Context 与 Memory 不随包提供。