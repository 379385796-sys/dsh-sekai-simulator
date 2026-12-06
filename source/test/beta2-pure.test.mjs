import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveMemoryAudience, classifyMemoryVisibility } from '../memory-visibility.js'

const cast = [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }]
const secretDoc = { id: 'secret', visibilityKind: 'asserted', knownBy: ['a'], secretFrom: ['b'], factBindings: [] }

test('BETA2-P1 pure has a determinate third-person narrator without inventing a player viewpoint', () => {
  const audience = resolveMemoryAudience({ story: { mode: 'pure', viewpointCardId: null }, scene: { present: ['甲', '乙'] }, cast })
  assert.equal(audience.determinate, true)
  assert.equal(audience.reason, 'third-person-narrator')
  assert.equal(audience.viewpointCardId, null)
  assert.equal(classifyMemoryVisibility(secretDoc, audience).verdict, 'redact')
  assert.equal(classifyMemoryVisibility(secretDoc, audience).reason, 'third-person-restricted-knowledge')
})

test('BETA2-P2 formal behavior and scene-unavailable fail closed remain unchanged', () => {
  const formal = resolveMemoryAudience({ story: { mode: 'formal', viewpointCardId: 'a' }, scene: { present: ['甲'] }, cast })
  assert.equal(formal.reason, 'viewpoint-resolved')
  assert.equal(classifyMemoryVisibility(secretDoc, formal).verdict, 'scope')
  const unavailable = resolveMemoryAudience({ story: { mode: 'pure', viewpointCardId: null }, scene: null, cast })
  assert.equal(unavailable.determinate, false)
  assert.equal(classifyMemoryVisibility(secretDoc, unavailable).reason, 'viewpoint-undetermined')
  const noFormalView = resolveMemoryAudience({ story: { mode: 'formal', viewpointCardId: null }, scene: { present: [] }, cast })
  assert.equal(noFormalView.determinate, false)
})
