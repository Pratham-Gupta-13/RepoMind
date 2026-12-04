// Graph building, cycle detection, service and storage, using synthetic analysis data.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { extractStructure } from '../src/services/ast-extractor.js'
import {
  buildDependencyGraph,
  createDependencyGraphService,
  findStronglyConnectedComponents,
} from '../src/services/dependency-graph.service.js'
import { createRepositoryStore } from '../src/services/repository-store.js'

// Builders for records shaped like the Module 4 output.
const imports = (specifier, line = 1, type = 'es_import', extra = {}) => ({
  filePath: 'unused',
  name: specifier ?? '(non-literal)',
  type,
  startLine: line,
  endLine: line,
  specifier,
  typeOnly: false,
  bindings: [],
  ...extra,
})
const reExport = (specifier, name, line = 1, extra = {}) => ({
  type: 're_export',
  name,
  localName: name,
  specifier,
  startLine: line,
  endLine: line,
  typeOnly: false,
  ...extra,
})
const exportAll = (specifier, line = 1, name = '*') => ({
  type: 'export_all',
  name,
  specifier,
  startLine: line,
  endLine: line,
  typeOnly: false,
})
const parsed = (path, importList = [], exportList = []) => ({
  path,
  parseStatus: 'parsed',
  imports: importList,
  exports: exportList,
  declarations: [],
  calls: [],
})
const unparsed = (path, parseStatus, skipReason) => ({
  ...parsed(path),
  parseStatus,
  ...(skipReason && { skipReason }),
})
/** Files from a map of path to relative specifiers: { 'a.js': ['./b'] }. */
const filesFrom = (tree) =>
  Object.entries(tree).map(([path, specifiers]) =>
    parsed(
      path,
      specifiers.map((specifier, index) => imports(specifier, index + 1)),
    ),
  )
const graphOf = (files, status = 'complete') => buildDependencyGraph({ status, files })
const node = (graph, path) => graph.nodes.find((item) => item.path === path)
const cycles = (tree) => graphOf(filesFrom(tree)).circularDependencies.map((group) => group.files)

