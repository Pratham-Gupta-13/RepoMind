import { Worker } from 'node:worker_threads'
import { AppError } from '../utils/app-error.js'
import { isSupportedSourcePath, parseFailure } from './ast-extractor.js'
import { fileContentService } from './file-content.service.js'
import { repositoryStore } from './repository-store.js'

export const FILE_TIMEOUT_MS = 5_000
export const MAX_DURATION_MS = 60_000
export const MAX_ITEMS_PER_FILE = 5_000
export const MAX_ITEMS_PER_REPOSITORY = 100_000

const STARTUP_TIMEOUT_MS = 30_000
const WORKER_MEMORY_LIMIT_MB = 256
const WORKER_URL = new URL('./ast-extractor.worker.js', import.meta.url)

/** Resolves with the worker's next message; rejects if it fails or takes too long. */
function nextMessage(worker, timeoutMs) {
  return new Promise((resolve, reject) => {
    function finish(settle, value) {
      clearTimeout(timer)
      worker.off('message', onMessage)
      worker.off('error', onFailure)
      worker.off('exit', onFailure)
      settle(value)
    }

    const onMessage = (message) => finish(resolve, message)
    const onFailure = () => finish(reject, new Error('The parser worker stopped.'))
    const timer = setTimeout(() => {
      const error = new Error('The parser worker timed out.')
      error.name = 'TimeoutError'
      finish(reject, error)
    }, timeoutMs)

    worker.on('message', onMessage)
    worker.on('error', onFailure)
    worker.on('exit', onFailure)
  })
}

/**
 * Parses files one at a time in a worker thread. A file that exceeds the time or
 * memory limit is reported as failed, and the next file gets a new worker.
 */
export function createWorkerRunner({ timeoutMs = FILE_TIMEOUT_MS } = {}) {
  let worker = null

  async function stop() {
    const current = worker
    worker = null
    await current?.terminate()
  }

  async function start() {
    worker = new Worker(WORKER_URL, {
      // The parser needs no environment variables, so it gets no secrets.
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_LIMIT_MB },
      // Worker output is discarded so that nothing derived from source is logged.
      stdout: true,
      stderr: true,
    })
    worker.stdout.resume()
    worker.stderr.resume()
    // Failures are handled per request; this prevents an unhandled "error" event.
    worker.on('error', () => {})

    const started = worker
    started.once('exit', () => {
      if (worker === started) worker = null
    })

    try {
      await nextMessage(worker, STARTUP_TIMEOUT_MS)
    } catch (error) {
      await stop()
      throw error
    }
  }

  return {
    async run(job) {
      if (!worker) await start()

      try {
        const reply = nextMessage(worker, timeoutMs)
        worker.postMessage(job)

        return await reply
      } catch (error) {
        await stop()

        return error.name === 'TimeoutError'
          ? parseFailure('ParseTimeout', 'Parsing exceeded the time limit for one file.')
          : parseFailure('ParserStopped', 'The file was too complex to analyze.')
      }
    },

    close: stop,
  }
}

const emptyStructure = () => ({ imports: [], exports: [], declarations: [], calls: [] })

function skipped(file, skipReason) {
  return {
    path: file.path,
    parseStatus: 'skipped',
    skipReason,
    ...(file.reason && { retrievalReason: file.reason }),
    ...emptyStructure(),
  }
}

function buildSummary(listing, files) {
  const count = (predicate) => files.filter(predicate).length
  const total = (list) => files.reduce((sum, file) => sum + file[list].length, 0)
  const unsupported = count((file) => file.skipReason === 'unsupported_type')
  const timeLimit = count((file) => file.skipReason === 'time_limit')

  return {
    selectedFileCount: listing.length,
    availableContentFileCount: listing.filter((file) => file.retrievalStatus === 'retrieved')
      .length,
    parsedFileCount: count((file) => file.parseStatus === 'parsed'),
    parseErrorCount: count((file) => file.parseStatus === 'parse_error'),
    skippedUnsupportedTypeCount: unsupported,
    skippedUnavailableCount:
      count((file) => file.parseStatus === 'skipped') - unsupported - timeLimit,
    skippedTimeLimitCount: timeLimit,
    truncatedFileCount: count((file) => file.truncated),
    importCount: total('imports'),
    exportCount: total('exports'),
    declarationCount: total('declarations'),
    callSiteCount: total('calls'),
  }
}

