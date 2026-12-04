import { useLayoutEffect, useRef, useState } from 'react'
import { analyzeChangeImpact } from '../api/impact.api.js'
import { createOperationTracker, isCurrentAnalysisRequest } from '../lib/analysis-request-state.js'
import RegressionTestRecommendations from './RegressionTestRecommendations.jsx'
import TestScenarioGeneration from './TestScenarioGeneration.jsx'
import ImpactReport from './ImpactReport.jsx'

const MAX_LISTED = 100
const MAX_REFERENCE_LENGTH = 200
const DEPTH_CHOICES = [3, 5, 10, 20, 50]
const DEFAULT_DEPTH = 10

const BUTTON_CLASSES =
  'mt-4 w-full cursor-pointer rounded-lg bg-cyan-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-cyan-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto'

const PARTIAL_REASONS = {
  files_not_analyzed: 'Some code files were not fully analyzed, so what they import is unknown.',
  non_literal_imports: 'Some imports use computed module names, so their targets are unknown.',
  alias_imports: 'Some imports use path aliases (such as @/ or #), which are not resolved.',
  source_files_not_selected:
    'Some source files were left out of the dependency graph (too large or over the file limit).',
  unmapped_source_files: 'Some changed source files are not in the dependency graph.',
  comparison_truncated: 'GitHub lists at most 300 changed files, so some changes may be missing.',
  invalid_paths: 'Some changed paths that GitHub reported were unusable and were left out.',
  unknown_file_status:
    'GitHub reported a kind of change that RepoMind does not know. It was treated as a modification.',
  ambiguous_imports:
    'Some imports could mean either a changed file or another file, so they were not counted.',
  depth_limit: 'The search stopped at the depth limit, so deeper importers may exist.',
  graph_mismatch: 'A deleted file is still in the dependency graph, so the graph may not match.',
}

const NOTICES = {
  no_changes: 'The comparison contains no changed files.',
  config_files_changed:
    'Configuration files such as package.json or tsconfig.json changed. Their effect on other files is not traced.',
  removed_paths_importers_unknown:
    'Files that imported a deleted or renamed path and were updated in the same change appear as changed files, but RepoMind has no graph of the base commit and cannot show what they imported before.',
  head_behind_base:
    'The base is newer than the head, so GitHub reports no changes made on the head.',
}

const UNMAPPED_REASONS = {
  unsupported_file_type: 'Not a JavaScript or TypeScript file',
  not_selected: 'A source file that is not in the dependency graph',
}

const CHANGE_LABELS = {
  changed: 'changed',
  added: 'added',
  deleted: 'deleted',
  renamed_from: 'renamed (old path)',
  unmapped: 'changed (not in the graph)',
}

const STATUS_STYLES = {
  added: 'text-emerald-300',
  modified: 'text-sky-300',
  deleted: 'text-rose-300',
  renamed: 'text-amber-300',
}

const GRAPH_LABELS = {
  mapped: 'In the graph',
  unmapped: 'Not in the graph',
  removed: 'Removed',
}

const formatNumber = (value) => value.toLocaleString()
const formatCount = (count, noun) => `${formatNumber(count)} ${noun}${count === 1 ? '' : 's'}`

function Detail({ label, children }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-slate-400">{label}</dt>
      <dd className="mt-1 break-words text-sm text-slate-100">{children}</dd>
    </div>
  )
}

function Sha({ value }) {
  return (
    <code title={value} className="font-mono">
      {value.slice(0, 7)}
    </code>
  )
}

function Heading({ children, count }) {
  return (
    <h4 className="mt-6 text-sm font-medium text-white">
      {children}
      {count !== undefined && <span className="ml-2 font-normal text-slate-400">({count})</span>}
    </h4>
  )
}

function ScrollList({ label, children }) {
  return (
    <ul
      tabIndex={0}
      aria-label={label}
      className="mt-2 max-h-80 divide-y divide-slate-800 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 focus-visible:outline-2 focus-visible:outline-cyan-300"
    >
      {children}
    </ul>
  )
}

function More({ total }) {
  return total > MAX_LISTED ? (
    <p className="mt-2 text-xs text-slate-400">
      {formatNumber(total - MAX_LISTED)} more are not shown.
    </p>
  ) : null
}

function ChangedFile({ file }) {
  return (
    <li className="px-3 py-2">
      <p className="break-all font-mono text-xs text-slate-300">
        {file.path}
        {file.previousPath && <span className="text-slate-400"> ← {file.previousPath}</span>}
      </p>
      <p className="mt-1 text-xs text-slate-400">
        <span className={STATUS_STYLES[file.status]}>{file.status}</span> ·{' '}
        {GRAPH_LABELS[file.graph] ?? file.graph}
        {file.reason && ` (${UNMAPPED_REASONS[file.reason] ?? file.reason})`} · +{file.additions} −
        {file.deletions}
        {file.graph !== 'unmapped' || file.directDependentCount > 0
          ? ` · ${formatCount(file.directDependentCount, 'direct importer')}`
          : ''}
      </p>
    </li>
  )
}

