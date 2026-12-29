import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { normalizeOpening } from '../opening-materials.js'
import {
  deriveStoryTitle,
  hostAutoTitle,
  looksAutoTitle,
  normalizeStoryTitle,
  storyTitleFromOpening,
  storyTitleFromText,
  truncateUtf8,
} from '../story-title.js'

// Stage 5 Round 2 supplement (UI-R2-03): the host native title auto-generation
// takes the first bytes of the first user message. Multi-section openings and
// long natural paragraphs produced titles such as "停在六点 【时间与地点】南方"
// or "...青石巷深处的" (40-byte cut). Story titles must come from the first
// readable clause of the author's opening text and be pinned through the
// host's public sessionTitle.rename API, with no extra model call.

const parse = (name, text) => text
const base = { continuation: '', files: [], viewpoint: '', rawPrompt: '', sections: {}, settings: {}, attachments: [] }

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

test('title derivation: first readable clause, not the structural label or markdown', () => {
  assert.equal(storyTitleFromText('停在六点\n\n【时间与地点】南方海边小镇雾屿\n\n我推开钟表铺的门。'), '停在六点')
  assert.equal(storyTitleFromText('【背景历史｜作者原文】\n我推开钟表铺的门。柜台上放着一只旧怀表。'), '我推开钟表铺的门')
  assert.equal(storyTitleFromText('【开场｜作者原文】\n梅雨季的傍晚，青石巷深处的旧书店刚送走最后一位客人。'), '梅雨季的傍晚')
  assert.equal(storyTitleFromText('【时间与地点】南方海边小镇雾屿\n我推开钟表铺的门。'), '南方海边小镇雾屿')
  assert.equal(storyTitleFromText('【背景历史｜作者原文】\n## 雾屿旧事\n\n第一章 归途\n正文。'), '雾屿旧事')
  assert.equal(storyTitleFromText('请根据以下设定写一段故事。\n雨夜。'), '雨夜')
  assert.equal(storyTitleFromText('---\n「旧钟表铺」\n正文。'), '旧钟表铺')
  assert.equal(storyTitleFromText('* 推开木门\n正文。'), '推开木门')
  assert.equal(storyTitleFromText('啊'), '', 'single noisy character is not a title')
  assert.equal(storyTitleFromText('【背景历史】'), '', 'label-only content yields no title')
  assert.equal(storyTitleFromText('```\nconst x = 1\n```\n钟表铺'), '钟表铺', 'fenced code is skipped')
})

test('title derivation keeps UTF-8 byte limit and never splits a character', () => {
  const long = '暮色像一张旧底片慢慢显影出青石巷蜿蜒的轮廓与檐角的雨声以及远处的汽笛'
  const title = storyTitleFromText(long)
  assert.ok(title.length > 0)
  assert.ok(byteLength(title) <= 40, `title is ${byteLength(title)} bytes`)
  assert.equal(Buffer.from(title, 'utf8').toString('utf8'), title)
  assert.equal(byteLength(truncateUtf8(long, 7)), 6, 'only whole 3-byte characters fit in 7 bytes')
  assert.equal(normalizeStoryTitle('  「停在六点」  '), '「停在六点」')
  assert.equal(normalizeStoryTitle('a'.repeat(200)).length, 120)
})

test('host fallback reproduction identifies the legacy auto titles', () => {
  const multiline = '停在六点\n\n【时间与地点】南方海边小镇雾屿\n\n我推开钟表铺的门。'
  assert.equal(hostAutoTitle(multiline), '停在六点 【时间与地点】南方')
  assert.equal(looksAutoTitle('停在六点 【时间与地点】南方', { message: multiline }), true)
  assert.equal(looksAutoTitle('【背景历史｜作者原文】 三年', {}), true)
  // A clean explicit title matching the first line is kept, not treated as auto.
  assert.equal(looksAutoTitle('停在六点'), false)
  assert.equal(looksAutoTitle('停在六点', { message: multiline }), false)
  assert.equal(looksAutoTitle('雾屿旧事', {}), false)

  const opening = normalizeOpening({
    ...base,
    sections: { opening: '暮色像一张旧底片，慢慢显影出青石巷的轮廓。' },
  }, 'formal', parse)
  // Legacy host fallback title with a structural fragment is migrated.
  assert.equal(deriveStoryTitle({ title: '停在六点 【时间与地点】南方', opening, message: multiline }), '暮色像一张旧底片')
  // Host fallback title (40-byte cut of a long single-line paragraph) is migrated.
  const longLine = '梅雨季的傍晚，青石巷深处的旧书店「半日闲」刚送走最后一位客人。'
  assert.equal(looksAutoTitle(hostAutoTitle(longLine), { message: longLine }), true)
  assert.equal(hostAutoTitle(longLine), '梅雨季的傍晚，青石巷深处的')
  // Legacy 48-character cut of a long first line is migrated too.
  const veryLongLine = longLine + '檐下的风铃轻轻响了一声，她抬头看见门口那把湿透的旧雨伞，快步走进雨里。'
  assert.equal(looksAutoTitle(veryLongLine.slice(0, 48), { message: veryLongLine }), true)
  // Explicit author titles are kept.
  assert.equal(deriveStoryTitle({ title: '半日闲的旧书店', opening, message: multiline }), '半日闲的旧书店')
  // Placeholders and empty titles are derived from the opening.
  assert.equal(deriveStoryTitle({ title: '未命名故事', opening }), '暮色像一张旧底片')
  assert.equal(deriveStoryTitle({ title: '', opening }), '暮色像一张旧底片')
})

