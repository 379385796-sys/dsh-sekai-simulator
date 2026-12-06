# DSH Sekai Simulator

私人角色推演插件（DSH 原生故事工作台）。包名 `@local/dsh-sekai-simulator`。

## 安装（1.0.1 Beta 1）

- **GitHub 直接安装**：DSH Desktop → 设置 → 插件 → 输入仓库地址
  `https://github.com/379385796-sys/dsh-sekai-simulator`
- **本地 tgz**：插件管理器选择 `release/local-dsh-sekai-simulator-1.0.1-beta.1.tgz`
- **命令行**：`dsh plugin --profile <profile> add github:379385796-sys/dsh-sekai-simulator`
  或 `dsh plugin --profile <profile> add <path>\local-dsh-sekai-simulator-1.0.1-beta.1.tgz`

安装后在会话中把 agent preset 切换为 **DSH Sekai Simulator**（`roleplay-lab`），并按 [docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md) 部署一次生产规则。

## 文档

- [安装 / 升级 / 回退 / 卸载 / 排障](docs/INSTALL.zh-CN.md)
- [1.0.1 历史测试报告](docs/TEST-REPORT-1.0.1.md)
- [1.0.1 与 Beta 1 差异记录](docs/CHANGES-1.0.1.md)
- [Codex 与维护者接续说明](AGENTS.md)
- [100 轮独立真实运行验收手册](validation/README.md)
- [插件自身架构与数据格式](source/README.md)

## 校验与构建

```powershell
# 校验 1.0.0 恢复包（源码 / 生产规则 / 旧 tgz）
powershell -NoProfile -ExecutionPolicy Bypass -File .\verify.ps1

# 包结构与运行时依赖检查
node scripts/check-package.mjs --tarball .\release\local-dsh-sekai-simulator-1.0.1-beta.1.tgz

# 重新构建发行包（Windows）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-release.ps1
```

发行包 SHA-256 以本次 `release/SHA256SUMS.txt` 与 Release Notes 为准，旧 1.0.1 哈希不适用于 Beta 1。

## 仓库说明

本仓库同时保存 1.0.0 的恢复备份（`source/`、`release-lock.json`、`verify.ps1`、旧 tgz）与后续可安装包装。Beta 1 已修改推演内核与公共默认规则，不再符合“source/规则逐字未改”的旧 1.0.1 描述；旧校验脚本只用于 1.0.0 恢复基线，不用于本候选。`legacy-production-rules/` 保留旧规则并随发行包提供，`production-rules/` 是 Beta 1 默认规则。

Beta 1 重点：作者查询派生的世界/记忆帧正确失效；新增 formal 的同一节点跨轮处理候选；旧规则兼容与显式回退；Inspector/实验路径与生产同源。长期人物表现尚未经真实使用验收，不包含 Beta 2 UI/UX。

- 已验证宿主：DSH Desktop 0.2.2-rc.5。
- 生产规则部署工具：`source/deploy-production-rules.mjs`（使用本仓库 `production-rules/` 原字节与 manifest）。
- 宿主软件及额外插件需从其各自授权来源获取。
