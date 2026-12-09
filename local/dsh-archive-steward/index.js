/**
 * Archive steward — Host half.
 *
 * Two jobs for the sidebar's conversation piles:
 *
 * 1. Automatic grouping. The Workspace registry only groups Sessions whose
 *    canonical cwd it has a registration for; directories it never registered
 *    (a workbench folder that starts a new conversation per task, a scratch
 *    project, an agent's own workspace) all collapse into "Ungrouped". This
 *    half walks the Session corpus on startup and whenever a Session is
 *    created, and registers one Workspace per directory that has Sessions but
 *    no registration, so every conversation lands in a named group of its own
 *    instead of the shared pile.
 *
 * 2. One review per finished conversation. When a Session closes a turn and
 *    stays idle past a short grace period, the Host offers that Session a
 *    review: archive it (hide it from the sidebar) or keep it. Archiving is the
 *    shipped `workspaceRegistry.archiveSession`, so the conversation keeps its
 *    group position and stays searchable through the sidebar's
 *    "All conversations (show archived)" filter and its search box.
 *
 * The Host exposes two local routes for this plugin's own page:
 *   GET  /api/archive-steward/state?sessionId=<id> — JSON state for the poller
 *   POST /api/archive-steward/action               — archive / keep / mute / …
 *
 * The action route accepts loopback requests only, requires JSON, and binds
 * every archive to the nonce issued for the current idle review. Archiving is
 * user-authority, so it is intentionally not exposed as an agent tool.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, normalize, resolve, sep } from 'node:path'

const API_PREFIX = '/api/archive-steward'

/** Upper bound for the action request body. */
const MAX_BODY_BYTES = 4_096

/** How long a fresh auto-group notice stays in the client state. */
const GROUP_NOTICE_MS = 120_000

/** How many archived conversations the undo list remembers. */
const ARCHIVE_LOG_LIMIT = 50

const DEFAULT_CONFIG = {
  /** Register a Workspace for every Session directory that has none. */
  autoGroup: true,
  /** Only auto-group a directory once it owns at least this many Sessions. */
  minSessions: 1,
  /** Offer a review after a turn closes. */
  askAfterEnd: true,
  /** Quiet time after the turn closes before the review appears. */
  graceSeconds: 8,
}

/** @returns {string} the durable state directory for this plugin. */
function stateDirectory() {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'archive-steward')
}

/** @returns {string} the path of the durable state file. */
function stateFile() {
  return join(stateDirectory(), 'state.json')
}

/**
 * Host half of the archive steward bundle.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning loader context.
 */
