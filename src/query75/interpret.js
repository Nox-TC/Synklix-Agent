import { check } from '../core.js'

const noise = new Set(('the a an with from into over this that these those about how where why what which who when ' +
  'is are was were be been being have has will would should can could do did does it its i we you me ' +
  'to by on of for there some any our my at or and then so if as in here please kindly hey just really ' +
  'help need want tell find show give explain exactly actually trying understand know function methods method ' +
  'class classes variable code defined definition declaration define called named symbol module file source ' +
  'implementation statement line names name used uses using use read before after next already return returns ' +
  'call calls caller callers callee trace dependency dependencies across through result value change fix update').split(' '))
const rawWords = (s) => s.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []
const lower = (s) => s.toLowerCase()
export const pieces = (s) => s.replace(/([a-z\d])([A-Z])/g, '$1 $2')
  .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const stem = (word) => word.length <= 4 ? word : word.replace(/ies$/, 'y').replace(/(?<!s)s$/, '')
const shaped = (word) => /[a-z][A-Z]|[_$]|[a-z]\d|^[A-Z]{2}/.test(word)

// Only a single transposition, substitution or insertion/deletion is allowed.
function near(a, b) {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false
  if (b.length > a.length) return near(b, a)
  let i = 0
  while (a[i] === b[i]) i++
  if (a.length !== b.length) return a.slice(i + 1) === b.slice(i)
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
}

function intent(q) {
  if (/\b(?:infill|completion|masked|placeholder|fill in|restore|missing (?:line|statement|code)|complete (?:the |this )?(?:function|code|method|statement|line))\b|<\|?(?:mask|hole|cursor)/i.test(q))
    return 'completion'
  if (/(?:^|[.!?]\s+|\b(?:please|to|can you|could you|should we)\s+)(?:fix|change|edit|update|replace|implement|modify|refactor|add|remove|rename|patch|adjust)\b/i.test(q))
    return 'change'
  if (/\b(?:calls?|callers?|callees?|invokes?|invocation|trace|dependencies|dependency|depends on|called (?:by|from)|upstream|downstream|across|chain|flows?|propagat\w*|delegat\w*|imports?|imported|references?|consumers?|uses|used by|wired|connect\w*)\b/i.test(q))
    return 'dependency'
  return 'lookup'
}

