/**
 * dsh-auto-pilot — first-step Codex analyst/planner for new conversations.
 *
 * `auto_start` asks Codex to analyse the problem and propose an overall
 * approach, steps, acceptance criteria and risks — not just a difficulty
 * label. It then combines that with the local model router and returns one of:
 *   direct  — simple task, lean session, do it directly
 *   dsh     — DSH split: route roles + free/paid subagents
 *   pi      — submit the full task to the Pi orchestrator (Codex planning ->
 *             DSH headless execution -> independent audit)
 *
 * DSH locks an Agent preset after its first turn, so this tool does not switch
 * the preset. The default session uses lean; "creator" work is delegated to Pi,
 * which has its own full DSH execution profile. Standard remains the escape hatch.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const DEFAULT_ANALYZE = join(process.env.DSH_HOME || join(process.env.USERPROFILE || '', '.dsh'), 'team', 'analyze.mjs')
const DEFAULT_ROUTE = join(process.env.DSH_HOME || join(process.env.USERPROFILE || '', '.dsh'), 'team', 'route.mjs')

function findNode(config) {
  const candidates = []
  if (typeof config?.nodePath === 'string' && resolve(config.nodePath) === config.nodePath) candidates.push(config.nodePath)
  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'nodejs', 'node.exe'))
    if (process.env['ProgramFiles(x86)']) candidates.push(join(process.env['ProgramFiles(x86)'], 'nodejs', 'node.exe'))
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'))
  }
  for (const candidate of candidates) {
    try { if (candidate && existsSync(candidate)) return candidate } catch { /* next */ }
  }
  return ''
}

