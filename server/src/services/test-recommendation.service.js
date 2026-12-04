import { AppError } from '../utils/app-error.js'
import { createModuleResolver } from './module-resolver.js'
import { changeImpactService } from './change-impact.service.js'

export const MAX_RECOMMENDED_TESTS = 100
export const MAX_CHAINS_PER_TEST = 5

const CODE_FILE_PATTERN = /\.(?:js|jsx|mjs|cjs|ts|tsx)$/i
const TEST_SUFFIX_PATTERN = /\.(?:test|spec)\.(?:js|jsx|mjs|cjs|ts|tsx)$/i
const TEST_BASENAME_PATTERN = /(?:^|\/)(?:test|spec)\.(?:js|jsx|mjs|cjs|ts|tsx)$/i
const TEST_DIRECTORY_PATTERN = /(?:^|\/)(?:__tests__|test|tests)\//i
const CODE_CATEGORIES = new Set(['javascript', 'typescript', 'type_declaration'])
const ALIAS_CLASSIFICATIONS = new Set(['path_alias_pattern', 'subpath_import'])

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const uniqueSorted = (items) => [...new Set(items)].sort(compare)

/**
 * Recognizes conventional JavaScript/TypeScript test paths only. A random filename
 * containing the word "test" is not enough to make it a test candidate.
 */
export function isTestFilePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false

  const path = value.replaceAll('\\', '/')

  return (
    TEST_SUFFIX_PATTERN.test(path) ||
    TEST_BASENAME_PATTERN.test(path) ||
    (TEST_DIRECTORY_PATTERN.test(path) && CODE_FILE_PATTERN.test(path))
  )
}

/**
 * Produces reverse edges: imported path -> sorted importers. Multiple import
 * statements between the same pair are represented by their earliest line, while
 * typeOnly is true only when every statement between the pair is type-only.
 */
function buildReverseEdges(graph) {
  const nodePaths = new Set(graph.nodes.map((node) => node.path))
  const reverse = new Map()

  for (const edge of graph.edges) {
    if (
      typeof edge.source !== 'string' ||
      typeof edge.target !== 'string' ||
      !nodePaths.has(edge.source) ||
      !nodePaths.has(edge.target)
    ) {
      continue
    }

    if (!reverse.has(edge.target)) reverse.set(edge.target, new Map())

    const importers = reverse.get(edge.target)
    const current = importers.get(edge.source)
    const line = Number.isInteger(edge.startLine) ? edge.startLine : null

    if (!current) {
      importers.set(edge.source, {
        importer: edge.source,
        imported: edge.target,
        statementType: edge.type ?? 'unknown',
        line,
        typeOnly: Boolean(edge.typeOnly),
      })
      continue
    }

    current.typeOnly &&= Boolean(edge.typeOnly)

    if (
      line !== null &&
      (current.line === null || line < current.line)
    ) {
      current.line = line
      current.statementType = edge.type ?? 'unknown'
    }
  }

  return new Map(
    [...reverse].map(([target, importers]) => [
      target,
      [...importers.values()].sort((a, b) => compare(a.importer, b.importer)),
    ]),
  )
}


function findMissingPathImporters(graph, missingPaths) {
  const references = new Map([...missingPaths].map((path) => [path, new Map()]))

  if (missingPaths.size === 0) return references

  const resolver = createModuleResolver([...graph.nodes.map((node) => node.path), ...missingPaths])

  for (const edge of graph.edges) {
    if (edge.resolutionStatus !== 'unresolved_local' || typeof edge.specifier !== 'string') {
      continue
    }

    const resolution = resolver.resolve(edge.source, edge.specifier)

    if (resolution.resolutionStatus !== 'resolved' || !missingPaths.has(resolution.target)) {
      continue
    }

    const importers = references.get(resolution.target)
    const existing = importers.get(edge.source)
    const line = Number.isInteger(edge.startLine) ? edge.startLine : null
    const isEarlier =
      !existing ||
      (line !== null && (existing.line === null || line < existing.line))

    importers.set(edge.source, {
      importer: edge.source,
      imported: resolution.target,
      statementType: isEarlier ? edge.type ?? 'unknown' : existing.statementType,
      line: isEarlier ? line : existing.line,
      typeOnly: Boolean(edge.typeOnly) && (existing?.typeOnly ?? true),
    })
  }

  return new Map(
    [...references].map(([path, importers]) => [
      path,
      [...importers.values()].sort((a, b) => compare(a.importer, b.importer)),
    ]),
  )
}