test('opening derivation prefers continuation, then raw prompt, then background', () => {
  const withAll = normalizeOpening({
    ...base,
    rawPrompt: '综合 Prompt 的开头。后文。',
    sections: {
      background: '背景历史的第一句。后文。',
      opening: '开场接续的第一句。后文。',
      placeTime: '2025-12-05 22:40｜澜川市老城区',
    },
  }, 'formal', parse)
  assert.equal(storyTitleFromOpening(withAll, { prologue: '前置剧情。' }), '开场接续的第一句')
  const rawOnly = normalizeOpening({ ...base, rawPrompt: '综合 Prompt 的开头。后文。' }, 'formal', parse)
  assert.equal(storyTitleFromOpening(rawOnly), '综合 Prompt 的开头')
  const backgroundOnly = normalizeOpening({ ...base, sections: { background: '背景历史的第一句。' } }, 'formal', parse)
  assert.equal(storyTitleFromOpening(backgroundOnly), '背景历史的第一句')
  assert.equal(storyTitleFromOpening({ sections: {}, rawPrompt: '' }, { prologue: '十年前的那个雨夜。' }), '十年前的那个雨夜')
})

test('pinStoryTitle pins through the public sessionTitle.rename API and keeps story.json in sync', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-r2-title-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const service = new RoleplayLabService(new Context(), { dataDir: join(root, 'data'), ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  const opening = normalizeOpening({ ...base, rawPrompt: '停在六点\n\n【时间与地点】南方海边小镇雾屿\n\n我推开钟表铺的门。' }, 'pure', parse)
  const created = await service.createStory({ title: '停在六点 【时间与地点】南方', mode: 'pure', opening })
  const storyId = created.story.id
  const session = { id: 's-title-1' }
  const host = { title: '停在六点 【时间与地点】南方', source: { kind: 'fallback' } }
  const renames = []
  service.ctx = {
    get: name => name === 'sessions'
      ? { get: id => (id === 's-title-1' ? session : undefined) }
      : name === 'sessionTitle'
        ? {
            get: live => (live === session ? { title: host.title, source: host.source } : undefined),
            rename: (live, title) => {
              renames.push({ id: live.id, title })
              host.title = title
              host.source = { kind: 'user' }
              return { title, source: host.source }
            },
          }
        : undefined,
    logger: { warn() {} },
  }
  const derived = deriveStoryTitle({ title: created.story.title, opening, message: opening.rawPrompt })
  assert.equal(derived, '停在六点')
  const pinned = service.pinStoryTitle('s-title-1', storyId, derived)
  assert.deepEqual(pinned, { available: true, title: '停在六点' })
  assert.deepEqual(renames, [{ id: 's-title-1', title: '停在六点' }])
  assert.equal(host.source.kind, 'user', 'host marks the title as author-pinned')
  assert.equal(service.storyMeta(storyId).title, '停在六点')
  // Calling again is idempotent: no second rename once the user-pinned title matches.
  assert.deepEqual(service.pinStoryTitle('s-title-1', storyId, derived), { available: true, title: '停在六点' })
  assert.equal(renames.length, 1)
})

test('nativeTitleForSession keeps provider titles and derives from opening text only for fallback titles', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-r2-title2-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const service = new RoleplayLabService(new Context(), { dataDir: join(root, 'data'), ruleIntegrity: 'production-r3' }, () => ({ active: [] }))
  await service.start()
  const session = { id: 's-title-2' }
  let host = { title: '停在六点 【时间与地点】南方', source: { kind: 'fallback' } }
  service.ctx = {
    get: name => name === 'sessions'
      ? { get: id => (id === 's-title-2' ? session : undefined) }
      : name === 'sessionTitle'
        ? { get: live => (live === session ? host : undefined), rename: () => { throw new Error('should not rename during title derivation') } }
        : undefined,
    logger: { warn() {} },
  }
  const text = '停在六点\n\n【时间与地点】南方海边小镇雾屿\n\n我推开钟表铺的门。'
  assert.equal(service.nativeTitleForSession('s-title-2', text), '停在六点')
  host = { title: '雾屿旧事', source: { kind: 'provider' } }
  assert.equal(service.nativeTitleForSession('s-title-2', text), '雾屿旧事')
  host = { title: '作者手动标题', source: { kind: 'user' } }
  assert.equal(service.nativeTitleForSession('s-title-2', text), '作者手动标题')
})
