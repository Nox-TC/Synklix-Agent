import { readFileSync } from 'node:fs'
import { check } from '../core.js'
import { estimate, parameterCount } from './net.js'

const { info, weights } = JSON.parse(
  readFileSync(new URL('../../models/model76/weights.json', import.meta.url)),
)
check(
  info?.version === 4 && weights?.length === parameterCount && weights.every(Number.isFinite),
  'MODEL',
  'Invalid context model weights',
)

export function modelInfo76() {
  return structuredClone(info)
}

export function predictContext76(features) {
  return estimate(features, weights, true)
}