describe('nodes and edges', () => {
  test('points each edge from the importer to the imported file', () => {
    const graph = graphOf(filesFrom({ 'src/app.js': ['./util'], 'src/util.js': [] }))

    assert.equal(graph.edges.length, 1)
    assert.equal(graph.edges[0].source, 'src/app.js')
    assert.equal(graph.edges[0].target, 'src/util.js')
    assert.deepEqual(node(graph, 'src/app.js').dependencies, ['src/util.js'])
    assert.deepEqual(node(graph, 'src/app.js').dependents, [])
    assert.deepEqual(node(graph, 'src/util.js').dependencies, [])
    assert.deepEqual(node(graph, 'src/util.js').dependents, ['src/app.js'])
  })

  test('records every edge field', () => {
    const bindings = [{ kind: 'named', imported: 'b', local: 'c', typeOnly: false }]
    const graph = graphOf([
      parsed('a.js', [imports('./b', 3, 'es_import', { endLine: 5, bindings })]),
      parsed('b.js'),
    ])

    assert.deepEqual(graph.edges[0], {
      source: 'a.js',
      target: 'b.js',
      type: 'es_import',
      specifier: './b',
      startLine: 3,
      endLine: 5,
      typeOnly: false,
      bindings,
      resolutionStatus: 'resolved',
    })
  })

  test('creates one node for every file, with a category', () => {
    const graph = graphOf([
      parsed('a.js'),
      parsed('b.tsx'),
      parsed('c.d.ts'),
      unparsed('package.json', 'skipped', 'unsupported_type'),
      unparsed('docs/README.md', 'skipped', 'unsupported_type'),
      unparsed('broken.ts', 'parse_error'),
    ])

    assert.deepEqual(
      graph.nodes.map((n) => [n.id, n.category, n.parseStatus, n.dependenciesKnown]),
      [
        ['a.js', 'javascript', 'parsed', true],
        ['b.tsx', 'typescript', 'parsed', true],
        ['broken.ts', 'typescript', 'parse_error', false],
        ['c.d.ts', 'type_declaration', 'parsed', true],
        ['docs/README.md', 'documentation', 'skipped', false],
        ['package.json', 'config', 'skipped', false],
      ],
    )
    assert.equal(node(graph, 'package.json').skipReason, 'unsupported_type')
  })

  test('computes fan-in, fan-out and reverse dependencies', () => {
    const graph = graphOf(
      filesFrom({
        'a.js': ['./shared', './b'],
        'b.js': ['./shared'],
        'c.js': ['./shared'],
        'shared.js': [],
      }),
    )

    assert.deepEqual(
      graph.nodes.map((n) => [n.path, n.dependentCount, n.dependencyCount]),
      [
        ['a.js', 0, 2],
        ['b.js', 1, 1],
        ['c.js', 0, 1],
        ['shared.js', 3, 0],
      ],
    )
    assert.deepEqual(node(graph, 'shared.js').dependents, ['a.js', 'b.js', 'c.js'])
  })

  test('keeps duplicate statements but counts each relationship once', () => {
    const graph = graphOf([
      parsed(
        'a.js',
        [imports('./b', 1), imports('./b.js', 2), imports('./b', 3, 'dynamic_import')],
        [exportAll('./b', 4)],
      ),
      parsed('b.js'),
    ])

    assert.equal(graph.edges.length, 4)
    assert.equal(graph.summary.resolvedDependencyCount, 4)
    assert.equal(graph.summary.uniqueDependencyCount, 1)
    assert.equal(node(graph, 'a.js').dependencyCount, 1)
    assert.equal(node(graph, 'b.js').dependentCount, 1)
  })

  test('covers every import type', () => {
    const types = [
      'es_import',
      'side_effect_import',
      'dynamic_import',
      'commonjs_require',
      'ts_import_equals',
      'ts_import_type',
    ]
    const graph = graphOf([
      parsed(
        'a.ts',
        types.map((type, i) =>
          imports('./b', i + 1, type, { typeOnly: type === 'ts_import_type' }),
        ),
      ),
      parsed('b.ts'),
    ])

    assert.deepEqual(
      graph.edges.map((edge) => [edge.type, edge.target]),
      types.map((type) => [type, 'b.ts']),
    )
    assert.equal(graph.summary.dynamicImportCount, 1)
    assert.equal(graph.summary.typeOnlyDependencyCount, 1)
  })

  test('creates one edge per re-export statement', () => {
    const graph = graphOf([
      parsed(
        'index.ts',
        [],
        [
          reExport('./b', 'one', 1),
          reExport('./b', 'two', 1, { localName: 'default' }),
          reExport('./b', 'Three', 2, { typeOnly: true }),
          exportAll('./b', 3),
          exportAll('./b', 4, 'tools'),
        ],
      ),
      parsed('b.ts'),
    ])

    assert.deepEqual(
      graph.edges.map((e) => [e.type, e.startLine, e.typeOnly, e.bindings.map((b) => b.local)]),
      [
        ['re_export', 1, false, ['one', 'two']],
        ['re_export', 2, true, ['Three']],
        ['export_all', 3, false, []],
        ['export_all', 4, false, ['tools']],
      ],
    )
    assert.deepEqual(graph.edges[0].bindings[1], {
      kind: 'default',
      imported: 'default',
      local: 'two',
      typeOnly: false,
    })
    assert.equal(graph.summary.reExportCount, 4)
  })

  test('treats a re-export as type-only only when all its names are', () => {
    const graph = graphOf([
      parsed(
        'a.ts',
        [],
        [reExport('./b', 'T', 1, { typeOnly: true }), reExport('./b', 'value', 1)],
      ),
      parsed('b.ts'),
    ])

    assert.equal(graph.edges[0].typeOnly, false)
    assert.deepEqual(
      graph.edges[0].bindings.map((b) => b.typeOnly),
      [true, false],
    )
  })

  test('ignores local exports, CommonJS exports and function calls', () => {
    const file = parsed(
      'a.js',
      [],
      [
        { type: 'named', name: 'b', startLine: 1, endLine: 1 },
        { type: 'commonjs', name: 'module.exports', startLine: 2, endLine: 2 },
      ],
    )
    file.calls = [{ type: 'identifier_call', name: './b', startLine: 3, endLine: 3 }]

    const graph = graphOf([file, parsed('b.js')])

    assert.deepEqual(graph.edges, [])
    assert.deepEqual(graph.externalDependencies, [])
  })

  test('lists external imports and possible aliases separately', () => {
    const bindings = [{ kind: 'default', imported: 'default', local: 'React', typeOnly: false }]
    const graph = graphOf([
      parsed(
        'a.ts',
        [
          imports('react', 2, 'es_import', { bindings }),
          imports('node:path', 3, 'commonjs_require'),
          imports('@/components', 4),
        ],
        [exportAll('@scope/package', 5)],
      ),
      // These have the same names as packages, but only relative imports are resolved.
      parsed('react.ts'),
      parsed('components.ts'),
    ])

    assert.deepEqual(graph.edges, [])
    assert.deepEqual(graph.externalDependencies[0], {
      source: 'a.ts',
      type: 'es_import',
      specifier: 'react',
      startLine: 2,
      endLine: 2,
      typeOnly: false,
      bindings,
      resolutionStatus: 'external_or_unresolved_alias',
      classification: 'package_or_alias',
    })
    assert.deepEqual(
      graph.externalDependencies.map((d) => d.classification),
      ['package_or_alias', 'node_builtin', 'path_alias_pattern', 'package_or_alias'],
    )
    assert.equal(graph.summary.externalDependencyCount, 4)
    assert.equal(graph.status, 'complete')
  })

  test('records missing and computed imports without guessing', () => {
    const graph = graphOf([
      parsed('a.js', [imports('./missing', 1), imports(null, 2, 'dynamic_import')]),
    ])

    assert.deepEqual(
      graph.edges.map((e) => [e.resolutionStatus, e.reason, e.target]),
      [
        ['unresolved_local', 'not_found', null],
        ['unresolved_non_literal', 'non_literal_specifier', null],
      ],
    )
    assert.equal(graph.status, 'partial')
    assert.deepEqual(graph.statusReasons, ['unresolved_local_imports', 'non_literal_imports'])
    assert.equal(graph.summary.uniqueDependencyCount, 0)
  })

  test('does not call a dependency resolved when its target was not parsed', () => {
    const graph = graphOf(
      [
        parsed('a.js', [imports('./broken', 1), imports('./secret', 2), imports('./b.json', 3)]),
        unparsed('broken.js', 'parse_error'),
        unparsed('secret.js', 'skipped', 'sensitive'),
        unparsed('b.json', 'skipped', 'unsupported_type'),
      ],
      'partial',
    )

    assert.deepEqual(
      graph.edges.map((e) => [e.target, e.resolutionStatus, e.reason]),
      [
        ['broken.js', 'target_parse_error', 'parse_error'],
        ['secret.js', 'target_skipped', 'sensitive'],
        ['b.json', 'target_skipped', 'unsupported_type'],
      ],
    )
    assert.equal(graph.summary.resolvedDependencyCount, 0)
    assert.equal(graph.summary.unparsedTargetDependencyCount, 3)
    // The relationships are still known.
    assert.equal(graph.summary.uniqueDependencyCount, 3)
    assert.deepEqual(node(graph, 'secret.js').dependents, ['a.js'])
  })

  test('summarizes statements and relationships separately', () => {
    const graph = graphOf(
      [
        parsed('a.js', [
          imports('./b', 1),
          imports('./b', 2),
          imports('./broken', 3),
          imports('./nothing', 4),
          imports(null, 5),
          imports('react', 6),
        ]),
        parsed('b.js'),
        parsed('lonely.js', [imports('express')]),
        unparsed('broken.js', 'parse_error'),
        unparsed('README.md', 'skipped', 'unsupported_type'),
      ],
      'partial',
    )

    assert.deepEqual(graph.summary, {
      selectedFileCount: 5,
      parsedFileCount: 3,
      graphNodeCount: 5,
      dependencyStatementCount: 7,
      edgeCount: 5,
      resolvedDependencyCount: 2,
      unparsedTargetDependencyCount: 1,
      unresolvedLocalDependencyCount: 1,
      unresolvedNonLiteralCount: 1,
      externalDependencyCount: 2,
      dynamicImportCount: 0,
      typeOnlyDependencyCount: 0,
      reExportCount: 0,
      uniqueDependencyCount: 2,
      circularDependencyGroupCount: 0,
      isolatedFileCount: 1,
    })
  })

  test('marks the graph of a partial analysis as partial', () => {
    const truncated = { ...parsed('a.js', [imports('./b')]), truncated: true }
    const graph = graphOf(
      [truncated, parsed('b.js'), unparsed('c.js', 'skipped', 'not_retrieved')],
      'partial',
    )

    assert.equal(graph.status, 'partial')
    assert.deepEqual(graph.statusReasons, ['analysis_partial'])
    assert.equal(graph.edges.length, 1)
    assert.equal(node(graph, 'a.js').dependenciesKnown, false)
    assert.equal(node(graph, 'c.js').skipReason, 'not_retrieved')
  })

  test('gives the same result whatever order the files arrive in', () => {
    const files = filesFrom({ 'b.js': ['./a', './c'], 'a.js': ['./b'], 'c.js': ['./a'] })

    assert.deepEqual(graphOf([...files].reverse()), graphOf(files))
  })

  test('does not change the analysis it is given', () => {
    const analysis = {
      status: 'complete',
      files: [parsed('b.js', [], [reExport('./a', 'x'), reExport('./a', 'y')]), parsed('a.js')],
    }
    const copy = structuredClone(analysis)

    buildDependencyGraph(analysis)

    assert.deepEqual(analysis, copy)
  })

  test('works with the output of the Module 4 extractor', () => {
    const file = (path, content) => ({ path, ...extractStructure({ filePath: path, content }) })
    const graph = graphOf([
      file(
        'src/main.ts',
        [
          "import { a } from './a.js'",
          "import type { T } from './types'",
          "import fs = require('fs')",
          "let u: import('./types').User",
          "const lazy = () => import('./a')",
          "const c = require('./a')",
          "export { x, y as z } from './a'",
          "export * from './types'",
          'require(a)',
        ].join('\n'),
      ),
      file('src/a.ts', "export * as main from './main'"),
      file('src/types.d.ts', 'export type T = string'),
    ])

    assert.deepEqual(
      graph.edges
        .filter((e) => e.source === 'src/main.ts')
        .map((e) => [e.startLine, e.type, e.target, e.typeOnly]),
      [
        [1, 'es_import', 'src/a.ts', false],
        [2, 'es_import', 'src/types.d.ts', true],
        [4, 'ts_import_type', 'src/types.d.ts', true],
        [5, 'dynamic_import', 'src/a.ts', false],
        [6, 'commonjs_require', 'src/a.ts', false],
        [7, 're_export', 'src/a.ts', false],
        [8, 'export_all', 'src/types.d.ts', false],
        [9, 'commonjs_require', null, false],
      ],
    )
    assert.equal(graph.externalDependencies[0].classification, 'node_builtin')
    assert.deepEqual(graph.circularDependencies[0].files, ['src/a.ts', 'src/main.ts'])
  })
})

