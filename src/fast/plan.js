// Fixed-width register instructions. Operand 1 of const indexes the f64 pool.
// Arithmetic opcodes double as WebAssembly encodings.
export const op = {
  const: 0x44,
  add: 0xa0,
  sub: 0xa1,
  mul: 0xa2,
  div: 0xa3,
  min: 0xa4,
  max: 0xa5,
  neg: 0x9a,
  abs: 0x99,
  sqrt: 0x9f,
  ceil: 0x9b,
  floor: 0x9c,
  trunc: 0x9d,
  eq: 0x61,
  gt: 0x64,
  select: 0x1b,
}

export function pack({ code, entry }) {
  const [arity, body, out] = code[entry]
  const words = new Uint16Array(4 * body.length)
  const constants = []
  const bool = Array(arity).fill(false)
  for (const [i, [name, value, refs]] of body.entries()) {
    if (!Object.hasOwn(op, name)) return null
    const [a, b, c] = refs
    if (name === 'const') {
      if (!Number.isFinite(value)) return null
      words[4 * i + 1] = constants.push(value) - 1
    } else {
      if (name === 'select') {
        if (!bool[a] || bool[b] !== bool[c]) return null
      } else if (name === 'eq') {
        if (bool[a] !== bool[b]) return null
      } else if (refs.some((r) => bool[r])) return null
      words.set(refs, 4 * i + 1)
    }
    words[4 * i] = op[name]
    bool.push(name === 'eq' || name === 'gt' || (name === 'select' && bool[b]))
  }
  return { arity, out, bool: bool[out], words, constants: Float64Array.from(constants) }
}

export function interpreter({ words, constants, arity, out }, memory) {
  const slots = new Float64Array(arity + words.length / 4)
  const data = new Float64Array(memory.buffer)
  function row(input) {
    for (let j = 0; j < arity; j++) slots[j] = data[input + j]
    for (let i = 0; i < words.length; i += 4) {
      const a = slots[words[i + 1]],
        b = slots[words[i + 2]]
      let v
      switch (words[i]) {
        case op.const:
          v = constants[words[i + 1]]
          break
        case op.add:
          v = a + b
          break
        case op.sub:
          v = a - b
          break
        case op.mul:
          v = a * b
          break
        case op.div:
          v = a / b
          break
        case op.min:
          v = Math.min(a, b)
          break
        case op.max:
          v = Math.max(a, b)
          break
        case op.neg:
          v = -a
          break
        case op.abs:
          v = Math.abs(a)
          break
        case op.sqrt:
          v = Math.sqrt(a)
          break
        case op.ceil:
          v = Math.ceil(a)
          break
        case op.floor:
          v = Math.floor(a)
          break
        case op.trunc:
          v = Math.trunc(a)
          break
        case op.gt:
          v = Number(a > b)
          break
        case op.eq:
          v = Number(a === b)
          break
        case op.select:
          v = a ? b : slots[words[i + 3]]
          break
        default:
          throw Error('Invalid numeric opcode')
      }
      if (!Number.isFinite(v)) return NaN
      slots[arity + (i >> 2)] = v
    }
    return slots[out]
  }
  return (input, output, end) => {
    for (; output < end; output++, input += arity) data[output] = row(input)
  }
}
