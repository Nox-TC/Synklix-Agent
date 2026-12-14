import { check, Fault } from '../core.js'
import { sha256 } from '../store/sync.js'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { createProgramPool } from './pool.js'
const limit = 1024 * 1024
const id = (x) =>
  typeof x === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(x) && !['constructor', 'prototype'].includes(x)
const arity = new Map(
  Object.entries({
    const: 0,
    add: 2,
    sub: 2,
    mul: 2,
    div: 2,
    neg: 1,
    trunc: 1,
    floor: 1,
    ceil: 1,
    abs: 1,
    sqrt: 1,
    sin: 1,
    cos: 1,
    tan: 1,
    atan: 1,
    asin: 1,
    acos: 1,
    atan2: 2,
    exp: 1,
    log: 1,
    log2: 1,
    log10: 1,
    sign: 1,
    round: 1,
    pyMod: 2,
    bitAnd: 2,
    bitOr: 2,
    bitXor: 2,
    bitNot: 1,
    shl: 2,
    shr: 2,
    ushr: 2,
    jsLength: 1,
    startsWith: 2,
    endsWith: 2,
    includes: 2,
    when: -1,
    pow: 2,
    rem: 2,
    min: 2,
    max: 2,
    gt: 2,
    eq: 2,
    select: 3,
    get: 2,
    length: 1,
    concat: 2,
    array: -1,
    object: -1,
    map: 1,
    filter: 1,
    reduce: 2,
    repeat: 2,
    call: -1,
    io: -1,
  }),
)
const functions = new Map([
  ['map', 1],
  ['filter', 1],
  ['reduce', 2],
  ['repeat', 2],
  ['call', -1],
  ['when', -1],
])
// Both linkers use the same function operands as the lowerer. Build new
// instructions so an aliased source node is never renamed twice.
export function relinkFunction(fn, names) {
  const nodes = fn.nodes.map(([slot, op, ...args]) => {
    if (functions.has(op)) args[0] = names.get(args[0])
    return [slot, op, ...args]
  })
  return { ...fn, nodes }
}
function assert(x, why = 'Malformed program') {
  check(x, 'PROGRAM', why)
}
export function data(x, depth = 0, seen = { cells: 0 }) {
  check(depth <= 32 && ++seen.cells <= 100000, 'LIMIT', 'Data depth or item count exceeded')
  if (x === null || typeof x === 'boolean') return
  if (typeof x === 'string') return check(x.length <= limit && x.isWellFormed(), 'DATA', 'Invalid string')
  if (typeof x === 'number') return check(Number.isFinite(x), 'DOMAIN', 'Expected a finite number')
  check(
    x &&
      typeof x === 'object' &&
      (Array.isArray(x) || [null, Object.prototype].includes(Object.getPrototypeOf(x))),
    'DATA',
    'Expected a JSON value',
  )
  if (Array.isArray(x))
    check(
      x.length <= 10000 &&
        Object.keys(x).length === x.length &&
        Object.keys(x).every((k, i) => String(i) === k),
      'LIMIT',
      'Invalid array size',
    )
  for (const [k, v] of Object.entries(x)) {
    check(k.isWellFormed() && k !== '__proto__', 'DATA', 'Invalid object key')
    data(v, depth + 1, seen)
  }
}
export function bounded(x) {
  data(x)
  const s = JSON.stringify(x)
  check(Buffer.byteLength(s) <= limit, 'LIMIT', 'Exceeds 1 MiB')
  return s
}
const keys = (obj, allowed) =>
  obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => allowed.includes(k))