describe('circular dependencies', () => {
  test('finds a file that imports itself', () => {
    const graph = graphOf(filesFrom({ 'a.js': ['./a'], 'b.js': ['./a'] }))

    assert.deepEqual(graph.circularDependencies, [
      { files: ['a.js'], isSelfImport: true, includesTypeOnlyImports: false },
    ])
    assert.deepEqual(node(graph, 'a.js').dependencies, ['a.js'])
  })

  test('finds two-file and longer cycles', () => {
    assert.deepEqual(cycles({ 'a.js': ['./b'], 'b.js': ['./a'] }), [['a.js', 'b.js']])
    assert.deepEqual(
      cycles({ 'a.js': ['./b'], 'b.js': ['./c'], 'c.js': ['./d'], 'd.js': ['./a'] }),
      [['a.js', 'b.js', 'c.js', 'd.js']],
    )
  })

  test('reports separate groups and leaves out files outside them', () => {
    assert.deepEqual(
      cycles({
        'entry.js': ['./a', './x'],
        'a.js': ['./b'],
        'b.js': ['./a', './x'],
        'x.js': ['./y'],
        'y.js': ['./x', './leaf'],
        'leaf.js': [],
      }),
      [
        ['a.js', 'b.js'],
        ['x.js', 'y.js'],
      ],
    )
  })

  test('merges overlapping loops into one group', () => {
    assert.deepEqual(cycles({ 'a.js': ['./b', './c'], 'b.js': ['./a'], 'c.js': ['./a'] }), [
      ['a.js', 'b.js', 'c.js'],
    ])
  })

  test('reports nothing for chains and shared dependencies', () => {
    assert.deepEqual(
      cycles({
        'a.js': ['./b', './c'],
        'b.js': ['./d'],
        'c.js': ['./d', './b'],
        'd.js': [],
      }),
      [],
    )
  })

  test('ignores unresolved and external imports', () => {
    assert.deepEqual(cycles({ 'a.js': ['./missing', 'a'] }), [])
  })

  test('says when a group involves type-only imports', () => {
    const graph = graphOf([
      parsed('a.ts', [imports('./b')]),
      parsed('b.ts', [imports('./a', 1, 'es_import', { typeOnly: true })]),
    ])

    assert.equal(graph.circularDependencies[0].includesTypeOnlyImports, true)
  })

  test('handles a very long chain without overflowing the stack', () => {
    const size = 100_000
    const chain = new Map(Array.from({ length: size }, (_, i) => [i, [(i + 1) % size]]))

    assert.equal(findStronglyConnectedComponents(chain)[0].length, size)
  })

  test('agrees with a simple reachability check on random graphs', () => {
    let seed = 42
    const random = (limit) => {
      seed = (seed * 48271) % 2147483647
      return seed % limit
    }

    for (let round = 0; round < 500; round += 1) {
      const size = 1 + random(9)
      const graph = new Map(
        Array.from({ length: size }, (_, from) => [
          from,
          Array.from({ length: random(4) }, () => random(size)),
        ]),
      )
      const reachable = (from) => {
        const seen = new Set([from])
        for (const node of seen) for (const next of graph.get(node)) seen.add(next)
        return seen
      }
      const reach = [...graph.keys()].map(reachable)
      // Nodes belong together when each can reach the other.
      const expected = new Set(
        [...graph.keys()].map((a) =>
          [...graph.keys()].filter((b) => reach[a].has(b) && reach[b].has(a)).join(),
        ),
      )
      const actual = findStronglyConnectedComponents(graph).map((group) =>
        group.sort((a, b) => a - b).join(),
      )

      assert.deepEqual(actual.sort(), [...expected].sort(), JSON.stringify([...graph]))
    }
  })
})

