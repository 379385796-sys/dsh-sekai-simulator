<p align="center">
  <a href="CHANGELOG.md"><img src="assets/badges/version.svg" alt="version v1.1.1" width="146"></a>
  <a href="#安装与升级"><img src="assets/badges/host.svg" alt="verified host DSH Desktop 0.4.0-rc.1 / Windows" width="232"></a>
  <a href="LICENSE"><img src="assets/badges/license.svg" alt="license MIT" width="112"></a>
  <a href="#一种不同的故事体验"><img src="assets/badges/engine.svg" alt="Character–World Unified Simulation" width="212"></a>
</p>

**快速导航：** [正式下载与安装](#安装与升级) · [快速开始](#快速开始) · [核心功能](#核心功能) · [工作原理](#工作原理) · [Formal 与 Pure 模式](#formal-与-pure-模式) · [人物与资料](#人物与资料) · [长期故事与生命周期](#长期故事与生命周期) · [Billion Context 与插件协作](#billion-context-与插件协作) · [FAQ 与已知限制](#faq-与已知限制) · [版本更新与相关项目](#版本更新与相关项目) · [CHANGELOG](CHANGELOG.md) · [安装指南](docs/INSTALL.zh-CN.md)

---

# SEKAI Simulator

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/brand/sekai-hero-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/sekai-hero-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/brand/sekai-hero-mobile-light.svg">
    <img src="assets/brand/sekai-hero-light.svg" alt="SEKAI Simulator 品牌概念图：人物自主星点、世界因果平面、历史证据轨迹与未闭合的可能性" width="100%">
  </picture>
</p>

### 让人物成为自己，让故事拥有无限可能。

**AI-powered Fanfiction, Roleplay & Story Simulation Engine**

面向 DeepSeek Harness 的二次创作、Roleplay 与长期人物—世界统一推演引擎。

人物按照自己的性格、认知与经历作出选择；世界依据已经确立的环境、规则与事件自然演化。两者在同一因果链上相互影响，而不是彼此割裂的文本背景。

在这里，故事不一定需要预先写好的剧本，人物也不必按照作者期待的方向行动。

你可以创造一个世界，走进一部熟悉的作品，遇见自己喜欢的人物，或者仅仅作为观察者，见证一段从未发生过的故事。

<table>
<tr>
<td>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icons/quote-author-dark.svg">
    <img src="assets/icons/quote-author-light.svg" alt="" width="30">
  </picture> <strong>你可以决定故事如何开始，却不必决定故事如何结束。</strong>
</td>
</tr>
</table>

> [!NOTE]
> **v1.1.1 — DSH 0.4.0-rc.1 兼容维护（正式发行）：** 基于 v1.1.0 正式源码适配 DeepSeek Harness Desktop 0.4.0-rc.1；只更新宿主声明与受影响的原生接口，产品功能、推演规则、数据格式与故事数据不变。发行资产见 [GitHub Release v1.1.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.1) 与本仓库 `release/` 目录；[GitHub Release v1.1.0](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.0) 与更早版本的 Tag、Release、资产保持冻结。改动、验证范围与已知边界见 [CHANGELOG.md](CHANGELOG.md) v1.1.1 节。

---

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/divider-dark.svg">
    <img src="assets/brand/divider-light.svg" alt="" width="100%">
  </picture>
</p>

## SEKAI 为什么诞生？

SEKAI 诞生于对动画二次创作的热爱，以及对人物与故事更多可能性的探索。

在传统二次创作中，创作者往往面临三个难以解决的问题。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/diagrams/three-problems-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/three-problems-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/diagrams/three-problems-mobile-light.svg">
    <img src="assets/diagrams/three-problems-light.svg" alt="传统二次创作面临的三个问题：人物行为的不确定性、创作者的主观倾向、复杂信息的处理局限" width="100%">
  </picture>
</p>

### 01 · 人物行为的不确定性

即使对原作足够熟悉，当一个人物置身于从未经历过的情境时，创作者也很难确定她究竟会如何思考、如何行动，又会作出怎样的选择。

符合剧情需要的行为，不一定符合人物自身的性格。

### 02 · 创作者的主观倾向

对人物的喜爱，是二次创作的重要动力，却也可能在无形中影响人物的行为与故事的走向。

当创作者希望一个人物理解自己、接受自己，甚至回应自己的感情时，又该如何区分人物自身可能作出的选择，与创作者希望她作出的选择？

### 03 · 复杂信息的处理局限

一个人物可能拥有数十乃至上百段原作经历，以及复杂的性格、习惯、人际关系、价值观和人生目标。

随着故事不断发展，新的经历、情感变化与人物关系也在持续积累。

仅凭创作者自身的记忆与思考，很难在每一次创作中充分考虑这些相互关联的信息。

这些问题并不只存在于动画二创，也广泛存在于角色扮演、原创小说与长期沉浸式叙事之中。

SEKAI 因此尝试提供一种不同的创作方式：

由创作者设定世界、引入事件、决定自己的行动；由 AI 综合原作资料、人物性格、独立认知、历史经历与当前处境，推演人物的反应与故事的发展。

创作者不必预先决定所有人的行为，也不必为每一个事件安排结局。

人物可以拥有自己的立场，关系可以在互动中逐渐形成，故事可以走向创作者未曾预料的方向。

<table>
<tr>
<td>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icons/quote-char-dark.svg">
    <img src="assets/icons/quote-char-light.svg" alt="" width="30">
  </picture> <strong>从编写故事，到探索故事。</strong>
</td>
</tr>
</table>

这便是 SEKAI Simulator 诞生的初衷。

---

## 一种不同的故事体验

### 人物不只是为了回应你而存在

SEKAI 尝试让每个人物拥有相对独立的性格、认知、情感、关系、立场与行动动机。

她们可以认同你，也可以反对你；可以理解你，也可以误解你；可以逐渐与你建立亲密关系，也可以选择不同的人生方向。

人物的独立性并不意味着刻意拒绝用户，而是让每一次接受、拒绝、犹豫和改变，都尽可能拥有符合人物自身的理由。

她们也可以彼此交流、建立关系、产生分歧，并追求与你无关的目标。

故事中的每个人物，都不只是主角身边的陪衬。

### 世界也有自己的因果

v1.1.0 将世界模拟纳入核心推演，而不是把它当作一段可随意改写的背景描述。

天气、地点、设施、传闻与突发事件会依据故事中已经成立的条件自然发展：环境变化会限制人物能做什么、看见什么；人物的行动也会改变世界，并在之后的回合中留下后果。世界不会为了制造戏剧性而无条件降下灾祸，也不会在需要细节时退回空白背景。

对于尚未确立的信息，世界可以依据题材、既有环境与因果约束进行合理补全；已经被作者或故事确认的事实则保持连续。世界的未知不等于人物已知，传闻也不自动成为真相：人物仍只能依据自己的观察、经历与交流形成认知。

在统一因果链中，人物动机、世界状态与历史证据共同决定下一步推演。Formal 与 Pure 都使用这套世界核心；Scene Seed、世界规则与相关历史叙事证据为场景提供连续约束，但不替代作者设定权，也不会改写人物内心或代替人物行动。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/diagrams/causality-loop-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/causality-loop-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/diagrams/causality-loop-mobile-light.svg">
    <img src="assets/diagrams/causality-loop-light.svg" alt="人物—世界统一推演因果环：作者输入、人物自主推演、世界自然演化与历史证据账本在同一因果链上相互影响" width="100%">
  </picture>
</p>

### 你不必提前写好剧本

在 SEKAI 中，你可以只输入一句话：

> 今天早上，电视里突然播出了一条令人意外的新闻。

或者：

> 放学后，她收到了一封来自很久没有联系的朋友的信。

你不必继续指定每个人物应该说什么、做什么，也不必立即决定事件的结局。

SEKAI 会尝试根据当前世界设定、人物认知、彼此关系与历史经历，推演事件可能引发的反应和后续发展。

一个简单的意外，可能改变人物的计划。

一次无意间的谈话，可能影响未来的关系。

一个看似微不足道的决定，也可能在很久以后产生新的意义。

故事可以在持续的互动与推演中逐渐形成。

### 过去发生的事情，不应该轻易消失

人物之间的信任不是凭空产生的。

一次争吵、一个承诺、一段共同经历、一件没有说出口的心事，都可能成为未来人物行为的依据。

SEKAI 通过独立的故事记忆、历史证据、人物状态与上下文管理机制，尝试让这些经历在长期推演中持续发挥作用。

人物可以成长，也可以改变。

但这种改变应当来自她们所经历的故事，而不是因为 AI 忘记了她们原本是谁。

### 每个人都有自己的认知边界

作者知道的事情，不代表人物也知道。

一个人物的秘密，不应该自动成为所有人的共同记忆。

传闻不等于事实，误解不等于真相，主观判断也不等于客观世界。

SEKAI 尝试区分不同人物掌握的信息，让人物根据自己的经历、观察、交流和理解作出判断。

因此，同一件事情可能在不同人物眼中拥有完全不同的意义。

而这种差异，本身就是故事的一部分。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/diagrams/cognition-boundary-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/cognition-boundary-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/diagrams/cognition-boundary-mobile-light.svg">
    <img src="assets/diagrams/cognition-boundary-light.svg" alt="认知边界示意图：确认账本经可见性过滤后形成各人物不同的认知，传闻与秘密不等于客观事实" width="100%">
  </picture>
</p>

---

## SEKAI 适合谁？

### 动画、漫画、游戏与小说的二创作者

如果你曾经想过：

- 如果原作中的某个事件没有发生，故事会怎样发展？
- 如果两个原本没有交集的人物相遇，他们会如何相处？
- 如果我进入了原作世界，人物会如何看待我？
- 如果故事在原作结局之后继续，人物会走向怎样的人生？

你可以通过 SEKAI 探索这些可能性，而不必提前为所有问题写好答案。

### Roleplay 与沉浸式叙事爱好者

如果你希望角色扮演不止于一问一答，希望人物能够保持自己的性格、记住过去的经历，并在长期互动中形成自然的关系变化，SEKAI 提供了另一种选择。

你可以体验日常生活、校园、恋爱、冒险、奇幻、悬疑等不同题材，也可以构建属于自己的多人故事。

你可以主动推动剧情，也可以享受平静的日常。

不必每一次互动都产生戏剧冲突，也不必每一段关系都走向预设的结局。

有时，一起度过一个普通的下午，本身就是故事。

### 原创小说与世界观创作者

你可以将自己的原创人物、世界观与背景资料交给 SEKAI，在正式写作之前进行人物和剧情推演。

观察人物在不同情境下的选择，探索人物之间可能产生的关系，发现自己没有预料到的剧情方向。

SEKAI 不必取代你的写作。

它也可以成为你探索故事可能性的创作工具。

### 喜欢观察故事自然发展的人

你甚至不必亲自扮演任何人物。

作为创作者或观察者，你可以提供初始条件，引入事件，观察不同人物如何理解、交流、选择与行动。

故事既可以由你主动引导，也可以在推演过程中逐渐发现。

---

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/divider-dark.svg">
    <img src="assets/brand/divider-light.svg" alt="" width="100%">
  </picture>
</p>

## 核心能力

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/diagrams/capability-map-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/capability-map-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/diagrams/capability-map-mobile-light.svg">
    <img src="assets/diagrams/capability-map-light.svg" alt="SEKAI 四层能力结构：人物层、世界层、记忆与证据层、宿主与协作层" width="100%">
  </picture>
</p>

| 能力 | 说明 |
|---|---|
| 独立人物推演 | 综合人物性格、经历、情感、关系与当前处境推演行为 |
| 多人物互动 | 支持不同人物之间的交流、关系发展与独立行动 |
| 动态人物系统 | 支持人物登场、离场、回归及资料更新 |
| 长期故事记忆 | 通过故事账本、历史证据与记忆检索维持叙事连续性 |
| 人物认知管理 | 区分人物所知、未知、信念、误解与客观事实 |
| 世界事实管理 | 记录已经发生的事件与故事中确立的事实 |
| 世界独立性与自然发展 | 世界依据既定规则、环境与事件独立演化；缺失的未知信息在因果约束内合理补全，不为证明世界存在而强行制造事件 |
| 人物—世界统一推演 | 人物行动受世界状态与本人认知约束，世界变化也回应人物行动；人物动机与世界因果在同一链路协作，而非互不相干的叠层 |
| 世界连续性与历史证据 | Scene Seed、世界规则与相关历史叙事证据按需进入上下文；历史证据保留来源与时序，并受人物视角、秘密范围与缓存失效治理 |
| 开放式资料支持 | 支持人物卡、原作资料、世界观文档、图片及工作区文件 |
| Formal / Pure 双模式 | 为不同创作习惯提供两种推演模式；创建故事前选择，创建后不可变并只读展示 |
| Billion Context 协同 | 支持长期上下文管理与压缩环境下的故事连续性 |
| 原生会话体验 | 融入 DeepSeek Harness 的输入、附件、会话、分支与归档体系 |
| 推演环境治理 | 减少可识别的无关插件上下文与工具对故事的干扰 |

---

## 关于长期故事

SEKAI 的设计目标不仅是生成一段精彩的剧情，也包括让一个故事能够持续发展。

随着推演不断进行，人物会积累新的经历，关系会发生变化，故事世界也会拥有越来越丰富的历史。

SEKAI 负责管理故事自身的事实、人物状态、认知与记忆，并支持与 Billion Context 协同处理不断增长的模型上下文。

我们希望，即使经过漫长的故事旅程，过去发生的事情依然能够对现在产生意义。

长期推演不意味着无限上下文或绝对不会遗忘，而是通过专门的机制，尽可能减少长篇故事中的连续性损失。

---

## 开启属于你的故事

你不需要掌握复杂的指令，也不必在开始之前准备好全部资料。

一句简单的开场、一张人物图片、一份人物设定、一段背景故事，都可以成为推演的起点。

你可以作为创作者构建故事，作为参与者走进故事，也可以作为观察者见证故事。

SEKAI 不试图定义唯一正确的创作方式。

你始终拥有创作的决定权，同时也可以选择将一部分未知留给推演。

---

## 我们相信

AI 无法保证完全还原一个虚构人物，也不能证明某一种推演结果就是人物唯一正确的选择。

但我们可以尝试减少迎合、尊重人物的原有性格、保留故事的历史，并让人物的行为尽可能建立在合理的依据之上。

我们希望创造的，不只是一个能够生成故事的 AI 插件。

而是一个能够让创作者探索人物、经历故事、发现未知可能性的推演环境。

<table>
<tr>
<td>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icons/quote-mem-dark.svg">
    <img src="assets/icons/quote-mem-light.svg" alt="" width="30">
  </picture> <strong>因为故事最令人着迷的地方，有时并不是实现我们预想的结局，而是发现那些我们从未预想过的可能。</strong>
</td>
</tr>
</table>

<table>
<tr>
<td>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icons/quote-world-dark.svg">
    <img src="assets/icons/quote-world-light.svg" alt="" width="30">
  </picture> <strong>SEKAI Simulator — Every character has a story. Every choice opens a possibility.</strong>
</td>
</tr>
</table>

---

## 使用场景

下面从具体使用方式补充几类常见场景：

- **二次创作者**：想基于动画、漫画、游戏或小说世界继续写故事，又不希望人物只按预设剧本行动的人。
- **角色扮演玩家**：希望以某个角色的身份进入故事，同时让其他人物保有独立认知、秘密与选择空间的人。
- **原创故事作者**：想先建立人物、世界与规则，再让故事在推演中逐步显现，而不是一次性写完全部大纲的人。
- **观察式推演与群像爱好者**：不固定主角，更愿意作为旁观者看多个人物如何相遇、误解、合作或分离的人。
- **长期叙事实验者**：希望故事在多个回合、原生会话分支与上下文压缩之后仍保留事实、记忆与人物连续性的人。

SEKAI Simulator 不绑定某一部作品、某一位作者或某一种题材。安装包不包含任何私人故事、角色卡原稿或真实用户数据；公开截图中的故事、人物与资料均为合成测试数据。

## 产品截图

以下截图来自 **v1.0.1 系列同源界面在隔离的 DeepSeek Harness Desktop 0.2.2-rc.5 / Windows 宿主中的真实运行**，使用合成测试故事与人物；v1.0.2 移除了故事信息中的自动记忆整理用户开关，其余布局保持一致；界面会随宿主主题与窗口尺寸变化。

### 开始新故事：首次规则部署提示

首次使用需先部署公共规则。未部署或无法确认规则时，界面会明确提示缺失内容并提供“确认部署公共规则”，输入区在部署前保持阻断；不会出现没有提示的静默阻塞。

![开始新故事：规则部署提示与部署按钮](docs/screenshots/01-new-story-rules.png)

### 故事设定：Formal / Pure 与五个结构化分区

在原生新会话中选择 `DSH Sekai Simulator` 后，点击“故事设定”即可在**创建故事前**选择 Formal 或 Pure，并填写背景历史、开场、时间与地点、世界补充、人物与资料；也可以只写其中几项，或直接使用原生输入框开始。故事一旦创建，运行模式即锁定，界面只读展示当前模式，不再提供切换入口；这与初始故事设定是否仍可编辑是两件独立的事。

![故事设定：创建前选择 Formal / Pure 与五个分区](docs/screenshots/02-story-setup.png)

### 结构化开局：保存设定并开始推演

五区内容可以单独作为首条结构化开局，也可以与原生首条消息联合装配。点击“开始推演”后，由同一装配链路生成开局，不伪造作者消息。

![故事设定：开始推演按钮](docs/screenshots/03-start-story.png)

### 正式推演：原生会话与故事信息并存

输入、模型、附件、历史与分支仍由原生会话承担；SEKAI 在会话中加入故事标记、故事侧栏与设定入口。左侧列表保留故事的会话位置，叙事以中文正文呈现。

![正式推演：原生会话、故事侧栏与故事标记](docs/screenshots/04-formal-opening.png)

### 低频数据维护

日常故事管理由宿主原生会话完成；设置页“故事世界 → 打开数据维护”仅用于低频清理明确选择的 SEKAI 自身数据，不删除原生会话、外部记忆或原始资料。

![故事数据维护：选择要清理的故事](docs/screenshots/05-story-data-maintenance.png)

## 核心功能

### 规则与 Formal / Pure 双模式

- **解决什么问题**：通用聊天模型缺少故事世界的事实边界、人物视角与作者控制权；作者需要的是按世界规则推演，而不是让模型自由编造。
- **当前如何工作**：生产规则包 `author-production-r3-2026-12-15@2026-12-15.r3` 以 `formal` 与 `pure` 两套编译运行时规则提供叙事与事实约束；两套规则各自生效，Formal 规则不扩展到 Pure，两模式共用同一套事实账本、人物认知、记忆、资料与上下文治理机制。规则部署前校验完整性；缺失、损坏、未知或非空的自定义目录不会被静默覆盖。
- **用户如何使用**：首次打开故事设定时按提示确认部署；在**创建故事前**于故事设定中选择 Formal 或 Pure。故事创建后运行模式不可修改，已创建故事在 dock、故事信息与“编辑故事设定”中仅只读展示当前模式；Fork、归档、恢复、重启与升级继承原运行模式，不存在把既有故事从一种模式转换为另一种模式的入口或机制。运行模式锁定与初始故事设定锁定相互独立：尚未开始推演的已创建故事，其五个设定分区、人物资料等原本允许编辑的内容仍可正常编辑。正式规则不随包携带测试人物卡，全新安装不会自动出现测试用人物卡。

### 人物独立推演与多人互动

- **解决什么问题**：人物不应只是作者台词的复读器或作者意志的传声筒。
- **当前如何工作**：每个人物拥有完整角色卡、运行时小卡、独立状态与认知边界；人物会基于自己知道、相信或误解的内容作出反应。多人场景中，人物各自的认知、关系与目标分别进入装配，模型可以在一个回合里处理多个人物的行动与交流。
- **用户如何使用**：在“人物与资料”中用自然语言说明主要人物、当前关系、在场人物与各自掌握的信息；在推演中让不同人物分别发言、行动或保持沉默。人物是否行动、如何行动仍由推演决定，系统不会强制 NPC 主动推进剧情。

### 人物卡、运行小卡与动态驻留

- **解决什么问题**：长篇故事里若每回合都塞入所有人物完整卡，会迅速挤占上下文；若简单丢弃，又会让离场人物失去连续性。
- **当前如何工作**：完整卡保存人物身份、经历与稳定特质；运行小卡承载当前回合实际需要进入模型上下文的精简信息；人物可按在场、离场、长期缺席与回归等状态动态驻留。离场人物的目标可以投影为长期变化线索，但不会凭空变成当前场景中的行动。系统不会自动卸载离场人物的核心卡。
- **用户如何使用**：需要引入新人物、补充身体卡或更新人物关联资料时，直接在“人物与资料”中提出；需要让人物暂时离场或回归时，用自然语言交代情节。作品资料与人物卡仍作为作者资产保留。

### 人物状态、关系、目标、认知与通信

- **解决什么问题**：人物需要随时间变化，而不是停留在静态人设；人物之间也需要保留“各自知道什么、误以为什么、对谁说了什么”的差异。
- **当前如何工作**：人物完整卡、运行小卡、动态驻留、认知边界、关系、情绪与目标进入实际推演装配；`character_consider` 由模型按需调用，用于前台人物自主考量。客观事实、人物认知与人物之间的通信保持区分；人物之间的信息传递不会自动变成所有人的共同知识；秘密和角色受限信息继续按可见性过滤。人物是否采取主动行为由推演决定，不通过 `pending_beat` 或动态意图状态机强制触发。

- <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icons/marker-boundary-dark.svg">
    <img src="assets/icons/marker-boundary-light.svg" alt="机制边界" width="20">
  </picture> **当前机制边界**：动态人物状态档案的自动写入、目标/计划/承诺的持久更新、通信渠道与逐人接收回执、后台状态维护、后台 Worker 及后台人物自主行动/剧情推进尚未接入正常产品运行链路（后台自主行动与剧情尚未实现）；当前版本不通过开关或空壳入口把它们表述为已运行。实际运行的是前台推演装配、`character_consider`、静态目标/立场、认知与证据隔离及自动语义整理。

- **用户如何使用**：在设定中说明人物之间的关系、各自动机与初始认知；在推演中用对话、旁白或行动描写推动关系变化。修改人物状态请通过故事内事件或明确补充说明，不要把“希望发生的变化”直接当作已经发生的事实。

### 事实账本、证据与叙事边界

- **解决什么问题**：模型生成的句子不等于故事世界中已经发生的事实；若把旁白、猜测、传闻或摘要直接写进事实，故事会“越推越乱”。
- **当前如何工作**：故事以账本记录作者确认的事实及其候选、撤回、修正与证据关系；人物认知、信念、传闻、秘密与旁白分别处理。模型输出先作为候选与叙事记录，经证据与作者确认流程后才进入确认事实；账本与历史证据损坏时失败关闭（fail-closed），不会当作空故事继续推演。账本、索引与派生知识各有权威层级：派生知识不会反过来成为更高等级的客观事实。
- **用户如何使用**：通过明确的作者发言、情节描写或补充说明提供事实依据；对尚未确定的传闻与猜测，可以让人物讨论、怀疑或误信，但不要期待它们自动成为确认事实。

### Memory 与语义整理

- **解决什么问题**：长期故事需要记住人物经历过什么、听说过什么，并防止已撤回或错误的信息继续影响推理。
- **当前如何工作**：Memory 以来源化记忆记录经历、对话与听到的信息；召回按当前场景、人物可见性与预算进行筛选与去重，长正文中的中间事实尽量以证据方式呈现。`heard`（听说）与 `confirmed`（确认）保持区分，撤回后相应记忆失效；语义审计批次有日志与校验，覆盖到的序号必须经过校验；派生知识可重建、可失效。自动语义记忆整理属于 SEKAI 基础后台机制，**默认静默运行**：安装宿主并配置好模型后，无需用户开启或逐故事设置；低频调度器按批次规则（默认每 5 轮、5–7 轮批次年龄约 180 秒、或空闲约 120 秒后结算；每批最多一次模型调用；全局并发 1；失败退避与重试）整理已落账的对白；模型输出只能作为候选，经逐字引文与场景证据校验后才进入可失效的派生知识，不会写入事实账本，也不会驱动人物行动。v1.0.2 移除了面向用户的“自动记忆整理”开关与相应设置接口/环境变量入口；历史故事中 `semantic.enabled=false` 等旧关闭记录不再阻止运行，且不批量迁移或改写旧数据。内部调度配置仅用于自动化测试与故障保护，不是用户开关。
- **用户如何使用**：无需配置或操作。自动整理会使用你在宿主中配置的 Provider 与模型，并可能产生额外的后台模型调用与费用；其输出仅作为可失效派生知识，不改变账本事实、人物绑定或运行模式；证据不完整时不会产生派生知识。若需控制上下文体积，可配合 Billion Context；当前版本不提供逐故事关闭自动整理的用户入口。

### 资料库：读取、采用与版本

- **解决什么问题**：原作者角色卡、身体卡、设定集与工作区文档是创作依据，但不能被随意当作当前剧情中已经发生的事实，也不能在反复读取中丢失版本与来源。
- **当前如何工作**：资料库支持授权目录、受限检索与读取、自然语言读取要求；读取结果以版本回执与来源记录。人物身份与版本唯一时，会保存核心参考资料并持续装配；读取角色卡时会实际取得关联身体卡与补充正文，身体卡按版本进入装配。重复采用、派生帧 revision 与快照一致性分别处理；资料索引损坏时保留原始数据并失败关闭，不用错误索引覆盖原始文件。
- **用户如何使用**：在“人物与资料”中直接描述人物、角色卡、身体卡、原作资料与读取要求，也可写明工作区内的文件路径。读取不等于人物已经出场，也不等于作者确认了事实；若资料身份、版本或权限有歧义，系统会要求明确指定或由作者确认。工作区权限不代表自动采用全部本地文件；当前不提供“把本地文件拖入后自动转为路径引用”的桥接，需要手工写出路径。

### 上下文生命周期与长故事

- **解决什么问题**：故事越长，上下文越容易膨胀；但简单截断又会丢失开场世界信息、当前状态与人物连续性。
- **当前如何工作**：故事上下文以活动帧与 revision 管理，支持复用、退休与在压缩后重新装配；预算与保护策略优先保留当前世界、状态、人物认知与必要历史。压缩后重新装配时会补回开局世界信息，避免“压缩一次就忘了世界观”；被退休的帧不等于外部存储中的全部历史残留都已删除。Billion Context 的摘要只是会话历史层的压缩结果，不会被当作故事事实。
- **用户如何使用**：在长故事中继续使用原生会话与正常推演；上下文增长明显时可配合 Billion Context。无需手工维护综合 Prompt 或故事工作台。

### 图文输入

- **解决什么问题**：作者常需要参考角色外观、场景氛围或原作画面；图片不能被看似发送、实际丢失。
- **当前如何工作**：存在两条不同的图片路径。**宿主原生附件**由原生输入框的拖拽、粘贴或选择按钮管理，随该条原生消息保存并属于宿主附件；**五区结构化图片**在“故事设定”中直接拖入对应分区的输入区域，保留预览缩略图、图片说明、移除与分区归属，由“开始推演”随故事设定发送。当前故事设定不再显示常驻“添加图片”按钮。若已保存结构化图片而作者直接发送原生消息，界面会阻止发送并明确提示：点击“开始推演”发送已保存设定，或移除设定中的图片后再直接发送；旧版宿主下不实现结构化图片与原生文本的复杂附件桥接，以免静默丢图。
- **用户如何使用**：需要在某条消息中附带图片时，直接用原生输入框拖拽、粘贴或选择；希望图片随开局设定一起保存时，把图片拖入对应分区并在“开始推演”前检查预览与说明。当前原生图片内容块需要具备视觉能力的模型与 Provider；真实视觉理解取决于所选模型，图片回合验证的是主要视觉特征识别，不等于像素级还原。

### 原生会话、Fork、归档、恢复、Rewind 与删除

- **解决什么问题**：故事管理不应变成另一套与宿主割裂的会话系统；分支、归档和删除也必须与宿主的生命周期一致。
- **当前如何工作**：日常故事管理完全走 DSH 原生会话（新建、切换、原生 Fork、归档、恢复、Rewind）。故事标题从作者开局原文的第一句可读子句派生，通过宿主公开的 `sessionTitle.rename` 以 `user` 来源固定，并随宿主手动重命名同步；已固定的标题不被宿主自动 `fallback` 或 Provider 标题覆盖。原生 Fork 由宿主发起，SEKAI 依据精确前缀与助手消息序号见证定位历史 State/Scene 切点，恢复完成后绑定新会话；未认领的 Fork 子会话会在会话内显示未认领提示，认领前发送被可见阻止。归档与恢复由原生会话操作触发，故事数据与绑定保持一致。低频“清理 SEKAI 数据”在设置页“故事世界 → 打开数据维护”中执行，只清理 SEKAI 自身数据；“删除故事及原生对话”仅通过宿主公开的 `workspaceRegistry.deleteSession` 适配器逐项核验，不直接删除原生会话文件。
- **用户如何使用**：像使用普通 DSH 会话一样新建、切换、归档、恢复、分支和回退；原生 Fork 后在会话内按提示核对并认领。删除前先备份；详见下方“长期故事与生命周期”。

### 插件准入与多插件协作

- **解决什么问题**：故事会话中可能同时启用记忆、提示注入、上下文压缩或工具插件；外部注入的内容需要可解释地进入或退出本轮请求，而不能污染普通会话。
- **当前如何工作**：`<dataDir>/plugin-admission.json` 控制哪些第三方插件的消息与工具可以对 `roleplay-lab` 会话生效。默认白名单为 `billion-context`、`dsh-prompt-inject`；显式 `deny` 优先于 `allow`；空白名单 `allow: []` 会剔除全部可稳定归因的第三方包（包括 `dsh-mnemon` 与 `dsh-prompt-inject`）。`dsh-prompt-inject` 的已知段落 `user:prompt-inject` 会归属到该包，在 deny 或空白名单时被剔除。SEKAI 自身上下文帧（`roleplay-lab/context`、`roleplay-lab/context-retired`）始终放行；`@local/` 命名空间不会整体豁免，只有 SEKAI 自身确切包名例外；`kind: "plugin:<pkg>"` 按其中 `<pkg>` 判定。配置损坏时按最窄集合失败关闭并给出诊断。准入在 agent 钩子最外层处理，`next()` 返回后先过滤本轮注入消息再交给宿主落盘；工具注册变化时按该 Agent 可见的工具视图收窄，晚注册的非白名单工具不会留在请求里。普通非 SEKAI 会话（如标准会话）完全不进入准入、资料工具、开局与绑定路径，Mnemon 等插件的注入与工具保持原样。
- **用户如何使用**：默认配置即可使用；若确需允许某插件注入，在 `plugin-admission.json` 的 `allow` 中显式加入其稳定包名并自行评估内容。不要为了让 SEKAI 正常工作而全局关闭 Mnemon。无法按包名归因的全局 hook、全局 fetch 与模型流拦截不在本机制可拦截范围内，本插件不宣称进程级隔离。

### Billion Context 协作

- **解决什么问题**：长故事需要在不丢失当前状态、人物认知与关键历史的前提下压缩上下文。
- **当前如何工作**：Billion Context 是可选插件，不是 SEKAI 的必需依赖；已与 0.1.219 版本在隔离环境中验证上下文压缩与压缩后的续写连续性。SEKAI 不修改、不依赖 BC 内部实现；BC 的摘要作为压缩后的会话上下文使用，不自动升级为故事事实。摘要、召回与“被退休的帧”都不等于物理删除全部历史残留。
- **用户如何使用**：需要控制上下文体积时另行安装并配置 Billion Context；默认准入白名单已包含 `billion-context`。若使用 BC 时出现异常，先确认 BC 版本与自身配置，再查看 [CHANGELOG.md](CHANGELOG.md) 中 BC 相关边界与限制。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/divider-dark.svg">
    <img src="assets/brand/divider-light.svg" alt="" width="100%">
  </picture>
</p>

## 工作原理

一次推演不是“把人物设定和聊天记录一股脑交给模型”，而是一条从作者输入到故事记录的装配与治理链路：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/diagrams/pipeline-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/pipeline-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/diagrams/pipeline-mobile-light.svg">
    <img src="assets/diagrams/pipeline-light.svg" alt="一次推演的五阶段装配与治理链路：作者输入、规则与世界装配、模型推演、账本与证据治理、故事记录与下一轮" width="100%">
  </picture>
</p>

```text
作者输入（原生首条/续写/附件/五区设定/资料读取要求）
        │
        ▼
规则与世界观装配（Formal/Pure 规则、作者与视角、世界事实、时间与地点、
                  当前在场人物、资料、记忆、上下文与 BC 摘要）
        │
        ▼
模型推演（工具：资料检索/读取、工作区文件、人物考虑等；
          产生人物行动、认知、通信、叙事与候选事实）
        │
        ▼
账本与证据治理（候选事实/作者确认、撤回与修正、人物可见性、
                旁白与摘要泄漏防护、记忆与语义批次、账本与快照）
        │
        ▼
故事记录与下一轮（账本、场景/状态、绑定、标题与原生会话；
                  长故事按需压缩并重新装配）
```

需要区分以下几类内容，它们不是同一件事：

- **作者确认的事实**：进入确认账本，是故事世界的客观依据。
- **候选事实**：由推演提出、尚待证据与作者确认的命题，不等于已经发生。
- **人物认知、信念、传闻与秘密**：属于具体人物，受可见性边界约束，不等于客观事实。
- **资料引用**：来自角色卡、身体卡、原作资料或工作区文件的外部参考，读取不等于出场或确认。
- **模型叙事与摘要**：模型生成的正文、旁白、摘要或 BC 压缩结果，不是事实权威；摘要不会自动成为事实。
- **完整人物卡、运行小卡、Memory、上下文帧与 BC**：完整卡保存人物设定；运行小卡是当前回合进入模型上下文的精简人物信息；Memory 记录来源化的经历与听说；上下文帧管理故事如何被装配与压缩；BC 负责上下文压缩与召回。它们职责不同，不能互相替代。

<picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icons/marker-boundary-dark.svg">
    <img src="assets/icons/marker-boundary-light.svg" alt="机制边界" width="20">
  </picture> 每回合并非所有语义任务都会自动运行：自动语义整理作为基础后台机制默认静默运行，按低频批次触发（无需用户开启或逐故事设置；历史关闭记录不再阻止运行且不迁移旧数据；内部调度配置仅用于测试与故障保护，不是用户开关）；事实写入由证据与确认流程约束，而不是由“模型说了”决定。SEKAI 通过数据治理、装配与工具边界降低信息泄漏风险，但**不承诺模型内部的绝对信息隔离，也不承诺进程级隔离**。

## Formal 与 Pure 模式

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/diagrams/modes-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/modes-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/diagrams/modes-mobile-light.svg">
    <img src="assets/diagrams/modes-light.svg" alt="Formal 与 Pure 双模式对照：两种视角共用账本、认知、记忆与上下文治理，创建故事前选择、创建后不可变" width="100%">
  </picture>
</p>

| 维度 | Formal（正式推演） | Pure（纯净推演） |
| --- | --- | --- |
| 主视角 | 作者可承担角色与主视角，保留作者角色和作者控制权 | 无固定主视角，以第三人称公共连续历史推演 |
| 作者角色 | 作者可以是故事中的角色、叙述者或导演；作者角色、人物认知与客观事实各自独立 | 作者不是固定角色，更像设定提供者与观察者；作者仍可补充世界、事件与要求 |
| 叙事方式 | 适合二创、角色扮演与原创叙事，允许角色视角的对话、动作与心理描写 | 适合观察式推演与群像；叙述保持公共连续历史，不默认第一张角色卡作为主视角 |
| 用户输入 | 自然语言输入；可包含角色台词、行动、叙述、旁白、场景补充或元指令 | 自然语言输入；可描述事件、场景、人物行动、对话与补充设定 |
| 适用场景 | 想以某个角色身份进入故事，或想让作者意志与人物独立性同时存在 | 不想固定主角，想看多个人物在同一个世界里如何相遇、误解、合作或分离 |
| 机制边界 | 正式规则不扩展到 Pure；作者确认的事实、人物认知与叙事分别治理 | Pure 无固定视角不等于关闭事实治理、人物认知或资料边界；两模式共用同一套账本、记忆、资料与上下文机制 |

两个中性的开局示例（仅示范写法，不是内置剧本）：

- **Formal 示例**：你是原创乐队「周末信号」的吉他手林夏。傍晚排练结束后，旧音乐教室只剩你一个人；手机收到一条陌生短信：“今晚八点，天台，带上那盘没有名字的录音带。”
- **Pure 示例**：南方海边小镇雾屿，七月初的一个傍晚。旧音乐教室的排练刚散场，乐队成员们各自收拾乐器、关窗、讨论周末演出；谁也没有注意到，门口多了一封没有署名的信。

Formal 并不要求你每次输入都必须控制作者角色；具体行为以正式规则与当前故事状态为准。开局示例不需要写 JSON，也不需要套用固定模板。

**运行模式在创建故事时确定。** 仅允许在故事尚未创建（`story.json` 尚未写入）时选择 Formal / Pure；`story.json` 一旦创建，运行模式立即锁定，draft、bound-empty、started 均不可再修改。已创建故事的 dock 模式按钮、故事信息与“编辑故事设定”中的模式控件只读展示当前模式，不提供切换入口；服务层与 API 同样拒绝既有故事的跨模式写入，跨模式请求返回 HTTP 409 冲突且不产生快照或部分写入，相同模式的重复请求幂等返回。Fork（官方原生 Fork、历史快照继承、copyBranch 与旧 M3-A Fork）、归档、恢复、重启、规则升级与插件升级均继承原运行模式；不存在通过清除人物绑定、重建记忆或替换规则来转换既有故事模式的机制。初始故事设定锁定与运行模式锁定是两项独立约束：已创建但尚未开始推演的故事，其五个设定分区等原本允许编辑的内容仍可正常编辑。公开的 v1.0.1 正式包（971,591 字节，修正前构建）曾允许在运行中切换模式；v1.0.2 起废止该行为，模式不可变修正已纳入正式发行。当前 v1.1.0 在 Formal / Pure 之上扩展人物—世界统一推演，运行模式仍不可变；发行资产见 [GitHub Release v1.1.0](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.0)，v1.0.3、v1.0.2 与 v1.0.1 的 Tag、Release 与资产保持冻结；历史测试报告中的“模式切换”记录属于旧版本行为，不代表当前能力。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/divider-dark.svg">
    <img src="assets/brand/divider-light.svg" alt="" width="100%">
  </picture>
</p>

## 安装与升级

### 已验证环境与兼容范围

- **当前兼容宿主**：DeepSeek Harness Desktop **0.4.0-rc.1 / Windows**（`engines.dsh` 精确声明 `0.4.0-rc.1`）。v1.1.1 只面向该宿主版本做兼容维护；v1.1.0 及更早版本的历史验收与发行记录保持冻结。本包不声明支持 0.3.0-rc.4（请继续使用 v1.1.0）、其他 0.4.0 预发布、未来 0.4.0 正式版或 macOS / Linux。
- **包声明的依赖范围**：v1.1.1 的 `peerDependencies` 与实测宿主对齐：`@deepseek-ai/cordis` `4.3.0`，`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-home-paths`、`@deepseek-ai/dsh-scope`、`@deepseek-ai/dsh-tools` 均 `0.4.0-rc.1`。DSH 0.4.0-rc.1 的插件准入以 `engines.dsh` 判定；不匹配的宿主不会加载本包，也不提供绕过开关。
- **v1.1.0 的实际范围**：在保留既有原生会话、五区故事设定、Formal/Pure 不可变、人物认知与资料治理的基础上，加入独立世界模拟、人物—世界统一因果推演、Scene Seed 与世界规则协作、带可见性治理的历史叙事证据，以及状态来源、撤回、Fork 恢复和语义整理的真实宿主修复。生产规则包仍为 `author-production-r3-2026-12-15@2026-12-15.r3`；新增的世界附录由包内 `production-world/` 提供，不写入作者规则目录。世界模拟不是独立功能开关或后台自主剧情系统；它运行在统一主模型推演链路中。旧版 `client.js` 未增加世界专属界面或报告面板。
- **v1.1.1 的兼容维护范围**：仅做让 v1.1.0 产品能力在 DSH 0.4.0-rc.1 上恢复原生可用所需的最小改动：`journeyWorkspace` 改用 `Workspace.defaultEnvironmentId` + `environments.mainDirectory(...)` 定位主目录（0.4.0 已移除 `Workspace.path`）；`sessionPreset` 优先使用 `agentPresets.presetForSession(session)`（替代已弃用的 `sessionProjections.stateOf` 读取路径）；客户端服务注入改用 0.4.0 的服务键 `remote:session`、`remote:agentTeams`、`remote:models`，模型目录改由 `remote.models.catalog()` 获取（0.4.0 已移除 `remote.session.modelCatalog`）；测试夹具对齐 `SystemPrompt` 新构造签名。生产规则包、世界附录、数据目录、故事数据、Formal/Pure 不可变、统一推演引擎、Scene Seed、历史叙事证据与自动语义整理均未改动。
- **共存验证**：在隔离 `DSH_HOME` 的 DSH Desktop 0.4.0-rc.1 web 宿主中同时启用 Prompt Inject 1.1.10 与 SEKAI 1.1.1，完成 1 轮 Formal 真实主模型回合：Prompt Inject 的 `user:prompt-inject`（order 50）模板进入 system prompt，模型回复原样回显测试标记，SEKAI 出站规则校验通过并提交账本 1 回合；未修改生产 Profile 或用户既有故事。该结果只证明该隔离环境下的共存链路，不等同于对所有配置或长时运行的保证。
- **模型与 Provider**：Provider、凭据、Memory 与 Billion Context 不随包提供。真实推演质量与视觉理解取决于你选择的模型与 Provider；本包不包含任何凭据、Token 或私人路径。

### 下载与校验

v1.1.1 正式发行资产见 [GitHub Release v1.1.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.1)（安装包、SHA256SUMS 与发布锁），并在本仓库 `release/` 保留同版三件套；历史 [v1.1.0](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.0)、[v1.0.3](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.3)、[v1.0.2](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.2) 与 [v1.0.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1) 的 Tag、Release 与资产保持冻结，不再更新：

| 文件 | 说明 |
| --- | --- |
| `local-dsh-sekai-simulator-1.1.1.tgz` | v1.1.1 安装包；字节数、文件清单与 SHA-256 以 `SHA256SUMS.txt` 与发布锁为准 |
| `SHA256SUMS.txt` | 安装包校验和 |
| `release-lock-1.1.1.json` | 发布锁：包哈希、字节数、规则包与世界附录清单、构建元数据 |

安装包大小、SHA-256 与发布锁内容可与 GitHub Release v1.1.1 附件及本仓库 `release/SHA256SUMS.txt`、`release/release-lock-1.1.1.json` 核对；取得三件套后先在目标目录校验，再安装：

```powershell
$expected = (Get-Content .\SHA256SUMS.txt -Raw).Trim() -split '\s+' | Select-Object -First 1
$actual = (Get-FileHash .\local-dsh-sekai-simulator-1.1.1.tgz -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected.ToLowerInvariant()) { throw "SHA-256 mismatch" }
Write-Host "SHA-256 OK"
```

更完整的校验、升级与回退命令见 [安装指南 docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md)。`SHA256SUMS.txt` 与 `release-lock-1.1.1.json` 用于交叉核对，仓库 `release/SHA256SUMS.txt` 仅列当前版本。v1.1.0 的正式资产仍以 [GitHub Release v1.1.0](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.0) 为准。

### 新用户安装

1. 退出 DSH，备份你准备使用的隔离 Profile 的整个 `roleplay-lab` 数据目录（普通用户建议先在备份后的隔离 Profile 中试用，而不是直接操作生产 Profile）。
2. 下载并校验上表中的三件套。
3. 在 DSH 插件管理器选择“从本地文件安装”并指向 `local-dsh-sekai-simulator-1.1.1.tgz`；命令行可用时，也可执行（`<隔离 Profile>` 换为你的 Profile 名）：

   ```powershell
   dsh plugin --profile <isolated-test-profile> add ".\local-dsh-sekai-simulator-1.1.1.tgz"
   ```

4. 确认插件已启用且没有加载错误，然后打开宿主的**新会话**，在原生 Agent 选择器中选择 `DSH Sekai Simulator`。
5. 首次进入时按界面提示完成公共规则部署：故事设定面板会显示缺失文件并提供“确认部署公共规则”；部署只写入不存在或为空的规则目录，非空目录、符号链接、未知或损坏规则不会被覆盖，校验失败时会明确报错而不是继续开局。
6. 看到故事设定入口、输入区解除阻断，并且新的故事会话可以正常发送后，再按下方“快速开始”使用。

若需要排查规则部署，可在备份后按 [安装指南](docs/INSTALL.zh-CN.md) 的独立命令手工部署；普通使用不建议绕过界面提示。

### 旧规则、旧故事与升级

- **从 1.1.0 升级到 1.1.1（需使用 DSH 0.4.0-rc.1 宿主）**：先退出 DSH 并备份整个 `$DSH_HOME` 与 `$DSH_HOME/roleplay-lab`，再通过插件管理器或 `dsh plugin add` 安装 GitHub Release v1.1.1 的 `local-dsh-sekai-simulator-1.1.1.tgz`。数据目录仍为 `$DSH_HOME/roleplay-lab`，生产规则包仍为 `author-production-r3-2026-12-15@2026-12-15.r3`；v1.1.1 不批量迁移、重写或删除既有故事、人物卡、账本、记忆、绑定与规则。既有故事保留原 Formal/Pure 模式；世界附录随插件提供，无需手工写入规则目录。升级前仍建议保留完整备份，并在隔离 Profile 中先验证你的自定义规则与工作区组合。
- **从 1.0.3、1.0.2、1.0.1-beta.2 及更早版本升级**：v1.1.1 只支持 DSH 0.4.0-rc.1，不能直接安装到旧宿主。仍在 DSH 0.3.0-rc.4 时请使用已冻结的 v1.1.0；使用 0.2.2-rc.5 等更旧宿主时继续使用对应历史包（如 1.0.2）；本版本未在旧宿主或 macOS/Linux 上验证，也不承诺跨多版本的原生会话迁移。插件数据目录仍为 `$DSH_HOME/roleplay-lab`，升级不会自动删除历史数据。

- **旧官方规则**：界面若显示“检测到旧版官方规则包”，在你确认后才先备份旧 `rules/` 再升级，故事规则基线随之更新；人物关系、事实、状态、记忆与绑定不变。非官方或自定义规则目录不会被覆盖。
- **从 1.0.0 升级**：1.0.1 修复了组合包清单缺少根 `package.json` 导致的安装问题；建议先卸载 1.0.0，再安装 1.0.1，数据保留在 `$DSH_HOME/roleplay-lab`。
- **安装是否成功**：插件显示已启用且无加载错误；打开新会话并选择 `DSH Sekai Simulator` 后能看到 Formal/Pure 与“故事设定”；规则部署后输入区不再阻断；旧故事在原生会话列表中仍存在且可以打开。若规则损坏，界面会显示完整性错误与原因，不会继续推演；请先排除规则目录后重试。在 DSH 0.4.0-rc.1 上安装时若提示 `engines.dsh` 不匹配，说明宿主版本不是本包声明的 `0.4.0-rc.1`，请使用对应版本包，不要绕过准入。

## 快速开始

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/diagrams/five-zones-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/five-zones-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/diagrams/five-zones-mobile-light.svg">
    <img src="assets/diagrams/five-zones-light.svg" alt="五区故事设定与三种开局路径结构示意：背景历史、开场、时间与地点、世界补充、人物与资料" width="100%">
  </picture>
</p>

1. 打开宿主原生**新会话**，在 Agent 选择器中选择 `DSH Sekai Simulator`。
2. 首次使用时，按提示点击“确认部署公共规则”（或在“故事设定”中部署），等待完整性校验通过。
3. 在**创建故事前**于故事设定中选择 **Formal** 或 **Pure**。不确定时，想以角色身份参与就选 Formal；想固定旁观多人故事就选 Pure。故事创建后运行模式即锁定，不能修改，只读展示当前模式；需要另一种模式时，请另建故事。
4. 填写故事设定（可选），或直接在原生输入框写下开场。五个分区分别是：
   - **背景历史**：世界背景、时代、人物关系、此前发生过的事与已知设定。
   - **开场**：故事从哪里开始；当前场景、氛围、刚发生的事件或冲突。
   - **时间与地点**：起始时间、地点与场景要素；只有你确定时才写，未写的内容由推演自然展开。
   - **世界补充**：额外规则、题材约束、禁忌、特殊设定或你希望保持一致的细节。
   - **人物与资料**：主要人物、角色卡、身体卡、原作资料、工作区文件路径与读取要求。用自然语言写即可，不需要 JSON 或固定字段；读取要求不等于人物已经出场，也不等于资料内容成为事实。
5. 开始推演：有三种方式，任选其一。
   - **原生完整 Prompt**：在原生输入框写/粘贴完整开场，直接发送；五个结构化分区可以留空，也可以作为补充并存。
   - **仅结构化五区**：填好至少一项分区内容并保存，点击“开始推演”；系统以同一装配链路生成首条结构化开局消息，不伪造作者消息。
   - **结构化五区 + 原生首条消息**：先保存结构化设定，再在原生输入框输入作者的真正首条消息并发送；系统把保存的设定与这条原生消息联合装配。若已保存结构化图片，直接发送会被阻止，请改用“开始推演”或先移除图片。
6. 之后像普通 DSH 对话一样继续：用自己的话写角色的台词、行动、叙述、场景补充或对人物的要求。故事会随每次作者输入与模型推演，经账本与确认流程更新事实、人物状态与记忆。

一个简短的中性示例（原创音乐社团）：

- 背景历史：原创乐队「周末信号」由四名高中生组成，正在为下个月的校园演出排练；排练室设在一栋旧教学楼的三层。
- 开场：排练结束后，主唱在音响旁发现一盘没有标签的录音带，其他人正收拾乐器准备离开。
- 时间与地点：六月末的傍晚，旧音乐教室；窗外有蝉声，室内只有吊扇和日光灯。
- 世界补充：学校里没有超自然设定；所有人对“录音带是谁放的”都只有猜测。
- 人物与资料：吉他手林夏、主唱周予、鼓手陈一、键盘手许澄；四人是同班同学，周予与林夏最近因为演出曲目选择有些不愉快。
- 首条消息（可选）：林夏把录音带翻过来看了看，问：“这盘东西是谁放在这里的？”

新故事通过宿主“新会话”继续创建；同一故事不必手动维护“旅程”或“综合 Prompt”面板。故事标题会从你首条开局的可读子句派生，并可在宿主中重命名。

## 人物与资料

- **人物如何出现**：在故事设定“人物与资料”中用自然语言提供主要人物与初始关系；在推演中通过出场、对话与事件让人物进入当前场景。人物是否出场、如何行动由故事推演决定，不由资料读取自动触发；系统不会为了让某人物“活跃”而强制 NPC 行动。
- **角色卡、身体卡与补充正文**：人物可由角色卡定义；关联身体卡与补充资料会在读取时按身份与版本装配。重复的同一身份/版本自动采用；有歧义、版本不同或权限不明时，需要明确指定或由作者确认。读取后的资料作为外部参考进入上下文，不自动写成事实，也不自动改变人物关系。
- **资料库与授权**：资料库、授权目录、索引与历史资料文件保留在数据与既有工具能力中；当前开局界面不再显示“授权资料库”“授权并索引”“独立搜索”或“手动添加资料文件”等常驻控件，也不再显示常驻“添加图片”按钮。“人物与资料”保留一个自然语言输入区域。授权读取不等于人物出场，更不等于作者确认资料中的说法。
- **工作区文件**：可以把工作区内的文件路径写进自然语言要求，由宿主工作区/文件权限与既有资料治理边界约束读取，并触发原生工作区工具或资料工具。工作区权限不代表自动采用全部本地文件；当前没有把本地文件拖入后自动转为路径引用的桥接能力，需要你写出路径。
- **图片**：原生输入框支持拖拽、粘贴或选择图片作为宿主附件，随该条消息发送；五区结构化图片支持直接拖入对应分区的输入区域，保留缩略图预览、说明、移除与分区归属，由“开始推演”随故事设定发送。两类图片归属不同；混合发送结构化图片与原生文本时，界面会明确阻止并提示改用“开始推演”或移除图片，不会静默丢图。故事设定不再提供常驻“添加图片”按钮，图片拖入分区即可。原生图片内容块需要具备视觉能力的模型与 Provider；真实视觉理解取决于所选模型。
- **授权的边界**：授权目录由作者显式指定；读取受目录范围、资料身份与宿主权限约束。系统不会因为工作区可读就自动读取所有文件，也不会把外部原始资料、Memory 或 BC 数据删改。

## 长期故事与生命周期

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark) and (max-width: 640px)" srcset="assets/diagrams/long-story-mobile-dark.svg">
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/long-story-dark.svg">
    <source media="(max-width: 640px)" srcset="assets/diagrams/long-story-mobile-light.svg">
    <img src="assets/diagrams/long-story-light.svg" alt="长期故事三层协作：宿主原生会话、SEKAI 故事记录与可选 Billion Context 压缩层" width="100%">
  </picture>
