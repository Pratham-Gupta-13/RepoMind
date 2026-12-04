import { useState } from 'react'
import { parseSourceCode } from '../api/code-analysis.api.js'
import { buildDependencyGraph } from '../api/dependency-graph.api.js'
import { fetchSourceFiles } from '../api/file-content.api.js'
import { askRepository, buildKnowledgeIndex, getKnowledgeStatus } from '../api/rag.api.js'
import ChangeImpact from './ChangeImpact.jsx'

const MAX_LISTED_FILES = 30
const MAX_LISTED_PROBLEMS = 100
// The server enforces the same question limits.
const MIN_QUESTION_LENGTH = 3
const MAX_QUESTION_LENGTH = 1000
const TOP_K_CHOICES = [3, 5, 8, 12, 20]

const QA_ACTIVITIES = {
  index: 'Building the knowledge index… Without a GPU this can take several minutes.',
  status: 'Checking the index status…',
  ask: 'Searching the code and writing an answer… A local model can take a few minutes.',
}

const BUTTON_CLASSES =
  'mt-4 w-full cursor-pointer rounded-lg bg-cyan-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-cyan-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto'

// Parse errors are listed first so that they are easy to find.
const PARSE_STATUSES = {
  parse_error: { label: 'Parse error', color: 'text-rose-300', order: 0 },
  parsed: { label: 'Parsed', color: 'text-emerald-300', order: 1 },
  skipped: { label: 'Skipped', color: 'text-slate-400', order: 2 },
}

const SKIP_REASONS = {
  unsupported_type: 'Not a JavaScript or TypeScript file',
  sensitive: 'Possible secret detected',
  binary: 'Binary or not UTF-8',
  invalid: 'Failed verification',
  too_large: 'Too large',
  not_retrieved: 'Not retrieved',
  time_limit: 'Parsing time limit reached',
}

const PARTIAL_GRAPH_REASONS = {
  analysis_partial: 'Some selected files were not fully analyzed.',
  unresolved_local_imports: 'Some local imports could not be resolved.',
  non_literal_imports: 'Some imports use a computed module name.',
}

const PROBLEM_REASONS = {
  not_found: 'No selected file matches',
  outside_repository: 'Points outside the repository',
  ambiguous: 'More than one file matches',
  absolute_path: 'Absolute paths are not resolved',
  unsupported_specifier: 'This kind of specifier is not supported',
  unsupported_file_type: 'This file type is not selected',
  query_suffix_not_supported: 'Query suffixes are not resolved',
  specifier_truncated: 'The specifier is too long to resolve',
  non_literal_specifier: 'The module name is computed',
  target_parse_error: 'The imported file has a parse error',
  target_skipped: 'The imported file was not parsed',
}

const formatNumber = (value) => value.toLocaleString()

const formatCount = (count, noun) => `${formatNumber(count)} ${noun}${count === 1 ? '' : 's'}`

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function Detail({ label, children }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-slate-400">{label}</dt>
      <dd className="mt-1 break-words text-sm text-slate-100">{children}</dd>
    </div>
  )
}

function RetrievalResult({ result }) {
  const { status, message, summary } = result
  const isComplete = status === 'complete'

  const skipped = [
    ['Possible secrets', summary.skippedSensitiveCount],
    ['Binary or not UTF-8', summary.skippedBinaryCount],
    ['Failed verification', summary.skippedInvalidCount],
    ['Rate limit', summary.skippedRateLimitCount],
  ]
  // These reasons are uncommon, so they are listed only when they apply.
  const otherSkipped = [
    ['Too large', summary.skippedTooLargeCount],
    ['Per-run file limit', summary.skippedFileLimitCount],
    ['Total size limit', summary.skippedTotalSizeCount],
    ['Not attempted', summary.skippedNotAttemptedCount],
  ].filter(([, count]) => count > 0)

  return (
    <div className="mt-4">
      <div role="status">
        <p className={`text-sm font-medium ${isComplete ? 'text-emerald-300' : 'text-amber-300'}`}>
          {isComplete ? 'Retrieval complete' : 'Partial retrieval'}
        </p>
        <p className="mt-1 text-sm leading-6 text-slate-400">
          {isComplete
            ? `All selected files were processed. ${formatNumber(summary.retrievedFileCount)} of ${formatNumber(summary.selectedFileCount)} were stored.`
            : message}
        </p>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Detail label="Retrieved files">
          {formatNumber(summary.retrievedFileCount)} of {formatNumber(summary.selectedFileCount)}
        </Detail>
        <Detail label="Decoded content size">
          {formatBytes(summary.totalBytes)} of {formatBytes(summary.totalSizeLimitBytes)}
        </Detail>
        {[...skipped, ...otherSkipped].map(([label, count]) => (
          <Detail key={label} label={`Skipped: ${label}`}>
            {formatNumber(count)}
          </Detail>
        ))}
      </dl>
    </div>
  )
}

