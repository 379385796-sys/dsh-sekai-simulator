# 1.0.0 → 1.0.1 差异记录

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
