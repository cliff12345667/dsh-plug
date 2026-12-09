/**
 * Deterministic token / quota audit core.
 *
 * Shared by the `audit.mjs` CLI and the `token_audit` Host tool. It reads
 * metadata only: workspace records, session-log headers, assistant usage
 * events, model configuration, free-model stats and folder sizes. It never
 * reads message bodies into the report and never writes outside the audit
 * workspace.
 *
 * Node 22.15+ (zstd in node:zlib) is required for session logs.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const DAY_MS = 86_400_000
const MAX_LOG_BYTES = 64 * 1024 * 1024
const MAX_SESSIONS = 5000
const MAX_WORKSPACE_ENTRIES = 500

const DEFAULT_THRESHOLDS = {
  paidShareWarn: 0.8,
  freeShareTarget: 0.25,
  cacheReadShareWarn: 0.6,
  sessionProcessedWarn: 1_000_000,
  workspaceContextWarnBytes: 512 * 1024,
  agentsWarnBytes: 32 * 1024,
  freeSuccessWarn: 0.7,
  idleDaysWarn: 14,
}

const TEXT_EXTENSIONS = new Set([
  '.md', '.mdx', '.txt', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.csv', '.log',
])

const FREE_PROVIDERS = new Set(['our-free-model', 'ollama', 'local', 'lmstudio', 'ollama-local'])
const PAID_PROVIDERS = new Set(['deepseek-official', 'deepseek-account', 'deepseek'])
const QUOTA_PROVIDERS = new Set(['chat', 'codex', 'openai-codex'])

/** @typedef {{input:number,output:number,cacheRead:number,cacheWrite:number,total:number,billed:number,messages:number}} Usage */

function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, billed: 0, messages: 0 }
}

function addUsage(target, usage) {
  if (!usage || typeof usage !== 'object') return target
  const input = number(usage.inputTokens ?? usage.input)
  const output = number(usage.outputTokens ?? usage.output)
  const cacheRead = number(usage.cacheReadTokens ?? usage.cacheRead)
  const cacheWrite = number(usage.cacheWriteTokens ?? usage.cacheWrite)
  const total = number(usage.totalTokens ?? usage.total) || (input + output + cacheRead + cacheWrite)
  target.input += input
  target.output += output
  target.cacheRead += cacheRead
  target.cacheWrite += cacheWrite
  target.total += total
  target.billed += input + output + cacheWrite
  target.messages += 1
  return target
}

function mergeUsage(target, source) {
  if (!source || typeof source !== 'object') return target
  target.input += number(source.input)
  target.output += number(source.output)
  target.cacheRead += number(source.cacheRead)
  target.cacheWrite += number(source.cacheWrite)
  target.total += number(source.total)
  target.billed += number(source.billed)
  target.messages += number(source.messages)
  return target
}

function number(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, Math.round(n)))
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function readText(file, fallback = '') {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
}

function statOrNull(file) {
  try {
    return statSync(file)
  } catch {
    return null
  }
}

function lstatOrNull(file) {
  try {
    return lstatSync(file)
  } catch {
    return null
  }
}

function isDirectory(file) {
  const stat = statOrNull(file)
  return stat !== null && stat.isDirectory()
}

/** Reject a resolved child path that leaves its trusted base directory. */
function assertChild(base, target, label) {
  const root = resolve(base)
  const child = resolve(target)
  const norm = value => value.toLowerCase()
  if (norm(child) !== norm(root) && !norm(child).startsWith(`${norm(root)}${sep}`)) {
    throw new Error(`${label} escapes ${root}`)
  }
  return child
}

function realishPath(path) {
  // Canonical enough for grouping on the local machine. Do not call realpath:
  // a missing/removed workspace must keep its recorded path for comparison.
  return resolve(path).replace(/[\\/]+$/, '').toLowerCase()
}

