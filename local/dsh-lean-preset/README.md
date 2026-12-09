# dsh-lean-preset → 自动模式（全能力）

The bundle ID is still `dsh-lean-preset`, but the displayed preset is now
**自动模式（全能力）** (preset id `lean`). It keeps every capability needed for a
normal conversation so you never have to switch presets for a tool:

- core coding: pwsh/bash, fs, fs-search, jobs, web, ask-user, todo, skills,
  subagent/fork, Agent Teams, cordis inspect, plugin manager, present;
- workflow + workflow-ptc;
- schedule;
- goal;
- plugin market;
- Office;
- early compaction (0.6) and 4 KB tool-result pruning to control context.

The only deliberate omissions are plan mode and the `standard` fallback; they
are not required for normal capability use. `standard` remains a no-custom-tool
escape hatch for a broken tool schema, not part of the normal flow.

## Default behavior

The desktop profile's `agent-preset-registry` uses `selectedDefault: lean` for
new sessions, paired with `auto_start` (Codex analysis/options/flat plan) and
flat DSH subagents (default, max 3). The preset keeps the `delegation` group, so
the `subagent` tool is available by default; no per-conversation UI opt-in is
required.

DSH Agent Teams (“开启智能体协作”) is switched on by `auto_start` for
complex/parallelizable `dsh` tasks and left off for `direct`/Pi-isolated tasks;
no manual toggle. `pi_task` is reserved for high-risk/long/isolated work.

## Install

The bundle is installed from this directory with:

```text
plugin_manager install_bundle target=<absolute path to preset>
```

## Safety

This bundle only declares an agent preset; it contains no executable Host code.
