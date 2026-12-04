
const TIMEOUT_MS = 240_000
const UNREACHABLE = 'Could not reach the RepoMind API. Make sure the backend is running.'

/** Generate AI-assisted candidate scenarios; no repository code or tests are executed. */
export async function generateTestScenarios(repositoryId, { base, maxDepth }) {
  let response
  let data = null

  try {
    response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryId)}/test-scenarios`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ base, ...(maxDepth && { maxDepth }) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    )

    const text = await response.text()

    try {
      data = JSON.parse(text)
    } catch {
      // Do not expose an invalid response body.
    }
  } catch (error) {
    throw new Error(
      error.name === 'TimeoutError'
        ? 'Scenario generation timed out. Try again or use a smaller comparison.'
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
    !['complete', 'partial'].includes(data.scenarioStatus) ||
    !data.comparison ||
    !data.summary ||
    !Array.isArray(data.scenarios) ||
    !Array.isArray(data.notes) ||
    !Array.isArray(data.limitations) ||
    data.testsWereExecuted !== false
  ) {
    throw new Error('RepoMind returned an unexpected scenario response.')
  }

  return data
}
