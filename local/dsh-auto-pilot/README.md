# dsh-auto-pilot

First-step autopilot for new DSH conversations.

## What it does

`auto_start(task)`:

1. calls `~/.dsh/team/analyze.mjs` — **Codex is the task analyst/advisor**, not
   just a difficulty classifier. It returns:
   - `analysis`: problem breakdown, constraints, unknowns;
   - `options`: 2–3 genuinely different creative approaches with tradeoffs;
   - `approach`: the recommended option;
   - `parallelizable` / `workstreams`: 0–3 independent bounded streams;
   - `steps`, `acceptance`, `risks`;
   - `difficulty/tier/mode/architecture` as metadata.
2. calls `~/.dsh/team/route.mjs` — capability-based model roles;
3. returns a **flat team** plus one architecture:
   - `direct` — simple task, lead does it, no unnecessary delegation;
   - `dsh` — **flat creator**: lead decides, Codex advises, up to 3 parallel
     bounded subagents, lead checks each result inline;
   - `pi` — only high-risk/long-running/isolated execution or explicit user
     request; Pi is an execution sandbox + independent review, not a management layer.

`nextPrompt` contains the original task, Codex options/plan and the flat
protocol (lead decides, max 3 workers, inline checks, no manager layers). For
`pi`, pass it to `pi_task`; for `dsh`, use it as the lead's plan.

`classify.mjs` is kept as a compatibility alias; it now delegates to
`analyze.mjs`.

## Important DSH constraint

An Agent preset is **locked after the first turn** (`agent-preset/locked`). `auto_start`
therefore cannot switch the live session's preset. It returns a logical mode and
execution architecture instead:

- default new sessions use **自动模式（全能力）** (preset id `lean`) with
  workflow/schedule/goal/fork/plugin market/Office already mounted; no manual
  preset switch for capabilities;
- `creator` is a **flat DSH mode**: lead + Codex advisor + up to 3 parallel
  subagents, not a Pi management layer;
- `pi` is reserved for high-risk/long/isolated work;
- `standard` is the known-good escape hatch without custom tools.

There is no attempt to lie about "switching preset"; the returned `currentPreset`
and `note` state this explicitly.

## Flat collaboration protocol

- One lead, one advisor. Codex proposes options and an upper bound; the lead
  decides, integrates and does final acceptance.
- Subagents are on by default for non-trivial parallelizable work: at most 3,
  one bounded deliverable/boundary/acceptance each, no nested delegation.
- Free models are bounded to read-only/extraction/format checks; no
  architecture, creative decisions, final acceptance or risky writes.
- Every worker result is checked inline by the lead; fail fast, reassign or
  upgrade immediately. No management layer and no final-only audit.
- **DSH Agent Teams (“开启智能体协作”) is auto-enabled**: for `dsh` tasks that
  are complex or have 2+ independent workstreams, `auto_start` calls
  `ctx.agentTeams.setEnabled(agent, true)`; simple `direct` and Pi-isolated
  tasks keep it off. No manual checkbox. `team_task_*` tools and the shared
  task policy become available immediately.
- `creator` is this flat mode, not an approval chain. Pi is reserved for
  high-risk/long/isolated work.

## Fallback chain

- Codex unavailable → deterministic analyst heuristic + `route.mjs` free/DeepSeek chain.
- Pi unavailable / unnecessary → do the work through ordinary DSH tools or flat `dsh`.
- A tool schema is broken → open a `standard` session (no `auto_start`/`pi_task`)
  and repair from there.
- Analyst process fails → conservative `medium/dsh` plan with analysis/steps, never a hard stop.

## Schema lesson

All tool schemas use standard JSON Schema: `required` is a **root-level array**,
never a boolean inside a property. The 2026-12-07 incident and fix are recorded
in `Token 审计/notes/incident-2026-12-07-pi-task-schema.md`.

## Verified

- Codex analysis of a simple summary task returned a concrete plan, options
  and flat workstreams with `planner=codex`.
- `auto_start` on the flat-collaboration task returned
  `complex/T2/creator/dsh`, **2 creative options**, 3 workstreams and a team:
  lead + Codex advisor + DeepSeek/free workers + lead-inline checker; planner
  `codex`.
- The same call auto-enabled **DSH Agent Teams**: result
  `agentTeamEnabled=true`; the session log gained `team/mode {enabled:true}`;
  the next request carried the Team policy and `team_task_*` tools. A
  `team_task_list` call returned an empty board successfully.
- `pi_task` smoke completed with `planner=codex`, 115s; independent audit was
  `inconclusive` for the trivial smoke task (honestly labelled, not upgraded to
  success).
- Analyst fallback with a forced timeout returned `planner=fallback` and a full
  analysis/options/approach/steps/acceptance/risks payload.
- Subagent request header: 37 tools, no `auto_start`/`pi_task`.

## Scope

`auto_start` and `pi_task` are exposed only to **root** `cordis`/`lean`
sessions. Subagents hide them (`origin=subagent`/`delegationDepth>0`) so a
delegated child cannot recursively start another autopilot or Pi run.
`standard` deliberately remains free of custom tools as the escape hatch.
