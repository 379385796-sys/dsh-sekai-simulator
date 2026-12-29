import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * Stage 3 P0-2：快照身份与 Fork 切点的可验证关联。
 *
 * 旧实现只看 stateVersion / sceneVersion（worldVersion 实际从未写入 story.json）
 * 并取目录名最新的一个；同版本下更晚创建的快照可能包含切点后的秘密、渠道消息
 * 等未来信息，却被静默当成切点快照复制进子线。
 *
 * 这里不改写快照文件本身，只在快照目录中增加 snapshot.json 清单：
 *  - inheritDigest 是快照“可继承内容”的 SHA-256（文件原始字节 + story 继承投影），
 *    生成时写入 turn.evidence.atState.inheritDigest；
 *  - ledgerSeq 标明快照是在账本哪一序号之后创建，供 cut 点过滤；
 *  - 选择时重新计算快照实际内容的摘要，防止清单与内容不一致。
 *
 * 没有摘要的历史轮次按保守规则处理：带身份清单的唯一旧候选必须能证明
 * ledgerSeq 早于切点且内容与清单一致；多个候选、过期候选或清单损坏一律要求确认。
 * **没有清单的旧快照不再因“唯一”而自动采用**：缺少账本序号与内容身份，无法证明
 * 它早于切点；调用方按缺失项要求作者确认，不得把同版本旧快照当作切点快照。
 */
export const SNAPSHOT_MANIFEST = 'snapshot.json'
export const SNAPSHOT_SCHEMA = 'sekai-snapshot/1'

// 与 fork-restore.js 的 CARRY 保持一致（快照中真正被恢复子线继承的文件）。
export const CARRY_FILES = [
  'state.md', 'scene.json', 'world.json', 'prologue.md', 'opening-materials.json',
  'dynamic-cards.json', 'character-state.json', 'channels.json',
]

// 内容摘要覆盖的可变继承文件。开局资料是创建时封存的不可变文件，且历史快照
// 可能有意不保存它（B2-023，恢复时用 openingHash 校验父文件同哈希后才复用）；
// 它的身份已经由 story 投影中的 openingHash 绑定，并由 restore 校验实际字节。
// 若把它计入摘要，带开局资料的正常故事会因快照缺该文件而永远无法匹配切点。
export const DIGEST_FILES = CARRY_FILES.filter(file => file !== 'opening-materials.json')

// 从快照 story.json 投影到子故事并参与“内容身份”的字段。
// 不包含 id/title/branchOf/nativeFork*/generation/cutoffSeq/ledgerSeq/lastTurnId/updatedAt 等
// 读取时会被重写或仅用于索引的字段。
export const INHERITED_STORY_FIELDS = [
  'rulePackId', 'ruleHash', 'ruleHashVersion', 'ruleBaselineStatus', 'openingHash',
  'authorControl', 'assets', 'prologueVersion', 'materialAdoptionVersion',
  'mode', 'cardIds', 'cardId', 'viewpointCardId', 'playerCardId',
  'stateVersion', 'sceneVersion',
]

const DIGEST_RE = /^[0-9a-f]{64}$/
const readJson = (path, fallback = null) => {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(item => (item === undefined ? null : canonicalize(item)))
  if (isObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      out[key] = canonicalize(value[key])
    }
    return out
  }
  return value
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value))
}

/** 只保留恢复子线时会继承的故事字段；stage2 去掉会被重写的 generation/cutoffSeq。 */
export function inheritedStoryProjection(story = {}) {
  const out = {}
  if (!isObject(story)) return out
  for (const key of INHERITED_STORY_FIELDS) {
    if (story[key] !== undefined) out[key] = story[key]
  }
  if (isObject(story.stage2)) {
    const stage2 = { ...story.stage2 }
    delete stage2.generation
    delete stage2.cutoffSeq
    delete stage2.branchId
    out.stage2 = stage2
  }
  return out
}

/**
 * 可继承内容摘要：可变继承文件原始字节 + material-receipts.json + story 继承投影。
 * opening-materials.json 不计入文件字节（不可变、历史快照可缺、由 openingHash 绑定）。
 * 同版本下内容不同的两个快照必定得到不同摘要。
 */
