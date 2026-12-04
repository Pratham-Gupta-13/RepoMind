const TIMEOUT_MS = 60 * 1000

const UNREACHABLE = 'Could not reach the RepoMind API. Make sure the backend is running.'
const UNEXPECTED = 'The RepoMind API returned an unexpected response.'

/** Requests evidence-based test recommendations; it never runs repository tests. */
export async function recommendTests(repositoryId, { base, maxDepth }) {
  let response
  let data = null

  try {
    response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryId)}/test-recommendations`,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ base, ...(maxDepth && { maxDepth }) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    )

    const text = await response.text()

    try {
      data = JSON.parse(text)
    } catch {
      // A non-JSON response usually means the API server or Vite proxy is unavailable.
    }
  } catch (error) {
    throw new Error(
      error.name === 'TimeoutError'
        ? 'The test recommendation analysis took too long. Try again.'
        : UNREACHABLE,
      { cause: error },
    )
  }

  if (!response.ok || data?.success !== true) {
    const failure = new Error(data?.message ?? UNREACHABLE)
    failure.status = response.status
    throw failure
  }

  if (
    !['complete', 'partial'].includes(data.recommendationStatus) ||
    !data.comparison ||
    !data.summary ||
    !data.graphCoverage ||
    !data.testCoverage ||
    !Array.isArray(data.changedTestFiles) ||
    !Array.isArray(data.recommendedTests) ||
    !Array.isArray(data.uncoveredChangedFiles) ||
    !Array.isArray(data.reasonCodes) ||
    !Array.isArray(data.limitations)
  ) {
    throw new Error(UNEXPECTED)
  }

  return data
}
