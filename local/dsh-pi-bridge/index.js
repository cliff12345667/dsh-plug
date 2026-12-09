/**
 * dsh-pi-bridge — call the PiWorkbench orchestrator from inside DSH.
 *
 * The Pi pipeline is: Codex/free planner -> task package fidelity agents ->
 * DSH headless execution -> independent audit. This Host tool spawns the
 * existing `run.mjs` entry, forwards the JSON event stream, and returns the
 * final status plus a visible step trace.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const DEFAULT_ORCHESTRATOR = join(
  process.env.LOCALAPPDATA || '',
  'PiWorkbench',
  'orchestrator',
  'run.mjs',
)
const DEFAULT_TASK_DIR = join(
  process.env.LOCALAPPDATA || '',
  'PiWorkbench',
  'team',
  'state',
  'tasks',
)
const TRACE_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'team', 'pi-traces')

export const name = 'pi-bridge'
export const inject = ['tools']

function findNode(config) {
  const candidates = []
  if (typeof config?.nodePath === 'string' && resolve(config.nodePath) === config.nodePath) {
    candidates.push(config.nodePath)
  }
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

function killTree(child) {
  if (!child?.pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
}

function newestTask(startedAt) {
  try {
    const files = readdirSync(DEFAULT_TASK_DIR)
      .filter(name => name.endsWith('.json'))
      .map(name => {
        const path = join(DEFAULT_TASK_DIR, name)
        try { return { path, mtime: statSync(path).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .filter(row => row.mtime >= startedAt - 2000)
      .sort((a, b) => b.mtime - a.mtime)
    if (files.length === 0) return null
    const task = JSON.parse(readFileSync(files[0].path, 'utf8'))
    return { path: files[0].path, task }
  } catch {
    return null
  }
}

function readTaskSummary(startedAt) {
  const row = newestTask(startedAt)
  if (!row) return { taskPath: '', planner: '' }
  return {
    taskPath: row.path,
    planner: String(row.task?.planner || row.task?.plannerMode || ''),
  }
}

function truncate(value, limit) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{orchestratorPath?: string, nodePath?: string}} [config]
 */