function Chain({ chain }) {
  return (
    <li className="mt-3">
      <p className="text-xs text-slate-400">
        Because <span className="break-all font-mono text-slate-300">{chain.changedPath}</span> was{' '}
        {CHANGE_LABELS[chain.change] ?? chain.change}
        {chain.isTypeOnly && ' (type imports only)'}:
      </p>
      <ol className="mt-1 space-y-1">
        {chain.hops.map((hop) => (
          <li key={`${hop.importer}>${hop.imported}`} className="break-all text-xs text-slate-300">
            <span className="font-mono">{hop.importer}</span> imports{' '}
            <span className="font-mono">{hop.imported}</span>
            <span className="text-slate-400">
              {' '}
              · line {hop.line}
              {hop.typeOnly && ' · type import'}
            </span>
          </li>
        ))}
      </ol>
    </li>
  )
}

function AffectedFile({ file }) {
  const hidden = file.changedFileCount - file.paths.length

  return (
    <li>
      <details>
        <summary className="cursor-pointer px-3 py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-cyan-300">
          <span className="break-all font-mono text-xs text-slate-300">{file.path}</span>
          <span className="mt-1 block text-xs text-slate-400">
            <span className={file.impact === 'direct' ? 'text-amber-300' : 'text-sky-300'}>
              {file.impact === 'direct' ? 'Direct' : 'Transitive'}
            </span>{' '}
            · {formatCount(file.distance, 'step')} from a changed file
            {file.inCircularDependency && ' · in a circular dependency'}
          </span>
        </summary>
        <ul className="px-3 pb-3">
          {file.paths.map((chain) => (
            <Chain key={chain.changedPath} chain={chain} />
          ))}
          {hidden > 0 && (
            <li className="mt-3 text-xs text-slate-400">
              {formatCount(hidden, 'other changed file')} also reach this file.
            </li>
          )}
        </ul>
      </details>
    </li>
  )
}

