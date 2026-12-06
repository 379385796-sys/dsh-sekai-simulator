# 1.0.0 → 1.0.1 / Beta 1 差异记录

## 0. 1.0.1 Beta 1 — Simulation Core Update

本节是当前候选；后文保留旧 1.0.1 安装修复记录。

### 推演内核

- 修复作者查询派生世界/记忆视图的上下文帧缓存失效：有效视图变化才退休旧帧，相同有效结果继续复用。revision 不保存作者原文。
- formal 默认公共规则新增“同一节点的跨轮处理”候选，保留首次/新增重大刺激截回、沉默/拒绝/暂缓、真回球即停与不可逆边界。
- 新 `production-beta1` 与旧 `production` 并存；旧配置/旧规则仍可加载，部署器不覆盖不同版本，支持显式回退。发行包携带 `legacy-production-rules/`；新版默认配置识别完整旧官方包后沿用旧策略，损坏或未知包仍拒绝。
- Inspector 与 `abTurn` 补齐 standing/world，检查/实验与生产同源。

### 明确不做

- 不实现 pending_beat、动态人物意图状态机或自动人物心理事实。
- 不改 DSH 请求构建、历史 Reasoning、压缩阈值、Memory/Billion Context，不做 UI/UX/Beta 2。
- 不用字数证明质量，不宣称跨人物或长期衰减已经解决。

### 兼容与验证

- DSH 0.2.2-rc.5 实测；rc.1/rc.3 仅声明。
- 最终回归：703 项，686 通过，17 个缺历史夹具失败；相对基线新增 9 项均通过。缺件和安装实测结果见最终工程报告。
- 真实模型长期使用与跨人物稳定性未验证；DSH 独立 100 轮验收准备见 `validation/README.md`。
- 世界/记忆 revision 缺陷在公开 1.0.0 提交 `4ec3f30` 已存在：世界只记录源文件版本/哈希，记忆没有 revision；后续三次安装修复未改业务源码。更早逐提交来源无法由现有 Git 历史拆分。

---

## 1. 根因

DSH 判定一个仓库/包能否作为插件安装，只看**包根目录**的 `package.json` 是否声明 `dsh.bundle`：

- 1.0.0 的清单在 `source/package.json`，仓库根目录只有备份资料、`source/`、`production-rules/`、`docs/`、`verify.ps1` 和旧 tgz；
- 从 `https://github.com/379385796-sys/dsh-sekai-simulator` 安装时，pnpm 把**仓库根目录**当作包，根目录没有 `package.json` → DSH 报「这个包没有声明组合包，不能作为插件管理」；
- 旧 tgz 虽然内部结构正确（`package/source/...` + `package/package.json`），但它不是仓库入口，且其中 `source/package.json` 的 peer 依赖缺少运行时代码实际 import 的 `@deepseek-ai/dsh-home-paths`。

结论：问题不在业务代码，而在「包根 manifest 缺失 + 依赖声明不完整」。

## 2. 修复方案

采用「根目录薄 manifest + `source/` 原样作为载荷」的包装方案：

- 根 `package.json` 是唯一包身份（`@local/dsh-sekai-simulator@1.0.1`），`main`/`exports` 指向 `source/*`，`dsh.bundle.patch` 指向 `source/cordis.patch.yml`；
- `source/` 一个字节都不改，因此：
  - 1.0.0 的 `source.sha256` 与 `verify.ps1` 仍可复验旧基线；
  - 只有一份代码，不会出现「根目录副本与 source 漂移」；
  - 业务逻辑、规则、UI 完全不变。

## 3. 新增文件

| 文件 | 作用 |
| --- | --- |
| `package.json`（根） | DSH bundle manifest：`main`/`exports`/`dsh.bundle`/`dsh.client`/`engines.dsh`/peerDependencies/`files` |
| `scripts/check-package.mjs` | 包结构与运行时依赖自动检查（可带 `--tarball` 检查发行包内容） |
| `scripts/build-release.ps1` | Windows 发行构建：pack → 结构检查 → SHA-256 → `release-lock` |
| `docs/INSTALL.zh-CN.md` | 中文安装 / 升级 / 卸载 / 排障 |
| `docs/TEST-REPORT-1.0.1.md` | 1.0.1 测试报告（含未验证项） |
| `docs/CHANGES-1.0.1.md` | 本文件 |
| `release/local-dsh-sekai-simulator-1.0.1.tgz` | 新发行包（729,635 字节） |
| `release/SHA256SUMS.txt` | 发行包 SHA-256 |
| `release/release-lock-1.0.1.json` | 1.0.1 独立完整性记录（不改 1.0.0 的 `release-lock.json`） |

## 4. 关键字段说明

```json
"dsh": {
  "bundle": { "patch": "./source/cordis.patch.yml" },
  "client": { "platform": "web", "inject": [ …10 项… ] }
},
"engines": { "dsh": "0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5", "node": ">=24.9.0" },
"peerDependencies": {
  "@deepseek-ai/cordis": "4.1.0",
  "@deepseek-ai/dsh-llm": "0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5",
  "@deepseek-ai/dsh-home-paths": "0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5"
}
```

- `engines.dsh`：DSH 的版本准入只看它（存在时独占判定），范围沿用原包已验证的 rc.1/rc.3/rc.5；
- `dsh-home-paths`：`source/index.js:19` 实际 import，1.0.0 漏声明，1.0.1 补上（peer 全部 optional，由宿主运行时解析，不重复安装核心包）；
- `files`：白名单只打包运行所需文件，排除 `source/test/` 与开发机产物；`pnpm pack` 结果无 `node_modules`、无绝对路径、无密钥；
- `client.js` 保持预构建，GitHub 安装不触发 build/prepare，用户无需 pnpm `allowBuilds` 授权。

## 5. 未改动（逐字节保持）

- `source/**`（全部服务端/客户端代码、`cordis.patch.yml`、角色卡、规则样例、UI 资源、README、测试）；
- `production-rules/**`（作者规则原文与 manifest，SHA-256 仍为 `b13f5b1b…`）；
- `release-lock.json`、`source.sha256`、`verify.ps1`、根目录旧 `local-dsh-sekai-simulator-1.0.0.tgz`；
- `docs/` 下原有三份文档。

## 6. 兼容性与影响

- 宿主：DSH Desktop 0.2.2-rc.5 实测通过；rc.1/rc.3 仅声明未实测。
- preset id 仍为 `roleplay-lab`，数据目录仍为 `$DSH_HOME/roleplay-lab`，故事文件格式未变 → 无数据迁移。
- 1.0.0 无法安装，不存在原地升级路径；1.0.1 为第一个可安装版本。
- 规则完整性：`ruleIntegrity: production` 与规则字节均未改动，篡改仍会在模型请求边界被拒绝。