/** Breadth-first traversal of importer edges. Each file is visited at most once. */
function traverseImporters({ seed, first, reverse, maxDepth }) {
  const reached = new Map()
  let frontier = []

  for (const hop of first) {
    const importer = hop.importer

    if (importer === seed || reached.has(importer)) continue

    reached.set(importer, { distance: 1, toward: seed, hop })
    frontier.push(importer)
  }

  let depth = 1

  while (frontier.length > 0 && depth < maxDepth) {
    const next = []

    for (const file of frontier) {
      for (const hop of reverse.get(file) ?? []) {
        const importer = hop.importer

        if (importer === seed || reached.has(importer)) continue

        reached.set(importer, { distance: depth + 1, toward: file, hop })
        next.push(importer)
      }
    }

    frontier = next
    depth += 1
  }

  const isDepthLimited = frontier.some((file) =>
    (reverse.get(file) ?? []).some(
      (hop) => hop.importer !== seed && !reached.has(hop.importer),
    ),
  )

  return { reached, isDepthLimited }
}

/** Returns the chain from a test file back to the changed path. */
function buildDependencyChain(testPath, seedPath, reached) {
  const files = [testPath]
  const hops = []
  let current = testPath

  while (current !== seedPath) {
    const step = reached.get(current)

    // Defensive guard: BFS should always provide a predecessor for every reached file.
    if (!step) return null

    hops.push(step.hop)
    files.push(step.toward)
    current = step.toward
  }

  return {
    changedPath: seedPath,
    distance: hops.length,
    relationship: hops.length === 1 ? 'direct' : 'transitive',
    files,
    hops,
    isTypeOnly: hops.every((hop) => hop.typeOnly),
  }
}

function changedPathSeeds(changes, nodePaths) {
  const seeds = new Map()
  const missingPaths = new Set()

  const add = (path, status, originalChange) => {
    if (typeof path !== 'string' || path.length === 0) return

    const isInGraph = nodePaths.has(path)
    if (!isInGraph) missingPaths.add(path)

    const current = seeds.get(path) ?? {
      path,
      status,
      isInGraph,
      changes: [],
    }

    current.changes.push(originalChange)
    seeds.set(path, current)
  }

  for (const change of changes) {
    add(change.path, change.status, change)

    if (change.status === 'renamed' && change.previousPath) {
      add(change.previousPath, 'renamed_from', change)
    }
  }

  return { seeds, missingPaths }
}

function discoverTestFiles({ graph, scan, changes }) {
  const nodes = new Map(graph.nodes.map((node) => [node.path, node]))
  const paths = new Set()

  for (const node of graph.nodes) {
    if (isTestFilePath(node.path)) paths.add(node.path)
  }

  // Module 2's selected file list lets us count tests that Module 4/5 could not
  // represent as graph nodes, without reading any source content.
  for (const file of Array.isArray(scan?.files) ? scan.files : []) {
    if (isTestFilePath(file?.path)) paths.add(file.path)
  }

  // A changed test may be beyond Module 2's selection limit; it is still known to
  // exist at the head commit and must be recommended even without import metadata.
  for (const change of changes) {
    if (change.status !== 'deleted' && isTestFilePath(change.path)) paths.add(change.path)
  }

  return [...paths].sort(compare).map((path) => {
    const node = nodes.get(path) ?? null

    return {
      path,
      node,
      parseStatus: node?.parseStatus ?? 'unavailable',
      dependenciesKnown: Boolean(node?.dependenciesKnown),
      inGraph: Boolean(node),
    }
  })
}

