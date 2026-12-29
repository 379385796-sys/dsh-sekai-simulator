import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSceneAnchor, verifySceneAnchor } from '../communication.js'

test('B2 场景证据锚：结构化快照独立于展示文本，旧展示文本变化不影响证据', () => {
  const scene = { time: '夜', location: '宿舍', light: '台灯', sound: '雨声', present: ['高坂丽奈', '真由'] }
  const anchor = buildSceneAnchor(scene)
  const request = { scene, sceneAnchor: anchor, sceneText: '旧展示文本：在场：高坂丽奈、真由' }
  assert.equal(verifySceneAnchor(request).ok, true)
  // 只改展示文本（版本化渲染），证据锚仍成立：证明“证据锚 ≠ 展示/hash 文本”。
  request.sceneText = '新版展示：在场名单未列出'
  assert.equal(verifySceneAnchor(request).ok, true)
  // 结构化快照被改则证据锚失效，不用展示文本“补回”。
  assert.equal(verifySceneAnchor({ ...request, scene: { ...scene, present: ['高坂丽奈'] } }).ok, false)
  assert.equal(verifySceneAnchor({ ...request, scene: { ...scene, location: '走廊' } }).ok, false)
  // 篡改锚自身哈希/快照也必须拒绝。
  assert.equal(verifySceneAnchor({ ...request, sceneAnchor: { ...anchor, hash: 'bad' } }).ok, false)
  assert.equal(verifySceneAnchor({ ...request, sceneAnchor: { ...anchor, snapshot: { ...anchor.snapshot, present: [] } } }).ok, false)
  // 不同场景/版本产生不同锚。
  assert.notEqual(buildSceneAnchor({ ...scene, present: [] }).hash, anchor.hash)
  assert.equal(buildSceneAnchor(scene).hash, anchor.hash)
})

test('B2 旧请求无 anchor 时保持兼容读取路径，不把新展示字段当旧证据', () => {
  const legacy = { scene: { time: '夜', location: '宿舍', light: '', sound: '', present: [] }, sceneText: '时间：夜\n地点：宿舍\n光：未知\n声：未知\n在场：（无）' }
  assert.equal(verifySceneAnchor(legacy).ok, false)
  assert.equal(verifySceneAnchor(legacy).reason, 'scene-anchor-missing')
})