export function apply(ctx) {
  /** @type {{config: typeof DEFAULT_CONFIG, muted: Set<string>, archived: Array<{id: string, title: string, at: number}>, lastGroup: null | {path: string, title: string, count: number, at: number}, autoTitles: Record<string, string>, loaded: boolean}} */
  const store = {
    config: { ...DEFAULT_CONFIG },
    muted: new Set(),
    archived: [],
    lastGroup: null,
    /** Directory path → the title this plugin last set, so a user rename wins. */
    autoTitles: {},
    loaded: false,
  }

  /**
   * One live review per Session.
   * @type {Map<string, {turn: number, endedAt: number, timer: NodeJS.Timeout | null, ask: null | {nonce: string, at: number, endedAt: number, turn: number}}>}
   */
  const reviews = new Map()

  /** @type {{active: boolean, queued: boolean, timer: NodeJS.Timeout | null}} */
  const grouping = { active: false, queued: false, timer: null }

  // ---------------------------------------------------------------------------
  // Durable state
  // ---------------------------------------------------------------------------

  /** Load muted Sessions, config, and the archive log once. */
  async function loadState() {
    if (store.loaded) return
    store.loaded = true
    let parsed
    try {
      parsed = JSON.parse(await readFile(stateFile(), 'utf8'))
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object') return
    if (parsed.config !== null && typeof parsed.config === 'object') {
      const config = parsed.config
      if (typeof config.autoGroup === 'boolean') store.config.autoGroup = config.autoGroup
      if (typeof config.askAfterEnd === 'boolean') store.config.askAfterEnd = config.askAfterEnd
      if (Number.isFinite(config.minSessions)) {
        store.config.minSessions = Math.max(1, Math.min(50, Math.floor(config.minSessions)))
      }
      if (Number.isFinite(config.graceSeconds)) {
        store.config.graceSeconds = Math.max(1, Math.min(600, Math.floor(config.graceSeconds)))
      }
    }
    if (Array.isArray(parsed.muted)) {
      for (const id of parsed.muted) if (typeof id === 'string') store.muted.add(id)
    }
    if (Array.isArray(parsed.archived)) {
      store.archived = parsed.archived
        .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
        .slice(0, ARCHIVE_LOG_LIMIT)
    }
    if (parsed.lastGroup !== null && typeof parsed.lastGroup === 'object'
      && typeof parsed.lastGroup.path === 'string') {
      store.lastGroup = {
        path: parsed.lastGroup.path,
        title: typeof parsed.lastGroup.title === 'string' ? parsed.lastGroup.title : basename(parsed.lastGroup.path),
        count: Number.isFinite(parsed.lastGroup.count) ? parsed.lastGroup.count : 0,
        at: Number.isFinite(parsed.lastGroup.at) ? parsed.lastGroup.at : 0,
      }
    }
    if (parsed.autoTitles !== null && typeof parsed.autoTitles === 'object' && !Array.isArray(parsed.autoTitles)) {
      for (const [path, title] of Object.entries(parsed.autoTitles)) {
        if (typeof path === 'string' && typeof title === 'string') store.autoTitles[path] = title
      }
    }
  }

  let saveTimer = null
  let saveChain = Promise.resolve()

  /** Persist the durable slice of the state, coalescing bursts. */
  function saveState() {
    if (saveTimer !== null) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      saveChain = saveChain.then(async () => {
        const payload = {
          version: 1,
          config: store.config,
          muted: [...store.muted],
          archived: store.archived.slice(0, ARCHIVE_LOG_LIMIT),
          lastGroup: store.lastGroup,
          autoTitles: store.autoTitles,
        }
        try {
          await mkdir(stateDirectory(), { recursive: true })
          const temporary = `${stateFile()}.${process.pid}.tmp`
          await writeFile(temporary, JSON.stringify(payload, null, 2), 'utf8')
          await rename(temporary, stateFile())
        } catch {
          // Persistence is best effort; the live state stays authoritative.
        }
      }).catch(() => {})
    }, 200)
    saveTimer.unref?.()
  }

  // ---------------------------------------------------------------------------
  // Service access and small helpers
  // ---------------------------------------------------------------------------

  /** @returns {any} the Session query service, when mounted. */
  const query = () => ctx.get('sessionQuery')
  /** @returns {any} the durable Workspace registry, when mounted. */
  const registry = () => ctx.get('workspaceRegistry')
  /** @returns {any} the live Agent service, when mounted. */
  const agents = () => ctx.get('agents')

  /** @param {string} sessionId - Session identity. @returns {boolean} whether its Agent is running. */
  function isRunning(sessionId) {
    const agent = agents()?.get(sessionId)
    return agent !== undefined && agent.status === 'running'
  }

  /** @param {string} sessionId - Session identity. @returns {boolean} whether the Session is archived. */
  function isArchived(sessionId) {
    const archives = registry()?.archivedSessionIds
    return Array.isArray(archives) && archives.includes(sessionId)
  }

  /**
   * Locate the Workspace that accounts for one Session.
   * @param {string} sessionId - Session identity.
   * @returns {{id: string, title: string, description: string} | null} the grouping, when any.
   */
  function workspaceOf(sessionId) {
    const workspaces = registry()?.list?.()
    if (!Array.isArray(workspaces)) return null
    for (const workspace of workspaces) {
      const ids = workspace?.sessionIds
      if (Array.isArray(ids) && ids.includes(sessionId)) {
        const category = classifyDirectory(String(workspace.path))
        return {
          id: String(workspace.id),
          title: String(workspace.title),
          description: category.description,
        }
      }
    }
    return null
  }

  /**
   * Read the first display title a session log carries.
   * @param {string} sessionId - Session identity.
   * @returns {Promise<string>} the title, or an empty string.
   */
  async function titleOf(sessionId) {
    try {
      const snapshot = await query()?.readTitle?.(sessionId)
      if (snapshot !== undefined && typeof snapshot.title === 'string') return snapshot.title
    } catch {
      // Fall through to the placeholder.
    }
    return ''
  }

  // ---------------------------------------------------------------------------
  // Review lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Drop the pending review for one Session, keeping any scheduled timer out.
   * @param {string} sessionId - Session identity.
   * @param {{keepTimer?: boolean}} [options] - whether to leave the timer alone.
   */
  function clearReview(sessionId, options = {}) {
    const entry = reviews.get(sessionId)
    if (entry === undefined) return
    if (entry.timer !== null && options.keepTimer !== true) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    entry.ask = null
    if (entry.timer === null) reviews.delete(sessionId)
  }

  /**
   * Offer the review once the conversation has been idle for the grace period.
   * @param {string} sessionId - Session identity.
   * @param {{turn: number, endedAt: number, timer: null, ask: null}} entry - review record.
   */
  function offerReview(sessionId, entry) {
    if (!store.config.askAfterEnd) return
    if (store.muted.has(sessionId)) return
    if (isArchived(sessionId)) return
    if (isRunning(sessionId)) return
    if (agents()?.get(sessionId) === undefined) return
    entry.ask = {
      nonce: randomBytes(9).toString('hex'),
      at: Date.now(),
      endedAt: entry.endedAt,
      turn: entry.turn,
    }
  }

  /**
   * Schedule the review that follows a closed turn.
   * @param {string} sessionId - Session identity.
   * @param {number} turn - the durable turn number that closed.
   */
  function scheduleReview(sessionId, turn) {
    const previous = reviews.get(sessionId)
    if (previous?.timer !== null && previous?.timer !== undefined) clearTimeout(previous.timer)
    /** @type {{turn: number, endedAt: number, timer: null | NodeJS.Timeout, ask: null}} */
    const entry = { turn, endedAt: Date.now(), timer: null, ask: null }
    const delay = Math.max(1_000, store.config.graceSeconds * 1_000)
    entry.timer = setTimeout(() => {
      entry.timer = null
      offerReview(sessionId, entry)
    }, delay)
    entry.timer.unref?.()
    reviews.set(sessionId, entry)
  }

  // ---------------------------------------------------------------------------
  // Auto grouping
  // ---------------------------------------------------------------------------

  /** @param {string} value - candidate directory. @returns {string} normalized comparison key. */
  function pathKey(value) {
    return normalize(resolve(value)).replaceAll('/', sep).toLowerCase()
  }

  /** @param {string} cwd - candidate directory. @returns {boolean} whether it should stay ungrouped. */
  function excludedDirectory(cwd) {
    let key
    try {
      key = pathKey(cwd)
    } catch {
      return true
    }
    const home = pathKey(process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh'))
    if (key === home || key.startsWith(`${home}${sep}`)) return true
    const temporary = pathKey(tmpdir())
    if (key === temporary || key.startsWith(`${temporary}${sep}`)) return true
    if (key.includes(`${sep}node_modules${sep}`)) return true
    if (key === pathKey(homedir())) return true
    const segments = key.split(sep).filter((segment) => segment !== '')
    if (segments.length <= 1) return true
    return false
  }

  /**
   * Classify one conversation directory into a readable Chinese sidebar
   * category. Every category carries a short title for the 32px row and one
   * sentence explaining what conversations it holds, so the sidebar itself
   * says what each group is for.
   * @param {string} cwd - canonical directory.
   * @returns {{key: string, title: string, description: string}} the category.
   */
  function classifyDirectory(cwd) {
    const trimmed = cwd.replace(/[\\/]+$/, '')
    /** @type {string[]} */
    const segments = trimmed.split(/[\\/]+/).filter((segment) => segment !== '')
    const generic = new Set(['工作文件', 'workspace', 'default-workspace', 'src', 'app', 'project', 'work', 'repo', '文档', 'documents'])
    /** @param {string} value - path segment. @returns {string} value capped for a sidebar row. */
    const cap = (value, limit = 32) => value.length > limit ? `${value.slice(0, limit - 1)}…` : value
    const leaf = segments.at(-1) ?? trimmed
    /** @returns {string} the nearest segment that reads like a name, not an opaque id. */
    const meaningfulAncestor = () => {
      for (let index = segments.length - 2; index >= 0; index -= 1) {
        const segment = segments[index]
        if (segment === undefined || segment === '') continue
        if (/^[0-9a-f]{8,}$/i.test(segment)) continue
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(segment)) continue
        if (/^\d{4}-\d{2}-\d{2}$/.test(segment)) continue
        if (generic.has(segment.toLowerCase())) continue
        return segment
      }
      return ''
    }

    if (/[\\/]PiWorkbench[\\/]/i.test(trimmed)) {
      return {
        key: 'workbench',
        title: '派工作台 · 工具对话',
        description: '派工作台每次任务都会新建一个对话，集中放这里；不需要的点「归档」即可，仍能搜索找回。',
      }
    }
    if (/[\\/]Codex[\\/]/i.test(trimmed)) {
      const weak = /^(ai|work|qa|temp|tmp|test|tests|new|web|node|data|src|app)$/i.test(leaf)
        || /^[0-9a-f]{16,}$/i.test(leaf)
        || /^\d{4}-\d{2}-\d{2}$/.test(leaf)
        || generic.has(leaf.toLowerCase())
      const tag = cap(weak ? (meaningfulAncestor() || leaf) : leaf, 14)
      return {
        key: 'codex',
        title: `代码任务 · ${tag}`,
        description: 'Codex 等代码工具在这个任务目录里留下的对话。',
      }
    }
    if (/deepseek-harness[\\/]default-workspace$/i.test(trimmed)) {
      return {
        key: 'main',
        title: '主工作区',
        description: 'DSH 的默认工作目录：日常开发、问答和插件维护都在这里。',
      }
    }
    if (/[\\/]Desktop[\\/]dsh-workspace$/i.test(trimmed)) {
      return {
        key: 'desktop',
        title: '桌面工作区',
        description: '桌面 dsh-workspace 目录里的对话，多为临时试验。',
      }
    }
    if (/[\\/]Documents[\\/]/i.test(trimmed)) {
      return {
        key: 'documents',
        title: `文档工作区 · ${cap(leaf, 12)}`,
        description: 'Documents 下这个目录产生的对话。',
      }
    }
    return {
      key: 'other',
      title: `其他工作区 · ${cap(leaf, 12)}`,
      description: '这个目录产生的对话。',
    }
  }

  /**
   * The title this plugin generated before categories existed. Used once to
   * recognise an auto-named group and rename it, without touching a title the
   * user set by hand.
   * @param {string} cwd - directory.
   * @returns {string} the legacy auto title.
   */
  function legacyTitleFor(cwd) {
    const trimmed = cwd.replace(/[\\/]+$/, '')
    /** @type {string[]} */
    const segments = trimmed.split(/[\\/]+/).filter((segment) => segment !== '')
    const generic = new Set(['工作文件', 'workspace', 'default-workspace', 'src', 'app', 'project', 'work', 'repo', '文档', 'documents'])
    const cap = (value) => value.length > 32 ? `${value.slice(0, 31)}…` : value
    const leaf = segments.at(-1) ?? trimmed
    const meaningfulAncestor = () => {
      for (let index = segments.length - 2; index >= 0; index -= 1) {
        const segment = segments[index]
        if (segment === undefined || segment === '') continue
        if (/^[0-9a-f]{8,}$/i.test(segment)) continue
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(segment)) continue
        if (/^\d{4}-\d{2}-\d{2}$/.test(segment)) continue
        if (generic.has(segment.toLowerCase())) continue
        return segment
      }
      return ''
    }
    if (generic.has(leaf.toLowerCase())) {
      const ancestor = meaningfulAncestor()
      return cap(ancestor === '' ? leaf : `${ancestor}/${leaf}`)
    }
    if (/^[0-9a-f]{16,}$/i.test(leaf)) {
      const ancestor = meaningfulAncestor()
      return cap(ancestor === '' ? `${leaf.slice(0, 8)}…` : `${ancestor}/${leaf.slice(0, 8)}…`)
    }
    return cap(leaf)
  }

  /**
   * Register a Workspace for every Session directory that has none.
   * @param {string} reason - diagnostic label for the log.
   * @returns {Promise<void>} resolution after the sweep settles.
   */
  async function ensureGrouping(reason) {
    if (!store.config.autoGroup) return
    const sessionQuery = query()
    const workspaceRegistry = registry()
    if (sessionQuery === undefined || workspaceRegistry === undefined) return
    if (grouping.active) {
      grouping.queued = true
      return
    }
    grouping.active = true
    try {
      /** @type {{header: any}[]} */
      let records
      try {
        records = await sessionQuery.listSessions()
      } catch {
        return
      }
      /** @type {Map<string, {cwd: string, sessions: {id: string, createdAt: number}[]}>} */
      const groups = new Map()
      for (const record of records) {
        const header = record?.header
        const cwd = header?.cwd
        if (typeof cwd !== 'string' || cwd === '') continue
        if (header.origin === 'subagent') continue
        if (header.parentSession !== undefined && header.parentSession !== null) continue
        if (header.isSeeded === true) continue
        if (excludedDirectory(cwd)) continue
        if (typeof header.id !== 'string') continue
        const key = pathKey(cwd)
        const session = { id: header.id, createdAt: Number.isFinite(header.createdAt) ? header.createdAt : 0 }
        const existing = groups.get(key)
        if (existing === undefined) {
          groups.set(key, { cwd: normalize(resolve(cwd)), sessions: [session] })
        } else {
          existing.sessions.push(session)
        }
      }

      const minimum = Math.max(1, Math.floor(store.config.minSessions))
      /** @type {Array<{path: string, title: string, count: number, at: number}>} */
      const created = []
      for (const group of groups.values()) {
        if (group.sessions.length < minimum) continue

        /** @type {any} */
        let workspace
        try {
          workspace = await workspaceRegistry.resolveByPath(group.cwd)
        } catch {
          continue
        }
        const category = classifyDirectory(String(workspace?.path ?? group.cwd))
        let createdNow = false
        if (workspace === undefined) {
          try {
            workspace = await workspaceRegistry.create(group.cwd, category.title)
            createdNow = true
          } catch {
            continue
          }
        }

        // Only a title this plugin set itself may be rewritten: once the user
        // renames a group by hand, its title stops matching and stays theirs.
        const currentTitle = String(workspace.title)
        let renamed = false
        if (currentTitle !== category.title) {
          const ownedByPlugin = store.autoTitles[String(workspace.path)] === currentTitle
            || currentTitle === legacyTitleFor(String(workspace.path))
            || currentTitle === basename(String(workspace.path))
          if (ownedByPlugin) {
            try {
              await workspace.setTitle(category.title)
              store.autoTitles[String(workspace.path)] = category.title
              renamed = true
            } catch {
              // A failed rename keeps the previous title and is retried later.
            }
          } else {
            delete store.autoTitles[String(workspace.path)]
          }
        } else {
          store.autoTitles[String(workspace.path)] = category.title
        }

        // A workspace created at runtime starts with an empty candidate
        // account; the conversations already living in that directory are
        // adopted here. Oldest first, because every attach Session lands at
        // the head of the manual order.
        const accounted = new Set((workspace.sessionIds ?? []).map((id) => String(id)))
        const ordered = [...group.sessions].sort((left, right) => left.createdAt - right.createdAt)
        let attached = 0
        for (const session of ordered) {
          if (accounted.has(session.id)) continue
          try {
            await workspace.attachSession(session.id)
            attached += 1
          } catch {
            // A session whose directory no longer resolves cannot be validated.
          }
        }

        if (!createdNow && !renamed && attached === 0) continue
        created.push({
          path: String(workspace.path),
          title: String(workspace.title),
          count: group.sessions.length,
          at: Date.now(),
        })
      }

      if (created.length > 0) {
        store.lastGroup = created[created.length - 1]
        saveState()
        ctx.logger?.info?.(
          `archive-steward: registered ${created.length} workspace(s) for ${reason}: `
          + created.map((entry) => `${entry.title} (${entry.count})`).join(', '),
        )
      }
    } finally {
      grouping.active = false
      if (grouping.queued) {
        grouping.queued = false
        queueGrouping('queued session')
      }
    }
  }

  /** @param {string} reason - diagnostic label. */
  function queueGrouping(reason) {
    if (grouping.timer !== null) clearTimeout(grouping.timer)
    grouping.timer = setTimeout(() => {
      grouping.timer = null
      void ensureGrouping(reason)
    }, 2_500)
    grouping.timer.unref?.()
  }

  // ---------------------------------------------------------------------------
  // Archive actions
  // ---------------------------------------------------------------------------

  /**
   * Archive one Session and remember it for the undo list.
   * @param {string} sessionId - Session identity.
   * @returns {Promise<{ok: boolean, error?: string, title?: string}>} outcome.
   */
  async function archiveSession(sessionId) {
    const workspaceRegistry = registry()
    if (workspaceRegistry === undefined) return { ok: false, error: 'Workspace registry is not available.' }
    if (isRunning(sessionId)) return { ok: false, error: 'session-running' }
    if (isArchived(sessionId)) return { ok: true, title: await titleOf(sessionId) }
    const title = await titleOf(sessionId)
    try {
      await workspaceRegistry.archiveSession(sessionId)
    } catch (error) {
      const name = error?.name ?? ''
      if (name === 'WorkspaceActiveSessionError') return { ok: false, error: 'session-running' }
      return { ok: false, error: String(error?.message ?? error) }
    }
    store.archived = [
      { id: sessionId, title, at: Date.now() },
      ...store.archived.filter((entry) => entry.id !== sessionId),
    ].slice(0, ARCHIVE_LOG_LIMIT)
    clearReview(sessionId)
    saveState()
    return { ok: true, title }
  }

  /**
   * Restore one archived Session.
   * @param {string} sessionId - Session identity.
   * @returns {Promise<{ok: boolean, error?: string}>} outcome.
   */
  async function unarchiveSession(sessionId) {
    const workspaceRegistry = registry()
    if (workspaceRegistry === undefined) return { ok: false, error: 'Workspace registry is not available.' }
    try {
      await workspaceRegistry.unarchiveSession(sessionId)
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
    store.archived = store.archived.filter((entry) => entry.id !== sessionId)
    store.muted.delete(sessionId)
    saveState()
    return { ok: true }
  }

  // ---------------------------------------------------------------------------
  // Snapshot for the browser half
  // ---------------------------------------------------------------------------

  /**
   * @param {string} sessionId - Session identity.
   * @returns {object} the JSON state the page polls.
   */
  function snapshot(sessionId) {
    const entry = reviews.get(sessionId)
    const now = Date.now()
    const lastGroup = store.lastGroup !== null && now - store.lastGroup.at <= GROUP_NOTICE_MS
      ? store.lastGroup
      : null
    return {
      v: 1,
      ok: true,
      now,
      sessionId,
      reachable: true,
      archived: registry() === undefined ? false : isArchived(sessionId),
      muted: store.muted.has(sessionId),
      running: isRunning(sessionId),
      workspace: workspaceOf(sessionId),
      ask: entry?.ask ?? null,
      lastGroup,
      config: { ...store.config },
      archivedCount: Array.isArray(registry()?.archivedSessionIds)
        ? registry().archivedSessionIds.length
        : store.archived.length,
      recentArchived: store.archived.slice(0, 5),
    }
  }

  // ---------------------------------------------------------------------------
  // Local HTTP API for the plugin page
  // ---------------------------------------------------------------------------

  /** @param {import('node:http').ServerResponse} res - response owner. @param {number} status - HTTP status. @param {object} payload - JSON body. */
  function sendJson(res, status, payload) {
    try {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(payload))
    } catch {
      try {
        res.destroy()
      } catch {
        // The socket is already gone.
      }
    }
  }

  /** @param {import('node:http').IncomingMessage} req - action request. @returns {Promise<object>} parsed JSON body. */
  function readJsonBody(req) {
    return new Promise((resolveBody, rejectBody) => {
      let size = 0
      let settled = false
      const chunks = []
      const fail = (error) => {
        if (settled) return
        settled = true
        rejectBody(error)
      }
      req.on('data', (chunk) => {
        if (settled) return
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          const error = new Error('Request body is too large.')
          error.statusCode = 413
          fail(error)
          req.resume()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (settled) return
        settled = true
        try {
          const text = Buffer.concat(chunks).toString('utf8')
          const parsed = text === '' ? {} : JSON.parse(text)
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Expected a JSON object.')
          }
          resolveBody(parsed)
        } catch (error) {
          rejectBody(error)
        }
      })
      req.on('error', fail)
    })
  }

  /**
   * Only this machine's loopback client may archive, and a browser Origin, when
   * present, must match this server's own origin.
   * @param {import('node:http').IncomingMessage} req - action request.
   * @param {any} server - serving web server.
   * @returns {boolean} whether the request is admitted.
   */
  function isAllowedRequest(req, server) {
    const address = req.socket?.remoteAddress ?? ''
    const loopback = address === '127.0.0.1'
      || address === '::1'
      || address === '::ffff:127.0.0.1'
    if (!loopback) return false
    const origin = req.headers.origin
    if (typeof origin !== 'string' || origin === '') return true
    try {
      return new URL(origin).origin === new URL(server.getOrigin()).origin
    } catch {
      return false
    }
  }

  /**
   * Apply one browser action.
   * @param {Record<string, unknown>} body - parsed request body.
   * @returns {Promise<{ok: boolean, error?: string, state?: object, notice?: object}>} outcome.
   */
  async function applyAction(body) {
    const action = typeof body.action === 'string' ? body.action : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const nonce = typeof body.nonce === 'string' ? body.nonce : ''

    if (action === 'set-auto-group') {
      store.config.autoGroup = body.enabled !== false
      saveState()
      if (store.config.autoGroup) queueGrouping('toggle')
      return { ok: true }
    }

    if (sessionId === '') return { ok: false, error: 'Missing session id.' }

    switch (action) {
      case 'archive': {
        const entry = reviews.get(sessionId)
        if (entry?.ask !== null && entry?.ask !== undefined && entry.ask.nonce !== nonce) {
          return { ok: false, error: 'This review has expired. Ask again.' }
        }
        const result = await archiveSession(sessionId)
        if (!result.ok) return result
        return {
          ok: true,
          notice: { kind: 'archived', sessionId, title: result.title ?? '', at: Date.now() },
        }
      }
      case 'unarchive': {
        const result = await unarchiveSession(sessionId)
        if (!result.ok) return result
        return { ok: true, notice: { kind: 'unarchived', sessionId, at: Date.now() } }
      }
      case 'keep': {
        clearReview(sessionId)
        return { ok: true }
      }
      case 'later': {
        clearReview(sessionId)
        return { ok: true }
      }
      case 'mute': {
        store.muted.add(sessionId)
        clearReview(sessionId)
        saveState()
        return { ok: true }
      }
      case 'unmute': {
        store.muted.delete(sessionId)
        saveState()
        return { ok: true }
      }
      case 'regroup': {
        queueGrouping('manual')
        return { ok: true }
      }
      default:
        return { ok: false, error: `Unknown action: ${action}` }
    }
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  void loadState()

  // Turn boundaries and live status.
  ctx.inject(['agents', 'sessions', 'sessionQuery', 'workspaceRegistry'], (scope) => {
    scope.effect(() => {
      const offTurn = scope.on('session/event', (session, event) => {
        const sessionId = typeof session?.id === 'string' ? session.id : ''
        if (sessionId === '' || event === undefined) return
        if (event.type === 'turn/start') {
          clearReview(sessionId)
          return
        }
        if (event.type !== 'turn/end') return
        const reason = event.data?.reason
        if (reason?.kind === 'aborted' || reason?.kind === 'forked') {
          clearReview(sessionId)
          return
        }
        const header = session.header
        if (header?.origin === 'subagent') return
        if (header?.parentSession !== undefined && header?.parentSession !== null) return
        if (header?.isSeeded === true) return
        if (!store.loaded) void loadState().then(() => scheduleReview(sessionId, event.data?.turn ?? 0))
        else scheduleReview(sessionId, event.data?.turn ?? 0)
      })

      const offStatus = scope.on('agent/status', (payload) => {
        const sessionId = typeof payload?.agent?.id === 'string' ? payload.agent.id : ''
        if (sessionId === '') return
        if (payload.status === 'running') clearReview(sessionId)
        else if (reviews.has(sessionId)) {
          const entry = reviews.get(sessionId)
          if (entry?.timer === null && entry?.ask === null) reviews.delete(sessionId)
        }
      })

      const offCreated = scope.on('session/created', () => {
        queueGrouping('new session')
      })

      const offDisposed = scope.on('agent/disposed', (payload) => {
        const sessionId = typeof payload?.agent?.id === 'string' ? payload.agent.id : ''
        if (sessionId !== '') clearReview(sessionId)
      })

      const offArchived = scope.on('workspace/session-archived', (request) => {
        const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
        if (sessionId !== '') clearReview(sessionId)
      })

      return () => {
        offArchived()
        offDisposed()
        offCreated()
        offStatus()
        offTurn()
      }
    }, 'archive-steward: session tracking')

    // First sweep after the profile has settled.
    queueGrouping('startup')
  })

  // Local routes for the page.
  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer

    async function stateResource(request) {
      let sessionId = ''
      try {
        sessionId = new URL(request.url, 'http://localhost').searchParams.get('sessionId') ?? ''
      } catch {
        sessionId = ''
      }
      if (!store.loaded) await loadState()
      return new Response(JSON.stringify(snapshot(sessionId)), {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      })
    }

    async function actionHandler(req, res) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
        res.end('Method Not Allowed')
        return
      }
      if (!isAllowedRequest(req, server)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' })
        return
      }
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
      if (!contentType.includes('application/json')) {
        sendJson(res, 415, { ok: false, error: 'Expected application/json.' })
        return
      }
      if (!store.loaded) await loadState()
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJson(res, error?.statusCode === 413 ? 413 : 400, {
          ok: false,
          error: String(error?.message ?? error),
        })
        return
      }
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      try {
        const result = await applyAction(body)
        sendJson(res, result.ok ? 200 : 400, {
          ...result,
          state: sessionId === '' ? undefined : snapshot(sessionId),
        })
      } catch (error) {
        sendJson(res, 400, {
          ok: false,
          error: String(error?.message ?? error),
          state: sessionId === '' ? undefined : snapshot(sessionId),
        })
      }
    }

    scope.effect(() => {
      const offState = server.register({
        kind: 'exact',
        path: `${API_PREFIX}/state`,
        resource: stateResource,
      })
      const offAction = server.register({
        kind: 'exact',
        path: `${API_PREFIX}/action`,
        handler: actionHandler,
      })
      return () => {
        offAction()
        offState()
      }
    }, 'archive-steward: local routes')
  })

  // Teardown.
  ctx.effect(() => () => {
    for (const entry of reviews.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer)
    }
    reviews.clear()
    if (grouping.timer !== null) clearTimeout(grouping.timer)
    if (saveTimer !== null) clearTimeout(saveTimer)
  }, 'archive-steward: teardown')
}
