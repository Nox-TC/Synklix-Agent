import test from 'node:test'
import assert from 'node:assert/strict'
import { createNeuralRuntime } from '../src/neural-runtime/index.js'

test('a rejected observation does not poison later valid observations', async (t) => {
  const runtime = createNeuralRuntime({ workers: 1 })
  t.after(() => runtime.close())
  const params = ['x', 'y']
  for (let i = 0; i < 5; i++)
    await runtime.observe('addone@1.0.0', params, { args: [i, i + 1], expect: 2 * i + 1 })
  await assert.rejects(runtime.observe('addone@1.0.0', params, { args: [5, 'oops'], expect: 11 }), {
    code: 'TYPE',
  })
  const next = await runtime.observe('addone@1.0.0', params, { args: [6, 7], expect: 13 })
  assert.equal(next.status, 'learned')
})