export function forkInheritDigest(storyDir, story = null) {
  const meta = story ?? readJson(join(storyDir, 'story.json'))
  if (!isObject(meta)) throw new Error('快照缺少可读的 story.json，无法计算内容身份')
  const hash = createHash('sha256')
  for (const file of [...DIGEST_FILES, 'material-receipts.json']) {
    const path = join(storyDir, file)
    hash.update(`file:${file}\0`)
    try {
      const bytes = readFileSync(path)
      hash.update(`present:${bytes.length}\0`)
      hash.update(bytes)
    } catch {
      hash.update('absent\0')
    }
  }
  hash.update('story\0')
  hash.update(canonicalJson(inheritedStoryProjection(meta)))
  return hash.digest('hex')
}

function worldVersionAt(dir) {
  const world = readJson(join(dir, 'world.json'), null)
  const version = Number(world?.version)
  return Number.isFinite(version) ? Math.max(0, Math.floor(version)) : 0
}

function manifestIsWellFormed(manifest) {
  return isObject(manifest)
    && manifest.schema === SNAPSHOT_SCHEMA
    && typeof manifest.inheritDigest === 'string' && DIGEST_RE.test(manifest.inheritDigest)
    && Number.isInteger(manifest.ledgerSeq) && manifest.ledgerSeq >= 0
    && Number.isFinite(Number(manifest.stateVersion))
    && Number.isFinite(Number(manifest.sceneVersion))
    && Number.isFinite(Number(manifest.worldVersion))
    && typeof manifest.createdAt === 'number' && Number.isFinite(manifest.createdAt)
}

/** 读取并校验清单；区分缺失与损坏，损坏的快照不能静默退化成旧快照。 */
export function readSnapshotManifest(dir) {
  const path = join(dir, SNAPSHOT_MANIFEST)
  if (!existsSync(path)) return { status: 'absent', manifest: null }
  const manifest = readJson(path, null)
  if (!manifestIsWellFormed(manifest)) return { status: 'invalid', manifest: null }
  return { status: 'ok', manifest }
}

/**
 * 在快照目录（已经复制完可继承文件）生成清单。摘要从落盘内容计算。
 * 调用方负责传入快照创建时的故事元数据和账本序号。
 */
export function writeSnapshotManifest(dir, { name = basename(dir), story = null, ledgerSeq = 0, now = Date.now() } = {}) {
  const meta = story ?? readJson(join(dir, 'story.json'))
  if (!isObject(meta)) throw new Error('快照缺少 story.json，无法建立身份清单')
  const manifest = {
    schema: SNAPSHOT_SCHEMA,
    name,
    createdAt: Number(now) || Date.now(),
    ledgerSeq: Number.isInteger(Number(ledgerSeq)) ? Math.max(0, Number(ledgerSeq)) : 0,
    stateVersion: Number(meta.stateVersion) || 0,
    sceneVersion: Number(meta.sceneVersion) || 0,
    worldVersion: worldVersionAt(dir),
    prologueVersion: Number(meta.prologueVersion) || 0,
    materialAdoptionVersion: Number(meta.materialAdoptionVersion) || 0,
    mode: typeof meta.mode === 'string' ? meta.mode : null,
    inheritDigest: forkInheritDigest(dir, meta),
  }
  writeFileSync(join(dir, SNAPSHOT_MANIFEST), JSON.stringify(manifest, null, 2) + '\n')
  return manifest
}

function manifestConsistentWith(candidate) {
  const { story, manifestRead } = candidate
  if (manifestRead.status !== 'ok') return null
  const manifest = manifestRead.manifest
  if (Number(manifest.stateVersion) !== Number(story.stateVersion)) return null
  if (Number(manifest.sceneVersion) !== Number(story.sceneVersion)) return null
  // story.json 本身不会保存 worldVersion；以清单为准，旧快照以 world.json 为准。
  return manifest
}

/** 列出结构上可用（story/state/scene 齐全）的快照目录，不按版本过滤。 */
function listSnapshotDirs(parentDir) {
  const root = join(parentDir, 'snapshots')
  if (!existsSync(root)) return { status: 'absent', candidates: [] }
  let entries
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return { status: 'unreadable', candidates: [] } }
  const candidates = []
  for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const dir = join(root, entry.name)
    const story = readJson(join(dir, 'story.json'), null)
    if (!isObject(story)) continue
    if (!existsSync(join(dir, 'state.md')) || !existsSync(join(dir, 'scene.json'))) continue
    candidates.push({
      dir, name: entry.name, story,
      manifestRead: readSnapshotManifest(dir),
      worldVersion: worldVersionAt(dir),
    })
  }
  return { status: 'ok', candidates }
}

