// Impact analysis on real Module 5 graphs built from synthetic analysis data.
// No network, no GitHub, no source code.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  analyzeChangeImpact,
  DEFAULT_MAX_DEPTH,
  MAX_LISTED_REFERENCES,
  MAX_PATHS_PER_FILE,
} from '../services/change-impact.service.js'
import { buildDependencyGraph } from '../services/dependency-graph.service.js'

// Records shaped like the Module 4 output.
const statement = (specifier, line = 1, extra = {}) => ({
  name: specifier ?? '(non-literal)',
  type: 'es_import',
  startLine: line,
  endLine: line,
  specifier,
  typeOnly: false,
  bindings: [],
  ...extra,
})
const parsed = (path, imports = []) => ({
  path,
  parseStatus: 'parsed',
  imports,
  exports: [],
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
      specifiers.map((specifier, index) => statement(specifier, index + 1)),
    ),
  )
const graphOf = (tree, extraFiles = [], status = 'complete') =>
  buildDependencyGraph({ status, files: [...filesFrom(tree), ...extraFiles] })

const change = (path, status = 'modified', extra = {}) => ({
  path,
  previousPath: null,
  status,
  additions: 3,
  deletions: 1,
  ...extra,
})
const analyze = (graph, changes, options = {}) =>
  analyzeChangeImpact({ graph, changes, ...options })
const affectedPaths = (result) => result.affectedFiles.map((file) => file.path)
const affected = (result, path) => result.affectedFiles.find((file) => file.path === path)

// a imports b, b imports c, d imports c, e imports nothing.
const CHAIN = { 'a.js': ['./b.js'], 'b.js': ['./c.js'], 'c.js': [], 'd.js': ['./c.js'], 'e.js': [] }

describe('the direction of the traversal', () => {
  test('a changed imported file affects its importers', () => {
    const result = analyze(graphOf({ 'app.js': ['./util.js'], 'util.js': [] }), [change('util.js')])

    assert.deepEqual(affectedPaths(result), ['app.js'])
    assert.equal(affected(result, 'app.js').impact, 'direct')
  })

  test('a changed importing file does not affect the file it imports', () => {
    const result = analyze(graphOf({ 'app.js': ['./util.js'], 'util.js': [] }), [change('app.js')])

    assert.deepEqual(affectedPaths(result), [])
    assert.equal(result.summary.affectedFileCount, 0)
    assert.equal(result.analysisStatus, 'complete')
  })

  test('follows importers only, never the other way, through a longer chain', () => {
    const graph = graphOf(CHAIN)

    assert.deepEqual(affectedPaths(analyze(graph, [change('b.js')])), ['a.js'])
    assert.deepEqual(affectedPaths(analyze(graph, [change('a.js')])), [])
    assert.deepEqual(affectedPaths(analyze(graph, [change('e.js')])), [])
  })

  test('uses the edge direction of the stored graph, not the dependents lists', () => {
    const graph = graphOf(CHAIN)

    // Whatever the node lists say, the edges decide.
    for (const node of graph.nodes) {
      node.dependents = ['e.js']
      node.dependencies = ['e.js']
    }

    assert.deepEqual(affectedPaths(analyze(graph, [change('c.js')])), ['b.js', 'd.js', 'a.js'])
  })
})

