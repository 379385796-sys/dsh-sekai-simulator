/**
 * 场景记录的状态投影：只读 `scene.json` 与账本里已有的 `atState.sceneVersion`，
 * 不解析正文、不写盘、不改 `scene.json`、不产生新事件。
 *
 * M8-J 修正的两处语义（M8-H / M8-I 的遗留问题）：
 *
 *  1. **拍数 ≠ 失效。** 旧实现把「距上次确认已 2 拍」直接当成「这份快照不再是当前
 *     处境」，并写进帧里「不作为本拍地点、光线、声音或人物位置的描写依据」。
 *     但拍数只能说明「多久没再确认」，不能说明「场景变了没有」：同一房间连续推进
 *     十拍，场景仍然是有效的。于是稳定场景被按拍数降级，模型每拍被迫重新确立空间。
 *     现在的口径：拍数只作为**年龄**如实报出；是否被超越，由作者本拍输入与
 *     「这次确认之后写成的正文」裁决，装配层不预先宣布失效。
 *
 *  2. **场景记录有「有没有」和「旧不旧」两个维度，不能合成一个 stale 布尔。**
 *     新建故事原本由 `DEFAULT_SCENE` 写入「旧图书室 / 奥琳」等具体值，等于把插件
 *     凭空造的场景当成作者已确认的事实。现在新建故事是**未确认**记录（五个字段为
 *     空），因此需要第四个状态，用来区分「本拍才要确立场景」与「场景已由前几拍
 *     正文写成、只是没被作者确认」。
 *
 * 四种记录状态（`confirmState`）：
 *
 *  | 状态 | 含义 | 呈现层 |
 *  |---|---|---|
 *  | `unconfirmed-establishing` | 无作者确认记录，且尚无入账正文 | 待确立：本拍是起点 |
 *  | `unconfirmed-established` | 无作者确认记录，但正文已写成现场 | 未确认：以正文为准，不重编 |
 *  | `confirmed` | 有作者确认记录，年龄未达阈值 | 空串（帧逐字不变） |
 *  | `aged` | 有作者确认记录，年龄已达阈值 | 连续基线 + 效力次序 |
 *
 * 边界：本模块不判断「作者这句话是不是换场」，也不读作者正文；四种作者情形
 * （明确换场 / 明确离场 / 时间跳跃 / 什么都没说）在装配层得到同一段注记，
 * 区别处理只发生在效力次序的读取侧——这是有意的权限边界，不是遗漏。
 */
/** 达到该拍数时**报出年龄**。它不再表示「场景失效」，只是「距上次确认已 N 拍」。 */
export const SCENE_STALE_TURNS = 2

/** 记录状态常量（供调用方与测试共用，避免散落字符串字面量）。 */
export const SCENE_CONFIRM_STATE = Object.freeze({
  ESTABLISHING: 'unconfirmed-establishing',
  UNCONFIRMED: 'unconfirmed-established',
  CONFIRMED: 'confirmed',
  AGED: 'aged',
})

/**
 * 场景记录是否被作者确认过：五字段中任一项有实际内容即视为存在确认记录。
 *
 * 与 `index.js` 的 `sceneStateHasContent` 不同：后者只问「环境三要素是否足以
 * 独立支撑场景」（决定是否回落到场景种子卡 / 场景设计资料），因此只看时间/光/声；
 * 本函数问的是「作者有没有留下过一份场景记录」，在场名单也算。
 * 两个判定服务两个问题，不要合并。
 */
export function sceneConfirmed(scene) {
  if (!scene || typeof scene !== 'object') return false
  const text = ['time', 'location', 'light', 'sound']
    .some(key => typeof scene[key] === 'string' && scene[key].trim() !== '')
  if (text) return true
  // B1：四态 presence 中 listed/none/unlisted 都是作者已确认的场景记录
  // （unlisted 明确表示“名单未列出”，不是没有记录）；unconfirmed 不是确认。
  const presence = scene.presence
  if (presence && typeof presence === 'object' && !Array.isArray(presence)) {
    if (['listed', 'none', 'unlisted'].includes(presence.status)) return true
    if (presence.status === 'unconfirmed') return false
  }
  return Array.isArray(scene.present) && scene.present.some(name => typeof name === 'string' && name.trim() !== '')
}

/** 已入账（committed）的正文拍数；用于区分「本拍才确立」与「正文已写成」。 */
export function establishedTurns(events = []) {
  return (Array.isArray(events) ? events : [])
    .filter(event => event?.kind === 'turn' && (event.status ?? 'committed') === 'committed')
    .length
}

/**
 * 当前场景版本下已经发生过多少拍。
 *
 * 只数**末尾连续**的、`evidence.atState.sceneVersion` 等于当前版本的 turn：
 * 作者一旦 PUT /scene，版本递增，之后的新拍会记新版本，计数自然归零。
 * 缺少 `atState` 的旧账本一律返回 0（不报年龄）——宁可不说，也不乱说。
 */
