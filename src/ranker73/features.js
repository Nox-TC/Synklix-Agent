import { check } from '../core.js'

const stop = new Set(
  (
    'a an the and or to for that which this from with its in as at is of on where ' +
    'what how why when into by find get show locate copy explain restore exact complete inside include ' +
    'statement line code source missing declaration definition function method helper class variable ' +
    'assignment assigned return returns value compute computes let const var def export self this ' +
    'does do defined define declared implementation used using calculate called'
  ).split(' '),
)
const words = (s) => s.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []
const lower = (s) => s.toLowerCase()
const pieces = (s) => lower(s.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).split(/[_$\s]+/)
const meaningful = (s) => s.length > 1 && !stop.has(s)
const overlap = (a, b) => {
  let n = 0
  for (const token of a) if (b.has(token)) n++
  return n
}
const ratio = (x, size) => x / Math.max(1, size)
const definition = /\b(?:function|def|class|fn|func|interface|struct)\s+([\w$]+)/
const assignment = /(?:^|[\s.,])([\w$]+)\s*=(?!=|>)/
const signature =
  /^\s*(?:(?:export|default|async|public|private|static)\s+)*(?:function|def|class|fn|func|interface|struct)\b/

export function describeQuery(query) {
  check(typeof query === 'string' && query.length <= 4096, 'INPUT', 'Expected a short query')
  const ids = words(query)
  return {
    whole: new Set(ids.map(lower)),
    terms: new Set(ids.map(lower).filter(meaningful)),
    parts: new Set(ids.flatMap(pieces).filter(meaningful)),
    code: new Set(ids.filter((s) => /_|[a-z][A-Z]/.test(s)).map(lower)),
  }
}

export function describeWindow(window) {
  const { text, name, path, kind } = window ?? {}
  check(
    typeof text === 'string' &&
      [name, path, kind].every((v) => v == null || (typeof v === 'string' && v.length <= 4096)),
    'INPUT',
    'Expected a source window',
  )
  const lines = text.slice(0, 16384).split('\n')
  const ids = lines.map((line) => new Set(words(line).map(lower)))
  const terms = new Set(ids.flatMap((line) => [...line]))
  const declared = new Set(),
    assigned = new Set(),
    header = new Set()
  for (const [i, line] of lines.entries()) {
    const symbol = definition.exec(line)?.[1]
    if (symbol) declared.add(lower(symbol))
    const target = assignment.exec(line)?.[1]
    if (target) assigned.add(lower(target))
    if (signature.test(line)) for (const word of ids[i]) header.add(word)
  }
  return {
    ids,
    terms,
    declared,
    assigned,
    header,
    parts: new Set(words(text.slice(0, 16384)).flatMap(pieces).filter(meaningful)),
    name: lower(name ?? '')
      .split('.')
      .at(-1),
    nameParts: new Set(pieces(name ?? '').filter(meaningful)),
    path: new Set(
      words(path ?? '')
        .flatMap(pieces)
        .filter(meaningful),
    ),
    kind: lower(kind ?? ''),
  }
}

export function features(q, w) {
  const n = q.terms.size
  let best = 0,
    lines = 0
  for (const row of w.ids) {
    const count = overlap(q.terms, row)
    best = Math.max(best, count)
    if (count) lines++
  }
  const exact = overlap(q.terms, w.terms)
  return [
    ratio(exact, n),
    ratio(overlap(q.parts, w.parts), q.parts.size),
    ratio(overlap(q.code, w.terms), q.code.size),
    ratio(best, n),
    Math.min(1, best / 3),
    ratio(lines, w.ids.length),
    Number(q.whole.has(w.name)),
    ratio(overlap(w.nameParts, q.parts), w.nameParts.size),
    Number(q.whole.has(w.kind)),
    ratio(overlap(q.parts, w.path), q.parts.size),
    ratio(overlap(q.terms, w.header), n),
    Number(overlap(q.whole, w.declared) > 0),
    Number(overlap(q.whole, w.assigned) > 0),
    Number((q.whole.has('assignment') || q.whole.has('assigned')) && w.assigned.size > 0),
    Number(q.whole.has('return') && w.terms.has('return')),
  ]
}

export function forward(x, model) {
  const hidden = model.hidden.map(({ weights, bias }) =>
    Math.tanh(weights.reduce((z, weight, i) => z + x[i] * weight, bias)),
  )
  const logit = model.output.reduce((z, weight, i) => z + hidden[i] * weight, model.bias)
  return { hidden, logit, score: 1 / (1 + Math.exp(-logit)) }
}
