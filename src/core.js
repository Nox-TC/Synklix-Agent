// Synklix. Pure, finite f64 dataflow. All references are stable IDs.
export const units = ['num', 'credits', 'pct', 'qty']
export const builtin = [
  'input',
  'add',
  'sub',
  'mul',
  'div',
  'min',
  'max',
  'abs',
  'sqrt',
  'ratio',
  'gt',
  'choose',
]
export const arity = (op) =>
  op === 'input' ? 0 : op === 'choose' ? 3 : ['abs', 'sqrt', 'ratio'].includes(op) ? 1 : 2
export class Fault extends Error {
  constructor(code, message, at = {}) {
    super(message)
    Object.assign(this, { code, ...at })
  }
  toJSON() {
    return { code: this.code, message: this.message, ...this }
  }
}
export function check(ok, code, message, at) {
  if (!ok) throw new Fault(code, message, at)
}
const obj = (x) => x && typeof x === 'object' && !Array.isArray(x)
const validID = (id) => typeof id === 'string' && /^[a-z][a-z0-9_]{0,30}$/.test(id)
function fields(x, allowed, at) {
  check(
    obj(x) && Object.keys(x).every((k) => allowed.includes(k)),
    'SCHEMA',
    'Unknown field or invalid record',
    at,
  )
}
function title(s) {
  return typeof s === 'string' && s.trim() && s.length <= 60 && s.isWellFormed() && !/[\x00-\x1f]/.test(s)
}
function infer(op, args, at) {
  const [a, b] = args
  if (op === 'gt' && a === b) return 'num'
  if (op === 'choose' && a === 'num' && b === args[2]) return b
  if (op === 'ratio' && a === 'pct') return 'num'
  if (op === 'abs') return a
  if (op === 'sqrt' && a === 'num') return a
  if (
    op === 'mul' &&
    (a === 'num' || b === 'num' || (a === 'qty' && b === 'credits') || (b === 'qty' && a === 'credits'))
  )
    return a === 'num' || (a === 'qty' && b !== 'num') ? b : a
  if (op === 'div' && a === b) return 'num'
  if (op === 'div' && (b === 'num' || (a === 'credits' && b === 'qty'))) return a
  if (['add', 'sub', 'max', 'min'].includes(op) && a === b) return a
  throw new Fault('UNIT', 'Incompatible units for ' + op + ' (' + args.join(', ') + ')', at)
}
function signature(d) {
  const at = { op: d?.id }
  fields(d, ['id', 'name', 'params', 'body'], at)
  check(validID(d.id) && !builtin.includes(d.id) && title(d.name), 'DIALECT', 'Invalid operation name', at)
  check(
    Array.isArray(d.params) &&
      d.params.length >= 1 &&
      d.params.length <= 4 &&
      d.params.every((x) => units.includes(x)) &&
      Array.isArray(d.body) &&
      d.body.length >= 1 &&
      d.body.length <= 48,
    'DIALECT',
    'Expected 1–4 parameters and 1–48 instructions',
    at,
  )
  const slots = [...d.params]
  for (const row of d.body) {
    if (Number.isFinite(row)) {
      slots.push('num')
      continue
    }
    check(
      Array.isArray(row) &&
        builtin.slice(1).includes(row[0]) &&
        row.length === 1 + arity(row[0]) &&
        row.slice(1).every((i) => Number.isInteger(i) && i >= 0 && i < slots.length),
      'DIALECT',
      'Invalid operation body',
      { ...at, slot: slots.length },
    )
    slots.push(
      infer(
        row[0],
        row.slice(1).map((i) => slots[i]),
        at,
      ),
    )
  }
  return slots.at(-1)
}
export function plan(g) {
  fields(g, ['name', 'nodes', 'ops', 'out'])
  check(
    title(g.name) &&
      Array.isArray(g.nodes) &&
      g.nodes.length >= 1 &&
      g.nodes.length <= 512 &&
      Array.isArray(g.ops) &&
      g.ops.length <= 32,
    'GRAPH',
    'Provide a name, 1–512 nodes and up to 32 operations',
  )
  const ops = new Map(),
    types = new Map(),
    nodes = new Map()
  for (const d of g.ops) {
    const type = signature(d)
    check(!ops.has(d.id), 'DUPLICATE', 'Duplicate operation name', { op: d.id })
    ops.set(d.id, d)
    types.set(d.id, type)
  }
  for (const n of g.nodes) {
    const at = { node: n?.id }
    fields(n, ['id', 'label', 'op', 'args', 'value', 'unit', 'lo', 'hi'], at)
    check(validID(n.id) && !nodes.has(n.id), 'ID', 'Use a unique lowercase ID starting with a letter', at)
    check(title(n.label), 'LABEL', 'Enter a label up to 60 characters long', at)
    check(builtin.includes(n.op) || ops.has(n.op), 'OP', 'Unknown operation', at)
    const size = ops.get(n.op)?.params.length ?? arity(n.op)
    check(
      Array.isArray(n.args) && n.args.length === size && n.args.every(validID),
      'ARITY',
      'Expected input count of ' + size,
      at,
    )
    check(
      n.op === 'input'
        ? Number.isFinite(n.value) && units.includes(n.unit)
        : n.value === undefined && n.unit === undefined,
      'INPUT',
      'Inputs require a number and a unit. Omit both on computed nodes',
      at,
    )
    check(
      [n.lo, n.hi].every((x) => x == null || Number.isFinite(x)) &&
        (n.lo == null || n.hi == null || n.lo <= n.hi),
      'BOUNDS',
      'Check the contract bounds',
      at,
    )
    nodes.set(n.id, n)
  }
  check(nodes.has(g.out), 'OUTPUT', 'Select an existing output')
  const active = new Set(),
    visiting = new Set(),
    depth = new Map(),
    unit = new Map(),
    levels = []
  function visit(id, live) {
    if (live) active.add(id)
    if (depth.has(id)) return depth.get(id)
    check(!visiting.has(id), 'CYCLE', 'Cycle detected at ' + id, { node: id })
    visiting.add(id)
    const n = nodes.get(id),
      at = { node: id }
    const k =
      1 +
      Math.max(
        -1,
        ...n.args.map((dep) => {
          check(nodes.has(dep), 'REF', 'Missing node ' + dep, { ...at, ref: dep })
          return visit(dep, live)
        }),
      )
    const args = n.args.map((x) => unit.get(x)),
      d = ops.get(n.op)
    if (d)
      check(
        d.params.every((u, i) => u === args[i]),
        'UNIT',
        'Expected units ' + d.params.join(', '),
        { ...at, actual: args },
      )
    unit.set(id, d ? types.get(n.op) : n.op === 'input' ? n.unit : infer(n.op, args, at))
    visiting.delete(id)
    depth.set(id, k)
    if (live) (levels[k] ??= []).push(n)
    return k
  }
  visit(g.out, true)
  for (const id of nodes.keys()) visit(id, false)
  return { nodes, ops, unit, depth, levels, active }
}