function displayPath(path) {
  return String(path || '').replace(/\//g, '\\')
}

function safeReaddir(path) {
  try {
    return readdirSync(path, { withFileTypes: true })
  } catch {
    return []
  }
}

function formatNumber(value) {
  const n = Number(value) || 0
  return n.toLocaleString('en-US')
}

function formatBytes(value) {
  const n = Number(value) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function percent(part, total) {
  if (!total) return '0%'
  return `${Math.round((part / total) * 100)}%`
}

function dateKey(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function shortTime(ms) {
  if (!ms) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}

function cell(value, max = 120) {
  let text = String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
  if (text.length > max) text = `${text.slice(0, max - 1)}…`
  return text || '—'
}

function mdTable(headers, rows) {
  const out = []
  out.push(`| ${headers.map(h => cell(h, 40)).join(' | ')} |`)
  out.push(`| ${headers.map(() => '---').join(' | ')} |`)
  for (const row of rows) out.push(`| ${row.map(v => cell(v)).join(' | ')} |`)
  return out.join('\n')
}

function classifyModel(provider, model) {
  const p = String(provider || '').toLowerCase()
  const m = String(model || '').toLowerCase()
  if (FREE_PROVIDERS.has(p) || m.includes('free') || m.includes('ollama') || p.includes('free')) return 'free'
  if (PAID_PROVIDERS.has(p)) return 'paid'
  if (QUOTA_PROVIDERS.has(p) || p.includes('codex')) return 'quota'
  if (m.includes('deepseek')) return 'paid'
  return 'unknown'
}

function modelKey(provider, model) {
  return `${provider || 'unknown'}/${model || 'unknown'}`
}

function slugForFile(path) {
  return String(path || 'unknown')
    .replace(/^[A-Za-z]:[\\/]/, '')
    .replace(/[\\/]+/g, '-')
    .slice(0, 80)
}

/**
 * @param {{home?:string, workspaceRoot?:string, days?:number, workspace?:string, signal?:AbortSignal, workspaces?:any[], probe?:boolean, writeReport?:boolean}} options
 */
export async function runAudit(options = {}) {
  const home = options.home || process.env.DSH_HOME || join(homedir(), '.dsh')
  if (!isDirectory(home)) throw new Error(`token_audit: DSH home is not a directory: ${home}`)
  const workspaceRoot = options.workspaceRoot || join(home, '..', 'token-audit-workspace')
  const config = readJson(join(workspaceRoot, 'config.json'), {}) || {}
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(config.thresholds || {}) }
  const days = clamp(options.days ?? config.defaultDays ?? 30, 1, 365)
  const now = Date.now()
  const since = now - days * DAY_MS
  const signal = options.signal
  const filter = String(options.workspace || '').trim().toLowerCase()

  throwIfAborted(signal)

  const workspaceRecords = readWorkspaceRecords(home, options.workspaces)
  const sessions = readSessions(home, since, signal)
  const groups = aggregateWorkspaces(workspaceRecords, sessions, since)
  const filtered = filter
    ? groups.filter(group => `${group.title} ${group.path} ${group.id}`.toLowerCase().includes(filter))
    : groups

  const totals = sumGroups(filtered)
  const free = readFreeModelStats(home, since, config)
  const profile = readProfileConfig(home, config)
  const gateway = options.probe === false ? { state: 'skipped' } : await probeGateway(home, signal)
  const findings = buildFindings({ groups: filtered, totals, free, profile, gateway, thresholds, config })
  const summary = buildSummary({ groups: filtered, totals, free, gateway, findings })
  const report = renderReport({
    days, since, now, groups: filtered, totals, free, profile, gateway, findings, summary, home, workspaceRoot,
  })

  let reportPath = null
  let datedPath = null
  if (options.writeReport !== false) {
    const reportDir = resolve(workspaceRoot, config.reportDir || 'reports')
    const rootResolved = resolve(workspaceRoot)
    const norm = value => resolve(value).toLowerCase()
    if (norm(reportDir) !== norm(rootResolved) && !norm(reportDir).startsWith(`${norm(rootResolved)}${sep}`)) {
      throw new Error('reportDir must stay inside the audit workspace')
    }
    mkdirSync(reportDir, { recursive: true })
    datedPath = join(reportDir, `${dateKey()}.md`)
    reportPath = join(reportDir, 'latest.md')
    writeFileSync(datedPath, report, 'utf8')
    writeFileSync(reportPath, report, 'utf8')
    writeFileSync(join(reportDir, 'latest.json'), JSON.stringify({
      schema: 'token-steward/audit/v1',
      generatedAt: new Date().toISOString(),
      days,
      since,
      summary,
      workspaces: filtered.map(compactGroup),
      models: compactModels(totals.models),
      free: compactFree(free),
      profile: compactProfile(profile),
      gateway,
      findings,
    }, null, 2), 'utf8')
  }

  return {
    schema: 'token-steward/audit/v1',
    generatedAt: new Date().toISOString(),
    days,
    since,
    home,
    workspaceRoot,
    report,
    reportPath,
    datedPath,
    summary,
    findings,
    groups: filtered.map(compactGroup),
  }
}

function throwIfAborted(signal) {
  if (signal && typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
}

/**
 * Read workspace records from the durable registry, or use a live projection
 * passed by the Host plugin.
 */
function readWorkspaceRecords(home, supplied) {
  if (Array.isArray(supplied) && supplied.length > 0) {
    return supplied.map(record => ({
      id: String(record.id || ''),
      path: String(record.path || ''),
      title: String(record.title || basename(record.path || '') || '未命名工作区'),
      sessionIds: Array.isArray(record.sessionIds) ? [...record.sessionIds].map(String) : [],
      updatedAt: record.updatedAt || '',
      source: 'registry',
    }))
  }

  const raw = readJson(join(home, 'storages', 'workspace.json'), null)
  if (!raw) return []
  const table = raw.tables?.workspaces && typeof raw.tables.workspaces === 'object'
    ? raw.tables.workspaces
    : {}
  const order = Array.isArray(raw.global?.workspaceIds) ? raw.global.workspaceIds.map(String) : []
  const records = []
  const seen = new Set()
  for (const id of order) {
    const record = table[id]
    if (!record || seen.has(id)) continue
    seen.add(id)
    records.push(normalizeWorkspaceRecord(id, record))
  }
  for (const [id, record] of Object.entries(table)) {
    if (seen.has(String(id))) continue
    records.push(normalizeWorkspaceRecord(String(id), record))
  }
  return records
}

function normalizeWorkspaceRecord(id, record) {
  return {
    id: String(id || record?.id || ''),
    path: String(record?.path || ''),
    title: String(record?.title || basename(record?.path || '') || '未命名工作区'),
    sessionIds: Array.isArray(record?.sessionIds) ? record.sessionIds.map(String) : [],
    updatedAt: record?.updatedAt || record?.createdAt || '',
    source: 'json',
  }
}

/**
 * Walk the DSH session corpus. Zstd logs are the source of truth for model and
 * usage; the projection cache only carries the current context and is not a
 * cumulative usage ledger.
 */
function readSessions(home, since, signal) {
  const root = join(home, 'sessions')
  if (!isDirectory(root)) return []
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('当前 Node 不支持 zstd；请使用 DSH 自带 Node 24+ 或系统 Node 24+ 运行审计。')
  }

  const rootResolved = resolve(root)
  const sessions = []
  for (const cwdEntry of safeReaddir(rootResolved)) {
    if (!cwdEntry.isDirectory() || cwdEntry.isSymbolicLink()) continue
    const cwdDir = assertChild(rootResolved, join(rootResolved, cwdEntry.name), 'session cwd directory')
    for (const sessionEntry of safeReaddir(cwdDir)) {
      if (!sessionEntry.isDirectory() || sessionEntry.isSymbolicLink()) continue
      throwIfAborted(signal)
      if (sessions.length >= MAX_SESSIONS) break
      const log = assertChild(rootResolved, join(cwdDir, sessionEntry.name, 'session.v4.jsonl.zstd'), 'session log')
      const stat = lstatOrNull(log)
      if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_LOG_BYTES) continue
      if (stat.mtimeMs < since) continue
      const parsed = parseSessionLog(log, since)
      if (parsed) sessions.push(parsed)
    }
  }
  return sessions
}

function parseSessionLog(file, since) {
  let text
  try {
    const compressed = readFileSync(file)
    text = zlib.zstdDecompressSync(compressed).toString('utf8')
  } catch {
    return null
  }

  const lines = text.split(/\r?\n/)
  let header = null
  let lastTime = 0
  let createdAt = 0
  let title = ''
  let preset = ''
  let origin = ''
  let parentSession = ''
  let depth = 0
  let current = { provider: 'unknown', model: 'unknown', effort: '' }
  const usage = emptyUsage()
  const usageByModel = new Map()
  const toolNames = new Map()
  let messages = 0
  let turns = 0
  let userMessages = 0
  let toolCalls = 0
  let toolErrors = 0
  let policyEvents = 0
  let toolOutputBytes = 0
  let toolSchemaBytes = 0
  let toolCount = 0
  let systemPromptBytes = 0
  let maxToolResult = { name: '', bytes: 0, seq: 0 }
  const callIdToName = new Map()
  const toolOutputs = new Map()

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (header === null && event.type === 'session') {
      header = event
      createdAt = number(event.createdAt)
      preset = String(event.agentPreset || '')
      origin = String(event.origin || '')
      parentSession = String(event.parentSession || '')
      depth = number(event.delegationDepth)
      lastTime = Math.max(lastTime, createdAt)
      continue
    }
    if (typeof event.time === 'number' && event.time > lastTime) lastTime = event.time
    if (event.type === 'system/message') {
      for (const block of event.data?.message?.content || []) {
        if (typeof block?.text === 'string') systemPromptBytes += Buffer.byteLength(block.text)
      }
      continue
    }
    if (event.type === 'request/header') {
      const config = event.data?.header?.config
      if (config && typeof config === 'object') {
        current = {
          provider: String(config.provider || 'unknown'),
          model: String(config.model || 'unknown'),
          effort: String(config.reasoningEffort || ''),
        }
      }
      const tools = event.data?.header?.tools
      if (Array.isArray(tools)) {
        toolCount = Math.max(toolCount, tools.length)
        toolSchemaBytes = Math.max(toolSchemaBytes, Buffer.byteLength(JSON.stringify(tools)))
      }
      continue
    }
    if (event.type === 'assistant/message') {
      if (typeof event.time === 'number' && event.time < since) continue
      messages += 1
      const eventUsage = event.data?.usage ?? event.data?.message?.usage
      if (eventUsage) {
        addUsage(usage, eventUsage)
        const key = modelKey(current.provider, current.model)
        if (!usageByModel.has(key)) {
          usageByModel.set(key, {
            provider: current.provider,
            model: current.model,
            effort: current.effort,
            usage: emptyUsage(),
            kind: classifyModel(current.provider, current.model),
          })
        }
        addUsage(usageByModel.get(key).usage, eventUsage)
      }
      continue
    }
    if (event.type === 'session/title') {
      const value = event.data?.title
      if (typeof value === 'string' && value.trim()) title = value.trim()
      continue
    }
    if (event.type === 'turn/start') {
      turns += 1
      continue
    }
    if (event.type === 'user/message') {
      if (event.data?.source?.kind === 'user' || event.data?.source?.kind === undefined) userMessages += 1
      continue
    }
    if (event.type === 'tool/call') {
      toolCalls += 1
      const name = String(event.data?.name || 'unknown')
      toolNames.set(name, (toolNames.get(name) || 0) + 1)
      if (event.data?.callId) callIdToName.set(String(event.data.callId), name)
      continue
    }
    if (event.type === 'tool/result') {
      const isError = Boolean(event.data?.isError ?? event.data?.message?.isError ?? event.data?.result?.isError ?? event.error)
      if (isError) toolErrors += 1
      const callId = String(event.data?.message?.toolCallId || event.data?.toolCallId || '')
      const name = callIdToName.get(callId) || String(event.data?.name || 'unknown')
      let bytes = 0
      for (const block of event.data?.message?.content || []) {
        if (typeof block?.text === 'string') bytes += Buffer.byteLength(block.text)
      }
      toolOutputBytes += bytes
      if (!toolOutputs.has(name)) toolOutputs.set(name, { name, bytes: 0, calls: 0 })
      const record = toolOutputs.get(name)
      record.bytes += bytes
      record.calls += 1
      if (bytes > maxToolResult.bytes) {
        maxToolResult = { name, bytes, seq: number(event.seq) }
      }
      continue
    }
    if (event.type === 'subagent/model-selection-policy') {
      policyEvents += 1
      continue
    }
  }

  if (header === null) return null
  const id = String(header.id || basename(dirname(file)))
  const cwd = String(header.cwd || '')
  if (!title) title = id
  const isChild = Boolean(parentSession) || origin === 'subagent' || depth > 0
  return {
    id,
    cwd,
    title,
    preset,
    origin,
    parentSession,
    depth,
    isChild,
    createdAt,
    lastActivity: lastTime || createdAt,
    usage,
    usageByModel: [...usageByModel.values()],
    toolNames: [...toolNames.entries()].sort((a, b) => b[1] - a[1]).map(([name, calls]) => ({ name, calls })),
    toolOutputBytes,
    toolOutputs: [...toolOutputs.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 8),
    maxToolResult,
    toolSchemaBytes,
    toolCount,
    systemPromptBytes,
    messages,
    turns,
    userMessages,
    toolCalls,
    toolErrors,
    policyEvents,
  }
}

