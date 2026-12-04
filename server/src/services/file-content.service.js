import { createHash } from 'node:crypto'
import { AppError } from '../utils/app-error.js'
import { githubClient } from './github-api.service.js'
import { repositoryStore } from './repository-store.js'
import { MAX_FILE_SIZE_BYTES } from './repository.service.js'
import { scanForSecrets } from './secret-scan.service.js'

export const MAX_TOTAL_BYTES = 5 * 1024 * 1024
export const MAX_FILES_WITHOUT_TOKEN = 30
export const MAX_FILES_WITH_TOKEN = 250
// GitHub requests that are left unused for other work, such as connecting a repository.
export const RATE_LIMIT_BUFFER = 5
export const MAX_DURATION_MS = 4 * 60 * 1000

const NOT_RETRIEVED = 'not_retrieved'
const HASH_ALGORITHMS = { 40: 'sha1', 64: 'sha256' }
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

/** Decodes Base64 text. Returns null if its structure is invalid. */
export function decodeBase64(content) {
  if (typeof content !== 'string') return null

  const compact = content.replace(/\s+/g, '')

  // Buffer.from silently ignores bad characters, so the structure is checked first.
  if (compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) return null

  return Buffer.from(compact, 'base64')
}

/** The object ID Git gives a file: a hash of "blob <size>\0" followed by the bytes. */
export function computeGitBlobHash(bytes, algorithm) {
  return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

const invalid = (reason) => ({ status: 'invalid', reason })

/**
 * Checks a blob against the stored file metadata and decodes it.
 * Returns { status: 'retrieved', content } or { status, reason } for a rejected file.
 */
export function verifyBlob(blob, file) {
  if (file.size > MAX_FILE_SIZE_BYTES) return { status: 'too_large' }
  if (blob.encoding !== 'base64') return invalid('unsupported_encoding')

  const expectedSha = file.sha.toLowerCase()
  const algorithm = HASH_ALGORITHMS[expectedSha.length]

  if (!algorithm || blob.sha.toLowerCase() !== expectedSha) return invalid('sha_mismatch')
  if (blob.size !== file.size) return invalid('size_mismatch')

  const bytes = decodeBase64(blob.content)

  if (!bytes) return invalid('invalid_base64')
  if (bytes.length !== file.size) return invalid('size_mismatch')
  if (computeGitBlobHash(bytes, algorithm) !== expectedSha) return invalid('hash_mismatch')

  // A null byte is valid UTF-8 but marks the file as binary.
  if (bytes.includes(0)) return { status: 'binary', reason: 'null_byte' }

  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)

    return { status: 'retrieved', content }
  } catch {
    return { status: 'binary', reason: 'invalid_utf8' }
  }
}

/** Seconds to wait before another request is allowed, or 0 if one may be sent now. */
function rateLimitWaitSeconds({ remaining, reset, blockedUntil }, currentTime) {
  let waitUntil = blockedUntil ?? 0

  if (remaining !== null && remaining <= RATE_LIMIT_BUFFER && reset !== null) {
    waitUntil = Math.max(waitUntil, reset * 1000)
  }

  return Math.max(0, Math.ceil((waitUntil - currentTime) / 1000))
}

function buildSummary(results) {
  const withStatus = (status) => results.filter((result) => result.status === status)
  const notRetrievedBecause = (reason) =>
    withStatus(NOT_RETRIEVED).filter((result) => result.reason === reason).length

  return {
    selectedFileCount: results.length,
    retrievedFileCount: withStatus('retrieved').length,
    skippedSensitiveCount: withStatus('sensitive').length,
    skippedBinaryCount: withStatus('binary').length,
    skippedInvalidCount: withStatus('invalid').length,
    skippedTooLargeCount: withStatus('too_large').length,
    skippedRateLimitCount: notRetrievedBecause('rate_limit'),
    skippedFileLimitCount: notRetrievedBecause('file_limit'),
    skippedTotalSizeCount: notRetrievedBecause('total_size_limit'),
    skippedNotAttemptedCount:
      notRetrievedBecause('time_limit') + notRetrievedBecause('github_error'),
    totalBytes: withStatus('retrieved').reduce((total, result) => total + result.size, 0),
    totalSizeLimitBytes: MAX_TOTAL_BYTES,
  }
}

