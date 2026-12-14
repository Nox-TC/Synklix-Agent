import { check } from '../core.js'
import { sha256 } from '../store/sync.js'
import { meter } from '../v6/codec.js'

const MiB = 1024 * 1024
const valid = (ok) => check(ok, 'DELTA', 'Invalid snapshot or edit frame')
const natural = (n) => Number.isSafeInteger(n) && n >= 0
function fingerprint(text) {
  valid(
    typeof text === 'string' && text.length <= MiB && text.isWellFormed() && Buffer.byteLength(text) <= MiB,
  )
  return sha256(text)
}
const baseOf = (previous) => (previous === undefined ? null : fingerprint(previous))
const boundary = (s, i) => !(s.charCodeAt(i) >= 0xdc00 && s.charCodeAt(i) <= 0xdfff)

// Anchor on lines occurring once in each snapshot. A longest increasing
// subsequence keeps anchors ordered through insertion, deletion and moves.
// Ambiguous repeated lines remain inside gaps, where the edge trim is exact.
function uniqueLines(text) {
  const lines = new Map()
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g)) {
    const line = match[0]
    lines.set(line, lines.has(line) ? -1 : match.index)
    if (lines.size > 65536) return new Map()
  }
  return lines
}
function anchors(before, after) {
  const a = uniqueLines(before),
    b = uniqueLines(after),
    tails = []
  for (const [line, i] of a) {
    const j = b.get(line)
    if (i < 0 || j === undefined || j < 0) continue
    let l = 0,
      r = tails.length
    while (l < r) {
      const m = (l + r) >>> 1
      if (tails[m].j < j) l = m + 1
      else r = m
    }
    tails[l] = { i, j, len: line.length, prev: tails[l - 1] }
  }
  const chain = []
  for (let p = tails.at(-1); p; p = p.prev) chain.push(p)
  return chain.reverse()
}

function edits(before, after, chain) {
  let a = 0,
    b = 0,
    cursor = 0
  const ops = []
  for (const { i, j, len } of [...chain, { i: before.length, j: after.length, len: 0 }]) {
    let endA = i,
      endB = j
    while (a < endA && b < endB && before[a] === after[b]) {
      a++
      b++
    }
    if (!boundary(before, a)) {
      a--
      b--
    }
    while (a < endA && b < endB && before[endA - 1] === after[endB - 1]) {
      endA--
      endB--
    }
    if (!boundary(before, endA)) {
      endA++
      endB++
    }
    if (a !== endA || b !== endB) {
      ops.push([a - cursor, endA - a, after.slice(b, endB)])
      if (ops.length > 4096) return null
      cursor = endA
    }
    a = i + len
    b = j + len
  }
  return ops
}

export function applyDelta(previous, packetText) {
  valid(typeof packetText === 'string' && packetText.length <= 6 * MiB + 256)
  let frame
  try {
    frame = JSON.parse(packetText)
  } catch {
    valid(false)
  }
  valid(Array.isArray(frame) && frame.length === 4)
  const [kind, base, target, body] = frame
  valid(kind === 'F73' || kind === 'D73')
  check(base === baseOf(previous), 'STALE', 'Snapshot base changed')
  let result
  if (kind === 'F73') result = body
  else {
    valid(typeof previous === 'string' && Array.isArray(body) && body.length <= 4096)
    const parts = []
    let cursor = 0,
      size = 0
    for (const row of body) {
      valid(Array.isArray(row) && row.length === 3)
      const [skip, remove, insert] = row
      valid(
        natural(skip) &&
          natural(remove) &&
          typeof insert === 'string' &&
          insert.isWellFormed() &&
          (remove > 0 || insert.length > 0),
      )
      const start = cursor + skip,
        end = start + remove
      size += skip + insert.length
      valid(end <= previous.length && boundary(previous, start) && boundary(previous, end) && size <= MiB)
      parts.push(previous.slice(cursor, start), insert)
      cursor = end
    }
    valid(size + previous.length - cursor <= MiB)
    parts.push(previous.slice(cursor))
    result = parts.join('')
  }
  check(fingerprint(result) === target, 'DIGEST', 'Snapshot target mismatch')
  return result
}

export function packDelta(previous, text, { encoding, maxTokens = Infinity } = {}) {
  const base = baseOf(previous),
    target = fingerprint(text),
    count = meter(encoding)
  const full = JSON.stringify(['F73', base, target, text])
  // js-tiktoken can spend quadratic time on a single unbroken BPE run.
  // Never substitute an estimate for a measured size.
  const safe = (s) =>
    typeof encoding === 'function' || !/(?:[\p{L}\p{M}]{4097}|[^\p{L}\p{M}\p{N}\s]{4097}|\s{4097})/u.test(s)
  check(safe(full), 'LIMIT', 'Split long tokenizer runs or supply a bounded meter')
  const fullTokens = count(full)
  let best = { text: full, mode: 'full', tokens: fullTokens, edits: 0 }
  if (previous !== undefined) {
    const single = edits(previous, text, [])
    const candidates = [single]
    if (single.length && /[\r\n]/.test(previous) && /[\r\n]/.test(text)) {
      const split = edits(previous, text, anchors(previous, text))
      if (split?.length > 1) candidates.push(split)
    }
    for (const ops of candidates) {
      const packet = JSON.stringify(['D73', base, target, ops])
      if (packet.length > 6 * MiB + 256 || !safe(packet)) continue
      const tokens = count(packet)
      if (tokens < best.tokens) best = { text: packet, mode: 'delta', tokens, edits: ops.length }
    }
  }
  check(
    (maxTokens === Infinity || natural(maxTokens)) && best.tokens <= maxTokens,
    'BUDGET',
    'Snapshot exceeds token budget',
  )
  check(applyDelta(previous, best.text) === text, 'PARITY', 'Delta failed round trip')
  return { ...best, fullTokens, base, target }
}