function aggregateWorkspaces(records, sessions, since) {
  const byId = new Map(sessions.map(session => [session.id, session]))
  const recordBySession = new Map()
  const workspaces = records.map(record => ({
    id: record.id,
    title: record.title,
    path: record.path,
    pathNorm: record.path ? realishPath(record.path) : '',
    sessionIds: new Set(record.sessionIds || []),
    source: record.source || 'registry',
    unregistered: false,
    sessions: [],
    rootSessions: 0,
    subagentSessions: 0,
    usage: emptyUsage(),
    rootUsage: emptyUsage(),
    subagentUsage: emptyUsage(),
    paid: emptyUsage(),
    free: emptyUsage(),
    quota: emptyUsage(),
    unknown: emptyUsage(),
    models: new Map(),
    creatorSessions: 0,
    lastActivity: 0,
    toolOutputBytes: 0,
    toolSchemaBytesMax: 0,
    toolSchemaRepeatBytes: 0,
    systemPromptBytesMax: 0,
    systemPromptRepeatBytes: 0,
    toolOutputs: new Map(),
    maxToolResult: { name: '', bytes: 0 },
  }))

  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!recordBySession.has(sessionId)) recordBySession.set(sessionId, workspace)
    }
  }

  const byCwd = workspaces
    .filter(workspace => workspace.pathNorm)
    .sort((a, b) => b.pathNorm.length - a.pathNorm.length)

  const pseudo = new Map()
  const rootCache = new Map()

  function rootOf(session) {
    if (rootCache.has(session.id)) return rootCache.get(session.id)
    let current = session
    const seen = new Set()
    while (current?.parentSession && byId.has(current.parentSession) && !seen.has(current.parentSession)) {
      seen.add(current.parentSession)
      current = byId.get(current.parentSession)
    }
    rootCache.set(session.id, current)
    return current
  }

  function workspaceFor(session, root) {
    const direct = recordBySession.get(session.id)
    if (direct) return direct
    const rootDirect = recordBySession.get(root.id)
    if (rootDirect) return rootDirect
    const cwdNorm = session.cwd ? realishPath(session.cwd) : ''
    if (cwdNorm) {
      const match = byCwd.find(workspace => cwdNorm === workspace.pathNorm || cwdNorm.startsWith(`${workspace.pathNorm}\\`))
      if (match) return match
    }
    const key = cwdNorm || `${session.id}:unknown`
    if (!pseudo.has(key)) {
      const path = session.cwd || '（无工作目录）'
      pseudo.set(key, {
        id: `cwd:${slugForFile(path)}`,
        title: session.cwd ? `${basename(session.cwd) || path}（未登记）` : '未分组会话',
        path,
        pathNorm: cwdNorm,
        sessionIds: new Set(),
        source: 'sessions',
        unregistered: true,
        sessions: [],
        rootSessions: 0,
        subagentSessions: 0,
        usage: emptyUsage(),
        rootUsage: emptyUsage(),
        subagentUsage: emptyUsage(),
        paid: emptyUsage(),
        free: emptyUsage(),
        quota: emptyUsage(),
        unknown: emptyUsage(),
        models: new Map(),
        creatorSessions: 0,
        lastActivity: 0,
        toolOutputBytes: 0,
        toolSchemaBytesMax: 0,
        toolSchemaRepeatBytes: 0,
        systemPromptBytesMax: 0,
        systemPromptRepeatBytes: 0,
        toolOutputs: new Map(),
        maxToolResult: { name: '', bytes: 0 },
      })
    }
    return pseudo.get(key)
  }

  for (const session of sessions) {
    const root = rootOf(session)
    const workspace = workspaceFor(session, root)
    workspace.sessions.push(session)
    if (session.isChild) workspace.subagentSessions += 1
    else workspace.rootSessions += 1
    mergeUsage(workspace.usage, session.usage)
    mergeUsage(session.isChild ? workspace.subagentUsage : workspace.rootUsage, session.usage)
    if (session.lastActivity > workspace.lastActivity) workspace.lastActivity = session.lastActivity
    if (!session.isChild && session.preset === 'cordis') workspace.creatorSessions += 1
    workspace.toolOutputBytes += session.toolOutputBytes || 0
    workspace.toolSchemaBytesMax = Math.max(workspace.toolSchemaBytesMax, session.toolSchemaBytes || 0)
    workspace.toolSchemaRepeatBytes += (session.toolSchemaBytes || 0) * (session.messages || 0)
    workspace.systemPromptBytesMax = Math.max(workspace.systemPromptBytesMax, session.systemPromptBytes || 0)
    workspace.systemPromptRepeatBytes += (session.systemPromptBytes || 0) * (session.messages || 0)
    if ((session.maxToolResult?.bytes || 0) > workspace.maxToolResult.bytes) {
      workspace.maxToolResult = { ...session.maxToolResult }
    }
    for (const tool of session.toolOutputs || []) {
      if (!workspace.toolOutputs.has(tool.name)) workspace.toolOutputs.set(tool.name, { name: tool.name, bytes: 0, calls: 0 })
      const record = workspace.toolOutputs.get(tool.name)
      record.bytes += tool.bytes
      record.calls += tool.calls
    }
    for (const row of session.usageByModel) {
      const key = modelKey(row.provider, row.model)
      if (!workspace.models.has(key)) {
        workspace.models.set(key, { provider: row.provider, model: row.model, kind: row.kind, usage: emptyUsage() })
      }
      mergeUsage(workspace.models.get(key).usage, row.usage)
      const kind = row.kind === 'free'
        ? workspace.free
        : row.kind === 'paid'
          ? workspace.paid
          : row.kind === 'quota'
            ? workspace.quota
            : workspace.unknown
      mergeUsage(kind, row.usage)
    }
  }

  const all = [...workspaces, ...pseudo.values()]
  const titleCounts = new Map()
  for (const workspace of all) titleCounts.set(workspace.title, (titleCounts.get(workspace.title) || 0) + 1)
  for (const workspace of all) {
    workspace.displayTitle = titleCounts.get(workspace.title) > 1
      ? `${workspace.title} · ${basename(workspace.path) || workspace.id.slice(0, 8)}`
      : workspace.title
  }
  for (const workspace of all) {
    workspace.context = scanWorkspace(workspace.path)
    workspace.totalSessions = workspace.sessions.length
    workspace.paidShare = workspace.usage.billed > 0 ? workspace.paid.billed / workspace.usage.billed : 0
    workspace.freeShare = workspace.usage.billed > 0 ? workspace.free.billed / workspace.usage.billed : 0
    workspace.cacheReadShare = workspace.usage.total > 0 ? workspace.usage.cacheRead / workspace.usage.total : 0
    workspace.topSessions = [...workspace.sessions]
      .sort((a, b) => b.usage.billed - a.usage.billed)
      .slice(0, 5)
  }

  // Registry order first; unregistered groups by billed usage.
  const registered = workspaces.filter(workspace => !workspace.unregistered)
  const extra = all.filter(workspace => workspace.unregistered).sort((a, b) => b.usage.billed - a.usage.billed)
  return [...registered, ...extra]
}

function sumGroups(groups) {
  const usage = emptyUsage()
  const paid = emptyUsage()
  const free = emptyUsage()
  const quota = emptyUsage()
  const unknown = emptyUsage()
  const models = new Map()
  const toolOutputs = new Map()
  let toolOutputBytes = 0
  let toolSchemaBytesMax = 0
  let toolSchemaRepeatBytes = 0
  let systemPromptBytesMax = 0
  let systemPromptRepeatBytes = 0
  let maxToolResult = { name: '', bytes: 0 }
  let rootSessions = 0
  let subagentSessions = 0
  let creatorSessions = 0
  for (const group of groups) {
    mergeUsage(usage, group.usage)
    mergeUsage(paid, group.paid)
    mergeUsage(free, group.free)
    mergeUsage(quota, group.quota)
    mergeUsage(unknown, group.unknown)
    rootSessions += group.rootSessions
    subagentSessions += group.subagentSessions
    creatorSessions += group.creatorSessions
    toolOutputBytes += group.toolOutputBytes || 0
    toolSchemaBytesMax = Math.max(toolSchemaBytesMax, group.toolSchemaBytesMax || 0)
    toolSchemaRepeatBytes += group.toolSchemaRepeatBytes || 0
    systemPromptBytesMax = Math.max(systemPromptBytesMax, group.systemPromptBytesMax || 0)
    systemPromptRepeatBytes += group.systemPromptRepeatBytes || 0
    if ((group.maxToolResult?.bytes || 0) > maxToolResult.bytes) maxToolResult = { ...group.maxToolResult }
    for (const tool of group.toolOutputs?.values() || []) {
      if (!toolOutputs.has(tool.name)) toolOutputs.set(tool.name, { name: tool.name, bytes: 0, calls: 0 })
      const record = toolOutputs.get(tool.name)
      record.bytes += tool.bytes
      record.calls += tool.calls
    }
    for (const [key, row] of group.models) {
      if (!models.has(key)) models.set(key, { provider: row.provider, model: row.model, kind: row.kind, usage: emptyUsage() })
      mergeUsage(models.get(key).usage, row.usage)
    }
  }
  return {
    usage,
    paid,
    free,
    quota,
    unknown,
    models,
    toolOutputs,
    toolOutputBytes,
    toolSchemaBytesMax,
    toolSchemaRepeatBytes,
    systemPromptBytesMax,
    systemPromptRepeatBytes,
    maxToolResult,
    rootSessions,
    subagentSessions,
    totalSessions: rootSessions + subagentSessions,
    creatorSessions,
    paidShare: usage.billed > 0 ? paid.billed / usage.billed : 0,
    freeShare: usage.billed > 0 ? free.billed / usage.billed : 0,
    cacheReadShare: usage.total > 0 ? usage.cacheRead / usage.total : 0,
  }
}

