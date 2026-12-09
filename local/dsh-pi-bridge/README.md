# dsh-pi-bridge

Run the **PiWorkbench orchestrator from inside DSH** without opening the Pi UI.

## What it does

Registers a Host tool `pi_task`. The tool spawns
`%LOCALAPPDATA%\PiWorkbench\orchestrator\run.mjs` with a JSON request and
returns:

- final `status` / `text`;
- the actual **step trace** (`planner`, fidelity, execution, audit, fallbacks);
- the Pi task archive path;
- a local trace log under `~/.dsh/team/pi-traces/`;
- elapsed time.

The Pi pipeline remains: Codex/free planner → task-package fidelity agents →
DSH headless execution → independent audit. The bridge is only the transport,
so Codex, quota, model chains and fallback behavior stay in one place.

## Tool

```text
pi_task(
  prompt: string,
  cwd?: string,
  maxSteps?: 1..6 (default 3),
  timeoutSec?: 60..1200 (default 600),
  readOnly?: boolean (default false)
)
```

Use it **only** for high-risk, long-running or isolated execution that benefits
from Pi's durable audit, or when the user explicitly asks for Pi. Normal
complex work should use the flat DSH mode (lead + Codex advice + up to 3
parallel bounded subagents + inline checks). The `auto_start` tool from
`dsh-auto-pilot` returns `architecture: pi` only for the high-risk/long path;
pass its Codex-authored `nextPrompt` as `pi_task.prompt` instead of discarding
the analysis and re-planning from scratch. Pi is an execution sandbox + review
gate, not a management layer.

`pi_task` is exposed only to **root** `cordis` and `lean` sessions.
`origin=subagent`/`delegationDepth>0` children hide it to prevent recursive Pi
runs. `standard` and the other presets deliberately do not carry this tool
schema, so they remain a known-good escape hatch if a custom tool schema is
broken.

> Incident 2026-12-07: the first version used the shorthand `required: true`
> inside the `prompt` property while also using a root `required` array. The
> provider rejected the schema with HTTP 400 before any model turn, which made
> every new agent unusable. The schema is now standard JSON Schema (root
> `required` only), and new-tool installs require a new-session smoke test.

Example from a DSH session:

```text
pi_task {
  "prompt": "只读分析 ...，输出计划，不修改文件。",
  "cwd": "C:\\Users\\lenovo\\Documents\\deepseek-harness\\token-audit-workspace",
  "maxSteps": 3,
  "readOnly": true
}
```

## Prerequisites

- PiWorkbench orchestrator exists at
  `%LOCALAPPDATA%\PiWorkbench\orchestrator\run.mjs`.
- System Node 24+/26 is installed (the Host Electron Node's zstd decoder is not
  used here; the Pi orchestrator runs on system Node).
- Codex/ChatGPT is optional: when Codex preflight fails, Pi falls back by design.

## Configuration

```yaml
- id: pi-bridge
  name: dsh-pi-bridge
  config:
    orchestratorPath: 'C:\Users\lenovo\AppData\Local\PiWorkbench\orchestrator\run.mjs'
    # nodePath: 'C:\Program Files\nodejs\node.exe'  # optional absolute override
```

## Safety

- The Pi executor can modify files according to its own prompt; pass
  `readOnly: true` for analysis-only tasks.
- The tool returns the Pi step trace and final status; a `blocked` result is not
  converted into a success.
- Trace files are local under `~/.dsh/team/pi-traces/`; they may contain task
  text/paths. Do not publish them without review.