</p>

- **日常管理**：新建、切换、Fork、归档、恢复、Rewind 等全部使用 DSH 原生会话能力；SEKAI 不复制独立的故事列表、归档、恢复或分支管理界面。左侧会话列表中的故事标记与故事侧栏用于识别和查看故事信息，不替代原生入口。
- **标题**：故事标题由作者开局原文的第一句可读子句派生，不混入【分区】标签或 Markdown 标记，也不会被 40 字节截断在半句上；通过宿主公开的 `sessionTitle.rename` 以 `user` 来源钉住，并在作者手动重命名时同步。已固定的标题不会被宿主自动 `fallback` 或 Provider 标题覆盖。标题只用于展示与索引，不替代事实。
- **原生 Fork**：由宿主发起。SEKAI 依据 Fork 的精确前缀与助手消息序号见证定位历史 State/Scene 切点，并在恢复完成后绑定新会话。尚未认领的 Fork 子会话会在会话内显示“此会话是尚未认领的 SEKAI 原生分支”，认领前发送被可见阻止；点击“核对并认领此分支”后，若证据充分且父故事唯一，会自动恢复并绑定；缺少历史快照时要求分别提供并确认 State 与 Scene；证据不足、前缀不符或父故事歧义时 fail-closed 拒绝。父故事最新世界、前置剧情、开局资料、身份与切点后的动态人物不会被拿来冒充历史。
- **归档与恢复**：由 DSH 原生会话操作触发；SEKAI 随原生会话归档/恢复保持故事数据与绑定一致。归档保留故事、聊天与外部记忆的既有数据，可从宿主原生入口恢复；SEKAI 不提供独立的归档/恢复界面。
- **Rewind**：按原生回退点与历史证据校准故事状态；不使用父故事最新状态冒充历史切点。
- **仅清理 SEKAI 数据**：在设置页“故事世界 → 打开数据维护”中执行，属于低频维护。先封存再只删除 SEKAI 自身的故事文件、账本、快照与绑定记录，保留原生会话、聊天记录与全部外置原始资料（Memory、Billion Context、授权目录、原始角色卡、图片等）。
- **删除故事及原生对话**：仅通过宿主公开的 `workspaceRegistry.deleteSession` 适配器删除你明确选择的原生会话，并逐项核验；不直接删除宿主原生会话数据文件，不依赖 `dsh-archive-manager` 作为默认路径。DeepSeek Harness 0.2.2-rc.5 核心不提供该公开能力时，此任务保持 fail-closed 阻断（不删除任何内容），可改用“仅清理 SEKAI 数据”，并保留任务供重试。部分失败会保留原任务供重试，已核验资源不重复删除；删除成功必须由身份与资源核验确认，不能只凭目录不存在推断。独立 Sandbox 中单独安装具备该能力的第三方适配器时，可验证适配器兼容路径；该能力属于适配器，不属于 rc.5 原生能力。
- **备份**：在执行清理、升级、回退或任何删除前，先备份完整数据目录；不要把隔离故事目录覆盖到生产数据。

