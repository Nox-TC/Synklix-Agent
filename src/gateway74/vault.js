import { check } from '../core.js'
import { createToolContext } from '../compress72/index.js'
import { lineStarts } from '../compress72/evidence.js'
import { matches } from '../mcp/input.js'

const line = { type: 'integer', minimum: 1, maximum: 65536 }
export const retrievalTool = {
  name: 'synklix_retrieve',
  description: 'Read an exact cached tool result by expand ID. Optional start and end are inclusive line numbers. Supply query for case-insensitive literal search within that range.',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string' }, start: line, end: line,
      query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 },
    },
  },
}

function profileFor(name, args) {
  const tool = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[_./-]/g, ' ')
  const command = typeof args.command === 'string' ? args.command.slice(0, 256) : ''
  if (/\b(git|diff|patch|blame)\b/.test(tool) || /^git\s/.test(command)) return 'git'
  if (/\b(tests?|pytest|jest|vitest|junit|tap)\b/.test(tool + ' ' + command)) return 'tests'
  if (/\b(grep|rg|search|find|ripgrep|matches)\b/.test(tool)) return 'search'
  if (/\b(logs?|trace|events?|diagnostics?)\b/.test(tool)) return 'log'
  if (/\b(terminal|shell|stdout|output|console|exec|command|process)\b/.test(tool)) return 'terminal'
  if (/\b(json|schema)\b/.test(tool)) return 'json'
  if (/\b(file|source|read|cat)\b/.test(tool)) return 'file'
  return 'auto'
}

// Hints affect only local ranking. Never execute, interpolate or forward a command here.
function selection(profile, args, text) {
  const q = [args.query, args.pattern, args.search, args.filter, args.symbol, args.keyword]
    .find((s) => typeof s === 'string' && s.trim())?.slice(0, 256).toWellFormed().trim() ?? ''
  switch (profile) {
    case 'git': {
      // Preserve the hunk marker and adjacent changes. Status and history need
      // different anchors, e.g. conflicts and merge subjects.
      const hint = /^(?:UU |AA |DD |CONFLICT\b)/m.exec(text)?.[0] ??
        (/^@@/m.test(text) ? '@@' : 'conflict merge revert')
      return { kind: 'file', query: q || hint }
    }
    case 'tests':
      return { kind: 'log', query: q + ' FAIL failed failure assert assertion expected received actual mismatch' }
    case 'terminal':
      return { kind: 'log', query: q + ' exit status denied killed command not found' }
    case 'log':
      return { kind: 'log', query: q + ' fatal exception traceback caused timeout rejected' }
    default:
      return { kind: profile, query: q }
  }
}

export function createResultVault({ maxTokens = 512, adaptive = true, encoding = 'o200k_base', capacity = 32 } = {}) {
  check(Number.isSafeInteger(maxTokens) && maxTokens >= 64 && maxTokens <= 65536 &&
    typeof adaptive === 'boolean' && Number.isSafeInteger(capacity) && capacity >= 1 && capacity <= 256,
    'BUDGET', 'Invalid vault settings')
  const entries = new Map()
  let bytes = 0

  function compact(name, args, text) {
    check(typeof name === 'string' && args && typeof args === 'object' && !Array.isArray(args) &&
      typeof text === 'string' && text.length <= 1048576, 'REQUEST', 'Invalid tool result')
    const profile = adaptive ? profileFor(name, args) : 'auto'
    const options = adaptive ? selection(profile, args, text) : { kind: 'auto' }
    // A one-result context prevents small pass-through replies from evicting
    // references already issued to the client.
    const result = createToolContext({ encoding, capacity: 1 }).compact(text, { ...options, maxTokens })
    if (result.exact) return { ...result, id: null, profile }
    const size = Buffer.byteLength(text)
    while (entries.size >= capacity || bytes + size > 4194304) {
      const oldest = entries.keys().next().value
      bytes -= Buffer.byteLength(entries.get(oldest))
      entries.delete(oldest)
    }
    entries.set(result.id, text)
    bytes += size
    return { ...result, profile }
  }

  function retrieve(request) {
    check(matches(retrievalTool.inputSchema, request), 'REQUEST', 'Invalid retrieval request')
    const { id, start = 1, query, limit = 20 } = request
    check((query !== undefined || request.limit === undefined) &&
      (query === undefined || (query.trim() && query.length <= 256 && query.isWellFormed() &&
        !/[\r\n]/.test(query))), 'REQUEST', 'Use a single-line literal query')
    check(entries.has(id), 'STALE', 'Unknown or expired result ID')
    const text = entries.get(id)
    const starts = lineStarts(text)
    const end = request.end ?? starts.length
    check(start <= end && end <= starts.length, 'RANGE', 'Invalid result range')
    if (query === undefined) return text.slice(starts[start - 1], starts[end])
    const term = query.toLowerCase()
    const rows = []
    let matchesFound = 0, used = 0
    for (let i = start; i <= end; i++) {
      const body = text.slice(starts[i - 1], starts[i]).replace(/[\r\n]+$/, '')
      if (!body.toLowerCase().includes(term)) continue
      matchesFound++
      const row = 'L' + i + ' ' + body
      if (rows.length >= limit || used + Buffer.byteLength(row) > 65536) continue
      rows.push(row)
      used += Buffer.byteLength(row) + 1
    }
    return ['[matches=' + matchesFound + ' shown=' + rows.length + ']', ...rows].join('\n')
  }
  function clear() {
    entries.clear()
    bytes = 0
  }
  return { compact, retrieve, clear }
}
