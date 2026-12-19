/**
 * 运行时小卡与轻量关联锚点的文本渲染。
 *
 * 重要边界（作者 2026-12-16 补充）：
 * - 运行时小卡只用于 active-offstage 的临时资料装配，每轮按需渲染，不落盘、不是
 *   人物本体档案，也不替代完整角色卡；不得成为长期离场人物的常驻状态机。
 * - 长期离场只保留逐人物状态档案与最小关联锚点；锚点只含路由字段，不含人格核。
 * - 这里不做任何驻留判断、不写世界事实、不触发行动；驻留由 residency.js 决定。
 */

import { buildAnchor, buildCharacterView, extractPersonaKernelText } from './character-state.js'

const MINI_CARD_MAX_CHARS = 12000

/**
 * 渲染 active-offstage 的运行时小卡。
 * 内容 = 权威完整卡抽取的人格核（逐字摘录，不是通用摘要）+ 该人物有效状态档案的
 * 逐人物证据视图；没有状态档案时只渲染人格核，不补造状态。
 */
export function renderRuntimeMiniCard({ card, characterState = null } = {}) {
  if (!card || typeof card.raw !== 'string') throw new Error('renderRuntimeMiniCard 需要完整角色卡')
  const character = characterState?.characters?.[card.id] ?? null
  let kernel
  if (character && typeof character.persona?.text === 'string' && character.persona.text.trim()) {
    kernel = character.persona.text
  } else {
    kernel = extractPersonaKernelText(card.raw)
  }
  let viewText = ''
  if (character) {
    try {
      viewText = buildCharacterView({ state: characterState, characterId: card.id }).text
    } catch {
      viewText = ''
    }
  }
  const parts = [
    `【运行时小卡｜仅本轮驻留运行层｜${card.name}】`,
    '说明：由权威完整卡与有效人物状态档案临时渲染，不是独立持久化实体，也不是人物本体档案。需要深入人物特异性时直接读取完整角色卡；本小卡不作为世界事实或行动许可。',
    `【人格核｜来自完整卡｜sha256:${character?.persona?.sourceCardSha256 ?? card.sha256 ?? 'unknown'}】`,
    kernel,
  ]
  if (viewText) {
    parts.push('【当前人物状态｜逐人物证据视图；主观项不是世界事实】')
    parts.push(viewText)
  } else {
    parts.push('【当前人物状态】尚无有效状态档案条目；不得据此虚构经历、关系、情绪或未完成目标。')
  }
  let text = parts.join('\n\n')
  if (text.length > MINI_CARD_MAX_CHARS) {
    text = `${text.slice(0, MINI_CARD_MAX_CHARS)}\n……（运行时小卡已截断；需要深入时读取完整角色卡与人物状态档案）`
  }
  return text
}

/**
 * 为人物档案生成最小关联锚点。有档案时用 buildAnchor；没有档案时只保留身份/状态
 * 版本骨架（不伪造开放环或人格核）。
 */
export function anchorForCard({ card, characterState = null } = {}) {
  if (!card) throw new Error('anchorForCard 需要角色卡')
  const character = characterState?.characters?.[card.id] ?? null
  if (!character) {
    return {
      characterId: card.id,
      name: card.name,
      scope: 'detached',
      stateRevision: 0,
      asOfSeq: 0,
      openLoops: [],
    }
  }
  return buildAnchor(character, {
    stateRevision: characterState.revision ?? 0,
    scope: 'detached',
  })
}

/** 极简锚点文本：只用于资料路由，不含人物内心、人格核全文、身体或秘密。 */
export function renderAnchorText({ card, anchor = null, residency = null } = {}) {
  if (!card) throw new Error('renderAnchorText 需要角色卡')
  const a = anchor ?? anchorForCard({ card })
  const state = residency?.effective ?? residency?.status ?? 'long-term-absent'
  const loops = Array.isArray(a.openLoops) && a.openLoops.length > 0
    ? a.openLoops.join('；')
    : '无已记录开放环'
  const channels = Array.isArray(a.contactChannels) && a.contactChannels.length > 0
    ? `\n既有联系渠道：${a.contactChannels.join('、')}`
    : ''
  return [
    `【关联锚点｜仅资料索引，非人物资料｜${card.name}】`,
    `驻留：${state}；档案版本：${a.stateRevision ?? 0}；asOfSeq：${a.asOfSeq ?? 0}${channels}`,
    `开放环（仅路由提示）：${loops}`,
    '长期离场人物不生成、不维护动态小卡。若当前因果确有必要，可先读取其人物状态档案或完整角色卡，再调用 character_consider 形成一次性考虑视图；也可以决定不行动。不得把锚点当作人物当前想法、身体位置或行动事实，也不得仅从关系标签触发行动。',
  ].join('\n')
}