function runNode(node, script, extraArgs, input, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    const child = spawn(node, [script, ...extraArgs], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }) } catch { /* ignore */ }
      rejectPromise(new Error(`timeout after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on('data', chunk => { stdout = `${stdout}${chunk.toString('utf8')}`.slice(-2_000_000) })
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-20_000) })
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) rejectPromise(new Error(stderr || `exit ${code}`))
      else resolvePromise(stdout)
    })
    child.stdin.write(input)
    child.stdin.end()
  })
}

function parseJson(text) {
  const raw = String(text || '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('no JSON object in output')
  return JSON.parse(raw.slice(start, end + 1))
}

function strings(value, limit) {
  return Array.isArray(value) ? value.map(String).map(item => item.trim()).filter(Boolean).slice(0, limit) : []
}

function roleLabel(route, key) {
  const row = route?.[key]?.selected
  return row ? `${row.provider}/${row.model}` : '未选择'
}

export const name = 'auto-pilot'
export const inject = ['tools']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{analyzePath?: string, classifyPath?: string, routePath?: string, nodePath?: string}} [config]
 */
export function apply(ctx, config = {}) {
  const analyzePath = resolve(String(config.analyzePath || config.classifyPath || DEFAULT_ANALYZE))
  const routePath = resolve(String(config.routePath || DEFAULT_ROUTE))
  const node = findNode(config)

  ctx.inject(['systemPrompt'], scope => {
    scope.systemPrompt.section({
      name: 'auto-pilot/first-step',
      order: 60,
      text: 'Root conversation with auto_start available: before answering or using other tools, call auto_start with the user request (skip only a pure greeting). It returns Codex analysis, options, a flat work plan, a team and a direct/dsh/pi architecture. You are the lead and make the final decision; Codex is an advisor/upper bound. Default to subagents for parallelizable work, max 3, no manager layers; check each result inline. DSH Agent Teams is enabled automatically for dsh complex/parallelizable tasks; never ask the user to toggle it. Subagents must not call auto_start; they execute only their delegated subtask.',
    })
  })

  ctx.tools.register({
    name: 'auto_start',
    description:
      'First step of a new conversation: ask Codex to analyse the problem, propose creative options and a flat plan, then choose the execution architecture. '
      + 'Returns Codex analysis/options/approach/steps plus a flat team, workstreams, one of direct/dsh/pi and a fallback chain. '
      + 'You are the lead and decide; Codex is an advisor. Subagents are on by default for parallelizable work (max 3, no nested delegation). '
      + 'Pi is reserved for high-risk/long-running/isolated execution, not the default complex path. '
      + 'It automatically enables DSH Agent Teams for flat dsh complex/parallelizable tasks (no manual toggle) and keeps it off for direct/Pi-isolated work.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: {
          type: 'string',
          description: 'The user request verbatim, including constraints/acceptance criteria.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace path for context; defaults to the current working directory.',
        },
      },
      required: ['task'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          difficulty: { type: 'string' },
          tier: { type: 'string' },
          mode: { type: 'string' },
          architecture: { type: 'string' },
          planner: { type: 'string' },
          currentPreset: { type: 'string' },
          analysis: { type: 'string' },
          approach: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          parallelizable: { type: 'boolean' },
          workstreams: { type: 'array', items: { type: 'string' } },
          agentTeamEnabled: { type: 'boolean' },
          agentTeamError: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          acceptance: { type: 'array', items: { type: 'string' } },
          risks: { type: 'array', items: { type: 'string' } },
          nextPrompt: { type: 'string' },
          reasons: { type: 'array', items: { type: 'string' } },
          team: {
            type: 'object',
            additionalProperties: false,
            properties: {
              lead: { type: 'string' },
              advisor: { type: 'string' },
              workers: { type: 'array', items: { type: 'string' } },
              checker: { type: 'string' },
            },
            required: ['lead', 'advisor', 'workers', 'checker'],
          },
          roles: {
            type: 'object',
            additionalProperties: false,
            properties: {
              planner: { type: 'string' },
              executor: { type: 'string' },
              reviewer: { type: 'string' },
              quick: { type: 'string' },
            },
            required: ['planner', 'executor', 'reviewer', 'quick'],
          },
          next: { type: 'string' },
          fallback: { type: 'string' },
          note: { type: 'string' },
          analyzeFallback: { type: 'string' },
        },
        required: [
          'difficulty', 'tier', 'mode', 'architecture', 'planner', 'currentPreset',
          'analysis', 'approach', 'options', 'parallelizable', 'workstreams', 'agentTeamEnabled', 'agentTeamError', 'steps', 'acceptance', 'risks', 'nextPrompt',
          'reasons', 'team', 'roles', 'next', 'fallback', 'note', 'analyzeFallback',
        ],
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `auto_start · ${value.difficulty}/${value.tier} · mode ${value.mode} · ${value.architecture} · planner ${value.planner}`,
          `当前 preset：${value.currentPreset}`,
          `Codex 分析：${value.analysis}`,
          `总体方案：${value.approach}`,
          value.options.length > 1 ? `Codex 备选：\n${value.options.map((option, index) => `${index + 1}. ${option}`).join('\n')}` : '',
          value.workstreams.length ? `可并行工作流：\n${value.workstreams.map((stream, index) => `${index + 1}. ${stream}`).join('\n')}` : '',
          `团队：lead ${value.team.lead}；顾问 ${value.team.advisor}；worker ${value.team.workers.join(' / ') || '无'}；校验 ${value.team.checker}`,
          `Agent Teams：${value.agentTeamEnabled ? '已自动开启' : '未开启'}${value.agentTeamError ? `（失败：${value.agentTeamError}）` : ''}`,
          value.steps.length ? `步骤：\n${value.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}` : '',
          value.acceptance.length ? `验收：${value.acceptance.join('；')}` : '',
          value.risks.length ? `风险：${value.risks.join('；')}` : '',
          `下一步：${value.next}`,
          `降级：${value.fallback}`,
          value.analyzeFallback ? `分析降级：${value.analyzeFallback}` : '',
          value.reasons.length ? `依据：${value.reasons.join('；')}` : '',
          `说明：${value.note}`,
        ].filter(Boolean).join('\n'),
      }],
    },
    timeoutMs: 300_000,
    async execute(args, exec) {
      const task = String(args?.task || '').trim()
      if (!task) throw new Error('auto_start: task is required')
      if (!node) throw new Error('auto_start: system Node 24+/26 not found')
      if (!existsSync(analyzePath)) throw new Error(`auto_start: analyst not found at ${analyzePath}`)

      let currentPreset = ''
      try {
        currentPreset = String(ctx.get('agentPresets')?.presetForSession?.(exec?.agent?.session) || '')
      } catch { currentPreset = '' }

      let analysis
      let analyzeFallback = ''
      try {
        const raw = await runNode(node, analyzePath, [], task, 180_000)
        analysis = parseJson(raw)
      } catch (error) {
        // The analyst itself has a deterministic fallback; if the process
        // failed, keep the conversation usable with a conservative plan.
        analysis = {
          difficulty: 'medium',
          tier: 'T2',
          mode: 'lean',
          architecture: 'dsh',
          needsTools: true,
          risk: 'medium',
          analysis: '分析器进程失败，按中等任务保守处理。',
          approach: '先只读确认目标与现状，再做最小改动，最后验证并复核。',
          options: ['最小改动、逐步验证'],
          parallelizable: false,
          workstreams: [],
          steps: ['明确目标与验收标准', '只读确认现状', '实施最小改动', '运行验证并复核'],
          acceptance: ['满足用户目标', '关键证据可复查', '改动可回滚'],
          risks: ['信息不足导致返工', '工具/网络失败导致中断'],
          reasons: ['分析器进程失败，按中等任务保守处理'],
          planner: 'fallback',
        }
        analyzeFallback = String(error?.message || error).slice(0, 300)
      }

      let route = null
      try {
        const raw = await runNode(node, routePath, ['--json'], task, 60_000)
        route = parseJson(raw)
      } catch { /* model roles are advisory */ }

      const difficulty = String(analysis.difficulty || 'medium')
      const architecture = ['direct', 'dsh', 'pi'].includes(analysis.architecture) ? analysis.architecture : 'dsh'
      const mode = ['lean', 'creator', 'standard'].includes(analysis.mode) ? analysis.mode : 'lean'
      const planner = String(analysis.planner || 'unknown')
      const roles = {
        planner: roleLabel(route, 'planner'),
        executor: roleLabel(route, 'executor'),
        reviewer: roleLabel(route, 'reviewer'),
        quick: roleLabel(route, 'quick'),
      }
      const analysisText = String(analysis.analysis || '').trim() || 'Codex 未提供问题分析。'
      const approach = String(analysis.approach || '').trim() || '先只读确认，再最小改动，最后验证复核。'
      const steps = Array.isArray(analysis.steps) && analysis.steps.length
        ? strings(analysis.steps, 8)
        : ['明确目标与验收标准', '只读确认现状', '实施最小改动', '运行验证并复核']
      const acceptance = Array.isArray(analysis.acceptance) && analysis.acceptance.length
        ? strings(analysis.acceptance, 6)
        : ['满足用户目标', '关键证据可复查', '改动可回滚']
      const risks = Array.isArray(analysis.risks) && analysis.risks.length
        ? strings(analysis.risks, 6)
        : ['信息不足导致返工', '工具/网络失败导致中断']
      const options = Array.isArray(analysis.options) && analysis.options.length
        ? strings(analysis.options, 3)
        : [approach]
      const parallelizable = analysis.parallelizable === true
        && Array.isArray(analysis.workstreams)
        && analysis.workstreams.length >= 2
      const workstreams = parallelizable ? strings(analysis.workstreams, 3) : []
      const team = {
        lead: 'lead（当前会话，最终决策）',
        advisor: planner === 'codex' ? `Codex（${roles.planner}）` : roles.planner,
        workers: parallelizable
          ? Array.from(new Set([roles.executor, roles.quick, roles.reviewer].filter(Boolean))).slice(0, 3)
          : [],
        checker: architecture === 'pi' ? 'Pi 独立复核 + lead 决策' : 'lead inline（每步检查）',
      }

      // DSH Agent Teams ("开启智能体协作") defaults off per root Session.
      // Enable it automatically only when this task needs flat collaboration:
      // dsh architecture and (multiple independent streams or complex/critical).
      // Simple/direct and Pi-isolated tasks keep it off to avoid schema/token cost.
      let agentTeamEnabled = false
      let agentTeamError = ''
      const shouldEnableAgentTeam = architecture === 'dsh'
        && (parallelizable || difficulty === 'complex' || difficulty === 'critical')
      if (shouldEnableAgentTeam) {
        try {
          const agentTeams = ctx.get('agentTeams')
          if (!agentTeams?.setEnabled) {
            agentTeamError = 'agentTeams service unavailable'
          } else {
            await agentTeams.setEnabled(exec.agent, true, exec.signal)
            agentTeamEnabled = true
          }
        } catch (error) {
          agentTeamError = String(error?.message || error).slice(0, 300)
        }
      }

      const planText = [
        `任务原文：${task}`,
        `Codex 分析：${analysisText}`,
        options.length > 1 ? `备选方案：\n${options.map((option, index) => `${index + 1}. ${option}`).join('\n')}` : `方案：${approach}`,
        `推荐方案：${approach}`,
        workstreams.length ? `可并行工作流：\n${workstreams.map((stream, index) => `${index + 1}. ${stream}`).join('\n')}` : '',
        `建议步骤：\n${steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}`,
        `验收标准：\n${acceptance.map((item, index) => `${index + 1}. ${item}`).join('\n')}`,
        `风险与缓解：\n${risks.map((item, index) => `${index + 1}. ${item}`).join('\n')}`,
      ].filter(Boolean).join('\n\n')
      const agentTeamLine = agentTeamEnabled
        ? 'DSH Agent Teams 已按难度自动开启（你不需要手动勾选）；用 team_task_* 共享任务板，仍由 lead 直接派工和验收。'
        : shouldEnableAgentTeam
          ? `DSH Agent Teams 自动开启失败（${agentTeamError || 'unknown'}），继续用 subagent + lead inline check。`
          : 'DSH Agent Teams 本任务不需要，保持关闭（direct 或 Pi 隔离）；不要为了开协作而拆任务。'
      const flatProtocol = `执行协议：你是 lead，最终决策者；Codex 只是顾问，方案是上限不是命令。按需选择方案；只用并行工作流拆最多 3 个子智能体，每个只做一个 bounded 任务并回传证据；每个结果立刻 inline 检查，失败当场改派/升级。不要设主管/经理/汇报层，不要等最后才发现问题。子智能体不得再委派。免费模型只做边界明确的只读/抽取/格式检查，不做架构/创造性决策/最终验收。${agentTeamLine}`
      const nextPrompt = `${planText}\n\n${flatProtocol}`

      const next = architecture === 'pi'
        ? '仅在高风险/长时/隔离执行需要 Pi 时调用 pi_task，prompt 使用 nextPrompt；Pi 是执行沙箱+独立复核，不是管理层，lead 仍决策。普通复杂任务用 dsh 扁平并行，不要默认上 Pi。'
        : architecture === 'dsh'
          ? `你是 lead：先决策并做核心；按 workstreams 最多 3 个并行子智能体，一人一个 bounded 任务；每个结果立刻 inline check；免费模型只做边界明确只读活；不设管理层、不等最终审计。${agentTeamEnabled ? 'Agent Teams 已自动开启，直接用 task board。' : agentTeamError ? 'Agent Teams 开启失败，按普通 subagent 继续。' : ''}`
          : '你是 lead：直接做；Codex 方案只作上限；只有出现 2 个以上独立只读子问题才用 2–3 个子智能体，不要为了用子智能体而拆分。'
      const note = '扁平协作：一主（lead）一顾问（Codex），最多 3 个并行 worker；lead 决策/整合/最终验收，Codex 提供创造性选项和上限。DSH preset 首轮后锁定，auto_start 不切换；默认自动模式（全能力，preset id lean），creator 是扁平 DSH 创造模式，standard 只作逃生舱。DSH 的 Agent Teams（开启智能体协作）已按难度自动开启/保持关闭，不需要用户勾选；子智能体不可再委派；免费模型有明确边界。Pi 只保留给高风险/长时/隔离场景，不作为普通复杂任务的默认层。'

      return {
        difficulty,
        tier: String(analysis.tier || 'T2'),
        mode,
        architecture,
        planner,
        currentPreset,
        analysis: analysisText,
        approach,
        options,
        parallelizable,
        workstreams,
        agentTeamEnabled,
        agentTeamError,
        steps,
        acceptance,
        risks,
        nextPrompt,
        reasons: Array.isArray(analysis.reasons) ? analysis.reasons.map(String).slice(0, 5) : [],
        team,
        roles,
        next,
        fallback: String(analysis.fallback || 'Pi 失败→直接 DSH；Codex 失败→route 免费/DeepSeek；工具 schema 坏→standard。'),
        note,
        analyzeFallback: analyzeFallback || String(analysis.fallbackReason || ''),
      }
    },
  }, {
    // Only root conversations analyse themselves; a subagent must not
    // recursively start another autopilot/Pi run.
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