## Billion Context 与插件协作

### Billion Context（BC）

- **定位**：可选的上下文压缩与召回插件，不是 SEKAI 的必需依赖，也不属于本安装包。已验证版本为 **0.1.219**；使用前按 BC 自身文档另行安装与配置。
- **协作方式**：长故事中，SEKAI 把当前故事记录、人物状态、资料与历史装配成推演上下文；BC 对其负责的会话历史进行压缩与召回，SEKAI 在压缩后的上下文中继续推演。SEKAI 不修改、不依赖 BC 内部实现；BC 的摘要与召回结果属于会话历史层，不会自动成为故事事实，也不会自动改变账本或人物认知。
- **已验证范围**：与 BC 0.1.219 的隔离联合测试覆盖受控宿主压缩，以及真实模型下压缩后的续写连续性（单场景、4 个作者轮次：开局 + 3 轮续写，其中第 2 个续写轮发生 3 次受控压缩）。这不是对所有模型、所有上下文体量或所有 BC 配置的普遍保证；摘要不等于事实、被退休的帧不等于物理删除全部历史残留、上下文也不是无限。
- **准入**：默认白名单包含 `billion-context`。BC 的注入没有稳定归因段名或来源标签，无法仅凭空白名单精准剔除；若要排除，需禁用/卸载 BC，或在 `plugin-admission.json` 中用显式 `promptPrefixes` / `toolPrefixes` 匹配，具体以 BC 实际注入形态为准。

