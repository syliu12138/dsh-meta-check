import { randomUUID } from 'node:crypto'
import { latestUserMessage, reviewKey, validVerdict } from './lib/plan.js'

export const name = 'meta-check'
export const inject = ['agentTeams', 'subagents', 'tools', 'systemPrompt']

const BLOCKED_DELEGATION_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow'])
const START_ACTIONS = new Set(['claim', 'reassign'])
const DETECTOR_READ_TOOLS = new Set([
  'team_task_list', 'team_task_get', 'read', 'glob', 'grep',
  'structured_output', 'run_code',
])

const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    passed: { type: 'boolean' },
    findings: { type: 'array', items: { type: 'string' } },
  },
  required: ['passed', 'findings'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    approved: { type: 'boolean' },
    coverage: CHECK_SCHEMA,
    redundancy: CHECK_SCHEMA,
    dependencies: CHECK_SCHEMA,
    required_changes: { type: 'array', items: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
    sources: { type: 'array', items: { type: 'string' } },
  },
  required: ['approved', 'coverage', 'redundancy', 'dependencies', 'required_changes', 'warnings', 'sources'],
}

const RESULT_SCHEMA = {
  ...VERDICT_SCHEMA,
  properties: {
    ...VERDICT_SCHEMA.properties,
    review: {
      type: 'object', additionalProperties: false,
      properties: {
        request_id: { type: 'string' }, plan_key: { type: 'string' },
        duration_ms: { type: 'number' }, model_calls: { type: 'integer' },
        tokens: { type: 'integer' }, reused: { type: 'boolean' },
      },
      required: ['request_id', 'plan_key', 'duration_ms', 'model_calls', 'tokens', 'reused'],
    },
  },
  required: [...VERDICT_SCHEMA.required, 'review'],
}

const POLICY = `Before starting execution subagents in an Agent Teams session, break the user's requirements into shared tasks with deliverables, acceptance criteria, and necessary blocked_by dependencies, then call meta_check_plan. The detector blocks only material coverage gaps, incorrect facts, impossible acceptance conditions, missing real prerequisites, and conflicting duplicate production work. Treat minor overlap and noncritical detail as warnings. After approval, proceed to execution; warnings are optional and do not need edits before work starts. Revise blocker findings and recheck before execution. Once execution has actually started for this user request after approval, later task re-splitting does not require another detector review. A new direct user request requires a new review.`

const DETECTOR_INSTRUCTIONS = `You are a read-only plan detector. The current user request follows this instruction; previous completed conversation turns are inherited. Read the CURRENT shared task board with team_task_list, and team_task_get where detail is needed. Judge these three dimensions independently:
1. Coverage: block only missing core requirements, deliverables, constraints, incorrect source facts, or impossible acceptance conditions. Put minor details in warnings.
2. Redundancy: block only unjustified duplicate production of the same deliverable or conflicting concurrent writes. Author self-check, independent QA, and post-fix regression have distinct purposes and are not inherently redundant. Put harmless overlap in warnings.
3. Dependencies: block missing real inputs, reversed prerequisites, cycles, and write conflicts. Put transitive edges and possible critical-path improvements in warnings; do not require needless serialization.
Use concrete task ids and source references. Combine findings with the same root cause and focus on the highest-impact changes. A failed check must have a blocker in required_changes; warnings never block approval. Do not warn that task owners are unset before approval, since the guard blocks claiming/assigning until then. Do not require the review gate to be written on the shared board; the tool enforces it. List only public asset paths actually read in sources. Before calling structured_output, write a brief visible summary (approval, blockers/warnings, sources) in an assistant text block. Then submit the structured_output result; plain text alone does not count. Do not change tasks, send messages, spawn agents, or execute the plan.`

function failure(message) {
  return {
    approved: false,
    coverage: { passed: false, findings: [message] },
    redundancy: { passed: false, findings: [] },
    dependencies: { passed: false, findings: [] },
    required_changes: [message],
    warnings: [],
    sources: [],
  }
}

function successfulExecution(events, from) {
  const calls = new Map()
  for (const event of events.slice(from)) {
    if (event.type === 'tool/call') calls.set(event.data.callId, event.data)
    if (event.type !== 'tool/result') continue
    const message = event.data.message
    if (message?.isError) continue
    const call = calls.get(message?.toolCallId)
    if (call === undefined) continue
    if (BLOCKED_DELEGATION_TOOLS.has(call.name)) return true
    if (call.name !== 'team_task_update') continue
    try {
      if (START_ACTIONS.has(JSON.parse(call.arguments).action)) return true
    } catch { /* malformed calls did not start execution */ }
  }
  return false
}

