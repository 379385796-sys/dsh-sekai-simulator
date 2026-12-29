/**
 * Stage 5 Round 2 · 夹具等价与来源核验（零 Provider）。
 *
 * 背景：历史原始夹具（probes/lib/bound.mjs、corpus/*.json、fixture/m8c-story-beats.json、
 * home/.../scene.json 与 captures/* wire）不在仓库，无法从 Git 历史恢复。本文件：
 *   1. 登记原始缺失与合成重建的界限，合成文件必须自带“非历史原件”披露；
 *   2. 证明 production-rule-fixture 并非缺失原件，而是基线 legacy-production-rules 的逐字节恢复；
 *   3. 用合成场景夹具经生产装配验证五字段/哈希/通信锚点（M8-G 原始 wire 逐字锚点仍缺失，显式 skip）；
 *   4. 用合成 bound/author 夹具经生产通信与认知链验证，并以篡改负例证明非恒真；
 *   5. 防止 scene-presentation 历史 wire 断言退回“缺件静默 continue 的零断言通过”。
 *
 * 本文件不声称任何合成数据等于历史原始字节。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { RoleplayLabService } from '../index.js'
import { captureCommunicationRequest, deriveCommunication, verifySceneAnchor } from '../communication.js'
import { deriveKnowledge } from '../store.js'
import { makeBoundEvent, authorFactEvent, CARDS } from '../../probes/lib/bound.mjs'

const ROOT = join(import.meta.dirname, '..', '..')
const sha = value => createHash('sha256').update(value).digest('hex')
const readJson = relative => JSON.parse(readFileSync(join(ROOT, relative), 'utf8'))

const SYNTHETIC_JSON = [
  'corpus/cases.json',
  'corpus/natural-cases.json',
  'corpus/truth-conflict-extension.json',
  'fixture/m8c-story-beats.json',
  'fixture/m8h-scene.json',
]

const RULE_FILES = [
  '角色推演总则 v6.1.3.txt',
  '角色推演调用表 v1.6.1.txt',
  '纯角色推演指南 v1.1.5.txt',
  '纯角色推演调用表 v1.3.3.txt',
  '角色推演场景种子卡 v1.4.1.txt',
]

const WIRE_FILES = [
  'captures/m8f-first-beat-resume/wire-001.json',
  ...Array.from({ length: 8 }, (_, index) => `captures/m8g-continuity-real/wire-${String(index + 1).padStart(3, '0')}.json`),
]

const CARD_DEFS = [
  { id: 'shenzhou', name: '沈舟', goal: '让故事继续。' },
  { id: 'ilai', name: '伊莱', goal: '查清真相。' },
]

/** 独立临时数据目录的服务实例；不触碰 home/ 下任何既有故事。 */
async function makeService() {
  const ctx = new Context()
  class Sessions extends Service {
    constructor(c) { super(c, 'sessions') }
    get() { return undefined }
    list() { return [] }
  }
  new Sessions(ctx)
  const dataDir = mkdtempSync(join(tmpdir(), 'sekai-r2-fx-'))
  const service = new RoleplayLabService(ctx, { dataDir, contextLifecycle: true }, () => ({ active: [] }))
  service.sessionPreset = () => ({ available: true, preset: 'roleplay-lab' })
  await service.start()
  mkdirSync(join(dataDir, 'cards'), { recursive: true })
  for (const card of CARD_DEFS) {
    writeFileSync(join(dataDir, 'cards', `${card.id}.md`), `# 角色卡：${card.name}\n\n## 目标\n- ${card.goal}\n`, 'utf8')
  }
  service.reloadCards()
  return { service, dataDir }
}

// ── 1. 原始缺失 vs 合成重建的界限 ────────────────────────────────────────
test('R2-FX1 合成重建夹具带明确披露；原始 wire/home 场景缺失未被伪造', () => {
  const bound = readFileSync(join(ROOT, 'probes/lib/bound.mjs'), 'utf8')
  assert.ok(bound.includes('测试夹具'), 'bound.mjs 应声明为测试夹具')
  assert.ok(bound.includes('合成夹具'), 'bound.mjs 必须披露合成来源')
  assert.ok(bound.includes('不是历史原件'), 'bound.mjs 不得冒充历史原件')
  assert.ok(bound.includes('不声称复现历史字节'), 'bound.mjs 不得声称复现历史字节')

  for (const path of SYNTHETIC_JSON) {
    const fixture = readJson(path)
    assert.equal(typeof fixture._disclosure, 'string', `${path} 缺少 _disclosure`)
    assert.ok(fixture._disclosure.includes('非历史原件'), `${path} 披露必须标明非历史原件`)
    assert.ok(fixture._disclosure.includes('不可得') || fixture._disclosure.includes('不在树中'), `${path} 披露应说明原件不可得`)
  }

  // 历史 wire 与 home 场景从未被合成文件冒充：路径确实不存在。
  assert.equal(existsSync(join(ROOT, 'captures')), false, '原始 captures/ 缺失；如已恢复须更新本登记与 scene-presentation skip')
  assert.equal(
    existsSync(join(ROOT, 'home/roleplay-lab/stories/story-20261111084903-1eed71/scene.json')),
    false,
    '原始 home 场景缺失；如已恢复须更新登记',
  )

  // 合成 beat 列表只有编号，不冒充历史八拍内容；合成场景夹具提供五字段契约形状。
  assert.deepEqual(readJson('fixture/m8c-story-beats.json').beats, [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ n })))
  const scene = readJson('fixture/m8h-scene.json')
  for (const key of ['time', 'location', 'light', 'sound']) assert.equal(typeof scene[key], 'string')
  assert.ok(Array.isArray(scene.present) && scene.present.length > 0)
})