function SourceFileRetrieval({ repositoryId, selectedCount, disabled, onBusyChange, onFetched }) {
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  // Another run can help only if files are left and the size limit is not the reason.
  const canFetch =
    selectedCount > 0 && result?.status !== 'complete' && result?.stopReason !== 'total_size_limit'

  async function handleFetch() {
    if (isLoading || disabled) return

    setError('')
    setIsLoading(true)
    onBusyChange(true)

    try {
      setResult(await fetchSourceFiles(repositoryId))
      onFetched()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setIsLoading(false)
      onBusyChange(false)
    }
  }

  return (
    <div className="border-t border-slate-800 p-5">
      <h3 className="text-sm font-medium text-white">Source files</h3>
      <p className="mt-1 text-sm leading-6 text-slate-400">
        Repository source files are stored temporarily on the server for subsequent code analysis.
        Raw source contents are not sent back to the browser.
      </p>

      {selectedCount === 0 && (
        <p className="mt-3 text-sm text-slate-400">There are no selected files to fetch.</p>
      )}

      {result && <RetrievalResult result={result} />}

      {error && (
        <p role="alert" className="mt-3 text-sm text-rose-300">
          {error}
        </p>
      )}

      {canFetch && (
        <button
          type="button"
          onClick={handleFetch}
          disabled={isLoading || disabled}
          className={BUTTON_CLASSES}
        >
          Fetch source files
        </button>
      )}

      <p role="status" className="mt-2 text-sm text-amber-300">
        {isLoading && (
          <span className="animate-pulse">
            Fetching source files… larger repositories can take a few minutes.
          </span>
        )}
      </p>
    </div>
  )
}

function ParsedFile({ file }) {
  const status = PARSE_STATUSES[file.parseStatus]

  return (
    <li className="px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="min-w-0 break-all font-mono text-xs text-slate-300">{file.path}</span>
        <span className={`text-xs font-medium ${status.color}`}>{status.label}</span>
      </div>

      {file.parseStatus === 'parsed' && (
        <p className="mt-1 text-xs text-slate-400">
          {formatCount(file.imports.length, 'import')} ·{' '}
          {formatCount(file.exports.length, 'export')} ·{' '}
          {formatCount(file.declarations.length, 'declaration')} ·{' '}
          {formatCount(file.calls.length, 'call site')}
          {file.truncated && <span className="text-amber-300"> · list cut off at a limit</span>}
        </p>
      )}

      {file.error && (
        <p className="mt-1 break-words text-xs text-rose-300">
          {file.error.line !== null && `Line ${file.error.line}, column ${file.error.column}: `}
          {file.error.message}
        </p>
      )}

      {file.skipReason && (
        <p className="mt-1 text-xs text-slate-400">
          {SKIP_REASONS[file.skipReason] ?? file.skipReason}
        </p>
      )}
    </li>
  )
}

