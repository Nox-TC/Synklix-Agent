// Offsets refer to the unchanged source. Newline terminators stay in expand().
export function lineStarts(text) {
  const starts = text.length ? [0] : []
  for (const match of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    const next = match.index + match[0].length
    if (next < text.length) starts.push(next)
  }
  return starts
}

const failure = /\b(?:fatal|panic|error|failed|failure|exception|traceback|assertionerror|caused by|timeout)\b/i
const hit = /^(.{1,240}?:\d+(?::\d+)?:)/
const declaration = /^\s*(?:export |async |public |static )*(?:class|function|def|fn|interface|type|const)\s+/

export function detect(text, kind) {
  const sample = text.slice(0, 4096)
  if (kind === 'json' || (kind === 'auto' && /^[\s]*[\[{]/.test(sample))) {
    try {
      JSON.parse(text)
      return 'json'
    } catch {
      // A broken JSON response is evidence too. Treat it as unstructured text.
      return 'file'
    }
  }
  if (kind !== 'auto') return kind
  if (sample.split(/\r?\n/, 8).some((line) => hit.test(line))) return 'search'
  return failure.test(sample) || /\b(?:INFO|DEBUG|WARN)\b/.test(sample) ? 'log' : 'file'
}

// JSON.parse validates syntax only. Walk lexical values so that rounding,
// escape normalization and duplicate keys never alter the evidence.
function fields(text, starts) {
  const stack = []
  const rows = []
  let index = 0
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[\[\]{}]|[^\s,:[\]{}"]+/g)) {
    const word = token[0]
    if (word === '}' || word === ']') {
      stack.pop()
      continue
    }
    const parent = stack.at(-1)
    if (parent?.key === null) {
      parent.key = JSON.parse(word).replaceAll('~', '~0').replaceAll('/', '~1')
      continue
    }
    const pointer = parent ? parent.pointer + '/' + parent.key : ''
    if (stack.length > 64 || pointer.length > 256 || rows.length >= 32768) return null
    if (parent) parent.key = typeof parent.key === 'number' ? parent.key + 1 : null
    if (word === '{' || word === '[') {
      stack.push({ pointer, key: word === '[' ? 0 : null })
      continue
    }
    while (starts[index + 1] <= token.index) index++
    rows.push({
      line: index + 1, column: token.index - starts[index] + 1,
      pointer, group: parent?.pointer, text: word,
    })
  }
  return rows.length ? rows : null
}

function records(text, starts) {
  const rows = []
  for (const [i, offset] of starts.entries()) {
    const value = text.slice(offset, starts[i + 1]).replace(/(?:\r\n?|\n)$/, '')
    if (value.trim()) rows.push({ line: i + 1, column: 1, text: value })
  }
  return rows
}

export function evidence(text, starts, kind, query) {
  let rows = kind === 'json' ? fields(text, starts) : null
  if (!rows) {
    if (kind === 'json') kind = 'file'
    rows = records(text, starts)
  }
  const phrase = query.trim().toLowerCase()
  const words = [...new Set(phrase.match(/[\p{L}\p{N}_]+/gu))].slice(0, 24)
  const groups = new Map()
  const visited = new Set()
  for (const [i, row] of rows.entries()) {
    const raw = row.text.toLowerCase()
    const path = row.pointer?.toLowerCase() ?? ''
    let weight = 0
    let anchor = phrase ? raw.indexOf(phrase) : -1
    if (phrase && (anchor >= 0 || path.includes(phrase))) weight += 100
    for (const word of words) {
      const match = raw.indexOf(word)
      if (match >= 0 || path.includes(word)) weight += 10
      if (anchor < 0 && match >= 0) anchor = match
    }
    row.anchor = Math.max(0, anchor)
    row.score = weight
    if (kind === 'log') {
      if (failure.test(row.text)) row.score += 25
      else if (/\bwarn(?:ing)?\b/i.test(row.text)) row.score += 3
      if (i === rows.length - 1) row.score += 5
    } else if (kind === 'file') {
      if (declaration.test(row.text)) row.score += 3
      if (i === 0) row.score += 2
    } else if (kind === 'search') {
      row.source = hit.exec(row.text)?.[1]
      if (row.source && declaration.test(row.text.slice(row.source.length))) row.score += 3
    } else if (row.group) {
      groups.set(row.group, Math.max(groups.get(row.group) ?? 0, weight))
    }
    if (kind !== 'json') {
      if (visited.has(raw)) row.score -= 1000
      visited.add(raw)
    }
  }
  const scores = rows.map((r) => r.score)
  for (const [i, row] of rows.entries()) {
    if (kind === 'json') row.score += (groups.get(row.group) ?? 0) * 0.8
    if (kind === 'file' || kind === 'log')
      row.score += 0.45 * Math.max(0, scores[i - 1] ?? 0, scores[i + 1] ?? 0)
  }
  rows.sort((a, b) => b.score - a.score)
  return { kind, rows }
}
