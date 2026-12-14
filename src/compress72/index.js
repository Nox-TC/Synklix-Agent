import { randomBytes } from 'node:crypto'
import { check } from '../core.js'
import { meter } from '../v6/codec.js'
import { detect, evidence, lineStarts } from './evidence.js'

const MiB = 1024 * 1024
// Fixed-width decimal keeps reference costs stable with the common BPE meters.
const reference = () => 'r' + BigInt('0x' + randomBytes(12).toString('hex')).toString().padStart(29, '0')
const order = (a, b) => a.line - b.line || a.column - b.column

function excerpt(row, width) {
  const { line, pointer, source } = row
  let start = Math.max(0, Math.min(row.text.length - width, row.anchor - Math.floor(width / 3)))
  let end = Math.min(row.text.length, start + width)
  // Never cut an astral character in half.
  if (/[\uDC00-\uDFFF]/.test(row.text[start])) start--
  if (/[\uDC00-\uDFFF]/.test(row.text[end])) end++
  const column = row.column + start
  return {
    line, column, text: row.text.slice(start, end),
    clipped: start > 0 || end < row.text.length,
    ...(pointer === undefined ? {} : { pointer }),
    ...(start && source ? { source } : {}),
  }
}

function show(row) {
  const where = row.column === 1 ? row.line : row.line + ':' + row.column
  const label = row.pointer === undefined ? row.source ?? '' : JSON.stringify(row.pointer) + ' '
  return 'L' + where + (row.clipped ? '~ ' : ' ') + label + row.text
}

function render(kind, id, totalLines, totalFields, excerpts) {
  const retained = new Set(excerpts.map((r) => r.line))
  const droppedLines = totalLines - retained.size
  const partialLines = kind === 'json' ? retained.size : excerpts.filter((r) => r.clipped).length
  const droppedFields = kind === 'json' ? totalFields - excerpts.length : undefined
  const fields = kind === 'json' ? ' omittedFields=' + droppedFields : ''
  const header = '[' + kind + ' expand=' + id + ' dropped=' + droppedLines + '/' + totalLines +
    ' lines partial=' + partialLines + fields + ']'
  const text = [header, ...excerpts.map(show)].join('\n')
  return { text, droppedLines, partialLines, droppedFields, excerpts }
}

function select(count, rows, kind, id, totalLines, maxTokens, width) {
  const selected = []
  const view = (n) => render(kind, id, totalLines, rows.length, selected.slice(0, n).sort(order))
  let left = maxTokens - count(view(0).text)
  check(left >= 0, 'BUDGET', 'Budget too small for the omission header')
  let misses = 0
  for (const row of rows) {
    if (left < 3 || misses >= 12 || row.score < -500) break
    let size = Math.min(width, row.text.length)
    let added = false
    while (size > 0) {
      const item = excerpt(row, size)
      const cost = count('\n' + show(item))
      if (cost <= left) {
        selected.push(item)
        left -= cost
        added = true
        break
      }
      if (size <= 16) break
      size = Math.max(16, Math.floor(size / 2))
    }
    misses = added ? 0 : misses + 1
  }
  // Header digits and BPE boundaries can change when excerpts are assembled.
  // Measure the actual message and remove lowest-priority excerpts if needed.
  let n = selected.length
  let current = view(n)
  let tokens = count(current.text)
  while (tokens > maxTokens && n) {
    n -= Math.max(1, Math.ceil(n * (tokens - maxTokens) / tokens))
    current = view(n)
    tokens = count(current.text)
  }
  check(tokens <= maxTokens, 'BUDGET', 'Budget too small for the omission header')
  return { ...current, tokens }
}

// One context per trust domain. Only the original immutable strings are cached.
export function createToolContext({ encoding = 'o200k_base', capacity = 32 } = {}) {
  const count = meter(encoding)
  check(Number.isSafeInteger(capacity) && capacity >= 1 && capacity <= 256, 'BUDGET', 'Bad cache capacity')
  const cache = new Map()
  let bytes = 0
  function compact(text, { query = '', maxTokens = 512, kind = 'auto' } = {}) {
    check(typeof text === 'string' && text.length <= MiB && text.isWellFormed() &&
      Buffer.byteLength(text) <= MiB, 'CONTEXT', 'Expected up to 1 MiB of UTF-8 text')
    check(typeof query === 'string' && query.length <= 512 && query.isWellFormed() &&
      ['auto', 'file', 'search', 'log', 'json'].includes(kind), 'REQUEST', 'Invalid query or tool kind')
    check(Number.isSafeInteger(maxTokens) && maxTokens >= 64 && maxTokens <= 65536,
      'BUDGET', 'Expected a budget of 64 to 65,536 tokens')
    const starts = lineStarts(text)
    const totalLines = starts.length
    check(totalLines <= 65536, 'LIMIT', 'Split tool output into at most 65,536 lines')
    const id = reference()
    kind = detect(text, kind)
    // js-tiktoken merges long runs quadratically. Skip hazardous baseline counts
    // and measure only bounded excerpts in that case. Never invent a token count.
    const longRun = typeof encoding !== 'function' &&
      /(?:[\p{L}\p{M}]{1025}|[^\p{L}\p{M}\p{N}\s]{1025}|\s{1025})/u.test(text)
    const originalTokens = longRun ? null : count(text)
    let result
    if (originalTokens !== null && originalTokens <= maxTokens) {
      result = { text, tokens: originalTokens, exact: true, droppedLines: 0, partialLines: 0, excerpts: [] }
    } else {
      const ranked = evidence(text, starts, kind, query)
      kind = ranked.kind
      result = {
        ...select(count, ranked.rows, kind, id, totalLines, maxTokens, longRun ? 192 : 1024),
        exact: false,
      }
    }
    const size = Buffer.byteLength(text)
    while (cache.size >= capacity || bytes + size > 4 * MiB) {
      const oldest = cache.keys().next().value
      bytes -= Buffer.byteLength(cache.get(oldest))
      cache.delete(oldest)
    }
    cache.set(id, text)
    bytes += size
    return { ...result, id, kind, totalLines, originalTokens }
  }
  function expand(id, { start = 1, end } = {}) {
    check(cache.has(id), 'STALE', 'Unknown or expired tool result')
    const text = cache.get(id)
    if (start === 1 && end === undefined) return text
    const starts = lineStarts(text)
    if (end === undefined) end = starts.length
    check(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start >= 1 && start <= end && end <= starts.length, 'RANGE', 'Invalid source line range')
    return text.slice(starts[start - 1], starts[end])
  }
  return { compact, expand, clear() { cache.clear(); bytes = 0 } }
}
