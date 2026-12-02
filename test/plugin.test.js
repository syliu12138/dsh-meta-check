import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

const PASS = {
  approved: true,
  coverage: { passed: true, findings: [] },
  redundancy: { passed: true, findings: [] },
  dependencies: { passed: true, findings: [] },
  required_changes: [],
  warnings: [],
  sources: [],
}

function fixture(verdict = PASS, onStart, state = {}) {
  const message = { id: 'user-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Build A then B' }] }
  const events = state.events ?? [{ type: 'user/message', data: message }]
  const root = { id: 'root-1', session: { snapshotEvents: () => events } }
  const tasks = state.tasks ?? [
    { id: 'task-1', subject: 'A', description: 'Build A', blockedBy: [], writeScopes: ['a'], status: 'pending' },
    { id: 'task-2', subject: 'B', description: 'Build B', blockedBy: ['task-1'], writeScopes: ['b'], status: 'pending' },
  ]
  let guard
  let tool
  let toolOptions
  let created
  let reviewCount = 0
  let lastRequest
  let lastChild
  const ctx = {
    agentTeams: { isEnabled: () => true, listTasks: () => tasks },
    subagents: {
      rootOf: agent => agent.root ?? agent,
      async startActivation(request) {
        reviewCount += 1
        lastRequest = request
        const child = {
          id: request.childId,
          root,
          ctx: {
            tools: {
              restrict: filter => { child.restriction = filter },
              guard: callback => { child.guard = callback },
            },
            systemPrompt: { getSectionOrder: () => 0, section: value => { child.detectorPolicy = value } },
          },
        }
        lastChild = child
        created?.({ agent: child })
        onStart?.(tasks)
        return { result: Promise.resolve({ stopReason: 'completed', structured: verdict }), dispose: async () => {} }
      },
    },
    tools: {
      guard: value => { guard = value },
      register: (value, options) => { tool = value; toolOptions = options },
    },
    systemPrompt: { getSectionOrder: () => 0, section: () => {} },
    on: (_event, callback) => { created = callback },
  }
  apply(ctx)
  const signal = new AbortController().signal
  return {
    root, tasks, events,
    review: () => tool.execute({}, { agent: root, signal }),
    blocked: (name, args = {}) => guard({ agent: root, name, arguments: args }),
    get reviewCount() { return reviewCount },
    get lastRequest() { return lastRequest },
    get lastChild() { return lastChild },
    availableTo: agent => toolOptions.when({ agent }),
    render: value => tool.output.render({}, value),
  }
}

test('blocks worker creation and task assignment until a detector approves', async () => {
  const f = fixture()
  assert.equal(f.availableTo(f.root), true)
  assert.equal(f.availableTo({ id: 'child', root: f.root }), false)
  assert.match(f.blocked('subagent'), /meta_check_plan/)
  assert.match(f.blocked('subagent_fork'), /meta_check_plan/)
  assert.match(f.blocked('workflow'), /meta_check_plan/)
  assert.match(f.blocked('team_task_update', { action: 'claim' }), /meta_check_plan/)
  assert.equal(f.blocked('team_task_update', { action: 'edit' }), undefined)

  const result = await f.review()
  assert.deepEqual(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'review')), PASS)
  assert.equal(result.review.request_id, 'user-1')
  assert.equal(result.review.reused, false)
  assert.equal(f.lastRequest.provider, 'fork')
  assert.equal(f.lastRequest.delivery, 'caller')
  assert.deepEqual(f.lastChild.restriction, { deny: ['team_task_create', 'team_task_update'] })
  assert.equal(f.lastChild.guard({ name: 'team_task_list' }), undefined)
  assert.match(f.lastChild.guard({ name: 'team_task_update' }), /read-only/)
  assert.match(f.lastChild.guard({ name: 'bash' }), /read-only/)
  assert.match(f.lastChild.detectorPolicy.text, /Coverage:/)
  assert.deepEqual(f.lastRequest.prompt[1], f.events[0].data.content[0])
  assert.equal(f.blocked('subagent'), undefined)
  assert.equal(f.blocked('team_task_update', { action: 'reassign' }), undefined)
  await f.review()
  assert.equal(f.reviewCount, 1)
})

