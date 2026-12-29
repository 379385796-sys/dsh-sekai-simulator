# DSH Sekai Simulator v1.0 开始旅程修订报告

## 开局与资料

「开始旅程」是唯一创建入口。「我的故事」「已归档」及故事世界的管理分区继续提供旧故事管理。正式推演默认选中，纯粹推演可切换。城市和时间均可留空，时间未填时故事没有确定的日期。直接填写和同类外部文件同时存在时，可以在原处选择采用哪一方。

剧情列约占三分之二。右栏按角色汇总角色卡与身体卡的读取状态，名称匹配且无歧义时自动关联。路径、哈希、类型调整及重新读取放在「资料详情」。同名、无法分类或归属不明确的文件可手动处理。解除引用保留外部原件。交互沿用 UI3 的颜色、图标和布局语言，窄窗改为单列，减少动态效果时关闭入场动画。

支持 UTF-8 TXT、Markdown、符合现有解析规则的角色 JSON，以及有效的世界／时间 JSON 对象。可选择多文件、拖入文件或显式授权目录，再按文件名或授权路径查找。当前未验证宿主存在可供本插件调用的全局 Library 读取接口。PNG、未授权路径和未找到的文件会明确提示。

新开局固定每份已采用资料的原文、类型、归属与 SHA-256，另校验整份故事级快照。修改原文件不会改写历史开局。旧故事仍从原有角色资料解析，旧文件与数据目录保留。新开局没有 SEKAI 自有角色卡导入或库存界面。

## 原生首轮

按钮先验证工作区、保存开局并创建或复用持久绑定。随后打开原生 Composer，通过宿主 Session 的 prompt 接口，用一个稳定请求 ID 提交一条真实用户消息。消息保留「前置剧情」「开局接续」标签和两段原文。首轮规则只说明两段内容的用途和作者动作边界，故事背景原文不会在同一轮重复装配。后续回合仍可从持久背景恢复。生产规则、N4、证据一致性与账本仍通过原有发送链验证。

在正式模式中，隔离 Stub 实测同时读取角色卡、身体卡、城市和年代资料。首个准备响应丢失后复用同一故事及 Session，并且只发送一次正文请求、记一笔首轮。纯粹模式实测只有前置剧情及模糊时间时也能在原生 Composer 生成。两种模式均验证首轮之后正常聊天，后续各产生一次正文请求和一笔账本。宿主另外生成一次会话标题，与正文和入账分开。Stub 验证了实际交给模型的接续位置和作者动作约束，真实模型的遵循质量未在本次测试范围内。

Stub 持续返回 HTTP 503 后，宿主按原有规则自动重试并最终报错。回到故事工作台点击「继续／重试开局」，使用宿主已标记为可续跑的失败记录恢复，同一故事、Session 和作者消息保留。成功恢复后只产生一笔首轮入账，之后正常聊天又产生一笔。永久性的无效请求错误由宿主标为不可续跑，本轮未改写该机制。

## 证据

| 原生组合 | 证据 |
| --- | --- |
| Claude Style 关闭，普通桌面，1280 × 820 | [开始旅程](dsh-sekai-simulator-v1.0-quick-start/evidence/journey-native-1280.png) · [原生 Composer](dsh-sekai-simulator-v1.0-quick-start/evidence/composer-native-1280.png) |
| Claude Style 关闭，宽屏 1920 × 1080 | [开始旅程](dsh-sekai-simulator-v1.0-quick-start/evidence/journey-native-1920.png) |
| Claude Style 开启，深色窄窗 800 × 680 | [开始旅程](dsh-sekai-simulator-v1.0-quick-start/evidence/journey-claude-800.png) · [原生 Composer](dsh-sekai-simulator-v1.0-quick-start/evidence/composer-claude-800.png) |

Claude Style 开／关各测浅色、深色及全部三个尺寸，共 12 组。1280 × 820 和 1920 × 1080 双列，800 × 680 单列，均无横向溢出。六帧采样中编辑器尺寸稳定，模式往返保留输入和选区，输入节点持续存在，减少动态效果正常生效。原生测试通过实际指针启动，操作系统文件选择器，并验证多文件拖放、同名歧义、授权范围、差异确认和解除引用。两种模式首轮和续聊均无前端异常。

补充截图包括 [Claude Style 浅色](dsh-sekai-simulator-v1.0-quick-start/evidence/journey-claude-light-1920.png)、[Claude Style 深色](dsh-sekai-simulator-v1.0-quick-start/evidence/journey-claude-dark-1920.png) 及 [宿主原生深色](dsh-sekai-simulator-v1.0-quick-start/evidence/journey-plain-dark-1920.png)。

定向套件 43 项全通过，覆盖首发、原生导航、N4 身份和请求归属、坏规则拒发、启动重检、归档与恢复、永久删除边界和分支拒绝。另跑 25 项旧规则完整性用例，21 项通过，4 项在当前候选及安装前基线均以相同原因失败。其中 3 项缺少当前字段守卫要求的原生会话凭证，1 项缺少历史 probe。规则缺失和坏哈希的发送拦截通过。

## 构建与安装

包名为 @local/dsh-sekai-simulator，版本为 1.0.0。候选源码清单 SHA-256 为 84ec505fa26d140540c25ac78284d6f3df98397d8adf1a6f0b7c21b95bc6398e。候选安装包 SHA-256 为 56c0c8fab94f996cdf0c429ece80fa74ec70168850990650b41a2039aed7badc。宿主 EXE、ASAR 和生产规则哈希见候选目录的 release-lock.json。

**正式安装和冷启动通过。** 安装目标为 %USERPROFILE%\.dsh\profiles\desktop。通过宿主插件管理器替换同版本构建并启用，唯一 SEKAI 依赖指向本地包 dsh-sekai-simulator-1.0.0-journey-56c0c8fa.tgz。插件及 roleplay-lab 在管理器显示运行中。冷启动后验证了「开启旅程」「开始旅程」「我的故事」「已归档」入口及既有故事列表。正式环境未发送测试消息。


核对通过了 6 个安装关键文件、51 个既有会话文件、1 个既有 Workspace，以及 22 个逐字节相同的故事、角色及规则文件。两份 Cordis 配置字节相同，其他插件依赖声明相同。实际安装版本为 Prompt Inject 0.1.8、Billion Context 0.1.216、Claude Style 0.21.5、Mnemon 0.5.48。


本轮清理了 13 个隔离测试和临时打包目录、16,641 个文件，E: 可用空间实测增加 9.25 GiB。最终源码、安装包、原生截图和复测脚本保留。
