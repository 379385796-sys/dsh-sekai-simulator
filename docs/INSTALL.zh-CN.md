# DSH Sekai Simulator 1.0.1 安装 / 升级 / 卸载说明

> 包名：`@local/dsh-sekai-simulator`　版本：`1.0.1`
> 验证宿主：DeepSeek Harness Desktop `0.2.2-rc.5`（兼容声明 `0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5`）
> 平台：Windows 10/11（本版仅在 Windows + DSH Desktop 0.2.2-rc.5 上实测）

1.0.1 只修复安装与集成方式，业务代码与 1.0.0 完全一致（`source/` 目录逐字节未改动）。

---

## 一、安装前准备

1. 安装并启动 DeepSeek Harness Desktop（0.2.2-rc.5）。
2. 本插件是**组合包（bundle）**，通过 DSH 插件管理器安装，不需要手工编辑 profile 配置，也不需要在插件目录里 `pnpm install`。
3. 插件**不需要构建**：客户端 `client.js` 已是预构建产物，GitHub 安装时不会运行 build/prepare 脚本，因此**不需要** pnpm 的 `allowBuilds` 构建授权。

---

## 二、方式 A：从 GitHub 仓库直接安装

### 2.1 Desktop 图形界面

1. 打开 DSH Desktop → 设置 → 插件（插件管理器）。
2. 在安装输入框中填入仓库地址：

   ```
   https://github.com/379385796-sys/dsh-sekai-simulator
   ```

3. 确认安装。管理器会识别仓库根目录的 `package.json`（`dsh.bundle.patch`）并完成安装、挂载与启用。

> 说明：安装修复位于分支 `fix/dsh-installable-bundle`。若该分支尚未合并到 `main`，请先合并（或从该分支的 tarball 安装，见方式 B）。合并后 `main` 根目录即包含可安装的 `package.json`。

### 2.2 命令行（等价方式）

```powershell
# 任意 profile 名称，例如 seka
dsh plugin --profile seka add github:379385796-sys/dsh-sekai-simulator
```

或使用 HTTPS 形式：

```powershell
dsh plugin --profile seka add "https://github.com/379385796-sys/dsh-sekai-simulator"
```

- git 安装记录的是**安装时的提交**；更新时需要固定到新的完整 40 位提交（DSH 对 git 来源的更新要求固定提交）。
- 仓库没有 `prepare` 构建脚本，安装过程只做 clone + 链接，不触发构建授权。

---

## 三、方式 B：本地 `.tgz` 安装包

发行包位于仓库 `release/`：

```
release/local-dsh-sekai-simulator-1.0.1.tgz
release/SHA256SUMS.txt
release/release-lock-1.0.1.json
```

### 3.1 Desktop 图形界面

插件管理器 → 选择「从本地文件安装」→ 选中 `local-dsh-sekai-simulator-1.0.1.tgz` → 确认。

### 3.2 命令行

```powershell
dsh plugin --profile seka add "E:\path\to\local-dsh-sekai-simulator-1.0.1.tgz"
```

安装前可校验哈希：

```powershell
Get-FileHash .\local-dsh-sekai-simulator-1.0.1.tgz -Algorithm SHA256
# 应为 3f53b7960e09ca50e1ae6475b82436ffc37c24578648daaf67a20772a880fba9
```

---

## 四、首次启用

1. **切换 preset**：新建或打开会话时，在 agent preset 中选择 **`DSH Sekai Simulator`**（id `roleplay-lab`）。
   普通 `standard` 会话不会加载推演规则、角色卡与故事工作台。
2. **部署生产规则**（首次必须做一次）。插件不会自动写入规则；未部署时 `/x-rp-lab/status` 显示 `rulePack.id = "missing"`，正式/纯角色模式不可用。
   - 先确认 DSH 已退出，然后检查数据目录：

     ```powershell
     # 默认数据目录（DSH_HOME 默认为 C:\Users\<你>\.dsh）
     $data = Join-Path $env:USERPROFILE ".dsh\roleplay-lab"
     Test-Path (Join-Path $data "rules")
     ```

   - 若 `rules` 目录**为空**（首次启动插件后自动创建），先删除该空目录；若目录里已有规则文件，**不要删除**，直接跳过下一步。
   - 从安装后的插件包中部署规则（包内自带 `production-rules/`）：

     ```powershell
     # 安装位置示例：<DSH_HOME>\profiles\<profile>\node_modules\@local\dsh-sekai-simulator
     $pkg = "<DSH_HOME>\profiles\seka\node_modules\@local\dsh-sekai-simulator"
     node "$pkg\source\deploy-production-rules.mjs" --source "$pkg\production-rules" --isolated-data-dir $data
     ```

     输出 `{"status":"deployed",...}` 即成功；重复执行会得到 `unchanged`。
