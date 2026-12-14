import { parentPort, workerData } from 'node:worker_threads'
import { bind } from './jit.js'

let execute
parentPort.on('message', ({ kernel, input, output, end }) => {
  try {
    if (kernel) execute = bind(kernel, workerData)
    execute(input, output, end)
    parentPort.postMessage(true)
  } catch {
    parentPort.postMessage(false)
  }
})