function versionMatches(candidate, atState) {
  if (Number(candidate.story.stateVersion) !== Number(atState.stateVersion)) return false
  if (Number(candidate.story.sceneVersion) !== Number(atState.sceneVersion)) return false
  const wantWorld = atState.worldVersion
  if (wantWorld !== undefined && wantWorld !== null && Number.isFinite(Number(wantWorld))) {
    const manifest = candidate.manifestRead.status === 'ok' ? candidate.manifestRead.manifest : null
    const actualWorld = manifest ? Number(manifest.worldVersion) : candidate.worldVersion
    if (Number(actualWorld) !== Number(wantWorld)) return false
  }
  return true
}

function selected(candidate, mode, note, extra = {}) {
  return {
    status: 'selected',
    snapshot: candidate.dir,
    name: candidate.name,
    mode,
    manifest: candidate.manifestRead.status === 'ok' ? candidate.manifestRead.manifest : null,
    candidates: extra.candidates ?? [candidate.name],
    note,
  }
}

function none(reason, candidates, note) {
  return {
    status: 'none',
    snapshot: null,
    name: null,
    mode: null,
    manifest: null,
    reason,
    candidates,
    note,
  }
}

/** 把选择失败原因映射到调用方用于确认提示的缺失项名称。 */
export function snapshotMissingCode(reason) {
  if (reason === 'ambiguous') return 'snapshot-ambiguous'
  if (['identity-mismatch', 'manifest-invalid', 'cutoff-unproven', 'cutoff-unavailable', 'legacy-unverified'].includes(reason)) return 'snapshot-identity-unverified'
  return 'state-scene-snapshot'
}

/**
 * 选择切点对应的快照。
 *
 * atState 有 inheritDigest（新轮次）时：
 *  - 只选清单摘要与 atState.inheritDigest 相同、重新计算的实际内容摘要也相同、
 *    且 manifest.ledgerSeq <= 切点账本序号的候选；
 *  - 多个候选都满足上述条件时视为同一可继承内容，取最新清单；
 *  - 没有匹配时失败，绝不退回“同版本取最新”。
 *
 * atState 无 inheritDigest（历史轮次）时：
 *  - 同版本同场景只允许唯一候选；
 *  - 带清单的候选要求 ledgerSeq 严格小于切点账本序号且内容与清单一致；
 *  - 多个候选、清单损坏、序号无法证明都返回失败（要求作者确认），不静默选最新；
 *  - **无清单的旧快照一律失败**（`legacy-unverified`），因为缺少 ledgerSeq/摘要，
 *    “同版本唯一”并不能证明它属于该切点，不能自动恢复。
 */
