// The server makes up to three GitHub requests of 10 seconds each.
const TIMEOUT_MS = 35_000

/**
 * Asks the RepoMind API to inspect a repository.
 * Resolves with { repository, scan } or throws an Error with a message for the user.
 */
export async function connectRepository(repositoryUrl) {
  let response
  let data = null

  try {
    response = await fetch('/api/repositories/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ repositoryUrl }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(
      error.name === 'TimeoutError'
        ? 'The request timed out. Try again.'
        : 'Could not reach the RepoMind API. Make sure the backend is running.',
      { cause: error },
    )
  }

  try {
    data = await response.json()
  } catch {
    // A non-JSON body usually comes from the Vite proxy when the backend is down.
  }

  if (!response.ok || data?.success !== true) {
    throw new Error(
      data?.message ?? 'Could not reach the RepoMind API. Make sure the backend is running.',
    )
  }

  if (!data.repository?.fullName || !Array.isArray(data.scan?.files)) {
    throw new Error('The RepoMind API returned an unexpected response.')
  }

  return { repository: data.repository, scan: data.scan }
}