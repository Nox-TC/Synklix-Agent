import { Worker } from 'node:worker_threads'
import { check, Fault } from '../core.js'
import { batchLimits, bounded, prepareBatch } from './core.js'

// Admission counts whole batches. At most workers chunks are sent per batch,
// with one outstanding message per thread and no hidden worker-side queue.
export function createProgramPool({ workers = 2, maxQueue = 32 } = {}) {
  check(Number.isInteger(workers) && workers >= 1 && workers <= 8, 'LIMIT', 'Expected 1–8 workers')
  check(Number.isInteger(maxQueue) && maxQueue >= 0 && maxQueue <= 256, 'LIMIT', 'Invalid queue size')
  const slots = new Set(),
    queue = []
  let closing,
    pending = 0,
    started = 0,
    dispatched = 0
  function start() {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { execArgv: [] })
    const slot = { worker, job: null }
    started++
    slots.add(slot)
    worker.on('message', ({ error, values }) => {
      if (!slot.job) return
      if (error) slot.job.reject(new Fault(error.code ?? 'WORKER', error.message))
      else slot.job.resolve(values)
      slot.job = null
      worker.unref()
      schedule()
    })
    function lost() {
      if (!slots.delete(slot)) return
      slot.job?.reject(new Fault('WORKER', 'Program worker stopped'))
      schedule()
    }
    worker.once('error', lost)
    worker.once('exit', lost)
    return slot
  }
  function schedule() {
    while (queue.length) {
      let slot = [...slots].find((s) => !s.job)
      if (!slot && slots.size === workers) return
      const job = queue.shift()
      try {
        slot ??= start()
        slot.job = job
        slot.worker.ref()
        slot.worker.postMessage(job.batch)
        dispatched++
      } catch (error) {
        if (slot) {
          slot.job = null
          slot.worker.unref()
        }
        job.reject(error)
      }
    }
  }
  async function run(program, rows, { budget = 200000 } = {}) {
    check(!closing, 'CLOSED', 'Program pool closed')
    const busy = [...slots].filter((slot) => slot.job).length
    const waiting = queue.filter((job) => job.first).length
    check(busy < workers || waiting < maxQueue, 'BUSY', 'Program queue full')
    const batch = prepareBatch(program, rows, budget)
    check(!batch.plan.effects, 'CAPABILITY', 'Only pure programs can run in parallel')
    if (!batch.rows.length) return []
    const count = Math.min(batch.rows.length, workers)
    const remaining = batchLimits()
    const chunks = Array.from({ length: count }, () => [])
    batch.rows.forEach((args, i) => chunks[i % count].push(args))
    pending++
    try {
      const tasks = chunks.map(
        (rows, i) =>
          new Promise((resolve, reject) => {
            queue.push({ first: i === 0, batch: { plan: batch.plan, rows, budget, remaining }, resolve, reject })
          }),
      )
      schedule()
      // Keep the admission slot until every sibling finishes, even on failure.
      const parts = await Promise.allSettled(tasks)
      const result = new Array(batch.rows.length)
      parts.forEach((part, i) => {
        if (part.status === 'rejected') throw part.reason
        part.value.forEach((v, j) => (result[j * count + i] = v))
      })
      bounded(result)
      return result
    } finally {
      pending--
    }
  }
  function close() {
    if (closing) return closing
    const err = new Fault('CLOSED', 'Program pool closed')
    for (const job of queue.splice(0)) job.reject(err)
    const threads = [...slots]
    slots.clear()
    closing = Promise.all(
      threads.map((slot) => {
        slot.job?.reject(err)
        slot.job = null
        return slot.worker.terminate()
      }),
    ).then(() => {})
    return closing
  }
  return {
    run,
    close,
    stats: () => ({
      workers,
      live: slots.size,
      pending,
      queuedChunks: queue.length,
      started,
      dispatched,
      closed: !!closing,
    }),
  }
}
