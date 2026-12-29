# 1.0.1 测试报告（Windows / DSH Desktop 0.2.2-rc.5）

测试时间：2026-12-01　测试人：自动化 Agent（本机实测）
被测对象：`@local/dsh-sekai-simulator@1.0.1`
发行包：`release/local-dsh-sekai-simulator-1.0.1.tgz`（729,635 字节，SHA-256 `3f53b7960e09ca50e1ae6475b82436ffc37c24578648daaf67a20772a880fba9`）

## 0. 测试环境

| 项目 | 值 |
| --- | --- |
| 操作系统 | Windows（本机） |
| 宿主 | DeepSeek Harness Desktop 0.2.2-rc.5（CLI `--version` 实测） |
| Node | v24.21.0 |
| pnpm | 11.28.5 |
| 隔离方式 | 独立 `DSH_HOME`（`_test/home*`）+ 独立 profile + 独立 `dataDir`，不触碰真实桌面 Profile |

> 真实桌面 Profile（`C:\Users\37938\.dsh\profiles\desktop`）全程只读参考，未修改。

## 1. 第一组：包结构测试 —— 通过

脚本：`node scripts/check-package.mjs --tarball <tgz>`（无第三方依赖，可重复执行）

| 检查项 | 结果 |
| --- | --- |
| 根 `package.json` 可解析，name/version 正确 | 通过 |
| `dsh.bundle.patch` 指向 `./source/cordis.patch.yml` | 通过 |
| patch 两条 insert 行（`roleplay-lab`、`preset-roleplay-lab`）可解析 | 通过 |
| `@local/dsh-sekai-simulator` 与 `/agent` 经 exports 解析到真实文件 | 通过 |
| `dsh.client` 声明 web + 10 个 inject；`client.js` 为预构建 client module | 通过 |
| `engines.dsh` 存在；cordis / dsh-llm / dsh-home-paths peer 声明 | 通过 |
| 7 个 exports/main 目标全部存在；icon 与 locale 存在 | 通过 |
| 扫描 42 个服务端模块、119 条 import，全部可解析 | 通过 |
| `production-rules/manifest.json` 可解析，sha256 `b13f5b1b…` | 通过 |
| tarball 关键文件齐全，无 `node_modules`、无 `source/test` | 通过 |

补充：`pnpm pack` 后包内无 `node_modules`（zod 作为 `dependencies` 由安装方安装），运行时不依赖开发机路径。

## 2. 第二组：DSH 安装测试 —— 通过

| 场景 | 方法 | 结果 |
| --- | --- | --- |
| 本地目录安装 | `dsh plugin --profile seka add <repo>` → `link:` 依赖 | 成功，exit 0 |
| 本地 tgz 安装 | `dsh plugin --profile tgzseka add <tgz>` → `file:` 依赖 | 成功，exit 0，zod 一并安装 |
| git spec 安装 | `dsh plugin --profile gitseka add "git+file:///…/repo.git#<40 位提交>"` | 成功，exit 0（与 `github:` 走同一 pnpm git 通道） |
| bundle 层 | `--dump-config` | 出现 `# == @local/dsh-sekai-simulator` 层，两条 insert 行与 preset 配置完整 |
| 宿主加载 | 启动 `dsh --profile <p>` | 无插件错误；`GET /x-rp-lab/status` 200 |
| preset 注册 | 同上 | `presetId:"roleplay-lab"`；dump-config 可见 `preset-roleplay-lab` |
| 客户端 bundle | 启动页 HTML | 出现 `plugins/??@local/dsh-sekai-simulator/client.js&rev=…`；combo 返回 200（267,760 字节，与 `source/client.js` 一致） |
| 管理器可见 | profile manifest / bundles 列表 | `dsh.profile.bundles` 追加该包；依赖记录正确 |
| 禁用 | profile patch `disabled: true` → 重启 | `/x-rp-lab/status` 404；启动页无 combo；其余功能正常 |
| 重新启用 | patch 还原 → 重启 | status 200；combo 恢复；原有故事仍可读取 |
| 卸载 | `dsh plugin remove` | profile `dependencies` 与 `bundles` 均移除；dump-config 无该层；重启后 404 |
| 数据保留 | 卸载后检查 dataDir | `stories/`、`cards/`、`rules/`、绑定文件全部保留 |

