#!/usr/bin/env node
// 包结构与运行时完整性检查（无第三方依赖，Windows/macOS/Linux 通用）。
// 用法：
//   node scripts/check-package.mjs                     # 检查仓库包结构
//   node scripts/check-package.mjs --dependencies-only # 仅检查依赖声明/锁文件/已安装环境一致性
//   node scripts/check-package.mjs --tarball x.tgz     # 额外检查发行包内容
import { readFileSync, existsSync, statSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { checkDependencyAlignment } from './check-dependencies.mjs';
import { scanReleaseEntries, envSecretValues, PUBLIC_HISTORICAL_IDS } from './release-scan.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const notes = [];
const ok = (msg) => notes.push(`  ok   ${msg}`);
const fail = (msg) => failures.push(msg);
let auditReport = null;
const dependencyResolution = {};

function readJson(rel) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return fail(`缺少文件：${rel}`), null;
  try {
    return JSON.parse(readFileSync(abs, 'utf8'));
  } catch (error) {
    return fail(`${rel} 不是合法 JSON：${error.message}`), null;
  }
}

const depsOnly = process.argv.includes('--dependencies-only');

// 0) 依赖版本一致性（T-04）：package.json <-> pnpm-lock.yaml <-> 已安装测试环境。
//    该检查与 check-dependencies.mjs 共用同一实现；发布构建在测试门禁前也会先执行它。
const dependencyCheck = checkDependencyAlignment({ root });
for (const note of dependencyCheck.notes) notes.push(note);
for (const failure of dependencyCheck.failures) fail(failure);
if (depsOnly) {
  report();
  process.exit(failures.length === 0 ? 0 : 1);
}

const pkg = readJson('package.json');
if (!pkg) {
  report();
  process.exit(1);
}

// 1) 组合包身份
if (pkg.name !== '@local/dsh-sekai-simulator') fail(`包名应为 @local/dsh-sekai-simulator，实际 ${pkg.name}`);
else ok('包名 @local/dsh-sekai-simulator');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? '')) fail(`version 不是合法 SemVer：${pkg.version}`);
else ok(`版本 ${pkg.version}`);
if (pkg.type !== 'module') fail('type 必须是 module（ESM 入口）');
if (pkg.dsh?.bundle?.patch !== './source/cordis.patch.yml') fail(`dsh.bundle.patch 指向异常：${JSON.stringify(pkg.dsh?.bundle)}`);
else ok('dsh.bundle.patch -> ./source/cordis.patch.yml');
if (!pkg.dsh?.client || pkg.dsh.client.platform !== 'web') fail('dsh.client.platform 必须是 web');
else ok(`dsh.client 声明 web，inject ${pkg.dsh.client.inject?.length ?? 0} 项`);
if (typeof pkg.engines?.dsh !== 'string' || pkg.engines.dsh.trim() === '') fail('engines.dsh 必须是非空字符串（版本准入依据）');
else ok(`engines.dsh = ${pkg.engines.dsh}`);
if (!pkg.peerDependencies?.['@deepseek-ai/cordis']) fail('缺少 @deepseek-ai/cordis peerDependency');
if (!pkg.peerDependencies?.['@deepseek-ai/dsh-llm']) fail('缺少 @deepseek-ai/dsh-llm peerDependency');
if (!pkg.peerDependencies?.['@deepseek-ai/dsh-home-paths']) fail('缺少 @deepseek-ai/dsh-home-paths peerDependency（运行时实际 import）');
else ok('peerDependencies 含 cordis / dsh-llm / dsh-home-paths');
// zod 声明版本由第 0 步与 pnpm-lock.yaml、node_modules/zod 对照检查（T-04）。
for (const required of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_LICENSES/zod-LICENSE', 'production-rules/manifest.json', 'production-world/manifest.json']) {
  if (!existsSync(join(root, required))) fail(`发布/回退必需文件缺失：${required}`);
  else ok(`存在 ${required}`);
}

