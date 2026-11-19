import { seedBinding } from './fixtures/seed-binding.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { savedWorldSummary, observedSidebarSummary } from '../story-sidebar.js'
import { readWorld, WORLD_SCHEMA } from '../world.js'

const time = { mode: 'dated', date: '2024-02-29', phase: 'evening', clock: '18:30' }
const places = [
  { id: 'city', name: '榆川市', kind: 'city' },
  { id: 'area', name: '西岸区', kind: 'area', parentId: 'city' },
  { id: 'room', name: '排练室', aliases: ['北窗房'], kind: 'room', parentId: 'area' },
]
const world = (more = {}) => readWorld(JSON.stringify({schema: WORLD_SCHEMA, version: 2, time, places, ...more}))

test('saved world uses the original calendar and place hierarchy, including time condition invalidation', () => {
  const summary = savedWorldSummary(world(), { location: '北窗房' }, [])
  assert.equal(summary.weekday, '周四')
  assert.equal(summary.phaseLabel, '傍晚')
  assert.equal(summary.time.clock, '18:30')
  assert.deepEqual([summary.city,summary.area,summary.place], ['榆川市','西岸区','排练室'])
  const event = { kind: 'turn', authorScope: '第二天早上', evidence: { atState: { worldVersion: 2 } } }
  const later = savedWorldSummary(world(), { location:'北窗房' }, [event])
  assert.equal(later.time.date, time.date)
  assert.equal(later.temporalAnchorActive, false)
  const resolved = savedWorldSummary(world({version:3}), { location:'北窗房' }, [event])
  assert.equal(resolved.temporalAnchorActive, true)
})

test('unknown, invalid or equally matched place names supply no fabricated date, city or area', () => {
  const scalar = savedWorldSummary(readWorld(null), { location:'完全未知' }, [])
  assert.equal(scalar.time.date,null)
  assert.equal(scalar.weekday,null)
  assert.equal(scalar.city,null)
  const invalid = savedWorldSummary(readWorld('bad JSON'), { location:'北窗房' }, [])
  assert.equal(invalid.status,'invalid')
  assert.equal(invalid.temporalAnchorActive,null)
  const ambiguous = savedWorldSummary(world({places:[...places,{ id:'another', name:'北窗房', kind:'room'}]}), { location:'北窗房' }, [])
  assert.equal(ambiguous.ambiguousPlace,true)
  assert.equal(ambiguous.area,null)
})

test('request evidence must match both identities and actually contain each observed block', () => {
  const packet={ scope: {sessionId:'s1',storyId:'a',turn:3}, display:{status:'observed-request'},
    sources:[{kind:'observed-runtime-message',text:'prefix scene v1 suffix'},{kind:'assembled-frame', text:'world v1'}] }
  const assembly={ scene:'scene v1', worldContext:'world v1', meta:{storyId:'a',sceneVersion:1,worldVersion:1} }
  assert.equal(observedSidebarSummary(packet,assembly,'s2','a'),null)
  assert.equal(observedSidebarSummary(packet,assembly,'s1','b'),null)
  assert.deepEqual(observedSidebarSummary(packet,assembly,'s1','a'),{turn:3,sceneVersion:1,worldVersion:null,timeConditionsActive:null})
})

test('sidebar denies ordinary or rebound sessions, waits for the saved scene pair, and shares the Rewind marker', async () => {
  const ctx = new Context()
  const sessions = new Map()
  class Sessions extends Service {
    constructor(c) { super(c,'sessions') }
    get(id) { return sessions.get(id) }
  }
  new Sessions(ctx)
  const service = new RoleplayLabService(ctx,{dataDir:mkdtempSync(join(tmpdir(),'sekai-m12-2-'))},()=>({active:[]}))
  await service.start()
  const { story } = await service.createStory({ title:'test sidebar' })
  const events = []
  sessions.set('s1',{ header:{id:'s1',agentPreset:'standard'}, snapshotEvents:()=>events })
  await seedBinding(service, 's1',story.id)
  assert.equal(await service.storySidebar('s1'),null)
  sessions.get('s1').header.agentPreset='roleplay-lab'
  let release
  const hold = new Promise(resolve=>{release=resolve})
  const write = service.writeScene.bind(service)
  service.writeScene=async (...args)=>{await hold;return write(...args)}
  const updated=service.updateScene(story.id,{location:'排练室'})
  let read = false
  const sidebar = service.storySidebar('s1').then(data=>{read=true;return data})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(read,false)
  events.push({seq:10, type:'user/message',data:{source:{kind:'dsh-rewind'}}})
  release()
  await updated
  const result=await sidebar
  assert.equal(result.saved.scene.version,2)
  assert.equal(result.saved.scene.location,'排练室')
  assert.deepEqual(result.rewind,{seq:10})
  await assert.rejects(service.unbind('s1'), /已回退/)
  assert.equal(service.getBinding('s1').storyId, story.id)
})
