import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { check } from '../core.js'
import { freshLines, lineMap, mergeOrderedSpans, mergeSpans, render } from '../compiler74/transport.js'
import { buildCodeGraph } from '../graph73/index.js'
import { inspect, unchanged } from '../index75/guard.js'
import { openStore } from '../index75/store.js'
import { hash } from '../repo72/cache.js'
import { createRepoMemory } from '../repo72/index.js'
import { meter } from '../v6/codec.js'

const request = (ok) => check(ok, 'REQUEST', 'Invalid workspace request')
const positive = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max
const plain = (obj) => obj && [Object.prototype, null].includes(Object.getPrototypeOf(obj))
const maxText = 1048576
const dependencies = new Map([
  ['call', 5],
  ['import', 4],
  ['extends', 3],
  ['implements', 3],
  ['reference', 1],
])
const keys = ['query', 'focusPath', 'editPath', 'maxTokens', 'hardMaxTokens', 'strategy', 'kind', 'disable']
// Preserve case and every qualifier. Aliases cover only a request for a
// declaration by its exact identifier, never calls, behavior, or edits.
const namePattern = '(`?)([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)\\1'
const definitionPatterns = [
  new RegExp('^where is ' + namePattern + ' (?:defined|declared)\\??$', 'i'),
  new RegExp(
    '^(?:find|show)(?: me)? the (?:definition|declaration) (?:of|for) ' + namePattern + '[.?]?$',
    'i',
  ),
]
const id = (value) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)

function boundedSet(map, key, value, capacity) {
  map.delete(key)
  map.set(key, value)
  if (map.size > capacity) map.delete(map.keys().next().value)
}

