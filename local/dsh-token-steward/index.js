/**
 * dsh-token-steward — Host-only bundle.
 *
 * 1. Bootstraps the dedicated Token 审计 workspace through the durable
 *    Workspace registry (idempotent; never renames an existing workspace).
 * 2. Registers `token_audit`, a read-only audit tool that is visible only to
 *    sessions whose cwd is that workspace. Other agents do not pay its schema.
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const DEFAULT_WORKSPACE = 'C:\\Users\\lenovo\\Documents\\deepseek-harness\\token-audit-workspace'
const DEFAULT_TITLE = 'Token 审计'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'token-steward'

/** Needs the tool registry; the workspace registry is injected optionally. */
export const inject = ['tools']

function samePath(a, b) {
  if (!a || !b) return false
  const clean = value => resolve(String(value)).replace(/[\\/]+$/, '').toLowerCase()
  return clean(a) === clean(b)
}

function bytes(value) {
  const n = Number(value) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function loggerOf(ctx) {
  return ctx.logger ?? console
}

/**
 * Locate a system Node 24+/26 for the CLI. The Host Electron Node's zstd
 * decoder is not a substitute: it expands DSH session logs incompletely.
 * Prefer an explicit absolute path or the standard Windows install location;
 * fall back to PATH only as a last resort.
 */
function findNode(config) {
  const candidates = []
  if (typeof config?.nodePath === 'string' && isAbsolute(config.nodePath)) candidates.push(config.nodePath)
  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'nodejs', 'node.exe'))
    if (process.env['ProgramFiles(x86)']) candidates.push(join(process.env['ProgramFiles(x86)'], 'nodejs', 'node.exe'))
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'))
  }
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) return candidate
    } catch {
      // try the next candidate
    }
  }
  return ''
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{workspacePath?: string, workspaceTitle?: string}} [config]
 */
export function apply(ctx, config = {}) {
  const workspacePath = String(config.workspacePath || DEFAULT_WORKSPACE)
  const workspaceTitle = String(config.workspaceTitle || DEFAULT_TITLE)

  try {
    mkdirSync(workspacePath, { recursive: true })
  } catch (error) {
    loggerOf(ctx).warn?.(`[token-steward] cannot create workspace directory ${workspacePath}: ${error?.message || error}`)
  }

  ctx.inject(['workspaceRegistry'], scope => {
    const registry = scope.workspaceRegistry
    Promise.resolve()
      .then(() => registry.create(workspacePath, workspaceTitle))
      .then(workspace => {
        loggerOf(ctx).info?.(`[token-steward] workspace ready: ${workspace?.title || workspaceTitle} (${workspacePath})`)
      })
      .catch(error => {
        loggerOf(ctx).warn?.(`[token-steward] workspace registration failed: ${error?.message || error}`)
      })
  })

  ctx.tools.register({
    name: 'token_audit',
    description:
      'Run a read-only token/quota audit across DSH workspaces and sessions. '
      + 'Returns a compact summary and writes the full Markdown report into the Token 审计 workspace. '
      + 'This tool is only available to sessions whose working directory is that workspace; '
      + 'it never modifies other workspaces and never reads message bodies, credentials or API keys.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        days: {
          type: 'integer',
          description: 'Audit window in days, 1–365. Defaults to 30.',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace title/path/id filter. Omit for all workspaces.',
        },
        writeReport: {
          type: 'boolean',
          description: 'Write reports/latest.md, latest.json and the dated snapshot. Defaults to true.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          generatedAt: { type: 'string' },
          summary: { type: 'string' },
          reportPath: { type: 'string' },
          workspaces: { type: 'integer' },
          sessions: { type: 'integer' },
          totalBilled: { type: 'integer' },
          paidBilled: { type: 'integer' },
          freeBilled: { type: 'integer' },
          topFindings: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        required: ['generatedAt', 'summary', 'reportPath', 'workspaces', 'sessions', 'totalBilled', 'paidBilled', 'freeBilled', 'topFindings'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          value.summary,
          value.reportPath ? `报告：${value.reportPath}` : '报告：未写盘（writeReport=false）',
          value.topFindings.length > 0 ? `优先看：${value.topFindings.join('；')}` : '优先看：暂无高置信度项',
        ].join('\n'),
      }],
    },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const days = Number(args?.days ?? 30)
      if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
        throw new Error('token_audit: days must be an integer between 1 and 365')
      }
      // The Host's Electron Node may ship a zstd decoder that cannot fully
      // expand DSH session logs. Run the audit through the system Node that
      // the CLI already targets (Node 24+/26), then consume its JSON summary.
      const cli = join(workspacePath, 'audit.mjs')
      const workspaceFilter = typeof args?.workspace === 'string' ? args.workspace : ''
      const cliArgs = [cli, '--json', `--days=${days}`]
      if (workspaceFilter) cliArgs.push(`--workspace=${workspaceFilter}`)
      const writeReport = !(args?.writeReport === false || String(args?.writeReport).toLowerCase() === 'false')
      if (!writeReport) cliArgs.push('--no-write')
      const node = findNode(config)
      if (!node) throw new Error('token_audit: system Node 24+/26 not found; set an absolute nodePath in the bundle config')
      let stdout = ''
      try {
        const result = await execFileAsync(node, cliArgs, {
          cwd: workspacePath,
          windowsHide: true,
          timeout: 120_000,
          maxBuffer: 8 * 1024 * 1024,
          signal: exec?.signal,
        })
        stdout = String(result.stdout || '')
      } catch (error) {
        const detail = String(error?.stderr || error?.stdout || error?.message || error).slice(0, 2000)
        throw new Error(`token_audit failed: ${detail}`)
      }
      let parsed
      try {
        parsed = JSON.parse(stdout.trim())
      } catch {
        throw new Error(`token_audit returned non-JSON output: ${stdout.slice(0, 500)}`)
      }
      const summary = parsed.summary || {}
      const findings = Array.isArray(parsed.findings) ? parsed.findings : []
      return {
        generatedAt: String(parsed.generatedAt || new Date().toISOString()),
        summary: `Token 审计完成：${summary.workspaces || 0} 个工作区 / ${summary.sessions || 0} 个会话；`
          + `计费 token ${summary.totalBilled || 0}（付费 ${summary.paidBilled || 0} / 免费 ${summary.freeBilled || 0}）；`
          + `缓存读 ${summary.cacheRead || 0}（${Math.round((summary.cacheReadShare || 0) * 100)}%）；`
          + `工具输出 ${bytes(summary.toolOutputBytes)}；工具 schema 峰值 ${bytes(summary.toolSchemaBytesMax)}；`
          + `免费网关 ${summary.gateway?.state || 'unknown'}。`,
        reportPath: String(parsed.reportPath || ''),
        workspaces: Number(summary.workspaces) || 0,
        sessions: Number(summary.sessions) || 0,
        totalBilled: Number(summary.totalBilled) || 0,
        paidBilled: Number(summary.paidBilled) || 0,
        freeBilled: Number(summary.freeBilled) || 0,
        topFindings: findings.slice(0, 5).map(finding => `${finding.title}（${finding.workspace}）`),
      }
    },
  }, {
    when: ({ agent }) => {
      // `session.cwd` is the directory the session was created in. A subagent
      // may have been moved into this workspace later, so also consult the
      // effective working directory. Keep the tool hidden everywhere else.
      const headerCwd = agent?.session?.cwd
      let effective = ''
      try {
        effective = ctx.get('workingDirectory')?.get?.(agent?.session) || ''
      } catch {
        effective = ''
      }
      return samePath(headerCwd, workspacePath) || samePath(effective, workspacePath)
    },
  })
}
