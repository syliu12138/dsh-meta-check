import { createHash } from 'node:crypto'

/** Keep execution state out of the review key; only a changed task design needs review again. */
export function planShape(tasks) {
  return tasks.map(({ id, subject, description, blockedBy, writeScopes }) => ({
    id,
    subject,
    description,
    blockedBy: [...(blockedBy ?? [])].sort(),
    writeScopes: [...(writeScopes ?? [])].sort(),
  })).sort((a, b) => a.id.localeCompare(b.id))
}

export function latestUserMessage(session) {
  return session.snapshotEvents().findLast(event =>
    event.type === 'user/message' && event.data.source?.kind === 'user')?.data
}

export function reviewKey(message, tasks) {
  return createHash('sha256')
    .update(JSON.stringify({ messageId: message.id, content: message.content, tasks: planShape(tasks) }))
    .digest('hex')
}

const CHECKS = ['coverage', 'redundancy', 'dependencies']

/** Treat malformed, contradictory, or incomplete model output as a failed review. */
export function validVerdict(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  if (typeof value.approved !== 'boolean' || !Array.isArray(value.required_changes)) return false
  if (!value.required_changes.every(item => typeof item === 'string' && item.trim().length > 0)) return false
  if (!Array.isArray(value.warnings) || !value.warnings.every(item => typeof item === 'string' && item.trim().length > 0)) return false
  if (!Array.isArray(value.sources) || !value.sources.every(item => typeof item === 'string' && item.trim().length > 0)) return false
  for (const name of CHECKS) {
    const check = value[name]
    if (check === null || typeof check !== 'object' || Array.isArray(check)) return false
    if (typeof check.passed !== 'boolean' || !Array.isArray(check.findings)) return false
    if (!check.findings.every(item => typeof item === 'string' && item.trim().length > 0)) return false
  }
  if (value.approved) return CHECKS.every(name => value[name].passed) && value.required_changes.length === 0
  return value.required_changes.length > 0
    && CHECKS.some(name => !value[name].passed)
    && CHECKS.every(name => value[name].passed || value[name].findings.length > 0)
}