## 3. 第三组：功能回归 —— 通过（HTTP 集成层）

以下均针对隔离 profile 中**已安装的插件**执行（非源码目录启动）：

| 功能 | 结果 | 证据 |
| --- | --- | --- |
| 打开故事世界（工作台资源） | 通过 | 启动页含 client combo；`/x-rp-lab/status` 返回 cards/stories |
| 创建新故事 | 通过 | `POST /stories` → `story-…`，formal/pure 均可 |
| 角色卡载入 | 通过 | status `cards:[{id:"orin",…}]`；创建时 `cardIds` 生效 |
| 两种模式切换 | 通过 | `PUT /mode` formal↔pure 均 200；非法模式 400 |
| 规则完整性校验（production） | 通过 | status `rulePack.id=author-production-2026-11-03`、`issue:null`、`profile:production` |
| 规则篡改检测 | 通过 | 隔离副本改 1 字节后 `modeIssues.formal.file-hash-mismatch`；`ruleRefusal`/`requireValidRules` 返回/抛出 `E_RULE_INTEGRITY`（请求边界拒绝；故事 CRUD 本身不阻断，符合设计） |
| 原生会话创建与绑定 | 通过 | `POST /stories/:id/session` → `session-…`；sidebar 返回同一 storyId |
| 状态保存 | 通过 | `PUT /state` → stateVersion 递增，`state.md` + 快照写入 |
| 场景保存 | 通过 | `PUT /scene`（time/location/light/sound/present）→ `scene.json`，sceneVersion 递增 |
| 事实账本写入/读取 | 通过 | `GET /facts` 返回 `authorityAudit / ledger / knowledge / memory`；turn 接口按设计返回 410（由宿主轮次自动入账） |
| 会话恢复 / 重启持久化 | 通过 | 重启后 `GET /stories/:id` 200，story.json/state.md/scene.json/knowledge.json 与快照均在 |
| 归档 / 恢复 | 通过 | archive → 列表可见、GET 410；unarchive → 200，状态保留 |
| 普通 Agent 不受影响 | 通过（配置级） | dump-config 中 `preset-standard` 无 `rp-lab-session`；推演规则只进入 `preset-roleplay-lab` |

## 4. 未验证项（如实标注）

| 项目 | 原因 |
| --- | --- |
| 真实模型推演一轮 + 流式正文端到端 | 本机无可用 API Key（`OPENCODE_GO_API_KEY` / `DEEPSEEK_API_KEY` 均不存在，`.env` 读取被安全策略拦截）；且无法自动化浏览器内发送。相关边界逻辑由源码单测覆盖，但**未做真实模型集成测试** |
| 浏览器 UI 实际点击流程 | 仅验证 HTML 注入、client bundle 可加载、HTTP API 全链路；未做人工/自动化点击 |
| 真实 GitHub 托管安装 | 本会话无 GitHub 写权限，无法把修复推送到远端；已用同一 pnpm git 通道（`git+file://…`）验证 git spec 安装、更新记录与卸载 |
| 从 1.0.0 原地升级 | 1.0.0 从未可安装（根目录无 manifest），不存在可升级的旧安装 |
| DSH 0.2.2-rc.1 / rc.3 | 仅在 rc.5 实测；rc.1/rc.3 沿用原包 peer 声明，未实测 |
| 非 Windows 平台 | 仅 Windows 实测 |
| 依赖 `../../probes` 的 5 个单测 | 备份仓库不含 `probes/` 目录，无法原样运行 |

## 5. 结论

- 安装、启用、preset 注册、客户端工作台、禁用/启用、卸载、数据保留均实测通过。
- 业务功能在 HTTP 集成层回归通过；规则完整性在 production 模式下有效，篡改可检测并在请求边界拒绝。
- 唯一实质性缺口是「真实模型 + 浏览器交互」的端到端推演，需在具备 API Key 的桌面环境中补测。
