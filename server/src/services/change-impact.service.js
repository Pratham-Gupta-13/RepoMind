import { AppError } from '../utils/app-error.js'
import { createModuleResolver } from './module-resolver.js'
import { gitCompareService, isFullSha, parseReference } from './git-compare.service.js'
import { githubClient } from './github-api.service.js'
import { repositoryStore } from './repository-store.js'

const REPOSITORY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const DEFAULT_MAX_DEPTH = 10
export const MIN_MAX_DEPTH = 1
export const MAX_MAX_DEPTH = 50
// Import chains listed for one affected file; its other chains are only counted.
export const MAX_PATHS_PER_FILE = 3
// Imports of missing paths listed in a result; all are counted in the summary.
export const MAX_LISTED_REFERENCES = 500

const SOURCE_PATTERN = /\.(jsx?|mjs|cjs|tsx?)$/i
const SUPPORTING_FILE_PATTERN =
  /(^|\/)(package\.json|tsconfig\.json|jsconfig\.json|readme(\.md)?)$/i
const CONFIG_FILE_PATTERN = /(^|\/)(package|tsconfig|jsconfig)\.json$/i
const CODE_CATEGORIES = new Set(['javascript', 'typescript', 'type_declaration'])
const ALIAS_CLASSIFICATIONS = new Set(['path_alias_pattern', 'subpath_import'])

// Plain code unit order, so that results do not depend on the server's locale.
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * For every file, the files that import it: Map(imported -> Map(importer -> hop)).
 * A hop describes one importer-to-imported relationship: the first statement (by
 * line) that creates it, and whether every statement creating it is type-only.
 */
function buildReverseEdges(graph) {
  const nodePaths = new Set(graph.nodes.map((node) => node.path))
  const reverse = new Map()

  for (const edge of graph.edges) {
    const { source, target } = edge

    if (target === null || !nodePaths.has(source) || !nodePaths.has(target)) continue

    if (!reverse.has(target)) reverse.set(target, new Map())

    const importers = reverse.get(target)
    const hop = importers.get(source)

    if (!hop) {
      importers.set(source, {
        statementType: edge.type,
        line: edge.startLine,
        typeOnly: Boolean(edge.typeOnly),
      })
      continue
    }

    hop.typeOnly &&= Boolean(edge.typeOnly)

    if (edge.startLine < hop.line) {
      hop.line = edge.startLine
      hop.statementType = edge.type
    }
  }

  // One sorted list per file, so that no search has to sort again.
  return new Map(
    [...reverse].map(([target, importers]) => [
      target,
      [...importers].sort(([a], [b]) => compare(a, b)),
    ]),
  )
}

/**
 * Imports in the graph that point at a path which is not in the graph: the path was
 * deleted or renamed, or it is a changed file that the graph does not hold. Module 5
 * records such an import as unresolved; resolving it again with the path added to
 * the file list shows which of them mean that path.
 * Returns Map(path -> [{ importer, line, statementType, typeOnly }]).
 */
