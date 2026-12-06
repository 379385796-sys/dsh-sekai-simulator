# SEKAI Simulator 1.0.1 Beta 2 第二阶段工程实现报告

日期：2026-12-07  
基线：公开 `v1.0.1-beta.1`，Commit `167511b41717dfae978fc64d3c20e53281065674`  
工程：`J:\Agent工作区\sekai-simulator-1.0.1-beta2`  
分支：`feat/beta2-ux-lifecycle`  
状态：**本地工程候选；未发布；第三阶段真实模型 40 轮验收尚未执行。**

## 1. 交付边界

本阶段依据 Beta 1 工程中的 `REPORT_SEKAI_BETA2_UX_AND_LIFECYCLE_PLAN.md` 实施 UX 与生命周期功能，不改推演总则原文，不引入动态意图状态机，不自动卸载离场人物核心卡，不遍历或后台模拟所有人物。

全程未调用付费模型，未修改生产 Profile/规则/故事，未删除真实数据，未进入 DSH 0.2.3，未 Push、Tag 或 Release。公开正式版仍为 Beta 1。

## 2. 已实现功能

### 规则首启恢复

- 开局前提供规则 readiness、缺失文件与部署入口。
- 仅允许不存在或为空的规则目录；非空目录、符号链接和未知内容拒绝覆盖。
- 部署后重载并验证 formal/pure，失败不能留下可继续的半开局。

### 单界面图文开局

- 一个页面同时提供背景历史、开场、资料读取要求、城市/时间/原作时间点、特殊世界、formal 可选身份与视角、底部综合 Prompt。
- 支持仅分区、仅综合 Prompt、二者并用；保存 schema 2 原文、分区、附件、哈希与顺序。
- 图片使用原生 `{type:'image',mediaType,data}` 内容块，经原生 Session 提交；支持预览、排序、移除、Placeholder 与 reduced-motion。
- 特殊世界补充持续进入世界上下文。

### 授权资料与人物自主性

- 持久授权目录、递归索引、角色卡/身体卡关联、版本哈希、撤销授权、路径穿越与链接防护。
- `sekai_material_search` / `sekai_material_read` 注册在 `roleplay-lab` session 工具作用域，工具结果同回合回到模型。
- 回执记录 turn/step、上一助手消息见证、来源与哈希，进入独立 `materialContext` 派生帧；有效资料变化才更新 revision。
- 读取只代表外部参考，不等于人物出场、关系成立或作者确认事实。新核心角色需要显式采纳，写入独立 `dynamic-cards.json`，不改开局快照。
- 已入故事核心卡持续可用；不因离场、本轮未提及或无未完成承诺而卸载。

### formal / pure 与会话身份

- formal 的作者控制角色与主视角明确分离。
- pure 不默认第一卡为视角，公共连续历史由第三人称叙述者使用；秘密与受限事实继续 fail-closed。
- 原生 `rename()` 增加 `[SEKAI·formal/pure]` 标识；身份与权限不依赖标题。

### 官方历史分支

- 通过 seeded 子会话、继承事件数、精确前缀和唯一父故事发现候选。
- `atSeq` 只定位宿主历史，不直接当账本序号；使用切点前最后助手 `messageSeq` 映射到账本见证。
- State/Scene 使用对应生成前快照；缺失时进入 confirmation-required，不拿父故事最新状态代替。
- 账本前缀重新归属子 storyId，同时保留父会话证据；候选、动态资料回执与动态角色按切点过滤。
- 认知从切点账本重建；恢复完成后才写绑定和官方认领记录，重试幂等，父子独立演进。

### 归档与删除

- 保留归档/恢复和“仅删 SEKAI 资料”。
- 新增两阶段彻底删除：能力探测→创建任务→逐项执行/核验→失败重试，已完成资源不重复执行。
- 只使用公开能力：`workspaceRegistry.deleteSession`、Memory 会话 scope 枚举/forget/flush，以及可选 Billion `deleteSession/listSessionIds`。
- 任一必要能力缺失时 `blocked-capabilities`，在破坏前停止；不直接改外部插件数据库或文件。

## 3. 验证结果

最终使用 DSH 自带 Node 24 执行全部 `source/test/*.test.mjs`：

- **729 项，721 通过，8 失败。**
- 原修改前基线为 706 项、693 通过、13 失败。
- 最终 8 项失败均为既有历史外部夹具缺失，**没有本轮新增产品断言失败**。缺件仍为 `probes/lib/bound.mjs`、`corpus/cases.json`、`corpus/natural-cases.json`、`fixture/m8c-story-beats.json`，未伪造。
- 新增覆盖：规则部署与保护、综合 Prompt/图片、pure 无视角、资料授权/读取/显式采纳、官方 Fork 切点与父最新状态隔离、删除能力阻断/失败重试/合成范围保护。
- 另复核了背景持续维护、并发作者写入和 A→B→A 迟到回复隔离；修正了旧测试对过时源码行的插桩依赖，没有为测试全绿改变产品契约。
- 包结构与运行时依赖检查通过；tarball 共 107 项，不含 node_modules 或测试目录。

无模型 rc5 的此前隔离检查已覆盖规则、pure 开局、授权检索、显式加入和原生会话身份。真实视觉 Provider、真实官方 UI 点击/发现/恢复和完整长程故事质量仍未证明。

## 4. 候选包

目录：`release-beta2/`

- 文件：`local-dsh-sekai-simulator-1.0.1-beta.2.tgz`
- 大小：**796,893 字节**
- SHA-256：`f85aaf7415f95e216a8d73812b426f363cdf18efb958bf804fc61ec5408fb4a4`
- 公共规则 manifest：`9b61f05e106d4904aeea012cdc4a7d503884834833b6dea7437a263ad98092c2`

`SHA256SUMS.txt` 与 `release-lock-1.0.1-beta.2.json` 同目录保存。此包取代本目录早期不完整构建，不应引用旧哈希。

## 5. 已知限制与后续

1. **真实彻底删除未在当前宿主完整证明。** archive-manager 1.4.1 有公开会话删除；Memory 归档 scope 公开枚举/删除不确定时阻断；所查 Billion Context 0.1.218 未暴露稳定 Cordis 删除服务，默认任务将安全阻断。只通过了合成 adapters 的实际删除/核验，不能声称真实外部痕迹已清除。
2. 真实视觉模型是否理解图片、真实官方 UI 全流程、宿主重启后的长程 Fork/Resume，必须第三阶段实测。
3. 历史快照可能缺失，不能保证所有旧故事无确认恢复。
4. Beta 1 的 State 维护、等长地点歧义、自然压缩、其他 DSH 版本/平台限制继续存在。

第三阶段按 `validation/BETA2_ACCEPTANCE.zh-CN.md` 执行 formal 父线 18＋formal 官方分支 12＋pure 独立故事 10 个作者驱动剧情回合，底层工具/标题/压缩/重试另计。验收通过前，本候选不得称为正式发行版或“40 轮已通过”。