// 1a) 依赖实际解析、许可证与第三方声明（A06）
const requireFromRoot = createRequire(join(root, 'package.json'));
try {
  const zodPkgPath = requireFromRoot.resolve('zod/package.json');
  const zodPkg = JSON.parse(readFileSync(zodPkgPath, 'utf8'));
  if (zodPkg.version !== pkg.dependencies?.zod) fail(`zod 实际安装版本 ${zodPkg.version} != 声明 ${pkg.dependencies?.zod}`);
  else ok(`依赖实际解析：zod@${zodPkg.version} -> ${relative(root, zodPkgPath)}`);
  const zod = await import('zod');
  const schema = zod.z.object({ label: zod.z.string().min(1), count: zod.z.number().int().nonnegative() });
  const good = schema.safeParse({ label: 'sekai', count: 2 });
  const bad = schema.safeParse({ label: '', count: -1 });
  if (!good.success || bad.success) fail('zod 运行时行为校验失败（实际解析到的依赖不可用）');
  else ok('zod 运行时实际导入并执行 object/string/number 校验通过');
  dependencyResolution.zod = { version: zodPkg.version, path: relative(root, zodPkgPath), kind: 'dependency', runtimeChecked: true };
} catch (error) {
  fail(`无法实际解析/导入 zod：${error instanceof Error ? error.message : String(error)}`);
}
for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
  try {
    const peerPath = requireFromRoot.resolve(`${name}/package.json`);
    const peerPkg = JSON.parse(readFileSync(peerPath, 'utf8'));
    if (peerPkg.version !== range) fail(`宿主 peer ${name} 实际安装 ${peerPkg.version}，与声明 ${range} 不一致`);
    dependencyResolution[name] = { version: peerPkg.version, path: relative(root, peerPath), kind: 'peer' };
  } catch (error) {
    fail(`宿主 peer ${name} 无法实际解析（需安装宿主 ${pkg.engines.dsh} 对应依赖）：${error instanceof Error ? error.message : String(error)}`);
  }
}
if (Object.keys(dependencyResolution).length) ok(`依赖/宿主 peer 实际解析 ${Object.keys(dependencyResolution).length} 项：${Object.entries(dependencyResolution).map(([name, info]) => `${name}@${info.version}`).join(', ')}`);

const licenseText = readFileSync(join(root, 'LICENSE'), 'utf8');
if (!/^MIT License\r?\n/.test(licenseText) || !licenseText.includes('Permission is hereby granted')) fail('LICENSE 不是完整 MIT 许可文本');
else if (!/Copyright \(c\) 2026 /.test(licenseText)) fail('LICENSE 缺少 2026 版权行');
else ok('LICENSE 为 MIT 许可（Copyright (c) 2026）');
const notices = readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
if (!notices.includes('zod') || !notices.includes('THIRD_PARTY_LICENSES/zod-LICENSE')) fail('THIRD_PARTY_NOTICES.md 未声明 zod 或 THIRD_PARTY_LICENSES/zod-LICENSE');
for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
  if (!notices.includes(`\`${name}\``) || !notices.includes(`| ${version} |`)) fail(`THIRD_PARTY_NOTICES.md 未记录依赖 ${name}@${version}`);
}
const bundledLicensePath = join(root, 'THIRD_PARTY_LICENSES', 'zod-LICENSE');
if (!existsSync(bundledLicensePath)) fail('缺少 THIRD_PARTY_LICENSES/zod-LICENSE');
else {
  const bundled = readFileSync(bundledLicensePath);
  const installedLicense = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].map((name) => join(root, 'node_modules', 'zod', name)).find((file) => existsSync(file));
  if (!installedLicense) fail('node_modules/zod 缺少许可证文件，无法核对第三方许可');
  else if (!bundled.equals(readFileSync(installedLicense))) fail('THIRD_PARTY_LICENSES/zod-LICENSE 与已安装 zod 的 LICENSE 不一致');
  else if (!/^MIT License/.test(bundled.toString('utf8'))) fail('THIRD_PARTY_LICENSES/zod-LICENSE 不是 MIT 文本');
  else ok(`THIRD_PARTY_LICENSES/zod-LICENSE 与已安装 zod@${dependencyResolution.zod?.version ?? '?'} 的 LICENSE 逐字节一致（${bundled.length} B）`);
}

// 2) 入口与 exports 目标必须存在
const targets = [];
if (typeof pkg.main === 'string') targets.push(pkg.main);
for (const [key, value] of Object.entries(pkg.exports ?? {})) {
  if (typeof value === 'string' && !value.includes('*')) targets.push(value);
  else if (typeof value === 'string') notes.push(`  note exports ${key} -> ${value}（通配，跳过存在性检查）`);
}
for (const rel of targets) {
  const abs = join(root, rel);
  if (!existsSync(abs)) fail(`exports/main 目标不存在：${rel}`);
}
ok(`exports/main 目标 ${targets.length} 个均存在`);

