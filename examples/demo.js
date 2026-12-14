import { createFlightRecorder, createCodingTeam } from 'synklix-agent'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const temp = mkdtempSync(join(tmpdir(), 'coding-'))
const root = join(temp, 'app')
mkdirSync(root)
writeFileSync(join(root, 'basket.js'), 'export function total(items){return items.reduce((x,y)=>x+y,0)}\n')
const recorder = createFlightRecorder({ origin: 'synthetic' })
const team = createCodingTeam({ repository: { root, directory: join(temp, 'index') }, recorder })
try {
  const a = team.connect(),
    b = team.connect()
  const initial = await a.run({ op: 'select-source', query: 'Where is total defined?' })
  console.log(initial.text)
  await a.run({ op: 'ack-source', id: initial.id })
  const delta = await a.run({ op: 'read-source', base: initial.id, path: 'basket.js', start: 1, end: 1 })
  const separate = await b.run({ op: 'select-source', query: 'Find the definition of total' })
  console.log({
    initial: initial.tokens,
    delta: delta.tokens,
    secondClient: separate.tokens,
    cached: separate.cacheHit,
  })
  console.log(team.analysis())
} finally {
  team.close()
  recorder.close()
  rmSync(temp, { recursive: true, force: true })
}
