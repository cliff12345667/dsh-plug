# dsh-token-steward

Host-only bundle for the dedicated **Token 审计** workspace.

## What it does

1. **Workspace bootstrap** — on activation, calls `ctx.workspaceRegistry.create()`
   for the configured directory and title. The call is idempotent: an existing
   workspace is returned without changing its title.
2. **`token_audit` tool** — a read-only audit of DSH workspaces, sessions,
   model configuration and free-model stats. It is visible only to sessions
   whose cwd is the Token 审计 workspace, so other agents do not pay the tool
   schema cost.

The tool and the `audit.mjs` CLI share `lib/audit-core.mjs`. The tool writes the
full report under the workspace's `reports/` directory and returns a compact
summary.

## Runtime

The `token_audit` tool runs the workspace CLI (`audit.mjs`) with a system
Node 24+/26 and consumes its `--json` summary. This is deliberate: the Host's
Electron Node 24 zstd decoder did not expand the full session log in testing,
while the system Node CLI does. It prefers the standard Windows Node install
location; set an absolute `nodePath` in the bundle config only if Node lives
elsewhere. If no absolute path is found it fails closed rather than falling
back to a PATH lookup. Do not point it at an untrusted executable.

## Configuration

```yaml
- id: token-steward
  name: dsh-token-steward
  config:
    workspacePath: 'C:\Users\lenovo\Documents\deepseek-harness\token-audit-workspace'
    workspaceTitle: 'Token 审计'
```

## Safety

- Reads workspace records, session-log metadata/usage, profile config, free-model
  stats and top-level folder sizes.
- Does not read API keys, message bodies or credentials into the report.
- Writes only inside the configured workspace's `reports/` directory.
- The free-gateway probe is a `GET /v1/models`; it makes no generation call.

## Verification

- Plugin row `token-steward` active in **Plugins**.
- Workspace **Token 审计** appears in the sidebar.
- In a session whose cwd is the audit workspace, `token_audit` is callable; in
  other sessions it is hidden.
