import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  callBridge,
  hostIdOf,
  isProtectedTarget,
  isSensitivePath,
  jsonResult,
  parseNodeCard,
  pythonPathRoots,
  scopeAllowsPath,
} from '../cybertron/dsh_adapter/bridge.js'
import { apply } from '../cybertron/dsh_adapter/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.env.PYTHONPATH = [root, process.env.PYTHONPATH].filter(Boolean).join(':')

const NODE = {
  node_id: 'n1', kind: 'task', capability: 'doc.write', role: 'alpha-trion',
  objective: 'Write notes.md', write_scope: ['notes.md'],
  acceptance: ['notes.md exists'], verifiers: ['scope_guard'],
}

const ALL_TOOLS = [
  'cy_plan', 'cy_state', 'cy_runs', 'cy_resume', 'cy_new_run',
  'cy_capabilities', 'cy_ask', 'cy_escalate', 'cy_check', 'cy_shell',
  'cy_verify', 'cy_review_reject', 'cy_delete', 'cy_templates',
  'cy_metrics', 'cy_worktree_merge', 'cy_milestone',
]

function makeMockCtx(project, opts = {}) {
  const tools = new Map()
  const guards = []
  const preHooks = []
  const resultHooks = []
  const writableRoots = []
  const approvalRequests = []
  const ctx = {
    tools: {
      register: tool => tools.set(tool.name, tool),
      guard: fn => guards.push(fn),
    },
    workingDirectory: { ensure: async () => project },
    on: (name, fn) => {
      if (name === 'tools/pre-execute') preHooks.push(fn)
      if (name === 'tools/result') resultHooks.push(fn)
    },
    events: {
      on: (name, fn) => {
        if (name === 'tools/result') resultHooks.push(fn)
      },
    },
    sandboxPolicy: {
      registerWritableRoot: async (session, dir) => writableRoots.push({ session, dir }),
    },
    ...(opts.approval ? {
      approval: {
        request: async req => {
          approvalRequests.push(req)
          return typeof opts.approval === 'function' ? opts.approval(req) : opts.approval
        },
      },
    } : {}),
  }
  apply(ctx, { python: 'python3', ...(opts.config || {}) })
  return {
    ctx,
    tools,
    guards,
    writableRoots,
    approvalRequests,
    runGuards: exec => {
      for (const fn of guards) {
        const res = fn(exec)
        if (res) return res
      }
      return undefined
    },
    runPreExecute: async exec => {
      let verdict = { kind: 'allow' }
      for (const fn of preHooks) {
        verdict = await fn(exec, async () => ({ kind: 'allow' }))
        if (verdict?.kind && verdict.kind !== 'allow') return verdict
      }
      return verdict
    },
    emitResult: async (exec, result) => {
      for (const fn of resultHooks) {
        await fn(exec, result)
      }
    },
  }
}

