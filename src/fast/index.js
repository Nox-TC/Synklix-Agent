import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { check } from '../core.js'
import { bounded, executeBatch, lowerProgram, prepareBatch } from '../program/core.js'
import { pack } from './plan.js'
import { compile, bind } from './jit.js'
import { pool } from './pool.js'

function key({ arity, out, bool, words, constants }) {
  // Include all field boundaries and preserve the sign of zero.
  return createHash('sha256')
    .update(JSON.stringify([arity, out, bool, words.length]))
    .update(words)
    .update(constants)
    .digest('hex')
}
function limit(n, min, max) {
  check(Number.isSafeInteger(n) && n >= min && n <= max, 'LIMIT', 'Invalid numeric runtime option')
}

export function createFastRuntime({
  workers = 2,
  hotThreshold = 3,
  maxQueue = 256,
  cacheSize = 32,
  workerThreshold = 500000,
} = {}) {
  limit(workers, 1, 8)
  limit(hotThreshold, 1, 1000000)
  limit(maxQueue, 0, 256)
  limit(cacheSize, 1, 128)
  limit(workerThreshold, 1, 100000000)
  // 100k input cells and up to 10k outputs fit in 16 pages. Ping-pong
  // stages reuse the input region once the preceding reads have completed.
  const memory =
    typeof WebAssembly === 'undefined'
      ? { buffer: new SharedArrayBuffer(16 * 65536) }
      : new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true })
  const data = new Float64Array(memory.buffer)
  const threads = pool(memory)
  const cache = new Map(),
    queue = new Map(),
    routes = {}
  const counts = {
    batches: 0,
    coalesced: 0,
    largestBatch: 0,
    sharedRows: 0,
    handoffBytes: 0,
    compilations: 0,
    compilationMs: 0,
    compileFailures: 0,
    evictions: 0,
    verified: 0,
    failures: 0,
    pending: 0,
  }
  let draining, closing, finish

  function select(plan, calls) {
    const id = plan.id
    let entry = cache.get(id)
    if (!entry) {
      entry = { calls: 0, kernel: { plan }, target: 256 }
      if (cache.size >= cacheSize) {
        cache.delete(cache.keys().next().value)
        counts.evictions++
      }
    }
    cache.delete(id)
    cache.set(id, entry)
    entry.calls += calls
    if (entry.calls >= hotThreshold && !entry.attempted) {
      entry.attempted = true
      const start = performance.now()
      try {
        entry.kernel = { module: compile(plan) }
        entry.local = null
        counts.compilations++
      } catch {
        counts.compileFailures++
      }
      counts.compilationMs += performance.now() - start
    }
    return entry
  }

  async function execute(jobs, n) {
    const { plans } = jobs[0]
    const first = plans[0]
    let input = 0,
      output = n * Math.max(first.arity, 1)
    let p = 0
    for (const { batch } of jobs) for (const row of batch.rows) for (const x of row) data[p++] = x
    counts.batches++
    counts.coalesced += jobs.length - 1
    counts.largestBatch = Math.max(counts.largestBatch, jobs.length)
    const stages = []
    for (const [step, plan] of plans.entries()) {
      const profile = select(plan, jobs.length)
      const { kernel } = profile
      const work = n * (1 + plan.words.length / 4)
      const shared = plans.length > 1 || work >= workerThreshold
      const warm = !shared || threads.stats().live === workers
      const start = performance.now()
      if (shared) {
        const lanes = plans.length > 1 ? 1 : Math.min(workers, n)
        const tasks = Array.from({ length: lanes }, (_, i) => {
          const begin = Math.floor((n * i) / lanes),
            end = Math.floor((n * (i + 1)) / lanes)
          return threads.dispatch(
            (i + step) % workers,
            kernel,
            input + begin * plan.arity,
            output + begin,
            output + end,
          )
        })
        const parts = await Promise.allSettled(tasks)
        for (const part of parts) if (part.status === 'rejected') throw part.reason
        counts.sharedRows += n
        if (step) counts.handoffBytes += n * 8
      } else {
        profile.local ??= bind(kernel, memory)
        profile.local(input, output, output + n)
      }
      const elapsed = performance.now() - start
      // Target ~2 ms of kernel time per cohort. Exclude thread startup.
      if (warm && !step) {
        const next = Math.max(32, Math.min(10000, Math.round((2 * n) / Math.max(elapsed, 0.001))))
        profile.target = Math.round((profile.target + next) / 2)
      }
      stages.push((shared ? 'shared-' : '') + (kernel.module ? 'wasm' : 'packed'))
      if (step + 1 < plans.length) {
        // Pipeline jobs are isolated, so a failed row stops all further stages.
        check(data.subarray(output, output + n).every(Number.isFinite), 'DOMAIN', 'Nonfinite result')
        ;[input, output] = [output, input]
      }
    }
    const route = stages.at(-1),
      bool = plans.at(-1).bool
    for (const job of jobs) {
      const end = output + job.batch.rows.length
      try {
        const values = Array.from(data.subarray(output, end))
        check(values.every(Number.isFinite), 'DOMAIN', 'Nonfinite result')
        if (bool) for (let i = 0; i < values.length; i++) values[i] = Boolean(values[i])
        if (job.verify) {
          let rows = job.batch.rows,
            reference
          for (const plan of job.lowered) {
            reference = await executeBatch({ plan, rows, budget: job.batch.budget })
            rows = reference.map((value) => [value])
          }
          check(isDeepStrictEqual(values, reference), 'PARITY', 'Numeric runtime mismatch')
          counts.verified++
        }
        routes[route] = (routes[route] ?? 0) + 1
        const reason =
          stages.length > 1
            ? 'pipeline'
            : jobs.length > 1
              ? 'coalesced'
              : route.endsWith('wasm')
                ? 'hot'
                : 'packed'
        job.resolve({
          values,
          route,
          reason,
          verified: job.verify,
          stages: [...stages],
          batchSize: jobs.length,
        })
      } catch (error) {
        job.reject(error)
      }
      output = end
    }
  }

  async function drain() {
    while (queue.size) {
      const [id, bucket] = queue.entries().next().value
      queue.delete(id)
      const target = cache.get(id)?.target ?? 256
      const cap = Math.min(10000, Math.floor(100000 / Math.max(1, bucket[0].plans[0].arity)))
      let n = 0
      const jobs = []
      while (bucket.length && (!n || n + bucket[0].batch.rows.length <= Math.min(target, cap))) {
        const job = bucket.shift()
        n += job.batch.rows.length
        jobs.push(job)
      }
      if (bucket.length) queue.set(id, bucket)
      try {
        await execute(jobs, n)
      } catch (error) {
        for (const job of jobs) job.reject(error)
      }
    }
    draining = null
  }

  // Only reuse immutable snapshots for the duration of one synchronous
  // submission. The next runMany must observe mutations of caller programs.
  function snapshot(programs, rows, budget, memo) {
    const saved = memo?.get(programs[0])
    if (saved && saved.budget === budget) {
      check(Array.isArray(rows), 'LIMIT', 'Bad batch size')
      bounded(rows)
      const input = structuredClone(rows)
      const [plan] = saved.lowered
      const arity = plan.code[plan.entry][0]
      check(
        input.every((r) => Array.isArray(r) && r.length === arity),
        'PROGRAM',
        'Incorrect argument count',
      )
      return { ...saved, batch: { plan, rows: input, budget } }
    }
    const batch = prepareBatch(programs[0], rows, budget)
    const lowered = [batch.plan, ...Array.from(programs.slice(1), (p) => lowerProgram(structuredClone(p)))]
    check(
      lowered.every((p) => !p.effects),
      'CAPABILITY',
      'Only pure programs can be batched',
    )
    const plans = lowered.map(pack)
    for (const p of plans) if (p) p.id = key(p)
    memo?.set(programs[0], { plans, lowered, budget })
    return { plans, lowered, batch }
  }

  async function submit(programs, rows, { budget = 200000, verify = false } = {}, memo) {
    check(!closing, 'CLOSED', 'Numeric runtime closed')
    check(counts.pending < workers + maxQueue, 'BUSY', 'Numeric queue full')
    check(typeof verify === 'boolean', 'REQUEST', 'Expected verification flag')
    check(
      Array.isArray(programs) && programs.length && programs.length <= 32,
      'REQUEST',
      'Expected 1–32 programs',
    )
    counts.pending++
    try {
      const { batch, lowered, plans } = snapshot(programs, rows, budget, memo)
      const numeric =
        batch.rows.every((row) => row.every(Number.isFinite)) &&
        plans.every((p, i) => p && (!i || p.arity === 1) && (i === plans.length - 1 || !p.bool))
      if (plans.length > 1) check(numeric, 'KERNEL', 'Pipeline needs numeric inputs and unary continuations')
      if (!numeric || !rows.length || plans.some((p) => p.words.length / 4 >= budget)) {
        check(plans.length === 1 || !rows.length, 'LIMIT', 'Execution budget exceeded')
        const values = await executeBatch(batch)
        routes.js = (routes.js ?? 0) + 1
        return { values, route: 'js', reason: 'reference', verified: false }
      }
      // Multi-stage pipelines own the arena for the full chain.
      const id = plans.length > 1 ? Symbol() : plans[0].id
      return await new Promise((resolve, reject) => {
        if (!queue.has(id)) queue.set(id, [])
        queue.get(id).push({ plans, lowered, batch, verify, resolve, reject })
        draining ??= Promise.resolve().then(drain)
      })
    } catch (error) {
      counts.failures++
      throw error
    } finally {
      counts.pending--
      if (!counts.pending) finish?.()
    }
  }
  const pipeline = (programs, rows, options) => submit(programs, rows, options)
  const run = (program, rows, options) => submit([program], rows, options)
  async function runMany(jobs) {
    check(!closing, 'CLOSED', 'Numeric runtime closed')
    check(Array.isArray(jobs) && jobs.length <= workers + maxQueue, 'LIMIT', 'Bad job count')
    check(jobs.length + counts.pending <= workers + maxQueue, 'BUSY', 'Numeric queue full')
    const memo = new Map()
    return Promise.all(
      Array.from(jobs, async (job) => {
        check(job && typeof job === 'object', 'REQUEST', 'Expected job')
        return submit([job.program], job.rows, job, memo)
      }),
    )
  }
  function close() {
    closing ??= (async () => {
      if (counts.pending)
        await new Promise((resolve) => {
          finish = resolve
        })
      await draining
      await threads.close()
      cache.clear()
    })()
    return closing
  }
  return {
    run,
    runMany,
    pipeline,
    close,
    stats: () => ({
      ...counts,
      routes: { ...routes },
      profiles: cache.size,
      pool: threads.stats(),
      closed: !!closing,
    }),
  }
}
