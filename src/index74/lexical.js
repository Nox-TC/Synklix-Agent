import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { check } from '../core.js'

const executable = fileURLToPath(new URL('../../rust74/target/release/synklix-index74', import.meta.url))
export const available = () => existsSync(executable)
export const normalize = (text) => text.replace(/\r\n?|\u2028|\u2029/g, '\n').toLowerCase()
export const sizeFor = (text) => Math.max(128, Math.min(8192, 2 ** Math.ceil(Math.log2(text.length || 1))))
function bucket(buf, i, mask) {
  const x =
    Math.imul(buf[i], 0x9e3779b1) ^ Math.imul(buf[i + 1], 0x85ebca77) ^ Math.imul(buf[i + 2], 0xc2b2ae3d)
  return ((x ^ (x >>> 16)) & mask) * 4
}

// One 32-bit mask per bucket. Every matching line must be present in the
// intersection of all trigram masks. Confirm collisions against source.
export function candidate(bits, query) {
  let m = -1
  for (let i = 0; i + 2 < query.length && m; i++)
    m &= bits.readUInt32LE(bucket(query, i, bits.length / 4 - 1))
  return m >>> 0
}
function filter(text, size) {
  const bits = Buffer.alloc(size),
    bytes = Buffer.from(text)
  let line = 0,
    start = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10) {
      line++
      start = i + 1
    } else if (i >= start + 2) {
      const key = bucket(bytes, i - 2, size / 4 - 1)
      bits.writeUInt32LE((bits.readUInt32LE(key) | (1 << (line & 31))) >>> 0, key)
    }
  }
  return bits
}
export function searchRows(jobs, query, limit) {
  return jobs.map(({ text, mask, lines }) => {
    const list = lines ?? text.split('\n'),
      hits = []
    for (let i = 0; i < list.length && hits.length < limit; i++)
      if (mask & (1 << (i & 31)) && list[i].includes(query)) hits.push(i)
    return hits
  })
}

function frame(x, y) {
  const header = Buffer.alloc(8)
  header.writeUInt32LE(x)
  header.writeUInt32LE(y, 4)
  return header
}

export function lexical(jobs, query, limit, backend, workers) {
  if (!jobs.length) return []
  if (backend === 'js')
    return query ? searchRows(jobs, query, limit) : jobs.map((j) => filter(j.text, j.mask))
  const q = Buffer.from(query),
    parts = [frame(q.length, limit), q]
  for (const { text, mask } of jobs) {
    const bytes = Buffer.from(text)
    parts.push(frame(bytes.length, mask), bytes)
  }
  const { status, stdout } = spawnSync(executable, [String(workers)], {
    input: Buffer.concat(parts),
    timeout: 30000,
    maxBuffer: 40 * 1024 * 1024,
  })
  const valid = (ok) => check(ok, 'NATIVE', 'Rust lexical worker failed')
  valid(status === 0)
  let at = 0
  const result = jobs.map(({ mask }) => {
    valid(at + 4 <= stdout.length)
    const n = stdout.readUInt32LE(at)
    at += 4
    valid(at + n <= stdout.length && (query ? n % 4 === 0 && n <= 4 * limit : n === mask))
    const row = stdout.subarray(at, at + n)
    at += n
    return query ? Array.from({ length: n / 4 }, (_, i) => row.readUInt32LE(i * 4)) : Buffer.from(row)
  })
  valid(at === stdout.length)
  return result
}

export async function threaded(jobs, query, limit, workers) {
  const count = Math.min(jobs.length, workers)
  if (count <= 1) return searchRows(jobs, query, limit)
  const threads = []
  try {
    const shards = Array.from({ length: count }, () => [])
    jobs.forEach((job, i) => shards[i % count].push(job))
    const batches = await Promise.all(
      shards.map(
        (rows) =>
          new Promise((resolve, reject) => {
            const w = new Worker(new URL('./worker.js', import.meta.url), {
              execArgv: [],
              workerData: { rows, query, limit },
            })
            threads.push(w)
            w.once('message', resolve)
            w.once('error', reject)
            w.once('exit', () => reject(Error('Retrieval worker exited without a result')))
          }),
      ),
    )
    return jobs.map((_, i) => batches[i % count][Math.floor(i / count)])
  } finally {
    await Promise.all(threads.map((w) => w.terminate()))
  }
}
