import { createHash, randomUUID } from 'node:crypto'
import { check } from '../core.js'
import { meter } from '../v6/codec.js'
import { createFastIndex } from '../index75/index.js'
import { buildCodeGraph } from '../graph73/index.js'
import { freshLines, lineMap, mergeSpans } from '../compiler74/transport.js'
import { createPolicy } from './select.js'
export { createPolicy }
export { createFastIndex }
export { interpretQuery, dependencyView } from '../query75/index.js'
export { predictContext } from '../model75/index.js'

const valid = (x) => check(x, 'REQUEST', 'Invalid development request')
const positive = (x) => Number.isSafeInteger(x) && x > 0
export function createDevSession({
  repository,
  files,
  project,
  persistGraph = false,
  encoding,
  hardMaxTokens = 32768,
} = {}) {
  valid(Boolean(repository) !== Boolean(files))
  const policy = createPolicy({ encoding, hardMaxTokens }),
    count = meter(encoding ?? 'o200k_base')
  const index = repository ? createFastIndex({ repository, project, persistGraph }) : null
  let fixed,
    closed = false
  if (files) {
    const copy = files.map(({ path, text }) => ({ path, text }))
    fixed = {
      files: copy,
      graph: buildCodeGraph(copy),
      revision: randomUUID(),
      stats: { sourceReads: 0 },
    }
  }
  const cache = new Map()
  const open = () => check(!closed, 'CLOSED', 'Session closed')
  const snapshot = () => {
    open()
    return fixed ?? index.snapshot()
  }
  function get(id) {
    open()
    const ctx = cache.get(id)
    check(ctx, 'STALE', 'Unknown or expired context')
    return ctx
  }
  function fingerprints(files, spans) {
    const paths = new Set(spans.map((s) => s.path))
    return new Map(
      files
        .filter((f) => paths.has(f.path))
        .map((f) => [f.path, f.digest ?? createHash('sha256').update(f.text).digest('hex')]),
    )
  }
  function store(view, state, stats) {
    if (cache.size >= 32) cache.delete(cache.keys().next().value)
    const { text, spans, alternatives, ...meta } = view
    cache.set(view.id, {
      ...state,
      meta: { ...meta, alternatives: structuredClone(alternatives) },
    })
    return {
      ...meta,
      text,
      spans,
      sourceReads: stats.sourceReads,
      cacheHit: stats.graphRoute === 'memory' || stats.graphRoute === 'disk',
      alternatives: alternatives?.length,
    }
  }
  function focus(q, snap = snapshot(), replace = false) {
    const { query, focusPath, editPath, maxTokens } = q
    const cap = q.hardMaxTokens ?? Math.min(maxTokens ?? hardMaxTokens, hardMaxTokens)
    for (const path of [focusPath, editPath])
      if (path !== undefined) valid(typeof path === 'string' && snap.files.some((f) => f.path === path))
    const request = {
      query,
      focusPath,
      editPath,
      maxTokens,
      hardMaxTokens: cap,
    }
    const prior = q.base === undefined ? null : get(q.base)
    const stale = replace || !!(prior && prior.revision !== snap.revision)
    // Enforce an explicit host ceiling separately from the optimizer's soft target.
    const result = policy.select(snap.files, snap.graph, request)
    const view = {
      ...result,
      transport: stale ? 'replace' : 'text',
      complete: result.status === 'compiled',
    }
    if (stale)
      Object.assign(view, {
        retry: true,
        recovered: view.complete,
        reason: 'STALE',
        selectionReason: result.reason,
      })
    const covered = prior && !stale ? prior.covered : []
    if (covered.length && view.complete) {
      const delta = freshLines(lineMap(snap.files), result.spans, covered, count, cap)
      if (delta.complete && delta.tokens < view.tokens) Object.assign(view, delta, { transport: 'append' })
    }
    return store(
      view,
      {
        revision: snap.revision,
        evidence: fingerprints(snap.files, [...covered, ...view.spans]),
        request,
        covered: mergeSpans([...covered, ...view.spans]),
        reviewId: view.id,
        kind: view.kind,
      },
      snap.stats,
    )
  }
  function follow({ id, path, start, end, all = false, radius = 16, maxTokens }) {
    const old = get(id),
      snap = snapshot()
    const limit = maxTokens ?? Math.min(1500, old.request.hardMaxTokens)
    valid(
      positive(limit) &&
        limit <= old.request.hardMaxTokens &&
        positive(radius) &&
        radius <= 8192 &&
        typeof all === 'boolean',
    )
    if (old.revision !== snap.revision) {
      // Only a literal read inside unchanged files can bypass reselection.
      const current = fingerprints(snap.files, old.covered)
      if (
        all ||
        !old.evidence.size ||
        (path !== undefined && !old.evidence.has(path)) ||
        [...old.evidence].some(([name, digest]) => current.get(name) !== digest)
      ) {
        check(
          snap.files.length &&
            [old.request.focusPath, old.request.editPath].every(
              (p) => !p || snap.files.some((f) => f.path === p),
            ),
          'STALE',
          'Requested source removed',
        )
        return focus({ ...old.request, hardMaxTokens: limit }, snap, true)
      }
    }
    const map = lineMap(snap.files)
    let desired
    if (path !== undefined) {
      valid(
        !all &&
          map.has(path) &&
          positive(start) &&
          positive(end) &&
          start <= end &&
          end <= map.get(path).starts.length,
      )
      desired = [{ path, start, end }]
    } else {
      valid(start === undefined && end === undefined)
      desired = all
        ? [...map].map(([path, f]) => ({
            path,
            start: 1,
            end: f.starts.length,
          }))
        : old.covered.map((s) => ({
            path: s.path,
            start: Math.max(1, s.start - radius),
            end: Math.min(map.get(s.path).starts.length, s.end + radius),
          }))
    }
    valid(desired.length)
    const delta = freshLines(map, desired, old.covered, count, limit)
    const blocked = !delta.complete && !delta.spans.length
    return store(
      {
        ...delta,
        id: randomUUID(),
        transport: 'append',
        status: blocked ? 'escalate' : 'compiled',
        reason: blocked ? 'line-over-budget' : 'expanded',
        reread: true,
        kind: old.kind,
        strategy: 'line',
      },
      {
        ...old,
        evidence: fingerprints(snap.files, [...old.covered, ...delta.spans]),
        covered: mergeSpans([...old.covered, ...delta.spans]),
      },
      snap.stats,
    )
  }
  function review(q) {
    const old = get(q.id)
    check(old.revision === snapshot().revision, 'STALE', 'Source changed before review')
    return policy.review({ ...q, id: old.reviewId })
  }
  return {
    focus: (q) => focus(q),
    follow,
    review,
    explain: (id) => structuredClone(get(id).meta),
    stats: () => ({ contexts: cache.size, ...index?.stats() }),
    close() {
      closed = true
      fixed = undefined
      cache.clear()
      index?.close()
    },
  }
}