describe('direct and transitive impact', () => {
  test('separates direct from transitive importers and explains each with a chain', () => {
    const result = analyze(graphOf(CHAIN), [change('c.js')])

    assert.deepEqual(
      result.affectedFiles.map(({ path, impact, distance }) => [path, impact, distance]),
      [
        ['b.js', 'direct', 1],
        ['d.js', 'direct', 1],
        ['a.js', 'transitive', 2],
      ],
    )

    const [chain] = affected(result, 'a.js').paths

    // Each file in the chain imports the next one.
    assert.deepEqual(chain.files, ['a.js', 'b.js', 'c.js'])
    assert.equal(chain.changedPath, 'c.js')
    assert.deepEqual(
      chain.hops.map(({ importer, imported }) => [importer, imported]),
      [
        ['a.js', 'b.js'],
        ['b.js', 'c.js'],
      ],
    )
    assert.equal(result.summary.directlyAffectedFileCount, 2)
    assert.equal(result.summary.transitivelyAffectedFileCount, 1)
  })

  test('records the line and kind of the import statement behind each hop', () => {
    const graph = buildDependencyGraph({
      status: 'complete',
      files: [
        parsed('a.js', [
          statement('./b.js', 7, { type: 'dynamic_import' }),
          statement('./b.js', 3, { type: 'es_import' }),
        ]),
        parsed('b.js'),
      ],
    })
    const [hop] = affected(analyze(graph, [change('b.js')]), 'a.js').paths[0].hops

    assert.deepEqual(hop, {
      importer: 'a.js',
      imported: 'b.js',
      statementType: 'es_import',
      line: 3,
      typeOnly: false,
    })
  })

  test('picks a shortest chain in a diamond, the same one every time', () => {
    const graph = graphOf({
      'top.js': ['./left.js', './right.js'],
      'left.js': ['./base.js'],
      'right.js': ['./base.js'],
      'base.js': [],
    })
    const first = analyze(graph, [change('base.js')])

    assert.deepEqual(affected(first, 'top.js').paths[0].files, ['top.js', 'left.js', 'base.js'])
    assert.deepEqual(analyze(graph, [change('base.js')]), first)
  })

  test('a file reached by two changed files lists both, nearest first', () => {
    const result = analyze(graphOf(CHAIN), [change('c.js'), change('b.js')])
    const file = affected(result, 'a.js')

    assert.equal(file.changedFileCount, 2)
    assert.equal(file.distance, 1)
    assert.equal(file.impact, 'direct')
    assert.deepEqual(
      file.paths.map(({ changedPath, distance }) => [changedPath, distance]),
      [
        ['b.js', 1],
        ['c.js', 2],
      ],
    )
  })

  test('changed files are not repeated among the affected files', () => {
    const result = analyze(graphOf(CHAIN), [change('c.js'), change('b.js')])

    assert.deepEqual(affectedPaths(result), ['a.js', 'd.js'])
    assert.deepEqual(
      result.changedFiles.map((file) => [file.path, file.graph, file.directDependentCount]),
      [
        ['c.js', 'mapped', 2],
        ['b.js', 'mapped', 1],
      ],
    )
  })

  test('lists a few chains per file and counts the rest', () => {
    const importers = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`m${i}.js`, ['./hub.js']]),
    )
    const graph = graphOf({
      'hub.js': [],
      'top.js': Object.keys(importers).map((p) => `./${p}`),
      ...importers,
    })
    // The hub and its six importers all change; top imports every importer, so it is
    // reached from all seven changed files.
    const changes = ['hub.js', ...Object.keys(importers)].map((path) => change(path))
    const file = affected(analyze(graph, changes), 'top.js')

    assert.equal(file.changedFileCount, 7)
    assert.equal(file.paths.length, MAX_PATHS_PER_FILE)
  })

  test('marks chains made only of type imports', () => {
    const graph = buildDependencyGraph({
      status: 'complete',
      files: [
        parsed('a.ts', [statement('./b', 1, { typeOnly: true })]),
        parsed('b.ts', [statement('./c', 1, { typeOnly: true })]),
        parsed('c.ts'),
        parsed('d.ts', [statement('./c', 1, { typeOnly: true }), statement('./c', 2)]),
      ],
    })
    const result = analyze(graph, [change('c.ts')])

    assert.equal(affected(result, 'a.ts').paths[0].isTypeOnly, true)
    assert.equal(affected(result, 'd.ts').paths[0].isTypeOnly, false)
    // One value import among type imports makes the relationship a real one.
    assert.equal(affected(result, 'd.ts').paths[0].isTypeOnly, false)
    assert.equal(affected(result, 'd.ts').paths[0].hops[0].typeOnly, false)
  })

  test('a chain is type-only only when every hop is', () => {
    const graph = buildDependencyGraph({
      status: 'complete',
      files: [
        parsed('top.ts', [statement('./mid', 1, { typeOnly: true })]),
        parsed('mid.ts', [statement('./base')]),
        parsed('base.ts'),
        // The value import comes first, the type import second.
        parsed('both.ts', [statement('./base', 1), statement('./base', 2, { typeOnly: true })]),
      ],
    })
    const result = analyze(graph, [change('base.ts')])

    assert.equal(affected(result, 'top.ts').paths[0].isTypeOnly, false)
    assert.deepEqual(
      affected(result, 'top.ts').paths[0].hops.map((hop) => hop.typeOnly),
      [true, false],
    )
    assert.equal(affected(result, 'both.ts').paths[0].hops[0].typeOnly, false)
  })

  test('ignores edges that mention files the graph does not hold', () => {
    const graph = graphOf(CHAIN)

    graph.edges.push(
      { source: 'ghost.js', target: 'c.js', type: 'es_import', startLine: 1, typeOnly: false },
      { source: 'b.js', target: 'ghost.js', type: 'es_import', startLine: 1, typeOnly: false },
    )

    assert.deepEqual(affectedPaths(analyze(graph, [change('c.js')])), ['b.js', 'd.js', 'a.js'])
    assert.deepEqual(affectedPaths(analyze(graph, [change('ghost.js')])), [])
  })

  test('follows re-exports as dependencies', () => {
    const graph = buildDependencyGraph({
      status: 'complete',
      files: [
        parsed('index.js'),
        {
          ...parsed('barrel.js'),
          exports: [
            {
              type: 'export_all',
              name: '*',
              specifier: './impl.js',
              startLine: 1,
              endLine: 1,
              typeOnly: false,
            },
          ],
        },
        parsed('impl.js'),
        parsed('app.js', [statement('./barrel.js')]),
      ],
    })

    assert.deepEqual(affectedPaths(analyze(graph, [change('impl.js')])), ['barrel.js', 'app.js'])
  })
})