### 插件准入配置

配置文件位于 `<dataDir>/plugin-admission.json`（默认 `dataDir` 为 `$DSH_HOME/roleplay-lab`）。可用字段包括 `allow`、`deny`、`promptPrefixes`、`toolPrefixes`：

- **默认白名单**：`billion-context`、`dsh-prompt-inject`。不写 `allow` 时使用默认白名单。
- **显式 deny 优先**：某包即使出现在 `allow` 中，被 `deny` 命中也会被剔除。
- **空白名单**：显式 `allow: []` 会剔除全部可稳定归因的第三方包（包括 `dsh-mnemon`、`dsh-prompt-inject`）；`billion-context` 因缺少稳定归因段，仍需禁用/卸载或用显式前缀匹配才能排除，不能只凭空白名单。
- **来源前缀**：`promptPrefixes` / `toolPrefixes` 用于按消息或工具名前缀做额外匹配；`dsh-prompt-inject` 的 `user:prompt-inject` 已知段落会归因到该包，在 deny 或空白名单时被剔除。
- **自身上下文与命名空间**：SEKAI 自身的 `roleplay-lab/context`、`roleplay-lab/context-retired` 始终放行；`@local/` 不会整体豁免，仅 SEKAI 自身确切包名例外；`kind: "plugin:<pkg>"` 按 `<pkg>` 判定。
- **损坏配置与晚到注入**：配置损坏时按最窄集合失败关闭并给出诊断。准入在 agent 钩子最外层处理，并在 `next()` 返回后过滤本轮注入消息再落盘，因此默认策略下 Mnemon 等插件追加的消息不会写入本轮请求，也不会触发不可变请求错误；工具注册变化时按该 Agent 实际可见工具视图收窄，晚注册的非白名单工具不会留在请求里；冻结后的出站校验只做受控拒绝，不静默放行。
- **边界**：无法按包名归因的全局 hook、全局 fetch 与模型流拦截不在本机制可拦截范围内；本插件不宣称进程级隔离。准入只作用于 `roleplay-lab` 会话，普通非 SEKAI 会话完全不进入准入、资料工具、开局与绑定路径，Mnemon 等插件的注入与工具保持原样。
- **作者决定允许某插件时**：在该文件的 `allow` 中显式加入其稳定包名，并自行评估其注入内容与风险。不要为了使用 SEKAI 而全局关闭 Mnemon；默认策略已经过滤 SEKAI 会话中的非白名单注入，普通会话则不受影响。

