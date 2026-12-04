import { HEALTH_STATUS, useBackendHealth } from '../hooks/useBackendHealth.js'

const STATUS_VIEW = {
  [HEALTH_STATUS.CHECKING]: {
    label: 'Checking connection',
    hint: 'Waiting for the API to respond.',
    dot: 'animate-pulse bg-amber-400',
    text: 'text-amber-300',
  },
  [HEALTH_STATUS.CONNECTED]: {
    label: 'Backend connected',
    hint: 'The API responded successfully.',
    dot: 'bg-emerald-400',
    text: 'text-emerald-300',
  },
  [HEALTH_STATUS.UNAVAILABLE]: {
    label: 'Backend unavailable',
    hint: 'Make sure the server is running on port 5000, then check again.',
    dot: 'bg-rose-400',
    text: 'text-rose-300',
  },
}

export default function BackendStatus() {
  const { status, timestamp, recheck } = useBackendHealth()
  const view = STATUS_VIEW[status]
  const isChecking = status === HEALTH_STATUS.CHECKING

  return (
    <section
      aria-labelledby="backend-heading"
      className="rounded-xl border border-slate-800 bg-slate-900 p-5"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="backend-heading" className="text-sm font-medium text-white">
          API status
        </h2>
        <code className="rounded bg-slate-800 px-2 py-1 font-mono text-xs text-slate-400">
          GET /api/health
        </code>
      </div>

      <div role="status" className="mt-5">
        <p className={`flex items-center gap-2 font-medium ${view.text}`}>
          <span aria-hidden="true" className={`size-2.5 rounded-full ${view.dot}`} />
          {view.label}
        </p>
        <p className="mt-2 text-sm leading-6 text-slate-400">{view.hint}</p>
      </div>

      <dl className="mt-5 border-t border-slate-800 pt-4 text-sm">
        <dt className="text-slate-500">Response timestamp</dt>
        <dd className="mt-1">
          {timestamp ? (
            <>
              <time dateTime={timestamp} className="font-mono break-all text-slate-200">
                {timestamp}
              </time>
              <span className="mt-1 block text-xs text-slate-400">
                Local time: {new Date(timestamp).toLocaleString()}
              </span>
            </>
          ) : (
            <span className="text-slate-500">Not available</span>
          )}
        </dd>
      </dl>

      <button
        type="button"
        onClick={recheck}
        disabled={isChecking}
        className="mt-5 w-full cursor-pointer rounded-lg bg-cyan-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-cyan-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {isChecking ? 'Checking…' : 'Check again'}
      </button>
    </section>
  )
}