// 3) 图标 / locale / 客户端 bundle
if (!existsSync(join(root, 'source/sekai-ui/cover.webp'))) fail('icon 文件缺失：source/sekai-ui/cover.webp');
else ok('icon 文件存在（webp）');
if (!existsSync(join(root, 'source/locale/en.json'))) fail('locale/en.json 缺失');
const client = join(root, 'source/client.js');
if (!existsSync(client)) fail('source/client.js 缺失');
else {
  const head = readFileSync(client, 'utf8').slice(0, 400);
  if (!head.includes('window.__ModuleLoader__.load(')) fail('client.js 不是 dsh client module 格式（缺少 __ModuleLoader__.load）');
  else ok('client.js 为预构建 client module（无需构建步骤）');
}

// 4) patch 引用可解析
const patchPath = join(root, 'source/cordis.patch.yml');
if (!existsSync(patchPath)) fail('patch 文件缺失：source/cordis.patch.yml');
else {
  const patch = readFileSync(patchPath, 'utf8');
  const rows = [];
  let current = null;
  for (const line of patch.split(/\r?\n/)) {
    const idMatch = line.match(/^\s*-\s*id:\s*(\S+)\s*$/);
    if (idMatch) {
      current = { id: idMatch[1], name: null };
      rows.push(current);
      continue;
    }
    const nameMatch = line.match(/^\s*name:\s*'?([^'\s]+)'?\s*$/);
    if (nameMatch && current && current.name === null) current.name = nameMatch[1];
  }
  if (rows.length === 0) fail('patch 中未解析到 insert 行');
  for (const row of rows) {
    if (!row.name) {
      fail(`patch 行 ${row.id} 未解析到 name`);
      continue;
    }
    const own = row.name.match(/^(@local\/dsh-sekai-simulator)(\/.*)?$/);
    if (own) {
      const spec = own[2] ? `.${own[2]}` : '.';
      const target = pkg.exports?.[spec];
      if (!target) fail(`patch 行 ${row.id} 引用 ${row.name}，但 exports 缺少 ${spec}`);
      else if (!existsSync(join(root, target))) fail(`patch 行 ${row.id} -> ${target} 不存在`);
      else ok(`patch 行 ${row.id} -> ${row.name} (${target})`);
      continue;
    }
    if (row.name.startsWith('.') || row.name.startsWith('/') || isAbsolute(row.name)) {
      const abs = isAbsolute(row.name) ? row.name : resolve(dirname(patchPath), row.name);
      if (!existsSync(abs)) fail(`patch 行 ${row.id} 的路径不存在：${row.name}`);
      else ok(`patch 行 ${row.id} -> ${row.name}`);
      continue;
    }
    if (row.name.startsWith('@deepseek-ai/') || row.name.includes(':')) {
      ok(`patch 行 ${row.id} -> ${row.name}（宿主运行时提供）`);
      continue;
    }
    fail(`patch 行 ${row.id} 引用未知包：${row.name}`);
  }
  const declaredRulePolicy = (patch.split('ruleIntegrity:')[1] || '').trim().split(/[^A-Za-z0-9-]/)[0];
  if (!['production', 'production-beta1', 'production-r2', 'production-r3'].includes(declaredRulePolicy)) fail('patch 未声明受支持的 production 规则策略');
  else ok(`patch 声明 ${declaredRulePolicy}`);
}

// 5) 运行时 import 全部可解析
const sourceFiles = [];
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test' || entry.name === 'node_modules') continue;
      walk(abs);
    } else if (entry.isFile() && entry.name.endsWith('.js')) sourceFiles.push(abs);
  }
}
walk(join(root, 'source'));
const declared = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}),
  ...Object.keys(pkg.optionalDependencies ?? {}),
]);
let importCount = 0;
for (const file of sourceFiles) {
  if (file.endsWith(`${join('source', 'client.js')}`)) continue; // 浏览器预构建 bundle，由 __ModuleLoader__ 提供 react
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
    const spec = match[1];
    importCount += 1;
    if (spec.startsWith('node:') || spec.startsWith('.') || spec.startsWith('/')) {
      if (spec.startsWith('node:')) continue;
      const target = resolve(dirname(file), spec);
      if (!existsSync(target)) fail(`${relative(root, file)} 的相对 import 无法解析：${spec}`);
      continue;
    }
    if (!declared.has(spec)) fail(`${relative(root, file)} import 了未声明的包：${spec}`);
  }
}
ok(`扫描 ${sourceFiles.length} 个服务端模块、${importCount} 条 import，全部可解析`);

