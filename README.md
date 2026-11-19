# DSH Sekai Simulator v1.0

本仓库保存私人恢复副本。包名为 @local/dsh-sekai-simulator，版本为 1.0.0，构建为 journey-native-one-click。发行锁记录正式构建的源码、安装包、生产规则和 DSH Desktop 0.2.2-rc.5 宿主指纹。锁定运行依赖 Zod 4.4.3 已包含于原安装包。

- 用 PowerShell 执行 ./verify.ps1 检查源码、生产规则和安装包。
- 已验证的宿主为 DSH Desktop 0.2.2-rc.5。先备份目标 Profile 和插件数据，再通过 DSH 插件管理器的「添加插件」选择本地 .tgz 并启用。若已有同名实例，先走宿主支持的替换流程。
- 生产规则部署与校验工具为 source/deploy-production-rules.mjs。使用本仓库 production-rules 原字节和 manifest。部署前参照 source/README.md，确认规则来源及目标数据目录。已有相同规则可沿用。
- 旧架构手册作为参考，实际构建和安装以 docs 内的 Quick Start 修订报告、发行锁与当前源码为准。宿主软件及额外插件需从其各自授权来源恢复，预期版本见修订报告。