function AnalysisResult({ result }) {
  const { status, summary, files } = result
  const isComplete = status === 'complete'
  const supportedCount = summary.selectedFileCount - summary.skippedUnsupportedTypeCount
  const sortedFiles = files.toSorted(
    (a, b) => PARSE_STATUSES[a.parseStatus].order - PARSE_STATUSES[b.parseStatus].order,
  )
  // These apply rarely, so they are listed only when they do.
  const limits = [
    ['Skipped: Parsing time limit', summary.skippedTimeLimitCount],
    ['Files cut off at a limit', summary.truncatedFileCount],
  ].filter(([, count]) => count > 0)

  const counts = [
    ['Parse errors', summary.parseErrorCount],
    ['Imports', summary.importCount],
    ['Exports', summary.exportCount],
    ['Declarations', summary.declarationCount],
    ['Call sites', summary.callSiteCount],
    ['Skipped: Unsupported type', summary.skippedUnsupportedTypeCount],
    ['Skipped: Content unavailable', summary.skippedUnavailableCount],
    ...limits,
  ]

  return (
    <div className="mt-4">
      <div role="status">
        <p className={`text-sm font-medium ${isComplete ? 'text-emerald-300' : 'text-amber-300'}`}>
          {isComplete ? 'Parsing complete' : 'Partial parsing'}
        </p>
        <p className="mt-1 text-sm leading-6 text-slate-400">
          {isComplete
            ? 'Every selected JavaScript and TypeScript file was parsed.'
            : 'Some files could not be fully analyzed. See the file list for the reasons.'}
        </p>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Detail label="Parsed files">
          {formatNumber(summary.parsedFileCount)} of {formatNumber(supportedCount)} supported
        </Detail>
        {counts.map(([label, count]) => (
          <Detail key={label} label={label}>
            {formatNumber(count)}
          </Detail>
        ))}
      </dl>

      <h4 className="mt-5 text-xs font-medium text-slate-300">Status by file</h4>
      <ul
        tabIndex={0}
        aria-label="Parsing status by file"
        className="mt-2 max-h-80 divide-y divide-slate-800 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 focus-visible:outline-2 focus-visible:outline-cyan-300"
      >
        {sortedFiles.map((file) => (
          <ParsedFile key={file.path} file={file} />
        ))}
      </ul>
    </div>
  )
}

function CodeStructure({ repositoryId, hasContent, disabled, onBusyChange, onParsed }) {
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  async function handleParse() {
    if (isLoading || disabled) return

    setError('')
    setResult(null)
    setIsLoading(true)
    onBusyChange(true)

    try {
      setResult(await parseSourceCode(repositoryId))
      onParsed()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setIsLoading(false)
      onBusyChange(false)
    }
  }

  return (
    <div className="border-t border-slate-800 p-5">
      <h3 className="text-sm font-medium text-white">Code Structure</h3>
      <p className="mt-1 text-sm leading-6 text-slate-400">
        Lists the imports, exports, declarations and call sites of each retrieved JavaScript and
        TypeScript file. Repository code is parsed, never run.
      </p>

      {!hasContent && (
        <p className="mt-3 text-sm text-slate-400">Fetch the source files before parsing them.</p>
      )}

      {result && <AnalysisResult result={result} />}

      {error && (
        <p role="alert" className="mt-3 text-sm text-rose-300">
          {error}
        </p>
      )}

      <button
        type="button"
        onClick={handleParse}
        disabled={!hasContent || isLoading || disabled}
        className={BUTTON_CLASSES}
      >
        Parse Source Code
      </button>

      <p role="status" className="mt-2 text-sm text-amber-300">
        {isLoading && <span className="animate-pulse">Parsing source files…</span>}
      </p>
    </div>
  )
}

