const identifiers = /[\p{L}_$][\p{L}\p{N}_$]*/gu
const noise = new Set(('the this that then with what where which when why how return returns value field name ' +
  'function method variable class code source file line number exact only answer give find show read ' +
  'from into does should for and are was has can you please using use used here missing complete ' +
  'fill placeholder replace change fix update add implement edit following original statement ' +
  'export import const let var def async public static default').split(' '))
const marker = /(?:\b(?:missing[_ -]?(?:line|code|statement)|fill[_ -]?(?:here|me)|insert[_ -]?here|todo|placeholder|hole)\b|(?:#|\/\/|\/\*)\s*(?:missing|mask(?:ed)?|insert)\b|[<[{](?:\|)?(?:mask(?:ed)?|missing|cursor|fill|hole|edit|insert)(?:\|)?[>\]}]|\?{3}|\b_{3,}\b)/i
const declaration = /^\s*(?:(?:export|default|async|pub|static|public|private|abstract)\s+)*(?:def|function\*?|class|interface|enum|type|const|let|var|fn|func|struct|trait)\s+([\w$]+)/
const words = (s) => s.match(identifiers) ?? []
const lower = (s) => s.toLowerCase()

export function inferStrategy(query) {
  if (/\b(?:complete|completion|fill|restore|missing|hole|mask|masked|placeholder|cursor|infill)\b/i.test(query))
    return 'completion'
  if (/\b(?:change|fix|edit|update|replace|implement|modify|refactor|add|remove|rename|patch|adjust)\b/i.test(query))
    return 'change'
  return 'lookup'
}

// Innermost declaration enclosing each line. Keep local variable declarations
// from hiding the function that surrounds an edit site.
function owners(file, symbols) {
  const starts = symbols.filter((s) => s.kind !== 'module')
    .sort((a, b) => a.start - b.start || b.end - a.end)
  const stack = []
  const result = []
  let next = 0
  for (let line = 1; line <= file.lines.length; line++) {
    while (stack.length && stack.at(-1).end < line) stack.pop()
    while (starts[next]?.start === line) {
      const symbol = starts[next++]
      if (!stack.length || symbol.kind !== 'variable') stack.push(symbol)
    }
    result[line] = stack.at(-1)
  }
  return result
}

export function locate(files, symbols, query, strategy, focusPath, scoreWindow) {
  const q = lower(query)
  const quoted = [...query.matchAll(/[`"']([^`"'\r\n]{1,160})[`"']/g)].slice(0, 12).map((m) => m[1])
  const terms = new Set(words(q).filter((t) => t.length > 2 && !noise.has(t)).slice(0, 64))
  const names = new Set(words(q).filter((t) => !noise.has(t) && t.length >= 2))
  if (words(q).length === 1) names.add(q.trim())
  for (const match of q.matchAll(/\b(?:function|class|method|variable|def|const|symbol)\s+([\w$]+)|\b([\w$]+)\s*\(/g))
    names.add(match[1] ?? match[2])
  for (const word of quoted) names.add(lower(word))
  const paths = [...files.keys()].filter((path) => {
    const index = q.indexOf(lower(path))
    return index >= 0 && !/[\w/.-]/.test(q[index - 1] ?? '') &&
      !/[\w/-]/.test(q[index + path.length] ?? '')
  })
  const focus = focusPath ?? (paths.length === 1 ? paths[0] : undefined)
  const line = Number(/\b(?:line\s+|L)(\d+)\b/i.exec(query)?.[1])
  const hits = []
  const counts = new Map()
  const byName = new Map()
  for (const file of files.values()) {
    const { path, lines } = file
    const local = symbols.get(path)
    const owner = owners(file, local)
    const priority = focus === path ? 4 : paths.includes(path) ? 2 : 0
    const numbered = q.indexOf(lower(path) + ':')
    const explicit = numbered < 0 ? NaN : parseInt(q.slice(numbered + path.length + 1), 10)
    const target = explicit || ((!focus || focus === path) ? line : NaN)
    const definitions = new Map()
    for (const s of local) {
      if (s.kind === 'module') continue
      const key = lower(s.name)
      if (names.has(key) || (s.qualifiedName && q.includes(lower(s.qualifiedName)) && s.qualifiedName !== s.name))
        definitions.set(s.start, s)
    }
    for (const [i, raw] of lines.entries()) {
      const n = i + 1
      const symbol = definitions.get(n) ?? owner[n]
      const name = definitions.get(n)?.name ?? declaration.exec(raw)?.[1]
      const decl = name && names.has(lower(name)) ? lower(name) : null
      const literal = quoted.some((needle) => needle.length > 1 && raw.includes(needle))
      const edit = strategy !== 'lookup' && marker.test(raw)
      const pinned = n === target
      const identifiers = words(lower(raw))
      const parts = words(lower(raw.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ')))
      const matches = [...new Set([...identifiers, ...parts].filter((w) => terms.has(w)))]
      if (!matches.length && !decl && !edit && !literal && !pinned) continue
      for (const w of matches) counts.set(w, 1 + (counts.get(w) ?? 0))
      const hit = { file, n, symbol, decl, edit, literal, pinned, priority, matches }
      hits.push(hit)
      if (decl) {
        if (!byName.has(decl)) byName.set(decl, [])
        byName.get(decl).push(hit)
      }
    }
  }
  for (const h of hits) {
    const rarity = h.matches.reduce((s, t) => s + 1 / Math.sqrt(counts.get(t)), 0)
    h.score = (h.pinned ? 200 : 0) + (h.edit ? (strategy === 'completion' ? 100 : 12) : 0) +
      (h.decl ? 30 : 0) + (h.literal ? 16 : 0) + 6 * rarity + h.priority
    if (h.symbol && names.has(lower(h.symbol.name))) h.score += 6
  }
  const compare = (a, b) => b.score - a.score
  hits.sort(compare)
  // Limit model work to a bounded lexical shortlist. A local score cannot
  // displace an explicit source coordinate or a literal completion marker.
  if (scoreWindow) {
    for (const h of hits.slice(0, 64)) {
      const start = Math.max(1, h.n - 3)
      const end = Math.min(h.file.lines.length, h.n + 5)
      const text = h.file.lines.slice(start - 1, end).join('\n').slice(0, 3072).toWellFormed()
      const score = scoreWindow(query, {
        path: h.file.path, name: h.symbol?.name ?? '', kind: h.symbol?.kind ?? 'module', text, start, end,
      })
      if (Number.isFinite(score) && score >= 0 && score <= 1) h.score += 5 * score
    }
    hits.sort(compare)
  }
  const first = hits[0]
  if (!first) return { reason: 'weak' }
  const pinned = hits.filter((h) => h.pinned)
  let marked = hits.filter((h) => h.edit)
  if (focus && marked.some((h) => h.file.path === focus)) marked = marked.filter((h) => h.file.path === focus)
  const roots = new Set(pinned)
  const literal = hits.filter((h) => h.literal)
  if (literal.length === 1) roots.add(literal[0])
  if (pinned.length > 1 && !paths.length) return { reason: 'ambiguous' }
  if ((strategy === 'completion' || (strategy === 'change' && !byName.size)) && marked.length && !pinned.length) {
    const best = marked[0]
    const tied = marked.filter((h) => h.priority === best.priority &&
      Boolean(h.symbol && names.has(lower(h.symbol.name))) === Boolean(best.symbol && names.has(lower(best.symbol.name))))
    if (tied.length > 1 && !/\b(all|each|both)\b/i.test(query)) return { reason: 'ambiguous' }
    for (const h of tied) roots.add(h)
  }
  for (const group of byName.values()) {
    const exact = group.filter((h) => h.symbol?.qualifiedName && h.symbol.qualifiedName !== h.symbol.name &&
      q.includes(lower(h.symbol.qualifiedName)))
    const scoped = group.filter((h) => h.file.path === focus || paths.includes(h.file.path))
    const chosen = exact.length ? exact : scoped.length ? scoped : group
    if (chosen.length > 1 && !roots.size && !/\b(all|each|both|compare)\b/i.test(query))
      return { reason: 'ambiguous' }
    for (const h of chosen) roots.add(h)
  }
  if (!roots.size) {
    if (!first.literal && !first.edit && first.matches.length < 2 && counts.get(first.matches[0]) > 2)
      return { reason: 'weak' }
    if (hits[1] && hits[1].file.path !== first.file.path && first.priority === hits[1].priority &&
        first.matches.join() === hits[1].matches.join() && !/\b(all|both|compare)\b/i.test(query))
      return { reason: 'ambiguous' }
    roots.add(first)
  }
  for (const path of paths) {
    const match = hits.find((h) => h.file.path === path)
    if (!match) return { reason: 'weak' }
    roots.add(match)
  }
  if (roots.size > 12) return { reason: 'broad' }
  return {
    roots: [...roots], hits,
    reason: pinned.length ? 'line' : marked.length && strategy === 'completion' ? 'marker' :
      byName.size ? 'declaration' : 'lexical',
  }
}