## FAQ 与已知限制

### 规则未部署或报完整性错误

故事设定与输入区会显示缺失状态或阻断原因，并提供部署入口；规则未部署时不会静默吞掉首回合。若规则 manifest 损坏，界面会显示完整性错误并保持账本不变，请先排除规则目录、备份后重试，不要手工拼改规则文件。

### 资料工具没有按预期读取

先在“人物与资料”中明确写出人物、资料名称、工作区路径或读取要求。模型是否调用资料工具、如何理解资料取决于模型与 Provider；读取结果只作为外部参考，不自动成为事实，也不自动让人物出场。身份或版本唯一时会自动保存核心参考并持续装配；有歧义时请明确版本或身份。

### 结构化图片与原生消息混合发送

若“故事设定”中已保存图片，直接发送原生消息会被阻止。请点击“开始推演”发送已保存设定，或先在故事设定中移除图片再直接发送。两类图片路径不同；当前不实现结构化图片与原生文本的混合附件桥接。

### Fork 后提示尚未认领

这是原生 Fork 的预期保护。按会话内提示点击“核对并认领此分支”；证据充分且父故事唯一时会自动恢复并绑定。缺少历史快照时，需要分别提供并确认历史 State 与 Scene；证据不足、前缀不符或父故事有歧义时会 fail-closed 拒绝，不会用父故事最新状态顶替切点。

