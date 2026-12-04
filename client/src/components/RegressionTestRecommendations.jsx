import { useRef, useState } from 'react'
import { recommendTests } from '../api/test-recommendations.api.js'

const BUTTON_CLASSES =
  'mt-4 w-full cursor-pointer rounded-lg border border-cyan-600/40 bg-cyan-600/10 px-4 py-2 text-sm font-medium text-cyan-100 transition-colors hover:bg-cyan-600/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto'

const RELATIONSHIP_LABELS = {
  changed: 'Changed test file',
  direct: 'Direct dependency',
  transitive: 'Transitive dependency',
}

const REASON_LABELS = {
  test_file_unavailable: 'Some test files were selected but are missing from the graph.',
  test_file_unparsed: 'Some test files could not be parsed, so their imports are unknown.',
  test_dependencies_unknown: 'Some parsed test files have incomplete dependency information.',
  files_not_analyzed: 'Some source files were not fully analyzed.',
  non_literal_imports: 'Computed imports cannot be resolved deterministically.',
  alias_imports: 'Some path aliases or package-like imports cannot be mapped safely.',
  source_files_not_selected: 'The repository scan omitted some files due to its selection limits.',
  comparison_truncated: 'GitHub limited the comparison file list; some changes may be missing.',
  ambiguous_imports: 'Some imports have multiple possible targets and were not guessed.',
  depth_limit: 'The search reached the selected maximum import depth.',
  changed_source_not_mapped: 'Some changed source files are not represented in the dependency graph.',
  recommendations_truncated: 'The displayed recommendation list was limited to the first 100 results.',
  removed_path_resolution_limited:
    'Deleted and renamed code paths are matched only when Module 5 can resolve the old relative import.',
  config_files_changed:
    'Project or test-runner configuration changed. Its effect on test selection is not analyzed.',
}

const formatNumber = (value) => Number(value ?? 0).toLocaleString()

function Stat({ label, value }) {
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-3">
      <dt className="text-xs text-slate-400">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tabular-nums text-white">{formatNumber(value)}</dd>
    </div>
  )
}

function DependencyChain({ chain }) {
  return (
    <details className="mt-2 rounded-md border border-slate-800 bg-slate-950/70 p-3">
      <summary className="cursor-pointer text-xs font-medium text-slate-300 focus-visible:outline-2 focus-visible:outline-cyan-300">
        {chain.relationship === 'direct' ? 'Direct import chain' : 'Transitive import chain'}
        {' · '}
        {chain.distance} step{chain.distance === 1 ? '' : 's'}
        {chain.isTypeOnly ? ' · type-only' : ''}
      </summary>
      <ol className="mt-3 space-y-2">
        {chain.files.map((path, index) => (
          <li key={`${index}:${path}`} className="min-w-0">
            <p className="break-all font-mono text-xs text-slate-200">{path}</p>
            {index < chain.hops.length && (
              <p className="mt-1 text-xs text-slate-500">
                imports · line {chain.hops[index].line ?? 'unknown'} ·{' '}
                {chain.hops[index].statementType}
                {chain.hops[index].typeOnly ? ' · type-only' : ''}
              </p>
            )}
          </li>
        ))}
      </ol>
    </details>
  )
}

function Recommendation({ item }) {
  const relationship = RELATIONSHIP_LABELS[item.relationship] ?? item.relationship

  return (
    <li className="px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 break-all font-mono text-xs font-medium text-slate-100">
          {item.path}
        </p>
        <span
          className={`rounded-full px-2 py-1 text-[11px] font-medium ${
            item.relationship === 'direct'
              ? 'bg-emerald-500/10 text-emerald-300'
              : item.relationship === 'changed'
                ? 'bg-cyan-600/10 text-cyan-200'
                : 'bg-amber-500/10 text-amber-300'
          }`}
        >
          {relationship}
        </span>
      </div>
      <p className="mt-2 text-xs leading-5 text-slate-400">{item.recommendationReason}</p>
      {item.relatedChangedFiles.length > 0 && (
        <div className="mt-2">
          <p className="text-[11px] text-slate-500">Related changed files</p>
          <ul className="mt-1 space-y-1">
            {item.relatedChangedFiles.map((path) => (
              <li key={path} className="break-all font-mono text-xs text-slate-300">
                {path}
              </li>
            ))}
          </ul>
        </div>
      )}
      {item.dependencyChains.map((chain) => (
        <DependencyChain key={`${chain.changedPath}:${chain.files.join('>')}`} chain={chain} />
      ))}
    </li>
  )
}

