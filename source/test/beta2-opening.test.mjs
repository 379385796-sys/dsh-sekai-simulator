import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { journeyUserMessage, normalizeOpening } from '../opening-materials.js'

const parse = (name, text) => text
const base = { continuation: '', files: [], viewpoint: '', rawPrompt: '', sections: {}, settings: {}, attachments: [] }

test('BETA2-O1 comprehensive Prompt and sections retain original text without mechanical repetition', () => {
  const opening = normalizeOpening({ ...base, rawPrompt: '完整旧 Prompt', sections: { background: '过去', opening: '现在', specialWorld: '原作优先' } }, 'formal', parse)
  assert.equal(opening.schema, 2)
  const text = journeyUserMessage('过去', '现在', opening)
  assert.deepEqual(text.split('\n\n'), ['完整旧 Prompt', '【背景历史｜作者原文】\n过去', '【开场｜作者原文】\n现在', '【特殊世界补充｜作者原文】\n原作优先'])
  assert.equal(opening.settings.worldText, '原作优先')
})

test('BETA2-O2 pure has no default viewpoint; formal identity is explicitly aligned', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sekai-beta2-opening-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const service = new RoleplayLabService(new Context(), { dataDir: join(root, 'data'), ruleIntegrity: 'production-beta1' }, () => ({ active: [] }))
  await service.start()
  service.deployDefaultRules()
  const opening = normalizeOpening({ ...base, rawPrompt: '故事', sections: {} }, 'pure', parse)
  const pure = await service.createStory({ title: 'pure', mode: 'pure', opening })
  assert.equal(pure.story.viewpointCardId, null)
  assert.equal(pure.story.playerCardId, null)
  const file = { name: '我_角色卡.md', source: 'fixture', kind: 'character', text: '# 我\n', sha256: '' }
  const { createHash } = await import('node:crypto'); file.sha256 = createHash('sha256').update(file.text).digest('hex')
  const formal = await service.createStory({ title: 'formal', mode: 'formal', opening: normalizeOpening({ ...base, files: [file], viewpoint: file.sha256 }, 'formal', parse) })
  assert.equal(formal.story.viewpointCardId, formal.story.playerCardId)
})

test('BETA2-O3 image bytes are sealed for native attachments and invalid images fail closed', () => {
  const data = Buffer.from('small-image').toString('base64')
  const opening = normalizeOpening({ ...base, attachments: [{ type: 'image', mediaType: 'image/png', data, name: 'reference.png', note: '参考' }] }, 'formal', parse)
  assert.equal(opening.attachments[0].mediaType, 'image/png')
  assert.ok(opening.attachments[0].sha256)
  const withNote = normalizeOpening({ ...base, attachments: [{ type: 'image', mediaType: 'image/png', data, name: 'reference.png', note: '图中文字仅供参考', section: 'background' }] }, 'formal', parse)
  const text = journeyUserMessage('', '', withNote)
  assert.match(text, /图中文字仅供参考/)
  assert.match(text, /归属：背景历史/)
  assert.throws(() => normalizeOpening({ ...base, attachments: [{ type: 'image', mediaType: 'text/plain', data }] }, 'formal', parse), /图片格式/)
})