### 其他插件或记忆内容的贡献

默认策略允许白名单内的插件；其中可稳定归因的内容才能被 allow/deny 精确过滤（BC 的注入缺少稳定归因段，默认授权但无法仅凭 allow/deny 精准剔除）。如需允许其他插件，在 `plugin-admission.json` 中显式加入其包名并评估风险；要排除请禁用/卸载或使用显式前缀匹配。无法归因的全局 hook 与模型流拦截不在拦截范围内。当前原生会话界面不提供 SEKAI 自有的 Team / 多 Agent 协作开关；旧工作台中的相关入口已随旧工作台一并移除，宿主原生能力以 DSH 自身界面为准。

### 长故事上下文增长

长故事需要配合上下文预算与 Billion Context；系统不会承诺无限上下文、绝对不遗忘或所有历史都进入每次请求。压缩后的摘要不属于事实，退休帧也不等于物理删除全部历史残留；当前世界、状态与人物认知会在预算保护下优先保留。

### 旧版升级与删除限制

从 beta.2（及此前的本地 beta.3 / beta.4 候选）升级时数据目录与故事数据保持兼容，但请先备份；旧官方规则需在确认后备份升级，自定义规则目录不会被覆盖。DSH 0.2.2-rc.5 核心缺少公开的永久删除会话 API，“删除故事及原生对话”会 fail-closed；日常清理请用“仅清理 SEKAI 数据”，它不会删除原生会话、外部记忆或原始资料。不同历史迁移场景并非都在真实模型或真实宿主中逐一覆盖，请先备份并在隔离 Profile 中验证。

