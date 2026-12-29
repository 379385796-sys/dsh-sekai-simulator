/**
 * 人物目标的纯展示投影；不生成事件、不推断意图、不改写角色卡。
 *
 * 为什么需要这一段（M8-A 诊断结论）：运行时帧此前只回答"谁知道什么"，
 * 不回答"谁要什么"。角色卡里的 `## 目标` 属稳定前缀里的七段之一，位置靠前、
 * 与其余模块混在一起；每拍真正贴着作者输入进入上下文的，只有认知（权限关系）
 * 与记忆（相关旧事）。于是模型刻画人物时唯一"可操作、可核对"的抓手只剩
 * `## 说话方式` 里那几条字面示例语，性格因此退化成固定口头禅
 * （M7-C 20 拍实测：目标词 0 命中 / "你听我说" 16 次）。
 *
 * 本模块只做三件事：从作者已写好的角色卡中**取出** `## 目标` 模块原文、
 * 只保留**当前在场**的角色、按固定预算**截断**。不新增任何字段、不写盘、
 * 不读事实层，因此不产生新的权威，也不改变 `secret-scope/2` 的裁决输入。
 */
export const STANDING_BUDGET_CHARS = 600
/** 离场核心角色目标段独立预算；不挤占在场角色目标的主预算。 */
export const OFFSCENE_STANDING_BUDGET_CHARS = 400
/** 每个角色最多展示的目标条数；超出的只记诊断，不进帧。 */
export const STANDING_GOAL_LIMIT = 2
const HEADINGS = ['目标', '目标与动机', '动机']
const HEADER = '【人物目标（作者设定，不是本轮指令；目标决定人物在意什么、愿意付出什么代价，不必每拍都用台词说出）】'

/**
 * 目标段的「名单来源」声明。
 *
 * M8-D 的做法是：场景快照一过期，就把名单说成「作者最后一次确认的在场名单」。
 * M8-J 保留这个来源声明，但删掉了随后的负向提示「人物可能已离开或有新到场者」——
 * 它不是断言，却会在长对话里每拍重复一次，把「沉默」往「离场」方向推。
 * 在场名单本来只是最后一次确认的基线：之后的进出以正文为准，没被提到不等于离开，
 * 离开的人也可以因因果返回。标题只声明来源，不对在场与否下判断。
 *
 * 第三种标题用于**未确认**场景（新建故事或作者清空后）：此时 `scene.present` 不是
 * 一份名单，不能拿它裁剪目标，于是改用本故事角色卡兜底，并明说这不是在场声明。
 * 目标一条不删、不推断谁真的在场、不写盘、不改 scene.json。
 */
export function standingHeader({ stale = false, turns = 0, unconfirmed = false, unlisted = false } = {}) {
  const age = Math.max(0, Math.floor(Number(turns) || 0))
  if (unconfirmed) {
    return '【人物目标（作者设定，不是本轮指令；场景尚未经作者确认，以下按本故事角色卡列出，'
      + '不代表此刻都在场；目标决定人物在意什么、愿意付出什么代价，不必每拍都用台词说出）】'
  }
  if (unlisted) {
    return '【人物目标（作者设定，不是本轮指令；作者确认的场景记录未列出在场名单，以下按本故事核心角色卡列出，'
      + '不代表此刻都在场；目标决定人物在意什么、愿意付出什么代价，不必每拍都用台词说出）】'
  }
  if (!stale) return HEADER
  return '【人物目标（作者设定，不是本轮指令；以下名单取自作者最后一次确认的在场名单，'
    + `场景已推进 ${age} 拍未更新，不代表当前确定在场者；之后的人物进出以正文为准，`
    + '未被提到不等于离开，离开的人可以因因果返回；'
    + '目标决定人物在意什么、愿意付出什么代价，不必每拍都用台词说出）】'
}

/** 作者显式声明"不预设"的卡（玩家角色等）不参与投影，避免把空白当成目标。 */
const NOT_PRESET = /不预设|由作者决定|未设定|无目标/