test('bridge lists templates and creates a validated run in a temporary project', async () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'cybertron-dsh-bridge-'))
  try {
    const empty = await callBridge('templates', project, {}, undefined, { python: 'python3' })
    assert.deepEqual(empty.templates, [])
    const plan = await callBridge('plan', project,
      { node: NODE, host_session_id: 'dsh-test', request_class: 'doc-single',
        objective: 'Write notes.md' }, undefined, { python: 'python3' })
    assert.equal(plan.status, 'ready')
    assert.equal(plan.ready_nodes[0], 'n1')
    assert.equal(plan.request_class, 'doc-single')
    const state = await callBridge('state', project, { run_id: plan.run_id },
      undefined, { python: 'python3' })
    assert.equal(state.run_id, plan.run_id)
    assert.deepEqual(state.ready_nodes, ['n1'])
    const metrics = await callBridge('metrics', project, {}, undefined, { python: 'python3' })
    assert.equal(metrics.summary.runs, 1)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('bridge rejects an invalid plan instead of guessing', async () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'cybertron-dsh-bridge-'))
  try {
    await assert.rejects(
      callBridge('plan', project,
        { node: { ...NODE, role: 'prima' }, host_session_id: 'dsh-test' },
        undefined, { python: 'python3' }),
      /error|capability|role/i,
    )
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('transport and pure governance helpers are deterministic', () => {
  assert.equal(jsonResult({ a: 1 }), '{"a":1}')
  assert.equal(hostIdOf({ agent: { id: 'agent-7' } }), 'agent-7')
  assert.equal(hostIdOf({ agent: { session: { id: 'ses-1' } } }), 'ses-1')
  assert.equal(hostIdOf({}), 'dsh')
  assert.equal(isSensitivePath('.env'), true)
  assert.equal(isSensitivePath('.ssh/id_rsa'), true)
  assert.equal(isSensitivePath('src/app.py'), false)
  assert.equal(isProtectedTarget('.cybertron/project.json'), true)
  assert.equal(isProtectedTarget('cybertron/registry.py'), true)
  assert.equal(isProtectedTarget('/wt/.cybertron/project.json', '/wt'), true)
  assert.equal(isProtectedTarget('/repo/.cybertron/worktrees/r1/n1/src/a.py', '/repo/.cybertron/worktrees/r1/n1'), false)
  assert.equal(parseNodeCard('[n1] doc.write | notes.md').nodeId, 'n1')
  assert.equal(scopeAllowsPath('src/api/main.py', ['src/**']), true)
  assert.equal(scopeAllowsPath('tests/test_api.py', ['src/**']), false)
})

test('registers all 17 cy tools without importing DSH internals', async () => {
  const tools = new Map()
  const ctx = {
    tools: { register: tool => tools.set(tool.name, tool) },
    workingDirectory: { ensure: async () => process.cwd() },
  }
  apply(ctx, { python: process.execPath })
  assert.deepEqual([...tools.keys()], ALL_TOOLS)
  for (const tool of tools.values()) {
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.description, 'string')
  }
})

test('resolves the bundled Python runtime without ambient PYTHONPATH', async () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'cybertron-dsh-runtime-'))
  const previous = process.env.PYTHONPATH
  delete process.env.PYTHONPATH
  try {
    assert.ok(pythonPathRoots(project).some(root => root.endsWith('cybertron') || root.endsWith('cybertron-runtime')))
    const empty = await callBridge('templates', project, {}, undefined, { python: 'python3' })
    assert.deepEqual(empty.templates, [])
  } finally {
    if (previous !== undefined) process.env.PYTHONPATH = previous
    rmSync(project, { recursive: true, force: true })
  }
})