const analysisOf = (tree, status = 'complete') => ({
  status,
  summary: {},
  files: filesFrom(tree),
})
const sample = analysisOf({ 'a.js': ['./b'], 'b.js': [] })

/** A store holding one repository with fetched files and, by default, an analysis. */
async function seeded({ storeOptions, analysis = sample } = {}) {
  const store = createRepositoryStore(storeOptions)
  const { repository } = await store.saveSnapshot({ repository: {}, scan: { files: [] } })
  const { id } = repository

  await store.saveFileContents(id, [], {})
  if (analysis) await saveAnalysis(store, id, analysis)

  return { store, id }
}

const saveAnalysis = async (store, id, analysis) =>
  store.saveAnalysis(id, analysis, await store.getContentRevision(id))

describe('dependency graph service', () => {
  test('builds, stores and returns the graph', async () => {
    const { store, id } = await seeded()
    const service = createDependencyGraphService({ store })

    const built = await service.buildGraph(id)

    assert.equal(built.repositoryId, id)
    assert.equal(built.summary.uniqueDependencyCount, 1)
    assert.deepEqual(await service.getGraph(id), built)
  })

  test('replaces the earlier graph when building again', async () => {
    const { store, id } = await seeded()
    let builds = 0
    const service = createDependencyGraphService({
      store,
      build: () => ({ status: 'complete', build: (builds += 1) }),
    })

    await service.buildGraph(id)
    await service.buildGraph(id)

    assert.equal((await service.getGraph(id)).build, 2)
  })

  test('requires a known repository, an analysis and a built graph', async () => {
    const { store, id } = await seeded({ analysis: null })
    const service = createDependencyGraphService({ store })
    const unknown = '00000000-0000-4000-8000-000000000000'

    await assert.rejects(service.buildGraph(unknown), { status: 404 })
    await assert.rejects(service.getGraph(unknown), { status: 404 })
    await assert.rejects(service.buildGraph(id), { status: 409, message: /Parse the source/ })
    await assert.rejects(service.getGraph(id), { status: 404, message: /Build it first/ })
  })

  test('rejects malformed repository IDs without looking them up', async (t) => {
    const { store } = await seeded()
    const lookup = t.mock.method(store, 'getSnapshot')
    const service = createDependencyGraphService({ store })

    for (const id of ['', 'abc', '../x', '__proto__', `${'a'.repeat(36)}`, undefined]) {
      await assert.rejects(service.buildGraph(id), { status: 404 })
      await assert.rejects(service.getGraph(id), { status: 404 })
    }
    assert.equal(lookup.mock.callCount(), 0)
  })

  test('allows one build at a time and recovers after a failure', async () => {
    const { store, id } = await seeded()
    let release
    const gate = new Promise((resolve) => (release = resolve))
    let fail = true
    const slowStore = {
      ...store,
      async getAnalysis(repositoryId) {
        await gate
        if (fail) throw new Error('unexpected')

        return store.getAnalysis(repositoryId)
      },
    }
    const service = createDependencyGraphService({ store: slowStore })
    const first = assert.rejects(service.buildGraph(id), /unexpected/)
    const second = assert.rejects(service.buildGraph(id), {
      status: 409,
      message: /already being built/,
    })

    // Released before waiting, so a missing lock fails the test instead of hanging it.
    release()
    await Promise.all([first, second])
    fail = false
    assert.equal((await service.buildGraph(id)).status, 'complete')
  })

  for (const [name, change] of [
    ['the files are parsed again', (store, id) => saveAnalysis(store, id, sample)],
    ['files are fetched again', (store, id) => store.saveFileContents(id, [], {})],
    [
      'files are fetched and parsed again',
      async (store, id) => {
        await store.saveFileContents(id, [], {})
        await saveAnalysis(store, id, sample)
      },
    ],
  ]) {
    test(`does not store a graph if ${name} during the build`, async () => {
      const { store, id } = await seeded()
      const changingStore = {
        ...store,
        async getAnalysis(repositoryId) {
          const analysis = await store.getAnalysis(repositoryId)
          await change(store, id)

          return analysis
        },
      }
      const service = createDependencyGraphService({ store: changingStore })

      await assert.rejects(service.buildGraph(id), { status: 409, message: /changed/ })
      assert.equal(await store.getDependencyGraph(id), null)
    })
  }

  test('reports a repository that expires during the build', async () => {
    let time = 0
    const { store, id } = await seeded({ storeOptions: { ttlMs: 50, now: () => time } })
    const service = createDependencyGraphService({
      store,
      build: (analysis) => {
        time = 50
        return buildDependencyGraph(analysis)
      },
    })

    await assert.rejects(service.buildGraph(id), { status: 404 })
  })
})