/** 取 `## 目标` 一类的模块正文。找不到该模块时返回空数组，绝不补造。 */
export function goalLines(raw) {
  const out = []
  let inside = false
  for (const line of String(raw ?? '').split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) { inside = HEADINGS.includes(heading[1]); continue }
    if (!inside) continue
    const item = /^\s*[-*]\s+(.+?)\s*$/.exec(line)
    const value = (item ? item[1] : line).trim()
    if (value === '' || value.startsWith('#')) continue
    out.push(value)
  }
  return out.filter(line => !NOT_PRESET.test(line))
}

/**
 * @param {{cards?: Array<{id:string,name:string,raw:string}>, present?: string[],
 *   budgetChars?: number, limit?: number, excludeIds?: string[]}} input
 * `present` 是场景里"在场"的名字列表（与场景帧同源），不是全 cast。
 * `excludeIds` 用于玩家角色：即使作者给它写了目标，也不进入本段——否则等于
 * 给模型一个"替玩家推进动机"的抓手，破坏作者控制权。
 */
export function buildStandingView({
  cards = [], present = [], budgetChars = STANDING_BUDGET_CHARS, limit = STANDING_GOAL_LIMIT, excludeIds = [],
  presentStale = false, presentStaleTurns = 0, presentUnconfirmed = false, presentUnlisted = false,
} = {}) {
  const header = standingHeader({ stale: presentStale, turns: presentStaleTurns, unconfirmed: presentUnconfirmed, unlisted: presentUnlisted })
  const budget = Math.max(0, Math.floor(Number(budgetChars) || 0))
  const cap = Math.max(0, Math.floor(Number(limit) || 0))
  const excludedIds = new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String))
  const byName = new Map()
  for (const card of Array.isArray(cards) ? cards : []) {
    if (card && typeof card.name === 'string' && !byName.has(card.name)) byName.set(card.name, card)
  }
  // B1：unconfirmed / unlisted 表示“名单不可用”，不是“无人”。调用方传空名单时，
  // 标题已承诺按角色卡兜底，这里必须真正执行，不能输出空段假装名单为空。
  const rawOrder = Array.isArray(present) ? present : []
  const fallback = (presentUnconfirmed || presentUnlisted) && rawOrder.length === 0
  const order = fallback ? [...byName.keys()] : rawOrder
  const candidates = []
  const excluded = []
  for (const name of order) {
    const card = byName.get(name)
    if (!card) continue
    if (excludedIds.has(String(card.id))) { excluded.push({ cardId: card.id, name, reason: 'player-card' }); continue }
    const goals = goalLines(card.raw)
    if (goals.length === 0) { excluded.push({ cardId: card.id, name, reason: 'no-authored-goal' }); continue }
    goals.forEach((goal, index) => {
      if (index >= cap) excluded.push({ cardId: card.id, name, reason: 'goal-limit', goal })
      else candidates.push({ cardId: card.id, name, goal })
    })
  }
  const grouped = new Map()
  for (const entry of candidates) {
    if (!grouped.has(entry.cardId)) grouped.set(entry.cardId, { cardId: entry.cardId, name: entry.name, goals: [] })
    grouped.get(entry.cardId).goals.push(entry.goal)
  }
  const blocks = [...grouped.values()]
  // 句末句号在拼成一行时会与分隔号叠用（"…是谁。；…"），只去掉行尾终止符。
  const trim = goal => goal.replace(/[。．.]+$/, '')
  const lineOf = block => `【${block.name}】${block.goals.map(trim).join('；')}`
  const displayed = []
  for (const block of blocks) {
    // 预算判定一律按常规标题长度算：过期标题只是「多说一句来源」，不能因为
    // 这句话变长就挤掉任何一个目标块（M8-D：不因过期而删目标）。
    const text = [HEADER, ...displayed.map(lineOf), lineOf(block)].join('\n')
    if (text.length <= budget) displayed.push(block)
    else excluded.push({ cardId: block.cardId, name: block.name, reason: 'budget', requiredChars: text.length })
  }
  const text = displayed.length ? [header, ...displayed.map(lineOf)].join('\n') : ''
  return {
    text, chars: text.length, budgetChars: budget,
    displayed, excluded,
    /** 名单来源口径：未确认 → 角色卡兜底；已确认但名单未列出 → 核心卡兜底；过期 → 最后确认值；否则 → 当前确认值。 */
    presentSource: presentUnconfirmed
      ? 'cast-unconfirmed'
      : (presentUnlisted ? 'cast-unlisted' : (presentStale ? 'last-confirmed-snapshot' : 'current-confirmed')),
    presentStale: Boolean(presentStale),
    presentUnconfirmed: Boolean(presentUnconfirmed),
    displayedCardIds: displayed.map(block => block.cardId),
    present: order.filter(name => byName.has(name)),
    /** 在场但没有对应角色卡的名字（路人/临时角色）：不投影、不补造，只留诊断。 */
    unmatchedPresent: order.filter(name => !byName.has(name)),
    absentFromPresent: (presentUnconfirmed || presentUnlisted) ? [] : [...byName.keys()].filter(name => !order.includes(name)),
  }
}

