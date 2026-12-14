import { isDeepStrictEqual as equal } from 'node:util'
import { check, Fault } from '../core.js'
import { bounded, lowerProgram, runProgram } from '../program/core.js'
import { validateExamples } from '../os/solve.js'
import { sha256 } from '../store/sync.js'

// An object such as {"$f64":"-0"} is legal user data. Never use a sentinel
// object to encode signed zero in identities, proofs or persistent code.
export const encode = (x) => JSON.stringify(x, (_, v) => (Object.is(v, -0) ? JSON.rawJSON('-0') : v))
export const digest = (x) => sha256(encode(x))

export function analyze(program) {
  const { entry, code, effects } = lowerProgram(program)
  check(!effects, 'CAPABILITY', 'Learning requires a pure program')
  // lowerProgram compiles the entire reachable call graph before entry.
  // Include all instructions, even dead results (their evaluation can fail).
  const reachable = code.slice(0, entry + 1)
  for (const [, body] of reachable)
    for (const [op, , refs] of body) if (['add', 'mul', 'max', 'min'].includes(op)) refs.sort((a, b) => a - b)
  const [arity, body, out] = code[entry]
  const read = new Set([out])
  for (const [, , refs] of body) for (const r of refs) if (r < arity) read.add(r)
  return {
    arity,
    shape: digest(['skp3-js', reachable]),
    inputs: (args) => args.filter((_, i) => read.has(i)),
  }
}

export function retain(map, key, value, limit) {
  if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value)
  map.set(key, value)
}

export function createProofs() {
  const proofs = new Set()
  const counts = { executed: 0, reused: 0 }
  async function verify({ program, checks }) {
    const { shape, arity, inputs } = analyze(program)
    bounded(checks)
    validateExamples(checks, arity, 1)
    let passed = 0,
      reused = 0,
      executed = 0
    const failed = (detail) => ({ verified: false, passed, reused, executed, failed: detail })
    for (const { args, expect } of checks) {
      const key = digest([shape, inputs(args), expect])
      if (proofs.has(key)) {
        counts.reused++
        reused++
      } else {
        counts.executed++
        executed++
        let actual
        try {
          actual = await runProgram(program, args, { budget: 20000 })
        } catch (e) {
          if (!(e instanceof Fault)) throw e
          return failed({ args, expect, error: e.code })
        }
        if (!equal(actual, expect)) return failed({ args, expect, actual })
        if (proofs.size >= 4096) proofs.delete(proofs.values().next().value)
        proofs.add(key)
      }
      passed++
    }
    return { verified: true, passed, reused, executed }
  }
  return { verify, stats: () => ({ ...counts, proofs: proofs.size }), clear: () => proofs.clear() }
}
