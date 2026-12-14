import { parentPort, workerData } from 'node:worker_threads'
import { searchRows } from './lexical.js'
const { rows, query, limit } = workerData
parentPort.postMessage(searchRows(rows, query, limit))
