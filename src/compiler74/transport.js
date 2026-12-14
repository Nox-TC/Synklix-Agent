import { check } from '../core.js'
import { meter } from '../v6/codec.js'
import { packDelta } from '../memory73/index.js'
import { createHash } from 'node:crypto'
import { lineStarts } from '../compress72/evidence.js'

const valid = (x) => check(x, 'CONTEXT', 'Invalid source transfer or price policy')
const size = (x) => Number.isSafeInteger(x) && x >= 0
const hash = (s) => createHash('sha256').update(s).digest('hex')

// Count only an exactly identical, host-acknowledged prefix. A cheap
// cache hit may make resending that prefix preferable to delta framing.
export function planTransfer(
  previous,
  text,
  { encoding = 'o200k_base', rates = { input: 1 }, cachedPrefix = '', minCache = 0, maxTokens = 131072 } = {},
) {
  const count = meter(encoding)
  const { input, hit = input } = rates
  valid(
    typeof text === 'string' &&
      text.isWellFormed() &&
      typeof cachedPrefix === 'string' &&
      size(minCache) &&
      size(maxTokens),
  )
  valid(Number.isFinite(input) && Number.isFinite(hit) && input >= hit && hit >= 0)
  valid(previous === undefined || (typeof previous === 'string' && previous.isWellFormed()))
  for (const s of [previous, text, cachedPrefix])
    if (s !== undefined) {
      valid(Buffer.byteLength(s) <= 1048576)
      check(
        typeof encoding === 'function' ||
          !/(?:[\p{L}\p{M}]{1025}|[^\p{L}\p{M}\p{N}\s]{1025}|\s{1025})/u.test(s),
        'LIMIT',
        'Split unusually long input runs',
      )
    }
  const tokens = count(text)
  const prefix = cachedPrefix && text.startsWith(cachedPrefix) ? Math.min(tokens, count(cachedPrefix)) : 0
  const cached = prefix >= minCache ? prefix : 0
  const cost = (n, c = 0) => ((n - c) * input + c * hit) / 1e6
  const raw = { text, transport: 'text', tokens, estimatedCached: cached, estimatedUSD: cost(tokens, cached) }
  let chosen = raw
  if (previous !== undefined) {
    const packet = packDelta(previous, text, { encoding })
    if (
      packet.mode === 'delta' &&
      packet.tokens <= maxTokens &&
      (tokens > maxTokens || cost(packet.tokens) < raw.estimatedUSD)
    ) {
      chosen = {
        text: packet.text,
        transport: 'delta',
        tokens: packet.tokens,
        estimatedCached: 0,
        estimatedUSD: cost(packet.tokens),
      }
    }
  }
  check(chosen.tokens <= maxTokens, 'BUDGET', 'Source exceeds hard budget')
  return { ...chosen, snapshotTokens: tokens, digest: hash(text) }
}
export function lineMap(files) {
  const data = new Map()
  for (const { text, path } of files) {
    const starts = lineStarts(text)
    if (!starts.length) starts.push(0)
    data.set(path, { starts, text })
  }
  return data
}
// Merge overlaps without changing the order the caller used for its text.
export function mergeOrderedSpans(spans) {
  const byPath = new Map()
  for (const span of spans) {
    if (!byPath.has(span.path)) byPath.set(span.path, [])
    byPath.get(span.path).push(span)
  }
  const result = []
  for (const list of byPath.values()) {
    for (const span of list.slice().sort((a, b) => a.start - b.start || a.end - b.end)) {
      const prev = result.at(-1)
      if (prev && prev.path === span.path && span.start <= prev.end + 1)
        prev.end = Math.max(prev.end, span.end)
      else result.push({ ...span })
    }
  }
  return result
}
export function mergeSpans(spans) {
  const result = []
  for (const s of spans
    .slice()
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start))) {
    const prev = result.at(-1)
    if (prev && prev.path === s.path && s.start <= prev.end + 1) prev.end = Math.max(prev.end, s.end)
    else result.push({ ...s })
  }
  return result
}
function gaps(desired, covered) {
  const out = []
  for (const { path, start, end } of mergeSpans(desired)) {
    let cursor = start
    for (const s of covered) {
      if (s.path !== path || s.end < cursor || s.start > end) continue
      if (s.start > cursor) out.push({ path, start: cursor, end: s.start - 1 })
      cursor = s.end + 1
    }
    if (cursor <= end) out.push({ path, start: cursor, end })
  }
  return out
}
export function render(map, spans) {
  return spans
    .map(({ path, start, end }) => {
      const f = map.get(path)
      valid(f && size(start) && start >= 1 && size(end) && end >= start && end <= f.starts.length)
      return '[' + path + ' L' + start + '-' + end + ']\n' + f.text.slice(f.starts[start - 1], f.starts[end])
    })
    .join('\n')
}
// Each reply is independently bounded. Never mark omitted source as delivered.
export function freshLines(map, desired, covered, count, limit) {
  const missing = gaps(desired, covered)
  const emitted = []
  let text = '',
    tokens = 0
  for (const s of missing) {
    const combine = (end) => (text ? text + '\n' : '') + render(map, [{ ...s, end }])
    let lo = s.start,
      hi = s.end,
      best = null
    while (lo <= hi) {
      const end = Math.floor((lo + hi) / 2)
      const candidate = combine(end)
      const n = count(candidate)
      if (n <= limit) {
        best = { end, text: candidate, tokens: n }
        lo = end + 1
      } else hi = end - 1
    }
    if (!best) break
    emitted.push({ ...s, end: best.end })
    text = best.text
    tokens = best.tokens
    if (best.end < s.end) break
  }
  return {
    text,
    tokens,
    spans: emitted,
    complete: emitted.length === missing.length && emitted.every((s, i) => s.end === missing[i].end),
  }
}
