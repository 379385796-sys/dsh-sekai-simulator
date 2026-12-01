# DSH Sekai Simulator

私人角色推演插件（DSH 原生故事工作台）。包名 `@local/dsh-sekai-simulator`。

## 安装（1.0.1）

- **GitHub 直接安装**：DSH Desktop → 设置 → 插件 → 输入仓库地址
  `https://github.com/379385796-sys/dsh-sekai-simulator`
- **本地 tgz**：插件管理器选择 `release/local-dsh-sekai-simulator-1.0.1.tgz`
- **命令行**：`dsh plugin --profile <profile> add github:379385796-sys/dsh-sekai-simulator`
  或 `dsh plugin --profile <profile> add <path>\local-dsh-sekai-simulator-1.0.1.tgz`

安装后在会话中把 agent preset 切换为 **DSH Sekai Simulator**（`roleplay-lab`），并按 [docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md) 部署一次生产规则。

## 文档

- [安装 / 升级 / 卸载 / 排障](docs/INSTALL.zh-CN.md)
- [1.0.1 测试报告](docs/TEST-REPORT-1.0.1.md)
- [1.0.0 → 1.0.1 差异记录](docs/CHANGES-1.0.1.md)
- [插件自身架构与数据格式](source/README.md)

## 校验与构建

```powershell
# 校验 1.0.0 恢复包（源码 / 生产规则 / 旧 tgz）
powershell -NoProfile -ExecutionPolicy Bypass -File .\verify.ps1

# 包结构与运行时依赖检查
node scripts/check-package.mjs --tarball .\release\local-dsh-sekai-simulator-1.0.1.tgz

# 重新构建发行包（Windows）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-release.ps1
```

发行包 SHA-256：`3f53b7960e09ca50e1ae6475b82436ffc37c24578648daaf67a20772a880fba9`

## 仓库说明

本仓库同时保存 1.0.0 的恢复备份（`source/`、`production-rules/`、`release-lock.json`、`verify.ps1`、旧 tgz）与 1.0.1 的可安装包装（根 `package.json`、`scripts/`、`docs/`、`release/`）。`source/` 与生产规则在 1.0.1 中逐字节未改动，旧校验脚本仍可复验 1.0.0 基线。

- 已验证宿主：DSH Desktop 0.2.2-rc.5。
- 生产规则部署工具：`source/deploy-production-rules.mjs`（使用本仓库 `production-rules/` 原字节与 manifest）。
- 宿主软件及额外插件需从其各自授权来源获取。
