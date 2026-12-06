# SEKAI Simulator 1.0.1 Beta 1：安装、升级、回退与排障

> 包名：`@local/dsh-sekai-simulator`
> 发行类型：Pre-release
> 实测宿主：DeepSeek Harness Desktop `0.2.2-rc.5`
> 实测平台：Windows 10/11
> 兼容声明：`0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5`；rc.1/rc.3 未实测。

## 一、固定下载入口

从以下固定 Release 下载，不使用开发机路径、历史研究档案或旧补丁：

**https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1-beta.1**

需要三个附件：

- `local-dsh-sekai-simulator-1.0.1-beta.1.tgz`
- `SHA256SUMS.txt`
- `release-lock-1.0.1-beta.1.json`

本版是推演内核更新：修复派生上下文帧失效、提供可回退的跨轮规则候选，并加入 State 来源提示与诊断修复。它不是 Stable Release。

## 二、运行依赖

1. 安装并启动 DeepSeek Harness Desktop `0.2.2-rc.5`。
2. 本插件是组合包（bundle），通过 DSH 插件管理器安装；不需要在插件目录手工 `pnpm install`。
3. 客户端 `client.js` 已预构建；安装不需要执行项目构建，也不需要 `allowBuilds`。
4. 模型 Provider 与凭据由用户另行配置，不随发行包提供。
5. Billion Context 和 Memory 是可选的独立插件，不随本包捆绑；需要时从各自授权来源安装。

## 三、校验安装包

在下载目录执行：

```powershell
$expected = (Get-Content .\SHA256SUMS.txt).Split()[0].Trim()
$actual = (Get-FileHash .\local-dsh-sekai-simulator-1.0.1-beta.1.tgz -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 mismatch" }
```

也可对照 `release-lock-1.0.1-beta.1.json` 的 `tarballBytes` 与 `tarballSha256`。验收值为：

```text
780313 bytes
2750416ab0122e976320abd9734321eadcb87bdf4ed6cddee8991cb22530e176
```

不要使用旧 1.0.0/1.0.1 包的哈希。

## 四、安装

### 4.1 Desktop 图形界面

1. 打开 DSH Desktop → 设置 → 插件。
2. 选择“从本地文件安装”。
3. 选中已校验的 `local-dsh-sekai-simulator-1.0.1-beta.1.tgz` 并确认。
4. 新建或打开会话，将 agent preset 切换为 **DSH Sekai Simulator**（`roleplay-lab`）。普通 `standard` 会话不会加载故事工作台。

### 4.2 命令行

在 `dsh` 命令已可用时执行：

```powershell
dsh plugin --profile seka add ".\local-dsh-sekai-simulator-1.0.1-beta.1.tgz"
```

`seka` 可替换为目标隔离 profile 名称。若 CLI 找不到 pnpm，优先使用 Desktop 安装，或安装/配置 pnpm 后重试；不要修改生产 profile 来绕过错误。

### 4.3 从固定源码 Commit 安装（维护者）

源码基线为 Release Tag `v1.0.1-beta.1` 对应的 Commit。需要审计或开发时克隆该 Tag；普通用户优先使用 Release 附件，不必从历史开发分支拼接文件。

## 五、首次部署规则

插件不会自动覆盖或写入用户规则。首次安装需要部署一次公共生产规则。

1. 正常退出 DSH，避免部署与运行时同时写入。
2. 确认数据目录。默认 `DSH_HOME` 为 `%USERPROFILE%\.dsh`；自定义宿主使用其独立 `DSH_HOME`：

   ```powershell
   $data = Join-Path $env:USERPROFILE ".dsh\roleplay-lab"
   Test-Path (Join-Path $data "rules")
   ```

   若设置了自定义 `DSH_HOME`，把 `$data` 改为 `Join-Path $env:DSH_HOME "roleplay-lab"`。
3. 若 `rules` 目录是首次启动自动创建的**空目录**，先将它重命名为备份；若已有任何规则文件，不要删除或覆盖。
4. 从已安装插件包部署：

   ```powershell
   $pkg = "<DSH_HOME>\profiles\seka\node_modules\@local\dsh-sekai-simulator"
   node "$pkg\source\deploy-production-rules.mjs" `
     --source "$pkg\production-rules" `
     --isolated-data-dir $data
   ```

   首次成功输出 `status:"deployed"`，相同版本重复执行为 `unchanged`。部署器拒绝覆盖不同版本。

5. 重新启动 DSH。

## 六、安装后状态检查

在本机 DSH Web 服务已运行时检查：

```powershell
curl.exe http://127.0.0.1:3080/x-rp-lab/status
```

若宿主使用其他端口，以宿主显示的本机地址为准，不要把带 token 的 URL 公开分享。

正常结果应包括：

