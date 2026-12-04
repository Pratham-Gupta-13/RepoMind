import { useRef, useState } from 'react'
import { generateTestScenarios } from '../api/test-scenarios.api.js'

const BUTTON_CLASSES =
  'mt-4 w-full cursor-pointer rounded-lg border border-cyan-600/40 bg-cyan-600/10 px-4 py-2 text-sm font-medium text-cyan-200 transition-colors hover:bg-cyan-600/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto'

const formatNumber = (value) => Number(value ?? 0).toLocaleString()

function ScenarioCard({ scenario }) {
  return (
    <article className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
      <h6 className="text-sm font-semibold text-white">{scenario.title}</h6>

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <p className="text-xs font-medium text-slate-400">Changed files</p>
          <ul className="mt-1 space-y-1">
            {scenario.relatedChangedFiles.map((path) => (
              <li key={path} className="break-all font-mono text-xs text-slate-300">{path}</li>
            ))}
          </ul>
        </div>
        <div>
          <p className="text-xs font-medium text-slate-400">Suggested existing test files</p>
          {scenario.suggestedTestFiles.length === 0 ? (
            <p className="mt-1 text-xs text-slate-500">No existing test file was identified for this scenario.</p>
          ) : (
            <ul className="mt-1 space-y-1">
              {scenario.suggestedTestFiles.map((path) => (
                <li key={path} className="break-all font-mono text-xs text-slate-300">{path}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <dl className="mt-4 space-y-3 text-sm">
        <div>
          <dt className="text-xs font-medium text-slate-400">Preconditions</dt>
          <dd className="mt-1 text-slate-200">
            <ul className="list-inside list-disc space-y-1">
              {scenario.preconditions.map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}
            </ul>
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-slate-400">Action</dt>
          <dd className="mt-1 leading-6 text-slate-200">{scenario.action}</dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-slate-400">Expected result</dt>
          <dd className="mt-1 leading-6 text-slate-200">{scenario.expectedResult}</dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-slate-400">Rationale</dt>
          <dd className="mt-1 leading-6 text-slate-200">{scenario.rationale}</dd>
        </div>
      </dl>

      <details className="mt-4 rounded-lg border border-slate-800 p-3">
        <summary className="cursor-pointer text-xs font-medium text-slate-300">
          Evidence ({scenario.evidence.length})
        </summary>
        <ul className="mt-2 space-y-2">
          {scenario.evidence.map((item) => (
            <li key={item.id} className="text-xs text-slate-400">
              <span className="break-all font-mono text-slate-300">{item.filePath}</span>
              <span> · lines {item.startLine}–{item.endLine}</span>
              {item.symbols?.length > 0 && (
                <p className="mt-1 break-words">Symbols: {item.symbols.map((symbol) => symbol.name).join(', ')}</p>
              )}
            </li>
          ))}
        </ul>
      </details>
    </article>
  )
}

export default function TestScenarioGeneration({
  repositoryId,
  base,
  maxDepth,
  hasGraph,
  comparisonKey,
  disabled,
  onBusyChange,
  onResult,
}) {
  const [resultState, setResultState] = useState({ key: '', value: null })
  const [errorState, setErrorState] = useState({ key: '', value: '' })
  const [loadingKey, setLoadingKey] = useState('')
  const latestRequest = useRef(0)

  const requestKey = JSON.stringify([repositoryId, base.trim(), maxDepth, hasGraph, comparisonKey])
  const result = resultState.key === requestKey ? resultState.value : null
  const error = errorState.key === requestKey ? errorState.value : ''
  const isLoading = loadingKey === requestKey
  const canGenerate = hasGraph && base.trim() !== '' && !disabled && !isLoading

  async function handleGenerate() {
    if (!canGenerate) return

    const key = requestKey
    const requestId = ++latestRequest.current
    setErrorState({ key, value: '' })
    setResultState({ key, value: null })
    onResult?.(null, comparisonKey)
    setLoadingKey(key)
    onBusyChange(true, key)

    try {
      const data = await generateTestScenarios(repositoryId, {
        base: base.trim(),
        maxDepth,
      })
      if (requestId !== latestRequest.current) return
      setResultState({ key, value: data })
      onResult?.(data, comparisonKey)
    } catch (requestError) {
      if (requestId !== latestRequest.current) return
      setErrorState({ key, value: requestError.message })
      onResult?.(
        { scenarioStatus: 'unavailable', unavailableReason: requestError.message, scenarios: [], limitations: [] },
        comparisonKey,
      )
    } finally {
      setLoadingKey((current) => (current === key ? '' : current))
      onBusyChange(false, key)
    }
  }

  return (
    <section className="mt-6 border-t border-slate-800 pt-5" aria-labelledby="test-scenarios-title">
      <h4 id="test-scenarios-title" className="text-sm font-medium text-white">
        AI-Assisted Test Scenario Generation
      </h4>
      <p className="mt-1 text-sm leading-6 text-slate-400">
        Generate candidate regression-test scenarios from changed source files and related test evidence.
        Scenarios are suggestions for developer review; RepoMind never executes repository code or tests.
      </p>

      {!hasGraph && (
        <p className="mt-3 text-sm text-slate-400">Build the dependency graph before generating scenarios.</p>
      )}
      {hasGraph && base.trim() === '' && (
        <p className="mt-3 text-sm text-slate-400">Enter a base reference in Change Impact first.</p>
      )}

      <button type="button" onClick={handleGenerate} disabled={!canGenerate} className={BUTTON_CLASSES}>
        {isLoading ? 'Generating scenarios…' : 'Generate Test Scenarios'}
      </button>

      {isLoading && (
        <p role="status" className="mt-3 animate-pulse text-sm text-cyan-200">
          Checking the local model and generating evidence-linked scenarios…
        </p>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-rose-300">{error}</p>}

      {result && (
        <div className="mt-4 space-y-4">
          <div role="status">
            <p className={`text-sm font-semibold ${result.scenarioStatus === 'complete' ? 'text-emerald-300' : 'text-amber-300'}`}>
              {result.scenarioStatus === 'complete' ? 'Scenario generation complete' : 'Partial scenario generation'}
            </p>
            <p className="mt-1 text-xs leading-5 text-slate-400">
              Compared {result.comparison.base.ref} with {result.comparison.head.sha.slice(0, 12)}.
              AI output is grounded in {formatNumber(result.summary.evidenceChunkCount)} source excerpts.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
              <p className="text-xs text-slate-400">Candidate scenarios</p>
              <p className="mt-1 text-xl font-semibold text-white">{formatNumber(result.summary.scenarioCount)}</p>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
              <p className="text-xs text-slate-400">Evidence excerpts</p>
              <p className="mt-1 text-xl font-semibold text-white">{formatNumber(result.summary.evidenceChunkCount)}</p>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
              <p className="text-xs text-slate-400">Existing tests linked</p>
              <p className="mt-1 text-xl font-semibold text-white">{formatNumber(result.recommendationSummary?.recommendedTestCount)}</p>
            </div>
          </div>

          {result.scenarios.length === 0 ? (
            <p className="rounded-lg border border-slate-800 p-3 text-sm text-slate-400">
              No defensible scenario could be generated from the available evidence.
            </p>
          ) : (
            <div className="space-y-3">
              {result.scenarios.map((scenario) => <ScenarioCard key={scenario.id} scenario={scenario} />)}
            </div>
          )}

          {result.notes.length > 0 && (
            <div className="rounded-lg border border-slate-800 p-3">
              <h5 className="text-xs font-semibold text-slate-300">Model notes</h5>
              <ul className="mt-2 list-inside list-disc space-y-1 text-xs leading-5 text-slate-400">
                {result.notes.map((note, index) => <li key={`${index}:${note}`}>{note}</li>)}
              </ul>
            </div>
          )}
          {result.limitations.length > 0 && (
            <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-3">
              <h5 className="text-xs font-semibold text-amber-200">Limitations</h5>
              <ul className="mt-2 list-inside list-disc space-y-1 text-xs leading-5 text-amber-100/80">
                {result.limitations.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </div>
          )}
          <p className="text-xs leading-5 text-slate-500">
            These are AI-generated candidates, not verified tests or test results. Review them and implement or run tests separately.
          </p>
        </div>
      )}
    </section>
  )
}