export function createWorkspace({
  repository,
  project = 'default',
  persistGraph = false,
  encoding,
  hardMaxTokens = 32768,
} = {}) {
  request(
    typeof project === 'string' &&
      project.trim() &&
      project.isWellFormed() &&
      project.length <= 4096 &&
      typeof persistGraph === 'boolean' &&
      positive(hardMaxTokens, 131072),
  )
  let repo = createRepoMemory(repository)
  const root = resolve(repository.root),
    exclude = new Set(repository.exclude)
  let store = persistGraph ? openStore(repository, project) : null
  let current
  const selectionCache = new Map(),
    declarations = new Map(),
    lineTables = new Map()
  const cacheOwners = new WeakMap(),
    lanes = new Set()
  let selectorIds = 0
  let graphIndex
  const counts = {
    refreshes: 0,
    fastHits: 0,
    scans: 0,
    graphBuilds: 0,
    graphCacheHits: 0,
    graphWrites: 0,
    exactHits: 0,
    semanticHits: 0,
    selections: 0,
    deltaTokensSaved: 0,
    prefetchPlanned: 0,
    prefetchUsed: 0,
  }
  // Loading the tokenizer is expensive on a cold process. Index-only callers
  // do not need it. Guard code and paths before invoking the built-in meter.
  let tokenize
  function count(text) {
    if (
      Buffer.byteLength(text) > maxText ||
      (typeof encoding !== 'function' &&
        /(?:[\p{L}\p{M}\p{N}]{1025}|[^\p{L}\p{M}\p{N}\s]{1025}|\s{1025})/u.test(text))
    )
      return Infinity
    tokenize ??= meter(encoding)
    return tokenize(text)
  }
  const stats = () => ({ ...counts })
  const open = () => check(repo, 'CLOSED', 'Workspace closed')
  function reset() {
    selectionCache.clear()
    declarations.clear()
    lineTables.clear()
    graphIndex = undefined
  }
  function acquire(force = false) {
    open()
    request(typeof force === 'boolean')
    counts.refreshes++
    if (!force && unchanged(current?.guard)) {
      counts.fastHits++
      Object.assign(counts, {
        sourceReads: 0,
        sourceBytes: 0,
        added: 0,
        removed: 0,
        changed: 0,
        reused: current.files.length,
        scanRoute: 'metadata',
      })
      return current
    }

    const prior = current
    // A failed safe scan cannot authorize later reads from the old snapshot.
    current = undefined
    const guard = inspect(root, exclude)
    counts.scans++
    const { files, stats: scanStats } = repo.snapshot({ force })
    const revision = hash(JSON.stringify(files.map((file) => [file.path, file.digest])))
    check(!guard || unchanged(guard), 'STALE', 'Repository changed while reading source')
    Object.assign(counts, scanStats, { revision, scanRoute: 'repository' })
    if (prior?.revision === revision && !force) current = { ...prior, guard }
    else {
      reset()
      current = { files, byPath: new Map(files.map((file) => [file.path, file])), revision, guard, force }
    }
    return current
  }
  function parsed(snapshot) {
    const start = performance.now()
    let graph = snapshot.graph,
      route = 'memory'
    if (!graph) {
      graph = !snapshot.force && store?.load(snapshot.files, snapshot.revision)
      if (graph) {
        counts.graphCacheHits++
        route = 'disk'
      } else {
        graph = buildCodeGraph(snapshot.files)
        counts.graphBuilds++
        route = 'built'
      }
      if (snapshot.guard && !unchanged(snapshot.guard)) {
        current = undefined
        reset()
        check(false, 'STALE', 'Repository changed while preparing the graph')
      }
      if (
        store &&
        route === 'built' &&
        !graph.diagnostics.length &&
        store.save(graph, snapshot.files, snapshot.revision)
      )
        counts.graphWrites++
      snapshot.graph = graph
    }
    Object.assign(counts, { graphRoute: route, graphMs: performance.now() - start })
    return graph
  }
  function snapshot({ force = false, graph = true } = {}) {
    request(typeof graph === 'boolean')
    const start = performance.now(),
      source = acquire(force)
    const value = graph ? structuredClone(parsed(source)) : undefined
    if (!graph) Object.assign(counts, { graphRoute: 'deferred', graphMs: 0 })
    counts.elapsedMs = performance.now() - start
    return {
      revision: source.revision,
      files: source.files.map((file) => ({ ...file })),
      graph: value,
      stats: stats(),
    }
  }

  function table(source, path, prefetch = false) {
    const previous = lineTables.get(path)
    if (previous) {
      if (!prefetch && previous.prefetched) {
        counts.prefetchUsed++
        previous.prefetched = false
      }
      return previous.table
    }
    const file = source.byPath.get(path)
    request(file)
    const value = lineMap([file]).get(path)
    if (file.text.length <= 262144) {
      if (prefetch) counts.prefetchPlanned++
      boundedSet(lineTables, path, { table: value, prefetched: prefetch }, 32)
    }
    return value
  }
  function tables(source, spans) {
    const map = new Map()
    for (const { path } of spans) if (!map.has(path)) map.set(path, table(source, path))
    return map
  }
  function spanMap(source, spans) {
    request(
      Array.isArray(spans) &&
        spans.length <= 8192 &&
        spans.every((span) => plain(span) && source.byPath.has(span.path)),
    )
    const map = tables(source, spans)
    request(
      spans.every(
        ({ path, start, end }) => positive(start, end) && positive(end, map.get(path).starts.length),
      ),
    )
    return map
  }
  function verifiedSpans(source, view) {
    const spans = view.spans ?? []
    const map = spanMap(source, spans)
    if (!spans.length) return []
    const exact = render(map, spans)
    if (view.text === exact) return mergeOrderedSpans(spans)
    const withCounts = spans
      .map(({ path, start, end }) => {
        const { text, starts } = map.get(path)
        return (
          '[' +
          path +
          ' L' +
          start +
          '-' +
          end +
          ' of ' +
          starts.length +
          ']\n' +
          text.slice(starts[start - 1], starts[end])
        )
      })
      .join('\n')
    if (view.text === withCounts) return mergeOrderedSpans(spans)
    if (
      view.mode === 'full' &&
      spans.every(({ path, start, end }) => start === 1 && end === map.get(path).starts.length)
    ) {
      const full = spans
        .map(({ path }) => source.byPath.get(path))
        .map(({ path, text }) => '[' + path + ']\n' + text)
        .join('\n')
      if (view.text === full) return mergeOrderedSpans(spans)
    }
    return []
  }
  function declaration(graph, query, path) {
    const match = definitionPatterns.map((test) => test.exec(query.trim())).find(Boolean)
    if (!match) return undefined
    const name = match[2],
      key = JSON.stringify([path, name])
    if (!declarations.has(key)) {
      let candidate
      for (const symbol of graph.symbols) {
        if (
          symbol.kind === 'module' ||
          (path !== undefined && symbol.path !== path) ||
          (symbol.name !== name && symbol.qualifiedName !== name)
        )
          continue
        if (candidate) {
          candidate = undefined
          break
        }
        candidate = symbol
      }
      boundedSet(declarations, key, candidate, 128)
    }
    return declarations.get(key)
  }
  function predict(source, graph, spans) {
    const seen = new Set(spans.map((span) => span.path))
    if (!seen.size || seen.size > 24) return []
    if (!graphIndex) {
      const nodes = new Map(graph.symbols.map((symbol) => [symbol.id, symbol.path]))
      graphIndex = new Map()
      for (const { from, to, kind } of graph.edges) {
        const weight = dependencies.get(kind)
        if (!weight) continue
        const a = nodes.get(from),
          b = nodes.get(to)
        if (!a || !b || a === b) continue
        for (const [path, neighbor, score] of [
          [a, b, weight * 2],
          [b, a, weight],
        ]) {
          if (!graphIndex.has(path)) graphIndex.set(path, new Map())
          const adjacent = graphIndex.get(path)
          adjacent.set(neighbor, Math.max(adjacent.get(neighbor) ?? 0, score))
        }
      }
    }
    const scores = new Map()
    for (const path of seen) {
      for (const [neighbor, score] of graphIndex.get(path) ?? []) {
        if (!seen.has(neighbor) && source.byPath.get(neighbor)?.text.length <= 262144)
          scores.set(neighbor, (scores.get(neighbor) ?? 0) + score)
      }
    }
    const ordered = [...scores].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    const paths = ordered.slice(0, 3).map(([path]) => path)
    for (const path of paths) table(source, path, true)
    return paths
  }

  function agent() {
    open()
    check(lanes.size < 64, 'LIMIT', 'Too many workspace clients')
    const deliveries = new Map()
    let closed = false
    const ready = () => check(!closed && repo, 'CLOSED', 'Workspace client closed')
    const issue = (source, view, spans) => {
      const deliveryId = randomUUID()
      boundedSet(deliveries, deliveryId, { revision: source.revision, spans, acknowledged: false }, 24)
      return { ...view, deliveryId, sourceReads: counts.sourceReads }
    }
    const prior = (base) => {
      if (base === undefined) return
      request(id(base))
      const delivery = deliveries.get(base)
      check(delivery, 'STALE', 'Unknown workspace delivery')
      return delivery
    }
    const limit = (options) => {
      const cap = options.hardMaxTokens ?? options.maxTokens ?? hardMaxTokens
      request(
        positive(cap, hardMaxTokens) &&
          (options.maxTokens === undefined || positive(options.maxTokens, hardMaxTokens)),
      )
      return cap
    }
    function select(options, selector, { cache = true, prefetch = false } = {}) {
      ready()
      request(
        plain(options) &&
          typeof selector === 'function' &&
          typeof cache === 'boolean' &&
          typeof prefetch === 'boolean' &&
          Object.keys(options).every((key) => key === 'base' || keys.includes(key)),
      )
      request(
        typeof options.query === 'string' &&
          options.query.trim() &&
          options.query.length <= 4096 &&
          options.query.isWellFormed(),
      )
      for (const key of ['focusPath', 'editPath', 'strategy', 'kind']) {
        const value = options[key]
        request(
          value === undefined || (typeof value === 'string' && value.length <= 1024 && value.isWellFormed()),
        )
      }
      request(
        options.disable === undefined ||
          (Array.isArray(options.disable) &&
            options.disable.length <= 24 &&
            [...options.disable].every((item) => typeof item === 'string' && /^[\w-]{1,32}$/.test(item))),
      )
      const cap = limit(options),
        base = prior(options.base),
        source = acquire(),
        graph = parsed(source)
      request(
        [options.focusPath, options.editPath].every((path) => path === undefined || source.byPath.has(path)),
      )
      const selectorOptions = Object.fromEntries(
        keys.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]),
      )
      selectorOptions.hardMaxTokens = cap
      if (!cacheOwners.has(selector)) cacheOwners.set(selector, ++selectorIds)
      const { query, ...settings } = selectorOptions
      const prefix = JSON.stringify([cacheOwners.get(selector), settings])
      const exactKey = prefix + ' exact ' + query
      const symbol =
        cache &&
        !options.editPath &&
        !graph.diagnostics.length &&
        declaration(graph, query, options.focusPath)
      const aliasKey = symbol && prefix + ' definition ' + symbol.id
      const exact = cache ? selectionCache.get(exactKey) : undefined
      const shared = exact ?? (aliasKey && selectionCache.get(aliasKey))
      let view, spans
      if (shared) {
        if (exact) counts.exactHits++
        else counts.semanticHits++
        // The selector may attach an ID for review, valid only for the
        // original selection. Delivery IDs always belong to this client.
        view = structuredClone(shared.view)
        delete view.id
        spans = shared.spans
      } else {
        counts.selections++
        view = selector(
          source.files.map((file) => ({ ...file })),
          structuredClone(graph),
          structuredClone(selectorOptions),
        )
        ready()
        request(plain(view) && typeof view.text === 'string' && view.text.isWellFormed())
        const tokens = count(view.text)
        if (tokens > cap)
          return issue(
            source,
            {
              status: 'escalate',
              mode: 'escalate',
              reason: 'hard-cap',
              text: '',
              tokens: 0,
              spans: [],
              complete: false,
              transport: base?.revision === source.revision || !base ? 'text' : 'replace',
              cacheHit: false,
            },
            [],
          )
        view = { ...view, tokens }
        spans = verifiedSpans(source, view)
        // Publish only the spans reconstructed from source, never the selector's claim.
        view = { ...view, spans: structuredClone(spans) }
        if (cache && spans.length && view.status !== 'escalate' && view.mode !== 'escalate') {
          const value = { view: structuredClone(view), spans }
          boundedSet(selectionCache, exactKey, value, 64)
          if (
            aliasKey &&
            spans.some(
              ({ path, start, end }) => path === symbol.path && start <= symbol.start && end >= symbol.end,
            )
          )
            boundedSet(selectionCache, aliasKey, value, 64)
        }
      }
      let transport = base && base.revision !== source.revision ? 'replace' : 'text'
      let delivered = spans
      if (base?.acknowledged && transport === 'text' && spans.length) {
        const delta = freshLines(tables(source, spans), spans, base.spans, count, cap)
        if (delta.complete && delta.tokens < view.tokens) {
          counts.deltaTokensSaved += view.tokens - delta.tokens
          transport = 'append'
          view = { ...view, ...delta }
          delivered = mergeSpans([...base.spans, ...delta.spans])
        }
      }
      const prepared = prefetch ? predict(source, graph, spans) : []
      return issue(source, { ...view, cacheHit: Boolean(shared), transport, prefetched: prepared }, delivered)
    }

    function follow(options) {
      ready()
      request(
        plain(options) &&
          Object.keys(options).every((key) =>
            ['path', 'start', 'end', 'base', 'all', 'maxTokens', 'hardMaxTokens'].includes(key),
          ),
      )
      const { path, start, end, all = false } = options
      request(
        typeof all === 'boolean' &&
          (all
            ? [path, start, end].every((value) => value === undefined)
            : typeof path === 'string' &&
              path.length <= 1024 &&
              positive(start, end) &&
              positive(end, 65536)),
      )
      const cap = limit(options),
        base = prior(options.base),
        source = acquire()
      if (!source.graph) Object.assign(counts, { graphRoute: 'deferred', graphMs: 0 })
      check(
        !base || base.revision === source.revision,
        'STALE',
        'Refresh the workspace selection after an edit',
      )
      const paths = all ? [...source.byPath.keys()] : [path]
      const map = new Map(paths.map((name) => [name, table(source, name)]))
      request(all || end <= map.get(path).starts.length)
      const desired = all
        ? paths.map((name) => ({ path: name, start: 1, end: map.get(name).starts.length }))
        : [{ path, start, end }]
      const covered = base?.acknowledged ? base.spans : []
      const delta = freshLines(map, desired, covered, count, cap)
      const blocked = !delta.complete && !delta.spans.length
      return issue(
        source,
        {
          ...delta,
          status: blocked ? 'escalate' : 'compiled',
          reason: blocked ? 'line-over-budget' : 'expanded',
          transport: base?.acknowledged ? 'append' : 'text',
        },
        mergeSpans([...covered, ...delta.spans]),
      )
    }

    const close = () => {
      closed = true
      deliveries.clear()
      lanes.delete(close)
    }
    lanes.add(close)
    return {
      select,
      follow,
      read: (options) => follow(options),
      acknowledge(deliveryId) {
        ready()
        const delivery = prior(deliveryId)
        request(delivery)
        delivery.acknowledged = true
        return { status: 'acknowledged', deliveryId }
      },
      close,
    }
  }
  return {
    snapshot,
    agent,
    stats,
    close() {
      for (const close of lanes) close()
      reset()
      store = repo = current = undefined
    },
  }
}