describe('circular dependencies', () => {
  test('ends in a cycle and reports it', () => {
    const graph = graphOf({
      'a.js': ['./b.js'],
      'b.js': ['./c.js'],
      'c.js': ['./a.js'],
      'user.js': ['./a.js'],
    })
    const result = analyze(graph, [change('a.js')])

    assert.deepEqual(affectedPaths(result), ['c.js', 'user.js', 'b.js'])
    assert.equal(affected(result, 'c.js').distance, 1)
    assert.equal(affected(result, 'b.js').distance, 2)
    // The changed file is never listed as affected by its own cycle.
    assert.ok(!affectedPaths(result).includes('a.js'))
    assert.deepEqual(result.circularDependencies, [
      { files: ['a.js', 'b.js', 'c.js'], includesChangedFile: true },
    ])
    assert.equal(affected(result, 'b.js').inCircularDependency, true)
    assert.equal(affected(result, 'user.js').inCircularDependency, false)
    assert.equal(result.summary.circularDependencyGroupCount, 1)
  })

  test('handles a file that imports itself and a cycle between two changed files', () => {
    const graph = graphOf({ 'a.js': ['./a.js', './b.js'], 'b.js': ['./a.js'], 'c.js': ['./b.js'] })
    const result = analyze(graph, [change('a.js'), change('b.js')])

    assert.deepEqual(affectedPaths(result), ['c.js'])
    assert.equal(result.circularDependencies.length, 1)
  })

  test('a file that imports itself is not counted among its own importers', () => {
    const graph = graphOf({ 'a.js': ['./a.js'], 'b.js': ['./a.js'] })
    const [entry] = analyze(graph, [change('a.js')]).changedFiles

    assert.equal(entry.directDependentCount, 2)
    assert.equal(entry.reachedFileCount, 1)
  })

  test('does not report cycles that nothing changed in', () => {
    const graph = graphOf({ 'a.js': ['./b.js'], 'b.js': ['./a.js'], 'x.js': [] })

    assert.deepEqual(analyze(graph, [change('x.js')]).circularDependencies, [])
  })

  test('a complete graph of files with every file changed finishes quickly', () => {
    const paths = Array.from({ length: 60 }, (_, i) => `f${i}.js`)
    const graph = graphOf(
      Object.fromEntries(paths.map((path) => [path, paths.map((p) => `./${p}`)])),
    )
    const started = performance.now()
    const result = analyze(
      graph,
      paths.map((path) => change(path)),
    )

    assert.equal(result.affectedFiles.length, 0)
    assert.ok(performance.now() - started < 3000)
  })
})