function scanWorkspace(path) {
  const result = {
    status: 'missing',
    exists: false,
    agentsBytes: 0,
    readmeBytes: 0,
    contextBytes: 0,
    fileCount: 0,
    dirCount: 0,
    largest: [],
    packageName: '',
    error: '',
  }
  if (!path || !existsSync(path)) return result
  const stat = statOrNull(path)
  if (!stat || !stat.isDirectory()) {
    result.status = 'not-directory'
    return result
  }
  result.status = 'ok'
  result.exists = true
  try {
    const entries = safeReaddir(path)
    let scanned = 0
    for (const entry of entries) {
      if (++scanned > MAX_WORKSPACE_ENTRIES) break
      const full = join(path, entry.name)
      let entryStat
      try {
        entryStat = lstatSync(full)
      } catch {
        continue
      }
      if (entryStat.isSymbolicLink()) continue
      if (entryStat.isDirectory()) {
        result.dirCount += 1
        continue
      }
      if (!entryStat.isFile()) continue
      result.fileCount += 1
      const ext = extname(entry.name).toLowerCase()
      if (entry.name === 'AGENTS.md') result.agentsBytes = entryStat.size
      if (entry.name === 'README.md') result.readmeBytes = entryStat.size
      if (TEXT_EXTENSIONS.has(ext)) {
        result.contextBytes += entryStat.size
        result.largest.push({ name: entry.name, bytes: entryStat.size })
      }
      if (entry.name === 'package.json') {
        const pkg = readJson(full, null)
        if (pkg && typeof pkg.name === 'string') result.packageName = pkg.name
      }
    }
    result.largest.sort((a, b) => b.bytes - a.bytes)
    result.largest = result.largest.slice(0, 5)
  } catch (error) {
    result.status = 'error'
    result.error = String(error?.message || error)
  }
  return result
}

function readFreeModelStats(home, since, config) {
  const root = join(home, 'our-free-model')
  const settings = readJson(join(root, 'settings.json'), {}) || {}
  const stats = readJson(join(root, 'stats.json'), null)
  const availability = readJson(join(root, 'availability.json'), null)
  const registry = readJson(join(home, 'team', 'registry.json'), null)
  const roles = readJson(join(home, 'team', 'roles.json'), null)

  const windowDays = new Set()
  for (let offset = 0; offset < 400; offset += 1) {
    const day = dateKey(new Date(Date.now() - offset * DAY_MS))
    if (Date.parse(`${day}T00:00:00`) < since) break
    windowDays.add(day)
  }

  const window = { input: 0, output: 0, reasoning: 0, cacheRead: 0, calls: 0, failed: 0, models: new Map() }
  const allTime = { input: 0, output: 0, reasoning: 0, cacheRead: 0, calls: 0, failed: 0, models: new Map() }
  if (stats && typeof stats === 'object') {
    for (const [day, record] of Object.entries(stats.days || {})) {
      if (!record || typeof record !== 'object') continue
      for (const [model, row] of Object.entries(record.models || {})) {
        const target = windowDays.has(day) ? window : null
        for (const bucket of [target, allTime]) {
          if (!bucket) continue
          if (!bucket.models.has(model)) {
            bucket.models.set(model, { input: 0, output: 0, reasoning: 0, cacheRead: 0, calls: 0, failed: 0 })
          }
          const item = bucket.models.get(model)
          item.input += number(row.input)
          item.output += number(row.output)
          item.reasoning += number(row.reasoning)
          item.cacheRead += number(row.cacheRead)
          item.calls += number(row.calls)
          item.failed += number(row.failed)
        }
      }
    }
    for (const bucket of [window, allTime]) {
      for (const item of bucket.models.values()) {
        bucket.input += item.input
        bucket.output += item.output
        bucket.reasoning += item.reasoning
        bucket.cacheRead += item.cacheRead
        bucket.calls += item.calls
        bucket.failed += item.failed
      }
    }
  }

  const models = [...(stats?.models ? Object.entries(stats.models) : [])].map(([id, row]) => ({
    id,
    input: number(row.input),
    output: number(row.output),
    reasoning: number(row.reasoning),
    cacheRead: number(row.cacheRead),
    calls: number(row.calls),
    failed: number(row.failed),
  })).sort((a, b) => (b.input + b.output + b.cacheRead) - (a.input + a.output + a.cacheRead))

  const lanes = availability?.results && typeof availability.results === 'object'
    ? Object.entries(availability.results).map(([id, row]) => ({
        id,
        state: String(row.state || 'unknown'),
        stale: row.stale === true,
        at: number(row.at),
      }))
    : []

  const tested = Array.isArray(registry?.tested) ? registry.tested : []
  const roleNames = ['keywords', 'intent', 'summarize', 'research', 'verify', 'quality', 'execution', 'long-context', 'format', 'route']
  const rolePicks = {}
  for (const role of roleNames) {
    rolePicks[role] = tested
      .filter(row => row && row.status === 'active' && Array.isArray(row.fit) && row.fit.includes(role))
      .sort((a, b) => (number(b.bench?.total) - number(a.bench?.total)) || (number(a.latencyMs) - number(b.latencyMs)))
      .slice(0, 3)
      .map(row => ({
        id: String(row.id || ''),
        channel: String(row.channel || ''),
        latencyMs: number(row.latencyMs),
        bench: number(row.bench?.total),
      }))
  }

  const savings = stats?.savings && typeof stats.savings === 'object'
    ? {
        bytesBefore: number(stats.savings.bytesBefore),
        bytesAfter: number(stats.savings.bytesAfter),
        saved: number(stats.savings.saved),
        blocks: number(stats.savings.blocks),
        calls: number(stats.savings.calls),
      }
    : null

  return {
    settings,
    stats,
    availability,
    registry,
    roles,
    window,
    allTime,
    models,
    lanes,
    rolePicks,
    savings,
    tokenSaver: settings?.tokenSaver || null,
    localOptimize: settings?.localOptimize || null,
    forward: settings?.forward || null,
    defaultMaxTokens: number(settings?.defaultMaxTokens),
    preferredFreeModels: config?.freeModels || {},
  }
}

function readProfileConfig(home, config) {
  const profileDir = join(home, 'profiles', 'desktop')
  const patch = readText(join(profileDir, 'cordis.patch.yml'))
  const pkg = readJson(join(profileDir, 'package.json'), null)
  const defaultBlock = extractBlock(patch, 'agent-default-model')
  const subagentBlock = extractBlock(patch, 'subagent-model-selection-settings')
  const presetBlock = extractBlock(patch, 'agent-preset-registry')

  const defaultModel = {
    provider: matchValue(defaultBlock, 'provider') || '',
    model: matchValue(defaultBlock, 'model') || '',
    reasoningEffort: matchValue(defaultBlock, 'reasoningEffort') || '',
  }

  const allowed = []
  let current = null
  for (const line of subagentBlock.split(/\r?\n/)) {
    const providerMatch = line.match(/^\s*-\s*provider:\s*(\S+)/)
    if (providerMatch) {
      current = { provider: providerMatch[1], model: '' }
      continue
    }
    const modelMatch = line.match(/^\s*model:\s*(\S+)/)
    if (current && modelMatch) {
      current.model = modelMatch[1]
      allowed.push(current)
      current = null
    }
  }

  return {
    profileDir,
    defaultModel,
    subagentAllowed: allowed,
    presetDefault: matchValue(presetBlock, 'default') || '',
    presetSelected: matchValue(presetBlock, 'selectedDefault') || '',
    bundles: Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles.map(String) : [],
    tokenSaver: config?.tokenSaver || null,
  }
}

function extractBlock(text, id) {
  if (!text) return ''
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex(line => line.trim() === `- id: ${id}`)
  if (start < 0) return ''
  let end = start + 1
  while (end < lines.length && !/^- id:/.test(lines[end])) end += 1
  return lines.slice(start, end).join('\n')
}