function findReferencesToMissingPaths(graph, missingPaths) {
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

    const isEarlier = !existing || edge.startLine < existing.line

    importers.set(edge.source, {
      importer: edge.source,
      line: isEarlier ? edge.startLine : existing.line,
      statementType: isEarlier ? edge.type : existing.statementType,
      // Type-only only when every statement that creates the relationship is.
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

/**
 * Breadth-first search over importers. "first" holds the files that import the
 * changed path directly, with their hops. Returns Map(file -> { distance, toward,
 * hop }) for every file reached, never visiting a file twice, so that circular
 * imports end, and stopping after maxDepth steps.
 */
function findImporters({ seed, first, reverse, maxDepth }) {
  const reached = new Map()
  let frontier = []

  for (const { importer, ...hop } of first) {
    if (importer === seed || reached.has(importer)) continue

    reached.set(importer, {
      distance: 1,
      toward: seed,
      hop: { importer, imported: seed, ...hop },
    })
    frontier.push(importer)
  }

  const hasUnvisited = (file) =>
    (reverse.get(file) ?? []).some(([importer]) => importer !== seed && !reached.has(importer))

  let depth = 1

  while (frontier.length > 0 && depth < maxDepth) {
    const next = []

    for (const file of frontier) {
      for (const [importer, hop] of reverse.get(file) ?? []) {
        if (importer === seed || reached.has(importer)) continue

        reached.set(importer, {
          distance: depth + 1,
          toward: file,
          hop: { importer, imported: file, ...hop },
        })
        next.push(importer)
      }
    }

    frontier = next
    depth += 1
  }

  return { reached, isDepthLimited: frontier.some(hasUnvisited) }
}

/** The chain of files from an affected file to the changed one, and each hop. */
function buildChain(file, reached, seed) {
  const files = [file]
  const hops = []
  let current = file

  // Every step moves one file closer to the seed, so this ends.
  while (current !== seed) {
    const { toward, hop } = reached.get(current)

    hops.push(hop)
    files.push(toward)
    current = toward
  }

  return { files, hops }
}

function unmappedReason(path) {
  return SOURCE_PATTERN.test(path) || SUPPORTING_FILE_PATTERN.test(path)
    ? 'not_selected'
    : 'unsupported_file_type'
}

/**
 * Analyzes the impact of changes on a dependency graph. Pure: no I/O.
 * graph is a Module 5 graph; changes come from normalizeChanges; scan is the
 * repository's file-tree summary (optional).
 */
export function analyzeChangeImpact({
  graph,
  changes,
  maxDepth = DEFAULT_MAX_DEPTH,
  scan = null,
  comparison = {},
}) {
  const nodes = new Map(graph.nodes.map((node) => [node.path, node]))
  const reverse = buildReverseEdges(graph)
  const partialReasons = new Set()

  // 1. Decide what each change means for the graph.
  // A "seed" is a path whose importers are looked up. Real seeds are graph files.
  const seeds = []
  const changedFiles = []
  const missingPaths = new Set()
  const unmappedFiles = []

  for (const change of changes) {
    const entry = {
      path: change.path,
      ...(change.previousPath && { previousPath: change.previousPath }),
      status: change.status,
      additions: change.additions,
      deletions: change.deletions,
    }
    const addSeed = (path, kind) => {
      const isInGraph = nodes.has(path)

      if (!isInGraph) missingPaths.add(path)

      // A path can be both added and the old path of a rename; look it up once.
      if (seeds.some((seed) => seed.path === path)) return isInGraph

      // "unmapped" marks a changed file that exists but is not in the graph.
      const label = isInGraph || kind === 'deleted' || kind === 'renamed_from' ? kind : 'unmapped'

      seeds.push({ path, kind, label, isInGraph, owner: entry })

      return isInGraph
    }

    if (change.status === 'deleted') {
      // A deleted file cannot be in the graph of the head commit.
      if (addSeed(change.path, 'deleted')) partialReasons.add('graph_mismatch')
      entry.graph = 'removed'
    } else {
      if (addSeed(change.path, change.status === 'added' ? 'added' : 'changed')) {
        entry.graph = 'mapped'
        entry.parseStatus = nodes.get(change.path).parseStatus
      } else {
        entry.graph = 'unmapped'
        entry.reason = unmappedReason(change.path)
        unmappedFiles.push({ path: change.path, status: change.status, reason: entry.reason })

        // A README or configuration file that the graph lacks cannot hide an importer.
        if (SOURCE_PATTERN.test(change.path)) partialReasons.add('unmapped_source_files')
      }

      if (change.status === 'renamed' && change.previousPath) {
        if (addSeed(change.previousPath, 'renamed_from')) partialReasons.add('graph_mismatch')
      }
    }

    changedFiles.push(entry)
  }

  // 2. Imports that still point at deleted, renamed or unmapped paths.
  const references = findReferencesToMissingPaths(graph, missingPaths)
  const unresolvedReferences = []

  for (const seed of seeds) {
    if (seed.isInGraph) continue

    for (const reference of references.get(seed.path)) {
      unresolvedReferences.push({
        path: reference.importer,
        referencedPath: seed.path,
        change: seed.label,
        line: reference.line,
        statementType: reference.statementType,
      })
    }
  }

  unresolvedReferences.sort(
    (a, b) => compare(a.path, b.path) || compare(a.referencedPath, b.referencedPath),
  )

  const unresolvedReferenceCount = unresolvedReferences.length

  // Every one of these files is still listed as affected; only the list of the imports
  // themselves is cut, so that the response stays small.
  unresolvedReferences.length = Math.min(unresolvedReferences.length, MAX_LISTED_REFERENCES)

  // 3. Follow the importers of every seed.
  const changedInGraph = new Set(
    seeds.filter((seed) => seed.isInGraph && seed.kind !== 'deleted').map((seed) => seed.path),
  )
  const affected = new Map()
  let isDepthLimited = false

  for (const seed of seeds) {
    const first = seed.isInGraph
      ? (reverse.get(seed.path) ?? []).map(([importer, hop]) => ({ importer, ...hop }))
      : references.get(seed.path).map(({ importer, ...hop }) => ({ importer, ...hop }))
    const { reached, isDepthLimited: limited } = findImporters({
      seed: seed.path,
      first,
      reverse,
      maxDepth,
    })

    isDepthLimited ||= limited
    seed.reached = reached
    seed.reachedCount = reached.size
    seed.directCount = first.length

    for (const [file, { distance }] of reached) {
      if (changedInGraph.has(file)) continue

      const entry = affected.get(file) ?? { path: file, distance, reachedFrom: [] }

      entry.distance = Math.min(entry.distance, distance)
      entry.reachedFrom.push({ seed, distance })
      affected.set(file, entry)
    }
  }

  // 4. Circular imports that involve a changed or affected file.
  const touched = new Set([...changedInGraph, ...affected.keys()])
  const circularDependencies = (graph.circularDependencies ?? [])
    .filter((group) => group.files.some((file) => touched.has(file)))
    .map((group) => ({
      files: [...group.files],
      includesChangedFile: group.files.some((file) => changedInGraph.has(file)),
    }))
  const inCycle = new Set(circularDependencies.flatMap((group) => group.files))

  const affectedFiles = [...affected.values()]
    .map(({ path, distance, reachedFrom }) => {
      reachedFrom.sort((a, b) => a.distance - b.distance || compare(a.seed.path, b.seed.path))

      return {
        path,
        impact: distance === 1 ? 'direct' : 'transitive',
        distance,
        category: nodes.get(path).category,
        inCircularDependency: inCycle.has(path),
        changedFileCount: reachedFrom.length,
        // Chains are built for the few that are listed only.
        paths: reachedFrom.slice(0, MAX_PATHS_PER_FILE).map((item) => {
          const { files, hops } = buildChain(path, item.seed.reached, item.seed.path)

          return {
            changedPath: item.seed.path,
            change: item.seed.label,
            distance: item.distance,
            files,
            hops,
            isTypeOnly: hops.every((hop) => hop.typeOnly),
          }
        }),
      }
    })
    .sort((a, b) => a.distance - b.distance || compare(a.path, b.path))

  for (const seed of seeds) {
    seed.owner.directDependentCount = (seed.owner.directDependentCount ?? 0) + seed.directCount
    seed.owner.reachedFileCount = Math.max(seed.owner.reachedFileCount ?? 0, seed.reachedCount)
  }

  // 5. How complete is the answer?
  const nodeList = graph.nodes
  // Configuration and documentation files are never parsed; only code files count here.
  const codeNodes = nodeList.filter((node) => CODE_CATEGORIES.has(node.category))
  const unparsedFileCount = codeNodes.filter((node) => node.parseStatus !== 'parsed').length
  const unknownDependencyFileCount = codeNodes.filter((node) => !node.dependenciesKnown).length
  const aliasImportCount = (graph.externalDependencies ?? []).filter((item) =>
    ALIAS_CLASSIFICATIONS.has(item.classification),
  ).length
  const nonLiteralImportCount = graph.summary?.unresolvedNonLiteralCount ?? 0

  // An import that two files could satisfy, where one of them changed, may or may not
  // be an import of the changed file.
  const changedOrMissing = new Set([...changedInGraph, ...missingPaths])

  if (
    graph.edges.some(
      (edge) =>
        edge.reason === 'ambiguous' &&
        Array.isArray(edge.candidates) &&
        edge.candidates.some((candidate) => changedOrMissing.has(candidate)),
    )
  ) {
    partialReasons.add('ambiguous_imports')
  }

  // A bare import such as "components/b" may be a project path (a baseUrl alias).
  // It matters only when it names the end of a changed file's path.
  const changedStems = [...changedInGraph].flatMap((path) => {
    const stem = path.replace(/\.[^./]+$/, '')

    return stem.endsWith('/index') ? [stem, stem.slice(0, -'/index'.length)] : [stem]
  })

  if (
    (graph.externalDependencies ?? []).some(
      (item) =>
        item.classification === 'package_or_alias' &&
        typeof item.specifier === 'string' &&
        item.specifier.includes('/') &&
        changedStems.some((stem) => stem === item.specifier || stem.endsWith(`/${item.specifier}`)),
    )
  ) {
    partialReasons.add('alias_imports')
  }

  if (unknownDependencyFileCount > 0) partialReasons.add('files_not_analyzed')
  if (nonLiteralImportCount > 0) partialReasons.add('non_literal_imports')
  if (aliasImportCount > 0) partialReasons.add('alias_imports')
  if (scan && (scan.skippedOverLimitCount > 0 || scan.skippedTooLargeCount > 0)) {
    partialReasons.add('source_files_not_selected')
  }
  if (comparison.isTruncated) partialReasons.add('comparison_truncated')
  if (comparison.invalidPathCount > 0) partialReasons.add('invalid_paths')
  if (comparison.unknownStatusCount > 0) partialReasons.add('unknown_file_status')
  if (isDepthLimited) partialReasons.add('depth_limit')

  const notices = []

  if (changes.length === 0) notices.push('no_changes')
  if (changes.some((change) => CONFIG_FILE_PATTERN.test(change.path))) {
    notices.push('config_files_changed')
  }
  if (seeds.some((seed) => seed.kind === 'deleted' || seed.kind === 'renamed_from')) {
    notices.push('removed_paths_importers_unknown')
  }

  const countStatus = (status) => changes.filter((change) => change.status === status).length

  return {
    analysisStatus: partialReasons.size === 0 ? 'complete' : 'partial',
    partialReasons: [...partialReasons],
    notices,
    summary: {
      changedFileCount: changes.length,
      addedCount: countStatus('added'),
      modifiedCount: countStatus('modified'),
      deletedCount: countStatus('deleted'),
      renamedCount: countStatus('renamed'),
      mappedChangedFileCount: changedFiles.filter((file) => file.graph === 'mapped').length,
      unmappedChangedFileCount: unmappedFiles.length,
      removedChangedFileCount: changedFiles.filter((file) => file.graph === 'removed').length,
      directlyAffectedFileCount: affectedFiles.filter((file) => file.impact === 'direct').length,
      transitivelyAffectedFileCount: affectedFiles.filter((file) => file.impact === 'transitive')
        .length,
      affectedFileCount: affectedFiles.length,
      unresolvedReferenceCount,
      circularDependencyGroupCount: circularDependencies.length,
      maxDepth,
    },
    graphCoverage: {
      status: graph.status,
      statusReasons: [...(graph.statusReasons ?? [])],
      nodeCount: nodeList.length,
      codeFileCount: codeNodes.length,
      parsedFileCount: codeNodes.length - unparsedFileCount,
      unparsedFileCount,
      unknownDependencyFileCount,
      aliasImportCount,
      nonLiteralImportCount,
    },
    changedFiles,
    affectedFiles,
    unresolvedReferences,
    unmappedFiles,
    circularDependencies,
  }
}

const notFound = () => new AppError(404, 'Repository not found or expired. Connect it again.')

function parseMaxDepth(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_DEPTH

  if (!Number.isInteger(value) || value < MIN_MAX_DEPTH || value > MAX_MAX_DEPTH) {
    throw new AppError(
      400,
      `"maxDepth" must be a whole number from ${MIN_MAX_DEPTH} to ${MAX_MAX_DEPTH}.`,
    )
  }

  return value
}

export function createChangeImpactService({ store, compareService, github }) {
  // One comparison at a time keeps GitHub requests few and the checks simple.
  let isRunning = false

  /** The head commit SHA. It must be the commit the graph was built from. */
  async function resolveHead(head, repository) {
    const connected = repository.latestCommitSha.toLowerCase()
    const reference = head === undefined || head === null || head === '' ? null : head

    if (reference === null) return { sha: connected, ref: connected }

    if (typeof reference !== 'string') {
      throw new AppError(400, 'The head reference must be text.')
    }

    const value = reference.trim()

    if (isFullSha(value)) {
      if (value.toLowerCase() !== connected) throw staleGraph()

      return { sha: connected, ref: value.toLowerCase() }
    }

    if (/^[0-9a-f]{7,39}$/i.test(value)) {
      throw new AppError(
        400,
        'Abbreviated commit SHAs are not accepted for the head. Use the full SHA or the default branch name.',
      )
    }

    if (parseReference(value, 'The head reference') !== repository.defaultBranch) {
      throw new AppError(
        409,
        'The head must be the commit this repository was connected at, so that the dependency graph matches it. Use the default branch name or that commit SHA, or connect the repository again.',
      )
    }

    const sha = (
      await github.getBranchCommitSha(repository.owner, repository.name, value)
    ).toLowerCase()

    if (sha !== connected) throw staleGraph()

    return { sha, ref: value }
  }

  const staleGraph = () =>
    new AppError(
      409,
      'The head is not the commit the dependency graph was built from. Connect the repository again so that the files, graph and head match.',
    )

  async function run(repositoryId, body, operation = ({ result }) => result) {
    if (!REPOSITORY_ID_PATTERN.test(repositoryId)) throw notFound()

    const snapshot = await store.getSnapshot(repositoryId)

    if (!snapshot) throw notFound()

    const request = body !== null && typeof body === 'object' ? body : {}
    const baseRef = parseReference(request.base, 'The base reference')
    const maxDepth = parseMaxDepth(request.maxDepth)
    const { repository, scan } = snapshot

    // Read the revision first: if the analysis changes from here on, the graph read
    // below or the result is outdated.
    const revision = await store.getAnalysisRevision(repositoryId)
    const graph = await store.getDependencyGraph(repositoryId)

    if (!graph) {
      throw new AppError(409, 'Build the dependency graph before analyzing change impact.')
    }

    // No request to GitHub, not even for the branch, while GitHub asks us to wait.
    compareService.assertNotBlocked()

    const head = await resolveHead(request.head, repository)
    const comparison = await compareService.compare({
      owner: repository.owner,
      repo: repository.name,
      base: baseRef,
      headSha: head.sha,
    })

    if (!(await store.getSnapshot(repositoryId))) throw notFound()

    if ((await store.getAnalysisRevision(repositoryId)) !== revision) {
      throw new AppError(
        409,
        'The files or analysis changed while the comparison was running. Run it again.',
      )
    }

    const analysis = analyzeChangeImpact({
      graph,
      changes: comparison.changes,
      maxDepth,
      scan,
      comparison,
    })

    const result = {
      repositoryId,
      comparison: {
        base: { ref: baseRef, sha: comparison.baseSha },
        head: { ref: head.ref, sha: head.sha },
        mergeBaseSha: comparison.mergeBaseSha,
        status: comparison.status,
        aheadBy: comparison.aheadBy,
        behindBy: comparison.behindBy,
        totalCommits: comparison.totalCommits,
        comparedFileCount: comparison.changes.length,
        isTruncated: comparison.isTruncated,
        graphCommitSha: repository.latestCommitSha.toLowerCase(),
      },
      ...analysis,
      notices:
        comparison.status === 'behind'
          ? [...analysis.notices, 'head_behind_base']
          : analysis.notices,
    }

    // Internal consumers receive the exact graph and comparison that were checked
    // against this revision. The callback runs before the shared lock is released.
    return await operation({
      repositoryId,
      snapshot,
      repository,
      scan,
      graph,
      revision,
      comparison,
      maxDepth,
      impactResult: analysis,
      result,
    })
  }

  async function withLock(work, message) {
    if (isRunning) throw new AppError(409, message)

    isRunning = true

    try {
      return await work()
    } finally {
      isRunning = false
    }
  }

  return {
    /** Compares base with the connected commit and returns the unchanged Module 7 result. */
    analyze(repositoryId, body) {
      return withLock(
        () => run(repositoryId, body),
        'A change impact analysis is already running. Try again when it has finished.',
      )
    },

    /**
     * Internal, lock-protected extension point for Module 8. Its callback receives the
     * validated Module 7 result and the exact graph/revision used to produce it. It must
     * return a safe response; raw context is never sent directly by a route.
     */
    withAnalysisContext(repositoryId, body, callback) {
      if (typeof callback !== 'function') {
        throw new AppError(500, 'The internal analysis callback is invalid.')
      }

      return withLock(
        () => run(repositoryId, body, callback),
        'A repository analysis is already running. Try again when it has finished.',
      )
    },
  }
}

export const changeImpactService = createChangeImpactService({
  store: repositoryStore,
  compareService: gitCompareService,
  github: githubClient,
})