// ── 2. production-rule-fixture 是基线规则的逐字节恢复 ────────────────────
const localRuleFixture = join(ROOT, 'production-rule-fixture')
test('R2-FX2 production-rule-fixture 与 legacy-production-rules 逐字节等价，manifest 自洽', { skip: existsSync(localRuleFixture) ? false : '本地作者规则夹具 production-rule-fixture 为 gitignored 工作区材料，不在公开仓库分发' }, () => {
  const fixtureDir = localRuleFixture
  const legacyDir = join(ROOT, 'legacy-production-rules')
  assert.ok(existsSync(fixtureDir), 'production-rule-fixture 应在工作区（本地测试夹具，gitignored）')
  const manifest = readJson('production-rule-fixture/manifest.json')
  assert.equal(manifest.id, 'author-production-2026-11-03')
  assert.equal(manifest.files.length, 5)
  assert.deepEqual(manifest.modes.map(mode => mode.id).sort(), ['formal', 'pure'])

  for (const name of ['manifest.json', ...RULE_FILES]) {
    const restored = readFileSync(join(fixtureDir, name))
    const baseline = readFileSync(join(legacyDir, name))
    assert.equal(sha(restored), sha(baseline), `${name} 必须与基线 legacy-production-rules 逐字节相同`)
    assert.ok(restored.equals(baseline), `${name} 字节内容必须一致`)
  }

  for (const entry of manifest.files) {
    const text = readFileSync(join(fixtureDir, entry.path), 'utf8')
    assert.equal(sha(text), entry.sha256, `${entry.path} sha256 与 manifest 一致`)
    assert.equal(text.length, entry.chars, `${entry.path} chars 与 manifest 一致`)
    assert.equal(text.split('\n').length, entry.lines, `${entry.path} lines 与 manifest 一致`)
  }

  // triage 曾称该夹具带 `_disclosure`；实际没有。其来源由与 git 基线
  // legacy-production-rules 逐字节相等证明，本测试与报告如实记录这一点。
  assert.equal('_disclosure' in manifest, false, 'manifest 无 _disclosure；来源由 legacy-production-rules 逐字节相等证明')
})

// ── 3. 合成场景经生产装配（历史 wire 逐字锚点仍缺失，见 FX5/scene-presentation skip） ──
test('R2-FX3 合成场景经生产装配：五字段、sceneHash 与通信锚点成立（不是历史 wire 逐字证据）', async () => {
  const sceneFixture = readJson('fixture/m8h-scene.json')
  const { service } = await makeService()
  try {
    const created = await service.createStory({
      title: 'R2-FX 合成场景装配', mode: 'formal',
      cardIds: CARD_DEFS.map(card => card.id), viewpointCardId: 'ilai', playerCardId: 'shenzhou',
      stage2: { enabled: false },
    })
    const storyId = created.story.id
    assert.notEqual(storyId, 'story-20261111084903-1eed71', '不得冒充历史故事 id')
    await service.updateScene(storyId, {
      time: sceneFixture.time, location: sceneFixture.location, light: sceneFixture.light,
      sound: sceneFixture.sound, present: sceneFixture.present,
    })
    assert.equal(service.storyMeta(storyId).sceneVersion, 2, '作者写 scene 后版本应为 2')

    const parts = service.promptPartsForStory(storyId, {})
    assert.deepEqual(parts.scene.split('\n'), [
      `【场景：${storyId}｜版本 2｜时间 清晨｜地点 旧站台｜光 薄雾｜声 远处钟声｜在场 沈舟、伊莱】`,
      '时间：清晨', '地点：旧站台', '光：薄雾', '声：远处钟声', '在场：沈舟、伊莱',
    ])
    for (const [key, label] of [['time', '时间'], ['location', '地点'], ['light', '光'], ['sound', '声']]) {
      assert.ok(parts.scene.includes(`${label}：${sceneFixture[key]}`), `${label} 必须来自合成场景夹具`)
    }
    assert.ok(parts.scene.includes(`在场：${sceneFixture.present.join('、')}`))
    assert.equal(parts.meta.sceneHash, sha(parts.scene), 'sceneHash 必须只覆盖 sceneText')

    // 通信捕获链（生产函数）验证同一 sceneText 锚点；呈现层独立于 sceneText。
    const text = [parts.scenePresentation, parts.scene, parts.sceneNote, parts.state, parts.standing, parts.cognition, parts.memory]
      .filter(Boolean).join('\n\n')
    if (parts.scenePresentation) {
      assert.equal(parts.scene.includes(parts.scenePresentation), false, '呈现层不得混入 sceneText')
    }
    const scope = { sessionId: 'r2-fx-session', turn: 1 }
    const message = {
      id: 'owned-r2-fx', role: 'user',
      source: {
        kind: 'roleplay-lab/context', version: 1, sessionId: scope.sessionId, storyId,
        textHash: sha(text), storyVersion: parts.evidenceInputs.story.sceneVersion,
        frames: [{ name: 'state', chars: parts.state.length, hash: sha(parts.state) }],
      },
      content: [{ type: 'text', text }],
    }
    const request = captureCommunicationRequest({
      parts, messages: [message], packet: { scope, boundary: { nativeSeq: 1, ledgerSeq: 0 } },
    })
    assert.ok(request, '合成场景装配出的通信请求必须可被生产链捕获')
    assert.equal(request.sceneText, parts.scene)
    assert.equal(request.sceneHash, sha(parts.scene))
    assert.equal(verifySceneAnchor(request).ok, true, 'sceneAnchor 必须可验证')
    // 合成场景夹具不是历史 M8-G wire；历史逐字比对在 scene-presentation 中显式 skip。
    assert.equal(parts.scene.includes('story-20261111084903-1eed71'), false)
  } finally {
    await service.stop?.()
  }
})

