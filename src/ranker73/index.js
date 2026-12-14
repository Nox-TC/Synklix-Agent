import { readFileSync } from 'node:fs'
import { describeQuery, describeWindow, features, forward } from './features.js'

const model = JSON.parse(readFileSync(new URL('../../models/ranker73/weights.json', import.meta.url), 'utf8'))

// Relative relevance for ordering candidates. No prompt or source retention.
export function scoreWindow(query, window) {
  const vector = features(describeQuery(query), describeWindow(window))
  return forward(vector, model).score
}
