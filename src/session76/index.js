import { check } from '../core.js'
import { createWorkspace } from '../workspace76/index.js'
import { createGuardedSelector } from './guard.js'
import { analyzeFlight } from '../diagnostics76/index.js'
export { createGuardedSelector, createWorkspace }
export { predictContext76, modelInfo76 } from '../model76/index.js'
export { analyzeFlight, inspectFlight, verifiedChange } from '../diagnostics76/index.js'

// The owner chooses the repository. A client gets its own delivery ledger, never a caller-selected identity.
export function createCodingTeam({
  repository,
  project,
  persistGraph = false,
  encoding,
  hardMaxTokens = 32768,
  recorder,
} = {}) {
  const space = createWorkspace({ repository, project, persistGraph, encoding, hardMaxTokens })
  let policy
  const select = (files, graph, request) =>
    (policy ??= createGuardedSelector({ encoding, hardMaxTokens }))(files, graph, request)
  function connect() {
    const lane = space.agent()
    let closed = false
    function dispatch(q) {
      check(!closed, 'CLOSED', 'Coding session closed')
      check(q && typeof q.op === 'string', 'REQUEST', 'Expected a source operation')
      const { op, id, prefetch = false, ...rest } = q
      if (op === 'ack-source') return lane.acknowledge(id)
      if (op === 'source-stats') return space.stats()
      let result
      if (op === 'select-source') result = lane.select(rest, select, { prefetch })
      else if (op === 'read-source') result = lane.read(rest)
      else check(false, 'REQUEST', 'Unknown source operation')
      const { deliveryId, alternatives, ...view } = result
      return { ...view, id: deliveryId, alternatives: alternatives?.length }
    }
    return {
      async run(q) {
        return recorder ? recorder.track(q, dispatch) : dispatch(q)
      },
      close() {
        closed = true
        lane.close()
      },
    }
  }
  return {
    connect,
    stats: space.stats,
    analysis: () => (recorder ? analyzeFlight(recorder.rows()) : null),
    close: space.close,
  }
}