// 6) 生产规则包存在、schema 正确、逐文件哈希与内容约束
const ruleManifest = join(root, 'production-rules/manifest.json');
if (!existsSync(ruleManifest)) fail('production-rules/manifest.json 缺失');
else {
  const manifest = JSON.parse(readFileSync(ruleManifest, 'utf8'));
  const sha = createHash('sha256').update(readFileSync(ruleManifest)).digest('hex');
  ok(`生产规则清单 ${manifest.id}@${manifest.version}，schema ${manifest.schema}，manifest sha256 ${sha.slice(0, 12)}…`);
  if (manifest.schema !== 'sekai-rule-pack/2') fail(`生产规则清单 schema 应为 sekai-rule-pack/2，实际 ${manifest.schema}`);
  if (manifest.source?.manuscriptDistributed === false) ok('清单声明不随包分发研究原稿');
  else fail('清单缺少 manuscriptDistributed:false');
  const forbiddenNames = ['角色推演总则 v6.1.4.txt', '纯角色推演指南 v1.1.6.txt', '角色推演总则 v6.1.3.txt', '纯角色推演指南 v1.1.5.txt', '角色推演调用表 v1.6.1.txt', '纯角色推演调用表 v1.3.3.txt', '角色推演场景种子卡 v1.4.1.txt'];
  for (const file of manifest.files ?? []) {
    const abs = join(root, 'production-rules', file.path);
    if (!existsSync(abs)) { fail(`生产规则文件缺失：${file.path}`); continue; }
    const bytes = readFileSync(abs);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== file.sha256) fail(`生产规则文件哈希不一致：${file.path}`);
    const text = bytes.toString('utf8');
    if (text.charCodeAt(0) === 0xFEFF) fail(`生产规则文件不应带 BOM：${file.path}`);
    if (bytes.length !== Buffer.byteLength(text, 'utf8')) fail(`生产规则文件编码异常：${file.path}`);
    if (!text.endsWith('\n')) fail(`生产规则文件应以 LF 结尾：${file.path}`);
    if (forbiddenNames.some(name => text.includes(name))) fail(`生产规则文件含原稿文件名/旧原稿标题：${file.path}`);
    if (/必查（6\s*条|生成即写回|写回是锁|戏剧节点停止|停止分两级/u.test(text)) fail(`生产规则文件含已废弃机制：${file.path}`);
    if (file.chars !== text.length) fail(`生产规则字符数不一致：${file.path}`);
    if (text.includes('\r')) fail(`生产规则文件应为 LF：${file.path}`);
  }
  const names = (manifest.files ?? []).map(file => file.path).sort();
  if (JSON.stringify(names) !== JSON.stringify(['formal.runtime.txt', 'pure.runtime.txt', 'scene-seed.runtime.txt'])) fail('生产规则文件集应为 formal/pure/scene-seed 三个运行文件');
  else ok('生产运行文件 3 个（formal/pure/scene-seed），无原稿 TXT');
  const declared = new Set(['manifest.json', ...names]);
  for (const name of readdirSync(join(root, 'production-rules'))) if (!declared.has(name)) fail(`production-rules 含未声明文件：${name}`);
}

