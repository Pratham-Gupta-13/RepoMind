// The server stops a retrieval after 4 minutes; this allows for its last request.
const TIMEOUT_MS = 5 * 60 * 1000

const UNREACHABLE = 'Could not reach the RepoMind API. Make sure the backend is running.'

/**
 * Asks the server to retrieve and store a repository's selected source files.
 * Resolves with the retrieval summary. File contents are never sent to the browser.
 */
export async function fetchSourceFiles(repositoryId) {
  let response
  let data = null

  try {
    response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryId)}/fetch-files`,
      {
        method: 'POST',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    )
  } catch (error) {
    throw new Error(
      error.name === 'TimeoutError' ? 'The request timed out. Try again.' : UNREACHABLE,
      { cause: error },
    )
  }

  try {
    data = await response.json()
  } catch {
    // A non-JSON body usually comes from the Vite proxy when the backend is down.
  }

  if (!response.ok || data?.success !== true) {
    throw new Error(data?.message ?? UNREACHABLE)
  }

  if (!['complete', 'partial'].includes(data.status) || !data.summary) {
    throw new Error('The RepoMind API returned an unexpected response.')
  }

  return data
}