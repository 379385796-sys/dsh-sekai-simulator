# SEKAI Simulator

面向 DeepSeek Harness 的原生故事工作台与长期人物推演插件。包名：`@local/dsh-sekai-simulator`。

## 当前状态

- 本目录为 **1.0.1-beta.2 第二阶段本地工程候选**，尚未发布，尚未完成真实模型 40 轮验收。
- 公开正式基线仍为 [v1.0.1-beta.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.1)。
- 实测宿主：DeepSeek Harness Desktop **0.2.2-rc.5** / Windows；不进入 DSH 0.2.3。

## Beta 2 范围

- 首启规则诊断与用户确认部署，不覆盖非空规则目录。
- 单界面分区输入与综合 Prompt、原生图片、Placeholder 和 reduced-motion。
- 持久授权资料库、运行中受限检索/读取、同回合工具结果与版本回执。
- 已入故事核心人物卡持续可用，不因离场或本轮未提及自动卸载。
- formal 作者角色/视角保留；pure 无固定视角且受限秘密继续 fail-closed。
- 原生会话显示身份；官方历史分支按宿主见证恢复；归档/恢复与分级删除。

## 文档

- [本地候选安装、回退与删除边界](docs/INSTALL.zh-CN.md)
- [第三阶段 40 轮验收手册](validation/BETA2_ACCEPTANCE.zh-CN.md)
- [维护者接续与验证边界](AGENTS.md)
- [插件架构与数据格式](source/README.md)
- [Beta 1 Release Notes](RELEASE_NOTES_1.0.1-beta.1.md)

本候选的发行说明见 `RELEASE_NOTES_1.0.1-beta.2.md`；最终工程结论见交付报告 `REPORT_SEKAI_BETA2_IMPLEMENTATION.md`。模型 Provider、凭据、Billion Context 和 Memory 不随包提供。

## 许可证

项目采用 [MIT License](LICENSE)。第三方来源、运行时依赖及 Zod 许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
