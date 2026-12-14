import { randomBytes, randomUUID, createHmac } from 'node:crypto'
import {
  mkdirSync,
  openSync,
  closeSync,
  constants as fs,
  fstatSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  fsyncSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { check } from '../core.js'
import { priceUsage } from '../agentkit/usage.js'
import { meter } from '../v6/codec.js'
const valid = (ok, why = 'Invalid recording') => check(ok, 'FLIGHT', why)
const words = (s) => new Set(s.split(' '))
const operations = words(
  'select-source ack-source read-source source-stats focus follow inspect-focus review-focus optimize more parallel chain rank prefetch review-context cache-plan compile-context expand-context context-graph context-predict context-used context-delta context-apply remember history verify correct predict skills solve context restore receipt stats fit fit-adaptive classify tool expand-tool repo discover-skills trace-step review-route route-adaptive cascade metric metrics observe-job retrieve answer patch feedback replay search read other',
)
const statuses = words('completed escalate rejected failed')
const reasons = words(
  'full refined hard-cap hard-budget no-evidence weak ambiguous broad coverage short baseline named-body declaration lexical marker line literal call-chain graph-rank budget insufficient-context unverified line-over-budget narrow-scope STALE DOMAIN TYPE REQUEST COUNTEREXAMPLE CONTEXT POLICY LIMIT MISSING BUDGET UNKNOWN NO_MATCH LOW_CONFIDENCE FALLBACK failure missing-evidence correction retry expanded verified-miss',
)
const strategies = words(
  'line graph full chain local cache model flash strong rank direct window refined focused none other',
)
const origins = words('local benchmark dogfood synthetic')
const kinds = words('lookup completion dependency change patch other')
const numbers = [
  'before',
  'after',
  'sourceReads',
  'input',
  'output',
  'cached',
  'reads',
  'calls',
  'attempts',
  'alternatives',
  'files',
  'target',
  'rawTokens',
  'framedTokens',
]
const decimals = [
  'usd',
  'ms',
  'sufficiency',
  'errorProbability',
  'rereadProbability',
  'expectedCost',
  'expectedLatencyMs',
]
const flags = [
  'reread',
  'verified',
  'correct',
  'refined',
  'fallback',
  'observed',
  'cacheHit',
  'retry',
  'timed',
  'recovered',
  'linked',
]
const id = (x) =>
  typeof x === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x)