// A batch either validates in full or leaves its source untouched.
export function patch(graph, batch) {
  check(
    Array.isArray(batch) && batch.length > 0 && batch.length <= 1024,
    'PATCH',
    'Expected a nonempty array of edits',
  )
  const g = structuredClone(graph)
  for (const [index, p] of batch.entries()) {
    check(Array.isArray(p) && p.length >= 2, 'PATCH', 'Invalid command', { index })
    const [cmd, id, key, val] = p,
      i = g.nodes.findIndex((n) => n?.id === id)
    if (
      cmd === 'set' &&
      p.length === 4 &&
      ['value', 'label', 'args', 'unit', 'lo', 'hi', 'op'].includes(key) &&
      i >= 0
    )
      g.nodes[i][key] = val
    else if (cmd === 'put' && p.length === 2 && obj(id)) {
      const j = g.nodes.findIndex((n) => n.id === id.id)
      g.nodes[j < 0 ? g.nodes.length : j] = structuredClone(id)
    } else if (cmd === 'del' && i >= 0 && p.length === 2) g.nodes.splice(i, 1)
    else if (cmd === 'out' && p.length === 2) g.out = id
    else if (cmd === 'name' && p.length === 2) g.name = id
    else if (cmd === 'def' && p.length === 2 && obj(id)) {
      const j = g.ops.findIndex((d) => d.id === id.id)
      g.ops[j < 0 ? g.ops.length : j] = structuredClone(id)
    } else throw new Fault('PATCH', 'Check the command and node ID', { index })
  }
  plan(g)
  return g
}