test('changed plan or user request revokes approval', async () => {
  const f = fixture()
  await f.review()
  f.tasks[1].blockedBy = []
  assert.match(f.blocked('subagent'), /meta_check_plan/)
  await f.review()
  assert.equal(f.reviewCount, 2)
  f.events.push({ type: 'user/message', data: { id: 'user-2', source: { kind: 'user' }, content: [{ type: 'text', text: 'Also build C' }] } })
  assert.match(f.blocked('subagent'), /meta_check_plan/)
})

test('a successful worker start allows re-splitting without another detector run', async () => {
  const f = fixture()
  await f.review()
  f.events.push({ type: 'tool/call', data: { callId: 'worker-1', name: 'subagent', arguments: '{}' } })
  f.events.push({ type: 'tool/result', data: { message: { toolCallId: 'worker-1', isError: false, content: [] } } })
  f.tasks[1].description = 'Re-split B during execution'
  assert.equal(f.blocked('subagent'), undefined)
  await f.review()
  assert.equal(f.reviewCount, 1)
  f.events.push({ type: 'user/message', data: { id: 'user-2', source: { kind: 'user' }, content: [{ type: 'text', text: 'New task C' }] } })
  assert.match(f.blocked('subagent'), /meta_check_plan/)
})

test('failed worker start does not excuse a changed plan from review', async () => {
  const f = fixture()
  await f.review()
  f.events.push({ type: 'tool/call', data: { callId: 'worker-1', name: 'subagent', arguments: '{}' } })
  f.events.push({ type: 'tool/result', data: { message: { toolCallId: 'worker-1', isError: true, content: [] } } })
  f.tasks[1].description = 'Changed B'
  assert.match(f.blocked('subagent'), /meta_check_plan/)
})

test('approved review survives plugin reload and execution-time re-splitting', async () => {
  const f = fixture()
  const value = await f.review()
  const content = f.render(value)
  assert.match(content[0].text, /approved/)
  assert.equal(JSON.parse(content[1].text).review.plan_key, value.review.plan_key)
  f.events.push({ type: 'tool/call', data: { callId: 'review-1', name: 'meta_check_plan', arguments: '{}' } })
  f.events.push({ type: 'tool/result', data: { message: { toolCallId: 'review-1', isError: false, content } } })
  const reloaded = fixture(PASS, undefined, { events: f.events, tasks: f.tasks })
  assert.equal(reloaded.blocked('subagent'), undefined)
  assert.equal((await reloaded.review()).review.reused, true)
  assert.equal(reloaded.reviewCount, 0)
  f.events.push({ type: 'tool/call', data: { callId: 'worker-2', name: 'subagent', arguments: '{}' } })
  f.events.push({ type: 'tool/result', data: { message: { toolCallId: 'worker-2', isError: false, content: [] } } })
  f.tasks[1].description = 'Re-split B after plugin reload'
  assert.equal(reloaded.blocked('subagent'), undefined)
  assert.equal(reloaded.reviewCount, 0)
})

test('a rejected detector leaves the gate closed and returns specific changes', async () => {
  const rejected = {
    ...PASS,
    approved: false,
    dependencies: { passed: false, findings: ['task-2 needs task-1'] },
    required_changes: ['Add task-1 to task-2 blocked_by'],
  }
  const f = fixture(rejected)
  const result = await f.review()
  assert.deepEqual(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'review')), rejected)
  assert.match(f.blocked('subagent'), /meta_check_plan/)
})

test('malformed detector output fails closed', async () => {
  const f = fixture({ ...PASS, approved: true, required_changes: ['contradiction'] })
  const result = await f.review()
  assert.equal(result.approved, false)
  assert.match(f.blocked('subagent'), /meta_check_plan/)
})

test('task edits made during review invalidate the detector verdict', async () => {
  const f = fixture(PASS, tasks => { tasks[1].description = 'Revised B' })
  const result = await f.review()
  assert.equal(result.approved, false)
  assert.match(result.required_changes[0], /changed during review/)
  assert.match(f.blocked('subagent'), /meta_check_plan/)
})