const code = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
const canonical = (x) => JSON.stringify(x, (_, v) => (Object.is(v, -0) ? JSON.rawJSON('-0') : v))
const digest = (key, data) => createHmac('sha256', key).update(canonical(data)).digest('hex')
const allowed = (s, x, d) => (s.has(x) ? x : d)
function safe(d) {
  const row = {
    op: allowed(operations, d.op, 'other'),
    status: allowed(statuses, d.status, 'failed'),
  }
  for (const [name, set] of [
    ['reason', reasons],
    ['strategy', strategies],
    ['kind', kinds],
  ])
    if (d[name] !== undefined) row[name] = allowed(set, d[name], name === 'reason' ? 'UNKNOWN' : 'other')
  for (const k of numbers) if (Number.isSafeInteger(d[k]) && d[k] >= 0) row[k] = d[k]
  for (const k of decimals) if (Number.isFinite(d[k]) && d[k] >= 0) row[k] = d[k]
  for (const k of flags) if (typeof d[k] === 'boolean') row[k] = d[k]
  return row
}
function folder(directory) {
  valid(typeof directory === 'string' && directory.length > 0)
  const base = resolve(directory)
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const info = lstatSync(base)
  valid(
    info.isDirectory() && (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o077))),
    'Choose a private recording directory',
  )
  return base
}
function open(path, mode) {
  const fd = openSync(path, mode | fs.O_NOFOLLOW, 0o600)
  const s = fstatSync(fd)
  if (!s.isFile() || s.nlink !== 1 || (process.getuid && (s.uid !== process.getuid() || s.mode & 0o077))) {
    closeSync(fd)
    valid(false)
  }
  return fd
}
function secret(base) {
  const path = join(base, '.session-key')
  try {
    const fd = open(path, fs.O_WRONLY | fs.O_CREAT | fs.O_EXCL)
    try {
      writeFileSync(fd, randomBytes(32))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
  const fd = open(path, fs.O_RDONLY)
  try {
    valid(fstatSync(fd).size === 32)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}
export function readFlight(directory, session) {
  valid(id(session))
  const base = folder(directory),
    key = secret(base)
  const fd = open(join(base, session + '.jsonl'), fs.O_RDONLY)
  try {
    valid(fstatSync(fd).size <= 64 * 1024 * 1024)
    const data = readFileSync(fd, 'utf8')
    if (!data) return []
    valid(data.endsWith('\n'), 'Incomplete flight record')
    let previous = null
    return data
      .trimEnd()
      .split('\n')
      .map((line, i) => {
        const { mac, ...r } = JSON.parse(line)
        valid(
          r.session === session && r.seq === i + 1 && r.previous === previous && digest(key, r) === mac,
          'Recording integrity check failed',
        )
        previous = mac
        return { ...r, mac }
      })
  } finally {
    closeSync(fd)
    key.fill(0)
  }
}
function describe(q, r, elapsed, error, rates) {
  const op = q?.op
  const status = error
    ? 'failed'
    : ['escalate', 'rejected', 'failed'].includes(r?.status)
      ? r.status
      : 'completed'
  const info = {
    op,
    status,
    reason: error?.code ?? r?.reason ?? r?.code,
    ms: elapsed,
    timed: true,
    before: r?.fullTokens ?? r?.originalTokens,
    after: r?.tokens,
    strategy: r?.strategy ?? r?.mode ?? r?.route,
    kind: r?.kind,
    reread:
      ['follow', 'more', 'expand-tool', 'expand-context'].includes(op) ||
      (op === 'read-source' && q?.base !== undefined) ||
      r?.reread === true,
    verified: r?.verified,
    correct: r?.verified === true ? (r.correct ?? true) : undefined,
    refined: r?.refined,
    fallback: r?.fallback,
    cacheHit: r?.cacheHit ?? r?.route === 'cache',
    sourceReads: r?.sourceReads ?? r?.reads,
    alternatives: r?.alternatives?.length ?? r?.alternatives,
    retry: r?.retry,
    recovered: r?.recovered,
    sufficiency: r?.sufficiency,
    errorProbability: r?.errorProbability,
    rereadProbability: r?.rereadProbability,
    expectedCost: r?.expectedCost,
    expectedLatencyMs: r?.expectedLatencyMs,
    attempts: r?.attempts?.length,
    target: r?.target,
  }
  if (op === 'inspect-focus') {
    delete info.before
    delete info.after
    delete info.recovered
    delete info.retry
    info.status = error ? 'failed' : 'completed'
  }
  if (['review-context', 'review-focus'].includes(op) && !error && r?.verified === true)
    Object.assign(info, {
      verified: true,
      correct: q.success,
      reread: q.reread,
    })
  if (r?.usage) info.calls = 1
  if (r?.usage && rates) {
    const u = priceUsage(r.usage, rates)
    Object.assign(info, {
      input: u.input,
      output: u.output,
      cached: u.cached,
      usd: u.nanoUSD / 1e9,
      calls: 1,
    })
  }
  return info
}
function signature(q, row) {
  if (!q || typeof q !== 'object') return null
  const input = { ...q }
  if (row.parent) delete input.id
  if (row.baseSeq) delete input.base
  return input
}
export function createFlightRecorder({
  directory,
  origin = 'local',
  rates,
  limit = 20000,
  encoding = 'o200k_base',
} = {}) {
  valid(origins.has(origin) && Number.isSafeInteger(limit) && limit > 0 && limit <= 50000)
  const session = randomUUID(),
    base = directory ? folder(directory) : null
  const key = base ? secret(base) : randomBytes(32)
  const fd = base
    ? open(join(base, session + '.jsonl'), fs.O_WRONLY | fs.O_CREAT | fs.O_EXCL | fs.O_APPEND)
    : undefined
  const rows = [],
    refs = new Map()
  let closed = false,
    dropped = 0,
    bytes = 0
  function record(data, q, result) {
    check(!closed, 'CLOSED', 'Recorder is closed')
    if (rows.length >= limit) {
      dropped++
      return null
    }
    const row = {
      version: 1,
      id: randomUUID(),
      session,
      seq: rows.length + 1,
      at: new Date().toISOString(),
      origin,
      ...safe(data),
      previous: rows.at(-1)?.mac ?? null,
    }
    if (q !== undefined) {
      if (typeof q?.id === 'string' && refs.has(q.id)) row.parent = refs.get(q.id)
      if (typeof q?.base === 'string' && refs.has(q.base)) row.baseSeq = refs.get(q.base)
      row.request = digest(key, signature(q, row))
    }
    if (typeof result?.text === 'string') row.response = digest(key, result.text)
    row.mac = digest(key, row)
    const line = JSON.stringify(row) + '\n'
    if (bytes + Buffer.byteLength(line) > 64 * 1024 * 1024) {
      dropped++
      return null
    }
    if (fd !== undefined) writeFileSync(fd, line)
    bytes += Buffer.byteLength(line)
    if (typeof result?.id === 'string' && result.id.length <= 256 && result.text !== undefined)
      refs.set(result.id, row.seq)
    rows.push(row)
    return { ...row }
  }
  async function track(q, run) {
    const t = performance.now()
    let r, error
    try {
      r = await run(q)
      return r
    } catch (e) {
      error = e
      throw e
    } finally {
      try {
        const event = describe(q, r, performance.now() - t, error, rates)
        if (
          typeof r?.text === 'string' &&
          r.text.length < 65536 &&
          !/[\p{L}\p{M}]{1025}|\s{1025}/u.test(r.text)
        ) {
          const count = meter(encoding)
          const frame = canonical(r)
          if (frame.length < 131072 && !/[^\p{L}\p{N}\s]{1025}/u.test(frame))
            event.framedTokens = count(frame)
          event.after ??= count(r.text)
        }
        record(event, q, r)
      } catch {
        dropped++
      }
    }
  }
  return {
    session,
    record,
    track,
    rows: () => rows.map((r) => ({ ...r })),
    stats: () => ({ session, written: rows.length, dropped, bytes }),
    close() {
      if (!closed) {
        closed = true
        refs.clear()
        key.fill(0)
        if (fd !== undefined)
          try {
            fsyncSync(fd)
          } finally {
            closeSync(fd)
          }
      }
    },
  }
}
export async function replayFlight({ directory, session, provide, run }) {
  valid(typeof provide === 'function' && typeof run === 'function')
  const rows = readFlight(directory, session),
    key = secret(folder(directory)),
    refs = new Map(),
    reports = []
  try {
    for (const row of rows) {
      const q = await provide({ ...row })
      if (q === undefined) {
        reports.push({ seq: row.seq, status: 'skipped' })
        continue
      }
      check(
        code(row.request) && digest(key, signature(q, row)) === row.request,
        'STALE',
        'Replay requires the original request',
      )
      const copy = structuredClone(q)
      if (row.parent || row.baseSeq) {
        if (row.parent) copy.id = refs.get(row.parent)
        if (row.baseSeq) copy.base = refs.get(row.baseSeq)
        check((!row.parent || copy.id) && (!row.baseSeq || copy.base), 'STALE', 'Replay the parent first')
      }
      let r, error
      try {
        r = await run(copy)
      } catch (e) {
        error = e
      }
      if (r?.id) refs.set(row.seq, r.id)
      const status = describe(copy, r, 0, error).status
      reports.push({
        seq: row.seq,
        status,
        match: status === row.status && (!row.response || digest(key, r?.text ?? null) === row.response),
      })
    }
    return reports
  } finally {
    key.fill(0)
  }
}
export function flightReport(rows) {
  const faults = {},
    ops = {}
  const totals = {
    events: rows.length,
    failures: 0,
    verifiedMisses: 0,
    rereads: 0,
    staleRecoveries: 0,
    viewTokens: 0,
    framedTokens: 0,
    measuredFrames: 0,
    providerCalls: 0,
    chargedUSD: null,
  }
  for (const entry of rows) {
    const r = safe(entry)
    const by = (ops[r.op] ??= { calls: 0, failures: 0, ms: 0 })
    by.calls++
    by.ms += r.ms ?? 0
    totals.viewTokens += r.after ?? 0
    if (r.framedTokens !== undefined) {
      totals.framedTokens += r.framedTokens
      totals.measuredFrames++
    }
    totals.providerCalls += r.calls ?? 0
    if (r.usd !== undefined) totals.chargedUSD = (totals.chargedUSD ?? 0) + r.usd
    if (r.reread) totals.rereads++
    if (r.reason === 'STALE' && r.recovered) totals.staleRecoveries++
    const miss = r.verified && r.correct === false
    if (miss) totals.verifiedMisses++
    if (miss || r.status !== 'completed') {
      const name = miss ? 'verified-miss' : (r.reason ?? r.status)
      faults[name] = (faults[name] ?? 0) + 1
      by.failures++
      totals.failures++
    }
  }
  return { ...totals, faults, ops }
}
