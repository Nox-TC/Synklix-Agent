import { meter } from '../v6/codec.js'
import { createToolContext } from '../compress72/index.js'
import { lineStarts } from '../compress72/evidence.js'
import { check } from '../core.js'

// Rank edit markers and rare identifiers. Keep source lines intact.
function focus(lines, query) {
  const identifiers = [...new Set(query.match(/[A-Za-z_$][\w$]*/g) ?? [])].slice(0, 40)
  const targets = new Set(identifiers.filter((w) => w.length >= 2).map((w) => w.toLowerCase()))
  const request = /\b(missing|complete|fill|restore|hole|todo|placeholder|masked)\b/i.test(query)
  const definition =
    /^\s*(?:(?:async|export|default|private|static|public)\s+)*(?:def|function\*?|class|fn|func|const|let|var)\s+([\w$]+)/
  const counts = new Map(),
    rows = lines.map((s, i) => {
      const raw = s.slice(0, 2048)
      const hits = [
        ...new Set((raw.toLowerCase().match(/[a-z_$][\w$]*/g) ?? []).filter((t) => targets.has(t))),
      ]
      for (const key of hits) counts.set(key, 1 + (counts.get(key) ?? 0))
      const decl = definition.exec(raw)?.[1]?.toLowerCase()
      const marker =
        request &&
        /(?:^|\s)(?:#|\/\/|\/\*)\s*(?:missing[_ ]line|todo\b|<mask>|hole\b|fill[_ ]here)/i.test(raw)
      return { i, hits, decl, marker }
    })
  let best = 0,
    index = -1
  for (const { i, hits, decl, marker } of rows) {
    let score = marker ? 10000 : 0
    for (const word of hits) {
      let weight =
        word.includes('_') || identifiers.some((s) => s.toLowerCase() === word && /[a-z][A-Z]/.test(s))
          ? 5
          : 1
      if (word === decl) weight *= 3
      if (
        /^(the|is|it|in|by|of|to|an|and|or|for|from|as|at|that|if|on|with|return|value|line|function|statement|only|this|exact|key|which)$/.test(
          word,
        )
      )
        weight = 0.04
      score += weight * (1 + Math.log(lines.length / counts.get(word)))
    }
    if (score > best) {
      best = score
      index = i
    }
  }
  return index
}
export function createSourceView({ encoding, context = createToolContext({ encoding }) } = {}) {
  const count = meter(encoding)
  function compact(source, { query = '', maxTokens = 768, line } = {}) {
    const basic = context.compact(source, { query, kind: 'file', maxTokens })
    if (basic.exact || basic.originalTokens === null || source.length > 256 * 1024) return basic
    const offsets = lineStarts(source)
    if (offsets.length > 20000 || !offsets.length) return basic
    const lines = offsets.map((start, i) => source.slice(start, offsets[i + 1]))
    if (line !== undefined)
      check(Number.isSafeInteger(line) && line > 0 && line <= lines.length, 'RANGE', 'Unknown source line')
    const target = line === undefined ? focus(lines, query) : line - 1
    if (target < 0) return basic
    const view = (lo, hi) => {
      const header =
        '[source L' +
        (lo + 1) +
        '-' +
        hi +
        ' of ' +
        lines.length +
        ' · omitted ' +
        (lines.length - hi + lo) +
        ' lines · expand=' +
        basic.id +
        ']\n'
      const text = header + source.slice(offsets[lo], offsets[hi])
      return {
        id: basic.id,
        kind: 'code',
        text,
        tokens: count(text),
        originalTokens: basic.originalTokens,
        totalLines: lines.length,
        droppedLines: lines.length - hi + lo,
        exact: false,
        start: lo + 1,
        end: hi,
        partialLines: 0,
      }
    }
    const header = view(target, target + 1)
    if (header.tokens > maxTokens) return basic
    const bias = /^\s*(?:export |async )*(?:def |class |function )/.test(lines[target]) ? 0.15 : 0.46
    let left = 1,
      right = Math.min(lines.length, 2048),
      best = header
    while (left <= right) {
      const size = Math.floor((left + right) / 2)
      const start = Math.min(lines.length - size, Math.max(0, target - Math.floor((size - 1) * bias)))
      if ((offsets[start + size] ?? source.length) - offsets[start] > maxTokens * 16) {
        right = size - 1
        continue
      }
      const trial = view(start, start + size)
      if (trial.tokens <= maxTokens) {
        best = trial
        left = size + 1
      } else right = size - 1
    }
    return best
  }
  return { compact, expand: context.expand, clear: context.clear }
}