export function apply(ctx, config = {}) {
  const orchestratorPath = resolve(String(config.orchestratorPath || DEFAULT_ORCHESTRATOR))
  const node = findNode(config)

  ctx.tools.register({
    name: 'pi_task',
    description:
      'Run a complex multi-step task through the PiWorkbench orchestrator from this DSH session. '
      + 'Pi plans with Codex when available (free/DeepSeek fallback), builds a fidelity task package, '
      + 'executes through a DSH headless session, and independently audits the result. '
      + 'Use it only for high-risk, long-running or isolated execution that needs durable independent audit, '
      + 'or when the user explicitly asks for Pi; normal complex work should use flat DSH with parallel subagents. '
      + 'If auto_start returned architecture pi, pass its '
      + 'nextPrompt (Codex analysis + overall approach + steps + acceptance) as the prompt; Pi will refine and execute it. '
      + 'Returns the final status and the actual step trace.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: 'Complete task description. Include acceptance criteria and read-only/write expectations.',
        },
        cwd: {
          type: 'string',
          description: 'Workspace directory for Pi routing. Defaults to this session working directory.',
        },
        maxSteps: {
          type: 'integer',
          description: 'Maximum Pi execution steps, 1–6. Defaults to 3 to keep the call bounded.',
        },
        timeoutSec: {
          type: 'integer',
          description: 'Overall timeout in seconds, 60–1200. Defaults to 600.',
        },
        readOnly: {
          type: 'boolean',
          description: 'Run the Pi executor with read-only permission. Defaults to false.',
        },
      },
      required: ['prompt'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string' },
          text: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          planner: { type: 'string' },
          taskPath: { type: 'string' },
          tracePath: { type: 'string' },
          elapsedMs: { type: 'integer' },
        },
        required: ['status', 'text', 'steps', 'planner', 'taskPath', 'tracePath', 'elapsedMs'],
      },
      render: (_args, value) => {
        const lines = [
          `Pi ${value.status}${value.planner ? ` · planner ${value.planner}` : ''} · ${Math.round((value.elapsedMs || 0) / 1000)}s`,
          value.taskPath ? `任务档案：${value.taskPath}` : '',
          value.tracePath ? `过程日志：${value.tracePath}` : '',
          ...(value.steps || []).slice(-20).map(step => `- ${step}`),
          '',
          truncate(value.text, 6000),
        ].filter(Boolean)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 1_200_000,
    async execute(args, exec) {
      const prompt = String(args?.prompt || '').trim()
      if (!prompt) throw new Error('pi_task: prompt is required')
      if (!existsSync(orchestratorPath)) {
        throw new Error(`pi_task: orchestrator not found at ${orchestratorPath}`)
      }
      if (!node) {
        throw new Error('pi_task: system Node 24+/26 not found; configure nodePath on the pi-bridge bundle')
      }
      const maxSteps = Math.min(6, Math.max(1, Number(args?.maxSteps) || 3))
      const timeoutSec = Math.min(1200, Math.max(60, Number(args?.timeoutSec) || 600))
      let cwd = String(args?.cwd || '').trim()
      if (!cwd) {
        try {
          cwd = ctx.get('workingDirectory')?.get?.(exec?.agent?.session) || process.cwd()
        } catch {
          cwd = process.cwd()
        }
      }
      cwd = resolve(cwd)
      if (!existsSync(cwd)) throw new Error(`pi_task: cwd does not exist: ${cwd}`)

      const startedAt = Date.now()
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      mkdirSync(TRACE_DIR, { recursive: true })
      const tracePath = join(TRACE_DIR, `pi-${stamp}.log`)
      writeFileSync(tracePath, `# pi_task ${new Date().toISOString()}\n${prompt}\n\n`, 'utf8')

      const env = {
        ...process.env,
        PI_MAX_STEPS: String(maxSteps),
      }
      if (args?.readOnly === true) env.PI_DSH_PERMISSION = 'read-only'

      return await new Promise((resolvePromise, rejectPromise) => {
        const steps = []
        let result = null
        let stderr = ''
        let settled = false
        let timer = null

        const finish = (status, text, extra = {}) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          const task = readTaskSummary(startedAt)
          const elapsedMs = Date.now() - startedAt
          const finalSteps = steps.map(step => truncate(step, 500))
          try {
            writeFileSync(tracePath, [
              `# pi_task ${new Date().toISOString()}`,
              prompt,
              '',
              ...finalSteps.map(step => `- ${step}`),
              '',
              `status: ${status}`,
              `planner: ${task.planner || 'unknown'}`,
              `elapsedMs: ${elapsedMs}`,
              task.taskPath ? `task: ${task.taskPath}` : '',
              '',
              truncate(text, 12000),
            ].join('\n'), 'utf8')
          } catch { /* trace is best effort */ }
          resolvePromise({
            status,
            text: truncate(text, 12000),
            steps: finalSteps.slice(-40),
            planner: task.planner || '',
            taskPath: task.taskPath,
            tracePath,
            elapsedMs,
          })
        }

        let child
        try {
          child = spawn(node, [orchestratorPath, '--cwd', cwd], {
            cwd,
            env,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
        } catch (error) {
          rejectPromise(new Error(`pi_task: failed to start orchestrator: ${error?.message || error}`))
          return
        }

        const onLine = line => {
          const text = String(line || '').trim()
          if (!text) return
          let event
          try { event = JSON.parse(text) } catch {
            steps.push(text)
            return
          }
          if (event.type === 'step' && event.text) {
            steps.push(String(event.text))
          } else if (event.type === 'result') {
            result = event
          }
        }
        const stdout = createInterface({ input: child.stdout })
        stdout.on('line', onLine)
        child.stderr.on('data', chunk => {
          stderr = `${stderr}${chunk.toString('utf8')}`.slice(-20_000)
        })
        child.on('error', error => {
          finish('error', `pi_task start error: ${error?.message || error}`)
        })
        child.on('close', code => {
          const status = result?.status || (code === 0 ? 'pass' : 'blocked')
          const text = result?.text || stderr || `Pi orchestrator exited ${code}`
          finish(status, text)
        })

        timer = setTimeout(() => {
          killTree(child)
          finish('timeout', `Pi 任务超过 ${timeoutSec}s 被终止。\n${stderr}`)
        }, timeoutSec * 1000)

        if (exec?.signal) {
          if (exec.signal.aborted) {
            killTree(child)
            finish('aborted', 'pi_task cancelled before start')
          } else {
            exec.signal.addEventListener('abort', () => {
              killTree(child)
              finish('aborted', 'pi_task cancelled')
            }, { once: true })
          }
        }

        child.stdin.write(JSON.stringify({ prompt, cwd, history: [] }))
        child.stdin.end()
      })
    },
  }, {
    // Keep a known-good escape hatch: only root cordis/lean sessions expose
    // pi_task. A bad schema here can then be repaired from a standard session
    // instead of taking every agent down at once. Subagents never recurse.
    when: ({ agent }) => {
      const session = agent?.session
      const header = session?.header
      if (header?.origin === 'subagent' || Number(header?.delegationDepth || 0) > 0) return false
      try {
        const preset = ctx.get('agentPresets')?.presetForSession?.(session)
        return preset === 'cordis' || preset === 'lean'
      } catch {
        return true
      }
    },
  })
}
