import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { check } from '../core.js'
import { encode, decode } from '../binary.js'

export const sha256 = (data) => createHash('sha256').update(data).digest('hex')
export const graphDigest = (graph) => sha256(encode(graph))

// JSON numbers lose the sign of zero. Only graph numbers can use this reserved record.
export const pack = (data) => JSON.stringify(data, (_, v) => (Object.is(v, -0) ? { $f64: '-0' } : v))
export const unpack = (text) =>
  JSON.parse(text, (_, v) => (v?.$f64 === '-0' && Object.keys(v).length === 1 ? -0 : v))
export const definitionDigest = ({ id, name, params, body }) => sha256(pack([id, name, params, body]))
const hashes = (ops) => Object.fromEntries(ops.map((d) => [d.id, definitionDigest(d)]))

function diff(before, after) {
  const index = new Map(before.map((item) => [item.id, item]))
  const ids = after.map((item) => item.id)
  const put = after.filter((item) => !isDeepStrictEqual(index.get(item.id), item))
  for (const item of put) index.set(item.id, item)
  const keep = new Set(ids)
  const del = [...index.keys()].filter((id) => !keep.has(id))
  for (const id of del) index.delete(id)
  const change = {}
  if (put.length) change.put = put
  if (del.length) change.del = del
  if (!isDeepStrictEqual([...index.keys()], ids)) change.order = ids
  return change
}

export function changedIds(before, after) {
  const ids = []
  for (const key of ['name', 'out']) if (before[key] !== after[key]) ids.push('$' + key)
  for (const key of ['ops', 'nodes']) {
    const { put = [], del = [], order = [] } = diff(before[key], after[key])
    const modified = new Set([...order, ...del, ...put.map((item) => item.id)])
    for (const id of modified) ids.push(key === 'ops' ? '@' + id : id)
  }
  return ids
}

export function syncPacket(head, base) {
  const { graph, revision, digest } = head
  const packet = { version: 1, revision, digest }
  if (!base) return JSON.parse(pack({ ...packet, full: graph, definitions: hashes(graph.ops) }))
  const delta = {}
  for (const key of ['name', 'out']) if (base.graph[key] !== graph[key]) delta[key] = graph[key]
  for (const key of ['nodes', 'ops']) {
    const change = diff(base.graph[key], graph[key])
    if (Object.keys(change).length) delta[key] = change
  }
  if (delta.ops?.put) packet.definitions = hashes(delta.ops.put)
  return JSON.parse(pack({ ...packet, since: base.revision, baseDigest: base.digest, delta }))
}

function update(items, { del = [], put = [], order }) {
  const index = new Map(items.map((item) => [item.id, item]))
  for (const id of del) check(index.delete(id), 'SYNC', 'Missing deleted ID')
  for (const item of put) index.set(item.id, item)
  if (!order) return [...index.values()]
  check(order.length === index.size && order.every((id) => index.has(id)), 'SYNC', 'Invalid order')
  return order.map((id) => index.get(id))
}

// The previous cache is never mutated. Validate the SKX bytes after reconstruction.
export function applySync(previous, packet) {
  const { version, revision, digest, full, delta, since, baseDigest, definitions } = unpack(pack(packet))
  check(version === 1 && Number.isSafeInteger(revision) && revision >= 0, 'SYNC', 'Invalid sync header')
  let graph
  if (full) {
    check(!delta && isDeepStrictEqual(hashes(full.ops), definitions), 'DIGEST', 'Definition mismatch')
    graph = full
  } else {
    check(
      delta &&
        previous &&
        since === previous.revision &&
        revision >= since &&
        previous.digest === baseDigest &&
        graphDigest(previous.graph) === baseDigest,
      'BASE',
      'Missing or mismatched cache, request full sync',
    )
    check(isDeepStrictEqual(hashes(delta.ops?.put ?? []), definitions ?? {}), 'DIGEST', 'Definition mismatch')
    graph = structuredClone(previous.graph)
    for (const key of ['name', 'out']) if (Object.hasOwn(delta, key)) graph[key] = delta[key]
    for (const key of ['nodes', 'ops']) if (delta[key]) graph[key] = update(graph[key], delta[key])
  }
  const bytes = encode(graph)
  check(sha256(bytes) === digest, 'DIGEST', 'Graph digest mismatch')
  return { revision, digest, graph: decode(bytes) }
}