function persistedApproval(root, requestId) {
  const events = root.session.snapshotEvents()
  const currentRequestIndex = events.findLastIndex(event => event.type === 'user/message'
    && event.data.source?.kind === 'user' && event.data.id === requestId)
  const calls = new Map()
  let accepted
  let after = -1
  for (let i = currentRequestIndex + 1; i < events.length; i++) {
    const event = events[i]
    if (event.type === 'tool/call') calls.set(event.data.callId, event.data)
    if (event.type !== 'tool/result') continue
    const message = event.data.message
    const call = calls.get(message?.toolCallId)
    if (call?.name !== 'meta_check_plan' || message?.isError) continue
    let value
    for (const part of message.content ?? []) {
      if (part.type !== 'text') continue
      try { value = JSON.parse(part.text); break } catch { /* human-readable block */ }
    }
    if (value?.review?.request_id !== requestId) continue
    accepted = value.approved ? value : undefined
    after = i + 1
  }
  if (accepted === undefined) return undefined
  return { value: accepted, started: successfulExecution(events, after) }
}

function detectorUsage(agent) {
  let modelCalls = 0
  let tokens = 0
  for (const event of agent?.session?.snapshotEvents?.() ?? []) {
    if (event.type !== 'assistant/message' || !event.data?.usage) continue
    modelCalls++
    tokens += Number(event.data.usage.totalTokens ?? 0)
  }
  return { modelCalls, tokens }
}

function visibleResult(value) {
  const lines = [`Detector: **${value.approved ? 'approved' : 'changes required'}**`,
    `Review: ${value.review.reused ? 'reused' : `${(value.review.duration_ms / 1000).toFixed(1)} s, ${value.review.model_calls} model calls, ${value.review.tokens} tokens`}`]
  if (value.required_changes.length) lines.push('Blockers: ' + value.required_changes.join(' | '))
  if (value.warnings.length) lines.push('Warnings: ' + value.warnings.join(' | '))
  if (value.sources.length) lines.push('Sources: ' + value.sources.join(', '))
  lines.push('Plan: ' + value.review.plan_key.slice(0, 12))
  return lines.join('\n')
}

/** Load the exact live root's current requirement and plan; an empty board cannot pass. */
function currentPlan(ctx, root) {
  const message = latestUserMessage(root.session)
  if (message === undefined) throw new Error('No direct user request is available for detector review.')
  const tasks = ctx.agentTeams.listTasks(root)
  if (tasks.length === 0) throw new Error('Create shared Team tasks before calling meta_check_plan.')
  return { message, tasks, key: reviewKey(message, tasks) }
}

