import { readFileSync } from 'node:fs'
import { check } from '../core.js'
import { forward, parameters, risks, vector } from './net.js'
const { info, weights } = JSON.parse(
  readFileSync(new URL('../../models/model75/weights.json', import.meta.url)),
)
check(
  info.version === 3 && weights.length === parameters && weights.every(Number.isFinite),
  'MODEL',
  'Invalid context weights',
)
export function modelInfo() {
  return structuredClone(info)
}
export function predictContext(features) {
  return risks(forward(vector(features), weights).p)
}
