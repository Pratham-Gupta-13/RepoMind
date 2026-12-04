import { AppError } from '../utils/app-error.js'
import { createModuleResolver } from './module-resolver.js'
import { repositoryStore } from './repository-store.js'

const REPOSITORY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const CONFIG_FILE_PATTERN = /(^|\/)(package|tsconfig|jsconfig)\.json$/i
const DOCUMENTATION_PATTERN = /(^|\/)readme(\.md)?$/i

// Plain code unit order, so that results do not depend on the server's locale.
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function categorize(path) {
  if (/\.d\.ts$/i.test(path)) return 'type_declaration'
  if (/\.tsx?$/i.test(path)) return 'typescript'
  if (/\.(jsx?|mjs|cjs)$/i.test(path)) return 'javascript'
  if (CONFIG_FILE_PATTERN.test(path)) return 'config'
  if (DOCUMENTATION_PATTERN.test(path)) return 'documentation'

  return 'other'
}

/**
 * The statements of one file that refer to another module: its imports, and its
 * re-exports. Function calls are not file-level dependencies.
 */
function dependencyStatements(file) {
  const statements = file.imports.map((record) => ({
    type: record.type,
    specifier: record.specifier ?? null,
    startLine: record.startLine,
    endLine: record.endLine,
    typeOnly: Boolean(record.typeOnly),
    bindings: record.bindings ?? [],
  }))
  // The analysis has one record per re-exported name; one statement gives one edge.
  const reExports = new Map()

  for (const record of file.exports) {
    if (record.type !== 're_export' && record.type !== 'export_all') continue

    const { type, name, startLine, endLine } = record
    const specifier = record.specifier ?? null
    const typeOnly = Boolean(record.typeOnly)
    const statement = { type, specifier, startLine, endLine, typeOnly, bindings: [] }

    if (type === 'export_all') {
      // "export * as name from" binds a namespace; "export * from" binds nothing.
      if (name !== '*') {
        statement.bindings.push({ kind: 'namespace', imported: '*', local: name, typeOnly })
      }
      statements.push(statement)
      continue
    }

    const key = JSON.stringify([startLine, endLine, specifier])
    const existing = reExports.get(key)
    const target = existing ?? statement

    // For a re-export, "local" is the name under which the binding is exported.
    target.bindings.push({
      kind: record.localName === 'default' ? 'default' : 'named',
      imported: record.localName ?? name,
      local: name,
      typeOnly,
    })
    target.typeOnly &&= typeOnly

    if (!existing) {
      reExports.set(key, statement)
      statements.push(statement)
    }
  }

  return statements.sort(
    (a, b) =>
      a.startLine - b.startLine ||
      a.endLine - b.endLine ||
      compare(String(a.specifier), String(b.specifier)) ||
      compare(a.type, b.type),
  )
}

/**
 * Tarjan's strongly connected components algorithm. It uses its own stack, so a
 * long dependency chain cannot overflow the call stack.
 * graph is a Map from each node to an array of the nodes it points to.
 */
export function findStronglyConnectedComponents(graph) {
  const index = new Map()
  const lowLink = new Map()
  const stack = []
  const onStack = new Set()
  const components = []
  const lower = (node, value) => lowLink.set(node, Math.min(lowLink.get(node), value))

  function open(node, work) {
    index.set(node, index.size)
    lowLink.set(node, index.get(node))
    stack.push(node)
    onStack.add(node)
    work.push({ node, next: 0 })
  }

  for (const root of graph.keys()) {
    if (index.has(root)) continue

    const work = []
    open(root, work)

    while (work.length > 0) {
      const frame = work.at(-1)
      const neighbours = graph.get(frame.node) ?? []

      if (frame.next < neighbours.length) {
        const neighbour = neighbours[frame.next]
        frame.next += 1

        if (!index.has(neighbour)) open(neighbour, work)
        else if (onStack.has(neighbour)) lower(frame.node, index.get(neighbour))

        continue
      }

      // Every neighbour has been visited.
      work.pop()

      if (work.length > 0) lower(work.at(-1).node, lowLink.get(frame.node))

      if (lowLink.get(frame.node) === index.get(frame.node)) {
        const component = stack.splice(stack.lastIndexOf(frame.node))

        for (const node of component) onStack.delete(node)
        components.push(component)
      }
    }
  }

  return components
}

/**
 * Groups of files that depend on each other: components with several files, and
 * single files that import themselves.
 */
function findCircularDependencies(graph, edges) {
  const groups = findStronglyConnectedComponents(graph)
    .filter((files) => files.length > 1 || graph.get(files[0]).includes(files[0]))
    .map((files) => files.sort(compare))
    .sort((a, b) => compare(a[0], b[0]))

  return groups.map((files) => {
    const members = new Set(files)

    return {
      files,
      isSelfImport: files.length === 1,
      includesTypeOnlyImports: edges.some(
        (edge) => edge.typeOnly && members.has(edge.source) && members.has(edge.target),
      ),
    }
  })
}

/** Replaces "resolved" when the imported file was found but never analyzed. */
function checkTarget(resolution, filesByPath) {
  if (resolution.resolutionStatus !== 'resolved') return resolution

  const { parseStatus, skipReason } = filesByPath.get(resolution.target)

  if (parseStatus === 'parsed') return resolution

  return parseStatus === 'parse_error'
    ? { ...resolution, resolutionStatus: 'target_parse_error', reason: 'parse_error' }
    : { ...resolution, resolutionStatus: 'target_skipped', reason: skipReason ?? 'skipped' }
}