// ── 4. 合成 bound/author 夹具经生产链验证（含篡改负例） ──────────────────
test('R2-FX4 合成 bound 夹具经生产通信/认知链验证；篡改后不再是有效听闻', () => {
  const body = '许诚对叶宁说：“明天改走东侧路线，通知码是石径九。”'
  const { event, nativeEvents } = makeBoundEvent({ storyId: 's', body, present: ['许诚', '叶宁'] })
  assert.equal(event.kind, 'turn')
  assert.equal(event.evidence.communication.status, 'bound')
  assert.equal(verifySceneAnchor(event.evidence.communication.request).ok, true)

  const derived = deriveCommunication(event, { nativeEvents })
  assert.equal(derived.status, 'accepted-hearing')
  assert.deepEqual(derived.heard.map(h => ({ speaker: h.speakerId, who: h.characterId, text: h.proposition })), [
    { speaker: 'xu', who: 'ye', text: '明天改走东侧路线，通知码是石径九。' },
  ])
  assert.equal(derived.heard[0].semanticAuthority, 'reported-utterance-not-world')

  // 认知派生：听闻成为 perception，而不是世界事实。
  const knowledge = deriveKnowledge([event], { cards: CARDS })
  assert.ok(knowledge.perceptions.some(p => p.via === 'heard' && p.proposition === '明天改走东侧路线，通知码是石径九。'))
  assert.equal(knowledge.facts.length, 0, '听闻不得直接变成世界事实')

  // 负例：篡改请求记录 → 封印/来源不匹配，听闻为空；证明上述断言不是恒真。
  const tampered = structuredClone(event)
  tampered.evidence.communication.request.scene.present.push('坏')
  const rejected = deriveCommunication(tampered, { nativeEvents })
  assert.equal(rejected.status, 'unavailable')
  assert.deepEqual(rejected.heard, [])

  // 作者事实夹具同样经生产 deriveKnowledge 生效，秘密范围保留。
  const factKnowledge = deriveKnowledge([
    authorFactEvent({ proposition: '明天改走东侧路线，通知码是石径九。', secretFrom: ['ye'] }),
  ], { cards: CARDS })
  assert.deepEqual(factKnowledge.facts.map(f => ({ proposition: f.proposition, secretFrom: f.secretFrom })), [
    { proposition: '明天改走东侧路线，通知码是石径九。', secretFrom: ['ye'] },
  ])
})

// ── 5. 历史 wire 锚点只能以显式 skip 登记缺失 ─────────────────────────────
test('R2-FX5 原始 wire 缺失时 scene-presentation 显式 skip，不再以静默 continue 制造空转通过', () => {
  const source = readFileSync(join(ROOT, 'source/test/scene-presentation.test.mjs'), 'utf8')
  assert.equal(/if\s*\(!real\)\s*continue/.test(source), false, '缺件不得静默 continue 跳过全部断言')
  assert.ok(/skip:\s*missingWireFiles\.length/.test(source), '原始 wire 缺失时必须以 Node test skip 计入 skipped')
  assert.ok(/原始证据缺失/.test(source), 'skip 原因必须标明原始证据缺失')

  const missing = WIRE_FILES.filter(path => !existsSync(join(ROOT, path)))
  if (missing.length > 0) {
    assert.equal(missing.length, WIRE_FILES.length, '已知历史 wire 缺失清单为 9 份；若部分出现须重新核对登记')
  }
})
