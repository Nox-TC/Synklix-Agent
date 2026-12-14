import { builtin, units, plan, check } from './core.js'
function crc(bytes) {
  let x = -1
  for (const b of bytes) {
    x ^= b
    for (let i = 0; i < 8; i++) x = (x >>> 1) ^ (x & 1 ? 0xedb88320 : 0)
  }
  return ~x >>> 0
}
export function encode(g) {
  plan(g)
  const extended =
    g.nodes.some((n) => ['gt', 'choose'].includes(n.op)) ||
    g.ops.some((d) => d.body.some((row) => ['gt', 'choose'].includes(row[0])))
  const bytes = [0x53, 0x4b, 0x58, extended ? 2 : 1],
    encoder = new TextEncoder()
  function u16(n) {
    bytes.push(n & 255, n >> 8)
  }
  function f64(x) {
    const v = new DataView(new ArrayBuffer(8))
    v.setFloat64(0, x, true)
    bytes.push(...new Uint8Array(v.buffer))
  }
  function str(s) {
    const v = encoder.encode(s)
    u16(v.length)
    bytes.push(...v)
  }
  const ids = g.nodes.map((n) => n.id),
    ops = [...(extended ? builtin : builtin.slice(0, 10)), ...g.ops.map((d) => d.id)]
  str(g.name)
  bytes.push(g.ops.length)
  for (const d of g.ops) {
    str(d.id)
    str(d.name)
    bytes.push(d.params.length, ...d.params.map((u) => units.indexOf(u)), d.body.length)
    for (const row of d.body) {
      if (typeof row === 'number') {
        bytes.push(0)
        f64(row)
      } else bytes.push(builtin.indexOf(row[0]), row.length - 1, ...row.slice(1))
    }
  }
  u16(ids.length)
  u16(ids.indexOf(g.out))
  for (const n of g.nodes) {
    str(n.id)
    str(n.label)
    bytes.push(ops.indexOf(n.op), n.args.length)
    for (const a of n.args) u16(ids.indexOf(a))
    if (n.op === 'input') {
      bytes.push(units.indexOf(n.unit))
      f64(n.value)
    }
    bytes.push((n.lo != null ? 1 : 0) + (n.hi != null ? 2 : 0))
    if (n.lo != null) f64(n.lo)
    if (n.hi != null) f64(n.hi)
  }
  const hash = crc(bytes)
  u16(hash & 65535)
  u16(hash >>> 16)
  return Uint8Array.from(bytes)
}
export function decode(data) {
  const b = new Uint8Array(data),
    v = new DataView(b.buffer),
    end = b.length - 4
  let i = 4
  const need = (n) => {
    check(i + n <= end, 'FORMAT', 'Truncated file')
    i += n
    return i - n
  }
  const byte = () => b[need(1)],
    u16 = () => v.getUint16(need(2), true),
    f64 = () => v.getFloat64(need(8), true)
  const str = () => {
    const len = u16(),
      start = need(len)
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b.subarray(start, i))
    } catch {
      check(false, 'FORMAT', 'Invalid UTF-8')
    }
  }
  check(
    end >= 4 && end <= 262144 && [0x534b5801, 0x534b5802, 0x46524d01, 0x46524d02].includes(v.getUint32(0)),
    'FORMAT',
    'Expected a Synklix SKX v1 or v2 file',
  )
  check(crc(b.subarray(0, end)) === v.getUint32(end, true), 'CRC', 'Graph checksum mismatch')
  const list = (len, fn, max) => {
    check(len <= max, 'FORMAT', 'Too many items')
    return Array.from({ length: len }, () => fn())
  }
  const available = b[3] === 1 ? builtin.slice(0, 10) : builtin
  const name = str()
  const ops = list(
    byte(),
    () => ({
      id: str(),
      name: str(),
      params: list(byte(), () => units[byte()], 4),
      body: list(
        byte(),
        () => {
          const op = byte()
          return op ? [available[op], ...list(byte(), byte, 3)] : f64()
        },
        48,
      ),
    }),
    32,
  )
  const names = [...available, ...ops.map((d) => d.id)],
    size = u16(),
    out = u16()
  const nodes = list(
    size,
    () => {
      const n = { id: str(), label: str(), op: names[byte()], args: list(byte(), u16, 4) }
      if (n.op === 'input') {
        n.unit = units[byte()]
        n.value = f64()
      }
      const mask = byte()
      check(mask <= 3, 'FORMAT', 'Unsupported flag')
      if (mask & 1) n.lo = f64()
      if (mask & 2) n.hi = f64()
      return n
    },
    512,
  )
  check(i === end, 'FORMAT', 'Unexpected trailing data')
  for (const n of nodes) n.args = n.args.map((j) => nodes[j]?.id)
  const g = { name, ops, nodes, out: nodes[out]?.id }
  plan(g)
  return g
}