export function apply(ctx) {
  const approved = new Map()
  const reviewing = new Set()
  const detectorIds = new Set()
  const detectorAgents = new Map()

  function enabledRoot(agent) {
    if (agent === undefined) return undefined
    try {
      const root = ctx.subagents.rootOf(agent)
      return ctx.agentTeams.isEnabled(root) ? root : undefined
    } catch {
      return undefined
    }
  }

  function acceptedPlan(root, plan) {
    const recent = approved.get(root.id)
    const events = root.session.snapshotEvents()
    if (recent?.messageId === plan.message.id) {
      if (recent.key === plan.key || successfulExecution(events, recent.eventIndex)) return recent.verdict
    }
    const historical = persistedApproval(root, plan.message.id)
    if (historical && (historical.value.review.plan_key === plan.key || historical.started)) {
      return historical.value
    }
    return undefined
  }

  function hasApproval(root) {
    try {
      return acceptedPlan(root, currentPlan(ctx, root)) !== undefined
    } catch {
      return false
    }
  }

  ctx.systemPrompt.section({
    name: 'meta-check:policy',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY'),
    text: ({ agent }) => {
      const root = enabledRoot(agent)
      return root === agent ? POLICY : ''
    },
  })

  // This guard checks nested PTC dispatches as well as ordinary native calls.
  ctx.tools.guard(exec => {
    const root = enabledRoot(exec.agent)
    if (root === undefined || hasApproval(root)) return undefined
    if (BLOCKED_DELEGATION_TOOLS.has(exec.name)) {
      return 'Review the shared task plan with meta_check_plan before starting execution subagents.'
    }
    if (exec.name === 'team_task_update' && START_ACTIONS.has(exec.arguments?.action)) {
      return 'Review the shared task plan with meta_check_plan before claiming or assigning work.'
    }
    return undefined
  })

  // Hide Team mutations, then guard all dispatches: preset-scoped tools survive
  // restrict(), and PTC inner calls still pass through guard().
  ctx.on('agent/created', ({ agent }) => {
    if (!detectorIds.has(agent.id)) return
    detectorAgents.set(agent.id, agent)
    agent.ctx.tools.restrict({ deny: ['team_task_create', 'team_task_update'] })
    agent.ctx.tools.guard(exec => DETECTOR_READ_TOOLS.has(exec.name)
      ? undefined
      : `The plan detector is read-only and cannot use ${exec.name}.`)
    agent.ctx.systemPrompt.section({
      name: 'meta-check:detector',
      order: agent.ctx.systemPrompt.getSectionOrder('TEAM_POLICY'),
      text: DETECTOR_INSTRUCTIONS,
    })
  })

  ctx.tools.register({
    name: 'meta_check_plan',
    description: 'Review the current Agent Teams task plan with a read-only detector subagent. Returns separate coverage, redundancy, and dependency findings. A rejected or changed plan must be revised and checked again before worker delegation.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: RESULT_SCHEMA,
      render: (_args, value) => [
        { type: 'text', text: visibleResult(value) },
        { type: 'text', text: JSON.stringify(value) },
      ],
    },
    async execute(_args, exec) {
      const root = enabledRoot(exec.agent)
      if (root === undefined || root !== exec.agent) {
        throw new Error('meta_check_plan requires the live Agent Teams root agent.')
      }
      const before = currentPlan(ctx, root)
      const previous = acceptedPlan(root, before)
      if (previous !== undefined) {
        return {
          ...previous,
          review: { ...previous.review, plan_key: before.key, reused: true },
        }
      }
      if (reviewing.has(root.id)) throw new Error('A detector review is already running for this session.')
      reviewing.add(root.id)
      const childId = randomUUID()
      detectorIds.add(childId)
      let activation
      const startedAt = Date.now()
      try {
        activation = await ctx.subagents.startActivation({
          provider: 'fork',
          label: 'Task plan detector',
          childId,
          parent: root,
          signal: exec.signal,
          delivery: 'caller',
          maxDepth: 1,
          outputSchema: VERDICT_SCHEMA,
          prompt: [
            { type: 'text', text: 'Current direct user request, copied from the root Session:' },
            ...before.message.content,
            { type: 'text', text: `Task ids visible when review began: ${before.tasks.map(task => task.id).join(', ')}. Read the live board before deciding.` },
          ],
        })
        const result = await activation.result
        const verdict = result.stopReason === 'completed' && validVerdict(result.structured)
          ? result.structured
          : failure(`Detector did not return a valid completed structured review (${result.stopReason}). Retry meta_check_plan.`)
        const usage = detectorUsage(detectorAgents.get(childId))
        const withReview = (value) => ({ ...value, review: {
          request_id: before.message.id, plan_key: before.key,
          duration_ms: Date.now() - startedAt,
          model_calls: usage.modelCalls, tokens: usage.tokens, reused: false,
        } })
        let after
        try {
          after = currentPlan(ctx, root)
        } catch {
          return withReview(failure('The user request or task board changed during review. Review the latest plan again.'))
        }
        if (after.key !== before.key) {
          return withReview(failure('The user request or task board changed during review. Review the latest plan again.'))
        }
        const value = withReview(verdict)
        if (verdict.approved) approved.set(root.id, {
          messageId: before.message.id, key: before.key, verdict: value,
          eventIndex: root.session.snapshotEvents().length,
        })
        return value
      } finally {
        detectorIds.delete(childId)
        detectorAgents.delete(childId)
        reviewing.delete(root.id)
        if (exec.signal.aborted && activation !== undefined) {
          await activation.dispose().catch(() => undefined)
        }
      }
    },
  }, { when: ({ agent }) => enabledRoot(agent) === agent && agent !== undefined })
}