describe('bounded traversal', () => {
  const longChain = (length) =>
    Object.fromEntries(
      Array.from({ length }, (_, i) => [`f${i}.js`, i === 0 ? [] : [`./f${i - 1}.js`]]),
    )

  test('stops at the depth limit and says the analysis is incomplete', () => {
    const result = analyze(graphOf(longChain(6)), [change('f0.js')], { maxDepth: 2 })

    assert.deepEqual(affectedPaths(result), ['f1.js', 'f2.js'])
    assert.ok(result.partialReasons.includes('depth_limit'))
    assert.equal(result.analysisStatus, 'partial')
    assert.equal(result.summary.maxDepth, 2)
  })

  test('is complete when the limit is exactly the longest chain', () => {
    const result = analyze(graphOf(longChain(4)), [change('f0.js')], { maxDepth: 3 })

    assert.deepEqual(affectedPaths(result), ['f1.js', 'f2.js', 'f3.js'])
    assert.ok(!result.partialReasons.includes('depth_limit'))
  })

  test('a depth of 1 gives direct importers only', () => {
    const result = analyze(graphOf(longChain(4)), [change('f0.js')], { maxDepth: 1 })

    assert.deepEqual(affectedPaths(result), ['f1.js'])
    assert.ok(result.partialReasons.includes('depth_limit'))
  })

  test('uses a default depth', () => {
    const result = analyze(graphOf(longChain(30)), [change('f0.js')])

    assert.equal(result.summary.maxDepth, DEFAULT_MAX_DEPTH)
    assert.equal(result.affectedFiles.length, DEFAULT_MAX_DEPTH)
  })

  test('a very long chain does not overflow the stack', () => {
    const result = analyze(graphOf(longChain(4000)), [change('f0.js')], { maxDepth: 50 })

    assert.equal(result.affectedFiles.length, 50)
    assert.equal(affected(result, 'f50.js').paths[0].files.length, 51)
  })
})

