/**
 * Cybertron tools and Cordis governance hooks for DeepSeek Harness (DSH).
 *
 * The plugin stays self-contained without importing DSH internal packages so
 * profile/link-installed bundles load cleanly. It registers all 17 cy_*
 * kernel tools and opportunistically attaches `ctx.tools.guard`,
 * `tools/pre-execute`, `tools/result`, `ctx.approval`, and
 * `ctx.sandboxPolicy` when provided by the DSH runtime.
 */
import { callBridge, createDshGovernance, hostIdOf, jsonResult } from './bridge.js'

const defineTool = definition => definition

export const name = 'cybertron-dsh'
export const inject = ['tools', 'workingDirectory']

const jsonOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const CHECK_TARGET_RE = /^[a-z][a-z0-9:_-]{0,47}$/

function parseObjectInput(raw, label) {
  if (raw !== undefined && raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw
  }
  if (typeof raw === 'string') {
    let parsed
    try { parsed = JSON.parse(raw) } catch { throw new Error(`${label} must be a JSON object`) }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  }
  throw new Error(`${label} must be a JSON object`)
}

function runIsTerminal(state) {
  return Boolean(state) && (state.status === 'completed' || state.status === 'superseded')
}

export function apply(ctx, config = {}) {
  const projectOf = async exec => {
    if (exec?.agent === undefined) return process.cwd()
    return ctx.workingDirectory.ensure(exec.agent, exec.signal)
  }

  const gov = createDshGovernance(ctx, projectOf, config)

  const resolveRunId = (args, exec) => {
    const runId = args?.run_id || gov.getActiveRun(hostIdOf(exec))
    if (!runId) throw new Error('No Cybertron run in this session; pass run_id or call cy_plan/cy_resume first')
    return runId
  }

  // 1. cy_plan
  ctx.tools.register(defineTool({
    name: 'cy_plan',
    description: 'Create or revise a validated Cybertron plan graph. Provide a JSON payload: '
      + 'one of {"node": {...}}, {"nodes": [...]}, {"template_id": ..., "objective": ...}, '
      + 'or {"operation": {...}} with "run_id". Supports custom code_roots/test_roots, '
      + 'parallel write_scope worktree nodes, and supersedes_run_id.',
    parameters: {
      payload: { type: 'string', required: true, description: 'JSON object describing the plan or one graph operation.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const payload = parseObjectInput(args.payload, 'payload')
      const project = await projectOf(exec)
      const hostId = hostIdOf(exec)
      let result
      if (payload.operation) {
        const runId = payload.run_id || gov.getActiveRun(hostId)
        if (typeof runId !== 'string' || !runId) throw new Error('operation requires run_id')
        result = await callBridge('plan_op', project,
          { run_id: runId, operation: payload.operation }, exec?.signal, config)
      } else {
        const supersede = gov.getPendingSupersede(hostId)
        const supersedesRunId = payload.supersedes_run_id || supersede?.run_id
        const changeReason = payload.change_reason || supersede?.change_reason || ''
        if (supersede && !supersedesRunId) {
          throw new Error('Pending cy_new_run requires supersedes_run_id')
        }
        result = await callBridge('plan', project, {
          node: payload.node,
          nodes: payload.nodes,
          template: payload.template,
          template_id: payload.template_id,
          objective: payload.objective,
          write_scope: payload.write_scope,
          test_scope: payload.test_scope,
          skip: payload.skip,
          request_class: payload.request_class,
          intent: payload.intent,
          satisfies: payload.satisfies,
          parent_run_id: payload.parent_run_id,
          supersedes_run_id: supersedesRunId,
          seed_from_run_id: payload.seed_from_run_id,
          change_reason: changeReason,
          access_mode: payload.access_mode,
          slug: payload.slug,
          session_title: payload.session_title,
          gates: payload.gates,
          host_session_id: hostId,
          host: 'dsh',
        }, exec?.signal, config)
        gov.clearPendingSupersede(hostId)
      }
      if (result?.run_id) gov.setActiveRun(hostId, result.run_id)
      return jsonResult(result)
    },
  }))

  // 2. cy_state
  ctx.tools.register(defineTool({
    name: 'cy_state',
    description: 'Read one Cybertron run ledger projection, including node status, ready nodes, pending_merges, milestone checkpoints, gates, and next_actions.',
    parameters: {
      run_id: { type: 'string', description: 'Cybertron run id. Optional when a run is already active in this session.' },
      verify_pending: { type: 'boolean', description: 'Run pending fixed verification checks.' },
      retry_checks: { type: 'boolean', description: 'Retry failed fixed verification checks.' },
    },
    output: jsonOutput,
    async execute(args = {}, exec) {
      const runId = resolveRunId(args, exec)
      const project = await projectOf(exec)
      const state = await callBridge('state', project, {
        run_id: runId,
        verify_pending: Boolean(args.verify_pending),
        retry_checks: Boolean(args.retry_checks),
      }, exec?.signal, config)
      gov.setActiveRun(hostIdOf(exec), runId)
      return jsonResult(state)
    },
  }))

  // 3. cy_runs
  ctx.tools.register(defineTool({
    name: 'cy_runs',
    description: 'List persisted Cybertron runs in this project, including status and next_actions.',
    parameters: {},
    output: jsonOutput,
    async execute(_args, exec) {
      return jsonResult(await callBridge('runs', await projectOf(exec), {}, exec?.signal, config))
    },
  }))

  // 4. cy_resume
  ctx.tools.register(defineTool({
    name: 'cy_resume',
    description: 'Adopt an existing persisted Cybertron run in the current session.',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Persisted Cybertron run id.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      if (typeof args.run_id !== 'string' || !args.run_id.trim()) {
        throw new Error('run_id must be a non-empty string')
      }
      const project = await projectOf(exec)
      const hostId = hostIdOf(exec)
      const currentId = gov.getActiveRun(hostId)
      if (currentId && currentId !== args.run_id) {
        const current = await callBridge('state', project, { run_id: currentId }, exec?.signal, config)
        if (!runIsTerminal(current)) {
          throw new Error('Current run is unfinished; use cy_new_run before switching runs')
        }
      }
      const state = await callBridge('state', project, { run_id: args.run_id }, exec?.signal, config)
      if (state.status === 'superseded') {
        throw new Error('This run was superseded; resume its replacement instead')
      }
      gov.setActiveRun(hostId, state.run_id)
      return jsonResult(state)
    },
  }))

  // 5. cy_new_run
  ctx.tools.register(defineTool({
    name: 'cy_new_run',
    description: 'Prepare to supersede the current unfinished run when the user changes requirements.',
    parameters: {
      run_id: { type: 'string', description: 'Optional Cybertron run id to supersede.' },
      change_reason: { type: 'string', required: true, description: 'Reason the current run is being replaced.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      if (typeof args.change_reason !== 'string' || !args.change_reason.trim()) {
        throw new Error('change_reason is required')
      }
      const runId = resolveRunId(args, exec)
      const project = await projectOf(exec)
      const state = await callBridge('state', project, { run_id: runId }, exec?.signal, config)
      if (state.status === 'running' || (state.active_dispatches || []).length) {
        throw new Error('Cannot replace a run during an active dispatch')
      }
      gov.setPendingSupersede(hostIdOf(exec), {
        run_id: runId,
        change_reason: args.change_reason.trim(),
      })
      return jsonResult({ old_run_id: runId, status: 'ready_for_replacement_plan' })
    },
  }))

  // 6. cy_capabilities
  ctx.tools.register(defineTool({
    name: 'cy_capabilities',
    description: 'List registered capability -> role mappings, available check targets, and effective write_roots.',
    parameters: {},
    output: jsonOutput,
    async execute(_args, exec) {
      return jsonResult(await callBridge('planning_tools', await projectOf(exec), {}, exec?.signal, config))
    },
  }))

  // 7. cy_ask
  ctx.tools.register(defineTool({
    name: 'cy_ask',
    description: 'Request formal human confirmation via DSH native approval card (when available) and approve any pending cy_escalate grant request.',
    parameters: {
      run_id: { type: 'string', description: 'Cybertron run id.' },
      question: { type: 'string', required: true, description: 'Question or approval decision for the human.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      if (typeof args.question !== 'string' || !args.question.trim()) {
        throw new Error('question is required')
      }
      const runId = resolveRunId(args, exec)
      const project = await projectOf(exec)
      const hostId = hostIdOf(exec)
      const current = await callBridge('state', project, { run_id: runId }, exec?.signal, config)
      if (current.status === 'running') {
        throw new Error('cannot request human input during an active dispatch')
      }
      const decision = await gov.requestApproval(exec, 'cy_ask', args.question.trim())
      const pendingRequestId = gov.getPendingGrant(hostId)

      if (decision === 'rejected' || decision === 'cancelled') {
        if (pendingRequestId) {
          await callBridge('grant_deny', project, {
            run_id: runId,
            request_id: pendingRequestId,
            reason: `Human ${decision} request via DSH approval card`,
          }, exec?.signal, config)
          gov.clearPendingGrant(hostId)
        }
        throw new Error(`Cybertron: human ${decision} approval for "${args.question.trim()}"`)
      }

      if (decision === 'allowed-once') {
        const result = await callBridge('ask', project, {
          run_id: runId,
          question: args.question.trim(),
          approved: true,
          source: 'dsh.approval',
        }, exec?.signal, config)
        if (pendingRequestId) {
          const grant = await callBridge('grant_approve', project, {
            run_id: runId,
            request_id: pendingRequestId,
            approver: 'human',
            via: 'dsh.approval',
          }, exec?.signal, config)
          gov.clearPendingGrant(hostId)
          return jsonResult({ ...result, approval: decision, grant })
        }
        return jsonResult({ ...result, approval: decision })
      }

      const result = await callBridge('ask', project, {
        run_id: runId,
        question: args.question.trim(),
        approved: false,
      }, exec?.signal, config)
      return jsonResult({ ...result, approval: 'unavailable' })
    },
  }))

  // 8. cy_escalate
  ctx.tools.register(defineTool({
    name: 'cy_escalate',
    description: 'Request a capability grant for one node (e.g. pkg.install, vcs.write, vcs.push, device, deploy, external.write, dangerous.confirm). Follow with cy_ask when DSH native approval is available.',
    parameters: {
      run_id: { type: 'string', description: 'Cybertron run id.' },
      node_id: { type: 'string', required: true, description: 'Node that needs the grant, or * for dangerous.confirm.' },
      kind: { type: 'string', required: true, description: 'Grant kind.' },
      scope: { type: 'object', description: 'Grant scope.' },
      constraints: { type: 'object', description: 'Grant constraints.' },
      reason: { type: 'string' },
      ttl_seconds: { type: 'number' },
      mode: { type: 'string', description: 'once, run, or standing.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const runId = resolveRunId(args, exec)
      const project = await projectOf(exec)
      const result = await callBridge('grant_request', project, {
        run_id: runId,
        node_id: args.node_id,
        kind: args.kind,
        scope: args.scope || {},
        constraints: args.constraints || {},
        reason: args.reason || '',
        ttl_seconds: args.ttl_seconds,
        mode: args.mode || 'once',
      }, exec?.signal, config)
      if (result?.request_id) {
        gov.setPendingGrant(hostIdOf(exec), result.request_id)
      }
      return jsonResult(result)
    },
  }))

  // 9. cy_check
  ctx.tools.register(defineTool({
    name: 'cy_check',
    description: 'Run a fixed lint/build/test/sim or project-configured named check target (e.g. test:api, typecheck) in an isolated copy.',
    parameters: {
      run_id: { type: 'string', description: 'Cybertron run id.' },
      target: { type: 'string', required: true, description: 'Check target name, e.g. lint, build, test, sim, test:api, typecheck.' },
      node_id: { type: 'string', description: 'Node that this check belongs to.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      if (!CHECK_TARGET_RE.test(String(args.target || ''))) {
        throw new Error(`Invalid check target: ${args.target}`)
      }
      const binding = gov.resolveChildBinding(exec)
      if (binding) {
        await gov.ensureChildBound(binding, exec?.signal)
        if ((args.run_id && args.run_id !== binding.run_id) ||
            (args.node_id && args.node_id !== binding.node_id)) {
          throw new Error('cy_check arguments do not match bound child node')
        }
        return jsonResult(await callBridge('check', binding.project, {
          run_id: binding.run_id,
          target: args.target,
          call_id: binding.call_id,
          node_id: binding.node_id,
          child_session_id: binding.child_session_id,
        }, exec?.signal, config))
      }
      const runId = resolveRunId(args, exec)
      if (!args.node_id) throw new Error('cy_check requires node_id when not running inside a bound child session')
      return jsonResult(await callBridge('check', await projectOf(exec), {
        run_id: runId,
        target: args.target,
        node_id: args.node_id,
      }, exec?.signal, config))
    },
  }))

  // 10. cy_shell
  ctx.tools.register(defineTool({
    name: 'cy_shell',
    description: 'Run role-approved software commands in a disposable project copy for a bound workspace-write child session.',
    parameters: {
      commands: { type: 'array', required: true, description: 'List of argv arrays (1..4 commands).' },
      cwd: { type: 'string', description: 'Project-relative working directory. Defaults to ".".' },
      run_id: { type: 'string', description: 'Optional explicit run id.' },
      call_id: { type: 'string', description: 'Optional explicit call id.' },
      child_session_id: { type: 'string', description: 'Optional explicit child session id.' },
      role: { type: 'string', description: 'Optional explicit role id.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const binding = gov.resolveChildBinding(exec)
      if (binding) await gov.ensureChildBound(binding, exec?.signal)
      const runId = binding?.run_id || resolveRunId(args, exec)
      const callId = binding?.call_id || args.call_id
      const childSessionId = binding?.child_session_id || args.child_session_id || hostIdOf(exec)
      const role = binding?.role || args.role || exec?.agent?.role || exec?.agent?.name
      if (!callId || !role) {
        throw new Error('cy_shell requires an active bound child dispatch')
      }
      return jsonResult(await callBridge('fenced_shell', binding?.project || await projectOf(exec), {
        run_id: runId,
        call_id: callId,
        child_session_id: childSessionId,
        role,
        commands: args.commands,
        cwd: args.cwd || '.',
      }, exec?.signal, config))
    },
  }))

  // 11. cy_verify
  ctx.tools.register(defineTool({
    name: 'cy_verify',
    description: 'Record independent acceptance findings (megatronus) against bound evidence.',
    parameters: {
      passed: { type: 'boolean', required: true, description: 'Whether acceptance passed.' },
      findings: { type: 'string', required: true, description: 'Structured acceptance findings.' },
      run_id: { type: 'string', description: 'Optional explicit run id.' },
      call_id: { type: 'string', description: 'Optional explicit call id.' },
      child_session_id: { type: 'string', description: 'Optional explicit child session id.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const binding = gov.resolveChildBinding(exec)
      if (binding) await gov.ensureChildBound(binding, exec?.signal)
      const runId = binding?.run_id || resolveRunId(args, exec)
      const callId = binding?.call_id || args.call_id
      const childSessionId = binding?.child_session_id || args.child_session_id || hostIdOf(exec)
      if (!callId) throw new Error('cy_verify requires a bound child dispatch or explicit call_id')
      return jsonResult(await callBridge('verify_acceptance', binding?.project || await projectOf(exec), {
        run_id: runId,
        call_id: callId,
        child_session_id: childSessionId,
        passed: Boolean(args.passed),
        findings: args.findings,
      }, exec?.signal, config))
    },
  }))

  // 12. cy_review_reject
  ctx.tools.register(defineTool({
    name: 'cy_review_reject',
    description: 'Record a blocking L2 review rejection against a direct producer node.',
    parameters: {
      affected_node_id: { type: 'string', required: true, description: 'Producer node id to reject.' },
      diagnostic: { type: 'string', required: true, description: 'Blocking diagnostic.' },
      run_id: { type: 'string', description: 'Optional explicit run id.' },
      call_id: { type: 'string', description: 'Optional explicit call id.' },
      token: { type: 'string', description: 'Optional dispatch token.' },
      child_session_id: { type: 'string', description: 'Optional explicit child session id.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const binding = gov.resolveChildBinding(exec)
      if (binding) await gov.ensureChildBound(binding, exec?.signal)
      const runId = binding?.run_id || resolveRunId(args, exec)
      const callId = binding?.call_id || args.call_id
      const token = binding?.token || args.token
      const childSessionId = binding?.child_session_id || args.child_session_id || hostIdOf(exec)
      if (!callId || !token) throw new Error('cy_review_reject requires a bound L2 review child dispatch')
      return jsonResult(await callBridge('review_reject', binding?.project || await projectOf(exec), {
        run_id: runId,
        call_id: callId,
        token,
        child_session_id: childSessionId,
        affected_node_id: args.affected_node_id,
        diagnostic: args.diagnostic,
      }, exec?.signal, config))
    },
  }))

  // 13. cy_delete
  ctx.tools.register(defineTool({
    name: 'cy_delete',
    description: 'Delete one path declared in a node write_scope; enforces dangerous.confirm human grant.',
    parameters: {
      path: { type: 'string', required: true, description: 'Path to delete.' },
      run_id: { type: 'string', description: 'Optional explicit run id.' },
      node_id: { type: 'string', description: 'Optional explicit node id.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const binding = gov.resolveChildBinding(exec)
      const runId = binding?.run_id || resolveRunId(args, exec)
      const nodeId = binding?.node_id || args.node_id
      if (!nodeId) throw new Error('cy_delete requires a bound child dispatch or explicit node_id')
      const result = await callBridge('delete_path', binding?.project || await projectOf(exec), {
        run_id: runId,
        node_id: nodeId,
        path: args.path,
      }, exec?.signal, config)
      if (result.status === 'needs_grant') {
        throw new Error('Cybertron: dangerous.confirm grant required; call cy_escalate(kind=dangerous.confirm, node_id=...) then cy_ask')
      }
      return jsonResult(result)
    },
  }))

  // 14. cy_templates
  ctx.tools.register(defineTool({
    name: 'cy_templates',
    description: 'List learned plan templates distilled from completed runs.',
    parameters: {},
    output: jsonOutput,
    async execute(_args, exec) {
      return jsonResult(await callBridge('templates', await projectOf(exec), {}, exec?.signal, config))
    },
  }))

  // 15. cy_metrics
  ctx.tools.register(defineTool({
    name: 'cy_metrics',
    description: 'Read the Cybertron metrics panel, or one run projection when run_id is given.',
    parameters: { run_id: { type: 'string', description: 'Optional Cybertron run id.' } },
    output: jsonOutput,
    async execute(args = {}, exec) {
      return jsonResult(await callBridge('metrics', await projectOf(exec),
        { run_id: args.run_id }, exec?.signal, config))
    },
  }))

  // 16. cy_worktree_merge
  ctx.tools.register(defineTool({
    name: 'cy_worktree_merge',
    description: 'Open an MR/PR approval card for a completed parallel worktree branch. Approved merges and cleans up the worktree; rejected preserves the branch for manual merge.',
    parameters: {
      run_id: { type: 'string', description: 'Cybertron run id.' },
      node_id: { type: 'string', required: true, description: 'Worktree node id with pending merge request.' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const runId = resolveRunId(args, exec)
      const project = await projectOf(exec)
      const state = await callBridge('state', project, { run_id: runId }, exec?.signal, config)
      const mr = (state.pending_merges || []).find(item => item.node_id === args.node_id)
      if (!mr) throw new Error(`No pending merge request for node ${args.node_id}`)
      const summary = [
        `Merge request for node ${mr.node_id}`,
        `Branch: ${mr.branch} -> ${mr.base_branch || 'current'}`,
        `Commit: ${mr.commit_sha || 'unknown'}`,
        `Changed paths: ${(mr.changed_paths || []).join(', ') || '(none)'}`,
      ].join('\n')
      const approval = await gov.requestApproval(exec, 'cy_worktree_merge', summary)
      if (approval === 'unavailable') {
        throw new Error('Cybertron: worktree merge requires DSH user approval service')
      }
      const decision = approval === 'allowed-once' ? 'merge' : 'keep_branch'
      const result = await callBridge('worktree_merge', project, {
        run_id: runId,
        node_id: mr.node_id,
        decision,
        via: 'dsh.approval',
      }, exec?.signal, config)
      return jsonResult(result)
    },
  }))

  // 17. cy_milestone
  ctx.tools.register(defineTool({
    name: 'cy_milestone',
    description: 'Manage multi-run milestones and prepare or record approved vector-prime Git checkpoints.',
    parameters: {
      action: { type: 'string', required: true, enum: ['create', 'list', 'status', 'attach_run', 'prepare_checkpoint', 'record_checkpoint'] },
      milestone_id: { type: 'string' },
      title: { type: 'string' },
      goal: { type: 'string' },
      stages: { type: 'array' },
      stage_id: { type: 'string' },
      run_id: { type: 'string' },
      status: { type: 'string', enum: ['created', 'skipped', 'rejected'] },
      commit_sha: { type: 'string' },
      tag: { type: 'string' },
      checkpoint_run_id: { type: 'string' },
    },
    output: jsonOutput,
    async execute(args, exec) {
      const project = await projectOf(exec)
      return jsonResult(await callBridge('milestone', project, args, exec?.signal, config))
    },
  }))

  // Wire Cordis runtime governance hooks opportunistically when provided by DSH.
  ctx.tools?.guard?.(exec => gov.guard(exec))
  ctx.on?.('tools/pre-execute', (exec, next) => gov.preExecute(exec, next))
  const eventBus = typeof ctx.events?.on === 'function' ? ctx.events : (typeof ctx.on === 'function' ? ctx : null)
  eventBus?.on?.('tools/result', (exec, result) => gov.onToolResult(exec, result))
}