const OFFSCENE_HEADER = '【离场核心角色目标（作者设定，不是本轮指令；核心卡持续有效，不因暂时离场停止自主模拟，可按自身目标与状态发起可达互动；不代表此刻在场）】'

/**
 * Stage 1 R3：离场核心角色的目标仍须可见。
 *
 * 物理在场 ≠ 核心角色。buildStandingView 只投影当前在场者是正确的主口径，但不能因此
 * 让离场核心角色失去其作者设定目标——否则离场即失去主动性，只能等作者主动接触。
 * 本段与在场目标段分开呈现、独立预算、保留离场声明，避免把目标误当成在场事实。
 */
export function buildOffsceneGoalView({
  cards = [], offscene = [], budgetChars = OFFSCENE_STANDING_BUDGET_CHARS, limit = STANDING_GOAL_LIMIT, excludeIds = [],
} = {}) {
  const budget = Math.max(0, Math.floor(Number(budgetChars) || 0))
  const cap = Math.max(0, Math.floor(Number(limit) || 0))
  const excludedIds = new Set((Array.isArray(excludeIds) ? excludeIds : []).map(String))
  const order = Array.isArray(offscene) ? offscene : []
  const byName = new Map()
  for (const card of Array.isArray(cards) ? cards : []) {
    if (card && typeof card.name === 'string' && !byName.has(card.name)) byName.set(card.name, card)
  }
  const excluded = []
  const blocks = []
  for (const name of order) {
    const card = byName.get(name)
    if (!card) continue
    if (excludedIds.has(String(card.id))) { excluded.push({ cardId: card.id, name, reason: 'player-card' }); continue }
    const goals = goalLines(card.raw)
    if (goals.length === 0) { excluded.push({ cardId: card.id, name, reason: 'no-authored-goal' }); continue }
    const kept = []
    goals.forEach((goal, index) => {
      if (index >= cap) excluded.push({ cardId: card.id, name, reason: 'goal-limit', goal })
      else kept.push(goal)
    })
    if (kept.length) blocks.push({ cardId: card.id, name: card.name, goals: kept })
  }
  const trim = goal => goal.replace(/[。．.]+$/, '')
  const lineOf = block => `【${block.name}】${block.goals.map(trim).join('；')}`
  const displayed = []
  for (const block of blocks) {
    const text = [OFFSCENE_HEADER, ...displayed.map(lineOf), lineOf(block)].join('\n')
    if (text.length <= budget) displayed.push(block)
    else excluded.push({ cardId: block.cardId, name: block.name, reason: 'budget', requiredChars: text.length })
  }
  const text = displayed.length ? [OFFSCENE_HEADER, ...displayed.map(lineOf)].join('\n') : ''
  return {
    text, chars: text.length, budgetChars: budget,
    displayed, excluded,
    displayedCardIds: displayed.map(block => block.cardId),
  }
}