- `ok:true`
- `presetId:"roleplay-lab"`
- `rulePack.issue:null`
- 新安装：`rulePack.id:"author-production-beta1-2026-12-06"`，`effectiveProfile:"production-beta1"`
- 保留完整旧官方规则的升级安装：`rulePack.id:"author-production-2026-11-03"`，`effectiveProfile:"production"`，同样合法。

## 七、数据与备份

故事、状态、场景、账本、角色卡和绑定保存在 `<DSH_HOME>\roleplay-lab\`：

```text
rules\          # 经完整性校验的生产规则
cards\          # 角色卡
stories\        # story.json / state.md / scene.json / ledger.jsonl 等
bindings.json   # 原生会话绑定
lifecycle.json  # 生命周期记录
```

升级、禁用或卸载不会自动删除该目录。操作前复制整个 `roleplay-lab` 目录备份。不要手工修改 `rules\` 内容；篡改会触发 `E_RULE_INTEGRITY` 并阻止请求。

## 八、升级与旧规则回退

- 新 bundle 默认配置为 `production-beta1`，但不会覆盖已有 `rules`。
- 显式 `ruleIntegrity: production` 的旧配置继续有效。
- 旧版默认配置升级后，完整且逐字节匹配的旧官方包会自动沿用 `production`；损坏、篡改或未知包仍拒绝。
- `status.rulePack.profile` 是配置值，`effectiveProfile` 是实际校验策略。
- 候选跨轮条款只影响 formal，不影响 pure。

回退前必须退出 DSH、备份整个 `roleplay-lab`，并将当前 `rules` **重命名**为带日期的备份目录，不要直接删除。然后执行：

```powershell
$pkg = "<DSH_HOME>\profiles\seka\node_modules\@local\dsh-sekai-simulator"
$data = "<DSH_HOME>\roleplay-lab"
node "$pkg\source\deploy-production-rules.mjs" `
  --source "$pkg\legacy-production-rules" `
  --isolated-data-dir $data `
  --policy production
```

`legacy-production-rules/` 实体同时随 tgz 和公开 Git 提供，不依赖开发工作区的 Git 忽略文件。

## 九、常见错误

| 现象 | 原因 | 处理 |
|---|---|---|
| “这个包没有声明组合包” | 使用了旧 1.0.0 包或错误源码快照 | 改用本页固定 Release 附件 |
| `engines.dsh` 不兼容 | 宿主不在声明范围 | 使用实测的 0.2.2-rc.5；其他版本不要视为已支持 |
| `dsh: pnpm was not found` | CLI 找不到 pnpm | 使用 Desktop 安装，或正确配置 pnpm 后重试 |
| 没有故事工作台 | 会话仍为 `standard` | 切换为 `DSH Sekai Simulator` preset |
| `/x-rp-lab/status` 404 | 插件未加载或被禁用 | 检查插件状态并重启 DSH |
| `rulePack.id = "missing"` | 尚未部署规则 | 按第五节部署 |
| 422 `E_RULE_INTEGRITY` | 规则缺失、被篡改或模式不匹配 | 不手改规则；备份后按对应策略重新部署 |
| 回退部署提示不同版本 | 当前 `rules` 仍存在 | 先备份并重命名，不允许覆盖 |
| 非回环地址访问被拒 | HTTP 接口仅服务本机 | 使用 `127.0.0.1`，不要暴露到局域网 |

## 十、验收范围与已知限制

- 原候选完成单故事 100 轮真实连续验收；最终加固候选另完成 14 次真实模型请求的专项验收，**不是最终包重新完成 100 轮**。
- 自动化测试：706 项，693 通过，13 项因历史外部夹具缺失无法原样运行。
- State 仍需作者维护；系统只提供来源和老化提示，不自动改写事实。
- 等长度地点名称可能被保守判为歧义而不激活世界资料。
- Billion Context 显式工程折叠有 I2 `carrier-drift` 警告；本次未见消息丢失或恢复断裂，自然自动压缩仍未覆盖。
- Memory 已验证词法召回和 scope 隔离；向量模式未覆盖。
- 长时间多次老化、真实长程 Fork/Resume、其他 DSH 版本、非 Windows 和生产高占用未充分验证。
- 无旧版同步 100 轮对照；长程人物质量改善不能外推到所有人物、模型和题材。

## 十一、安全与卸载

- `/x-rp-lab` 仅接受本机回环请求。
- 不公开 API Key、Token、Cookie、带认证参数的 URL、私人角色卡/故事/Session 或原始请求响应。
- 卸载可使用 DSH 插件管理器，或：

  ```powershell
  dsh plugin --profile seka remove @local/dsh-sekai-simulator
  ```

- 卸载保留 `roleplay-lab` 数据；确认不再需要后由用户自行处理备份和数据。