function matchValue(block, key) {
  const match = block.match(new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, 'm'))
  return match ? match[1].replace(/^['"]|['"]$/g, '') : ''
}

async function probeGateway(home, signal) {
  const settings = readJson(join(home, 'our-free-model', 'settings.json'), null)
  if (!settings) return { state: 'settings-missing' }
  if (settings.forward?.enabled !== true) return { state: 'disabled' }
  const host = settings.forward.host || '127.0.0.1'
  const port = Number(settings.forward.port) || 18899
  const key = String(settings.forwardKey || '')
  if (typeof fetch !== 'function') return { state: 'fetch-unavailable' }
  try {
    const timeout = AbortSignal.timeout(2000)
    const combined = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([timeout, signal])
      : timeout
    const response = await fetch(`http://${host}:${port}/v1/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: combined,
    })
    if (!response.ok) return { state: 'http-error', status: response.status, host, port }
    const data = await response.json().catch(() => null)
    const count = Array.isArray(data?.data) ? data.data.length : null
    return { state: 'ok', count, host, port }
  } catch (error) {
    return { state: 'unreachable', host, port, error: String(error?.message || error).slice(0, 160) }
  }
}

function buildFindings({ groups, totals, free, profile, gateway, thresholds, config }) {
  const findings = []
  const add = (finding) => findings.push({
    id: `f${findings.length + 1}`,
    severity: finding.severity || 'medium',
    score: finding.score || 0,
    title: finding.title,
    workspace: finding.workspace || '全局',
    evidence: finding.evidence || '',
    action: finding.action || '',
    saving: finding.saving || '待验证',
    risk: finding.risk || '低',
    rollback: finding.rollback || '无需回滚（只读建议）',
  })

  const paidBilled = totals.paid.billed
  const freeBilled = totals.free.billed
  const totalBilled = totals.usage.billed
  const paidShare = totalBilled > 0 ? paidBilled / totalBilled : 0
  const freeShare = totalBilled > 0 ? freeBilled / totalBilled : 0
  const cacheShare = totals.usage.total > 0 ? totals.usage.cacheRead / totals.usage.total : 0
  const freeWindow = free.window
  const freeCalls = freeWindow.calls || 0
  const freeFailed = freeWindow.failed || 0
  const freeSuccess = freeCalls > 0 ? (freeCalls - freeFailed) / freeCalls : null

  if (totalBilled > 0 && freeShare < (thresholds.freeShareTarget || 0.25) && paidShare > (thresholds.paidShareWarn || 0.8)) {
    const low = Math.round(paidBilled * 0.2)
    const high = Math.round(paidBilled * 0.4)
    add({
      severity: 'high',
      score: 100,
      title: '付费 token 占比过高，纯文本任务可先迁免费模型',
      workspace: '全局',
      evidence: `近 ${totals.totalSessions} 个会话：付费计费 ${formatNumber(paidBilled)}，免费 ${formatNumber(freeBilled)}，付费占比 ${percent(paidBilled, totalBilled)}；免费网关调用 ${formatNumber(freeCalls)} 次，成功率 ${freeSuccess === null ? '无数据' : percent(freeCalls - freeFailed, freeCalls)}。`,
      action: '把抽取、分类、摘要、翻译、只读初筛交给 `clerk.mjs` 或 `subagent` 的 `our-free-model`；DeepSeek 只保留判断、修改、验收。先挑 1–2 个低风险工作区试点。',
      saving: `按 20–40% 的付费计费任务可迁移估算，约 ${formatNumber(low)}–${formatNumber(high)} 计费 token/窗口（假设成立才成立）。`,
      risk: '低（仅迁移纯文本/只读任务；免费模型失败即升级）',
      rollback: '停用该工作区的免费优先约定，恢复原模型即可。',
    })
  }

  if (freeSuccess !== null && freeSuccess < (thresholds.freeSuccessWarn || 0.7) && freeCalls >= 10) {
    add({
      severity: 'high',
      score: 95,
      title: '免费车道失败率偏高，需保留 DeepSeek 兜底',
      workspace: '全局',
      evidence: `免费网关近期 ${formatNumber(freeCalls)} 次调用，失败 ${formatNumber(freeFailed)}，成功率 ${percent(freeCalls - freeFailed, freeCalls)}；统计来自 our-free-model stats。`,
      action: '免费模型只用于非关键草稿；连续 2 次失败或非法 JSON 立即升级 DeepSeek；把失败样例写入 `notes/free-model-failures.md`，并用 `probe.mjs` 复测后更新 `registry.json`。',
      saving: '不直接省 token，但避免“免费失败→重试→更贵”的隐性浪费。',
      risk: '中（免费质量波动）',
      rollback: '清理失败样例记录即可；不影响现有路由。',
    })
  }

  if (free.tokenSaver && (free.tokenSaver.enabled === false || free.tokenSaver.rtk === false)) {
    add({
      severity: 'high',
      score: 90,
      title: 'RTK 工具输出压缩未开启',
      workspace: '全局',
      evidence: `our-free-model tokenSaver = ${JSON.stringify(free.tokenSaver)}。`,
      action: '在 Our Free Model 设置里开启 `tokenSaver.enabled` 和 `tokenSaver.rtk`；`caveman`/`ponytail` 保持 off，避免改变代码/回答风格。',
      saving: free.savings ? `历史已节省 ${formatBytes(free.savings.saved)}；开启后按工具输出体积继续节省。` : '按工具输出体积估算，通常可省 5–20% 的输入侧 token。',
      risk: '低（压缩失败会透传原文）',
      rollback: '关闭开关即可。',
    })
  }

  if (totalBilled > 0 && cacheShare > (thresholds.cacheReadShareWarn || 0.6)) {
    const low = Math.round(totals.usage.cacheRead * 0.1)
    const high = Math.round(totals.usage.cacheRead * 0.25)
    add({
      severity: 'medium',
      score: 80,
      title: '缓存读占比高：上下文过长或重复读',
      workspace: '全局',
      evidence: `上下文 token ${formatNumber(totals.usage.total)}（含缓存读），其中缓存读 ${formatNumber(totals.usage.cacheRead)}（${percent(totals.usage.cacheRead, totals.usage.total)}）。`,
      action: '长会话及时 `/compact` 或拆新会话；读文件用 offset/limit，先用 grep/glob 定位；避免重复读同一大文件；子智能体只带最小上下文。',
      saving: `按缓存读的 10–25% 可压缩估算，约 ${formatNumber(low)}–${formatNumber(high)} 上下文 token/窗口（非计费金额；缓存读单价通常更低）。`,
      risk: '低（只影响上下文管理，不改结论）',
      rollback: '恢复原会话/读取方式即可。',
    })
  }

  const topTool = [...totals.toolOutputs.values()].sort((a, b) => b.bytes - a.bytes)[0]
  if (topTool && topTool.bytes > (thresholds.toolOutputBytesWarn || 1_000_000)) {
    add({
      severity: 'medium',
      score: 78,
      title: '工具输出是上下文大头，先改读取方式',
      workspace: '全局',
      evidence: `原始工具输出 ${formatBytes(totals.toolOutputBytes)}；最大来源 ${topTool.name}（${formatNumber(topTool.calls)} 条，${formatBytes(topTool.bytes)}）。最大单条 ${totals.maxToolResult?.name || '—'} ${formatBytes(totals.maxToolResult?.bytes || 0)}。`,
      action: '优先用 `read` 的 offset/limit、`grep`/`glob` 定位、`cordis_inspect_query` 指定单个 service、`plugin_manager` 只看需要的条目；大结果先落文件再分段读，避免整段回显。',
      saving: `按工具输出的 15–35% 可避免估算，约 ${formatBytes(Math.round(totals.toolOutputBytes * 0.15))}–${formatBytes(Math.round(totals.toolOutputBytes * 0.35))} 上下文文本/窗口（非计费金额）。`,
      risk: '低（只改读取方式，不改结论）',
      rollback: '恢复原来的读取方式即可。',
    })
  }

  if (totals.toolSchemaRepeatBytes > (thresholds.toolSchemaRepeatWarn || 10_000_000)) {
    const leanActive = profile.presetSelected === 'lean'
    add({
      severity: 'high',
      score: 82,
      title: leanActive ? '工具 schema 仍偏高，可进一步精简或拆会话' : '工具 schema 每轮重复，换精简预设收益最大',
      workspace: '全局',
      evidence: `工具 schema 峰值 ${formatBytes(totals.toolSchemaBytesMax)}；按消息数累计约 ${formatBytes(totals.toolSchemaRepeatBytes)}。当前默认预设是 ${profile.presetSelected || '未知'}；窗口内包含切换前用 cordis 跑的历史会话，新 lean 会话的实际值需下个窗口复查。`,
      action: leanActive
        ? '当前已是精简模式；若仍偏高，考虑把 plugin_manager/cordis inspect 留给插件开发会话，日常会话再减少常驻工具，或把长任务拆新会话。'
        : '日常任务切到“精简模式（省 token）”：去掉 workflow、schedule、goal、plugin-market、subagent-fork 等约 13 KB 的大 schema；需要时再切回 cordis/standard。',
      saving: `精简 schema 约 35–45%，预计每窗口减少 ${formatBytes(Math.round(totals.toolSchemaRepeatBytes * 0.35))}–${formatBytes(Math.round(totals.toolSchemaRepeatBytes * 0.45))} 上下文文本。`,
      risk: '中（精简模式不含 workflow/schedule/goal/fork；需要时切换预设）',
      rollback: '切回 cordis 预设即可。',
    })
  }

  if (totals.systemPromptRepeatBytes > (thresholds.systemPromptRepeatWarn || 5_000_000)) {
    add({
      severity: 'medium',
      score: 65,
      title: '系统提示/AGENTS 每轮重复，可压缩',
      workspace: '全局',
      evidence: `系统提示峰值 ${formatBytes(totals.systemPromptBytesMax)}；按消息数累计约 ${formatBytes(totals.systemPromptRepeatBytes)}。`,
      action: '把全局 AGENTS 压到只保留硬约束；不用的技能/插件停用；工作区 AGENTS 只留命令和质量门，长说明放 README。',
      saving: `按 10–20% 可压缩估算，约 ${formatBytes(Math.round(totals.systemPromptRepeatBytes * 0.1))}–${formatBytes(Math.round(totals.systemPromptRepeatBytes * 0.2))} 上下文文本。`,
      risk: '低（只删说明性文字，不删约束）',
      rollback: '恢复原 AGENTS 文件即可。',
    })
  }

  for (const group of groups) {
    if (!group || group.totalSessions === 0) continue
    const top = group.topSessions?.[0]
    const textTitles = group.sessions.filter(session => !session.isChild && /(审查|检查|统计|总结|整理|翻译|调研|搜索|列出|分析|review|summar|analy|research|extract|classif|translat)/i.test(session.title)).length
    if (group.paid.billed > 0 && group.free.billed === 0 && group.rootSessions >= 2) {
      add({
        severity: 'medium',
        score: 70,
        title: `${group.displayTitle || group.title}：全部走付费模型`,
        workspace: group.displayTitle || group.title,
        evidence: `${group.rootSessions} 个根会话，计费 token ${formatNumber(group.paid.billed)}，免费 token 0；最大会话「${cell(top?.title || '—', 60)}」${formatNumber(top?.usage?.billed || 0)}。`,
        action: '先挑标题含审查/统计/总结/整理的会话，用 `clerk.mjs` 重做只读部分；工具型/修改型任务仍走 DeepSeek。',
        saving: `按该工作区 15–30% 计费 token 可迁移估算，约 ${formatNumber(Math.round(group.paid.billed * 0.15))}–${formatNumber(Math.round(group.paid.billed * 0.3))}/窗口。`,
        risk: '低–中（取决于任务是否纯文本）',
        rollback: '该工作区继续用原模型。',
      })
    }
    if (group.paid.billed > 5_000_000 && group.freeShare < 0.25) {
      add({
        severity: 'high',
        score: 85,
        title: `${group.displayTitle || group.title}：付费量大且免费占比低`,
        workspace: group.displayTitle || group.title,
        evidence: `付费计费 ${formatNumber(group.paid.billed)}，免费计费 ${formatNumber(group.free.billed)}（免费占比 ${percent(group.free.billed, group.usage.billed)}），Creator 根会话 ${group.creatorSessions} 个。`,
        action: '在创造模式里把只读初筛、摘要、日志归类、文档草稿先交给 `clerk.mjs`/免费子智能体；DeepSeek 只做判断、修改和验收。先选 2–3 个标题明确是审查/总结的会话试点。',
        saving: `按付费计费的 15–30% 可迁移估算，约 ${formatNumber(Math.round(group.paid.billed * 0.15))}–${formatNumber(Math.round(group.paid.billed * 0.3))} 计费 token/窗口；未扣除免费失败升级的重试成本，免费失败率 60% 时应先小步试点。`,
        risk: '中（免费失败率偏高，必须保留升级门）',
        rollback: '停用该工作区的免费优先约定，恢复原模型。',
      })
    }
    if (textTitles > 0 && group.free.billed === 0) {
      add({
        severity: 'low',
        score: 50,
        title: `${group.displayTitle || group.title}：${textTitles} 个会话标题像纯文本任务`,
        workspace: group.displayTitle || group.title,
        evidence: `标题匹配审查/统计/总结/调研/分析等关键词的根会话 ${textTitles} 个；当前免费 token 为 0。`,
        action: '把这些会话的抽取/摘要/分类部分交给 `clerk.mjs`（`via:free` 才采用），结论由 DeepSeek 复核。',
        saving: '单会话按 500–3,000 计费 token 估算，实际取决于输入长度。',
        risk: '低',
        rollback: '不改变原会话；只是新增一条免费草稿。',
      })
    }
    if ((top?.usage?.total || 0) > (thresholds.sessionProcessedWarn || 1_000_000)) {
      add({
        severity: 'medium',
        score: 72,
        title: `${group.displayTitle || group.title}：存在超长会话`,
        workspace: group.displayTitle || group.title,
        evidence: `「${cell(top.title, 60)}」上下文 token ${formatNumber(top.usage.total)}（含缓存读），缓存读 ${formatNumber(top.usage.cacheRead)}。`,
        action: '该会话后续任务拆新会话；先 `/compact`；需要继续时只带结论和文件行段。',
        saving: '可减少后续每轮重复上下文；具体节省取决于剩余轮次。',
        risk: '低',
        rollback: '原会话保留，可随时继续。',
      })
    }
    const context = group.context || {}
    if (context.status === 'ok' && ((context.contextBytes || 0) > (thresholds.workspaceContextWarnBytes || 512 * 1024) || (context.agentsBytes || 0) > (thresholds.agentsWarnBytes || 32 * 1024))) {
      add({
        severity: 'low',
        score: 45,
        title: `${group.displayTitle || group.title}：根目录上下文文件偏大`,
        workspace: group.displayTitle || group.title,
        evidence: `根目录文本 ${formatBytes(context.contextBytes)}，AGENTS.md ${formatBytes(context.agentsBytes)}，README ${formatBytes(context.readmeBytes)}；最大的文件：${(context.largest || []).map(item => `${item.name} ${formatBytes(item.bytes)}`).join('、') || '—'}。`,
        action: 'AGENTS.md 只保留约束和命令；大文档移到子目录并按需读取；避免每轮自动加载。',
        saving: '每会话一次加载成本；大会话可省数千 token。',
        risk: '低',
        rollback: '文件仍在，恢复原内容即可。',
      })
    }
  }

  if (profile.subagentAllowed.length > 0 && !profile.subagentAllowed.some(item => classifyModel(item.provider, item.model) === 'free')) {
    add({
      severity: 'medium',
      score: 60,
      title: '子智能体未放行免费模型',
      workspace: '全局',
      evidence: `允许列表：${profile.subagentAllowed.map(item => `${item.provider}/${item.model}`).join('、') || '空'}。`,
      action: '在 `subagent-model-selection-settings.allowedModels` 中加入 `our-free-model` 的免费模型（建议 `reflection/beam-contributor`、`nvidia/nemotron-3-ultra-550b-a55b:free`、`nvidia/nemotron-3.5-super-vl:free`）。',
      saving: '让只读子任务可以直接走免费模型，减少付费子智能体调用。',
      risk: '低（只放行，不强制）',
      rollback: '从 allowedModels 删除即可。',
    })
  }

  if (gateway.state === 'disabled') {
    add({
      severity: 'medium',
      score: 65,
      title: '免费网关未开启，书记员会落 DeepSeek',
      workspace: '全局',
      evidence: `our-free-model 设置里 forward.enabled = ${JSON.stringify(free.forward?.enabled)}。`,
      action: '在 Our Free Model 设置中开启本地转发（默认 127.0.0.1:18899），或临时用直连 Ollama；确认 `clerk.mjs` 返回 `via:free`。',
      saving: '恢复免费通道后，纯文本任务不再消耗 DeepSeek 额度。',
      risk: '低',
      rollback: '关闭转发即可。',
    })
  } else if (gateway.state === 'unreachable' || gateway.state === 'http-error') {
    add({
      severity: 'medium',
      score: 60,
      title: '免费网关探测失败',
      workspace: '全局',
      evidence: `网关 ${gateway.host}:${gateway.port} 状态 ${gateway.state}${gateway.status ? ` HTTP ${gateway.status}` : ''}${gateway.error ? `：${gateway.error}` : ''}。`,
      action: '检查 DSH 进程和 Our Free Model 转发；必要时重启插件或改用直连 Ollama。',
      saving: '恢复后纯文本任务可回到免费通道。',
      risk: '低',
      rollback: '无状态变更。',
    })
  }

  if (free.lanes.some(lane => lane.stale)) {
    add({
      severity: 'low',
      score: 35,
      title: '免费通道健康数据已过期',
      workspace: '全局',
      evidence: `${free.lanes.filter(lane => lane.stale).length}/${free.lanes.length} 条通道标记 stale；lane = ${free.availability?.lane?.state || '未知'}。`,
      action: '运行 `node ~/.dsh/team/probe.mjs --limit 2` 复测，并按结果更新 `registry.json`；不要用过期数据做关键路由。',
      saving: '避免选到已限流的模型导致重试浪费。',
      risk: '低',
      rollback: 'probe 只更新 registry，可回滚文件。',
    })
  }

  if (profile.presetSelected && profile.presetSelected !== 'cordis' && profile.presetSelected !== 'lean') {
    add({
      severity: 'low',
      score: 30,
      title: '当前默认预设不是创造模式',
      workspace: '全局',
      evidence: `agent-preset-registry.selectedDefault = ${profile.presetSelected}；default = ${profile.presetDefault}。`,
      action: '需要创造模式免费优先时，在侧栏切到 cordis 预设；本工作区规则不受预设限制。',
      saving: '不影响本工作区；其他会话按需选择。',
      risk: '低',
      rollback: '切回原预设。',
    })
  }

  if (findings.length === 0) {
    add({
      severity: 'low',
      score: 1,
      title: '暂未发现高置信度节省项',
      workspace: '全局',
      evidence: '当前窗口内付费/免费结构、缓存读、免费成功率和配置均在阈值内。',
      action: '继续积累会话数据；需要时运行 `node audit.mjs --days 7` 做小窗口复查。',
      saving: '0',
      risk: '无',
      rollback: '无需回滚。',
    })
  }

  return findings
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
}

function buildSummary({ groups, totals, free, gateway, findings }) {
  const freeCalls = free.window.calls || 0
  const freeFailed = free.window.failed || 0
  return {
    workspaces: groups.length,
    activeWorkspaces: groups.filter(group => group.totalSessions > 0).length,
    sessions: totals.totalSessions,
    rootSessions: totals.rootSessions,
    subagentSessions: totals.subagentSessions,
    creatorSessions: totals.creatorSessions,
    totalProcessed: totals.usage.total,
    totalBilled: totals.usage.billed,
    paidBilled: totals.paid.billed,
    freeBilled: totals.free.billed,
    quotaBilled: totals.quota.billed,
    unknownBilled: totals.unknown.billed,
    cacheRead: totals.usage.cacheRead,
    paidShare: totals.paidShare,
    freeShare: totals.freeShare,
    cacheReadShare: totals.cacheReadShare,
    toolOutputBytes: totals.toolOutputBytes,
    toolSchemaBytesMax: totals.toolSchemaBytesMax,
    toolSchemaRepeatBytes: totals.toolSchemaRepeatBytes,
    systemPromptBytesMax: totals.systemPromptBytesMax,
    systemPromptRepeatBytes: totals.systemPromptRepeatBytes,
    maxToolResult: totals.maxToolResult,
    freeCalls,
    freeFailed,
    freeSuccessRate: freeCalls > 0 ? (freeCalls - freeFailed) / freeCalls : null,
    freeWindowProcessed: free.window.input + free.window.output + free.window.cacheRead,
    freeAllTimeProcessed: free.allTime.input + free.allTime.output + free.allTime.cacheRead,
    gateway,
    topFindings: findings.slice(0, 5).map(finding => `${finding.title}（${finding.workspace}）`),
  }
}

function renderReport(context) {
  const { days, since, now, groups, totals, free, profile, gateway, findings, summary } = context
  const lines = []
  lines.push(`# Token 审计报告 · ${dateKey()}`)
  lines.push('')
  lines.push(`生成时间：${shortTime(now)}`)
  lines.push(`窗口：最近 ${days} 天（${dateKey(new Date(since))} ~ ${dateKey(new Date(now))}）`)
  lines.push(`数据源：DSH 工作区注册表、会话日志 usage、our-free-model 统计、profile 配置、团队 registry。`)
  lines.push('')
  lines.push('## 一句话结论')
  lines.push('')
  if (findings.length === 0) {
    lines.push('- 暂未发现高置信度节省项；继续积累数据。')
  } else {
    for (const finding of findings.slice(0, 3)) {
      lines.push(`- **${finding.title}**：${finding.saving}`)
    }
  }
  lines.push('')
  lines.push('## 关键指标')
  lines.push('')
  lines.push(mdTable(
    ['指标', '数值', '说明'],
    [
      ['工作区 / 活跃工作区', `${summary.workspaces} / ${summary.activeWorkspaces}`, '有会话的工作区计入活跃'],
      ['会话（根 / 子智能体）', `${formatNumber(summary.rootSessions)} / ${formatNumber(summary.subagentSessions)}`, `共 ${formatNumber(summary.sessions)} 个`],
      ['上下文 token（含缓存读）', formatNumber(summary.totalProcessed), '所有 assistant usage 的 total；≠ 账单金额，缓存读单价通常更低'],
      ['计费 token（输入+输出+cacheWrite）', formatNumber(summary.totalBilled), '用于估算付费侧消耗，不含缓存读价格差异'],
      ['付费 / 免费 / 额度 / 未知', `${formatNumber(summary.paidBilled)} / ${formatNumber(summary.freeBilled)} / ${formatNumber(summary.quotaBilled)} / ${formatNumber(summary.unknownBilled)}`, '按 provider/model 分类'],
      ['缓存读', `${formatNumber(summary.cacheRead)}（${percent(summary.cacheRead, summary.totalProcessed)}）`, '占比高说明上下文长/重复读'],
      ['工具输出（原始字节）', formatBytes(summary.toolOutputBytes), 'tool/result 文本总量；pruner 会再裁剪'],
      ['工具 schema 峰值', formatBytes(summary.toolSchemaBytesMax), '每轮请求都携带的工具声明'],
      ['工具 schema 重复量', formatBytes(summary.toolSchemaRepeatBytes), '峰值 × 消息数；换精简预设可削减'],
      ['系统提示峰值', formatBytes(summary.systemPromptBytesMax), 'AGENTS/技能/人设等；每轮重复'],
      ['系统提示重复量', formatBytes(summary.systemPromptRepeatBytes), '峰值 × 消息数；可缩短 AGENTS/技能目录'],
      ['最大单条工具结果', summary.maxToolResult?.bytes ? `${summary.maxToolResult.name} ${formatBytes(summary.maxToolResult.bytes)}` : '—', '单条结果越大，越应该用 offset/limit 或分页'],
      ['免费网关', gatewayLabel(gateway), 'GET /v1/models 探测，不产生生成调用'],
      ['免费网关近期成功率', summary.freeSuccessRate === null ? '无数据' : percent(summary.freeCalls - summary.freeFailed, summary.freeCalls), `${formatNumber(summary.freeCalls)} 次，失败 ${formatNumber(summary.freeFailed)}`],
      ['RTK 已节省', free.savings ? `${formatBytes(free.savings.saved)}（${formatNumber(free.savings.blocks)} 个块）` : '无数据', 'our-free-model tokenSaver；只覆盖免费通道，主会话靠 tool-result-pruner/compaction'],
    ],
  ))
  lines.push('')
  lines.push('## 工作区')
  lines.push('')
  const workspaceRows = groups
    .filter(group => group.totalSessions > 0 || group.context?.status === 'ok')
    .sort((a, b) => b.usage.billed - a.usage.billed)
    .slice(0, 20)
    .map(group => [
      group.displayTitle || group.title,
      group.unregistered ? '未登记' : '已登记',
      formatNumber(group.rootSessions),
      formatNumber(group.subagentSessions),
      formatNumber(group.paid.billed),
      formatNumber(group.free.billed),
      formatNumber(group.usage.cacheRead),
      group.usage.billed > 0 ? percent(group.free.billed, group.usage.billed) : '—',
      group.topSessions?.[0] ? cell(group.topSessions[0].title, 40) : '—',
    ])
  if (workspaceRows.length === 0) {
    lines.push('当前窗口没有会话数据。')
  } else {
    lines.push(mdTable(
      ['工作区', '来源', '根会话', '子会话', '付费计费', '免费计费', '缓存读', '免费占比', '最大会话'],
      workspaceRows,
    ))
  }
  lines.push('')
  lines.push('## 上下文成本明细（Top 会话）')
  lines.push('')
  const costlySessions = groups
    .flatMap(group => (group.sessions || []).map(session => ({ group, session })))
    .sort((a, b) => b.session.usage.total - a.session.usage.total)
    .slice(0, 10)
  if (costlySessions.length === 0) {
    lines.push('没有会话数据。')
  } else {
    lines.push(mdTable(
      ['工作区', '会话', '消息', '上下文 token', '工具输出', '工具 schema', '系统提示', '最大工具结果'],
      costlySessions.map(({ group, session }) => [
        group.displayTitle || group.title,
        cell(session.title, 36),
        formatNumber(session.messages),
        formatNumber(session.usage.total),
        formatBytes(session.toolOutputBytes),
        formatBytes(session.toolSchemaBytes),
        formatBytes(session.systemPromptBytes),
        session.maxToolResult?.bytes ? `${session.maxToolResult.name} ${formatBytes(session.maxToolResult.bytes)}` : '—',
      ]),
    ))
  }
  lines.push('')
  lines.push('## 工具输出 Top')
  lines.push('')
  const toolOutputRows = [...totals.toolOutputs.values()]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 12)
    .map(tool => [tool.name, formatNumber(tool.calls), formatBytes(tool.bytes)])
  if (toolOutputRows.length === 0) lines.push('没有工具输出数据。')
  else lines.push(mdTable(['工具', '结果数', '原始输出'], toolOutputRows))
  lines.push('')
  lines.push('## 模型与通道')
  lines.push('')
  const modelRows = [...totals.models.entries()]
    .sort((a, b) => b[1].usage.billed - a[1].usage.billed)
    .slice(0, 15)
    .map(([, row]) => [
      `${row.provider}/${row.model}`,
      row.kind,
      formatNumber(row.usage.messages),
      formatNumber(row.usage.total),
      formatNumber(row.usage.billed),
      formatNumber(row.usage.cacheRead),
    ])
  if (modelRows.length === 0) lines.push('没有可归因到模型的 usage。')
  else lines.push(mdTable(['模型', '类型', '消息数', '上下文 token', '计费 token', '缓存读'], modelRows))
  lines.push('')
  lines.push('## 免费模型质量与岗位（stats.json 全量）')
  lines.push('')
  const topFree = free.models.slice(0, 8).map(row => [
    row.id,
    formatNumber(row.calls),
    formatNumber(row.failed),
    row.calls ? percent(row.calls - row.failed, row.calls) : '—',
    formatNumber(row.input + row.output + row.cacheRead),
  ])
  if (topFree.length > 0) {
    lines.push(mdTable(['免费模型', '调用', '失败', '成功率', '上下文 token'], topFree))
    lines.push('')
  }
  const roleGroups = new Map()
  for (const [role, picks] of Object.entries(free.rolePicks || {})) {
    if (!Array.isArray(picks) || picks.length === 0) continue
    const signature = picks.map(pick => pick.id).join('|')
    if (!roleGroups.has(signature)) roleGroups.set(signature, { roles: [], picks })
    roleGroups.get(signature).roles.push(role)
  }
  const roleRows = [...roleGroups.values()].map(group => [
    group.roles.join('、'),
    group.picks.map(pick => `${pick.id}（${pick.channel || '?'}，${pick.latencyMs || '?'}ms，bench ${pick.bench || '?'}）`).join('；'),
  ])
  if (roleRows.length > 0) {
    lines.push(mdTable(['岗位', '可用免费模型（按 registry）'], roleRows))
    lines.push('')
  }
  lines.push('## 建议（按预计节省排序）')
  lines.push('')
  if (findings.length === 0) {
    lines.push('暂无。')
  } else {
    for (const [index, finding] of findings.entries()) {
      lines.push(`### ${index + 1}. ${finding.title}`)
      lines.push('')
      lines.push(`- **工作区**：${finding.workspace}`)
      lines.push(`- **证据**：${finding.evidence}`)
      lines.push(`- **动作**：${finding.action}`)
      lines.push(`- **预计节省**：${finding.saving}`)
      lines.push(`- **质量风险**：${finding.risk}`)
      lines.push(`- **回滚**：${finding.rollback}`)
      lines.push('')
    }
  }
  lines.push('## 质量门（不可越过）')
  lines.push('')
  lines.push('- 免费模型只做：抽取、分类、关键词、摘要、翻译、只读初筛、日志归纳、草稿。')
  lines.push('- DeepSeek 保留：架构/方案、代码与配置修改、破坏性操作、安全判断、最终验收。')
  lines.push('- 免费模型连续 2 次失败、返回非法 JSON、或与证据冲突 → 升级 DeepSeek，并记录失败样例。')
  lines.push('- `clerk.mjs` 的 `via:deepseek` 表示已落付费，报告必须记录；升级重试成本要计入总账，不能只算免费成功的那部分。')
  lines.push('- 最终数字和结论必须由主模型对照原始证据复核；省 token 不能以正确性为代价。')
  lines.push('')
  lines.push('## 配置快照')
  lines.push('')
  lines.push(mdTable(
    ['配置', '值'],
    [
      ['默认模型', `${profile.defaultModel.provider || '—'}/${profile.defaultModel.model || '—'}（effort ${profile.defaultModel.reasoningEffort || '—'}）`],
      ['预设', `default=${profile.presetDefault || '—'}，selectedDefault=${profile.presetSelected || '—'}`],
      ['子智能体放行', profile.subagentAllowed.map(item => `${item.provider}/${item.model}`).join('、') || '—'],
      ['TokenSaver', free.tokenSaver ? `enabled=${free.tokenSaver.enabled}，rtk=${free.tokenSaver.rtk}，prompts=${JSON.stringify(free.tokenSaver.prompts || {})}` : '—'],
      ['本地优化', free.localOptimize ? JSON.stringify(free.localOptimize) : '—'],
      ['免费转发', free.forward ? `enabled=${free.forward.enabled}，${free.forward.host || '127.0.0.1'}:${free.forward.port || 18899}` : '—'],
      ['团队预算', free.roles?.budgets ? JSON.stringify(free.roles.budgets) : '—'],
      ['Bundle 数', String(profile.bundles.length)],
    ],
  ))
  lines.push('')
  lines.push('## 方法与限制')
  lines.push('')
  lines.push(`- 会话 usage 取自 ${'`session.v4.jsonl.zstd`'} 中的 assistant message；子智能体按 parentSession 归到根会话所在工作区。`)
  lines.push('- “计费 token” = input + output + cacheWrite，是估算口径；实际账单还取决于缓存价、供应商定价和重试。')
  lines.push('- 免费模型统计窗口来自 `~/.dsh/our-free-model/stats.json` 的日聚合；RTK 节省是字节数，不是 token 数。')
  lines.push('- RTK `tokenSaver` 只覆盖 `our-free-model` 转发请求；主 DeepSeek 会话的工具输出压缩由 DSH 的 `tool-result-pruner`/compaction 负责，不能把 RTK 节省当作主会话节省。')
  lines.push('- 缓存读的单价通常低于普通输入；本报告的“上下文 token”不等于账单金额，实际金额按供应商价格折算。')
  lines.push('- 未读取 API Key、完整会话正文或用户隐私；未调用 DeepSeek API；免费网关探测只发 GET /v1/models。')
  lines.push('- 未验证项：美元账单、Codex 额度、各供应商实时价格、免费模型每次调用的真实成本。')
  lines.push('- 窗口内包含切换 lean 之前用 cordis 跑的历史会话，因此工具 schema/系统提示的重复量会被旧会话抬高；新 lean 会话的实际值要在下个窗口单独看。')
  lines.push('')
  lines.push('## 下一步')
  lines.push('')
  lines.push('1. 先挑 1 个低风险工作区试点免费书记员/子智能体，跑 3 个只读任务，记录 `via` 与失败样例。')
  lines.push('2. 对超长会话执行 `/compact` 或拆新会话；下一窗口复查缓存读占比。')
  lines.push('3. 免费车道成功率低于阈值时，先跑 `probe.mjs` 复测，再决定是否扩大免费使用。')
  lines.push('4. 下个窗口复查 lean 会话的工具 schema 峰值是否从 ~38 KB 降到 ~24 KB；若没有下降，检查新会话是否真的选中“精简模式”。')
  lines.push('5. 所有配置变更先写成建议，由用户确认后再改 profile。')
  lines.push('')
  return lines.join('\n')
}

function gatewayLabel(gateway) {
  if (!gateway) return '未知'
  if (gateway.state === 'ok') return `正常（${gateway.count ?? '?'} 个模型）`
  if (gateway.state === 'disabled') return '未开启'
  if (gateway.state === 'skipped') return '已跳过探测'
  if (gateway.state === 'unreachable') return '不可达'
  if (gateway.state === 'http-error') return `HTTP ${gateway.status}`
  return gateway.state
}

function compactGroup(group) {
  return {
    id: group.id,
    title: group.title,
    displayTitle: group.displayTitle || group.title,
    path: group.path,
    unregistered: group.unregistered,
    status: group.context?.status || 'unknown',
    rootSessions: group.rootSessions,
    subagentSessions: group.subagentSessions,
    usage: group.usage,
    paid: group.paid,
    free: group.free,
    quota: group.quota,
    unknown: group.unknown,
    cacheReadShare: group.cacheReadShare,
    paidShare: group.paidShare,
    freeShare: group.freeShare,
    toolOutputBytes: group.toolOutputBytes,
    toolSchemaBytesMax: group.toolSchemaBytesMax,
    toolSchemaRepeatBytes: group.toolSchemaRepeatBytes,
    systemPromptBytesMax: group.systemPromptBytesMax,
    systemPromptRepeatBytes: group.systemPromptRepeatBytes,
    maxToolResult: group.maxToolResult,
    topTools: [...(group.toolOutputs?.values() || [])].sort((a, b) => b.bytes - a.bytes).slice(0, 8),
    context: group.context,
    topSessions: (group.topSessions || []).map(session => ({
      id: session.id,
      title: session.title,
      preset: session.preset,
      usage: session.usage,
      models: session.usageByModel.map(row => `${row.provider}/${row.model}`),
      lastActivity: session.lastActivity,
    })),
  }
}

function compactModels(models) {
  return [...models.entries()].map(([key, row]) => ({
    key,
    provider: row.provider,
    model: row.model,
    kind: row.kind,
    usage: row.usage,
  })).sort((a, b) => b.usage.billed - a.usage.billed)
}

function compactFree(free) {
  return {
    window: free.window,
    allTime: free.allTime,
    models: free.models,
    lanes: free.lanes,
    rolePicks: free.rolePicks,
    savings: free.savings,
    tokenSaver: free.tokenSaver,
    localOptimize: free.localOptimize,
    forward: free.forward ? { enabled: free.forward.enabled, host: free.forward.host, port: free.forward.port } : null,
  }
}

function compactProfile(profile) {
  return {
    defaultModel: profile.defaultModel,
    subagentAllowed: profile.subagentAllowed,
    presetDefault: profile.presetDefault,
    presetSelected: profile.presetSelected,
    bundles: profile.bundles,
  }
}

/** Directory of this module, handy for CLI defaults. */
export function moduleDir() {
  return dirname(fileURLToPath(import.meta.url))
}