function ImpactResult({ result, repository }) {
  const { comparison, summary, graphCoverage } = result
  const isComplete = result.analysisStatus === 'complete'
  const changed = result.changedFiles.slice(0, MAX_LISTED)
  const affected = result.affectedFiles.slice(0, MAX_LISTED)
  const counts = [
    ['Changed files', summary.changedFileCount],
    ['Added', summary.addedCount],
    ['Modified', summary.modifiedCount],
    ['Deleted', summary.deletedCount],
    ['Renamed', summary.renamedCount],
    ['Directly affected', summary.directlyAffectedFileCount],
    ['Transitively affected', summary.transitivelyAffectedFileCount],
    ['Not in the graph', summary.unmappedChangedFileCount],
  ]

  return (
    <div className="mt-4">
      <div role="status">
        <p className={`text-sm font-medium ${isComplete ? 'text-emerald-300' : 'text-amber-300'}`}>
          {isComplete ? 'Analysis complete' : 'Analysis incomplete'}
        </p>
        <p className="mt-1 text-sm leading-6 text-slate-400">
          {isComplete
            ? 'No gap in the dependency graph or the comparison was found that could hide an affected file. Imports that RepoMind cannot see, such as runtime or framework wiring, are never included.'
            : 'The files listed are affected, but others may be missing for the reasons below.'}
        </p>
        {result.partialReasons.length > 0 && (
          <ul className="mt-2 list-inside list-disc space-y-1 text-sm text-amber-300">
            {result.partialReasons.map((reason) => (
              <li key={reason}>{PARTIAL_REASONS[reason] ?? reason}</li>
            ))}
          </ul>
        )}
        {result.notices.length > 0 && (
          <ul className="mt-2 list-inside list-disc space-y-1 text-sm text-slate-400">
            {result.notices.map((notice) => (
              <li key={notice}>{NOTICES[notice] ?? notice}</li>
            ))}
          </ul>
        )}
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Detail label="Base">
          <span className="break-all">{comparison.base.ref}</span> (
          <Sha value={comparison.base.sha} />)
        </Detail>
        <Detail label="Head (graph commit)">
          <Sha value={comparison.head.sha} />
        </Detail>
        <Detail label="Commits">
          {comparison.aheadBy} ahead · {comparison.behindBy} behind
        </Detail>
        <Detail label="Depth searched">{summary.maxDepth}</Detail>
        {counts.map(([label, count]) => (
          <Detail key={label} label={label}>
            {formatNumber(count)}
          </Detail>
        ))}
        <Detail label="Graph coverage">
          {formatNumber(graphCoverage.parsedFileCount)} of{' '}
          {formatNumber(graphCoverage.codeFileCount)} code files analyzed
        </Detail>
      </dl>

      <Heading count={result.changedFiles.length}>Changed files</Heading>
      {changed.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">No files changed.</p>
      ) : (
        <>
          <ScrollList label="Changed files">
            {changed.map((file) => (
              <ChangedFile key={`${file.status}:${file.path}`} file={file} />
            ))}
          </ScrollList>
          <More total={result.changedFiles.length} />
        </>
      )}

      <Heading count={result.affectedFiles.length}>Potentially affected files</Heading>
      <p className="mt-1 text-xs leading-5 text-slate-400">
        Files that import a changed file, directly or through other files. A chain shows why, and
        each file in it imports the next. These files may need review; the analysis cannot tell
        whether the change breaks them.
      </p>
      {affected.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">No importing files were found.</p>
      ) : (
        <>
          <ScrollList label="Potentially affected files">
            {affected.map((file) => (
              <AffectedFile key={file.path} file={file} />
            ))}
          </ScrollList>
          <More total={result.affectedFiles.length} />
        </>
      )}

      {result.unresolvedReferences.length > 0 && (
        <>
          <Heading count={summary.unresolvedReferenceCount}>Imports of missing files</Heading>
          <p className="mt-1 text-xs leading-5 text-slate-400">
            These files still import a path that was deleted or renamed, or a changed file that is
            not in the graph.
          </p>
          <ScrollList label="Imports of missing files">
            {result.unresolvedReferences.slice(0, MAX_LISTED).map((item) => (
              <li
                key={`${item.path}>${item.referencedPath}`}
                className="break-all px-3 py-2 text-xs text-slate-300"
              >
                <span className="font-mono">{item.path}</span> imports{' '}
                <span className="font-mono">{item.referencedPath}</span>
                <span className="text-slate-400">
                  {' '}
                  · line {item.line} · {CHANGE_LABELS[item.change] ?? item.change}
                </span>
              </li>
            ))}
          </ScrollList>
          <More total={summary.unresolvedReferenceCount} />
        </>
      )}

      {result.unmappedFiles.length > 0 && (
        <>
          <Heading count={result.unmappedFiles.length}>Changed files not in the graph</Heading>
          <ScrollList label="Changed files not in the graph">
            {result.unmappedFiles.slice(0, MAX_LISTED).map((file) => (
              <li key={file.path} className="px-3 py-2">
                <p className="break-all font-mono text-xs text-slate-300">{file.path}</p>
                <p className="mt-1 text-xs text-slate-400">
                  {UNMAPPED_REASONS[file.reason] ?? file.reason}
                </p>
              </li>
            ))}
          </ScrollList>
          <More total={result.unmappedFiles.length} />
        </>
      )}

      {result.circularDependencies.length > 0 && (
        <>
          <Heading count={result.circularDependencies.length}>
            Circular dependencies involved
          </Heading>
          <ScrollList label="Circular dependencies involved">
            {result.circularDependencies.slice(0, MAX_LISTED).map((group) => (
              <li key={group.files.join('|')} className="px-3 py-2">
                <p className="break-all font-mono text-xs text-slate-300">
                  {group.files.join(' ↔ ')}
                </p>
                {group.includesChangedFile && (
                  <p className="mt-1 text-xs text-slate-400">Includes a changed file.</p>
                )}
              </li>
            ))}
          </ScrollList>
          <More total={result.circularDependencies.length} />
        </>
      )}

      <p className="mt-4 text-xs leading-5 text-slate-400">
        Compared on GitHub: {repository.fullName}. Only file names and import facts are shown; no
        diffs or source code.
      </p>
    </div>
  )
}

