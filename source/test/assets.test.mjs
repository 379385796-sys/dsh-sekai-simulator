/**
 * 外部资料层测试：逐字加载、完整性校验、缓存失效。
 * 关键点：插件只读，任何情况下都不能改动作者原文。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'

import { AssetStore, MAX_ASSET_BYTES, assetHeader, loadAsset, sha256, verifyAsset } from '../assets.js'

const root = mkdtempSync(join(tmpdir(), 'rp-lab-assets-'))
after(() => rmSync(root, { recursive: true, force: true }))

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(root, 'case-'))
})

const SAMPLE = '【质感指南】\r\n一、镜头与节奏\r\n雨声先于人物出现。\r\n'

describe('加载外部资料', () => {
  it('逐字加载，保留换行与末尾空行', () => {
    const file = join(dir, 'texture.txt')
    writeFileSync(file, SAMPLE, 'utf8')
    const asset = loadAsset(file)
    assert.equal(asset.raw, SAMPLE)
    assert.equal(asset.chars, SAMPLE.length)
    assert.equal(asset.lines, 4)
    assert.equal(asset.sha256, sha256(SAMPLE))
    assert.equal(readFileSync(file, 'utf8'), SAMPLE)
  })

  it('文件消失报 missing，不返回空资料', () => {
    assert.throws(() => loadAsset(join(dir, 'nope.txt')), (error) => error.code === 'missing')
  })

  it('目录不是资料', () => {
    const sub = join(dir, 'folder')
    mkdirSync(sub)
    assert.throws(() => loadAsset(sub), (error) => error.code === 'not-file')
  })

  it('超过上限拒绝读取', () => {
    const file = join(dir, 'big.txt')
    writeFileSync(file, 'x'.repeat(MAX_ASSET_BYTES + 10), 'utf8')
    assert.throws(() => loadAsset(file), (error) => error.code === 'too-large')
  })

  it('空路径报错', () => {
    assert.throws(() => loadAsset(''), (error) => error.code === 'empty')
  })

  it('相对路径拒绝，避免工作目录变化导致加载到错误文件', () => {
    assert.throws(() => loadAsset('assets/texture.txt'), (error) => error.code === 'not-absolute')
  })
})

describe('完整性校验', () => {
  it('文件未变时 intact=true', () => {
    const file = join(dir, 'g.txt')
    writeFileSync(file, SAMPLE, 'utf8')
    const asset = loadAsset(file)
    const status = verifyAsset({ path: file, sha256: asset.sha256, chars: asset.chars, enabled: true })
    assert.equal(status.intact, true)
    assert.equal(status.enabled, true)
    assert.equal(status.current.chars, SAMPLE.length)
  })

  it('文件被改动后 intact=false，但仍报告当前内容', () => {
    const file = join(dir, 'g.txt')
    writeFileSync(file, SAMPLE, 'utf8')
    const asset = loadAsset(file)
    writeFileSync(file, `${SAMPLE}追加一行`, 'utf8')
    const status = verifyAsset({ path: file, sha256: asset.sha256, chars: asset.chars, enabled: true })
    assert.equal(status.intact, false)
    assert.equal(status.current.chars, SAMPLE.length + 4)
    assert.notEqual(status.current.sha256, asset.sha256)
  })

  it('文件被删除时给出错误而不是抛异常', () => {
    const file = join(dir, 'gone.txt')
    writeFileSync(file, SAMPLE, 'utf8')
    const asset = loadAsset(file)
    unlinkSync(file)
    const status = verifyAsset({ path: file, sha256: asset.sha256, chars: asset.chars, enabled: true })
    assert.equal(status.intact, false)
    assert.match(String(status.error), /不存在/)
  })

  it('未配置时返回 configured=false', () => {
    assert.deepEqual(verifyAsset(undefined), { configured: false, enabled: false })
  })
})

describe('资料缓存', () => {
  it('同路径每次取值都反映当前原文（即使 mtime/大小被恢复）', () => {
    const file = join(dir, 'c.txt')
    writeFileSync(file, 'abcd', 'utf8')
    const initial = statSync(file)
    const store = new AssetStore()
    const first = store.get(file)
    writeFileSync(file, 'wxyz', 'utf8') // 字节数不变
    utimesSync(file, initial.atime, initial.mtime) // 模拟外部工具保留时间戳
    const second = store.get(file)
    assert.equal(first.raw, 'abcd')
    assert.equal(second.raw, 'wxyz')
    assert.notEqual(second.sha256, first.sha256)
  })
})

describe('资料头', () => {
  it('头里带哈希、字符数与来源，正文紧随其后', () => {
    const file = join(dir, 'h.txt')
    writeFileSync(file, '正文', 'utf8')
    const asset = loadAsset(file)
    const header = assetHeader('电影化写作质感指南', asset)
    assert.match(header, /【资料：电影化写作质感指南｜sha256:/)
    assert.match(header, /字符数:2/)
    assert.match(header, /来源:/)
    assert.ok(`${header}\n${asset.raw}`.endsWith('正文'))
  })
})