function buildChangedTestFiles(changes) {
  const changedTestFiles = []
  const recommendations = new Map()

  const addChangedTest = ({ path, status, previousPath = null, canRun, reasonCode }) => {
    const entry = {
      path,
      status,
      ...(previousPath && { previousPath }),
      canRun,
      reasonCode,
    }
    changedTestFiles.push(entry)

    if (!canRun) return

    const existing = recommendations.get(path) ?? {
      path,
      relationship: 'changed',
      distance: 0,
      recommendationReason: 'This test file itself changed in the comparison.',
      relatedChangedFiles: [],
      dependencyChains: [],
    }

    existing.relatedChangedFiles.push(path)
    recommendations.set(path, existing)
  }

  for (const change of changes) {
    if (change.status === 'deleted') {
      if (isTestFilePath(change.path)) {
        addChangedTest({
          path: change.path,
          status: 'deleted',
          canRun: false,
          reasonCode: 'deleted_test_file',
        })
      }
      continue
    }

    if (isTestFilePath(change.path)) {
      addChangedTest({
        path: change.path,
        status: change.status,
        previousPath: change.previousPath ?? null,
        canRun: true,
        reasonCode: 'changed_test_file',
      })
    }

    if (change.status === 'renamed' && change.previousPath && isTestFilePath(change.previousPath)) {
      addChangedTest({
        path: change.previousPath,
        status: 'renamed_from',
        previousPath: change.path,
        canRun: false,
        reasonCode: 'renamed_test_path',
      })
    }
  }

  changedTestFiles.sort((a, b) => compare(a.path, b.path) || compare(a.status, b.status))

  return { changedTestFiles, recommendations }
}

function makeLimitations(reasons) {
  const messages = {
    graph_partial: 'The dependency graph is partial, so some import relationships may be missing.',
    test_file_unavailable: 'Some identified test files were not available to the parser or graph.',
    test_file_unparsed: 'Some identified test files could not be parsed; their imports are unknown.',
    test_dependencies_unknown: 'Some parsed test files have incomplete dependency information.',
    files_not_analyzed: 'Some source files were not fully analyzed.',
    non_literal_imports: 'Some imports are computed and cannot be resolved deterministically.',
    alias_imports: 'Path aliases or package-like specifiers cannot be mapped to repository files safely.',
    source_files_not_selected: 'Some repository files were outside the scan selection limits.',
    comparison_truncated: 'The Git comparison reached its file limit and may omit changed files.',
    ambiguous_imports: 'Some imports have multiple possible targets and were not guessed.',
    depth_limit: 'The import traversal reached the selected depth limit.',
    changed_source_not_mapped: 'Some changed source files were not represented in the stored graph.',
    recommendations_truncated: 'Only the first 100 recommendations are listed; the count includes all found recommendations.',
    no_test_files_found: 'No files matching the supported JavaScript/TypeScript test conventions were identified.',
    removed_path_resolution_limited: 'Deleted or renamed paths are matched only when Module 5 can resolve an existing unresolved relative import to that exact path.',
    config_files_changed: 'Project or test-runner configuration changed. Its effect on test selection is not analyzed.',
  }

  return [...reasons].sort(compare).map((code) => ({
    code,
    message: messages[code] ?? 'The analysis has a known coverage limitation.',
  }))
}

/**
 * Pure recommendation algorithm. It accepts only safe metadata and a Module 5 graph.
 * `context` is supplied by changeImpactService.withAnalysisContext while its lock is
 * held and after its repository/revision revalidation has succeeded.
 */
