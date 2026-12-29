/**
 * 人物集合边界（模型可见的装配说明，不是剧情指令、不产生事实）。
 *
 * 明确区分四类集合，避免把“核心角色”“物理在场”“叙述视角”混成一个名单：
 *   core      作者绑定为本故事核心的角色卡（持续有效，离场仍可自主行动）
 *   present   作者最后确认的物理在场基线（未确认时不得冒充在场事实）
 *   viewpoint 叙述视角（只影响呈现与内心可达范围）
 *   knowledge 每名角色自身认知/记忆/听闻的可达范围（本段不复述秘密内容）
 */
export const ROSTER_HEADER = '【角色集合边界（装配说明，不是剧情指令；核心角色≠物理在场≠叙述视角≠知识可达范围）】'

export function buildStoryRoster({
  coreCards = [], present = null, confirmed = false, mode = 'formal',
  viewpointCardId = null, playerCardId = null, presence = null,
} = {}) {
  const core = Array.isArray(coreCards) ? coreCards.filter(card => card && card.id !== undefined) : []
  const presentNames = presence && presence.status === 'listed'
    ? [...presence.names]
    : (Array.isArray(present) ? present.map(name => String(name ?? '').trim()).filter(Boolean) : [])
  // 四态（B1）：presentListed 只在“明确列出名单”时为真；unlisted/unconfirmed 不参与
  // 裁离场；presence.status === 'none' 才是明确现场无人。旧调用未传 presence 时仍按
  // confirmed + 非空 present 推导，空名单为 unlisted，绝不等于 none。
  const status = presence?.status ?? (!confirmed ? 'unconfirmed' : (presentNames.length ? 'listed' : 'unlisted'))
  const presentListed = status === 'listed'
  const presentNone = status === 'none'
  const presentSet = presentListed ? presentNames : null
  const nameOfId = new Map(core.map(card => [String(card.id), String(card.name ?? card.id)]))
  const isPresent = card => {
    if (!presentSet) return false
    return presentSet.includes(String(card.name ?? '')) || presentSet.includes(String(card.id))
  }
  const coreLines = core.map(card => {
    const tags = []
    if (mode === 'formal' && playerCardId && String(card.id) === String(playerCardId)) tags.push('作者操控角色')
    if (mode === 'formal' && viewpointCardId && String(card.id) === String(viewpointCardId)) tags.push('叙述视角')
    if (presentListed) tags.push(isPresent(card) ? '物理在场' : '暂时离场，核心卡持续有效')
    else if (presentNone) tags.push('当前不在场（明确现场无人；核心卡仍持续有效）')
    else if (status === 'unlisted') tags.push('在场名单未列出（不表示离场；以作者当前输入与正文为准）')
    else if (status === 'unconfirmed') tags.push('在场尚未确认（不表示离场）')
    return `- ${String(card.name ?? card.id)}（${tags.length ? tags.join('；') : '核心角色'}）`
  })
  const unresolvedPresent = presentSet
    ? presentSet.filter(name => !core.some(card => String(card.name ?? '') === name || String(card.id) === name))
    : []
  const viewpoint = mode === 'pure'
    ? (viewpointCardId && nameOfId.has(String(viewpointCardId)) ? nameOfId.get(String(viewpointCardId)) : '无固定角色视角中心（第三人称外部可观察视角）')
    : (viewpointCardId && nameOfId.has(String(viewpointCardId)) ? nameOfId.get(String(viewpointCardId)) : '作者主视角（正文称“你”）')
  const presentLine = status === 'unconfirmed'
    ? '尚未由作者确认；此时不把任何名单当作此刻在场事实（核心卡仍持续有效）'
    : (status === 'none'
        ? '作者明确确认现场无人（不据此取消核心角色档案与持续意图）'
        : (status === 'listed'
            ? presentNames.join('、')
            : '作者确认的场景记录未列出在场名单（不表示现场无人，也不据此判定核心角色离场；以作者当前输入与正文为准）'))
  const lines = [
    ROSTER_HEADER,
    `核心角色（已绑定，持续有效；不因暂时离场停止自主模拟）：${coreLines.length ? '' : '无'}`,
    ...coreLines,
    `物理在场基线（作者最后确认的场景记录）：${presentLine}`,
    ...(unresolvedPresent.length ? [`物理在场名单中未绑定核心卡者：${unresolvedPresent.join('、')}（不补造角色卡）`] : []),
    `叙述视角：${viewpoint}`,
    '知识可达范围：每名角色只依自身有效认知、记忆、已发生听闻、位置与当下可感知信息行动。离场核心角色可依自身目标/状态发起其可达范围内的合法互动，但不会自动获得作者或其他人物的隐私知识；物理在场也不等于全知。',
  ]
  const text = lines.join('\n')
  return {
    text,
    chars: text.length,
    coreCardIds: core.map(card => card.id),
    presentNames,
    presentConfirmed: Boolean(confirmed),
    presentListed,
    presentNone,
    presentStatus: status,
    presence: presence ?? null,
    offsceneCoreCardIds: presentListed
      ? core.filter(card => !isPresent(card)).map(card => card.id)
      : (presentNone ? core.map(card => card.id) : []),
    unresolvedPresent,
    viewpoint,
  }
}
