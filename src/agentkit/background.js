import { Worker } from 'node:worker_threads'
import { check, Fault } from '../core.js'
import { bounded } from '../program/core.js'

// Single writer, FIFO. Work survives the caller's next event loop turn,
// never the lifetime of the owning process. Only checked skills persist.
export function createBackgroundAgent({
  directory,
  project,
  share,
  repository,
  persistGraph,
  rememberContext,
  discover,
  encoding,
  maxQueue = 64,
} = {}) {
  check(Number.isSafeInteger(maxQueue) && maxQueue >= 1 && maxQueue <= 1024, 'LIMIT', 'Invalid queue cap')
  const worker = new Worker(new URL('./thread.js', import.meta.url), {
    workerData: { directory, project, share, repository, persistGraph, rememberContext, discover, encoding },
    execArgv: [],
  })
  let serial = 0,
    closing,
    dead = false
  const pending = new Map()
  function fail() {
    dead = true
    for (const p of pending.values()) p.reject(new Fault('WORKER', 'Agent worker stopped'))
    pending.clear()
  }
  worker.on('error', fail)
  worker.on('exit', fail)
  worker.on('message', ({ id, result, error }) => {
    const p = pending.get(id)
    if (!p) return
    pending.delete(id)
    if (error) p.reject(new Fault(error.code, error.message))
    else p.resolve(result)
  })
  async function send(kind, data) {
    check(!dead && !closing, 'CLOSED', 'Worker is closed')
    check(pending.size < maxQueue || kind === 'close', 'BUSY', 'Agent queue is full')
    if (kind !== 'close') bounded(data)
    return new Promise((resolve, reject) => {
      const id = ++serial
      pending.set(id, { resolve, reject })
      try {
        worker.postMessage({ id, kind, data })
      } catch (e) {
        pending.delete(id)
        reject(e)
      }
    })
  }
  return {
    run: (q) => send('run', q),
    observeJob: (q, result) => send('observe', [q, result]),
    close() {
      return (closing ??= send('close').finally(() => worker.terminate()))
    },
  }
}