export function lowerProgram(program) {
  bounded(program)
  assert(keys(program, ['version', 'functions', 'entry']) && program.version === 3 && id(program.entry))
  const fs = program.functions
  assert(fs && typeof fs === 'object' && !Array.isArray(fs))
  const names = Object.keys(fs)
  assert(names.length <= 64 && names.every(id) && Object.hasOwn(fs, program.entry))
  const visiting = new Set(),
    done = new Map(),
    code = []
  let effects = false
  function compile(name) {
    assert(id(name) && Object.hasOwn(fs, name), 'Unknown function')
    if (done.has(name)) return done.get(name)
    check(!visiting.has(name), 'CYCLE', 'Recursive function')
    visiting.add(name)
    const f = fs[name]
    assert(keys(f, ['params', 'nodes', 'out']))
    const { params, nodes, out } = f
    assert(
      Array.isArray(params) &&
        params.length <= 32 &&
        params.every(id) &&
        new Set(params).size === params.length,
    )
    assert(Array.isArray(nodes) && nodes.length <= 512 && id(out))
    const slots = new Map(params.map((v, i) => [v, i]))
    const instructions = []
    for (const node of nodes) {
      assert(Array.isArray(node) && node.length >= 2)
      const [label, op, ...args] = node
      assert(id(label) && !slots.has(label) && arity.has(op), 'Bad or repeated node')
      let payload = null
      if (op === 'const' || op === 'io' || functions.has(op)) {
        assert(args.length > 0)
        payload = args.shift()
      }
      if (op === 'io') {
        assert(id(payload))
        effects = true
      }
      if (functions.has(op)) {
        const index = compile(payload)
        const n = functions.get(op)
        assert(code[index][0] === (n < 0 ? args.length - Number(op === 'when') : n), 'Wrong function arity')
        payload = index
      }
      assert(
        (arity.get(op) < 0 || args.length === arity.get(op)) &&
          args.length <= 128 &&
          args.every((k) => slots.has(k)),
        'Expected prior registers',
      )
      assert(op !== 'object' || args.length % 2 === 0, 'Expected key/value pairs')
      instructions.push([op, payload, args.map((k) => slots.get(k))])
      slots.set(label, slots.size)
    }
    assert(slots.has(out), 'Missing result')
    const index = code.push([params.length, instructions, slots.get(out)]) - 1
    visiting.delete(name)
    done.set(name, index)
    return index
  }
  const entry = compile(program.entry)
  names.forEach(compile)
  return { code, entry, effects }
}
export function encodeProgram(program) {
  lowerProgram(program)
  const payload = deflateRawSync(Buffer.from(bounded(program)))
  return Buffer.concat([Buffer.from('SKP3'), Buffer.from(sha256(payload), 'hex'), payload])
}
export function decodeProgram(bytes) {
  const b = Buffer.from(bytes)
  assert(
    b.length >= 37 && b.length < limit + 65536 && b.subarray(0, 4).toString() === 'SKP3',
    'Bad program header',
  )
  const payload = b.subarray(36)
  assert(sha256(payload) === b.subarray(4, 36).toString('hex'), 'Corrupt program')
  const { buffer, engine } = inflateRawSync(payload, { maxOutputLength: limit, info: true })
  assert(engine.bytesWritten === payload.length, 'Trailing compressed data')
  const p = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))
  lowerProgram(p)
  return p
}
const num = (x) => {
  check(Number.isFinite(x), 'TYPE', 'Expected number')
  return x
}
const list = (x) => {
  check(Array.isArray(x), 'TYPE', 'Expected array')
  return x
}
const bool = (x) => {
  check(typeof x === 'boolean', 'TYPE', 'Expected boolean')
  return x
}
function simple(op, p, args) {
  const [a, b, c] = args
  switch (op) {
    case 'const':
      return p
    case 'add':
      return num(a) + num(b)
    case 'sub':
      return num(a) - num(b)
    case 'mul':
      return num(a) * num(b)
    case 'div':
      return num(a) / num(b)
    case 'trunc':
    case 'floor':
    case 'ceil':
    case 'abs':
    case 'sqrt':
    case 'sin':
    case 'cos':
    case 'tan':
    case 'atan':
    case 'asin':
    case 'acos':
    case 'exp':
    case 'log':
    case 'log2':
    case 'log10':
    case 'sign':
    case 'round':
      return Math[op](num(a))
    case 'atan2':
      return Math.atan2(num(a), num(b))
    case 'pyMod': {
      const r = num(a) % num(b)
      if (r === 0) return b < 0 ? -0 : 0
      return r < 0 !== b < 0 ? r + b : r
    }
    case 'bitAnd':
      return num(a) & num(b)
    case 'bitOr':
      return num(a) | num(b)
    case 'bitXor':
      return num(a) ^ num(b)
    case 'bitNot':
      return ~num(a)
    case 'shl':
      return num(a) << num(b)
    case 'shr':
      return num(a) >> num(b)
    case 'ushr':
      return num(a) >>> num(b)
    case 'jsLength':
      return typeof a === 'string' ? a.length : list(a).length
    case 'startsWith':
    case 'endsWith':
    case 'includes':
      check(typeof a === 'string' && typeof b === 'string', 'TYPE', 'Expected strings')
      return a[op](b)
    case 'pow':
      return Math.pow(num(a), num(b))
    case 'rem':
      return num(a) % num(b)
    case 'min':
      return Math.min(num(a), num(b))
    case 'max':
      return Math.max(num(a), num(b))
    case 'neg':
      return -num(a)
    case 'gt':
      return num(a) > num(b)
    case 'eq':
      return a === b || isDeepStrictEqual(a, b)
    case 'select':
      return bool(a) ? b : c
    case 'array':
      return args
    case 'object': {
      const result = {}
      for (let i = 0; i < args.length; i += 2) {
        check(
          typeof args[i] === 'string' && args[i] !== '__proto__' && !Object.hasOwn(result, args[i]),
          'KEY',
          'Invalid or duplicate key',
        )
        result[args[i]] = args[i + 1]
      }
      return result
    }
    case 'length':
      return typeof a === 'string' ? [...a].length : list(a).length
    case 'concat':
      if (typeof a === 'string' && typeof b === 'string') return a + b
      return list(a).concat(list(b))
    case 'get':
      check(
        a &&
          typeof a === 'object' &&
          (Array.isArray(a) ? Number.isSafeInteger(b) : typeof b === 'string') &&
          Object.hasOwn(a, b),
        'KEY',
        'Missing key',
      )
      return a[b]
    default:
      throw new Fault('OP', 'Unknown operation')
  }
}
const vm = fileURLToPath(
  new URL(
    '../../vm/target/release/synklix-vm' + (process.platform === 'win32' ? '.exe' : ''),
    import.meta.url,
  ),
)
function native(program, args, budget) {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify({ ...program, args, budget })
    const child = execFile(vm, [], { timeout: 30000, maxBuffer: limit + 1024 }, (e, text) => {
      if (e)
        return reject(new Fault(e.code === 'ENOENT' ? 'VM_UNAVAILABLE' : 'VM', 'Rust VM rejected program'))
      try {
        const value = JSON.parse(text)
        bounded(value)
        resolve(value)
      } catch (err) {
        reject(err)
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(raw)
  })
}
function checkBudget(budget) {
  assert(Number.isSafeInteger(budget) && budget > 0 && budget <= 1000000, 'Invalid execution budget')
}
function checkBindings({ code, effects }, bindings) {
  if (effects)
    for (const [, ops] of code)
      for (const [op, p] of ops)
        if (op === 'io')
          check(
            Object.hasOwn(bindings, p) && typeof bindings[p] === 'function',
            'CAPABILITY',
            'Unbound capability',
          )
}

// Internal batch boundary. Snapshot everything before the first await and
// validate every row before dispatching work or invoking a host capability.
export function prepareBatch(source, input, budget = 200000) {
  checkBudget(budget)
  const program = structuredClone(source)
  const plan = lowerProgram(program)
  check(Array.isArray(input) && input.length <= 10000, 'LIMIT', 'Bad batch size')
  const bytes = Buffer.byteLength(bounded(input))
  const rows = structuredClone(input)
  const argc = plan.code[plan.entry][0]
  assert(
    rows.every((r) => Array.isArray(r) && r.length === argc),
    'Incorrect argument count',
  )
  return { program, plan, rows, budget, bytes }
}

// A full 10,000-row batch of straight-line 512-node functions fits. Charge
// actual calls (including loop bodies), not the maximum possible per row.
// Worker chunks of one request share both counters.
export function batchLimits() {
  const remaining = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT))
  remaining.set([6000000, 64 * limit])
  return remaining
}

