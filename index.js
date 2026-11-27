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
  },
  required: ['approved', 'coverage', 'redundancy', 'dependencies', 'required_changes'],
}

const POLICY = `Before starting execution subagents in an Agent Teams session, first break the user's requirements into shared tasks with team_task_create. Describe the deliverable and acceptance criteria of every task, record necessary blocked_by dependencies, then call meta_check_plan. This launches a read-only detector subagent that reviews coverage, redundant work, and missing execution dependencies. If it rejects the plan, revise the shared tasks and call meta_check_plan again. Start workers or claim tasks only after approval. Never treat a failed or missing detector result as approval. A changed task design or a new user request needs another review.`

const DETECTOR_INSTRUCTIONS = `You are a read-only plan detector. The current user request follows this instruction; previous completed conversation turns are inherited. Read the CURRENT shared task board with team_task_list, and team_task_get where detail is needed. Judge these three dimensions independently:
1. Coverage: every explicit user requirement, constraint, deliverable, and acceptance condition has a matching task or clear root-agent responsibility.
2. Redundancy: tasks do not duplicate the same work without a clear reason; flag unnecessary repeated research, editing, or verification.
3. Dependencies: every prerequisite needed before another task starts is represented in blocked_by; reject missing or reversed dependencies and avoid dependencies that needlessly serialize independent work.
Use concrete task ids and requirement references in findings. Return approved=true only when all three checks pass and required_changes is empty. Otherwise return approved=false and actionable required_changes. Do not change tasks, send messages, spawn agents, or execute the plan. Submit the required structured_output result; a plain final answer does not count.`

function failure(message) {
  return {
    approved: false,
    coverage: { passed: false, findings: [message] },
    redundancy: { passed: false, findings: [] },
    dependencies: { passed: false, findings: [] },
    required_changes: [message],
  }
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

  function enabledRoot(agent) {
    if (agent === undefined) return undefined
    try {
      const root = ctx.subagents.rootOf(agent)
      return ctx.agentTeams.isEnabled(root) ? root : undefined
    } catch {
      return undefined
    }
  }

  function hasApproval(root) {
    try {
      return approved.get(root.id)?.key === currentPlan(ctx, root).key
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
      schema: VERDICT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args, exec) {
      const root = enabledRoot(exec.agent)
      if (root === undefined || root !== exec.agent) {
        throw new Error('meta_check_plan requires the live Agent Teams root agent.')
      }
      const before = currentPlan(ctx, root)
      if (approved.get(root.id)?.key === before.key) return approved.get(root.id).verdict
      if (reviewing.has(root.id)) throw new Error('A detector review is already running for this session.')
      reviewing.add(root.id)
      const childId = randomUUID()
      detectorIds.add(childId)
      let activation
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
        let after
        try {
          after = currentPlan(ctx, root)
        } catch {
          return failure('The user request or task board changed during review. Review the latest plan again.')
        }
        if (after.key !== before.key) {
          return failure('The user request or task board changed during review. Review the latest plan again.')
        }
        if (verdict.approved) approved.set(root.id, { key: before.key, verdict })
        return verdict
      } finally {
        detectorIds.delete(childId)
        reviewing.delete(root.id)
        if (exec.signal.aborted && activation !== undefined) {
          await activation.dispose().catch(() => undefined)
        }
      }
    },
  }, { when: ({ agent }) => enabledRoot(agent) === agent && agent !== undefined })
}
