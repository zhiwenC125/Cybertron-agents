# Cybertron for DeepSeek Harness

This bundle adds a `Cybertron` agent preset to DeepSeek Harness (DSH). The
preset mounts all 17 `cy_*` tools backed by the deterministic Cybertron Python
kernel and wires DSH Cordis governance hooks when those host services are
available. Installing the bundle does not leak `cy_*` tools or hooks into
other DSH presets or sessions.

## Tools Provided (17 `cy_*` Tools)

| Tool | Purpose |
| --- | --- |
| `cy_plan` | Create a validated plan graph, reuse a learned template, apply one revisioned graph op, or supersede a prior run. |
| `cy_state` | Read the run ledger projection: node status, ready nodes, `pending_merges`, milestone checkpoint hints, gates, and `next_actions`. |
| `cy_runs` | List persisted Cybertron runs in this project for cross-session recovery. |
| `cy_resume` | Adopt a persisted Cybertron run in the current DSH session. |
| `cy_new_run` | Mark the current non-terminal run to be superseded on the next `cy_plan`. |
| `cy_capabilities` | Inspect capability-to-role mappings, verification targets, and `.cybertron/project.json` effective write roots. |
| `cy_ask` | Trigger DSH's native approval card (`ctx.approval.request`) when available and approve/deny any pending `cy_escalate` grant request. |
| `cy_escalate` | Request a capability grant (`pkg.install`, `vcs.write`, `vcs.push`, `device`, `deploy`, `external.write`, `dangerous.confirm`, etc.). |
| `cy_check` | Run an isolated built-in (`lint`, `build`, `test`, `sim`) or custom `.cybertron/project.json` check target (`test:api`, `typecheck`, etc.). |
| `cy_shell` | Execute role-allow-listed software commands inside an isolated macOS sandbox copy for a bound `workspace-write` child dispatch. |
| `cy_verify` | Record independent acceptance findings (`megatronus`) against bound evidence. |
| `cy_review_reject` | Record a blocking L2 review rejection against a direct producer node. |
| `cy_delete` | Delete one declared `write_scope` path guarded by a `dangerous.confirm` human grant. |
| `cy_templates` | List learned plan templates distilled from completed runs. |
| `cy_metrics` | Read the project metrics panel or one run's detailed metrics. |
| `cy_worktree_merge` | Open DSH's native approval card for a completed parallel worktree branch; approved merges and cleans up, declined keeps the branch intact. |
| `cy_milestone` | Manage multi-run milestones (`create`, `list`, `status`, `attach_run`, `prepare_checkpoint`, `record_checkpoint`) and `vector-prime` checkpoints. |

## DSH Cordis Hooks & Governance Alignment

When loaded inside DSH (`@local/cybertron-dsh`), the bundle opportunistically
attaches to verified DSH host services while maintaining zero static imports of
`@deepseek-ai/dsh-*`:

1. **`ctx.tools.guard` (post-policy pre-dispatch guard)**:
   - Denies sensitive path reads (`read`, `glob`, `grep`, `view_file`, `list_dir`) matching `.env*`, private keys, `.ssh/**`, `.aws/**`, `.git/**`, etc.
   - Prevents direct orchestrator bypass: blocks direct file writes/deletes and direct shell execution from the root `prima` session.
   - Protects `.git/**`, `.opencode/**`, `opencode.jsonc`, `.cybertron/{runs,templates,worktrees,milestones,project.json}`, and `cybertron/registry.py`.
   - Enforces `read-only` access mode, worktree containment, and `write_scope` globs on bound child sessions.
2. **`tools/pre-execute` & `tools/result` (subagent dispatch lifecycle)**:
   - Parses Cybertron node cards (`[node_id] capability | write_scope`) on `subagent` calls, invokes Python kernel `before` / `bind` / `after` / `finish`, injects `cwd = worktree_path` for isolated parallel writers, and registers writable worktree roots via `ctx.sandboxPolicy.registerWritableRoot` when present.
   - Runs `gate_tool` and `danger-full-access` `intercept` checks on bound child writes and shell invocations.
3. **`ctx.approval.request` (native DSH approval card)**:
   - `cy_ask` maps `'allowed-once'` to `approval.granted` + `grant_approve(..., via='dsh.approval')`, and `'rejected'`/`'cancelled'` to `grant_deny`.
   - `cy_worktree_merge` refuses to merge if `approval` is unavailable, merges on `'allowed-once'`, and preserves the branch on `'rejected'`/`'cancelled'`.

## Host Alignment & Boundaries (OpenCode V2 vs DSH)

| Capability | OpenCode V2 (`cybertron.js`) | DeepSeek Harness (`cybertron/dsh_adapter`) |
| --- | --- | --- |
| 17 `cy_*` tools | Registered (`cy_plan` restricted to `thirteenth`) | Registered on the `Cybertron` preset (`cy_plan` held by single `prima` persona) |
| Agent split | Separate `prima` (dispatch) and `thirteenth` (planner) sessions + 11 specialist subagent configs | Single `Cybertron` preset (`prima` plans and dispatches `subagent` using kernel role rules; prompt explicitly forbids claiming a split `thirteenth` session) |
| Anti-direct-bypass & protected paths | Enforced via `tool.execute.before`, `session.hook('context')`, and `opencode.jsonc` rules | Enforced via `ctx.tools.guard` + `tools/pre-execute`; subagents do not receive Cybertron-only `opencode` agent files |
| Parallel `git worktree` isolation & `cy_shell` | Full `worktree_path` rewrite, `childPermissionRules`, and `cy_shell` (`host='opencode'`) | `cwd = worktree_path` injection, `ctx.sandboxPolicy.registerWritableRoot`, `guard` containment, and `cy_shell` (`host='dsh'`) |
| Native approval cards | `ctx.permission.assert` (`cy_ask`, `cy_worktree_merge`, exact external single-file writes) | `ctx.approval.request` (`cy_ask` + `grant_approve`, `cy_worktree_merge`); if a DSH host profile lacks `approval`, `cy_worktree_merge` fails closed and `cy_ask` records an unapproved `human.requested` |
| External single-file `external_scope` exact-content `kernel-receipt` | Exact per-file `permission.hook('evaluate')` state machine | Governed by DSH `SandboxMode` (`sandbox_permissions`); `evidence_level` stays `'host-approved'` for external writes |

## Install

Install the bundle directory with the plugin manager or:

```sh
dsh plugin --profile <profile> add /path/to/cybertron/dsh_adapter
```

Then start a new session and select the `Cybertron` preset.