export function createCodeParserService({
  contentService,
  store,
  createRunner = createWorkerRunner,
  now = Date.now,
  maxDurationMs = MAX_DURATION_MS,
  maxItemsPerFile = MAX_ITEMS_PER_FILE,
  maxItemsPerRepository = MAX_ITEMS_PER_REPOSITORY,
}) {
  // Parsing is CPU-heavy, so only one run is allowed at a time.
  let isRunning = false

  const notFound = () => new AppError(404, 'Repository not found or expired. Connect it again.')

  async function parseFiles(listing, contents) {
    const runner = createRunner()
    const startedAt = now()
    let remainingItems = maxItemsPerRepository
    const files = []

    try {
      for (const file of listing) {
        if (!isSupportedSourcePath(file.path)) {
          files.push(skipped(file, 'unsupported_type'))
          continue
        }

        // Only content that passed every retrieval check is ever parsed.
        if (file.retrievalStatus !== 'retrieved') {
          files.push(skipped(file, file.retrievalStatus))
          continue
        }

        const content = contents.get(file.path)

        if (content === undefined) {
          files.push(skipped(file, 'not_retrieved'))
          continue
        }

        if (now() - startedAt >= maxDurationMs) {
          files.push(skipped(file, 'time_limit'))
          continue
        }

        const { parseStatus, truncated, error, ...structure } = await runner.run({
          filePath: file.path,
          content,
          maxItems: Math.min(maxItemsPerFile, remainingItems),
        })

        for (const list of Object.values(structure)) remainingItems -= list.length

        files.push({
          path: file.path,
          parseStatus,
          ...structure,
          ...(truncated && { truncated }),
          ...(error && { error }),
        })
      }
    } finally {
      await runner.close()
    }

    return files
  }

  async function parse(repositoryId) {
    // Read first: if the contents change from here on, the result is not saved.
    const revision = await store.getContentRevision(repositoryId)
    const listing = await contentService.listFiles(repositoryId)

    if (listing.status === 'not_started') {
      throw new AppError(409, 'Fetch the source files before parsing them.')
    }

    const contents = new Map(
      (await contentService.getContents(repositoryId)).map((file) => [file.path, file.content]),
    )
    const files = await parseFiles(listing.files, contents)
    const summary = buildSummary(listing.files, files)
    const isPartial =
      summary.parseErrorCount +
        summary.skippedUnavailableCount +
        summary.skippedTimeLimitCount +
        summary.truncatedFileCount >
      0
    const analysis = { status: isPartial ? 'partial' : 'complete', summary, files }
    const saved = await store.saveAnalysis(repositoryId, analysis, revision)

    if (!saved) {
      if (!(await store.getSnapshot(repositoryId))) throw notFound()

      throw new AppError(409, 'The source files changed during parsing. Parse them again.')
    }

    return { repositoryId, ...analysis }
  }

  return {
    /** Parses the retrieved source files and replaces any earlier analysis. */
    async parseRepository(repositoryId) {
      if (isRunning) {
        throw new AppError(409, 'Parsing is already running. Try again when it has finished.')
      }

      isRunning = true

      try {
        return await parse(repositoryId)
      } finally {
        isRunning = false
      }
    },

    /** Returns the stored analysis. It contains no source code. */
    async getAnalysis(repositoryId) {
      if (!(await store.getSnapshot(repositoryId))) throw notFound()

      const analysis = await store.getAnalysis(repositoryId)

      if (!analysis) {
        throw new AppError(404, 'No analysis is available. Parse the source files first.')
      }

      return { repositoryId, ...analysis }
    },
  }
}

export const codeParserService = createCodeParserService({
  contentService: fileContentService,
  store: repositoryStore,
})