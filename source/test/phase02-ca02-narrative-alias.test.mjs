import test from 'node:test'
import assert from 'node:assert/strict'

import { buildNarrativeFactDocs } from '../memory.js'
import { buildTurnEvent } from '../store.js'

test('CA-02: narrative chain recognizes the two-character short alias of a four-character name', () => {
  const cast = [
    { id: 'player', name: '高坂丽奈' },
    { id: 'lin', name: '林岚' },
    { id: 'npc', name: '佐藤美咲' },
  ]
  const text = '丽奈伸手把伞拿起来。美咲把书放下。林岚把伞往门边挪了半步。'
  const event = buildTurnEvent({
    storyId: 's1', sessionId: 'sess', turnSeq: 1, messageSeq: 1,
    assistantText: text, authorText: '',
  })
  event.id = 'e-000001'
  event.seq = 1
  event.status = 'committed'
  const { docs } = buildNarrativeFactDocs({
    events: [event], cast, authorAliases: ['你', '我'], playerCardId: 'player',
  })
  const joined = docs.map(doc => doc.text).join('')
  assert.equal(joined.includes('丽奈伸手把伞拿起来。'), false, '玩家控制句必须按短名识别并排除')
  assert.equal(joined.includes('美咲把书放下。'), true, '短 NPC 名不应导致叙述句丢失')
  assert.equal(joined.includes('林岚把伞往门边挪了半步。'), true)
})