export function turnsUnderSceneVersion(events = [], sceneVersion = 1) {
  return turnsUnderRecordedVersion(events, 'sceneVersion', sceneVersion)
}

/** State and Scene have independent author-confirmation ages. Never infer either
 * from the other's version; both come from committed ledger atState anchors. */
export function turnsUnderRecordedVersion(events = [], field = 'sceneVersion', currentVersion = 1) {
  const version = Number(currentVersion) || 1
  const turns = (Array.isArray(events) ? events : [])
    .filter(event => event?.kind === 'turn' && (event.status ?? 'committed') === 'committed')
  let count = 0
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const at = turns[index]?.evidence?.atState?.[field]
    if (!Number.isFinite(Number(at)) || Number(at) !== version) break
    count += 1
  }
  return count
}

/** Explain precedence without deleting or rewriting authored state. */
export function stateFreshnessNote({ turns = 0, stateVersion = 1, sceneVersion = 1 } = {}) {
  const count = Math.max(0, Math.floor(Number(turns) || 0))
  if (count < SCENE_STALE_TURNS) return ''
  return `【状态来源·需核对】下面这份状态是作者第 ${stateVersion} 版最后一次确认的记录，此后已推进 ${count} 拍。状态中的时间、地点、在场可能与作者后来确认的场景（当前第 ${sceneVersion} 版）重复；发生冲突时，作者本拍输入与确认后的正文变化优先，较新的场景记录只优先于这份较旧状态里的处境字段。状态里的关系、承诺、秘密等其他内容没有因此失效，未被后续内容改变的部分继续成立。请核对来源，不要把旧状态中的时间、地点或在场写回较新场景，也不要自动改写这份状态。`
}

/**
 * 完整的状态投影（供装配层与诊断使用）。
 *
 * `scene` 省略（undefined）时按「已确认」处理，保持旧调用方与旧探针的年龄语义；
 * 显式传 `null` 表示"没有场景记录"，传对象则按五字段判定。
 *
 * `established` 用于覆盖「正文是否已经写成」的默认判断：原生 Fork 的子故事账本
 * 是零继承的（0 拍），但它继承了父会话的完整正文历史，现场早已写成。不覆盖就会
 * 把一段进行中的戏判成「本拍是起点」，逼模型重新确立场景——这正是要消灭的
 * 「换场后被拉回/被重置」的另一面。
 *
 * `stale` 保留为 `aged` 的兼容别名：它只表示「距上次确认已达阈值」，
 * **不再表示**「场景事实已失效」。新代码应读 `aged` / `confirmState`。
 */
export function sceneFreshness({ events = [], sceneVersion = 1, staleAfter = SCENE_STALE_TURNS, scene = undefined, established = null } = {}) {
  const turns = turnsUnderSceneVersion(events, sceneVersion)
  const threshold = Math.max(1, Math.floor(Number(staleAfter) || SCENE_STALE_TURNS))
  const confirmed = scene === undefined ? true : sceneConfirmed(scene)
  const aged = confirmed && turns >= threshold
  const committed = establishedTurns(events)
  const narrativeEstablished = typeof established === 'boolean' ? established : committed > 0
  const confirmState = !confirmed
    ? (narrativeEstablished ? SCENE_CONFIRM_STATE.UNCONFIRMED : SCENE_CONFIRM_STATE.ESTABLISHING)
    : (aged ? SCENE_CONFIRM_STATE.AGED : SCENE_CONFIRM_STATE.CONFIRMED)
  return {
    sceneVersion: Number(sceneVersion) || 1,
    turns,
    staleAfter: threshold,
    confirmed,
    aged,
    stale: aged,
    committedTurns: committed,
    narrativeEstablished,
    confirmState,
  }
}

// ── 帧内注记（短） ──────────────────────────────────────────────────────────
// 状态段与场景段同属"作者最后一次确认"，同样不会随叙事推进，因此注记一并覆盖。
const NOTE_FRESH = '（场景与状态都是作者最后一次确认的记录，不随叙事自动推进；与本拍作者输入冲突时一律以作者输入为准，作者没有另行写到的部分照此延续。人物可照常走动、进出，路人可自然出现。）'
const NOTE_UNCONFIRMED = '（状态是作者最后一次确认的记录，不随叙事自动推进；与本拍作者输入冲突时一律以作者输入为准。场景尚未经作者确认：地点、时间、光、声与在场以作者本拍输入和已经写成的正文为准。）'

/**
 * 写进帧的场景注记。`turns` 只改**年龄的表述**，不改「可信/不可信」的判定：
 * 未达阈值与已达阈值两段文字都声明"照此延续、以作者输入为准"。
 */
export function sceneFreshnessNote({ turns = 0, staleAfter = SCENE_STALE_TURNS, confirmed = true } = {}) {
  const count = Math.max(0, Math.floor(Number(turns) || 0))
  const threshold = Math.max(1, Math.floor(Number(staleAfter) || SCENE_STALE_TURNS))
  if (confirmed === false) return NOTE_UNCONFIRMED
  if (count < threshold) return NOTE_FRESH
  return `（场景与状态都是作者最后一次确认的记录，不随叙事自动推进；场景距上次确认已推进 ${count} 拍，仍是这期间的连续基线：与本拍作者输入或此后正文已写成的变化冲突时，一律以作者输入与已写成的正文为准，其余部分照此延续。人物可照常走动、进出，路人可自然出现。）`
}