function stopMessage({ reason, remainingCount, maxFiles, isAuthenticated, waitSeconds, error }) {
  const files = `${remainingCount} file${remainingCount === 1 ? '' : 's'}`

  switch (reason) {
    case 'rate_limit': {
      const minutes = Math.max(1, Math.ceil(waitSeconds / 60))

      return `Stopped to stay within the GitHub rate limit, with ${files} not retrieved. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
    }
    case 'file_limit':
      return `Reached the limit of ${maxFiles} files for one retrieval. Fetch again to continue with the remaining ${files}.${
        isAuthenticated ? '' : ' A server-side GitHub token raises this limit.'
      }`
    case 'total_size_limit':
      return `Stopped before exceeding the 5 MB limit for one repository, with ${files} not retrieved.`
    case 'time_limit':
      return `Stopped at the time limit for one retrieval. Fetch again to continue with the remaining ${files}.`
    default:
      return `${error.message} Stopped with ${files} not retrieved.`
  }
}

function notFound() {
  return new AppError(404, 'Repository not found or expired. Connect it again.')
}

export function createFileContentService({
  github,
  store,
  now = Date.now,
  maxDurationMs = MAX_DURATION_MS,
}) {
  // One retrieval at a time keeps GitHub requests sequential and the quota check accurate.
  let isRunning = false

  async function requireSnapshot(repositoryId) {
    const snapshot = await store.getSnapshot(repositoryId)

    if (!snapshot) throw notFound()

    return snapshot
  }

  async function retrieve(repositoryId) {
    const { repository, scan } = await requireSnapshot(repositoryId)
    const files = (await store.getFileContents(repositoryId)) ?? []
    const previous = await store.getFileContentSummary(repositoryId)
    const previousResults = new Map(previous?.fileResults.map((r) => [r.path, r]))

    // Files with a final result from an earlier run are kept and not requested again.
    const results = scan.files.map((file) => {
      const earlier = previousResults.get(file.path)

      return earlier && earlier.status !== NOT_RETRIEVED
        ? earlier
        : { path: file.path, size: file.size, status: NOT_RETRIEVED }
    })

    const maxFiles = github.isAuthenticated ? MAX_FILES_WITH_TOKEN : MAX_FILES_WITHOUT_TOKEN
    const startedAt = now()
    let totalBytes = files.reduce((total, file) => total + file.size, 0)
    let requestCount = 0
    let responseCount = 0
    let stop = null

    // Deliberately sequential: each request is awaited before the next one starts.
    for (const [index, file] of scan.files.entries()) {
      if (results[index].status !== NOT_RETRIEVED) continue

      if (file.size > MAX_FILE_SIZE_BYTES) {
        results[index].status = 'too_large'
        continue
      }

      if (totalBytes + file.size > MAX_TOTAL_BYTES) {
        stop = { reason: 'total_size_limit' }
        break
      }

      if (requestCount >= maxFiles) {
        stop = { reason: 'file_limit' }
        break
      }

      const waitSeconds = rateLimitWaitSeconds(github.getRateLimit(), now())

      if (waitSeconds > 0) {
        stop = { reason: 'rate_limit', waitSeconds }
        break
      }

      if (now() - startedAt >= maxDurationMs) {
        stop = { reason: 'time_limit' }
        break
      }

      let blob

      try {
        requestCount += 1
        // Owner, name and SHA all come from the stored snapshot, never from the caller.
        ;({ blob } = await github.getBlob(repository.owner, repository.name, file.sha))
        responseCount += 1
      } catch (error) {
        if (!(error instanceof AppError)) throw error

        // No retries: stop at the first failure and keep what was already retrieved.
        if (error.status === 429) {
          stop = { reason: 'rate_limit', waitSeconds: error.retryAfterSeconds ?? 60 }
        } else if (responseCount > 0) {
          stop = { reason: 'github_error', error }
        } else {
          throw error
        }

        break
      }

      const { content, ...verdict } = verifyBlob(blob, file)

      if (verdict.status !== 'retrieved') {
        Object.assign(results[index], verdict)
        continue
      }

      const secretCategories = scanForSecrets(content)

      if (secretCategories.length > 0) {
        Object.assign(results[index], { status: 'sensitive', secretCategories })
        continue
      }

      results[index].status = 'retrieved'
      files.push({ ...file, content })
      totalBytes += file.size
    }

    if (stop) {
      for (const result of results) {
        if (result.status === NOT_RETRIEVED) result.reason = stop.reason
      }
    }

    const status = stop ? 'partial' : 'complete'
    const summary = buildSummary(results)
    const saved = await store.saveFileContents(repositoryId, files, {
      status,
      stopReason: stop?.reason ?? null,
      counts: summary,
      fileResults: results,
    })

    if (!saved) throw notFound()

    if (!stop) return { repositoryId, status, summary }

    return {
      repositoryId,
      status,
      stopReason: stop.reason,
      message: stopMessage({
        ...stop,
        remainingCount: results.filter((r) => r.status === NOT_RETRIEVED).length,
        maxFiles,
        isAuthenticated: github.isAuthenticated,
      }),
      ...(stop.waitSeconds && { retryAfterSeconds: stop.waitSeconds }),
      summary,
    }
  }

  return {
    /** Retrieves, verifies, screens and stores the selected files of a repository. */
    async fetchFiles(repositoryId) {
      if (isRunning) {
        throw new AppError(
          409,
          'A file retrieval is already running. Try again when it has finished.',
        )
      }

      isRunning = true

      try {
        return await retrieve(repositoryId)
      } finally {
        isRunning = false
      }
    },

    /** File metadata and retrieval status. Safe to send to the browser. */
    async listFiles(repositoryId) {
      const { scan } = await requireSnapshot(repositoryId)
      const stored = await store.getFileContentSummary(repositoryId)
      const results = new Map(stored?.fileResults.map((r) => [r.path, r]))

      return {
        repositoryId,
        status: stored?.status ?? 'not_started',
        stopReason: stored?.stopReason ?? null,
        summary: stored?.counts ?? null,
        files: scan.files.map(({ path, size, category }) => {
          const result = results.get(path)

          return {
            path,
            size,
            category,
            retrievalStatus: result?.status ?? NOT_RETRIEVED,
            ...(result?.reason && { reason: result.reason }),
            ...(result?.secretCategories && { secretCategories: result.secretCategories }),
          }
        }),
      }
    },

    /**
     * For server-side use only, for example by a future parser. Never send the
     * result to a client. Resolves to [{ path, sha, size, extension, category, content }].
     */
    async getContents(repositoryId) {
      await requireSnapshot(repositoryId)

      return (await store.getFileContents(repositoryId)) ?? []
    },
  }
}

export const fileContentService = createFileContentService({
  github: githubClient,
  store: repositoryStore,
})