// Each pure operator lowers to a tiny Wasm module. One f64 local per SSA slot.
const opcodes = { add: 0xa0, sub: 0xa1, mul: 0xa2, div: 0xa3, min: 0xa4, max: 0xa5, abs: 0x99, sqrt: 0x9f }
function leb(v) {
  return v < 128 ? [v] : [(v & 127) | 128, ...leb(v >>> 7)]
}
function section(id, bytes) {
  return [id, ...leb(bytes.length), ...bytes]
}
export function compile(d) {
  const count = d.params.length,
    code = [1, d.body.length, 0x7c]
  for (const [j, row] of d.body.entries()) {
    if (typeof row === 'number') {
      const buf = new DataView(new ArrayBuffer(8))
      buf.setFloat64(0, row, true)
      code.push(0x44, ...new Uint8Array(buf.buffer))
    } else {
      const operands = row[0] === 'choose' ? [row[2], row[3], row[1]] : row.slice(1)
      for (const i of operands) code.push(0x20, i)
      if (row[0] === 'ratio') code.push(0x44, 0, 0, 0, 0, 0, 0, 89, 64, 0xa3)
      else if (row[0] === 'gt')
        code.push(0x64, 0xb7) // f64.gt, f64.convert_i32_s
      else if (row[0] === 'choose') code.push(0x44, 0, 0, 0, 0, 0, 0, 0, 0, 0x62, 0x1b)
      else code.push(opcodes[row[0]])
    }
    code.push(0x21, count + j)
  }
  code.push(0x20, count + d.body.length - 1, 0x0b)
  return Uint8Array.from([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [1, 0x60, count, ...Array(count).fill(0x7c), 1, 0x7c]),
    ...section(3, [1, 0]),
    ...section(7, [1, 1, 102, 0, 0]),
    ...section(10, [1, ...leb(code.length), ...code]),
  ])
}
const functions = {
  add: (a, b) => a + b,
  sub: (a, b) => a - b,
  mul: (a, b) => a * b,
  div: (a, b) => a / b,
  gt: (a, b) => Number(a > b),
  choose: (flag, a, b) => (flag !== 0 ? a : b),
  ratio: (x) => x / 100,
  max: Math.max,
  min: Math.min,
  abs: Math.abs,
  sqrt: Math.sqrt,
}
const kernels = new Map()
const cacheKey = (x) => JSON.stringify(x, (_, v) => (Object.is(v, -0) ? '~negativeZero' : v))
export function calculate({ d, args, wasm }) {
  if (wasm) {
    const key = cacheKey(d.body) + '/' + args.length
    if (!kernels.has(key)) {
      if (kernels.size >= 128) kernels.clear()
      kernels.set(key, new WebAssembly.Instance(new WebAssembly.Module(compile(d))).exports.f)
    }
    return kernels.get(key)(...args)
  }
  const slots = [...args]
  for (const row of d.body)
    slots.push(typeof row === 'number' ? row : functions[row[0]](...row.slice(1).map((i) => slots[i])))
  return slots.at(-1)
}
export const canWasm = () => {
  try {
    return (
      typeof WebAssembly !== 'undefined' &&
      WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    )
  } catch {
    return false
  }
}
export function validateValue(n, v, level) {
  const at = { node: n.id, level }
  check(Number.isFinite(v), 'DOMAIN', 'Invalid result for “' + n.label + '”', at)
  check(
    (n.lo == null || v >= n.lo) && (n.hi == null || v <= n.hi),
    'CONTRACT',
    n.label + ' is outside the range ' + (n.lo ?? '−∞') + ' … ' + (n.hi ?? '+∞'),
    { ...at, value: v, min: n.lo ?? null, max: n.hi ?? null },
  )
}

export async function execute(
  g,
  { cache = new Map(), wasm = canWasm(), pool = null, parallel = 'auto' } = {},
) {
  const p = plan(g),
    next = new Map(),
    trace = []
  let workers = 0
  for (const [level, nodes] of p.levels.entries()) {
    const jobs = nodes.map((n) => {
      const args = n.args.map((id) => next.get(id).value)
      const d = p.ops.get(n.op) ?? { params: args.map(() => 'num'), body: [[n.op, ...args.map((_, i) => i)]] }
      const key = cacheKey([n.op, n.args, n.value, args, d.body, p.unit.get(n.id), wasm])
      const old = cache.get(n.id)
      return { n, d, args, key, hit: old?.key === key, old }
    })
    const pending = jobs.filter((j) => !j.hit && j.n.op !== 'input')
    const multi =
      pool &&
      pending.length > 1 &&
      (parallel === 'on' || (parallel === 'auto' && pending.reduce((a, j) => a + j.d.body.length, 0) >= 256))
    const values = await Promise.all(
      jobs.map(({ n, d, args, hit, old }) => {
        if (hit) return old.value
        if (n.op === 'input') return n.value
        if (multi) {
          workers++
          return pool({ d, args, wasm })
        }
        return calculate({ d, args, wasm })
      }),
    )
    jobs.forEach(({ n, key, hit }, i) => {
      const v = values[i]
      validateValue(n, v, level)
      next.set(n.id, { key, value: v })
      trace.push({
        id: n.id,
        level,
        value: v,
        unit: p.unit.get(n.id),
        status: hit ? 'cached' : n.op === 'input' ? 'input' : multi ? 'worker' : 'computed',
      })
    })
  }
  return {
    output: g.out,
    value: next.get(g.out).value,
    unit: p.unit.get(g.out),
    backend: wasm ? 'Wasm' : 'JS',
    workers,
    trace,
    cache: next,
    plan: p,
  }
}
export function listing(g) {
  const p = plan(g)
  const lines = g.ops.map((d) => {
    const params = d.params.map((u, i) => '$' + i + ':' + u)
    return (
      'def ' +
      d.id +
      '(' +
      params.join(', ') +
      ') {\n' +
      d.body
        .map(
          (row, i) =>
            '  $' +
            (i + params.length) +
            ' = ' +
            (typeof row === 'number'
              ? row
              : row[0] +
                '(' +
                row
                  .slice(1)
                  .map((x) => '$' + x)
                  .join(', ') +
                ')'),
        )
        .join('\n') +
      '\n}\n'
    )
  })
  for (const n of p.levels.flat()) {
    lines.push(
      n.id +
        ':' +
        p.unit.get(n.id) +
        ' = ' +
        (n.op === 'input' ? n.value : n.op + '(' + n.args.join(', ') + ')') +
        (n.lo != null || n.hi != null ? ' in [' + (n.lo ?? '-inf') + ', ' + (n.hi ?? 'inf') + ']' : ''),
    )
  }
  return [...lines, 'return ' + g.out].join('\n')
}
