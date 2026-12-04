import { useState } from 'react'
import { connectRepository } from '../api/repositories.api.js'

export default function RepositoryConnectForm({ onConnected }) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  async function handleSubmit(event) {
    event.preventDefault()

    if (isLoading) return

    const repositoryUrl = url.trim()

    if (!repositoryUrl) {
      setError('Enter a GitHub repository URL.')
      return
    }

    setError('')
    setIsLoading(true)

    try {
      onConnected(await connectRepository(repositoryUrl))
    } catch (requestError) {
      setError(requestError.message)
      setIsLoading(false)
    }
  }

  return (
    <section
      aria-labelledby="repository-heading"
      className="rounded-xl border border-dashed border-slate-700 bg-slate-900/40 px-5 py-10 sm:px-8"
    >
      <div className="mx-auto max-w-lg">
        <h2 id="repository-heading" className="text-lg font-medium text-white">
          No repository connected
        </h2>
        <p className="mt-2 text-sm leading-6 text-slate-400">
          Enter a public github.com repository to inspect its file tree. File contents are
          downloaded only if you ask for them afterwards.
        </p>

        <form onSubmit={handleSubmit} noValidate className="mt-6">
          <label htmlFor="repository-url" className="text-sm font-medium text-slate-300">
            Repository URL
          </label>
          <input
            id="repository-url"
            type="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value)
              setError('')
            }}
            readOnly={isLoading}
            placeholder="https://github.com/owner/repository"
            autoComplete="off"
            spellCheck="false"
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'repository-url-error' : undefined}
            className="mt-2 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 placeholder:text-slate-600 focus:border-cyan-600 focus:outline-2 focus:outline-cyan-600/40 aria-invalid:border-rose-500"
          />

          {error && (
            <p id="repository-url-error" role="alert" className="mt-2 text-sm text-rose-300">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={isLoading}
            className="mt-4 w-full cursor-pointer rounded-lg bg-cyan-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-cyan-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
          >
            Connect repository
          </button>

          <p role="status" className="mt-3 min-h-5 text-sm text-amber-300">
            {isLoading && (
              <span className="animate-pulse">
                Inspecting repository… this can take a few seconds.
              </span>
            )}
          </p>
        </form>
      </div>
    </section>
  )
}