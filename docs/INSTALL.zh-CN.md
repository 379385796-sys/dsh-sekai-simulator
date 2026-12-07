# SEKAI Simulator 1.0.1 Beta 2：本地候选安装与回退

> 状态：**v1.0.1-beta.2 Pre-release**，已完成 40 轮真实推演验收与发布前补验（裁决 B 级）。
> 宿主：DeepSeek Harness Desktop `0.2.2-rc.5` / Windows；不进入 DSH 0.2.3。
> 上一公开版本为 [v1.0.1-beta.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.1)；Beta 1 推演规则保持不变。

## 一、隔离安装

1. 先退出 DSH，备份目标隔离 Profile 的整个 `roleplay-lab` 数据目录。不要操作生产 `desktop` Profile。
2. 从本地候选目录取得 `local-dsh-sekai-simulator-1.0.1-beta.2.tgz` 与同目录 `SHA256SUMS.txt`。
3. 校验包：

```powershell
$expected = (Get-Content .\SHA256SUMS.txt).Split()[0].Trim()
$actual = (Get-FileHash .\local-dsh-sekai-simulator-1.0.1-beta.2.tgz -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 mismatch" }
```

4. 在隔离 Profile 的插件管理器选择“从本地文件安装”；CLI 可用时：

```powershell
dsh plugin --profile <isolated-test-profile> add ".\local-dsh-sekai-simulator-1.0.1-beta.2.tgz"
```

5. 打开 `roleplay-lab` / **DSH Sekai Simulator** 会话。Provider 与凭据由用户另行配置，本候选不包含任何凭据。

## 二、首次规则部署

进入“开始旅程”，若规则缺失，界面会显示具体文件和“规则尚未部署”。只有用户点击“确认部署公共规则”后才写入：

- 只允许规则目录不存在或为空；非空目录、符号链接、未知或损坏规则不覆盖。
- 部署后重新加载并校验 formal/pure；失败时不继续开局。
- 也可以按 Beta 1 的命令手工部署，但必须先备份，不得覆盖已有用户规则。

```powershell
node "$pkg\source\deploy-production-rules.mjs" --source "$pkg\production-rules" --isolated-data-dir $data
```

`ruleReadiness.valid:true` 且 `rulePack.issue:null` 才可继续。公共规则 ID 保持 Beta 1 的 `author-production-beta1-2026-12-06`，本阶段没有改动正式规则原文。

## 三、使用边界

- 开局是一个界面：背景历史、开场、资料读取要求、地点时间、特殊世界、formal 可选身份/视角与底部综合 Prompt；可只用任一填写方式。
- 图片使用原生图片内容块提交；图片说明与分区归属进入作者开局文本，标为参考而非自动事实。是否被视觉模型正确理解必须在第三阶段用真实模型验证。
- 资料目录必须显式授权绝对路径。开局声明、剧情需要及作者混合自然语言都可触发原生工具检索；身份/版本唯一时自动保存并持续装配，角色卡读取会实际取得关联身体卡/补充正文，身体卡按版本持续进入装配。歧义、权限或作者控制权问题才需要手动确认。读取结果标为外部参考，不等于出场、关系或作者事实。
- pure 无固定视角，不默认第一张角色卡；formal 的作者角色和主视角保留。
- 官方分支在证据充分且父故事唯一时自动恢复并出现在“我的故事”；缺失快照时必须分别提供并确认历史 State 与 Scene。父故事最新世界、前置剧情、开局资料、身份和切点后动态人物不会被用作历史替代；未证明的开局资料会标记缺失。

## 四、归档与删除

“归档”保留所有故事、聊天和外部记忆，可恢复。

“仅删 SEKAI 资料”只删除故事目录和 SEKAI 绑定，保留原生聊天与全部外置原始资料。

“删除故事及原生对话”仅删除此故事的 SEKAI 专属资料及其明确选择的对应 DSH 原生会话，并通过 archive-manager 正式接口执行和实际核验。不会主动删除外部 Memory、Billion Context、授权目录、原始角色/身体卡、图片、公共规则、其他故事或独立分支；其他插件是否响应宿主删除事件由其自身生命周期负责。部分失败会保留原任务供重试，已核验资源不重复删除。

## 五、回退

1. 停止隔离 Profile 中的推演，退出 DSH，备份完整数据目录。
2. 在插件管理器移除 Beta 2，安装公开 Beta 1 包：

```powershell
dsh plugin --profile <isolated-test-profile> remove @local/dsh-sekai-simulator
dsh plugin --profile <isolated-test-profile> add ".\local-dsh-sekai-simulator-1.0.1-beta.1.tgz"
```

3. Beta 2 不改公共规则原文，因此通常不需要回退规则。若需回到旧 `production` 策略，必须先将现有 `rules` **重命名备份**，再显式部署随包旧规则：

```powershell
node "$pkg\source\deploy-production-rules.mjs" --source "$pkg\legacy-production-rules" --isolated-data-dir $data --policy production
```

4. Beta 2 新增的授权库、动态角色回执和官方 Fork 恢复数据需要单独保留；Beta 1 不承诺读取这些新格式。不得把 Beta 2 故事目录覆盖到生产数据。

## 六、尚未验收

第三阶段须完成 formal 父线 18、formal 官方分支 12、pure 独立故事 10 个剧情回合，另记底层工具/标题/压缩/重试请求。完整步骤见 `validation/BETA2_ACCEPTANCE.zh-CN.md`。在这些验收完成前，本候选不能称为正式发行版或“40 轮已通过”。