// 6a) 独立 World v0.5-R2 附录包（不修改 R3 production-rules）
const worldDir = join(root, 'production-world');
const worldManifestPath = join(worldDir, 'manifest.json');
if (!existsSync(worldManifestPath)) fail('production-world/manifest.json 缺失');
else {
  const bytes = readFileSync(worldManifestPath);
  const manifest = JSON.parse(bytes.toString('utf8'));
  const sha = createHash('sha256').update(bytes).digest('hex');
  ok(`世界附录清单 ${manifest.id}@${manifest.version}，schema ${manifest.schema}，manifest sha256 ${sha.slice(0, 12)}…`);
  if (manifest.schema !== 'sekai-world-addendum/1') fail('世界附录清单 schema 应为 sekai-world-addendum/1');
  if (manifest.sourceFrozenFile?.sha256 !== '6870e6ece8fa2954b321f638769373658bc39d68cc6614b832ce109a2113552f') fail('世界附录冻结源 SHA 与 R2 校正版不一致');
  const expectedWorldFiles = ['manifest.json', 'world.runtime.txt', 'bridge.runtime.txt', 'input-permission.runtime.txt'].sort();
  const names = readdirSync(worldDir).sort();
  if (JSON.stringify(names) !== JSON.stringify(expectedWorldFiles)) fail(`production-world 文件集应为 ${expectedWorldFiles.join(', ')}，实际 ${names.join(', ')}`);
  const sectionBlocks = [];
  for (const row of [...(manifest.files ?? [])].sort((a, b) => a.order - b.order)) {
    const abs = join(worldDir, row.path);
    if (!existsSync(abs)) { fail(`世界附录文件缺失：${row.path}`); continue; }
    const raw = readFileSync(abs);
    const actual = createHash('sha256').update(raw).digest('hex');
    if (actual !== row.sha256) fail(`世界附录文件哈希不一致：${row.path}`);
    const text = raw.toString('utf8');
    if (text.charCodeAt(0) === 0xFEFF || text.includes('\r')) fail(`世界附录文件应为无 BOM LF：${row.path}`);
    if (raw.length !== Buffer.byteLength(text, 'utf8')) fail(`世界附录文件编码异常：${row.path}`);
    if (row.chars !== text.replace(/\n+$/, '').length) fail(`世界附录字符数不一致：${row.path}`);
    if (row.section) sectionBlocks.push(`【文件：${row.id}｜版本 ${manifest.version}｜sha256:${actual}｜字符数:${row.chars}】\n${text.replace(/\n+$/, '')}`);
  }
  const sectionText = sectionBlocks.join('\n\n---\n\n');
  if (createHash('sha256').update(sectionText, 'utf8').digest('hex') !== manifest.sectionTextSha256) fail('世界附录 sectionTextSha256 不一致');
}

// 6b) 正式发行文档与白名单声明
for (const required of ['README.md', 'CHANGELOG.md', 'docs/INSTALL.zh-CN.md']) {
  if (!existsSync(join(root, required))) fail(`正式发行文档缺失：${required}`);
  else ok(`存在正式发行文档 ${required}`);
}