// ── 呈现层（长） ────────────────────────────────────────────────────────────
// 只在「有内容需要说明」时出现：aging 或未确认。`confirmed` 且未达阈值时返回空串，
// 帧文本与帧身份逐字不变（零回归）。

const PRESENTATION_ESTABLISHING = '【处境来源·待确立】本故事还没有作者确认的场景记录。地点、时间、光线、声音与在场人物先从作者本拍输入读取；作者没有写明的，按既有规则确立一次，并在正文里自然写出。确立之后，同一处场景在后续各拍直接沿用，不重新构思，也不套用别的故事的场景。'
const PRESENTATION_UNCONFIRMED = '【处境来源·未确认】本故事还没有作者确认的场景记录：下面五个字段里的「未知」是未确认，不是场景为空。地点、时间、光线、声音与在场人物以此前各拍正文已经写定的内容为准，作者本拍输入优先于它们。不要每拍重新编定空间，也不要把别的故事的场景套进来；已经写成的走动与进出继续成立，换场可以由作者写明、也可以写成过程，凭空出现在别处不算已经完成的移动；本拍没有提到某人不等于他离开。'

/**
 * 过期呈现层：把「这份记录有多旧」与「它还算不算数」分开说。
 *
 * 这是一段**效力次序**，不是失效宣告。旧文案写「不是本拍确认的当前处境、不作为
 * 描写依据」，把两件事混成一件：拍数一过就把有效场景判死。现在的写法保留四件事：
 *  - 记录仍作连续基线（作者没写到的部分照此延续）；
 *  - 作者本拍输入 > 确认后的正文变化 > 这份记录 > 更早的正文；
 *  - 「变化」不等于「必须写出过程」：作者写明的到达与时间跳跃、有因果依据的压缩
 *    叙事（省略过程）、光声的自然变化、写成过程的走动与进出，四类都照常成立；
 *    只有**没有任何依据、直接出现在别处的地点跳点**不升级为连续性，也不能反过来
 *    推翻作者确认过的记录——这是「无依据正文不得推翻确认事实」的落点；
 *  - 人物可以走动、离场、返回；没被提到不等于离开；不把已离开的人写回原位置；
 *    判断不了哪一方是当前时，不得把任何一方补成已确认的事实。
 *
 * 为什么「这份记录高于更早的正文」：作者 PUT /scene 是一次显式更正。若让更正之前
 * 的正文压过它，作者纠正模型写错的地点后，错误会被旧正文重新拉回来——那正是
 * 本轮要消灭的「合法换场后被旧记录拉回」的镜像故障。
 *
 * 签名只接收计数、版本与状态，不接收作者正文：装配层不解析正文、不判定换场。
 * `stale` 是 `aged` 的**只读兼容别名**，仅为旧调用方保留；任何新增调用一律用
 * `aged`，避免把「年龄」再次读成「失效」。
 */
export function scenePresentationNote({ turns = 0, aged = false, sceneVersion = 1, confirmState = null, stale = false } = {}) {
  const count = Math.max(0, Math.floor(Number(turns) || 0))
  // confirmState 优先：只要调用方给了四态，别名不得再改写结论。
  const state = confirmState ?? (aged || stale ? SCENE_CONFIRM_STATE.AGED : SCENE_CONFIRM_STATE.CONFIRMED)
  if (state === SCENE_CONFIRM_STATE.ESTABLISHING) return PRESENTATION_ESTABLISHING
  if (state === SCENE_CONFIRM_STATE.UNCONFIRMED) return PRESENTATION_UNCONFIRMED
  if (state !== SCENE_CONFIRM_STATE.AGED || count <= 0) return ''
  return `【处境来源·连续基线】下面这份场景是作者第 ${sceneVersion} 版最后一次确认的记录，此后又推进了 ${count} 拍，仍是这处场景的连续基线：作者与本拍正文都没有另行写到的部分，照此延续，不必重新构思空间。效力次序：作者本拍输入最高；其次是这次确认之后写成的正文变化——作者写明的到达、时间跳跃与有因果依据的压缩叙事（省略过程直接到达）照常成立，光线与声音可随叙事自然变化，走动与进出写成过程即成立；唯独没有任何依据、直接出现在别处的地点跳点不算，也不能据此推翻本记录；这份记录在两者之下，但高于更早的正文，更早的正文与它冲突时以它为准。核对时不要凭它把人物写回已离开的位置，也不要因为它列着某人就强行让那人出场；本拍没提到某人只是没提到，不等于离开，已经离开的人可以在有因果时返回。两者冲突而判断不了哪一个是当前时，按作者输入读取、其余照记录，不要把任何一方补成已确认的事实。`
}