describe('dependency graph storage', () => {
  const graph = { status: 'complete', nodes: [{ id: 'a.js' }] }

  async function withGraph(options) {
    const context = await seeded(options)
    const revision = await context.store.getAnalysisRevision(context.id)

    assert.equal(await context.store.saveDependencyGraph(context.id, graph, revision), true)

    return { ...context, revision }
  }

  test('discards the graph when the files are parsed again', async () => {
    const { store, id, revision } = await withGraph()

    await saveAnalysis(store, id, sample)

    assert.equal(await store.getDependencyGraph(id), null)
    assert.equal(await store.saveDependencyGraph(id, graph, revision), false)
  })

  test('discards the graph and analysis after a new retrieval', async () => {
    const { store, id, revision } = await withGraph()

    await store.saveFileContents(id, [], {})

    assert.equal(await store.getDependencyGraph(id), null)
    assert.equal(await store.getAnalysis(id), null)
    assert.notEqual(await store.getAnalysisRevision(id), revision)
    assert.equal(await store.saveDependencyGraph(id, graph, revision), false)
    assert.equal(
      await store.saveDependencyGraph(id, graph, await store.getAnalysisRevision(id)),
      false,
      'a graph needs an analysis',
    )
  })

  test('keeps the graph when an outdated analysis is rejected', async () => {
    const { store, id } = await withGraph()

    assert.equal(await store.saveAnalysis(id, sample, 0), false)
    assert.deepEqual(await store.getDependencyGraph(id), graph)
  })

  test('removes the graph on expiry without extending the lifetime', async () => {
    let time = 0
    const { store, id, revision } = await withGraph({
      storeOptions: { ttlMs: 100, now: () => time },
    })

    time = 90
    await store.saveDependencyGraph(id, graph, revision)
    time = 99
    assert.deepEqual(await store.getDependencyGraph(id), graph)
    time = 100
    assert.equal(await store.getDependencyGraph(id), null)
    assert.equal(await store.getAnalysisRevision(id), null)
    assert.equal(await store.saveDependencyGraph(id, graph, revision), false)
  })

  test('removes the graph when the repository is evicted', async () => {
    const { store, id } = await withGraph({ storeOptions: { maxEntries: 2 } })
    const add = () => store.saveSnapshot({ repository: {} })

    await add()
    assert.ok(await store.getDependencyGraph(id))
    await add()
    assert.equal(await store.getDependencyGraph(id), null)
  })

  test('returns copies', async () => {
    const { store, id } = await withGraph()

    ;(await store.getDependencyGraph(id)).nodes.pop()

    assert.deepEqual(await store.getDependencyGraph(id), graph)
  })
})