### 模型与验证范围

- 真实推演质量受模型、Provider、采样参数与上下文影响；本包不绑定 Provider，也不提供凭据。视觉理解依赖所选模型，图片回合验证的是主要视觉特征识别，不等同像素级还原（包括表盘时间等细节读数，不能把模型估计当作已确认的正确读数）。
- **v1.1.0 最终验证**：使用 DeepSeek V4.1 Flash（`deepseek-flash`）完成 3 套原创故事、Formal 与 Pure 共 **21 个真实主模型回合**（12 / 6 / 3 轮），覆盖已建立人物、明确无角色卡的普通 NPC、暴雨停电、码头闸门、传闻扩散、走失儿童、受伤与末班车取舍等连续场景。另行在真实 DSH Desktop 原生界面完成插件安装、规则部署、新建故事与两轮真实交互；界面实际显示工具调用、上下文注入和完整正文，同时运行的原生 Billion Context 相关插件未造成阻断。最终源码的全量自动化为 **1192 项 / 24 套件、1190 通过 / 0 失败 / 2 项既有显式跳过**。
- **性能数据的范围**：Round 1 真实模型对照中，无卡普通 NPC 场景的重复资料检索由每样本均值 2.333 次降至 1 次，正常已有卡人物查询保持 1 次检索 + 1 次读取（每场景每臂 n=3）；最终 Round 2 的 21 个回合中主模型共调用资料工具 1 次，B/C 的 9 轮普通或无卡互动为 0 次。只证明这些受测条件，不表述为所有模型或所有场景的固定延迟与 Token 承诺。
- **不覆盖的边界**：真实模型验证限于当前作者账户的 DeepSeek V4.1 Flash；没有外推其他供应商或模型矩阵。两轮真实桌面交互使用 Round 1 候选，其后的 Round 2 修复位于服务端且未改 `client.js`；最终源码已重新做真实模型回归和安装身份核验，不宣称又完成了一轮等价的逐像素长篇浏览器测试。未验证 macOS / Linux、其他 DSH 版本、进程级隔离或无限上下文。
- **v1.1.1 兼容维护验证**：在隔离 `DSH_HOME` 的 DSH 0.4.0-rc.1 真实 web 宿主中完成安装、插件与预设加载、规则部署、原生模型目录读取、五区故事设定保存、“开始推演”建故事、2 轮真实主模型回合（DeepSeek V4.1 Flash 1214 High）与故事面板/记忆记录打开；真实模型两轮均正常完成并进入账本与语义整理队列。自动化在 0.4.0-rc.1 对应依赖下实际收集 **1192 项 / 24 套件，1190 通过 / 0 失败 / 2 显式跳过**，与 v1.1.0 基线一致。此外，在隔离宿主中与 Prompt Inject 1.1.10 同时启用并完成 1 轮 Formal 真实主模型回合：Prompt Inject 的 `user:prompt-inject`（order 50）进入 system prompt、模型回复回显验证标记、SEKAI 规则完整性核验与账本提交均通过（详见 CHANGELOG v1.1.1）。v1.1.1 未重跑 v1.1.0 的 21 轮真实模型样本，历史真实模型证据仍归属 v1.1.0 及更早包；v1.1.1 的两轮与共存 1 轮仅证明兼容链路可用，不构成新的全题材质量结论。

- <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/icons/marker-boundary-dark.svg">
    <img src="assets/icons/marker-boundary-light.svg" alt="机制边界" width="20">
  </picture> 不承诺绝对不遗忘、完全还原原作；`pending_beat`、动态意图状态机、强制 NPC 主动行动、后台自主剧情等不是当前能力。Stage 2 未接入的自动动态状态/目标写入、通信渠道与回执、后台状态维护等机制也没有因世界模拟而新增。各历史发行版本的完整验证范围见 CHANGELOG 与对应 Release；真实模型覆盖是有限样本，不构成对所有题材的普遍保证。

## 版本更新与相关项目

### v1.1.1 — DSH 0.4.0-rc.1 兼容维护（正式发行）

v1.1.1 是面向 DeepSeek Harness Desktop **0.4.0-rc.1** 的最小兼容维护版本，基于 v1.1.0 正式源码，已通过 [GitHub Release v1.1.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.1) 正式发行；v1.1.0 与更早版本的 Tag、Release 与资产保持冻结，不再更新。完整记录见 [CHANGELOG.md](CHANGELOG.md) 与 [安装指南](docs/INSTALL.zh-CN.md)。

- **宿主与依赖声明对齐**：`version` 1.1.0 → 1.1.1；`engines.dsh` 精确 `0.3.0-rc.4` → `0.4.0-rc.1`；`peerDependencies` 更新为宿主实际携带的 `@deepseek-ai/cordis` `4.3.0` 与 `@deepseek-ai/dsh-llm` / `dsh-home-paths` / `dsh-scope` / `dsh-tools` `0.4.0-rc.1`；`engines.node` 保持 `^24.22.3 || >=26.13.1`；`scripts/build-release.ps1` 默认宿主元数据更新为 `0.4.0-rc.1`。
- **原生接口适配**：`journeyWorkspace` 改用 0.4.0 `Workspace.defaultEnvironmentId` 与 `environments.mainDirectory(...)`；`sessionPreset` 改用 `agentPresets.presetForSession(session)`；客户端注入改为 `remote:session`、`remote:agentTeams`、`remote:models` 服务键，模型目录改用 `remote.models.catalog()`；测试夹具适配 `SystemPrompt` 新构造签名。未改动生产规则、世界附录、数据目录、故事数据、推演机制与界面设计。
- **验证**：自动化为 1192 项 / 24 套件，1190 通过 / 0 失败 / 2 显式跳过；隔离 DSH 0.4.0-rc.1 真实宿主完成安装、加载、规则部署、模型目录、开始推演与 2 轮真实模型回合，并打开故事面板与记忆记录。未重跑 21 轮真实模型样本。
- **共存验证**：在隔离宿主中同时启用 Prompt Inject 1.1.10 与 SEKAI 1.1.1，完成 1 轮 Formal 真实主模型回合；Prompt Inject 的 `user:prompt-inject`（order 50）进入 system prompt，模型回复回显验证标记，SEKAI 规则完整性核验通过并提交账本 1 回合。

### v1.1.0 — World Simulation（正式发行）

v1.1.0 在独立人物推演与长期认知治理之上加入世界模拟，使人物与世界进入同一条因果推演链路。完整记录见 [CHANGELOG.md](CHANGELOG.md) 与 [GitHub Release v1.1.0](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.0)。

- **世界独立性与自然发展**：冻结的 World R2 校正规则随包提供并独立校验；世界依据既有环境、规则、事件与人物行动自然变化，对未知信息作有约束的合理补全，不靠强行制造灾祸证明自身存在。
- **人物—世界统一推演**：人物动机、知识边界、物理与社会环境共同限制行动，环境变化又反过来改变人物的选择与关系；Formal 和 Pure 共用这一核心，不为世界另起一名后台辅助 Agent 或开关。
- **连续性与认知隔离**：Scene Seed 为当前场景提供只读约束；相关历史叙事证据按当前地点、事件与预算召回，并经过人物视角、秘密可见性、证据来源与缓存失效治理。被撤回或已变化的状态不会靠旧上下文继续冒充事实。
- **修复与治理**：修复 DSH 0.3.0-rc.4 多段 SystemPrompt 的规则完整性误拒；补全状态行级来源与全有或全无撤回；修复 Fork 全排除空集合回灌和校验/恢复快照不一致；自动语义整理在真实 DSH 流、作用域生命周期、截断输出与尾窗恢复上的缺陷均已修复。
- **普通 NPC 检索效率**：资料工具明确区分命中、无命中与不可用，提示等价查询结果可复用并在资料快照变化时失效；不设武断全局工具次数上限，不阻止正常人物资料读取。
- **正式验证**：自动化为 1190 通过 / 0 失败 / 2 项固定 skip；真实模型与前端证据、已知边界见上及 CHANGELOG。

### v1.0.3 主要变化（DSH 0.3.0-rc.4 兼容维护）

v1.0.3 是面向 DeepSeek Harness Desktop **0.3.0-rc.4** 的最小兼容维护版本，基于 v1.0.2 源码与发行记录；v1.0.2、v1.0.1 的 Tag、Release 与资产保持冻结。完整记录见 [CHANGELOG.md](CHANGELOG.md) 与 [GitHub Release v1.0.3](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.3)。