// Only host callbacks can grade a proposal. A rejected candidate never becomes an edit.
export async function verifiedEdit({
  files,
  editPath,
  query,
  propose,
  verify,
  hardMaxTokens,
  encoding,
  mode = 'module',
}) {
  valid(typeof propose === 'function' && typeof verify === 'function' && typeof editPath === 'string')
  valid(['module', 'patch', 'full'].includes(mode) && files.some((f) => f.path === editPath))
  const session = createDevSession({ files, hardMaxTokens, encoding })
  const attempts = []
  try {
    for (let i = 0; i < 2; i++) {
      const view = session.focus(
        i || mode === 'full'
          ? { query: 'Show all files' }
          : mode === 'patch'
            ? { query, focusPath: editPath }
            : { query, editPath },
      )
      if (view.status !== 'compiled')
        return {
          status: 'escalate',
          reason: view.reason,
          attempts: attempts.map(summary),
        }
      const candidate = await propose({
        query,
        editPath,
        context: view.text,
        previous: attempts.at(-1)?.candidate,
        feedback: attempts.at(-1)?.feedback,
      })
      valid(typeof candidate === 'string' && Buffer.byteLength(candidate) <= 1048576)
      const grade = await verify(candidate)
      valid(typeof grade?.passed === 'boolean')
      attempts.push({
        candidate,
        feedback: grade.feedback,
        tokens: view.tokens,
        passed: grade.passed,
      })
      if (grade.passed)
        return {
          status: 'completed',
          verified: true,
          candidate,
          attempts: attempts.map(summary),
        }
    }
    return {
      status: 'escalate',
      reason: 'verified-miss',
      attempts: attempts.map(summary),
    }
  } finally {
    session.close()
  }
  function summary({ tokens, passed }) {
    return { tokens, passed }
  }
}