3. 启动 DSH，打开会话，切换到 `DSH Sekai Simulator` preset，应出现故事世界工作台。
4. 自检（可选，仅本机）：

   ```powershell
   curl.exe http://127.0.0.1:3080/x-rp-lab/status
   ```

   正常应返回 `ok:true`、`presetId:"roleplay-lab"`、`rulePack.id:"author-production-2026-11-03"`、`issue:null`。

---

## 五、数据位置与备份

- 故事、状态、场景、账本、角色卡与绑定都在：

  ```
  %USERPROFILE%\.dsh\roleplay-lab\
  ├─ rules\          # 生产规则（由 deploy 工具写入）
  ├─ cards\          # 角色卡
  ├─ stories\        # 每个故事一个目录（story.json / state.md / scene.json / ledger.jsonl / snapshots …）
  ├─ bindings.json   # 原生会话绑定
  └─ lifecycle.json  # 生命周期记录
  ```

- 升级或卸载**不会删除**该目录；备份只需复制整个 `roleplay-lab` 目录。
- 请勿手工编辑 `rules/` 下任何文件：生产模式会按 SHA-256 校验，改动会导致请求被拒绝（`E_RULE_INTEGRITY`）。

---

## 六、升级

- **tgz 方式**：直接用新版本 tgz 重新安装覆盖；profile 依赖记录会更新，数据目录保持不变。
- **GitHub 方式**：把依赖固定到新提交后执行更新（DSH 要求 40 位完整提交哈希）。
- 升级后重新确认 `/x-rp-lab/status` 的 `rulePack.id` 与 `issue` 字段。

## 七、卸载

- Desktop 插件管理器中选择该插件 → 移除/卸载；或：

  ```powershell
  dsh plugin --profile seka remove @local/dsh-sekai-simulator
  ```

- 卸载会从 profile 的 `dependencies` 与 `dsh.profile.bundles` 中移除插件，`roleplay-lab` preset 随之消失。
- 数据目录 `%USERPROFILE%\.dsh\roleplay-lab` **保留**；确认不再需要后手动删除即可。

---

## 八、故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 安装时报「这个包没有声明组合包，不能作为插件管理」 | 仓库根目录缺少声明 `dsh.bundle` 的 `package.json`（1.0.0 即如此） | 使用 1.0.1（根目录已含 manifest） |
| 安装被拒绝，提示 `engines.dsh` 不兼容 | 宿主版本不在 `0.2.2-rc.1 / rc.3 / rc.5` 范围 | 升级/降级到受支持宿主，或等待插件适配 |
| `dsh: pnpm was not found` | CLI 找不到 pnpm | 使用 Desktop 安装，或把 pnpm 放到 PATH |
| 安装后没有工作台 | 会话仍使用 `standard` preset | 切换到 `DSH Sekai Simulator` preset |
| `/x-rp-lab/status` 返回 404 | 插件未加载（被禁用/未安装） | 检查插件管理器状态并重启 |
| 推演请求返回 422 `E_RULE_INTEGRITY` | 规则文件被改动或未部署 | 重新部署生产规则，不要手改 `rules/` |
| `rulePack.id = "missing"` | 未部署生产规则 | 按「四、首次启用」第 2 步部署 |
| 端口/地址访问被拒 | 插件 HTTP 只接受本机回环访问 | 不要通过局域网地址访问 |

---

## 九、安全说明

- 插件只通过 `127.0.0.1` 回环提供 `/x-rp-lab` 接口，非回环请求一律 403。
- 发行包不包含任何密钥、私人故事或开发机绝对路径。
- 生产规则完整性：`ruleIntegrity: production` 由 patch 固定；规则文件哈希与 `production-rules/manifest.json` 绑定，篡改会在模型请求边界被拒绝（`synthetic-test` 仅用于隔离测试环境，不在本发行中启用）。
