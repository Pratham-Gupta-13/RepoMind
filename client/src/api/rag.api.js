// The server limits itself to less than this, and browsers wait about this long.
const INDEX_TIMEOUT_MS = 310 * 1000
const ASK_TIMEOUT_MS = 310 * 1000
const STATUS_TIMEOUT_MS = 15 * 1000

const UNREACHABLE = 'Could not reach the RepoMind API. Make sure the backend is running.'
const UNEXPECTED = 'The RepoMind API returned an unexpected response.'
const INDEX_STATUSES = ['not_indexed', 'complete', 'partial']

/** Sends a request and returns the JSON body. Errors carry the HTTP status. */
async function request(repositoryId, path, { method = 'GET', body, timeoutMs, timeoutMessage }) {
  let response
  let data = null

  try {
    response = await fetch(`/api/repositories/${encodeURIComponent(repositoryId)}/${path}`, {
      method,
      headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    // Read as text first, so a timeout while downloading is reported as a timeout.
    const text = await response.text()

    try {
      data = JSON.parse(text)
    } catch {
      // A non-JSON body usually comes from the Vite proxy when the backend is down.
    }
  } catch (error) {
    throw new Error(error.name === 'TimeoutError' ? timeoutMessage : UNREACHABLE, {
      cause: error,
    })
  }

  if (!response.ok || data?.success !== true) {
    const failure = new Error(data?.message ?? UNREACHABLE)
    failure.status = response.status
    throw failure
  }

  return data
}

function checkIndex(data) {
  if (!INDEX_STATUSES.includes(data.indexStatus)) throw new Error(UNEXPECTED)

  return data
}

/** Asks the server to create or replace a repository's knowledge index. */
export async function buildKnowledgeIndex(repositoryId) {
  return checkIndex(
    await request(repositoryId, 'knowledge-base/index', {
      method: 'POST',
      timeoutMs: INDEX_TIMEOUT_MS,
      timeoutMessage: 'Indexing took too long. Check the status before trying again.',
    }),
  )
}

/** The state of the index. It contains no source code. */
export async function getKnowledgeStatus(repositoryId) {
  return checkIndex(
    await request(repositoryId, 'knowledge-base/status', {
      timeoutMs: STATUS_TIMEOUT_MS,
      timeoutMessage: 'The status request timed out. Try again.',
    }),
  )
}

/** Asks a question. Resolves with the answer, its citations and retrieval details. */
export async function askRepository(repositoryId, { question, topK }) {
  const data = await request(repositoryId, 'ask', {
    method: 'POST',
    body: { question, ...(topK && { topK }) },
    timeoutMs: ASK_TIMEOUT_MS,
    timeoutMessage: 'The question took too long to answer. Try again.',
  })

  if (
    typeof data.answer !== 'string' ||
    !Array.isArray(data.citations) ||
    !data.retrieval ||
    typeof data.insufficientEvidence !== 'boolean'
  ) {
    throw new Error(UNEXPECTED)
  }

  return data
}