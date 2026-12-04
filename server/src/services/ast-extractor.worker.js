// Runs the extractor off the main thread, so a slow file cannot block the API.
import { parentPort } from 'node:worker_threads'
import { extractStructure } from './ast-extractor.js'

parentPort.on('message', (job) => {
  parentPort.postMessage(extractStructure(job))
})

// Tells the main thread that the parser is loaded.
parentPort.postMessage({ ready: true })