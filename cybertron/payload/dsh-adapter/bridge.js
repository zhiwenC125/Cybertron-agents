/**
 * Transport and governance helpers for the Cybertron DeepSeek Harness (DSH)
 * adapter. This module has zero DSH internal package imports so it can be
 * loaded from a standalone bundle or tested directly under Node against the
 * Python kernel bridge.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_OUTPUT = 2 * 1024 * 1024
const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url))

const READ_TOOLS = new Set(['read', 'glob', 'grep', 'view_file', 'list_dir'])
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'patch', 'delete_file'])
const SHELL_TOOLS = new Set(['bash', 'shell', 'exec', 'run_command'])

export const SENSITIVE_PATH_PATTERNS = [
  '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore',
  '*.jks', 'id_rsa*', 'id_ed25519*', '.ssh/**', '.aws/**',
  '.config/gcloud/**', '.npmrc', '.pypirc', '.netrc', '.docker/config.json',
  'kubeconfig*', 'secrets/**', '**/secrets/**', 'credentials*', '.git/**',
]

function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__DOUBLE_STAR__/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp('^' + escaped + '$')
}

function normalizePosix(value) {
  let normalized = String(value || '').replace(/\\/g, '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  return normalized.replace(/\/+/g, '/').replace(/\/$/, '')
}

export function isSensitivePath(value) {
  if (typeof value !== 'string' || !value.trim()) return false
  const normalized = normalizePosix(value)
  if (!normalized) return false
  if (normalized.split('/').includes('.git')) return true
  if (normalized === '.env*' || normalized.endsWith('/.env*')) return true
  const base = path.posix.basename(normalized)
  return SENSITIVE_PATH_PATTERNS.some(pattern => {
    const re = globToRegExp(pattern)
    return re.test(normalized) || (!pattern.includes('/') && re.test(base))
  })
}

export function isProtectedTarget(target, baseDir) {
  if (typeof target !== 'string' || !target) return false
  let relative = target
  if (baseDir && path.isAbsolute(target)) {
    relative = path.relative(baseDir, target)
  }
  const normalized = normalizePosix(relative)
  if (!normalized) return false
  if (normalized === '.git' || normalized.startsWith('.git/')) return true
  if (normalized === '.opencode' || normalized.startsWith('.opencode/')) return true
  if (normalized === 'opencode.jsonc') return true
  if (normalized === 'cybertron/registry.py') return true
  if (normalized === '.cybertron/project.json') return true
  for (const stateDir of ['runs', 'templates', 'worktrees', 'milestones']) {
    if (normalized === `.cybertron/${stateDir}` || normalized.startsWith(`.cybertron/${stateDir}/`)) {
      return true
    }
  }
  return false
}

export function parseNodeCard(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  const v6Match = /\[([^\]]+)\]\s*([^|]+)\|\s*(.+)$/.exec(text.trim())
  if (v6Match) {
    return {
      nodeId: v6Match[1].trim(),
      capability: v6Match[2].trim(),
      writeScopeText: v6Match[3].trim(),
      role: null,
      card: text.trim(),
    }
  }
  const tagged = /cybertron:v6\s+node=([^\s]+)(?:\s+role=([^\s]+))?/.exec(text.trim())
  if (tagged) {
    return {
      nodeId: tagged[1].trim(),
      capability: null,
      writeScopeText: null,
      role: tagged[2] ? tagged[2].trim() : null,
      card: text.trim(),
    }
  }
  return null
}

export function scopeAllowsPath(relativePath, writeScope) {
  const normalized = normalizePosix(relativePath)
  if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized)) return false
  if (!Array.isArray(writeScope) || writeScope.length === 0) return false
  return writeScope.some(rawPattern => {
    const pattern = normalizePosix(rawPattern)
    if (!pattern) return false
    if (pattern.endsWith('/**')) {
      const prefix = pattern.slice(0, -3)
      if (normalized === prefix || normalized.startsWith(prefix + '/')) return true
    }
    return globToRegExp(pattern).test(normalized)
  })
}

function canonicalizeTarget(baseDir, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null
  const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath
  const resolved = path.resolve(baseDir, expanded)
  let ancestor = resolved
  while (!existsSync(ancestor) && path.dirname(ancestor) !== ancestor) {
    ancestor = path.dirname(ancestor)
  }
  if (!existsSync(ancestor)) return resolved
  return path.join(realpathSync(ancestor), path.relative(ancestor, resolved))
}

function outsideDirectory(baseDir, target) {
  const canonicalBase = existsSync(baseDir) ? realpathSync(baseDir) : path.resolve(baseDir)
  const rel = path.relative(canonicalBase, target)
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)
}

function extractWriteTargets(exec) {
  const input = exec?.input || {}
  const targets = []
  for (const key of ['path', 'filePath', 'file', 'target', 'target_file']) {
    if (typeof input[key] === 'string' && input[key].trim()) targets.push(input[key])
  }
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) if (typeof item === 'string' && item.trim()) targets.push(item)
  }
  if (typeof input.patch === 'string') {
    for (const match of input.patch.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm)) {
      if (match[1]?.trim()) targets.push(match[1].trim())
    }
  }
  return [...new Set(targets)]
}

function extractReadCandidates(exec) {
  const input = exec?.input || {}
  const out = []
  for (const key of ['filePath', 'path', 'file', 'pattern', 'dir', 'include', 'glob', 'target']) {
    const val = input[key]
    if (Array.isArray(val)) out.push(...val.filter(v => typeof v === 'string'))
    else if (typeof val === 'string' && val.trim()) out.push(val)
  }
  return out
}

function digestText(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return createHash('sha256').update(text).digest('hex')
}

export function pythonPathRoots(project) {
  // A linked/source bundle lives beside `cybertron/`; a packed npm bundle
  // exposes the Python runtime as a sibling `cybertron-runtime/` directory.
  // Resolve both before falling back to the caller's project or environment.
  return [...new Set([
    path.resolve(ADAPTER_DIR, '..', 'cybertron-runtime'),
    path.resolve(ADAPTER_DIR, '..', '..'),
    project,
  ].filter(Boolean))]
}

export function callBridge(operation, project, payload, signal, config = {}) {
  const python = config.python || process.env.CYBERTRON_PYTHON || 'python3'
  const timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : 120000
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-m', 'cybertron.host_v6_cli', operation, '--project', project], {
      cwd: project,
      shell: false,
      env: { ...process.env,
        PYTHONPATH: [...pythonPathRoots(project), process.env.PYTHONPATH]
          .filter(Boolean).join(path.delimiter) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error(`Cybertron bridge timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.on('error', error => finish(error))
    child.stdout.on('data', chunk => {
      stdout += chunk
      if (stdout.length > MAX_OUTPUT) {
        child.kill('SIGKILL')
        finish(new Error('Cybertron bridge output exceeded the limit'))
      }
    })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => {
      let result
      try { result = JSON.parse(stdout) } catch { result = null }
      if (code !== 0) {
        finish(new Error(result?.error || stderr.slice(-800) || 'Cybertron bridge failed'))
        return
      }
      if (!result) {
        finish(new Error('Cybertron bridge returned invalid JSON'))
        return
      }
      finish(undefined, result)
    })
    if (signal) {
      if (signal.aborted) {
        child.kill('SIGKILL')
        finish(new Error('tool call aborted'))
        return
      }
      signal.addEventListener('abort', () => {
        child.kill('SIGKILL')
        finish(new Error('tool call aborted'))
      }, { once: true })
    }
    child.stdin.end(JSON.stringify(payload))
  })
}

export function jsonResult(value) {
  return JSON.stringify(value)
}

export function hostIdOf(exec) {
  const agent = exec?.agent
  for (const value of [agent?.id, agent?.session?.id, agent?.sessionID]) {
    if (typeof value === 'string' && value) return value
  }
  return 'dsh'
}

export function createDshGovernance(ctx, projectOf, config = {}) {
  const activeRuns = new Map()
  const pendingGrants = new Map()
  const pendingSupersede = new Map()
  const activeDispatches = new Map()
  const childBindings = new Map()
  const execCallIds = new WeakMap()
  let callCounter = 0

  const nextCallId = exec => {
    if (typeof exec?.callId === 'string' && exec.callId) return exec.callId
    if (typeof exec?.callID === 'string' && exec.callID) return exec.callID
    if (typeof exec?.id === 'string' && exec.id) return exec.id
    if (exec && typeof exec === 'object' && execCallIds.has(exec)) return execCallIds.get(exec)
    callCounter += 1
    const generated = `dsh-call-${callCounter}`
    if (exec && typeof exec === 'object') execCallIds.set(exec, generated)
    return generated
  }

  const getApprovalService = () => ctx?.get?.('approval') ?? ctx?.approval ?? null

  async function requestApproval(exec, toolName, reason) {
    const approval = getApprovalService()
    if (!approval || typeof approval.request !== 'function') return 'unavailable'
    return approval.request({
      agent: exec?.agent,
      toolName,
      callId: exec?.callId || exec?.callID || toolName,
      reason,
      signal: exec?.signal,
    })
  }

  function resolveChildBinding(exec) {
    const id = hostIdOf(exec)
    if (childBindings.has(id)) return childBindings.get(id)
    const parentId = exec?.agent?.parent?.id || exec?.agent?.parentID || null
    const execCwd = exec?.cwd || exec?.agent?.cwd || exec?.agent?.workingDirectory || exec?.input?.cwd
    if (execCwd) {
      const resolvedCwd = path.resolve(execCwd)
      for (const dispatch of activeDispatches.values()) {
        if (dispatch.worktree_path && resolvedCwd === path.resolve(dispatch.worktree_path)) {
          const binding = { ...dispatch, child_session_id: id }
          childBindings.set(id, binding)
          return binding
        }
      }
    }
    if (parentId) {
      const parentMatches = [...activeDispatches.values()].filter(d => d.parentSessionId === parentId)
      if (parentMatches.length === 1) {
        const binding = { ...parentMatches[0], child_session_id: id }
        childBindings.set(id, binding)
        return binding
      }
    }
    return null
  }

  async function ensureChildBound(binding, signal) {
    if (!binding || binding.bound) return binding
    if (!binding.bindPromise) {
      binding.bindPromise = (async () => {
        if (!binding.afterSent) {
          await callBridge('after', binding.project, {
            run_id: binding.run_id,
            call_id: binding.call_id,
            token: binding.token,
            child_session_id: binding.child_session_id,
            tool_status: 'completed',
            duration_ms: Math.max(1, Date.now() - (binding.startedAt || Date.now())),
            output_sha256: digestText('in-progress'),
          }, signal, config)
          binding.afterSent = true
          const active = activeDispatches.get(binding.call_id)
          if (active) active.afterSent = true
        }
        const res = await callBridge('bind', binding.project, {
          run_id: binding.run_id,
          call_id: binding.call_id,
          token: binding.token,
          child_session_id: binding.child_session_id,
          write_scope: binding.write_scope || [],
          external_scope: binding.external_scope || [],
        }, signal, config)
        binding.bound = true
        const active = activeDispatches.get(binding.call_id)
        if (active) active.bound = true
        return res
      })()
    }
    await binding.bindPromise
    return binding
  }

  function guard(exec) {
    const toolName = String(exec?.toolName || exec?.tool || '')
    const binding = resolveChildBinding(exec)

    if (READ_TOOLS.has(toolName)) {
      for (const candidate of extractReadCandidates(exec)) {
        if (isSensitivePath(candidate)) {
          return `Cybertron: cannot read sensitive path: ${candidate}`
        }
      }
      return undefined
    }

    if (WRITE_TOOLS.has(toolName)) {
      if (!binding && config.enforceOrchestratorOnly !== false) {
        return 'Cybertron: prima cannot write files directly; dispatch a governed subagent node'
      }
      const baseDir = binding?.worktree_path || binding?.project || exec?.cwd || process.cwd()
      const targets = extractWriteTargets(exec)
      for (const rawTarget of targets) {
        if (isProtectedTarget(rawTarget, baseDir)) {
          return `Cybertron configuration and run state are protected: ${rawTarget}`
        }
        const canonical = canonicalizeTarget(baseDir, rawTarget)
        if (!canonical) return 'Cybertron: invalid write target'
        if (existsSync(canonical) && lstatSync(canonical).nlink > 1 && lstatSync(canonical).isFile()) {
          return 'Cybertron cannot edit a hard-linked file'
        }
        const rel = normalizePosix(path.relative(existsSync(baseDir) ? realpathSync(baseDir) : baseDir, canonical))
        if (isProtectedTarget(rel, baseDir)) {
          return `Cybertron configuration and run state are protected: ${rel}`
        }
        if (binding) {
          if (binding.access_mode === 'read-only') {
            return 'This run is read-only'
          }
          if (outsideDirectory(baseDir, canonical)) {
            return binding.worktree_path
              ? 'Cybertron: worktree child must write inside its isolated worktree'
              : 'Cybertron: child write target escapes project workspace'
          }
          if (binding.access_mode !== 'danger-full-access' && !scopeAllowsPath(rel, binding.write_scope)) {
            return `Cybertron: write target "${rel}" is outside node write_scope`
          }
        }
      }
      return undefined
    }

    if (SHELL_TOOLS.has(toolName) && !binding && config.enforceOrchestratorOnly !== false) {
      return 'Cybertron: prima cannot execute shell commands directly; dispatch a governed subagent node or use cy_check'
    }

    return undefined
  }

  async function preExecute(exec, next) {
    const pass = () => (typeof next === 'function' ? next() : { kind: 'allow' })
    const toolName = String(exec?.toolName || exec?.tool || '')
    const hostId = hostIdOf(exec)

    if (toolName === 'subagent') {
      const parentBinding = resolveChildBinding(exec)
      if (parentBinding) {
        return { kind: 'deny', reason: 'Only prima may dispatch a Cybertron subagent' }
      }
      const runId = exec?.input?.run_id || activeRuns.get(hostId)
      const parsed = parseNodeCard(
        exec?.input?.description || exec?.input?.prompt || exec?.input?.task || '',
      )
      if (!runId) {
        if (parsed) {
          return { kind: 'deny', reason: 'No active Cybertron run; call cy_plan first' }
        }
        return pass()
      }
      if (!parsed) {
        return { kind: 'deny', reason: 'Cybertron subagent dispatch requires exact node card from cy_state' }
      }
      const project = await projectOf(exec)
      const state = await callBridge('state', project, { run_id: runId }, exec?.signal, config)
      const node = (state.nodes || []).find(item => item.node_id === parsed.nodeId)
      if (!node) {
        return { kind: 'deny', reason: `Unknown Cybertron node ${parsed.nodeId}` }
      }
      const role = exec?.input?.role || exec?.input?.agentID || exec?.input?.agent || exec?.input?.agentId || parsed.role || node.role
      const callId = nextCallId(exec)
      const activeEntry = (state.active_dispatches || []).find(item => item.node_id !== parsed.nodeId)
      const before = await callBridge('before', project, {
        run_id: runId,
        node_id: parsed.nodeId,
        role,
        card: node.card || parsed.card,
        call_id: callId,
        active_token: activeEntry?.token,
      }, exec?.signal, config)
      if (before.rejected) {
        return { kind: 'deny', reason: before.reason || `Cannot dispatch node ${parsed.nodeId}` }
      }
      const dispatch = {
        run_id: runId,
        node_id: parsed.nodeId,
        role,
        call_id: callId,
        token: before.token,
        kind: before.kind || node.kind,
        check_target: before.check_target || node.check_target || null,
        write_scope: before.write_scope || node.write_scope || [],
        external_scope: before.external_scope || node.external_scope || [],
        requires: before.requires || node.requires || [],
        access_mode: before.access_mode || state.access_mode || 'workspace-write',
        worktree_path: before.worktree_path || null,
        worktree_branch: before.worktree_branch || null,
        parentSessionId: hostId,
        project,
        startedAt: Date.now(),
        bound: false,
        bindPromise: null,
      }
      activeDispatches.set(callId, dispatch)
      if (exec?.input && typeof exec.input === 'object') {
        if (dispatch.worktree_path) {
          exec.input.cwd = dispatch.worktree_path
          try {
            const targetSession = exec?.agent?.session ?? exec?.agent
            if (targetSession) {
              await ctx?.sandboxPolicy?.registerWritableRoot?.(targetSession, dispatch.worktree_path)
            }
          } catch { /* opportunistic sandbox extension */ }
        }
        if (exec.input.childSessionId || exec.input.child_session_id) {
          const explicitChild = exec.input.childSessionId || exec.input.child_session_id
          const boundEntry = { ...dispatch, child_session_id: explicitChild }
          childBindings.set(explicitChild, boundEntry)
          await ensureChildBound(boundEntry, exec?.signal)
        }
      }
      return pass()
    }

    const binding = resolveChildBinding(exec)
    if (binding) {
      if (WRITE_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName)) {
        const mappedTool = SHELL_TOOLS.has(toolName) ? 'shell' : (toolName === 'write' ? 'write' : 'edit')
        const gate = await callBridge('gate_tool', binding.project, {
          run_id: binding.run_id,
          node_id: binding.node_id,
          tool: mappedTool,
          input: exec?.input || {},
        }, exec?.signal, config)
        if (gate.action === 'needs_grant') {
          return {
            kind: 'deny',
            reason: `Cybertron: grant required (${gate.kinds.join(', ')}) for node ${gate.node_id}; call cy_escalate, then cy_ask`,
          }
        }
        if (binding.access_mode === 'danger-full-access') {
          const verdict = await callBridge('intercept', binding.project, {
            run_id: binding.run_id,
            node_id: binding.node_id,
            tool: mappedTool,
            input: exec?.input || {},
          }, exec?.signal, config)
          if (verdict.action === 'confirm') {
            return {
              kind: 'deny',
              reason: `Cybertron: full-access dangerous action requires confirmation. ${verdict.instruction}`,
            }
          }
        }
      }
    }

    return pass()
  }

  async function onToolResult(exec, result) {
    const toolName = String(exec?.toolName || exec?.tool || '')
    if (toolName !== 'subagent') return null
    const callId = exec?.callId || exec?.callID || exec?.id || (exec && typeof exec === 'object' ? execCallIds.get(exec) : null)
    const dispatch = callId ? activeDispatches.get(callId) : null
    if (!dispatch) return null
    activeDispatches.delete(callId)

    const parsedChild = result?.sessionID || result?.sessionId || result?.metadata?.sessionID || result?.metadata?.sessionId
    const childSessionId = parsedChild || dispatch.child_session_id || `${callId}-child`
    const existingBinding = childBindings.get(childSessionId) || { ...dispatch, child_session_id: childSessionId }
    try {
      const durationMs = Math.max(1, Date.now() - dispatch.startedAt)
      const isError = Boolean(result?.isError || result?.error || result?.status === 'error')
      const toolStatus = result?.status === 'cancelled' ? 'cancelled' : (isError ? 'error' : 'completed')
      const outputSha256 = digestText(result?.content ?? result?.output ?? result?.text ?? '')
      if (!dispatch.afterSent && !existingBinding.afterSent) {
        await callBridge('after', dispatch.project, {
          run_id: dispatch.run_id,
          call_id: dispatch.call_id,
          token: dispatch.token,
          child_session_id: childSessionId,
          tool_status: toolStatus,
          duration_ms: durationMs,
          output_sha256: outputSha256,
        }, exec?.signal, config)
        dispatch.afterSent = true
        existingBinding.afterSent = true
      }
      if (toolStatus === 'completed' && !dispatch.bound && !existingBinding.bound) {
        await ensureChildBound(existingBinding, exec?.signal)
      }
      return await callBridge('finish', dispatch.project, {
        run_id: dispatch.run_id,
        token: dispatch.token,
        child_session_id: childSessionId,
        call_id: dispatch.call_id,
        child_error: toolStatus !== 'completed',
      }, exec?.signal, config)
    } finally {
      childBindings.delete(childSessionId)
    }
  }

  return {
    getActiveRun: hostId => activeRuns.get(hostId) || null,
    setActiveRun: (hostId, runId) => { if (hostId && runId) activeRuns.set(hostId, runId) },
    getPendingGrant: hostId => pendingGrants.get(hostId) || null,
    setPendingGrant: (hostId, requestId) => { if (hostId && requestId) pendingGrants.set(hostId, requestId) },
    clearPendingGrant: hostId => pendingGrants.delete(hostId),
    getPendingSupersede: hostId => pendingSupersede.get(hostId) || null,
    setPendingSupersede: (hostId, entry) => { if (hostId) pendingSupersede.set(hostId, entry) },
    clearPendingSupersede: hostId => pendingSupersede.delete(hostId),
    resolveChildBinding,
    ensureChildBound,
    requestApproval,
    guard,
    preExecute,
    onToolResult,
  }
}