describe('added, deleted and renamed files', () => {
  test('an added file in the graph has importers like any other', () => {
    const result = analyze(graphOf({ 'index.js': ['./new.js'], 'new.js': [] }), [
      change('new.js', 'added'),
    ])

    assert.deepEqual(affectedPaths(result), ['index.js'])
    assert.equal(result.changedFiles[0].status, 'added')
    assert.equal(result.changedFiles[0].graph, 'mapped')
  })

  test('importers of a deleted file are found through their unresolved imports', () => {
    const graph = graphOf({
      'app.js': ['./gone.js'],
      'page.js': ['./app.js'],
      'other.js': ['./missing.js'],
    })
    const result = analyze(graph, [change('gone.js', 'deleted')])

    assert.deepEqual(affectedPaths(result), ['app.js', 'page.js'])
    assert.deepEqual(result.unresolvedReferences, [
      {
        path: 'app.js',
        referencedPath: 'gone.js',
        change: 'deleted',
        line: 1,
        statementType: 'es_import',
      },
    ])
    assert.equal(result.changedFiles[0].graph, 'removed')
    assert.deepEqual(affected(result, 'page.js').paths[0].files, ['page.js', 'app.js', 'gone.js'])
    assert.equal(affected(result, 'app.js').paths[0].change, 'deleted')
    assert.ok(result.notices.includes('removed_paths_importers_unknown'))
    assert.equal(result.summary.deletedCount, 1)
    assert.equal(result.summary.removedChangedFileCount, 1)
  })

  test('resolves index files, extensions and directories for removed paths', () => {
    const graph = graphOf({
      'src/a.js': ['./lib'],
      'src/b.js': ['./lib/index'],
      'src/c.js': ['./util.js'],
    })
    const result = analyze(graph, [
      change('src/lib/index.js', 'deleted'),
      change('src/util.js', 'deleted'),
    ])

    assert.deepEqual(affectedPaths(result), ['src/a.js', 'src/b.js', 'src/c.js'])
  })

  test('an import of a deleted file is type-only only when every statement is', () => {
    const graph = buildDependencyGraph({
      status: 'complete',
      files: [
        parsed('a.ts', [statement('./gone', 1, { typeOnly: true }), statement('./gone', 5)]),
        parsed('b.ts', [statement('./gone', 1), statement('./gone', 5, { typeOnly: true })]),
        parsed('c.ts', [statement('./gone', 2, { typeOnly: true })]),
      ],
    })
    const result = analyze(graph, [change('gone.ts', 'deleted')])

    assert.equal(affected(result, 'a.ts').paths[0].isTypeOnly, false)
    assert.equal(affected(result, 'b.ts').paths[0].isTypeOnly, false)
    assert.equal(affected(result, 'c.ts').paths[0].isTypeOnly, true)
    assert.equal(affected(result, 'a.ts').paths[0].hops[0].line, 1)
  })

  test('lists a bounded number of imports of missing files and counts them all', () => {
    const gone = Array.from({ length: 120 }, (_, i) => `./gone${i}.js`)
    const graph = graphOf(
      Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.js`, gone])),
    )
    const result = analyze(
      graph,
      gone.map((path) => change(`${path.slice(2)}`, 'deleted')),
    )

    assert.equal(result.summary.unresolvedReferenceCount, 600)
    assert.equal(result.unresolvedReferences.length, MAX_LISTED_REFERENCES)
    assert.equal(result.affectedFiles.length, 5)
  })

  test('a path that is both added and the old path of a rename is one seed', () => {
    const graph = graphOf({ 'a.js': [], 'b.js': [], 'c.js': ['./a.js'] })
    const result = analyze(graph, [
      change('a.js', 'added'),
      change('b.js', 'renamed', { previousPath: 'a.js' }),
    ])

    assert.deepEqual(
      affected(result, 'c.js').paths.map((chain) => chain.changedPath),
      ['a.js'],
    )
    assert.equal(affected(result, 'c.js').changedFileCount, 1)
  })

  test('a dense graph with every file changed stays fast and lists few chains', () => {
    const paths = Array.from({ length: 200 }, (_, i) => `f${i}.js`)
    const graph = graphOf(
      Object.fromEntries(paths.map((path) => [path, paths.map((p) => `./${p}`)])),
    )
    const started = performance.now()
    const result = analyze(graph, [change('f0.js'), change('f1.js'), change('f2.js')])

    assert.equal(result.affectedFiles.length, 197)
    assert.ok(result.affectedFiles.every((file) => file.paths.length <= MAX_PATHS_PER_FILE))
    assert.ok(performance.now() - started < 2000)
  })

  test('a deleted file nothing imports affects nothing', () => {
    const result = analyze(graphOf({ 'a.js': [] }), [change('old.js', 'deleted')])

    assert.deepEqual(result.affectedFiles, [])
    assert.deepEqual(result.unresolvedReferences, [])
    assert.equal(result.changedFiles[0].directDependentCount, 0)
  })

  test('a renamed file affects its importers at the new path and the old path', () => {
    const graph = graphOf({
      'lib/new.js': [],
      'uses-new.js': ['./lib/new.js'],
      'uses-old.js': ['./lib/old.js'],
    })
    const result = analyze(graph, [change('lib/new.js', 'renamed', { previousPath: 'lib/old.js' })])

    assert.deepEqual(affectedPaths(result), ['uses-new.js', 'uses-old.js'])
    assert.equal(affected(result, 'uses-new.js').paths[0].change, 'changed')
    assert.equal(affected(result, 'uses-old.js').paths[0].change, 'renamed_from')
    assert.deepEqual(result.changedFiles, [
      {
        path: 'lib/new.js',
        previousPath: 'lib/old.js',
        status: 'renamed',
        additions: 3,
        deletions: 1,
        graph: 'mapped',
        parseStatus: 'parsed',
        directDependentCount: 2,
        reachedFileCount: 1,
      },
    ])
    assert.equal(result.summary.renamedCount, 1)
    assert.ok(result.notices.includes('removed_paths_importers_unknown'))
  })

  test('a deleted file that is still in the graph shows the graph is not for this commit', () => {
    const result = analyze(graphOf({ 'a.js': ['./b.js'], 'b.js': [] }), [change('b.js', 'deleted')])

    assert.ok(result.partialReasons.includes('graph_mismatch'))
    assert.deepEqual(affectedPaths(result), ['a.js'])
  })
})

describe('changed paths the graph cannot map', () => {
  const unmapped = (result) => result.unmappedFiles.map(({ path, reason }) => [path, reason])

  test('reports files of types that the graph does not hold, without making the result partial', () => {
    const result = analyze(graphOf({ 'a.js': [] }), [
      change('docs/guide.md'),
      change('logo.png', 'added'),
    ])

    assert.deepEqual(unmapped(result), [
      ['docs/guide.md', 'unsupported_file_type'],
      ['logo.png', 'unsupported_file_type'],
    ])
    assert.equal(result.summary.unmappedChangedFileCount, 2)
    assert.equal(result.analysisStatus, 'complete')
    assert.equal(result.changedFiles[0].graph, 'unmapped')
    assert.equal(result.changedFiles[0].reason, 'unsupported_file_type')
  })

  test('a changed source file missing from the graph makes the analysis partial', () => {
    const result = analyze(graphOf({ 'a.js': [] }), [change('generated/big.js')])

    assert.deepEqual(unmapped(result), [['generated/big.js', 'not_selected']])
    assert.deepEqual(result.partialReasons, ['unmapped_source_files'])
    assert.equal(result.analysisStatus, 'partial')
  })

  test('a changed README or configuration file missing from the graph is reported but harmless', () => {
    const result = analyze(graphOf({ 'a.js': [] }), [change('README.md'), change('package.json')])

    assert.deepEqual(unmapped(result), [
      ['README.md', 'not_selected'],
      ['package.json', 'not_selected'],
    ])
    assert.equal(result.analysisStatus, 'complete')
    assert.ok(result.notices.includes('config_files_changed'))
  })

  test('finds importers of an unmapped file by their unresolved imports', () => {
    const graph = graphOf({ 'a.js': ['./style.css'], 'b.js': ['./a.js'], 'c.js': ['./other.css'] })
    const result = analyze(graph, [change('style.css')])

    assert.deepEqual(affectedPaths(result), ['a.js', 'b.js'])
    assert.equal(affected(result, 'a.js').paths[0].change, 'unmapped')
    assert.deepEqual(
      result.unresolvedReferences.map((item) => [item.path, item.referencedPath, item.change]),
      [['a.js', 'style.css', 'unmapped']],
    )
  })

  test('an unparsed file in the graph is mapped, and its importers are still found', () => {
    const graph = graphOf({ 'a.js': ['./broken.js'] }, [unparsed('broken.js', 'parse_error')])
    const result = analyze(graph, [change('broken.js')])

    assert.deepEqual(affectedPaths(result), ['a.js'])
    assert.equal(result.changedFiles[0].graph, 'mapped')
    assert.equal(result.changedFiles[0].parseStatus, 'parse_error')
    // The file itself cannot be read, so what it imports is unknown.
    assert.ok(result.partialReasons.includes('files_not_analyzed'))
  })
})

describe('how complete the graph is', () => {
  test('is complete for a fully parsed graph, whatever configuration and documentation say', () => {
    const graph = graphOf(CHAIN, [
      unparsed('package.json', 'skipped', 'unsupported_type'),
      unparsed('README.md', 'skipped', 'unsupported_type'),
    ])
    const result = analyze(graph, [change('c.js')])

    assert.equal(result.analysisStatus, 'complete')
    assert.deepEqual(result.partialReasons, [])
    assert.equal(result.graphCoverage.unparsedFileCount, 0)
    assert.equal(result.graphCoverage.codeFileCount, 5)
  })

  test('is partial when a code file could not be analyzed', () => {
    const graph = graphOf(CHAIN, [unparsed('skipped.js', 'skipped', 'not_retrieved')])
    const result = analyze(graph, [change('c.js')])

    assert.deepEqual(result.partialReasons, ['files_not_analyzed'])
    assert.equal(result.graphCoverage.unparsedFileCount, 1)
    assert.equal(result.graphCoverage.unknownDependencyFileCount, 1)
  })

  test('is partial when a parsed file was cut short', () => {
    const files = filesFrom(CHAIN)
    const graph = buildDependencyGraph({
      status: 'partial',
      files: files.map((file) => (file.path === 'a.js' ? { ...file, truncated: true } : file)),
    })
    const result = analyze(graph, [change('c.js')])

    assert.ok(result.partialReasons.includes('files_not_analyzed'))
    assert.deepEqual(result.graphCoverage.statusReasons, ['analysis_partial'])
  })

  test('is partial when imports use computed names or aliases', () => {
    const graph = buildDependencyGraph({
      status: 'complete',
      files: [
        parsed('a.js', [statement(null), statement('@/lib/util'), statement('#internal/x')]),
        parsed('b.js', [statement('react')]),
      ],
    })
    const result = analyze(graph, [change('b.js')])

    assert.deepEqual(result.partialReasons, ['non_literal_imports', 'alias_imports'])
    assert.equal(result.graphCoverage.aliasImportCount, 2)
    assert.equal(result.graphCoverage.nonLiteralImportCount, 1)
  })

  test('is partial when an ambiguous import could mean a changed file', () => {
    const graph = graphOf({ 'a.ts': ['./x.js'], 'x.ts': [], 'x.tsx': [], 'y.ts': [] })

    assert.deepEqual(analyze(graph, [change('x.ts')]).partialReasons, ['ambiguous_imports'])
    assert.deepEqual(analyze(graph, [change('y.ts')]).partialReasons, [])
  })

  test('is partial when a bare import may be a project path to a changed file', () => {
    const graph = buildDependencyGraph({
      status: 'complete',
      files: [
        parsed('src/a.js', [statement('components/b'), statement('react')]),
        parsed('src/components/b.js'),
        parsed('src/components/index.js'),
        parsed('src/other.js'),
      ],
    })

    assert.deepEqual(affectedPaths(analyze(graph, [change('src/components/b.js')])), [])
    assert.deepEqual(analyze(graph, [change('src/components/b.js')]).partialReasons, [
      'alias_imports',
    ])
    assert.deepEqual(analyze(graph, [change('src/other.js')]).partialReasons, [])
  })

  test('is partial when the file selection left out source files', () => {
    const graph = graphOf(CHAIN)

    assert.ok(
      analyze(graph, [change('c.js')], {
        scan: { skippedOverLimitCount: 3, skippedTooLargeCount: 0 },
      }).partialReasons.includes('source_files_not_selected'),
    )
    assert.ok(
      analyze(graph, [change('c.js')], {
        scan: { skippedOverLimitCount: 0, skippedTooLargeCount: 1 },
      }).partialReasons.includes('source_files_not_selected'),
    )
    assert.equal(
      analyze(graph, [change('c.js')], {
        scan: { skippedOverLimitCount: 0, skippedTooLargeCount: 0 },
      }).analysisStatus,
      'complete',
    )
  })

  test('is partial when the comparison list was cut short or had unusable entries', () => {
    const graph = graphOf(CHAIN)
    const comparison = { isTruncated: true, invalidPathCount: 2, unknownStatusCount: 1 }

    assert.deepEqual(analyze(graph, [change('c.js')], { comparison }).partialReasons, [
      'comparison_truncated',
      'invalid_paths',
      'unknown_file_status',
    ])
  })

  test('reports the status of the graph itself without letting it decide', () => {
    const graph = graphOf({ 'a.js': ['./missing.js'] })

    assert.equal(graph.status, 'partial')

    const result = analyze(graph, [change('a.js')])

    // An unresolved import that points at no changed file does not make this result partial.
    assert.equal(result.analysisStatus, 'complete')
    assert.deepEqual(result.graphCoverage.statusReasons, ['unresolved_local_imports'])
  })
})

describe('notices and summaries', () => {
  test('an empty comparison is complete and says nothing changed', () => {
    const result = analyze(graphOf(CHAIN), [])

    assert.equal(result.analysisStatus, 'complete')
    assert.deepEqual(result.notices, ['no_changes'])
    assert.equal(result.summary.changedFileCount, 0)
  })

  test('warns when configuration files changed, because their effect is not traced', () => {
    const result = analyze(
      graphOf(CHAIN, [unparsed('package.json', 'skipped', 'unsupported_type')]),
      [change('package.json'), change('web/tsconfig.json', 'added')],
    )

    assert.ok(result.notices.includes('config_files_changed'))
    assert.deepEqual(affectedPaths(result), [])
  })

  test('counts changes by status', () => {
    const result = analyze(graphOf(CHAIN), [
      change('a.js', 'added'),
      change('b.js'),
      change('c.js', 'deleted'),
      change('d.js', 'renamed', { previousPath: 'z.js' }),
    ])

    assert.deepEqual(
      [
        result.summary.changedFileCount,
        result.summary.addedCount,
        result.summary.modifiedCount,
        result.summary.deletedCount,
        result.summary.renamedCount,
      ],
      [4, 1, 1, 1, 1],
    )
  })
})

describe('determinism and safety', () => {
  const tree = {
    'src/app.js': ['./a.js', './b.js'],
    'src/a.js': ['./core.js'],
    'src/b.js': ['./core.js', './a.js'],
    'src/core.js': ['./app.js'],
    'src/lone.js': [],
  }
  const changes = [change('src/core.js'), change('src/gone.js', 'deleted'), change('notes.md')]

  test('gives the same result however the graph and the changes are ordered', () => {
    const graph = graphOf(tree)
    const shuffled = {
      ...graph,
      nodes: [...graph.nodes].reverse(),
      edges: [...graph.edges].reverse(),
      circularDependencies: [...graph.circularDependencies].reverse(),
    }

    assert.deepEqual(
      analyze(shuffled, [...changes].reverse()).affectedFiles,
      analyze(graph, changes).affectedFiles,
    )
    assert.deepEqual(
      analyze(shuffled, [...changes].reverse()).summary,
      analyze(graph, changes).summary,
    )
  })

  test('does not change its input', () => {
    const graph = graphOf(tree)
    const before = structuredClone({ graph, changes })

    analyze(graph, changes)
    assert.deepEqual({ graph, changes }, before)
  })

  test('returns only paths, counts and import facts, never source text', () => {
    const text = JSON.stringify(analyze(graphOf(tree), changes))

    assert.doesNotMatch(text, /specifier|content|snippet|patch/i)
  })
})