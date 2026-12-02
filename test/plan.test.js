import assert from 'node:assert/strict'
import test from 'node:test'
import { latestUserMessage, reviewKey, validVerdict } from '../lib/plan.js'

const message = { id: 'user-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Build X' }] }
const task = {
  id: 'task-1', subject: 'Build X', description: 'Deliver X',
  blockedBy: [], writeScopes: ['src'], revision: 1, status: 'pending',
}

test('finds the latest direct user requirement, not agent messages', () => {
  const session = { snapshotEvents: () => [
    { type: 'user/message', data: message },
    { type: 'user/message', data: { ...message, id: 'agent-1', source: { kind: 'agent-message' } } },
  ] }
  assert.equal(latestUserMessage(session), message)
})

test('review key changes with task design or user input but not task execution state', () => {
  const base = reviewKey(message, [task])
  assert.equal(reviewKey(message, [{ ...task, revision: 3, status: 'completed', ownerId: 'child' }]), base)
  assert.notEqual(reviewKey(message, [{ ...task, blockedBy: ['task-2'] }]), base)
  assert.notEqual(reviewKey({ ...message, id: 'user-2' }, [task]), base)
  const other = { ...task, id: 'task-2', subject: 'More', blockedBy: ['task-1'] }
  assert.equal(reviewKey(message, [task, other]), reviewKey(message, [other, task]))
})

test('accepts only a coherent three-part structured verdict', () => {
  const pass = {
    approved: true,
    coverage: { passed: true, findings: [] },
    redundancy: { passed: true, findings: [] },
    dependencies: { passed: true, findings: [] },
    required_changes: [],
    warnings: [],
    sources: [],
  }
  assert.equal(validVerdict(pass), true)
  assert.equal(validVerdict({ ...pass, approved: false }), false)
  assert.equal(validVerdict({ ...pass, dependencies: { passed: false, findings: ['Missing dependency'] } }), false)
  assert.equal(validVerdict({ ...pass, required_changes: ['Fix dependency'] }), false)
  assert.equal(validVerdict({ ...pass, approved: false, coverage: { passed: false, findings: [] } }), false)
  assert.equal(validVerdict(null), false)
  assert.equal(validVerdict({ ...pass, warnings: ['Duplicate author and QA smoke tests'] }), true)
  assert.equal(validVerdict({ ...pass, warnings: [''] }), false)
  assert.equal(validVerdict({ ...pass, redundancy: { passed: false, findings: ['Only a minor overlap'] } }), false)
})