- **宿主与依赖声明对齐**：`engines.dsh` 从旧 0.2.2 范围改为精确 `0.3.0-rc.4`（旧范围会被 rc.4 插件准入拒绝）；`peerDependencies` 更新为宿主实际携带的 `@deepseek-ai/cordis` `4.2.1` 与 `@deepseek-ai/dsh-llm` / `dsh-home-paths` / `dsh-scope` / `dsh-tools` `0.3.0-rc.4`；构建脚本默认宿主元数据同步为 `0.3.0-rc.4`。
- **最小运行源码兼容修正**：`source/material-tools.js` 将资料工具注册从 rc.4 已移除的 `ctx.tools.register(def, { when })` 迁移为经实际 Agent 作用域调用 rc.4 `register(definition)`；符合原准入条件的注册保持同一 definition 对象，不因 turn/step 推进被替换（仅首次符合时注册、不再符合时移除，避免 `ToolStep.capture` 后调用变成 `UNKNOWN_TOOL`）；资料读取回执按 `exec.callId` 从会话 `tool/call` 事件读取权威 turn/step，并在该 turn 的 `turn/start` 定位 turnStartSeq（`turnContext` 仅作 fallback），使延迟到后续回合的读取仍记录当前读取的 turn/step/turnStartSeq；`source/agent.js` 工具准入扫描改用 `ctx.tools.getAll(agent)`，并将已认领会话的首次资料工具安装移到 `startNativeJourney` 置位 pending 之后，使 rc.4 `ToolStep.capture` 前的首轮快照可见三件资料工具；`source/rule-pack.js` 的 section 存在性核对兼容 rc.4 `renderPrompt` 的 section 首尾 `trim()`；`package.json` 的 `dsh.client.inject` 改为完整包名，并移除 rc.4 不再接受的 `peerDependenciesMeta`。生产规则包、数据格式与推演规则未改动，不新增机制，Formal / Pure 不可变、统一引擎不可开关、Stage 2 未接入边界保持原状。
- **文档与发行元数据**：README、CHANGELOG、安装指南、`release-lock-1.0.3.json`、`SHA256SUMS.txt` 与 Release 正文对齐到 v1.0.3 / 0.3.0-rc.4，并如实区分 rc.4 兼容维护验证与 0.2.2-rc.5 历史真实模型证据。
- **验证**：自动化回归结果见 CHANGELOG「v1.0.3 — DSH 0.3.0-rc.4 最小兼容维护」；隔离 `DSH_HOME` 下 v1.0.3 发行包安装与加载/启动冒烟结果见 Release 正文。未在 rc.4 上重跑真实模型/图片/BC 全链路。

### v1.0.2 Stable 主要变化（历史发行）

v1.0.2 基于 v1.0.1 源码与发行记录，保持生产规则包、数据目录与故事数据兼容；v1.0.1 的 Tag、Release 与三份资产保持冻结不变。完整记录见 [CHANGELOG.md](CHANGELOG.md) 与 [GitHub Release v1.0.2](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.2)。

- **Formal / Pure 运行模式不可变**：自 v1.0.1 发布后修正纳入正式发行——仅创建故事前选择；`story.json` 创建即锁定；Fork、归档、恢复、重启、规则升级与插件升级继承原模式；已创建故事只读展示；跨模式请求返回 409，同模式幂等；不迁移既有数据。
- **自动语义记忆整理成为基础后台机制**：默认静默运行，无需用户开启或逐故事设置；移除用户开关与相应设置接口/环境变量入口；历史关闭记录不阻止运行且不批量迁移；保留内部测试/故障保护配置；输出仍经证据闸门，只生成可失效派生知识，不写事实账本、不驱动人物行动。
- **并发与持久化收口**：修复 `prepareJourney` 创建/绑定窗口、`saveJourneyDraft` 新故事标题、故事标题同步与 session/title 事件的锁边界；新增并发锁回归。
- **Stage 2 机制核对**：确认 `character_consider` 前台考量、人物认知边界、静态目标/立场与自动语义整理已实际运行；动态人物状态写入、目标/计划写入、通信渠道/逐人接收回执、后台状态维护、后台 Worker、后台自主行动/剧情等仍未接入产品链路或未实现，本轮不伪装启用，待后续工程。
- **验证**：全量 1143 项 / 24 套件（公开工作树 1141 通过 / 0 失败 / 2 显式跳过）；新增/更新语义无开关、并发锁、模式不可变测试；隔离宿主完成 v1.0.2 候选包安装与启动、故事信息无用户语义开关、历史关闭记录下自动语义实际运行、Pure 创建前选择/编辑/开始推演、官方 Fork 继承与认领等验证，最终正式包另做安装/启动冒烟；证据留存开发环境，不随包分发（具体边界见上）。

### v1.0.1 Stable 相对 v1.0.1-beta.2 的主要变化

v1.0.1 是首个 Stable 版本；完整演进、根因、迁移、废弃设计与验收记录见 [CHANGELOG.md](CHANGELOG.md) 与 [GitHub Release v1.0.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1)。主要变化包括：

- **产品形态进入原生会话**：移除独立故事工作台、旅程列表、手动综合 Prompt 入口与常驻标题框；保留三种开局、五区故事设定、故事标记/侧栏、标题同步与低频“故事数据维护”。
- **规则与模式**：生产规则升级为 R3 编译运行时，Formal / Pure 规则分离并共用事实、认知与记忆治理；运行模式仅可在创建故事前选择，创建后不可变，Fork、归档、恢复、重启、规则升级与插件升级均继承原模式，已创建故事只读展示；旧官方规则备份升级，自定义规则目录保护，首次部署与规则损坏可见拒绝。
- **人物推演**：完整卡与运行小卡、在场/离场/回归与动态驻留、人物状态/关系/目标/认知/通信、人物考虑、离场目标投影；不强制 NPC 主动行动，不自动卸载核心卡。
- **事实与认知治理**：账本候选/确认/撤回/修正与证据、人物可见性与秘密、旁白与摘要泄漏防护、损坏/缺失 fail-closed、语义批次校验与派生知识重建。
- **资料与记忆**：自然语言资料要求、授权检索读取、角色卡关联身体卡与补充正文、版本回执与快照一致性、索引损坏保留原始数据；Memory 来源化、召回预算、heard/confirmed 区分、撤回失效。
- **上下文与 BC 协作**：活动帧、revision、复用/退休/重装配、压缩后开局世界恢复、预算保护；Billion Context 0.1.219 压缩与续写协作，摘要不升级为事实。
- **生命周期**：原生 Fork 历史切点/快照/资料隔离、未认领提示与认领、归档写入守卫与恢复、删除任务核验/重试/可选适配器与 rc.5 删除边界。
- **插件准入与隔离**：来源归因、默认白名单、显式 deny、空白名单、损坏配置 fail-closed、晚注册工具、Mnemon 迟到消息与普通非 SEKAI 会话误伤修复；无需全局关闭 Mnemon。
- **UI 与图文**：五区故事设定、原生附件与五区结构化图片的预览/说明/移除与混合防丢图、Formal/Pure 创建前选择与创建后只读展示、主题修复、故事侧栏。
- **修复与发行清理**：账本完整性、语义校验、资料索引与版本、人物考虑 ID、规则静默阻塞、标题覆盖/排版片段混入、混合路径丢图、旧故事数据保留等；正式包移除合成测试人物卡与自动播种，76 文件白名单，三件套独立校验。

### 相关项目与链接

- [GitHub Release v1.1.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.1)（当前正式版：安装包、发布锁、SHA256SUMS 与发布说明）
- [GitHub Release v1.1.0](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.0)（历史正式版；Tag、Release 与资产保持冻结）
- [v1.1.1 发行时源码](https://github.com/379385796-sys/dsh-sekai-simulator/tree/v1.1.1) · [v1.1.0 发行时源码](https://github.com/379385796-sys/dsh-sekai-simulator/tree/v1.1.0)
- [GitHub Release v1.0.3](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.3)（历史版本；Tag、Release 与资产保持冻结）
- [GitHub Release v1.0.2](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.2)（历史版本；Tag、Release 与资产保持冻结）
- [GitHub Release v1.0.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.0.1)（历史版本；Tag、Release 与资产保持冻结）
- [最新在线 CHANGELOG](https://github.com/379385796-sys/dsh-sekai-simulator/blob/main/CHANGELOG.md)（含 v1.1.1 兼容维护、v1.1.0 世界模拟发行、v1.0.3 rc.4 兼容维护、v1.0.2 最终机制接入与更早历史）
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（本插件运行的宿主）
- [Billion Context](https://github.com/ranxianglei/billion-context)（可选上下文压缩与召回插件）
- [产品介绍独立页面](docs/SEKAI_Simulator_Introduction.html) · [许可证 MIT](LICENSE) · [第三方许可证](THIRD_PARTY_LICENSES)

## 文档与维护入口

- [CHANGELOG.md](CHANGELOG.md)：v1.1.1 兼容维护、v1.1.0 世界模拟发行、v1.0.3 兼容维护与 v1.0.2、v1.0.1 的完整演进记录——功能与机制、Bug 根因与解决方式、架构迁移、已废弃设计（请勿恢复）、兼容性变化、设计决策与机制边界、验收结果与已知限制。
- [docs/INSTALL.zh-CN.md](docs/INSTALL.zh-CN.md)：安装、首次规则部署、升级、回退与删除边界。
- [AGENTS.md](AGENTS.md)：维护者接续要点、硬约束、验证命令与发布边界。
- 源码、公开测试与发布脚本位于仓库根目录；`scripts/build-release.ps1`、`scripts/check-package.mjs`、`scripts/verify-release.mjs` 用于构建与校验正式包。维护者请先读 CHANGELOG 的「已废弃设计」「重要设计决策与机制边界」与模块索引，再修改机制。

> **在线文档与发行快照**：本 README 与 CHANGELOG 位于 `main`；v1.1.1 为面向 DSH 0.4.0-rc.1 的兼容维护正式发行，发行身份以 tag `v1.1.1` 与 [GitHub Release v1.1.1](https://github.com/379385796-sys/dsh-sekai-simulator/releases/tag/v1.1.1) 为准，仓库 `release/` 保留同版三件套。v1.1.0 及更早版本的公开发行身份以对应 tag 与 Release 为准；其 Tag、Release 与资产保持冻结。从 v1.1.0 升级到 v1.1.1 需使用 DSH 0.4.0-rc.1 宿主，请按安装指南核对 `release/SHA256SUMS.txt` 与 `release/release-lock-1.1.1.json`。
