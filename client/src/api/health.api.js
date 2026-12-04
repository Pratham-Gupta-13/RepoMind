const TIMEOUT_MS = 5000

/**
 * Requests the API health report.
 * Throws on network errors, timeouts, HTTP errors and unexpected response bodies.
 */
export async function fetchHealth(signal) {
  const response = await fetch('/api/health', {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  })

  if (!response.ok) {
    throw new Error(`Health check failed with HTTP ${response.status}`)
  }

  const data = await response.json()

  if (
    data?.success !== true ||
    data.status !== 'ok' ||
    Number.isNaN(Date.parse(data.timestamp))
  ) {
    throw new Error('Health check returned an unexpected response')
  }

  return data
}