test('dsh tools support cy_runs, cy_resume, cy_new_run, cy_capabilities, and cy_milestone', async () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'cybertron-dsh-flow-'))
  try {
    const exec = { agent: { id: 'prima-ses' } }
    const host = makeMockCtx(project)

    const caps = JSON.parse(await host.tools.get('cy_capabilities').execute({}, exec))
    assert.ok(caps.roles['code.write'].includes('solus-prime'))

    const ms = JSON.parse(await host.tools.get('cy_milestone').execute({
      action: 'create',
      milestone_id: 'm1',
      title: 'Initial milestone',
      stages: [{ stage_id: 'docs', title: 'Docs' }],
    }, exec))
    assert.equal(ms.milestone_id, 'm1')

    const plan1 = JSON.parse(await host.tools.get('cy_plan').execute({
      payload: JSON.stringify({ node: NODE, objective: 'First run' }),
    }, exec))
    assert.equal(plan1.host, 'dsh')

    const runs = JSON.parse(await host.tools.get('cy_runs').execute({}, exec))
    assert.ok(runs.runs.some(item => item.run_id === plan1.run_id))

    const resumed = JSON.parse(await host.tools.get('cy_resume').execute(
      { run_id: plan1.run_id }, { agent: { id: 'prima-ses-2' } }))
    assert.equal(resumed.run_id, plan1.run_id)

    const prep = JSON.parse(await host.tools.get('cy_new_run').execute(
      { change_reason: 'Expanded requirements' }, exec))
    assert.equal(prep.status, 'ready_for_replacement_plan')

    const plan2 = JSON.parse(await host.tools.get('cy_plan').execute({
      payload: JSON.stringify({ node: NODE, objective: 'Replacement run' }),
    }, exec))
    assert.notEqual(plan2.run_id, plan1.run_id)
    const oldState = JSON.parse(await host.tools.get('cy_state').execute({ run_id: plan1.run_id }, exec))
    assert.equal(oldState.status, 'superseded')
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('dsh cy_escalate and cy_ask integrate native ctx.approval for grant approval and denial', async () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'cybertron-dsh-approval-'))
  try {
    let verdict = 'allowed-once'
    const exec = { agent: { id: 'prima-approval' } }
    const host = makeMockCtx(project, { approval: () => verdict })

    const plan = JSON.parse(await host.tools.get('cy_plan').execute({
      payload: JSON.stringify({
        node: {
          node_id: 'deps', kind: 'task', capability: 'build.config', role: 'nexus-prime',
          objective: 'Install zod', write_scope: ['package.json'],
          acceptance: ['zod declared'], verifiers: ['scope_guard'],
        },
        objective: 'Dependency update',
      }),
    }, exec))

    const req1 = JSON.parse(await host.tools.get('cy_escalate').execute({
      node_id: 'deps', kind: 'pkg.install', reason: 'Install zod',
    }, exec))
    assert.ok(req1.request_id)

    const asked = JSON.parse(await host.tools.get('cy_ask').execute({
      question: 'Approve npm install zod?',
    }, exec))
    assert.equal(asked.approval, 'allowed-once')
    assert.equal(asked.grant.issued_via, 'dsh.approval')
    assert.equal(host.approvalRequests.at(-1).toolName, 'cy_ask')

    const gate = await callBridge('gate_tool', project, {
      run_id: plan.run_id, node_id: 'deps', tool: 'shell', input: { command: 'npm install zod' },
    }, undefined, { python: 'python3' })
    assert.equal(gate.action, 'allow')

    verdict = 'rejected'
    const req2 = JSON.parse(await host.tools.get('cy_escalate').execute({
      node_id: 'deps', kind: 'pkg.install', reason: 'Install extra',
    }, exec))
    await assert.rejects(
      host.tools.get('cy_ask').execute({ question: 'Approve extra install?' }, exec),
      /human rejected approval/,
    )
    const grants = await callBridge('grants', project, { run_id: plan.run_id }, undefined, { python: 'python3' })
    const grantList = Array.isArray(grants) ? grants : grants.grants
    assert.equal(grantList.find(g => g.request_id === req2.request_id).status, 'denied')
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('dsh Cordis guard and subagent hooks enforce scopes, isolate parallel git worktrees, and gate merges via approval card', async () => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'cybertron-dsh-wt-'))
  try {
    const git = (...args) => spawnSync('git', args, { cwd: project, encoding: 'utf8' })
    assert.equal(git('init').status, 0)
    assert.equal(git('config', 'user.name', 'Tester').status, 0)
    assert.equal(git('config', 'user.email', 'tester@example.com').status, 0)
    mkdirSync(path.join(project, 'src'))
    writeFileSync(path.join(project, 'src', 'a.py'), 'A = 1\n')
    writeFileSync(path.join(project, 'src', 'b.py'), 'B = 1\n')
    assert.equal(git('add', '.').status, 0)
    assert.equal(git('commit', '-m', 'init').status, 0)

    let mergeVerdict = 'allowed-once'
    const host = makeMockCtx(project, { approval: () => mergeVerdict })
    const primaExec = { agent: { id: 'prima-main' } }

    // Root prima session: anti-direct-bypass blocks direct write/shell & sensitive reads.
    assert.match(host.runGuards({ toolName: 'write', agent: primaExec.agent, input: { path: 'src/a.py' } }),
      /prima cannot write files directly/)
    assert.match(host.runGuards({ toolName: 'bash', agent: primaExec.agent, input: { command: 'rm -rf src' } }),
      /prima cannot execute shell commands directly/)
    assert.match(host.runGuards({ toolName: 'read', agent: primaExec.agent, input: { path: '.env' } }),
      /sensitive path/)

    const plan = JSON.parse(await host.tools.get('cy_plan').execute({
      payload: JSON.stringify({
        nodes: [
          { node_id: 'w1', kind: 'task', capability: 'code.write', role: 'solus-prime',
            objective: 'Edit a.py', write_scope: ['src/a.py'], acceptance: ['a updated'], verifiers: ['scope_guard'] },
          { node_id: 'w2', kind: 'task', capability: 'code.write', role: 'solus-prime',
            objective: 'Edit b.py', write_scope: ['src/b.py'], acceptance: ['b updated'], verifiers: ['scope_guard'] },
        ],
        objective: 'Parallel edits',
      }),
    }, primaExec))

    // Missing node card on subagent dispatch is denied.
    const invalidDispatch = await host.runPreExecute({
      toolName: 'subagent',
      callId: 'bad-call',
      agent: primaExec.agent,
      input: { description: 'no card here' },
    })
    assert.equal(invalidDispatch.kind, 'deny')

    // Dispatch both parallel nodes -> worktree cwd & sandbox writable roots are injected.
    for (const [idx, node] of plan.nodes.entries()) {
      const callId = `call-wt-${idx}`
      const childSessionId = `child-wt-${idx}`
      const subExec = {
        toolName: 'subagent',
        callId,
        agent: { id: 'prima-main', session: { id: 'prima-main' } },
        input: { description: node.card, agentID: 'solus-prime', prompt: node.objective },
      }
      const pre = await host.runPreExecute(subExec)
      assert.equal(pre.kind, 'allow')
      assert.ok(subExec.input.cwd, 'worktree cwd should be injected')
      assert.ok(host.writableRoots.some(r => r.dir === subExec.input.cwd))

      const childExec = {
        agent: { id: childSessionId, parent: { id: 'prima-main' } },
        cwd: subExec.input.cwd,
      }
      // Out-of-scope or protected writes are blocked by guard; in-scope inside worktree allowed.
      assert.match(host.runGuards({ ...childExec, toolName: 'edit', input: { path: 'tests/test_x.py' } }),
        /outside node write_scope/)
      assert.match(host.runGuards({ ...childExec, toolName: 'edit', input: { path: '.cybertron/project.json' } }),
        /protected/)
      assert.equal(host.runGuards({ ...childExec, toolName: 'edit', input: { path: node.write_scope[0] } }),
        undefined)

      writeFileSync(path.join(subExec.input.cwd, node.write_scope[0]), `${node.node_id} = 2\n`)
      await host.emitResult(subExec, { status: 'completed', sessionID: childSessionId, content: 'done' })
    }

    const afterState = JSON.parse(await host.tools.get('cy_state').execute({}, primaExec))
    assert.equal(afterState.pending_merges.length, 2)

    // Without approval service, cy_worktree_merge fails closed.
    const noApprovalHost = makeMockCtx(project)
    await assert.rejects(
      noApprovalHost.tools.get('cy_worktree_merge').execute({ run_id: plan.run_id, node_id: 'w1' }, primaExec),
      /requires DSH user approval/,
    )

    mergeVerdict = 'allowed-once'
    const merged = JSON.parse(await host.tools.get('cy_worktree_merge').execute({ node_id: 'w1' }, primaExec))
    assert.equal(merged.merge_result.status, 'merged')
    assert.equal(readFileSync(path.join(project, 'src', 'a.py'), 'utf8'), 'w1 = 2\n')

    mergeVerdict = 'rejected'
    const kept = JSON.parse(await host.tools.get('cy_worktree_merge').execute({ node_id: 'w2' }, primaExec))
    assert.equal(kept.merge_result.status, 'branch_preserved')
    assert.equal(readFileSync(path.join(project, 'src', 'b.py'), 'utf8'), 'B = 1\n')
    assert.equal(kept.preserved_branches.length, 1)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})
