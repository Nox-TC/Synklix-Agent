import { Worker } from 'node:worker_threads'
import { Fault } from '../core.js'

// The scheduler owns the arena until all lanes have replied. The result
// message is also the completion barrier for a downstream stage.
export function pool(memory) {
  const lanes = new Map()
  let started = 0,
    dispatched = 0,
    installs = 0
  function start(index) {
    const thread = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: memory,
      execArgv: [],
    })
    const lane = { thread }
    started++
    lanes.set(index, lane)
    function lost() {
      if (lanes.get(index) !== lane) return
      lanes.delete(index)
      lane.active?.reject(new Fault('WORKER', 'Numeric worker stopped'))
    }
    thread.once('error', lost)
    thread.once('exit', lost)
    thread.on('message', (ok) => {
      const job = lane.active
      lane.active = null
      thread.unref()
      if (ok) job.resolve()
      else {
        lane.kernel = null
        job.reject(new Fault('WORKER', 'Numeric worker failed'))
      }
    })
    return lane
  }
  function dispatch(index, kernel, input, output, end) {
    return new Promise((resolve, reject) => {
      const lane = lanes.get(index) ?? start(index)
      const install = lane.kernel !== kernel
      lane.thread.ref()
      lane.active = { resolve, reject }
      try {
        lane.thread.postMessage({ kernel: install ? kernel : null, input, output, end })
        lane.kernel = kernel
        installs += Number(install)
        dispatched++
      } catch {
        lane.active = null
        lane.thread.unref()
        reject(new Fault('WORKER', 'Could not dispatch numeric work'))
      }
    })
  }
  async function close() {
    await Promise.all([...lanes.values()].map(({ thread }) => thread.terminate()))
    lanes.clear()
  }
  return { dispatch, close, stats: () => ({ live: lanes.size, started, dispatched, installs }) }
}