function RecommendationResult({ result }) {
  const { summary, graphCoverage, testCoverage, comparison } = result
  const isComplete = result.recommendationStatus === 'complete'

  return (
    <div className="mt-4">
      {comparison?.base?.ref && (
        <p className="mb-3 break-all text-xs leading-5 text-slate-400">
          Compared <span className="font-mono text-slate-200">{comparison.base.ref}</span> with{' '}
          <span className="font-mono text-slate-200">{comparison.head?.sha?.slice(0, 7) ?? comparison.head?.ref ?? 'connected commit'}</span>
          {Number.isInteger(comparison.aheadBy) && Number.isInteger(comparison.behindBy) && (
            <> · {comparison.aheadBy} ahead · {comparison.behindBy} behind</>
          )}
        </p>
      )}
      <div role="status" className="flex flex-wrap items-center gap-2">
        <span
          className={`text-sm font-medium ${isComplete ? 'text-emerald-300' : 'text-amber-300'}`}
        >
          {isComplete ? 'Recommendation analysis complete' : 'Partial recommendation analysis'}
        </span>
        <span className="rounded-full border border-slate-700 px-2 py-0.5 text-[11px] text-slate-400">
          Tests were not executed
        </span>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Identified tests" value={summary.identifiedTestFileCount} />
        <Stat label="Parsed tests" value={summary.parsedTestFileCount} />
        <Stat label="Recommended tests" value={summary.recommendedTestCount} />
        <Stat label="Direct dependencies" value={summary.directlyRelatedTestCount} />
        <Stat label="Transitive dependencies" value={summary.transitivelyRelatedTestCount} />
        <Stat label="Changed test files" value={summary.changedTestFileCount} />
        <Stat label="Uncovered changed files" value={summary.uncoveredChangedFileCount} />
        <Stat label="Tests with unknown imports" value={testCoverage.unknownDependencyTestFileCount} />
      </dl>

      {result.reasonCodes.length > 0 && (
        <div className="mt-4 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3">
          <h5 className="text-xs font-medium text-amber-200">Coverage limitations</h5>
          <ul className="mt-2 list-disc space-y-1 pl-4 text-xs leading-5 text-amber-100/80">
            {result.reasonCodes.map((reason) => (
              <li key={reason}>{REASON_LABELS[reason] ?? reason.replaceAll('_', ' ')}</li>
            ))}
          </ul>
        </div>
      )}

      <h5 className="mt-5 text-xs font-medium text-slate-300">Recommended test files</h5>
      {result.recommendedTests.length === 0 ? (
        <p className="mt-2 text-sm leading-6 text-slate-400">
          {summary.identifiedTestFileCount === 0
            ? 'No files matching the supported test naming and directory conventions were identified in the selected repository files.'
            : 'No existing test files were connected to the changed code by the available dependency graph.'}
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-slate-800 rounded-lg border border-slate-800 bg-slate-950/50">
          {result.recommendedTests.map((item) => (
            <Recommendation key={item.path} item={item} />
          ))}
        </ul>
      )}

      {summary.isRecommendationsTruncated && (
        <p className="mt-2 text-xs text-amber-300">
          The response lists the first {formatNumber(summary.listedRecommendedTestCount)} tests.
          The count above includes all {formatNumber(summary.recommendedTestCount)} identified recommendations.
        </p>
      )}

      {result.changedTestFiles.length > 0 && (
        <>
          <h5 className="mt-5 text-xs font-medium text-slate-300">Changed test files</h5>
          <ul className="mt-2 space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
            {result.changedTestFiles.map((file, index) => (
              <li key={`${file.path}:${file.status}:${index}`} className="min-w-0">
                <p className="break-all font-mono text-xs text-slate-200">{file.path}</p>
                <p className={`mt-1 text-xs ${file.canRun ? 'text-cyan-200' : 'text-rose-300'}`}>
                  {file.canRun
                    ? 'Recommended because this test file changed.'
                    : 'This old test path was removed and cannot be run at the connected commit.'}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}

      {result.uncoveredChangedFiles.length > 0 && (
        <>
          <h5 className="mt-5 text-xs font-medium text-slate-300">Changed source files with no identified test dependency</h5>
          <ul className="mt-2 space-y-1 rounded-lg border border-slate-800 bg-slate-950/50 p-3">
            {result.uncoveredChangedFiles.map((file) => (
              <li key={`${file.path}:${file.status}`} className="min-w-0">
                <p className="break-all font-mono text-xs text-slate-300">{file.path}</p>
              </li>
            ))}
          </ul>
        </>
      )}

      <p className="mt-4 text-xs leading-5 text-slate-500">
        Module 5 graph status: {graphCoverage.status}. Recommendations are based only on the
        relationships RepoMind could establish. They are not test results and do not guarantee that
        regressions will be detected.
      </p>
    </div>
  )
}

export default function RegressionTestRecommendations({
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

  // A result belongs to exactly one repository, base, depth and graph state. Keying
  // the state means old results/errors disappear immediately when any input changes,
  // and a late response for old inputs cannot be shown as the current recommendation.
  const requestKey = JSON.stringify([repositoryId, base.trim(), maxDepth, hasGraph, comparisonKey])
  const result = resultState.key === requestKey ? resultState.value : null
  const error = errorState.key === requestKey ? errorState.value : ''
  const isLoading = loadingKey === requestKey

  const canRecommend = hasGraph && base.trim() !== '' && !disabled && !isLoading

  async function handleRecommend() {
    if (!canRecommend) return

    const requestId = ++latestRequest.current
    setErrorState({ key: requestKey, value: '' })
    setResultState({ key: requestKey, value: null })
    onResult?.(null, comparisonKey)
    setLoadingKey(requestKey)
    onBusyChange(true, requestKey)

    try {
      const recommendationResult = await recommendTests(repositoryId, {
        base: base.trim(),
        maxDepth,
      })
      if (requestId !== latestRequest.current) return
      setResultState({ key: requestKey, value: recommendationResult })
      onResult?.(recommendationResult, comparisonKey)
    } catch (requestError) {
      if (requestId !== latestRequest.current) return
      setErrorState({ key: requestKey, value: requestError.message })
      onResult?.(null, comparisonKey)
    } finally {
      setLoadingKey((current) => (current === requestKey ? '' : current))
      onBusyChange(false, requestKey)
    }
  }

  return (
    <section className="mt-6 border-t border-slate-800 pt-5" aria-labelledby="test-recommendations-title">
      <h4 id="test-recommendations-title" className="text-sm font-medium text-white">
        Regression Test Recommendations
      </h4>
      <p className="mt-1 text-sm leading-6 text-slate-400">
        Find existing test files connected to the changed code. This uses the same base reference
        and import depth above. RepoMind only recommends tests; it never executes them.
      </p>

      {!hasGraph && (
        <p className="mt-3 text-sm text-slate-400">
          Build the dependency graph before requesting test recommendations.
        </p>
      )}
      {hasGraph && base.trim() === '' && (
        <p className="mt-3 text-sm text-slate-400">
          Enter a base reference above, then request test recommendations.
        </p>
      )}

      <button
        type="button"
        onClick={handleRecommend}
        disabled={!canRecommend}
        className={BUTTON_CLASSES}
      >
        Recommend Tests
      </button>

      {error && (
        <p role="alert" className="mt-3 text-sm text-rose-300">
          {error}
        </p>
      )}

      <p role="status" className="mt-2 text-sm text-amber-300">
        {isLoading && <span className="animate-pulse">Comparing changes and tracing test imports…</span>}
      </p>

      {result && <RecommendationResult result={result} />}
    </section>
  )
}
