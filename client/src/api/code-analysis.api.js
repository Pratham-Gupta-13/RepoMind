// The server stops starting new files after 1 minute; this allows for startup and the last file.
const TIMEOUT_MS = 2 * 60 * 1000

const UNREACHABLE = 'Could not reach the RepoMind API. Make sure the backend is running.'

/**
 * Asks the server to parse a repository's retrieved source files.
 * Resolves with the structural analysis. It contains no source code.
 */
export async function parseSourceCode(repositoryId) {
  let response
  let data = null

  try {
    response = await fetch(`/api/repositories/${encodeURIComponent(repositoryId)}/parse`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    // Read as text first, so a timeout while downloading is reported as a timeout.
    const body = await response.text()

    try {
      data = JSON.parse(body)
    } catch {
      // A non-JSON body usually comes from the Vite proxy when the backend is down.
    }
  } catch (error) {
    throw new Error(
      error.name === 'TimeoutError' ? 'The request timed out. Try again.' : UNREACHABLE,
      { cause: error },
    )
  }

  if (!response.ok || data?.success !== true) {
    throw new Error(data?.message ?? UNREACHABLE)
  }

  if (
    !['complete', 'partial'].includes(data.status) ||
    !data.summary ||
    !Array.isArray(data.files)
  ) {
    throw new Error('The RepoMind API returned an unexpected response.')
  }

  return data
}