/** Builds the graph for an analysis: { status, files: [...] }. */
export function buildDependencyGraph(analysis) {
  const files = [...analysis.files].sort((a, b) => compare(a.path, b.path))
  const filesByPath = new Map(files.map((file) => [file.path, file]))
  const resolver = createModuleResolver(filesByPath.keys())
  const edges = []
  const externalDependencies = []

  for (const file of files) {
    if (file.parseStatus !== 'parsed') continue

    for (const statement of dependencyStatements(file)) {
      const resolution = checkTarget(resolver.resolve(file.path, statement.specifier), filesByPath)
      const { resolutionStatus, target = null, reason, candidates, classification } = resolution
      const source = file.path

      if (classification) {
        externalDependencies.push({ source, ...statement, resolutionStatus, classification })
      } else {
        edges.push({
          source,
          target,
          ...statement,
          resolutionStatus,
          ...(reason && { reason }),
          ...(candidates && { candidates }),
        })
      }
    }
  }

  // Unique file-to-file relationships, however many statements create each one.
  const dependencies = new Map(files.map((file) => [file.path, new Set()]))
  const dependents = new Map(files.map((file) => [file.path, new Set()]))

  for (const { source, target } of edges) {
    if (target === null) continue

    dependencies.get(source).add(target)
    dependents.get(target).add(source)
  }

  const sortedList = (set) => [...set].sort(compare)
  const nodes = files.map(({ path, parseStatus, skipReason, truncated }) => ({
    id: path,
    path,
    category: categorize(path),
    parseStatus,
    ...(skipReason && { skipReason }),
    // False when this file's own list of dependencies is missing or incomplete.
    dependenciesKnown: parseStatus === 'parsed' && !truncated,
    dependencyCount: dependencies.get(path).size,
    dependentCount: dependents.get(path).size,
    dependencies: sortedList(dependencies.get(path)),
    dependents: sortedList(dependents.get(path)),
  }))
  const circularDependencies = findCircularDependencies(
    new Map(nodes.map((node) => [node.path, node.dependencies])),
    edges,
  )
  const statements = [...edges, ...externalDependencies]
  const count = (list, predicate) => list.filter(predicate).length
  const withStatus = (...wanted) => count(edges, (edge) => wanted.includes(edge.resolutionStatus))
  const unresolvedLocal = withStatus('unresolved_local')
  const nonLiteral = withStatus('unresolved_non_literal')

  const statusReasons = [
    analysis.status !== 'complete' && 'analysis_partial',
    unresolvedLocal > 0 && 'unresolved_local_imports',
    nonLiteral > 0 && 'non_literal_imports',
  ].filter(Boolean)

  return {
    status: statusReasons.length === 0 ? 'complete' : 'partial',
    statusReasons,
    summary: {
      selectedFileCount: files.length,
      parsedFileCount: count(files, (file) => file.parseStatus === 'parsed'),
      graphNodeCount: nodes.length,
      // Statement counts: one per import or re-export statement.
      dependencyStatementCount: statements.length,
      edgeCount: edges.length,
      resolvedDependencyCount: withStatus('resolved'),
      unparsedTargetDependencyCount: withStatus('target_parse_error', 'target_skipped'),
      unresolvedLocalDependencyCount: unresolvedLocal,
      unresolvedNonLiteralCount: nonLiteral,
      externalDependencyCount: externalDependencies.length,
      dynamicImportCount: count(statements, (item) => item.type === 'dynamic_import'),
      typeOnlyDependencyCount: count(statements, (item) => item.typeOnly),
      reExportCount: count(statements, (item) => ['re_export', 'export_all'].includes(item.type)),
      // Relationship counts: each pair of files is counted once.
      uniqueDependencyCount: nodes.reduce((total, node) => total + node.dependencyCount, 0),
      circularDependencyGroupCount: circularDependencies.length,
      isolatedFileCount: count(
        nodes,
        (node) =>
          node.parseStatus === 'parsed' && node.dependencyCount === 0 && node.dependentCount === 0,
      ),
    },
    nodes,
    edges,
    externalDependencies,
    circularDependencies,
  }
}

const notFound = () => new AppError(404, 'Repository not found or expired. Connect it again.')

export function createDependencyGraphService({ store, build = buildDependencyGraph }) {
  let isBuilding = false

  async function requireRepository(repositoryId) {
    if (!REPOSITORY_ID_PATTERN.test(repositoryId) || !(await store.getSnapshot(repositoryId))) {
      throw notFound()
    }
  }

  async function buildAndStore(repositoryId) {
    await requireRepository(repositoryId)

    // Read first: if the analysis changes from here on, the graph is not saved.
    const revision = await store.getAnalysisRevision(repositoryId)
    const analysis = await store.getAnalysis(repositoryId)

    if (!analysis) {
      throw new AppError(409, 'Parse the source files before building the dependency graph.')
    }

    const graph = build(analysis)

    if (!(await store.saveDependencyGraph(repositoryId, graph, revision))) {
      await requireRepository(repositoryId)

      throw new AppError(
        409,
        'The code analysis changed while the graph was being built. Build it again.',
      )
    }

    return { repositoryId, ...graph }
  }

  return {
    /** Builds the graph and replaces any earlier one. */
    async buildGraph(repositoryId) {
      if (isBuilding) {
        throw new AppError(
          409,
          'A dependency graph is already being built. Try again when it has finished.',
        )
      }

      isBuilding = true

      try {
        return await buildAndStore(repositoryId)
      } finally {
        isBuilding = false
      }
    },

    async getGraph(repositoryId) {
      await requireRepository(repositoryId)

      const graph = await store.getDependencyGraph(repositoryId)

      if (!graph) {
        throw new AppError(404, 'No dependency graph is available. Build it first.')
      }

      return { repositoryId, ...graph }
    },
  }
}

export const dependencyGraphService = createDependencyGraphService({ store: repositoryStore })