export function interpretQuery(query, graph, options = {}) {
  check(typeof query === 'string' && query.isWellFormed() && query.length <= 4096 &&
    options && typeof options === 'object' && Array.isArray(graph?.symbols) && graph.symbols.length <= 50000,
    'REQUEST', 'Expected a source graph and a bounded query')
  const q = query.trim().replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/::/g, '.')
  const literals = [...q.matchAll(/([`"'])([^\r\n`"']{1,160})\1/g)].slice(0, 12).map((m) => m[2])
  const explicit = new Set(literals.map((s) => lower(s.replace(/\(.*$/, ''))))
  for (const m of q.matchAll(/\b(?:function|method|class|const|def|symbol|variable|named|called)\s+([\w$]+)|([\w$]+)\s*\(/gi))
    explicit.add(lower(m[1] ?? m[2]))
  for (const m of q.matchAll(/(?:^|\b(?:is|are|was)\s+)([\w$]+)\s+(?:defined|declared|implemented)\b/gi))
    explicit.add(lower(m[1]))
  const paths = new Set(), symbols = []
  for (const s of graph.symbols) {
    check(typeof s?.id === 'string' && typeof s.path === 'string' && typeof s.name === 'string' &&
      typeof s.kind === 'string', 'GRAPH', 'Invalid symbol')
    paths.add(s.path)
    if (s.kind !== 'module') symbols.push(s)
  }
  check(options.focusPath === undefined || paths.has(options.focusPath), 'REQUEST', 'Unknown focus path')
  const mentions = new Set()
  let focusLine
  const body = q.replace(/(?:\.\/)?[\w$./-]+\.(?:[cm]?[jt]sx?|pyi?)(?::(\d+))?\b/gi, (token, n) => {
    const part = token.replace(/^\.\//, '').replace(/:\d+$/, '')
    const files = paths.has(part) ? [part] : [...paths].filter((p) => p.endsWith('/' + part))
    if (files.length === 1) {
      mentions.add(files[0])
      if (n) focusLine = Number(n)
    }
    return ' '
  })
  let focusPath = options.focusPath ?? (mentions.size === 1 ? [...mentions][0] : undefined)
  if (!focusPath && paths.size === 1) focusPath = [...paths][0]
  focusLine ??= Number(/\b(?:line\s+|L)(\d+)\b/i.exec(body)?.[1]) || undefined
  const words = rawWords(body), raw = new Map(), phrases = new Set()
  for (const [i, word] of words.entries()) if (!raw.has(lower(word))) raw.set(lower(word), { word, i })
  const qualified = new Set((body.match(/[\w$]+(?:\.[\w$]+)+/g) ?? []).map(lower))
  const terms = pieces(body).map(stem)
  for (let i = 0; i < terms.length; i++) {
    for (let k = 2; k <= 6 && i + k <= terms.length; k++) phrases.add(terms.slice(i, i + k).join(' '))
  }
  const keywords = [...new Set(terms.filter((w) => w.length > 2 && !noise.has(w)))].slice(0, 32)
  const nearWords = words.filter((s) => s.length >= 6 && s.length <= 100 &&
    (shaped(s) || explicit.has(lower(s)))).slice(0, 6).map(lower)
  const hits = []
  for (const s of symbols) {
    const key = lower(s.name), full = lower(s.qualifiedName ?? s.name)
    const word = raw.get(key), parts = pieces(s.name).map(stem)
    let score = 0, match
    if (focusLine && s.path === focusPath && s.start <= focusLine && focusLine <= s.end) {
      score = 160 + 8 / (1 + s.end - s.start)
      match = 'coordinate'
    } else if (qualified.has(full)) { score = 130; match = 'qualified' }
    else if (explicit.has(key)) { score = 120; match = 'literal' }
    else if (word && (words.length === 1 || shaped(word.word) || (!noise.has(key) && key.length >= 3))) {
      score = shaped(word.word) || words.length === 1 ? 110 : 85
      if (word.word === s.name) score += 1
      match = 'identifier'
    } else if (parts.length >= 2 && phrases.has(parts.join(' '))) {
      score = 96
      match = 'phrase'
    } else if (key.length >= 6 && nearWords.some((w) => near(w, key))) {
      score = 74
      match = 'spelling'
    } else if (parts.length >= 2 && parts.every((w) => keywords.includes(w))) {
      score = 68
      match = 'terms'
    }
    if (!score) continue
    if (focusPath === s.path) score += 9
    if (s.qualifiedName !== s.name && full.split('.').slice(0, -1).some((w) => raw.has(w))) score += 5
    hits.push({ s, score, match, order: word?.i ?? 9999 })
  }
  hits.sort((a, b) => b.score - a.score || a.order - b.order)
  const best = hits[0]
  const ambiguous = !!best && hits.slice(1).some((h) => h.score === best.score &&
    (lower(h.s.name) === lower(best.s.name) || ['spelling', 'terms', 'coordinate'].includes(best.match)))
  let kind = intent(body)
  const selected = []
  if (best && !ambiguous) {
    selected.push(best.s)
    if (best.match !== 'coordinate') {
      for (const hit of hits.slice(1, 24)) {
        if (selected.length >= 6 || hit.score < Math.max(85, best.score - (kind === 'dependency' ? 45 : 24))) break
        // A prose word matching an incidental constant must not turn a
        // strongly anchored lookup into a cross-file request.
        if (hit.match === 'identifier' && !shaped(hit.s.name) &&
          kind !== 'dependency' && !/\b(?:compare|both|versus)\b/i.test(body)) continue
        if (hit.match === 'identifier' && raw.get(lower(hit.s.name))?.word !== hit.s.name) continue
        if (selected.some((s) => s.name === hit.s.name)) continue
        if (hits.some((h) => h !== hit && h.s.name === hit.s.name && h.score >= hit.score)) continue
        if (selected.some((s) => s.parent === hit.s.id)) continue
        selected.push(hit.s)
      }
    }
    focusPath ??= best.s.path
    if (kind === 'lookup' && new Set(selected.map((s) => s.path)).size > 1) kind = 'dependency'
  }
  const focusId = selected[0]?.id
  const labels = selected.map((s) => s.qualifiedName ?? s.name)
  const hint = [
    ...labels,
    ...(focusLine ? ['line ' + focusLine] : []),
    ...literals.filter((lit) => !labels.includes(lit)).map((lit) => '`' + lit + '`'),
    ...(kind === 'dependency' ? ['trace calls'] : kind === 'completion' ? ['fill placeholder'] : []),
    ...keywords,
  ].join(' ')
  const refined = (!focusId || ambiguous ? q : hint).slice(0, 4096).toWellFormed()
  const direction = /\b(?:who|what|which)\b.{0,50}\b(?:calls|invokes|uses|imports|references)\b|\b(?:callers?|used by|upstream|consumers?|called by|usages?)\b/i.test(body)
    ? 'callers' : /\b(?:callee|calls?|invokes?|downstream|depends on|delegates?)\b/i.test(body) ? 'callees' : 'both'
  return {
    query, refined, kind, direction, ambiguous, focusId, focusPath, focusLine, literals, keywords,
    seeds: selected.map((s) => s.id), match: focusId ? best.match : undefined,
    confidence: focusId ? Math.min(1, best.score / 120) : 0,
  }
}
