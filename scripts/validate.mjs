#!/usr/bin/env node
// 校验仓库索引一致性：plugins.json ↔ .gitmodules ↔ git index ↔ local/ ↔ README
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []
const fail = (msg) => errors.push(msg)
const read = (p) => readFileSync(join(root, p), 'utf8')
const normalizeRepo = (url) => String(url).replace(/\/+$/, '').replace(/\.git$/, '')

let manifest
try {
  manifest = JSON.parse(read('plugins.json'))
} catch (e) {
  console.error(`plugins.json 无法解析：${e.message}`)
  process.exit(1)
}

const plugins = manifest.plugins
if (!Array.isArray(plugins)) {
  console.error('plugins.json 缺少 plugins 数组')
  process.exit(1)
}
if (plugins.length !== 20) fail(`plugins.json 应有 20 个插件，实际 ${plugins.length}`)

const seen = new Set()
for (const p of plugins) {
  if (!p.name) fail('存在缺少 name 的条目')
  if (seen.has(p.name)) fail(`重复插件名：${p.name}`)
  seen.add(p.name)
  if (!['local', 'submodule'].includes(p.form)) fail(`${p.name}: form 必须是 local 或 submodule`)
}

// 解析 .gitmodules
const gitmodules = read('.gitmodules')
const submoduleByPath = new Map()
{
  let current = null
  for (const raw of gitmodules.split(/\r?\n/)) {
    const line = raw.trim()
    const section = line.match(/^\[submodule "(.+)"\]$/)
    if (section) {
      current = { name: section[1], path: null, url: null }
      continue
    }
    if (!current) continue
    const kv = line.match(/^(path|url|branch)\s*=\s*(.+)$/)
    if (!kv) continue
    current[kv[1]] = kv[2].trim()
    if (current.path) submoduleByPath.set(current.path, current)
  }
}
if (submoduleByPath.size !== 12) fail(`.gitmodules 应有 12 个 submodule，实际 ${submoduleByPath.size}`)

// git index 中的 gitlink
const gitlinks = new Map()
{
  const out = execFileSync('git', ['ls-files', '-s'], { cwd: root, encoding: 'utf8' })
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^160000 ([0-9a-f]{40}) \d\t(.+)$/)
    if (m) gitlinks.set(m[2], m[1])
  }
}
if (gitlinks.size !== 12) fail(`git index 应有 12 个 gitlink，实际 ${gitlinks.size}`)

const readme = read('README.md')

for (const p of plugins) {
  if (!readme.includes(p.name)) fail(`README 未提及插件：${p.name}`)

  if (p.form === 'local') {
    if (p.repo !== null && typeof p.repo !== 'string') fail(`${p.name}: local 条目的 repo 须为 null 或上游 URL`)
    const dir = join(root, p.path)
    if (!existsSync(dir)) { fail(`${p.name}: 本地目录不存在 ${p.path}`); continue }
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(pkgPath)) { fail(`${p.name}: 缺少 ${p.path}/package.json`); continue }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    if (pkg.name !== p.name) fail(`${p.name}: package.json name 为 ${pkg.name}`)
    if (pkg.version !== p.version) fail(`${p.name}: package.json version 为 ${pkg.version}，期望 ${p.version}`)
    if (gitlinks.has(p.path)) fail(`${p.name}: local 路径不应是 submodule`)
  }

  if (p.form === 'submodule') {
    if (!p.repo) fail(`${p.name}: submodule 条目缺少 repo`)
    if (!gitlinks.has(p.path)) fail(`${p.name}: git index 中缺少 gitlink ${p.path}`)
    const entry = submoduleByPath.get(p.path)
    if (!entry) { fail(`${p.name}: .gitmodules 中缺少 ${p.path}`); continue }
    if (normalizeRepo(entry.url) !== normalizeRepo(p.repo)) fail(`${p.name}: .gitmodules url 为 ${entry.url}，期望 ${p.repo}`)
  }
}

// 反向检查：每个 gitlink / .gitmodules 条目都必须登记在 plugins.json
for (const path of gitlinks.keys()) {
  if (!plugins.some((p) => p.form === 'submodule' && p.path === path)) {
    fail(`gitlink 未登记：${path}`)
  }
}
for (const path of submoduleByPath.keys()) {
  if (!gitlinks.has(path)) fail(`.gitmodules 条目不在 index 中：${path}`)
}

// README 表格行数
const rows = (readme.match(/^\|\s*\d+\s*\|/gm) || []).length
if (rows !== 20) fail(`README 索引表应有 20 行，实际 ${rows}`)

if (errors.length) {
  console.error(`✗ 校验失败（${errors.length} 项）：`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}

const local = plugins.filter((p) => p.form === 'local').length
console.log(`✓ 索引一致：${plugins.length} 个插件（local ${local} / submodule ${plugins.length - local}）`)
