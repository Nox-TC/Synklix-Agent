import { parentPort, workerData } from 'node:worker_threads'
import { createAgent } from './index.js'
import { Fault } from '../core.js'
const agent = createAgent(workerData)
let serial = Promise.resolve()
parentPort.on('message', ({ id, kind, data }) => {
  serial = serial.then(async () => {
    try {
      const result = await (kind === 'close'
        ? agent.close()
        : kind === 'observe'
          ? agent.observeJob(...data)
          : agent.run(data))
      parentPort.postMessage({ id, result })
    } catch (e) {
      parentPort.postMessage({
        id,
        error:
          e instanceof Fault
            ? { code: e.code, message: e.message }
            : { code: 'REQUEST', message: 'Cannot complete agent job' },
      })
    }
  })
})