// 7) 可选：检查 tarball 内容
const tarballFlag = process.argv.indexOf('--tarball');
if (tarballFlag > 0) {
  const tgz = resolve(process.argv[tarballFlag + 1] ?? '');
  if (!existsSync(tgz)) fail(`tarball 不存在：${tgz}`);
  else {
    const buf = gunzipSync(readFileSync(tgz));
    const entries = [];
    const contents = new Map();
    // npm/pnpm pack 对 Unicode 长路径写 PAX 扩展头（type=x，path=...），
    // 紧随其后的普通头名字只是 PaxHeader 占位；不做还原会漏检这些文件。
    let paxPath = null;
    for (let offset = 0; offset + 512 <= buf.length; ) {
      const header = buf.subarray(offset, offset + 512);
      if (header.every((b) => b === 0)) break;
      const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
      const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
      const sizeOctal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
      const size = parseInt(sizeOctal || '0', 8) || 0;
      const type = String.fromCharCode(header[156] || 48);
      const body = buf.subarray(offset + 512, offset + 512 + size);
      const declared = prefix ? `${prefix}/${name}` : name;
      if (type === 'x' || type === 'g' || type === 'L') {
        if (type === 'L') paxPath = body.toString('utf8').replace(/\0.*$/, '');
        else {
          // PAX 记录格式： "<长度> <key>=<value>\n"
          let cursor = 0;
          while (cursor < body.length) {
            const end = body.indexOf(0x0a, cursor);
            if (end < 0) break;
            const record = body.subarray(cursor, end).toString('utf8');
            cursor = end + 1;
            const space = record.indexOf(' ');
            if (space < 0) continue;
            const pair = record.slice(space + 1);
            const eq = pair.indexOf('=');
            if (eq < 0) continue;
            if (pair.slice(0, eq) === 'path') paxPath = pair.slice(eq + 1);
          }
        }
        offset += 512 + Math.ceil(size / 512) * 512;
        continue;
      }
      const full = type === 'x' ? declared : (paxPath ?? declared);
      paxPath = null;
      entries.push(full);
      if (type === '0' || type === '\0') contents.set(full, body);
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    const must = [
      'package/package.json', 'package/source/index.js', 'package/source/client.js',
      'package/source/agent.js', 'package/source/cordis.patch.yml', 'package/source/deploy-production-rules.mjs',
      'package/source/sekai-ui/cover.webp', 'package/source/sekai-ui/portrait.webp', 'package/source/sekai-ui/scene.webp',
      'package/source/locale/en.json',
      'package/production-rules/manifest.json',
      'package/production-rules/formal.runtime.txt', 'package/production-rules/pure.runtime.txt',
      'package/production-rules/scene-seed.runtime.txt',
      'package/production-world/manifest.json', 'package/production-world/world.runtime.txt',
      'package/production-world/bridge.runtime.txt', 'package/production-world/input-permission.runtime.txt',
      'package/LICENSE',
      'package/THIRD_PARTY_NOTICES.md', 'package/THIRD_PARTY_LICENSES/zod-LICENSE',
      'package/README.md', 'package/CHANGELOG.md', 'package/docs/INSTALL.zh-CN.md',
    ];
    for (const name of must) if (!entries.includes(name)) fail(`tarball 缺少 ${name}`);
    // 正式安装包采用明确的发行白名单：白名单之外的文件一律拒绝，避免测试/夹具/诊断/历史材料入包。
    const allowedExact = new Set(must);
    const allowedFile = (name) => {
      if (allowedExact.has(name)) return true;
      if (!name.startsWith('package/')) return false;
      const rest = name.slice('package/'.length);
      if (rest.startsWith('source/')) {
        if (rest.startsWith('source/test/') || rest.startsWith('source/rules/') || rest.startsWith('source/node_modules/')) return false;
        if (rest === 'source/README.md' || rest === 'source/THIRD_PARTY_NOTICES.md' || rest === 'source/package.json') return false;
        if (rest.endsWith('.test.mjs') || rest.endsWith('.test.js')) return false;
        // 运行源码目录不携带 Markdown：人物卡、说明稿等资料必须放到作者数据目录或开发夹具，不得以运行资源入包。
        return /^source\/.+\.(?:js|mjs|json|txt|webp|yml)$/.test(rest);
      }
      if (rest.startsWith('production-rules/')) return /^production-rules\/[^/]+$/.test(rest);
      if (rest.startsWith('production-world/')) return /^production-world\/[^/]+$/.test(rest);
      if (rest.startsWith('THIRD_PARTY_LICENSES/')) return /^THIRD_PARTY_LICENSES\/[^/]+$/.test(rest);
      return false;
    };
    const allowedDirs = new Set();
    for (const name of entries) {
      if (name.endsWith('/')) continue;
      if (!allowedFile(name)) continue;
      let dir = name;
      while (dir.includes('/')) {
        dir = dir.slice(0, dir.lastIndexOf('/'));
        allowedDirs.add(dir + '/');
      }
    }
    const forbiddenPatterns = [
      [/node_modules\//, '不应包含 node_modules'],
      [/\/source\/test\//, '不应包含 source/test 测试源码'],
      [/\/source\/rules\//, '不应包含 source/rules 合成测试规则'],
      [/\/source\/cards\//, '不应包含 source/cards 测试人物卡目录'],
      [/\/cards\/[^/]+\.(?:md|txt)$/, '不应包含人物卡/测试人物卡文件'],
      [/\/legacy-production-rules\//, '不应默认携带旧版规则原稿'],
      [/production-rules\/[^/]*(?:总则|指南|调用表|种子卡)[^/]*\.txt$/u, '不应携带原稿 TXT'],
      [/\/docs\/(?!INSTALL\.zh-CN\.md$)/, 'docs 只允许 INSTALL.zh-CN.md'],
      [/\/AGENTS\.md$/, '不应包含维护者接续文档 AGENTS.md'],
      [/\/validation\//, '不应包含 validation 历史验证材料'],
      [/\/scripts\//, '不应包含开发脚本'],
      [/\/release\//, '不应包含历史候选安装包/发布锁'],
      [/\.tgz$/, '不应包含安装包'],
      [/\/(?:probes|corpus|fixture|production-rule-fixture|_stage\d|_r2_work|baseline_snapshot)\//, '不应包含测试夹具/沙箱/历史工作目录'],
      [/\/(?:\.git|\.DS_Store|Thumbs\.db|node_modules)\b/, '不应包含 Git 元数据或系统垃圾文件'],
      [/\.(?:log|tmp|bak|orig|rej)$/, '不应包含日志/临时文件'],
      [/\/source\/(?:README\.md|THIRD_PARTY_NOTICES\.md|package\.json)$/, '不应包含 source 下的旧开发文档/旧清单'],
      [/\/RELEASE_NOTES[^/]*\.md$/, '不应包含独立发布公告文件（发行摘要由 GitHub Release 提供，演进记录统一在 CHANGELOG.md）'],
    ];
    for (const [pattern, message] of forbiddenPatterns) {
      const hit = entries.find((name) => pattern.test(name));
      if (hit) fail(`tarball ${message}：${hit}`);
    }
    const nonWhitelisted = [];
    for (const name of entries) {
      if (name.endsWith('/')) {
        if (!allowedDirs.has(name) && name !== 'package/') nonWhitelisted.push(name);
        continue;
      }
      if (!allowedFile(name)) nonWhitelisted.push(name);
    }
    if (nonWhitelisted.length) fail(`tarball 含白名单外文件（${nonWhitelisted.length} 项）：${nonWhitelisted.slice(0, 12).join(', ')}${nonWhitelisted.length > 12 ? ' …' : ''}`);
    if (!entries.some((name) => name === 'package/production-rules/formal.runtime.txt') || !entries.some((name) => name === 'package/production-rules/pure.runtime.txt') || !entries.some((name) => name === 'package/production-rules/scene-seed.runtime.txt')) fail('tarball 缺少编译运行规则文件');
    ok(`tarball 内容 ${entries.length} 项，关键文件齐全，全部在白名单内，无测试/夹具/诊断/历史材料`);
    // 包体身份、版本标识与文档一致性（A06）
    let packagedIdentity = null;
    try {
      packagedIdentity = JSON.parse(contents.get('package/package.json')?.toString('utf8') ?? 'null');
    } catch (error) {
      fail(`tarball package/package.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
    if (packagedIdentity) {
      if (packagedIdentity.name !== pkg.name) fail(`tarball 包名 ${packagedIdentity.name} != ${pkg.name}`);
      if (packagedIdentity.version !== pkg.version) fail(`tarball 版本 ${packagedIdentity.version} != 仓库 package.json ${pkg.version}`);
      else ok(`tarball 包体身份 ${packagedIdentity.name}@${packagedIdentity.version}`);
      for (const field of ['dependencies', 'peerDependencies', 'engines', 'type', 'main', 'exports', 'dsh', 'files', 'license', 'icon']) {
        if (JSON.stringify(packagedIdentity[field]) !== JSON.stringify(pkg[field])) fail(`tarball package.json 字段 ${field} 与仓库 package.json 不一致`);
      }
    }
    const tarChangelog = contents.get('package/CHANGELOG.md')?.toString('utf8') ?? '';
    const tarReadme = contents.get('package/README.md')?.toString('utf8') ?? '';
    const tarInstall = contents.get('package/docs/INSTALL.zh-CN.md')?.toString('utf8') ?? '';
    const versionPattern = new RegExp(`^## +v${pkg.version.replace(/\./g, '\\.')}(?:\\s|$)`, 'm');
    if (!versionPattern.test(tarChangelog)) fail(`tarball CHANGELOG.md 缺少 "## v${pkg.version}" 章节标题`);
    else ok(`tarball CHANGELOG.md 含 v${pkg.version} 章节`);
    if (!tarReadme.includes(`v${pkg.version}`)) fail(`tarball README.md 未标明当前版本 v${pkg.version}`);
    else ok(`tarball README.md 标明 v${pkg.version}`);
    if (!tarInstall.includes(`v${pkg.version}`)) fail(`tarball docs/INSTALL.zh-CN.md 未标明当前版本 v${pkg.version}`);
    else ok(`tarball docs/INSTALL.zh-CN.md 标明 v${pkg.version}`);
    // 隐私/凭据/未授权历史 ID 扫描：仅允许 v1.1.2 已公开 CHANGELOG 中的 2 个历史故事 ID（4 个标识）
    const scan = scanReleaseEntries(contents, { extraSecretValues: envSecretValues() });
    if (scan.hits.length) {
      for (const hit of scan.hits.slice(0, 20)) fail(`tarball 隐私/凭据扫描命中 [${hit.kind}/${hit.rule}] ${hit.path}:${hit.line} -> ${hit.value}`);
      if (scan.hits.length > 20) fail(`tarball 隐私/凭据扫描另有 ${scan.hits.length - 20} 处命中未列出`);
    } else {
      ok(`tarball 隐私扫描：${scan.scannedEntries} 个文本条目，私有路径/凭据/未授权历史 ID 0 命中（白名单历史 ID ${scan.allowed.length} 处，仅限 v1.1.2 已公开 CHANGELOG）`);
    }
    // 合成测试人物卡不得以任何文本形式入包（包括改名的 Phase 1 合成卡）。
    for (const [name, bytes] of contents) {
      if (!/\.(?:md|txt|json|yml)$/.test(name)) continue;
      const text = bytes.toString('utf8');
      if (text.includes('PHASE1-CARD') || text.includes('合成测试角色')) fail(`tarball 含 Phase 1 合成测试人物卡内容：${name}`);
    }
    if (!entries.some((name) => name.startsWith('package/source/cards/'))) ok('tarball 不含 source/cards 测试人物卡目录');
    // 逐字节比对包内普通文件与当前工作树，防止"包结构正确但内容不是本轮产物"。
    // npm pack 会规范化根 package.json 的末尾换行，JSON 语义一致时允许这一处差异。
    let compared = 0;
    let normalized = 0;
    for (const [name, bytes] of contents) {
      if (!name.startsWith('package/')) continue;
      const rel = name.slice('package/'.length);
      const local = join(root, rel);
      if (!existsSync(local)) { fail(`tarball 文件在工作树中不存在：${rel}`); continue; }
      const current = readFileSync(local);
      if (current.equals(bytes)) { compared += 1; continue; }
      if (rel === 'package.json' && current.toString('utf8').trimEnd() === bytes.toString('utf8').trimEnd()) { normalized += 1; continue; }
      fail(`tarball 内容与工作树不一致：${rel}`);
    }
    ok(`tarball ${contents.size} 个普通文件逐字节核对：${compared} 个完全一致${normalized ? `，${normalized} 个 pack 末尾换行规范化` : ''}`);
    const sha = createHash('sha256').update(readFileSync(tgz)).digest('hex');
    ok(`tarball sha256 ${sha}`);
    auditReport = {
      schema: 'sekai-package-audit/1',
      tarball: tgz.replace(/\\/g, '/').split('/').pop(),
      tarballBytes: readFileSync(tgz).length,
      tarballSha256: sha,
      package: { name: pkg.name, version: pkg.version },
      entries: entries.length,
      regularFiles: contents.size,
      compared,
      normalized,
      nonWhitelisted,
      privacy: { scannedTextEntries: scan.scannedEntries, hits: scan.hits, allowedHistoricalIds: scan.allowed, whitelistSource: 'v1.1.2 published tarball package/CHANGELOG.md' },
      dependencyResolution,
      license: { project: 'MIT', bundledThirdParty: ['zod', 'THIRD_PARTY_LICENSES/zod-LICENSE'] },
    };
  }
}

const auditOutFlag = process.argv.indexOf('--audit-out');
if (auditOutFlag > 0 && auditReport) {
  const outPath = resolve(process.argv[auditOutFlag + 1] ?? '');
  writeFileSync(outPath, JSON.stringify({ ...auditReport, failures }, null, 2) + '\n', 'utf8');
  ok(`审计结果已写入 ${outPath}`);
}

report();

function report() {
  console.log(notes.join('\n'));
  if (failures.length === 0) {
    console.log('\nPASS: 包结构与运行时依赖检查全部通过');
    process.exitCode = 0;
  } else {
    console.log('\nFAIL:');
    for (const line of failures) console.log(`  - ${line}`);
    process.exitCode = 1;
  }
}
