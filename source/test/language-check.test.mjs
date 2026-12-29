import test from 'node:test'
import assert from 'node:assert/strict'
import { checkDeliveryLanguage } from '../language-check.js'

test('LANG-1 假名/外文只告警，不修改正文', () => {
  const input = '她低声说：“おはよう，OK，明天见。”'
  const result = checkDeliveryLanguage(input)
  assert.equal(result.summary.modified, false)
  assert.equal(result.summary.kanaFindings, 1)
  assert.ok(result.warnings.some(item => item.code === 'language-kana' && item.evidence.includes('お')))
  assert.ok(result.warnings.some(item => item.code === 'language-foreign' && item.evidence.includes('OK')))
  // 原始文本未变（函数无副作用）
  assert.equal(input, '她低声说：“おはよう，OK，明天见。”')
})

test('LANG-2 干净简体中文零告警', () => {
  const result = checkDeliveryLanguage('她把门推开，雨声比刚才更近了一些。')
  assert.equal(result.warnings.length, 0)
  assert.equal(result.summary.kanaFindings, 0)
  assert.equal(result.summary.foreignFindings, 0)
})

test('LANG-3 显式例外与工程材料（URL/代码/路径）不误报', () => {
  const input = '作者指定保留“おはよう”与 Sakura 原文；参见 https://example.com/path 和 `const x = 1`。'
  const result = checkDeliveryLanguage(input, { exceptions: ['おはよう', 'Sakura'] })
  assert.equal(result.summary.kanaFindings, 0)
  assert.equal(result.summary.foreignFindings, 0)
  const code = checkDeliveryLanguage('运行 `sekai_material_search` 后读取 C:\\notes\\card.md，见 https://example.com/abc。')
  assert.equal(code.summary.foreignFindings, 0)
})

test('LANG-4 allowKana / allowForeign 仅显式整体豁免，仍返回统计', () => {
  const result = checkDeliveryLanguage('“はい” 与 hello', { allowKana: true, allowForeign: true })
  assert.equal(result.warnings.length, 0)
  assert.equal(result.summary.allowKana, true)
  assert.equal(result.summary.allowForeign, true)
})
