#!/usr/bin/env node
// 包结构与运行时完整性检查（无第三方依赖，Windows/macOS/Linux 通用）。
// 用法：
//   node scripts/check-package.mjs                 # 检查仓库包结构
//   node scripts/check-package.mjs --tarball x.tgz # 额外检查发行包内容
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { dirname, resolve, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const notes = [];
const ok = (msg) => notes.push(`  ok   ${msg}`);
const fail = (msg) => failures.push(msg);

function readJson(rel) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return fail(`缺少文件：${rel}`), null;
  try {
    return JSON.parse(readFileSync(abs, 'utf8'));
  } catch (error) {
    return fail(`${rel} 不是合法 JSON：${error.message}`), null;
  }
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
if (pkg.dependencies?.zod !== '4.4.3') fail(`zod 依赖应固定 4.4.3，实际 ${pkg.dependencies?.zod}`);
for (const required of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_LICENSES/zod-LICENSE', 'legacy-production-rules/manifest.json']) {
  if (!existsSync(join(root, required))) fail(`发布/回退必需文件缺失：${required}`);
  else ok(`存在 ${required}`);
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
  if (!/ruleIntegrity:\s*production(?:-beta1)?\b/.test(patch)) fail('patch 未声明受支持的 production 规则策略');
  else ok(`patch 声明 ${patch.match(/ruleIntegrity:\s*(production(?:-beta1)?)\b/)?.[1]}`);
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

// 6) 生产规则包存在且清单可解析
const ruleManifest = join(root, 'production-rules/manifest.json');
if (!existsSync(ruleManifest)) fail('production-rules/manifest.json 缺失');
else {
  const manifest = JSON.parse(readFileSync(ruleManifest, 'utf8'));
  const sha = createHash('sha256').update(readFileSync(ruleManifest)).digest('hex');
  ok(`生产规则清单 ${manifest.id}@${manifest.version}，manifest sha256 ${sha.slice(0, 12)}…`);
  for (const file of manifest.files ?? []) {
    const abs = join(root, 'production-rules', file.path);
    if (!existsSync(abs)) fail(`生产规则文件缺失：${file.path}`);
  }
}

// 7) 可选：检查 tarball 内容
const tarballFlag = process.argv.indexOf('--tarball');
if (tarballFlag > 0) {
  const tgz = resolve(process.argv[tarballFlag + 1] ?? '');
  if (!existsSync(tgz)) fail(`tarball 不存在：${tgz}`);
  else {
    const buf = gunzipSync(readFileSync(tgz));
    const entries = [];
    for (let offset = 0; offset + 512 <= buf.length; ) {
      const header = buf.subarray(offset, offset + 512);
      if (header.every((b) => b === 0)) break;
      const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
      const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
      const sizeOctal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
      const size = parseInt(sizeOctal || '0', 8) || 0;
      entries.push(prefix ? `${prefix}/${name}` : name);
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    const must = [
      'package/package.json', 'package/source/index.js', 'package/source/client.js',
      'package/source/cordis.patch.yml', 'package/production-rules/manifest.json',
      'package/legacy-production-rules/manifest.json', 'package/LICENSE',
      'package/THIRD_PARTY_NOTICES.md', 'package/THIRD_PARTY_LICENSES/zod-LICENSE',
      'package/validation/README.md',
    ];
    for (const name of must) if (!entries.includes(name)) fail(`tarball 缺少 ${name}`);
    if (entries.some((name) => name.includes('node_modules/'))) fail('tarball 不应包含 node_modules');
    if (entries.some((name) => name.includes('/source/test/'))) fail('tarball 不应包含 source/test');
    ok(`tarball 内容 ${entries.length} 项，关键文件齐全，无 node_modules / 测试目录`);
    const sha = createHash('sha256').update(readFileSync(tgz)).digest('hex');
    ok(`tarball sha256 ${sha}`);
  }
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