function PathList({ title, paths, emptyText }) {
  return (
    <div className="min-w-0">
      <h5 className="text-xs text-slate-400">{title}</h5>
      {paths.length === 0 ? (
        <p className="mt-1 text-xs text-slate-400">{emptyText}</p>
      ) : (
        <ul className="mt-1 space-y-1">
          {paths.map((path) => (
            <li key={path} className="break-all font-mono text-xs text-slate-300">
              {path}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function GraphNode({ node }) {
  const isCode = node.skipReason !== 'unsupported_type'
  let fanOut = node.dependencyCount
  let emptyDependencies = 'No selected file.'

  if (!isCode) {
    fanOut = 'not analyzed'
    emptyDependencies = 'Not analyzed: this is not a JavaScript or TypeScript file.'
  } else if (!node.dependenciesKnown) {
    fanOut = `${node.dependencyCount} (incomplete)`
    emptyDependencies = 'Unknown: this file was not fully analyzed.'
  }

  return (
    <li>
      <details>
        <summary className="cursor-pointer px-3 py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-cyan-300">
          <span className="break-all font-mono text-xs text-slate-300">{node.path}</span>
          <span className="mt-1 block text-xs text-slate-400">
            Fan-in {node.dependentCount} · Fan-out {fanOut}
          </span>
        </summary>
        <div className="grid gap-3 px-3 pb-3 sm:grid-cols-2">
          <PathList title="Depends on" paths={node.dependencies} emptyText={emptyDependencies} />
          <PathList title="Used by" paths={node.dependents} emptyText="No analyzed file." />
        </div>
      </details>
    </li>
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

function GraphResult({ graph }) {
  const { status, statusReasons, summary, nodes, edges, externalDependencies } = graph
  const isComplete = status === 'complete'
  const problems = edges.filter((edge) => edge.resolutionStatus !== 'resolved')
  // Most depended-on files first.
  const sortedNodes = nodes.toSorted(
    (a, b) => b.dependentCount - a.dependentCount || b.dependencyCount - a.dependencyCount,
  )
  const externalCounts = new Map()

  for (const { specifier } of externalDependencies) {
    externalCounts.set(specifier, (externalCounts.get(specifier) ?? 0) + 1)
  }

  const counts = [
    ['Nodes (files)', summary.graphNodeCount],
    ['Edges (local import statements)', summary.edgeCount],
    ['Resolved statements', summary.resolvedDependencyCount],
    ['Unique dependencies', summary.uniqueDependencyCount],
    ['External or alias imports', summary.externalDependencyCount],
    ['Unresolved local imports', summary.unresolvedLocalDependencyCount],
    ['Computed imports', summary.unresolvedNonLiteralCount],
    ['Targets not parsed', summary.unparsedTargetDependencyCount],
    ['Dynamic imports', summary.dynamicImportCount],
    ['Type-only imports', summary.typeOnlyDependencyCount],
    ['Re-exports', summary.reExportCount],
    ['Circular dependency groups', summary.circularDependencyGroupCount],
    ['Isolated parsed files', summary.isolatedFileCount],
  ]

  return (
    <div className="mt-4">
      <div role="status">
        <p className={`text-sm font-medium ${isComplete ? 'text-emerald-300' : 'text-amber-300'}`}>
          {isComplete ? 'Graph complete' : 'Partial graph'}
        </p>
        <p className="mt-1 text-sm leading-6 text-slate-400">
          {isComplete
            ? 'Every relative import in the analyzed files matched a selected file. Package names and aliases are not resolved.'
            : statusReasons.map((reason) => PARTIAL_GRAPH_REASONS[reason] ?? reason).join(' ')}
        </p>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
        {counts.map(([label, count]) => (
          <Detail key={label} label={label}>
            {formatNumber(count)}
          </Detail>
        ))}
      </dl>

      <h4 className="mt-5 text-xs font-medium text-slate-300">Circular dependencies</h4>
      {graph.circularDependencies.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">None found among the resolved imports.</p>
      ) : (
        <ScrollList label="Circular dependency groups">
          {graph.circularDependencies.map((group) => (
            <li key={group.files[0]} className="px-3 py-2">
              <p className="text-xs font-medium text-amber-300">
                {group.isSelfImport
                  ? 'File imports itself'
                  : `${group.files.length} files depend on each other`}
                {group.includesTypeOnlyImports && ' (includes type-only imports)'}
              </p>
              <ul className="mt-1 space-y-1">
                {group.files.map((path) => (
                  <li key={path} className="break-all font-mono text-xs text-slate-300">
                    {path}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ScrollList>
      )}

      <h4 className="mt-5 text-xs font-medium text-slate-300">Resolution problems</h4>
      {problems.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">None.</p>
      ) : (
        <>
          <ScrollList label="Resolution problems">
            {problems.slice(0, MAX_LISTED_PROBLEMS).map((edge, index) => (
              <li key={index} className="px-3 py-2">
                <p className="break-all font-mono text-xs text-slate-300">
                  {edge.source}:{edge.startLine}
                  {edge.specifier !== null && ` → ${edge.specifier}`}
                </p>
                <p className="mt-1 text-xs text-amber-300">
                  {PROBLEM_REASONS[edge.reason] ??
                    PROBLEM_REASONS[edge.resolutionStatus] ??
                    edge.resolutionStatus}
                </p>
              </li>
            ))}
          </ScrollList>
          {problems.length > MAX_LISTED_PROBLEMS && (
            <p className="mt-2 text-xs text-slate-400">
              {formatNumber(problems.length - MAX_LISTED_PROBLEMS)} more are not shown.
            </p>
          )}
        </>
      )}

      {externalCounts.size > 0 && (
        <details className="mt-5">
          <summary className="cursor-pointer text-xs font-medium text-slate-300 focus-visible:outline-2 focus-visible:outline-cyan-300">
            External or alias specifiers ({formatNumber(externalCounts.size)})
          </summary>
          <ScrollList label="External or alias specifiers">
            {[...externalCounts].map(([specifier, count]) => (
              <li key={specifier} className="flex justify-between gap-3 px-3 py-2 text-xs">
                <span className="min-w-0 break-all font-mono text-slate-300">{specifier}</span>
                <span className="shrink-0 text-slate-400">{formatCount(count, 'import')}</span>
              </li>
            ))}
          </ScrollList>
        </details>
      )}

      <h4 className="mt-5 text-xs font-medium text-slate-300">Dependencies by file</h4>
      <p className="mt-1 text-xs text-slate-400">
        Fan-in counts the files that import a file; fan-out counts the files it imports. Select a
        file to list them.
      </p>
      <ScrollList label="Dependencies by file">
        {sortedNodes.map((node) => (
          <GraphNode key={node.id} node={node} />
        ))}
      </ScrollList>
    </div>
  )
}

function DependencyGraph({ repositoryId, hasAnalysis, disabled, onBusyChange, onBuilt }) {
  const [graph, setGraph] = useState(null)
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  async function handleBuild() {
    if (isLoading || disabled) return

    setError('')
    setGraph(null)
    setIsLoading(true)
    onBusyChange(true)

    try {
      setGraph(await buildDependencyGraph(repositoryId))
      onBuilt()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setIsLoading(false)
      onBusyChange(false)
    }
  }

  return (
    <div className="border-t border-slate-800 p-5">
      <h3 className="text-sm font-medium text-white">Dependency Graph</h3>
      <p className="mt-1 text-sm leading-6 text-slate-400">
        Shows which selected files import each other, using the parsed code structure. Relative
        imports are resolved; package names and path aliases are not.
      </p>

      {!hasAnalysis && (
        <p className="mt-3 text-sm text-slate-400">
          Parse the source code before building the graph.
        </p>
      )}

      {graph && <GraphResult graph={graph} />}

      {error && (
        <p role="alert" className="mt-3 text-sm text-rose-300">
          {error}
        </p>
      )}

      <button
        type="button"
        onClick={handleBuild}
        disabled={!hasAnalysis || isLoading || disabled}
        className={BUTTON_CLASSES}
      >
        Build Dependency Graph
      </button>

      <p role="status" className="mt-2 text-sm text-amber-300">
        {isLoading && <span className="animate-pulse">Building the dependency graph…</span>}
      </p>
    </div>
  )
}

const PARTIAL_INDEX_REASONS = {
  analysis_partial: 'Some selected files were not fully analyzed.',
  files_not_retrieved: 'Some selected files were not retrieved, so they are not searched.',
  chunk_limit: 'The chunk limit was reached.',
  text_limit: 'The text size limit was reached.',
  input_too_long: 'Some passages were too long for the embedding model and are not searched.',
  time_limit: 'Indexing ran out of time before every passage was embedded.',
}

/** A link to the cited lines in the commit the files were retrieved from. */
function citationUrl({ htmlUrl, latestCommitSha }, { filePath, startLine, endLine }) {
  const path = filePath.split('/').map(encodeURIComponent).join('/')
  // GitHub shows line numbers for Markdown only in its plain view.
  const plain = /(\.md|(^|\/)readme)$/i.test(filePath) ? '?plain=1' : ''

  return `${htmlUrl}/blob/${latestCommitSha}/${path}${plain}#L${startLine}-L${endLine}`
}

function IndexSummary({ index }) {
  if (!index || index.indexStatus === 'not_indexed') {
    return (
      <p className="mt-3 text-sm text-slate-400">
        {index?.isIndexing
          ? 'The server is still building the index.'
          : 'No knowledge index has been built.'}
      </p>
    )
  }

  const isComplete = index.indexStatus === 'complete'
  const { summary } = index

  return (
    <div className="mt-4">
      <p className={`text-sm font-medium ${isComplete ? 'text-emerald-300' : 'text-amber-300'}`}>
        {isComplete ? 'Index ready' : 'Partial index ready'}
      </p>
      {!isComplete && (
        <p className="mt-1 text-sm leading-6 text-slate-400">
          {index.partialReasons.map((reason) => PARTIAL_INDEX_REASONS[reason] ?? reason).join(' ')}
        </p>
      )}
      <dl className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Detail label="Indexed files">
          {formatNumber(summary.indexedFileCount)} of {formatNumber(summary.selectedFileCount)}
        </Detail>
        <Detail label="Chunks">{formatNumber(summary.chunkCount)}</Detail>
        <Detail label="Indexed text">{formatBytes(summary.indexedTextBytes)}</Detail>
        <Detail label="Embedding model">{index.embeddingModel}</Detail>
      </dl>
    </div>
  )
}

function Answer({ repository, result }) {
  const { question, answer, citations, retrieval, insufficientEvidence } = result

  return (
    <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950 p-4">
      <p className="break-words text-xs text-slate-400">{question}</p>
      <h4
        className={`mt-3 text-sm font-medium ${insufficientEvidence ? 'text-amber-300' : 'text-white'}`}
      >
        {insufficientEvidence ? 'Insufficient evidence' : 'Answer'}
      </h4>
      {insufficientEvidence && (
        <p className="mt-1 text-xs text-amber-300">
          The retrieved passages do not support a reliable answer.
        </p>
      )}
      {/* Plain text only: nothing from the model is treated as HTML or Markdown. */}
      <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-slate-200">
        {answer}
      </p>

      <h5 className="mt-4 text-xs font-medium text-slate-300">Citations</h5>
      {citations.length === 0 ? (
        <p className="mt-1 text-xs text-slate-400">No citations.</p>
      ) : (
        <ul className="mt-1 space-y-2">
          {citations.map((citation) => (
            <li
              key={`${citation.filePath}:${citation.startLine}-${citation.endLine}`}
              className="text-xs"
            >
              <a
                href={citationUrl(repository, citation)}
                target="_blank"
                rel="noreferrer"
                className="break-all font-mono text-cyan-200 underline hover:text-cyan-100 focus-visible:outline-2 focus-visible:outline-cyan-300"
              >
                {citation.filePath}, lines {citation.startLine}–{citation.endLine}
              </a>
              {citation.symbol && (
                <span className="block break-all text-slate-400">{citation.symbol}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      <p className="mt-4 text-xs leading-5 text-slate-400">
        {formatCount(retrieval.retrievedChunkCount, 'passage')} given to the model
        {retrieval.relatedChunkCount > 0 &&
          `, ${formatNumber(retrieval.relatedChunkCount)} from connected files`}
        {retrieval.indexStatus === 'partial' && ', from a partial index'}. The model can be wrong.
        Citations show which passages it named; they do not prove each statement.
      </p>
    </div>
  )
}

function CodebaseQa({ repository, hasAnalysis, disabled, onBusyChange }) {
  const [index, setIndex] = useState(null)
  const [question, setQuestion] = useState('')
  const [topK, setTopK] = useState('')
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  // "index", "status", "ask" or null.
  const [activity, setActivity] = useState(null)

  const hasIndex = Boolean(index) && index.indexStatus !== 'not_indexed'
  const isBusy = activity !== null

  async function run(name, operation) {
    if (isBusy || disabled) return

    setError('')
    setActivity(name)
    onBusyChange(true)

    try {
      await operation()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setActivity(null)
      onBusyChange(false)
    }
  }

  async function refreshStatus() {
    try {
      setIndex(await getKnowledgeStatus(repository.id))
    } catch (statusError) {
      // The repository has expired, and its index with it.
      if (statusError.status === 404) {
        setIndex(null)
        setResult(null)
      }

      throw statusError
    }
  }

  const handleBuild = () =>
    run('index', async () => {
      try {
        setIndex(await buildKnowledgeIndex(repository.id))
        setResult(null)
      } catch (buildError) {
        // An earlier index may still be usable, or the server may still be working.
        await refreshStatus().catch(() => {})
        throw buildError
      }
    })

  const handleStatus = () => run('status', refreshStatus)

  function handleAsk(event) {
    event.preventDefault()

    const asked = question.trim()

    run('ask', async () => {
      setResult(null)

      try {
        const reply = await askRepository(repository.id, {
          question: asked,
          topK: Number(topK) || undefined,
        })

        setResult({ ...reply, question: asked })
      } catch (askError) {
        // The index or the repository may have gone since it was built.
        if ([404, 409].includes(askError.status)) {
          await refreshStatus().catch(() => setIndex(null))
        }

        throw askError
      }
    })
  }

  return (
    <div className="border-t border-slate-800 p-5">
      <h3 className="text-sm font-medium text-white">Codebase Q&amp;A</h3>
      <p className="mt-1 text-sm leading-6 text-slate-400">
        Ask about the retrieved files. Models running on this computer through Ollama search the
        code and write the answers.
      </p>

      {!hasAnalysis ? (
        <p className="mt-3 text-sm text-slate-400">
          Parse the source code before building the knowledge index.
        </p>
      ) : (
        <div role="status">
          <IndexSummary index={index} />
        </div>
      )}

      <div className="flex flex-col gap-x-3 sm:flex-row">
        <button
          type="button"
          onClick={handleBuild}
          disabled={!hasAnalysis || isBusy || disabled}
          className={BUTTON_CLASSES}
        >
          {hasIndex ? 'Rebuild knowledge index' : 'Build knowledge index'}
        </button>
        {index?.isIndexing && (
          <button type="button" onClick={handleStatus} disabled={isBusy} className={BUTTON_CLASSES}>
            Check status
          </button>
        )}
      </div>

      {hasIndex && (
        <form onSubmit={handleAsk} className="mt-5">
          <label htmlFor="qa-question" className="text-xs font-medium text-slate-300">
            Question
          </label>
          <textarea
            id="qa-question"
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            maxLength={MAX_QUESTION_LENGTH}
            rows={3}
            placeholder="Where is authentication handled?"
            className="mt-2 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus-visible:outline-2 focus-visible:outline-cyan-300"
          />
          <label className="mt-2 flex items-center gap-2 text-xs text-slate-400">
            Passages to retrieve
            <select
              value={topK}
              onChange={(event) => setTopK(event.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100 focus-visible:outline-2 focus-visible:outline-cyan-300"
            >
              <option value="">Server default</option>
              {TOP_K_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {choice}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            disabled={question.trim().length < MIN_QUESTION_LENGTH || isBusy || disabled}
            className={BUTTON_CLASSES}
          >
            Ask
          </button>
        </form>
      )}

      <p role="status" className="mt-2 text-sm text-amber-300">
        {activity && <span className="animate-pulse">{QA_ACTIVITIES[activity]}</span>}
      </p>

      {error && (
        <p role="alert" className="mt-3 text-sm text-rose-300">
          {error}
        </p>
      )}

      {result && <Answer repository={repository} result={result} />}
    </div>
  )
}

export default function RepositoryOverview({ repository, scan, onReset }) {
  // The steps do not overlap: each button waits for the others.
  const [isFetching, setIsFetching] = useState(false)
  const [isParsing, setIsParsing] = useState(false)
  const [isBuilding, setIsBuilding] = useState(false)
  const [isAsking, setIsAsking] = useState(false)
  const [isComparing, setIsComparing] = useState(false)
  // A new retrieval outdates the analysis; a new analysis outdates the graph and index.
  const [retrievalCount, setRetrievalCount] = useState(0)
  // Successful parses since the last retrieval. Zero means there is nothing to graph.
  const [parseCount, setParseCount] = useState(0)
  // The retrieval and parse that the latest successful graph build belongs to.
  const [graphBuiltFor, setGraphBuiltFor] = useState('')
  const analysisKey = `${retrievalCount}-${parseCount}`

  const listedFiles = scan.files.slice(0, MAX_LISTED_FILES)
  const unlistedCount = scan.files.length - listedFiles.length

  const skipped = [
    ['Unsupported type', scan.skippedUnsupportedCount],
    ['Too large (over 256 KB)', scan.skippedTooLargeCount],
    ['In excluded directories', scan.skippedExcludedPathCount],
    ['Sensitive, lock or map files', scan.skippedExcludedFileCount],
    ['Symlinks and submodules', scan.skippedNonRegularCount],
    ['Over the file limit', scan.skippedOverLimitCount],
  ]

  return (
    <section
      aria-labelledby="repository-heading"
      className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900"
    >
      <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 id="repository-heading" className="break-words text-lg font-medium text-white">
            {repository.fullName}
          </h2>
          {repository.description && (
            <p className="mt-2 break-words text-sm leading-6 text-slate-400">
              {repository.description}
            </p>
          )}
          <a
            href={repository.htmlUrl}
            target="_blank"
            rel="noreferrer"
            className="mt-2 inline-block text-sm text-cyan-300 hover:text-cyan-200 hover:underline"
          >
            View on GitHub
          </a>
        </div>
        <button
          type="button"
          onClick={onReset}
          className="shrink-0 cursor-pointer rounded-lg border border-slate-700 px-4 py-2 text-sm font-medium text-slate-200 transition-colors hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-300"
        >
          Connect another repository
        </button>
      </div>

      <dl className="grid grid-cols-2 gap-4 border-t border-slate-800 p-5 sm:grid-cols-4">
        <Detail label="Default branch">{repository.defaultBranch}</Detail>
        <Detail label="Primary language">{repository.language ?? 'Not detected'}</Detail>
        <Detail label="Stars">{formatNumber(repository.stars)}</Detail>
        <Detail label="Latest commit">
          <code title={repository.latestCommitSha} className="font-mono">
            {repository.latestCommitSha.slice(0, 7)}
          </code>
        </Detail>
      </dl>

      <div className="border-t border-slate-800 p-5">
        <h3 className="text-sm font-medium text-white">File tree inspection</h3>
        <p className="mt-1 text-sm text-slate-400">These results come from the file tree only.</p>

        <dl className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Detail label="Total tree entries">{formatNumber(scan.totalTreeEntries)}</Detail>
          <Detail label="Included files">{formatNumber(scan.includedFileCount)}</Detail>
          {skipped.map(([label, count]) => (
            <Detail key={label} label={`Skipped: ${label}`}>
              {formatNumber(count)}
            </Detail>
          ))}
        </dl>

        <p
          className={`mt-4 text-sm ${scan.fileLimitReached ? 'text-amber-300' : 'text-slate-400'}`}
        >
          {scan.fileLimitReached
            ? `File limit reached: the selection was limited to ${scan.includedFileCount} files.`
            : 'The file limit was not reached.'}
        </p>
      </div>

      <SourceFileRetrieval
        repositoryId={repository.id}
        selectedCount={scan.files.length}
        disabled={isParsing || isBuilding || isAsking || isComparing}
        onBusyChange={setIsFetching}
        onFetched={() => {
          setRetrievalCount((count) => count + 1)
          setParseCount(0)
        }}
      />

      <CodeStructure
        key={retrievalCount}
        repositoryId={repository.id}
        hasContent={retrievalCount > 0}
        disabled={isFetching || isBuilding || isAsking || isComparing}
        onBusyChange={setIsParsing}
        onParsed={() => setParseCount((count) => count + 1)}
      />

      <DependencyGraph
        key={`graph-${retrievalCount}-${parseCount}`}
        repositoryId={repository.id}
        hasAnalysis={parseCount > 0}
        disabled={isFetching || isParsing || isComparing}
        onBusyChange={setIsBuilding}
        onBuilt={() => setGraphBuiltFor(analysisKey)}
      />

      <ChangeImpact
        key={`impact-${analysisKey}`}
        repository={repository}
        hasGraph={graphBuiltFor === analysisKey && parseCount > 0}
        disabled={isFetching || isParsing || isBuilding}
        onBusyChange={setIsComparing}
      />

      <CodebaseQa
        key={`qa-${retrievalCount}-${parseCount}`}
        repository={repository}
        hasAnalysis={parseCount > 0}
        disabled={isFetching || isParsing}
        onBusyChange={setIsAsking}
      />

      <div className="border-t border-slate-800 p-5">
        <h3 className="text-sm font-medium text-white">Selected files</h3>

        {listedFiles.length === 0 ? (
          <p className="mt-2 text-sm text-slate-400">
            No supported files were found in this repository.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-slate-800 rounded-lg border border-slate-800 bg-slate-950">
            {listedFiles.map((file) => (
              <li key={file.path} className="break-all px-3 py-2 font-mono text-xs text-slate-300">
                {file.path}
              </li>
            ))}
          </ul>
        )}

        {unlistedCount > 0 && (
          <p className="mt-3 text-sm text-slate-400">
            {unlistedCount} more selected {unlistedCount === 1 ? 'file is' : 'files are'} not shown.
          </p>
        )}
      </div>

      <p className="border-t border-slate-800 bg-slate-950/50 px-5 py-4 text-xs leading-5 text-slate-400">
        Repository inspection is temporarily stored in server memory and will be cleared after 30
        minutes or a server restart.
      </p>
    </section>
  )
}