export async function executeBatch({ plan, rows, budget, remaining = batchLimits() }, bindings = {}) {
  checkBindings(plan, bindings)
  const values = []
  let bytes = 0
  for (const args of rows) {
    const value = await executeRow(plan, args, 'js', budget, bindings, remaining)
    bytes += Buffer.byteLength(JSON.stringify(value))
    check(bytes <= limit, 'LIMIT', 'Batch result too large')
    // Constant records and arrays in the shared plan must not alias across rows.
    values.push(value && typeof value === 'object' ? structuredClone(value) : value)
  }
  bounded(values)
  return values
}

export async function runProgram(source, input = [], options = {}) {
  const { backend = 'js', budget = 200000, bindings = {} } = options
  assert(['js', 'rust', 'verify'].includes(backend))
  checkBudget(budget)
  const program = lowerProgram(structuredClone(source))
  const { entry, code, effects } = program
  if (backend === 'js') checkBindings(program, bindings)
  bounded(input)
  const args = structuredClone(input)
  assert(Array.isArray(args) && args.length === code[entry][0], 'Incorrect argument count')
  check(!effects || backend === 'js', 'CAPABILITY', 'External effects require the host interpreter')
  return executeRow(program, args, backend, budget, bindings)
}

async function executeRow(program, args, backend, budget, bindings, remaining) {
  const { entry, code } = program
  if (backend === 'rust') return native(program, args, budget)
  let left = budget,
    bytes = 0
  const tick = () => check(--left >= 0, 'LIMIT', 'Execution budget exceeded')
  async function call(index, params) {
    tick()
    const [, ops, out] = code[index],
      slots = [...params]
    if (remaining) {
      const cost = ops.length + 1
      check(Atomics.sub(remaining, 0, cost) >= cost, 'LIMIT', 'Batch execution budget exceeded')
    }
    for (const [op, p, refs] of ops) {
      tick()
      const xs = refs.map((k) => slots[k])
      const [a, b] = xs
      let value
      if (op === 'io') {
        check(
          Object.hasOwn(bindings, p) && typeof bindings[p] === 'function',
          'CAPABILITY',
          'Unbound capability',
        )
        value = structuredClone(await bindings[p](...structuredClone(xs)))
      } else if (op === 'call') value = await call(p, xs)
      else if (op === 'when') value = bool(a) ? await call(p, xs.slice(1)) : null
      else if (op === 'map' || op === 'filter') {
        value = []
        let accumulated = 0
        for (const item of list(a)) {
          const r = await call(p, [item])
          if (op === 'map') {
            accumulated += Buffer.byteLength(bounded(r))
            check(accumulated <= limit, 'LIMIT', 'Map result too large')
            value.push(r)
          } else if (bool(r)) value.push(item)
        }
      } else if (op === 'reduce') {
        value = b
        for (const item of list(a)) value = await call(p, [value, item])
      } else if (op === 'repeat') {
        check(Number.isInteger(a) && a >= 0 && a <= 10000, 'LIMIT', 'Invalid iteration count')
        value = b
        for (let i = 0; i < a; i++) value = await call(p, [value, i])
      } else value = simple(op, p, xs)
      if (typeof value === 'number') check(Number.isFinite(value), 'DOMAIN', 'Nonfinite result')
      else if (value !== null && typeof value !== 'boolean') {
        const size = Buffer.byteLength(bounded(value))
        bytes += size
        if (remaining)
          check(Atomics.sub(remaining, 1, size) >= size, 'LIMIT', 'Batch intermediate data budget exceeded')
      }
      check(bytes <= 16 * limit, 'LIMIT', 'Intermediate data budget exceeded')
      slots.push(value)
    }
    return slots[out]
  }
  const value = await call(entry, args)
  bounded(value)
  if (backend === 'verify') {
    const other = await native(program, args, budget)
    // A computed -0 can survive the Rust response, while an input -0 can
    // be normalized to 0 by the JSON request. Check exact equality first.
    check(
      isDeepStrictEqual(other, value) || isDeepStrictEqual(other, JSON.parse(JSON.stringify(value))),
      'PARITY',
      'VM results differ',
    )
  }
  return value
}
export async function runParallel(program, rows, { workers = 2, budget = 200000 } = {}) {
  const pool = createProgramPool({ workers })
  try {
    return await pool.run(program, rows, { budget })
  } finally {
    await pool.close()
  }
}
