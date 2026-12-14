import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { check } from '../core.js'

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

// Index trigrams only. False positives cause extra reads. Every candidate is
// checked against actual source before a match is returned.
function bit(text, i, mask) {
  let x = Math.imul(text.charCodeAt(i), 0x9e3779b1) ^ Math.imul(text.charCodeAt(i + 1), 0x85ebca77)
  x ^= Math.imul(text.charCodeAt(i + 2), 0xc2b2ae3d)
  return (x ^ (x >>> 16)) & mask
}
export function filter(text) {
  const lower = text.toLowerCase()
  const bytes = Buffer.alloc(Math.max(128, Math.min(8192, 2 ** Math.ceil(Math.log2((lower.length || 1) / 4)))))
  for (let i = 0; i + 2 < lower.length; i++) {
    const n = bit(lower, i, bytes.length * 8 - 1)
    bytes[n >>> 3] |= 1 << (n & 7)
  }
  return bytes
}
export function possible(bytes, query) {
  if (!bytes) return false
  for (let i = 0; i + 2 < query.length; i++) {
    const n = bit(query, i, bytes.length * 8 - 1)
    if (!(bytes[n >>> 3] & (1 << (n & 7)))) return false
  }
  return true
}

function privateDir(dir) {
  const info = lstatSync(dir)
  check(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),
    'CACHE', 'Expected a private repository cache')
}

// The caller owns the cache location and its parent directories. The project
// cannot choose a cache filename. A bad or truncated checksum forces a rebuild.
export function openCache(directory, seed) {
  const base = resolve(directory)
  mkdirSync(base, { mode: 0o700, recursive: true })
  check(lstatSync(base).isDirectory(), 'CACHE', 'Expected a cache directory')
  const dir = join(base, '.repo72')
  mkdirSync(dir, { mode: 0o700, recursive: true })
  privateDir(dir)
  const target = join(dir, seed + '.idx')
  return {
    load() {
      let fd
      try {
        fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      } catch (e) {
        if (e.code === 'ENOENT') return new Map()
        throw e
      }
      let data
      try {
        const info = fstatSync(fd)
        check(info.isFile() && info.nlink === 1 && !(info.mode & 0o077) && info.uid === process.getuid(),
          'CACHE', 'Unsafe repository index')
        if (info.size > 64 * 1024 * 1024) return new Map()
        data = Buffer.alloc(info.size)
        let n = 0
        while (n < data.length) {
          const size = readSync(fd, data, n, data.length - n)
          if (!size) return new Map()
          n += size
        }
      } finally {
        closeSync(fd)
      }
      if (hash(data.subarray(64)) !== data.toString('ascii', 0, 64)) return new Map()
      try {
        const [id, rows] = JSON.parse(data.toString('utf8', 64))
        if (seed !== id || !Array.isArray(rows) || rows.length > 8192) return new Map()
        const index = new Map()
        for (const [key, stamp, bits] of rows) {
          if (!/^[a-f0-9]{64}$/.test(key) || typeof stamp !== 'string' || stamp.length > 200 ||
              !(bits === null || (typeof bits === 'string' && bits.length <= 10924))) return new Map()
          const bytes = bits === null ? null : Buffer.from(bits, 'base64')
          if (bytes && (bytes.length < 128 || (bytes.length & (bytes.length - 1)))) return new Map()
          index.set(key, { stamp, bits: bytes })
        }
        return index
      } catch {
        return new Map()
      }
    },
    save(index) {
      privateDir(dir)
      const rows = [...index].map(([key, row]) => [key, row.stamp, row.bits?.toString('base64') ?? null])
      const body = JSON.stringify([seed, rows])
      const temp = join(dir, randomUUID() + '.tmp')
      writeFileSync(temp, hash(body) + body, { mode: 0o600, flag: 'wx' })
      try {
        renameSync(temp, target)
      } catch (e) {
        unlinkSync(temp)
        throw e
      }
    },
  }
}
