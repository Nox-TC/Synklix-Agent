import { parentPort } from 'node:worker_threads'
import { executeBatch } from './core.js'
import { check } from '../core.js'

parentPort.on('message', async (batch) => {
  try {
    check(!batch.plan.effects, 'CAPABILITY', 'Worker cannot run effects')
    parentPort.postMessage({ values: await executeBatch(batch) })
  } catch (e) {
    parentPort.postMessage({ error: { code: e.code, message: e.message } })
  }
})
