const TIMEOUT_MS = 60 * 1000

const UNREACHABLE = 'Could not reach the RepoMind API. Make sure the backend is running.'

/**
 * Asks the server to build a repository's dependency graph from its code analysis.
 * Resolves with the graph. It contains no source code.
 */
export async function buildDependencyGraph(repositoryId) {
  let response
  let data = null

  try {
    response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryId)}/dependency-graph/build`,
      {
        method: 'POST',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    )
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

  const lists = [data.nodes, data.edges, data.externalDependencies, data.circularDependencies]

  if (
    !['complete', 'partial'].includes(data.status) ||
    !data.summary ||
    !lists.every(Array.isArray)
  ) {
    throw new Error('The RepoMind API returned an unexpected response.')
  }

  return data
}