export function analyzeTestRecommendations(context) {
  const {
    repositoryId,
    snapshot,
    graph,
    comparison,
    impactResult,
    maxDepth,
    result: changeImpactResult,
  } = context

  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new AppError(409, 'Build the dependency graph before recommending regression tests.')
  }

  const changes = comparison.changes ?? []
  const nodePaths = new Set(graph.nodes.map((node) => node.path))
  const reverse = buildReverseEdges(graph)
  const { seeds, missingPaths } = changedPathSeeds(changes, nodePaths)
  const missingImporters = findMissingPathImporters(graph, missingPaths)
  const testFiles = discoverTestFiles({ graph, scan: snapshot?.scan, changes })
  const testFilePaths = new Set(testFiles.map((file) => file.path))
  const candidateByPath = new Map(testFiles.map((file) => [file.path, file]))
  const { changedTestFiles, recommendations } = buildChangedTestFiles(changes)
  const partialReasons = new Set(impactResult?.partialReasons ?? [])
  const impactNotices = new Set(impactResult?.notices ?? [])

  // Module 7 treats configuration changes as notices because they do not affect its
  // import graph. For test recommendations, however, package/test-runner configuration
  // can change which tests are relevant, so do not report this result as complete.
  if (impactNotices.has('config_files_changed')) {
    partialReasons.add('config_files_changed')
  }

  let isDepthLimited = false

  for (const file of testFiles) {
    if (!file.inGraph) partialReasons.add('test_file_unavailable')
    else if (file.parseStatus !== 'parsed') partialReasons.add('test_file_unparsed')
    else if (!file.dependenciesKnown) partialReasons.add('test_dependencies_unknown')
  }

  if (graph.status !== 'complete') partialReasons.add('graph_partial')

  for (const seed of seeds.values()) {
    const first = seed.isInGraph
      ? reverse.get(seed.path) ?? []
      : missingImporters.get(seed.path) ?? []

    if (
      !seed.isInGraph &&
      CODE_FILE_PATTERN.test(seed.path) &&
      !isTestFilePath(seed.path) &&
      seed.status !== 'deleted' &&
      seed.status !== 'renamed_from'
    ) {
      partialReasons.add('changed_source_not_mapped')
    }

    const { reached, isDepthLimited: limited } = traverseImporters({
      seed: seed.path,
      first,
      reverse,
      maxDepth,
    })
    isDepthLimited ||= limited

    for (const testPath of testFilePaths) {
      const entry = reached.get(testPath)
      if (!entry) continue

      const chain = buildDependencyChain(testPath, seed.path, reached)
      if (!chain) continue

      const existing = recommendations.get(testPath) ?? {
        path: testPath,
        relationship: chain.relationship,
        distance: chain.distance,
        recommendationReason:
          chain.relationship === 'direct'
            ? 'This test file directly imports a changed file.'
            : 'This test file imports another file that depends on changed code.',
        relatedChangedFiles: [],
        dependencyChains: [],
      }

      existing.relatedChangedFiles.push(seed.path)
      const previousDistance = existing.distance
      existing.distance = Math.min(previousDistance, chain.distance)
      if (
        existing.relationship !== 'changed' &&
        (chain.distance < previousDistance ||
          (chain.distance === previousDistance && chain.relationship === 'direct'))
      ) {
        existing.relationship = chain.relationship
      }
      existing.dependencyChains.push(chain)
      recommendations.set(testPath, existing)
    }
  }

  if (isDepthLimited) partialReasons.add('depth_limit')
  if (comparison.isTruncated) partialReasons.add('comparison_truncated')
  if ((graph.statusReasons ?? []).length > 0) partialReasons.add('graph_partial')

  if (
    changes.some(
      (change) =>
        (change.status === 'deleted' || change.status === 'renamed') &&
        (CODE_FILE_PATTERN.test(change.path) ||
          (typeof change.previousPath === 'string' && CODE_FILE_PATTERN.test(change.previousPath))),
    )
  ) {
    // Removed code paths may have importers that cannot be reconstructed from the
    // head graph. Deleting documentation or other non-code assets does not affect
    // import-based test recommendation completeness.
    partialReasons.add('removed_path_resolution_limited')
  }

  const aliasImportCount = (graph.externalDependencies ?? []).filter((item) =>
    ALIAS_CLASSIFICATIONS.has(item.classification),
  ).length
  const nonLiteralImportCount = graph.summary?.unresolvedNonLiteralCount ?? 0
  const unknownDependencyFileCount = graph.nodes.filter(
    (node) => CODE_CATEGORIES.has(node.category) && !node.dependenciesKnown,
  ).length

  if (aliasImportCount > 0) partialReasons.add('alias_imports')
  if (nonLiteralImportCount > 0) partialReasons.add('non_literal_imports')

  const changedStems = [...seeds.keys()].flatMap((path) => {
    const stem = path.replace(/\.[^./]+$/, '')
    return stem.endsWith('/index') ? [stem, stem.slice(0, -'/index'.length)] : [stem]
  })
  const hasRelevantPackageAlias = (graph.externalDependencies ?? []).some(
    (item) =>
      item.classification === 'package_or_alias' &&
      typeof item.specifier === 'string' &&
      item.specifier.includes('/') &&
      changedStems.some((stem) => stem === item.specifier || stem.endsWith(`/${item.specifier}`)),
  )
  if (hasRelevantPackageAlias) partialReasons.add('alias_imports')
  if (unknownDependencyFileCount > 0) partialReasons.add('files_not_analyzed')

  for (const item of Array.isArray(snapshot?.scan?.files) ? snapshot.scan.files : []) {
    if (isTestFilePath(item?.path) && !candidateByPath.has(item.path)) {
      partialReasons.add('test_file_unavailable')
    }
  }

  const finalizedRecommendations = [...recommendations.values()]
    .map((item) => ({
      ...item,
      relatedChangedFiles: uniqueSorted(item.relatedChangedFiles),
      dependencyChains: item.dependencyChains
        .sort((a, b) => a.distance - b.distance || compare(a.changedPath, b.changedPath))
        .slice(0, MAX_CHAINS_PER_TEST),
    }))
    .sort((a, b) => {
      const rank = { changed: 0, direct: 1, transitive: 2 }
      return (
        rank[a.relationship] - rank[b.relationship] ||
        a.distance - b.distance ||
        compare(a.path, b.path)
      )
    })

  const relatedPathsByChanged = new Set(
    finalizedRecommendations.flatMap((item) => item.relatedChangedFiles),
  )
  const uncoveredChangedFiles = []

  for (const change of changes) {
    if (!CODE_FILE_PATTERN.test(change.path) || isTestFilePath(change.path)) continue

    if (!relatedPathsByChanged.has(change.path)) {
      uncoveredChangedFiles.push({
        path: change.path,
        status: change.status,
        reasonCode: nodePaths.has(change.path)
          ? 'no_identified_test_dependency'
          : 'changed_source_not_mapped',
      })
    }

    if (
      change.status === 'renamed' &&
      change.previousPath &&
      CODE_FILE_PATTERN.test(change.previousPath) &&
      !relatedPathsByChanged.has(change.previousPath)
    ) {
      uncoveredChangedFiles.push({
        path: change.previousPath,
        status: 'renamed_from',
        reasonCode: nodePaths.has(change.previousPath)
          ? 'no_identified_test_dependency'
          : 'changed_source_not_mapped',
      })
    }
  }

  uncoveredChangedFiles.sort((a, b) => compare(a.path, b.path))
  if (uncoveredChangedFiles.some((file) => file.reasonCode === 'changed_source_not_mapped')) {
    partialReasons.add('changed_source_not_mapped')
  }

  const totalRecommendationCount = finalizedRecommendations.length
  if (totalRecommendationCount > MAX_RECOMMENDED_TESTS) {
    partialReasons.add('recommendations_truncated')
  }

  const listedRecommendations = finalizedRecommendations.slice(0, MAX_RECOMMENDED_TESTS)
  const changedTestRunnableCount = changedTestFiles.filter((file) => file.canRun).length
  const directCount = finalizedRecommendations.filter((item) => item.relationship === 'direct').length
  const transitiveCount = finalizedRecommendations.filter(
    (item) => item.relationship === 'transitive',
  ).length
  const changedCount = finalizedRecommendations.filter((item) => item.relationship === 'changed').length

  // The code files are the only graph nodes counted as parsed/unparsed here. Supporting
  // nodes such as package.json and README are intentionally excluded.
  const codeNodes = graph.nodes.filter((node) => CODE_CATEGORIES.has(node.category))
  const parsedCodeFileCount = codeNodes.filter((node) => node.parseStatus === 'parsed').length
  const unparsedCodeFileCount = codeNodes.length - parsedCodeFileCount
  const parsedTestFileCount = testFiles.filter((file) => file.parseStatus === 'parsed').length
  const unparsedTestFileCount = testFiles.length - parsedTestFileCount
  const unknownTestDependencyCount = testFiles.filter(
    (file) => file.inGraph && !file.dependenciesKnown,
  ).length

  const partial = partialReasons.size > 0
  const reasonCodes = [...partialReasons].sort(compare)
  const baseResult = changeImpactResult?.comparison
    ? changeImpactResult
    : null

  return {
    repositoryId,
    comparison: baseResult?.comparison ?? {
      status: comparison.status,
      aheadBy: comparison.aheadBy,
      behindBy: comparison.behindBy,
      totalCommits: comparison.totalCommits,
      comparedFileCount: changes.length,
      isTruncated: Boolean(comparison.isTruncated),
    },
    recommendationStatus: partial ? 'partial' : 'complete',
    notices: testFiles.length === 0 ? ['no_test_files_found'] : [],
    summary: {
      identifiedTestFileCount: testFiles.length,
      parsedTestFileCount,
      unparsedTestFileCount,
      recommendedTestCount: totalRecommendationCount,
      listedRecommendedTestCount: listedRecommendations.length,
      directlyRelatedTestCount: directCount,
      transitivelyRelatedTestCount: transitiveCount,
      changedTestRecommendationCount: changedCount,
      changedTestFileCount: changedTestFiles.length,
      runnableChangedTestFileCount: changedTestRunnableCount,
      uncoveredChangedFileCount: uncoveredChangedFiles.length,
      unknownTestDependencyCount,
      maxDepth,
      isRecommendationsTruncated: totalRecommendationCount > MAX_RECOMMENDED_TESTS,
    },
    changedTestFiles,
    recommendedTests: listedRecommendations,
    uncoveredChangedFiles,
    graphCoverage: {
      status: graph.status,
      statusReasons: [...(graph.statusReasons ?? [])],
      nodeCount: graph.nodes.length,
      codeFileCount: codeNodes.length,
      parsedCodeFileCount,
      unparsedCodeFileCount,
      unknownDependencyFileCount,
      aliasImportCount,
      nonLiteralImportCount,
    },
    testCoverage: {
      identifiedTestFileCount: testFiles.length,
      parsedTestFileCount,
      unparsedTestFileCount,
      unavailableTestFileCount: testFiles.filter((file) => !file.inGraph).length,
      unknownDependencyTestFileCount: unknownTestDependencyCount,
      resolvedMissingPathImporterCount: [...missingImporters.values()].reduce(
        (count, entries) => count + entries.length,
        0,
      ),
    },
    reasonCodes,
    limitations: makeLimitations(reasonCodes),
  }
}

export function createTestRecommendationService({ changeImpact }) {
  if (!changeImpact || typeof changeImpact.withAnalysisContext !== 'function') {
    throw new TypeError('A lock-protected change impact service is required.')
  }

  return {
    /** Reuses Module 7 validation, comparison, graph and revision under one shared lock. */
    recommend(repositoryId, body) {
      return changeImpact.withAnalysisContext(repositoryId, body, analyzeTestRecommendations)
    },
  }
}

export const testRecommendationService = createTestRecommendationService({
  changeImpact: changeImpactService,
})
