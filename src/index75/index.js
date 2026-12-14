import { resolve } from 'node:path'
import { check, Fault } from '../core.js'
import { createRepoMemory } from '../repo72/index.js'
import { hash } from '../repo72/cache.js'
import { buildCodeGraph } from '../graph73/index.js'
import { inspect, unchanged } from './guard.js'
import { openStore } from './store.js'

const now = () => performance.now()

export function createFastIndex({ repository, project = 'default', persistGraph = false } = {}) {
  check(
    typeof project === 'string' &&
      project.trim() &&
      project.length <= 4096 &&
      project.isWellFormed() &&
      typeof persistGraph === 'boolean',
    'INDEX',
    'Invalid project or graph policy',
  )
  let repo = createRepoMemory(repository),
    current,
    store
  const root = resolve(repository.root),
    exclude = new Set(repository.exclude)
  if (persistGraph) {
    try {
      store = openStore(repository, project)
    } catch {
      throw new Fault('CACHE', 'Cannot initialize private graph cache')
    }
  }
  const counts = { refreshes: 0, fastHits: 0, scans: 0, graphBuilds: 0, graphCacheHits: 0, graphWrites: 0 }
  const stats = () => ({ ...counts })
  function result(start) {
    const { revision, files, graph } = current
    const copy = structuredClone(graph)
    counts.elapsedMs = now() - start
    return { revision, files: files.map((f) => ({ ...f })), graph: copy, stats: stats() }
  }
  function snapshot({ force = false } = {}) {
    check(repo, 'CLOSED', 'Fast index closed')
    check(typeof force === 'boolean', 'INDEX', 'Invalid refresh flag')
    const start = now()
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
        graphRoute: 'memory',
        graphMs: 0,
        scanRoute: 'metadata',
      })
      return result(start)
    }

    // Bracket materialization with metadata checks. A failed traversal cannot
    // authorize a later fast hit against an older snapshot.
    const prior = current
    current = undefined
    const guard = inspect(root, exclude)
    counts.scans++
    const { files, stats: read } = repo.snapshot({ force })
    const revision = hash(JSON.stringify(files.map((f) => [f.path, f.digest])))
    const began = now()
    let graph, graphRoute
    if (!force && prior?.revision === revision) {
      graph = prior.graph
      graphRoute = 'memory'
    } else {
      if (!force && store) {
        try {
          graph = store.load(files, revision)
        } catch {
          throw new Fault('CACHE', 'Cannot load private graph cache')
        }
      }
      if (graph) {
        counts.graphCacheHits++
        graphRoute = 'disk'
      } else {
        graph = buildCodeGraph(files)
        counts.graphBuilds++
        graphRoute = 'built'
      }
    }
    check(!guard || unchanged(guard), 'STALE', 'Repository changed while preparing the graph')
    if (store && graphRoute === 'built' && !graph.diagnostics.length) {
      try {
        if (store.save(graph, files, revision)) counts.graphWrites++
      } catch {
        throw new Fault('CACHE', 'Cannot update private graph cache')
      }
    }
    current = { files, graph, revision, guard }
    Object.assign(counts, read, { revision, graphRoute, scanRoute: 'repository', graphMs: now() - began })
    return result(start)
  }
  return {
    snapshot,
    stats,
    close() {
      repo = undefined
      current = undefined
      store = undefined
    },
  }
}