export function selectSnapshot(parentDir, atState = {}, options = {}) {
  const atDigest = typeof atState?.inheritDigest === 'string' && DIGEST_RE.test(atState.inheritDigest) ? atState.inheritDigest : null
  if (atState?.inheritDigest !== undefined && atState?.inheritDigest !== null && !atDigest) {
    return none('manifest-invalid', [], '切点 atState 的内容摘要格式无效，不能选择快照。')
  }
  const cutoff = Number.isInteger(Number(options.cutoffLedgerSeq)) && Number(options.cutoffLedgerSeq) >= 0
    ? Number(options.cutoffLedgerSeq)
    : null
  const listed = listSnapshotDirs(parentDir)
  if (listed.status === 'absent') return none('snapshots-absent', [], '父故事没有历史快照目录。')
  if (listed.status === 'unreadable') return none('snapshots-unreadable', [], '父故事快照目录不可读。')

  // 版本/场景先筛；后续的身份判断只在这些候选里进行。
  if (!Number.isFinite(Number(atState?.stateVersion)) || !Number.isFinite(Number(atState?.sceneVersion))) {
    return none('atstate-incomplete', [], '切点缺少 stateVersion/sceneVersion，不能选择快照。')
  }
  const versionCandidates = listed.candidates.filter(candidate => versionMatches(candidate, atState))
  const versionNames = versionCandidates.map(candidate => candidate.name)

  if (atDigest) {
    if (cutoff === null) return none('cutoff-unavailable', versionNames, '切点缺少账本序号，无法证明快照属于该切点。')
    if (!versionCandidates.length) return none('snapshots-absent', [], '没有与切点版本一致的历史快照。')
    const matched = []
    for (const candidate of versionCandidates) {
      const manifest = manifestConsistentWith(candidate)
      if (!manifest || manifest.inheritDigest !== atDigest) continue
      // 摘要覆盖快照的可变继承内容与 story 继承投影（含人物状态、渠道、回执）；
      // 同时账本序号必须不晚于切点，防止把切点之后的快照当成切点快照。
      // 不可变开局资料不计入摘要，其身份由继承投影的 openingHash 绑定。
      if (!(Number(manifest.ledgerSeq) <= cutoff)) continue
      let actual = null
      try { actual = forkInheritDigest(candidate.dir, candidate.story) } catch { actual = null }
      if (actual !== atDigest) continue
      matched.push(candidate)
    }
    if (!matched.length) {
      return none('identity-mismatch', versionNames, '同版本快照的内容身份与切点 atState 不一致；不能使用同版本的更晚快照。')
    }
    matched.sort((a, b) => {
      const at = a.manifestRead.manifest.createdAt - b.manifestRead.manifest.createdAt
      return at !== 0 ? at : a.name.localeCompare(b.name)
    })
    const chosen = matched.at(-1)
    return selected(chosen, 'digest', matched.length > 1
      ? '多个同版本快照的可继承内容摘要与切点一致；按清单时间取最新一份。'
      : '快照清单与切点的内容摘要、版本及账本序号一致。', { candidates: matched.map(item => item.name) })
  }

  // 旧轮次或旧快照：无摘要可核验，只允许唯一候选，且带清单时账本序号必须可证明。
  if (!versionCandidates.length) return none('snapshots-absent', [], '没有与切点版本一致的历史快照。')
  if (versionCandidates.length > 1) {
    return none('ambiguous', versionNames, '同版本存在多个历史快照，旧轮次没有内容摘要可判定哪一个属于切点。')
  }
  const only = versionCandidates[0]
  const manifestRead = only.manifestRead
  if (manifestRead.status === 'invalid') return none('manifest-invalid', versionNames, '唯一同版本快照的身份清单损坏，不能证明其内容属于切点。')
  if (manifestRead.status === 'ok') {
    const manifest = manifestConsistentWith(only)
    if (!manifest) return none('manifest-invalid', versionNames, '唯一同版本快照的故事版本与其身份清单不一致。')
    if (cutoff === null) return none('cutoff-unavailable', versionNames, '快照带身份清单但切点缺少账本序号，无法证明其早于切点。')
    if (!(Number(manifest.ledgerSeq) < cutoff)) {
      return none('cutoff-unproven', versionNames, '同版本快照创建于切点账本序号之后，不能证明它是切点快照。')
    }
    let actual = null
    try { actual = forkInheritDigest(only.dir, only.story) } catch { actual = null }
    if (actual !== manifest.inheritDigest) return none('manifest-invalid', versionNames, '唯一同版本快照的内容与其身份清单不一致。')
    return selected(only, 'legacy-manifest', '旧轮次无摘要；唯一同版本快照且清单内容与账本序号可核验。', { candidates: versionNames })
  }
  // 无清单即缺少 ledgerSeq 与内容摘要；同版本唯一并不能证明它早于切点，
  // 继续自动采用会把切点之后的同版本快照当作历史切点。
  return none('legacy-unverified', versionNames, '同版本只有一份无身份清单的旧快照，无法证明其账本切点；需要作者确认。')
}

/**
 * 兼容导出：只返回选中的快照目录或 null。
 * 不再静默选择最新的同版本快照；调用方需要区分缺失/歧义时使用 selectSnapshot。
 */
export function findSnapshot(parentDir, atState, options = {}) {
  const selection = selectSnapshot(parentDir, atState, options)
  return selection.status === 'selected' ? selection.snapshot : null
}
