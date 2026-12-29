/**
 * Stage 2 B1：在场四态唯一解释器。
 *
 * 四态回答的是“作者/已提交场景事实是否确认了谁在现场”，不是人物是否活着、
 * 是否为核心角色、是否仍有档案。它不携带任何人物状态，也不决定驻留。
 *
 *   unconfirmed  尚未确认场景记录（没有可作为事实的在场名单）
 *   unlisted     已有场景记录，但未列出在场名单（不能解释为现场无人）
 *   none         明确确认现场无人
 *   listed       明确列出在场名单
 *
 * 旧故事没有 `scene.presence` 时按旧字段推导；旧渲染器可以选择保留旧文本，
 * 但任何新代码都应只通过 resolvePresence 读取，不再各自把空数组猜成“无人”。
 */
export const PRESENCE_STATUS = Object.freeze({
  UNCONFIRMED: 'unconfirmed',
  UNLISTED: 'unlisted',
  NONE: 'none',
  LISTED: 'listed',
})

export const PRESENCE_SOURCE = Object.freeze({
  AUTHOR: 'author',
  STORY_COMMIT: 'story-commit',
  MIGRATION: 'migration',
  LEGACY: 'legacy',
})

const STATUSES = new Set(Object.values(PRESENCE_STATUS))

const cleanNames = value => (Array.isArray(value) ? value : [])
  .filter(name => typeof name === 'string' && name.trim() !== '')
  .map(name => name.trim().slice(0, 80))
  .slice(0, 20)

const cleanIds = value => (Array.isArray(value) ? value : [])
  .filter(id => typeof id === 'string' && id.trim() !== '')
  .map(id => id.trim())
  .slice(0, 20)

/** 名单里的名字或卡 id 都可命中；只做精确比较，不做别名/模糊匹配。 */
export function presenceHas(presence, nameOrId) {
  if (!presence || presence.status !== PRESENCE_STATUS.LISTED) return false
  const key = String(nameOrId ?? '').trim()
  if (!key) return false
  return presence.names.includes(key) || presence.cardIds.includes(key)
}

/** 明确列出名单时的姓名列表；其他状态一律为空（不代表无人）。 */
export function presenceNames(presence) {
  return presence?.status === PRESENCE_STATUS.LISTED ? [...presence.names] : []
}

/** 是否允许声明“现场无人/在场名单已确定”。 */
export function presenceIsKnown(presence) {
  return Boolean(presence && (presence.status === PRESENCE_STATUS.LISTED || presence.status === PRESENCE_STATUS.NONE))
}

export function presenceHasNone(presence) {
  return presence?.status === PRESENCE_STATUS.NONE
}

/**
 * 规范化一个显式声明。空名单只有在 status 明确为 none 时才是“无人”；
 * 否则转为 unlisted。任何未知 status 都保守降为 unlisted/unconfirmed。
 */
export function normalizePresence(value, { confirmed = true, fallbackNames = [], source = PRESENCE_SOURCE.AUTHOR, sourceSeq = 0 } = {}) {
  const raw = value && typeof value === 'object' ? value : {}
  let status = STATUSES.has(raw.status) ? raw.status : null
  let names = cleanNames(raw.names)
  const cardIds = cleanIds(raw.cardIds)
  if (!status) {
    if (!confirmed) status = PRESENCE_STATUS.UNCONFIRMED
    else if (names.length) status = PRESENCE_STATUS.LISTED
    else status = PRESENCE_STATUS.UNLISTED
  }
  if (status === PRESENCE_STATUS.LISTED) {
    if (names.length === 0) names = cleanNames(fallbackNames)
    if (names.length === 0) status = PRESENCE_STATUS.UNLISTED
  } else if (status === PRESENCE_STATUS.NONE) {
    names = []
  } else {
    names = []
  }
  return {
    status,
    names,
    cardIds,
    declared: Boolean(value && typeof value === 'object' && STATUSES.has(value.status)),
    source: raw.source || source,
    sourceSeq: Number.isFinite(raw.sourceSeq) ? raw.sourceSeq : sourceSeq,
    version: raw.version ?? 'presence-v1',
  }
}

/**
 * 唯一解释器。`scene.presence` 存在时是权威新字段；否则从 confirmed + 旧
 * `scene.present` 推导。旧故事空名单得到 unlisted，不再得到 none。
 */
export function resolvePresence({ scene = null, confirmed = false, source = PRESENCE_SOURCE.LEGACY, sourceSeq = 0 } = {}) {
  const raw = scene && typeof scene === 'object' ? scene.presence : null
  if (raw && typeof raw === 'object' && STATUSES.has(raw.status)) {
    return normalizePresence(raw, { confirmed, fallbackNames: scene?.present, source, sourceSeq })
  }
  if (!confirmed) {
    return normalizePresence({ status: PRESENCE_STATUS.UNCONFIRMED, declared: false, source, sourceSeq }, { confirmed: false })
  }
  const names = cleanNames(scene?.present)
  if (names.length > 0) {
    return normalizePresence({ status: PRESENCE_STATUS.LISTED, names, declared: false, source, sourceSeq }, { confirmed: true })
  }
  return normalizePresence({ status: PRESENCE_STATUS.UNLISTED, declared: false, source, sourceSeq }, { confirmed: true })
}

/**
 * 场景文本中“在场”一行的值。stage2 下四态各有明确文本；
 * legacy 兼容路径保持旧文本“（无）”以免旧证据锚点/hash 漂移。
 */
export function presenceText(presence, { legacy = false } = {}) {
  const status = presence?.status ?? PRESENCE_STATUS.UNCONFIRMED
  if (legacy) {
    return status === PRESENCE_STATUS.LISTED && presence.names.length ? presence.names.join('、') : '（无）'
  }
  switch (status) {
    case PRESENCE_STATUS.LISTED: return presence.names.join('、')
    case PRESENCE_STATUS.NONE: return '（无）'
    case PRESENCE_STATUS.UNLISTED: return '未列出（不表示无人）'
    default: return '尚未确认'
  }
}

/** 给诊断/Roster 用的短标签。 */
export function presenceLabel(presence) {
  const status = presence?.status ?? PRESENCE_STATUS.UNCONFIRMED
  switch (status) {
    case PRESENCE_STATUS.LISTED: return presence.names.join('、') || '（空名单）'
    case PRESENCE_STATUS.NONE: return '明确无人'
    case PRESENCE_STATUS.UNLISTED: return '未列出（不表示无人）'
    default: return '尚未确认'
  }
}
