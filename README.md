# SEKAI Simulator

面向 DeepSeek Harness 的原生故事工作台与长期人物推演插件。包名：`@local/dsh-sekai-simulator`。

## 当前发行基线

- 版本：**1.0.1-beta.1（Pre-release）**
- 固定 Release：[SEKAI Simulator 1.0.1 Beta 1 — Simulation Core Update](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.1)
- 源码 Tag：[`v1.0.1-beta.1`](https://github.com/379385796-sys/dsh-sekai-simulator/tree/v1.0.1-beta.1)
- 实测宿主：DeepSeek Harness Desktop **0.2.2-rc.5**
- 平台：Windows 10/11；其他 DSH 版本和操作系统未充分验证。

新用户只需要上述固定 Release，不需要读取历史研究报告、拼接旧补丁或使用开发机目录。

## 下载、校验与安装

1. 从固定 Release 下载：
   - `local-dsh-sekai-simulator-1.0.1-beta.1.tgz`
   - `SHA256SUMS.txt`
   - `release-lock-1.0.1-beta.1.json`
2. 在安装包所在目录校验 SHA-256：

   ```powershell
   $expected = (Get-Content .\SHA256SUMS.txt).Split()[0].Trim()
   $actual = (Get-FileHash .\local-dsh-sekai-simulator-1.0.1-beta.1.tgz -Algorithm SHA256).Hash.ToLowerInvariant()
   if ($actual -ne $expected) { throw "SHA-256 mismatch" }
   ```

3. 在 DSH Desktop 插件管理器中选择“从本地文件安装”，选中下载的 tgz。也可在 `dsh` 命令可用时执行：

   ```powershell
   dsh plugin --profile seka add ".\local-dsh-sekai-simulator-1.0.1-beta.1.tgz"
   ```

4. 新建或打开会话，将 agent preset 切换为 **DSH Sekai Simulator**（`roleplay-lab`）。
5. 按[完整安装说明](docs/INSTALL.zh-CN.md)部署一次生产规则，并通过 `/x-rp-lab/status` 检查规则与 preset。

Billion Context、Memory、模型 Provider 和凭据不由本发行包捆绑；需要时从各自授权来源单独安装和配置。

## 文档与开发入口

- [安装、升级、旧规则回退与常见错误](docs/INSTALL.zh-CN.md)
- [本版 Release Notes](RELEASE_NOTES_1.0.1-beta.1.md)
- [Codex 与维护者接续说明](AGENTS.md)
- [插件架构与数据格式](source/README.md)
- [1.0.1 与 Beta 1 差异](docs/CHANGES-1.0.1.md)
- [独立真实运行验收手册](validation/README.md)

开发者应检出 Tag 对应 Commit 后工作。测试依赖与缺失历史夹具的处理见 `AGENTS.md`；不得为追求全绿而伪造测试资产。

## 本版范围与边界

本版修复派生世界/记忆帧失效，提供可回退的 formal 跨轮规则候选，加入 State/Scene 独立计龄与来源提示，并统一 Inspector、abTurn 和生产装配。原候选完成单故事 100 轮真实验收；最终加固候选另完成 14 次真实模型请求的专项验收，二者不混为“最终包重新完成 100 轮”。

State 仍由作者维护；跨人物、模型和题材的长期质量改善不能被现有验收普遍外推。完整已知限制见 Release Notes。

## 许可证

项目采用 [MIT License](LICENSE)。第三方来源、运行时依赖及 Zod 许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
