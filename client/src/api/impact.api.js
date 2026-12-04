// GitHub is contacted up to three times, each with a 10 second limit.
const TIMEOUT_MS = 60 * 1000

const UNREACHABLE = 'Could not reach the RepoMind API. Make sure the backend is running.'
const UNEXPECTED = 'The RepoMind API returned an unexpected response.'

/**
 * Compares a Git reference with the commit the repository was connected at, and
 * resolves with the change impact: changed files, affected files and the import
 * chains that explain them. The result holds no source code or diffs.
 */
export async function analyzeChangeImpact(repositoryId, { base, maxDepth }) {
  let response
  let data = null

  try {
    response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryId)}/impact-analysis`,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ base, ...(maxDepth && { maxDepth }) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    )
    // Read as text first, so a timeout while downloading is reported as a timeout.
    const text = await response.text()

    try {
      data = JSON.parse(text)
    } catch {
      // A non-JSON body usually comes from the Vite proxy when the backend is down.
    }
  } catch (error) {
    throw new Error(
      error.name === 'TimeoutError' ? 'The comparison took too long. Try again.' : UNREACHABLE,
      { cause: error },
    )
  }

  if (!response.ok || data?.success !== true) {
    const failure = new Error(data?.message ?? UNREACHABLE)
    failure.status = response.status
    throw failure
  }

  const lists = [
    data.partialReasons,
    data.notices,
    data.changedFiles,
    data.affectedFiles,
    data.unresolvedReferences,
    data.unmappedFiles,
    data.circularDependencies,
  ]

  if (
    !['complete', 'partial'].includes(data.analysisStatus) ||
    !data.comparison ||
    !data.summary ||
    !data.graphCoverage ||
    !lists.every(Array.isArray)
  ) {
    throw new Error(UNEXPECTED)
  }

  return data
}