export default function ChangeImpact({ repository, hasGraph, disabled, onBusyChange }) {
  const [base, setBase] = useState('')
  const [maxDepth, setMaxDepth] = useState(String(DEFAULT_DEPTH))
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [recommendationReport, setRecommendationReport] = useState(null)
  const [scenarioReport, setScenarioReport] = useState(null)
  const [activeOperationTokens, setActiveOperationTokens] = useState(() => new Set())
  const [operationTracker] = useState(() => createOperationTracker(onBusyChange))
  const comparisonKey = JSON.stringify([
    repository.id,
    base.trim(),
    Number(maxDepth),
    hasGraph,
    result?.comparison?.base?.sha ?? null,
    result?.comparison?.head?.sha ?? repository.latestCommitSha ?? null,
  ])
  const comparisonKeyRef = useRef(comparisonKey)
  useLayoutEffect(() => {
    comparisonKeyRef.current = comparisonKey
  }, [comparisonKey])

  function setOperationBusy(operation, requestKey, busy) {
    const token = JSON.stringify([operation, requestKey])
    operationTracker(token, busy)
    setActiveOperationTokens((current) => {
      const next = new Set(current)
      if (busy) next.add(token)
      else next.delete(token)
      return next
    })
  }

  function acceptChildResult(setter, value, requestComparisonKey) {
    if (isCurrentAnalysisRequest(comparisonKeyRef.current, requestComparisonKey)) setter(value)
  }

  const canAnalyze = hasGraph && base.trim() !== '' && !isLoading && !disabled

  async function handleSubmit(event) {
    event.preventDefault()

    if (!canAnalyze) return

    setError('')
    setResult(null)
    setRecommendationReport(null)
    setScenarioReport(null)
    setIsLoading(true)
    const requestKey = comparisonKey
    setOperationBusy('impact', requestKey, true)

    try {
      setResult(
        await analyzeChangeImpact(repository.id, { base: base.trim(), maxDepth: Number(maxDepth) }),
      )
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setIsLoading(false)
      setOperationBusy('impact', requestKey, false)
    }
  }

  return (
    <div className="border-t border-slate-800 p-5">
      <h3 className="text-sm font-medium text-white">Change Impact</h3>
      <p className="mt-1 text-sm leading-6 text-slate-400">
        Compare an earlier branch, tag or commit with <Sha value={repository.latestCommitSha} /> on{' '}
        {repository.defaultBranch}, the commit this repository was connected at. Files that import a
        changed file may be affected. The result comes from the dependency graph: no code is run and
        no AI model is used.
      </p>

      {!hasGraph && (
        <p className="mt-3 text-sm text-slate-400">
          Build the dependency graph before analyzing change impact.
        </p>
      )}

      <form onSubmit={handleSubmit} className="mt-4 grid gap-4 sm:grid-cols-[1fr_auto]">
        <div className="min-w-0">
          <label htmlFor="impact-base" className="block text-xs text-slate-400">
            Base reference (branch, tag or commit SHA)
          </label>
          <input
            id="impact-base"
            type="text"
            value={base}
            onChange={(event) => {
              setBase(event.target.value)
              setResult(null)
              setRecommendationReport(null)
              setScenarioReport(null)
            }}
            maxLength={MAX_REFERENCE_LENGTH}
            autoComplete="off"
            spellCheck={false}
            placeholder="v1.0.0"
            disabled={!hasGraph || isLoading || disabled}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 placeholder:text-slate-500 focus-visible:outline-2 focus-visible:outline-cyan-300 disabled:opacity-50"
          />
        </div>
        <div>
          <label htmlFor="impact-depth" className="block text-xs text-slate-400">
            Import steps to follow
          </label>
          <select
            id="impact-depth"
            value={maxDepth}
            onChange={(event) => {
              setMaxDepth(event.target.value)
              setResult(null)
              setRecommendationReport(null)
              setScenarioReport(null)
            }}
            disabled={!hasGraph || isLoading || disabled}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus-visible:outline-2 focus-visible:outline-cyan-300 disabled:opacity-50 sm:w-auto"
          >
            {DEPTH_CHOICES.map((choice) => (
              <option key={choice} value={choice}>
                {choice}
              </option>
            ))}
          </select>
        </div>
        <div className="sm:col-span-2">
          <button type="submit" disabled={!canAnalyze} className={`${BUTTON_CLASSES} mt-0`}>
            Analyze Change Impact
          </button>
        </div>
      </form>

      {result && <ImpactResult result={result} repository={repository} />}

      {error && (
        <p role="alert" className="mt-3 text-sm text-rose-300">
          {error}
        </p>
      )}

      <RegressionTestRecommendations
        repositoryId={repository.id}
        base={base}
        maxDepth={Number(maxDepth)}
        hasGraph={hasGraph}
        disabled={disabled || isLoading || activeOperationTokens.size > 0}
        comparisonKey={comparisonKey}
        onBusyChange={(busy, key) => setOperationBusy('recommendations', key, busy)}
        onResult={(value, key) => acceptChildResult(setRecommendationReport, value, key)}
      />

      <TestScenarioGeneration
        repositoryId={repository.id}
        base={base}
        maxDepth={Number(maxDepth)}
        hasGraph={hasGraph}
        disabled={disabled || isLoading || activeOperationTokens.size > 0}
        comparisonKey={comparisonKey}
        onBusyChange={(busy, key) => setOperationBusy('scenarios', key, busy)}
        onResult={(value, key) => acceptChildResult(setScenarioReport, value, key)}
      />

      <ImpactReport
        repository={repository}
        impact={result}
        recommendations={recommendationReport}
        scenarios={scenarioReport}
      />

      <p role="status" className="mt-2 text-sm text-amber-300">
        {isLoading && <span className="animate-pulse">Comparing on GitHub and analyzing…</span>}
      </p>
    </div>
  )
}
