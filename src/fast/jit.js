import { op, interpreter } from './plan.js'

function uint(n) {
  return n < 128 ? [n] : [(n & 127) | 128, ...uint(n >>> 7)]
}
// i32.const consumes signed LEB128 even for a positive stride.
function positive(n) {
  const bytes = uint(n)
  if (bytes.at(-1) & 64) {
    bytes[bytes.length - 1] |= 128
    bytes.push(0)
  }
  return bytes
}
function double(x) {
  const b = Buffer.allocUnsafe(8)
  b.writeDoubleLE(x)
  return [op.const, ...b]
}
const sized = (bytes) => [...uint(bytes.length), ...bytes]
const get = (slot) => [0x20, ...uint(3 + slot)]
const set = (slot) => [0x21, ...uint(3 + slot)]

// One (input byte address, output byte address, output end) -> void loop.
// All user-controlled data has already been lowered to registers and numbers.
// Only the shared arena is imported. The module cannot call back into JS.
export function emitWasm({ arity, words, constants, out }) {
  const result = arity + words.length / 4
  // prettier-ignore
  const body = [
    1, ...uint(result + 1), 0x7c, // local f64 registers
    0x03, 0x40, // loop over a non-empty range
    ...double(NaN), ...set(result), // per-row domain fault sentinel
    0x02, 0x40, // block, exited early on any nonfinite intermediate
  ]
  for (let i = 0; i < arity; i++) body.push(0x20, 0, 0x2b, 3, ...uint(i * 8), ...set(i))
  for (let i = 0; i < words.length; i += 4) {
    const code = words[i],
      a = words[i + 1],
      b = words[i + 2],
      slot = arity + i / 4
    if (code === op.const) body.push(...double(constants[a]))
    else if (code === op.select) body.push(...get(b), ...get(words[i + 3]), ...get(a), 0xaa, op.select)
    else if (code === op.eq || code === op.gt)
      body.push(...get(a), ...get(b), code, 0xb8) // i32 boolean to f64
    else if (code >= op.abs && code <= op.sqrt) body.push(...get(a), code)
    else body.push(...get(a), ...get(b), code)
    body.push(...set(slot))
    if (code === op.sqrt || (code >= op.add && code <= op.div))
      body.push(...get(slot), op.abs, ...double(Infinity), 0x63, 0x45, 0x0d, 0)
  }
  // prettier-ignore
  body.push(
    ...get(out), ...set(result), 0x0b, // end row block
    0x20, 1, ...get(result), 0x39, 3, 0, // store f64
    0x20, 0, 0x41, ...positive(arity * 8), 0x6a, 0x21, 0, // advance input
    0x20, 1, 0x41, 8, 0x6a, 0x22, 1, // advance output
    0x20, 2, 0x49, 0x0d, 0, // repeat while output < end
    0x0b, 0x0b,
  )
  // prettier-ignore
  const bytes = Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, ...sized([1, 0x60, 3, 0x7f, 0x7f, 0x7f, 0]),
    2, ...sized([1, 1, 109, 1, 109, 2, 3, 1, 16]), // m.m shared memory
    3, ...sized([1, 0]),
    7, ...sized([1, 1, 102, 0, 0]), // export f
    10, ...sized([1, ...sized(body)]),
  ])
  return bytes
}

export function compile(plan) {
  return new WebAssembly.Module(emitWasm(plan))
}

export function bind(kernel, memory) {
  if (!kernel.module) return interpreter(kernel.plan, memory)
  const { f } = new WebAssembly.Instance(kernel.module, { m: { m: memory } }).exports
  return (input, output, end) => f(input * 8, output * 8, end * 8)
}
