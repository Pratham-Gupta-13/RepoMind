import { useState } from 'react'
import AppHeader from './components/AppHeader.jsx'
import BackendStatus from './components/BackendStatus.jsx'
import RepositoryConnectForm from './components/RepositoryConnectForm.jsx'
import RepositoryOverview from './components/RepositoryOverview.jsx'

export default function App() {
  // { repository, scan } once a repository has been inspected, otherwise null.
  const [connection, setConnection] = useState(null)

  return (
    <div className="flex min-h-dvh flex-col">
      <AppHeader />

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-7 sm:px-6 lg:px-8">
        <div className="mb-7 flex flex-col gap-5 border-b border-slate-800 pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-3xl">
            <p className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-cyan-300">
              Repository intelligence · local first
            </p>
            <h1 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">
              Understand the code before it changes.
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-400">
              Inspect a public repository, trace imports, ask evidence-backed questions, and plan regression coverage from one workspace.
            </p>
          </div>
          <ol aria-label="Analysis workflow" className="flex flex-wrap gap-2 text-xs text-slate-400">
            {['Connect', 'Inspect', 'Analyze', 'Export'].map((step, index) => (
              <li key={step} className="flex items-center gap-2 rounded-md border border-slate-800 bg-slate-900/70 px-2.5 py-1.5">
                <span className="font-mono text-cyan-300">0{index + 1}</span>{step}
              </li>
            ))}
          </ol>
        </div>

        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
          <div className="min-w-0">
            {connection ? (
              <RepositoryOverview
                repository={connection.repository}
                scan={connection.scan}
                onReset={() => setConnection(null)}
              />
            ) : (
              <RepositoryConnectForm onConnected={setConnection} />
            )}
          </div>
          <BackendStatus />
        </div>
      </main>
    </div>
  )
}
