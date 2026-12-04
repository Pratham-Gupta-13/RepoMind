import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { buildDependencyGraph } from '../services/dependency-graph.service.js'
import { createChangeImpactService } from '../services/change-impact.service.js'
import {
  analyzeTestRecommendations,
  createTestRecommendationService,
  isTestFilePath,
} from '../services/test-recommendation.service.js'

const UUID = '12345678-1234-4234-8234-123456789abc'
const HEAD_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)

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

const skipped = (path, parseStatus = 'skipped') => ({
  ...parsed(path),
  parseStatus,
  skipReason: 'not_retrieved',
})

const graphOf = (files, status = 'complete') => buildDependencyGraph({ status, files })
const change = (path, status = 'modified', extra = {}) => ({
  path,
  previousPath: null,
  status,
  additions: 1,
  deletions: 0,
  ...extra,
})

function analyze(graph, changes, { maxDepth = 10, scanFiles = null, impactReasons = [] } = {}) {
  return analyzeTestRecommendations({
    repositoryId: UUID,
    snapshot: {
      scan: {
        files: scanFiles ?? graph.nodes.map((node) => ({ path: node.path })),
        skippedOverLimitCount: 0,
        skippedTooLargeCount: 0,
      },
    },
    graph,
    comparison: {
      status: 'ahead',
      aheadBy: 1,
      behindBy: 0,
      totalCommits: 1,
      changes,
      isTruncated: false,
    },
    impactResult: { partialReasons: impactReasons },
    maxDepth,
    result: {
      comparison: {
        base: { ref: 'v1.0.0', sha: BASE_SHA },
        head: { ref: 'main', sha: HEAD_SHA },
        status: 'ahead',
      },
    },
  })
}

function recommendation(result, path) {
  return result.recommendedTests.find((item) => item.path === path)
}

describe('test file discovery', () => {
  test('recognizes test/spec suffixes and test directories', () => {
    for (const path of [
      'tests/auth.test.js',
      'src/auth.spec.jsx',
      'specs/auth.test.ts',
      '__tests__/auth.test.tsx',
      'test/helpers/auth.js',
      'tests/test.js',
      'spec.ts',
      'tests/auth.test.mjs',
      'src/auth.spec.cjs',
      'test.mjs',
      'spec.cjs',
    ]) {
      assert.equal(isTestFilePath(path), true, path)
    }
  })

  test('does not classify arbitrary names containing the word test', () => {
    for (const path of ['src/testingHelper.js', 'src/my-test-helper.js', 'src/testUtils.ts']) {
      assert.equal(isTestFilePath(path), false, path)
    }
  })

  test('counts selected but unparsed tests separately from parsed tests', () => {
    const graph = graphOf([
      parsed('src/a.js'),
      parsed('tests/a.test.js'),
      skipped('tests/b.spec.ts'),
    ])
    const result = analyze(graph, [change('src/a.js')])

    assert.equal(result.summary.identifiedTestFileCount, 2)
    assert.equal(result.summary.parsedTestFileCount, 1)
    assert.equal(result.summary.unparsedTestFileCount, 1)
    assert.equal(result.recommendationStatus, 'partial')
  })
})

describe('dependency evidence and recommendations', () => {
  test('recommends a test that directly imports the changed source file', () => {
    const graph = graphOf([
      parsed('src/services/auth.js'),
      parsed('tests/auth.test.js', [statement('../src/services/auth.js', 8)]),
    ])
    const result = analyze(graph, [change('src/services/auth.js')])
    const found = recommendation(result, 'tests/auth.test.js')

    assert.ok(found)
    assert.equal(found.relationship, 'direct')
    assert.equal(found.dependencyChains[0].distance, 1)
    assert.deepEqual(found.dependencyChains[0].files, [
      'tests/auth.test.js',
      'src/services/auth.js',
    ])
    assert.equal(found.dependencyChains[0].hops[0].line, 8)
  })

  test('recommends a transitive test and records the complete importer chain', () => {
    const graph = graphOf([
      parsed('src/services/auth.js'),
      parsed('src/controllers/user.js', [statement('../services/auth.js', 12)]),
      parsed('tests/user.test.js', [statement('../src/controllers/user.js', 4)]),
    ])
    const result = analyze(graph, [change('src/services/auth.js')])
    const found = recommendation(result, 'tests/user.test.js')

    assert.ok(found)
    assert.equal(found.relationship, 'transitive')
    assert.deepEqual(found.dependencyChains[0].files, [
      'tests/user.test.js',
      'src/controllers/user.js',
      'src/services/auth.js',
    ])
    assert.deepEqual(
      found.dependencyChains[0].hops.map((hop) => hop.line),
      [4, 12],
    )
  })

  test('deduplicates a test that imports more than one changed file', () => {
    const graph = graphOf([
      parsed('src/a.js'),
      parsed('src/b.js'),
      parsed('tests/both.test.js', [
        statement('../src/a.js', 2),
        statement('../src/b.js', 9),
      ]),
    ])
    const result = analyze(graph, [change('src/b.js'), change('src/a.js')])
    const found = recommendation(result, 'tests/both.test.js')

    assert.equal(result.summary.recommendedTestCount, 1)
    assert.deepEqual(found.relatedChangedFiles, ['src/a.js', 'src/b.js'])
    assert.equal(found.dependencyChains.length, 2)
  })

  test('does not recommend unrelated test files', () => {
    const graph = graphOf([
      parsed('src/a.js'),
      parsed('tests/a.test.js', [statement('../src/a.js')]),
      parsed('tests/unrelated.test.js'),
    ])
    const result = analyze(graph, [change('src/a.js')])

    assert.ok(recommendation(result, 'tests/a.test.js'))
    assert.equal(recommendation(result, 'tests/unrelated.test.js'), undefined)
  })

  test('keeps type-only imports and lines as evidence', () => {
    const graph = graphOf([
      parsed('src/types.ts'),
      parsed('tests/types.test.ts', [statement('../src/types.ts', 6, { typeOnly: true })]),
    ])
    const result = analyze(graph, [change('src/types.ts')])
    const chain = recommendation(result, 'tests/types.test.ts').dependencyChains[0]

    assert.equal(chain.isTypeOnly, true)
    assert.equal(chain.hops[0].typeOnly, true)
    assert.equal(chain.hops[0].line, 6)
  })

  test('terminates when the dependency graph contains cycles', () => {
    const graph = graphOf([
      parsed('src/a.js', [statement('./b.js')]),
      parsed('src/b.js', [statement('./a.js')]),
      parsed('tests/a.test.js', [statement('../src/a.js')]),
    ])
    const result = analyze(graph, [change('src/a.js')])

    assert.ok(recommendation(result, 'tests/a.test.js'))
    assert.equal(result.summary.recommendedTestCount, 1)
  })

  test('stops at the requested depth and marks the result partial', () => {
    const graph = graphOf([
      parsed('src/base.js'),
      parsed('src/middle.js', [statement('./base.js')]),
      parsed('tests/base.test.js', [statement('../src/middle.js')]),
    ])
    const result = analyze(graph, [change('src/base.js')], { maxDepth: 1 })

    assert.equal(recommendation(result, 'tests/base.test.js'), undefined)
    assert.ok(result.reasonCodes.includes('depth_limit'))
    assert.equal(result.recommendationStatus, 'partial')
  })

  test('finds importers of a deleted path using Module 5 unresolved local imports', () => {
    const graph = graphOf([
      parsed('src/consumer.js', [statement('./removed.js', 11)]),
      parsed('tests/consumer.test.js', [statement('../src/consumer.js', 3)]),
    ])
    const result = analyze(graph, [change('src/removed.js', 'deleted')])
    const found = recommendation(result, 'tests/consumer.test.js')

    assert.ok(found)
    assert.equal(found.relationship, 'transitive')
    assert.deepEqual(found.dependencyChains[0].files, [
      'tests/consumer.test.js',
      'src/consumer.js',
      'src/removed.js',
    ])
    assert.ok(result.reasonCodes.includes('removed_path_resolution_limited'))
  })

  test('finds importers of the old path in a rename', () => {
    const graph = graphOf([
      parsed('src/consumer.js', [statement('./old-name.js', 7)]),
      parsed('tests/consumer.test.js', [statement('../src/consumer.js')]),
    ])
    const result = analyze(graph, [
      change('src/new-name.js', 'renamed', { previousPath: 'src/old-name.js' }),
    ])

    assert.ok(recommendation(result, 'tests/consumer.test.js'))
    assert.equal(result.recommendationStatus, 'partial')
  })

  test('recommends a changed test file even when it has no resolved imports', () => {
    const graph = graphOf([skipped('tests/changed.test.js')])
    const result = analyze(graph, [change('tests/changed.test.js')])
    const found = recommendation(result, 'tests/changed.test.js')

    assert.ok(found)
    assert.equal(found.relationship, 'changed')
    assert.equal(found.recommendationReason, 'This test file itself changed in the comparison.')
    assert.equal(result.changedTestFiles[0].canRun, true)
  })

  test('reports a deleted test path but does not recommend running a missing file', () => {
    const graph = graphOf([parsed('src/a.js')])
    const result = analyze(graph, [change('tests/old.test.js', 'deleted')])

    assert.equal(recommendation(result, 'tests/old.test.js'), undefined)
    assert.equal(result.changedTestFiles[0].canRun, false)
    assert.equal(result.changedTestFiles[0].reasonCode, 'deleted_test_file')
  })

  test('does not guess path aliases and reports partial coverage', () => {
    const graph = graphOf([
      parsed('src/auth.js'),
      parsed('tests/auth.test.js', [statement('@/src/auth.js')]),
    ])
    const result = analyze(graph, [change('src/auth.js')])

    assert.equal(recommendation(result, 'tests/auth.test.js'), undefined)
    assert.ok(result.reasonCodes.includes('alias_imports'))
  })

  test('reports an uncovered changed source file when no test imports it', () => {
    const graph = graphOf([parsed('src/a.js'), parsed('tests/other.test.js')])
    const result = analyze(graph, [change('src/a.js')])

    assert.deepEqual(result.uncoveredChangedFiles, [
      { path: 'src/a.js', status: 'modified', reasonCode: 'no_identified_test_dependency' },
    ])
  })

  test('returns a complete empty result when the graph has no tests', () => {
    const graph = graphOf([parsed('src/a.js')])
    const result = analyze(graph, [change('src/a.js')])

    assert.equal(result.recommendationStatus, 'complete')
    assert.equal(result.summary.identifiedTestFileCount, 0)
    assert.equal(result.summary.recommendedTestCount, 0)
    assert.deepEqual(result.notices, ['no_test_files_found'])
  })

  test('handles an empty graph without throwing', () => {
    const graph = graphOf([])
    const result = analyze(graph, [change('src/a.js')])

    assert.equal(result.summary.identifiedTestFileCount, 0)
    assert.equal(result.summary.recommendedTestCount, 0)
    assert.equal(result.recommendationStatus, 'partial')
  })

  test('marks configuration changes as partial because test-runner selection is unknown', () => {
    const graph = graphOf([parsed('src/a.js'), parsed('tests/a.test.js')])
    const result = analyze(graph, [change('package.json')], {
      impactReasons: [],
    })
    // Module 7 includes config_files_changed in its notices rather than partialReasons.
    const context = {
      repositoryId: UUID,
      snapshot: { scan: { files: graph.nodes.map((node) => ({ path: node.path })) } },
      graph,
      comparison: {
        status: 'ahead', aheadBy: 1, behindBy: 0, totalCommits: 1,
        changes: [change('package.json')], isTruncated: false,
      },
      impactResult: { partialReasons: [], notices: ['config_files_changed'] },
      maxDepth: 10,
      result: { comparison: { status: 'ahead' } },
    }
    const configured = analyzeTestRecommendations(context)

    assert.ok(configured.reasonCodes.includes('config_files_changed'))
    assert.equal(configured.recommendationStatus, 'partial')
  })

  test('does not mark deleted documentation as an incomplete removed-code analysis', () => {
    const graph = graphOf([parsed('src/a.js'), parsed('tests/a.test.js')])
    const result = analyze(graph, [change('README.md', 'deleted')])

    assert.ok(!result.reasonCodes.includes('removed_path_resolution_limited'))
  })

  test('orders recommendations deterministically: changed, direct, then transitive', () => {
    const graph = graphOf([
      parsed('src/a.js'),
      parsed('src/middle.js', [statement('./a.js')]),
      parsed('tests/direct.test.js', [statement('../src/a.js')]),
      parsed('tests/transitive.test.js', [statement('../src/middle.js')]),
      parsed('tests/changed.test.js'),
    ])
    const result = analyze(graph, [
      change('src/a.js'),
      change('tests/changed.test.js'),
    ])

    assert.deepEqual(
      result.recommendedTests.map((item) => [item.path, item.relationship]),
      [
        ['tests/changed.test.js', 'changed'],
        ['tests/direct.test.js', 'direct'],
        ['tests/transitive.test.js', 'transitive'],
      ],
    )
  })
})

describe('Module 7 shared comparison and lock', () => {
  function createServices({ compare = async () => ({}) } = {}) {
    const snapshot = {
      repository: {
        owner: 'octocat',
        name: 'demo',
        defaultBranch: 'main',
        latestCommitSha: HEAD_SHA,
      },
      scan: {
        files: [
          { path: 'src/auth.js' },
          { path: 'tests/auth.test.js' },
        ],
        skippedOverLimitCount: 0,
        skippedTooLargeCount: 0,
      },
    }
    const graph = graphOf([
      parsed('src/auth.js'),
      parsed('tests/auth.test.js', [statement('../src/auth.js')]),
    ])
    const store = {
      getSnapshot: async () => snapshot,
      getAnalysisRevision: async () => 7,
      getDependencyGraph: async () => graph,
    }
    const calls = []
    const compareService = {
      assertNotBlocked() {},
      async compare(args) {
        calls.push(args)
        return compare()
      },
    }
    const changeImpact = createChangeImpactService({ store, compareService, github: {} })

    return { changeImpact, calls }
  }

  test('uses one GitHub comparison and passes the matching graph to Module 8', async () => {
    const { changeImpact, calls } = createServices({
      compare: async () => ({
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        totalCommits: 1,
        baseSha: BASE_SHA,
        mergeBaseSha: BASE_SHA,
        changes: [change('src/auth.js')],
        isTruncated: false,
        invalidPathCount: 0,
        unknownStatusCount: 0,
      }),
    })
    const service = createTestRecommendationService({ changeImpact })
    const result = await service.recommend(UUID, { base: 'v1.0.0', maxDepth: 10 })

    assert.equal(calls.length, 1)
    assert.equal(result.recommendedTests[0].path, 'tests/auth.test.js')
    assert.equal(result.comparison.head.sha, HEAD_SHA)
  })

  test('keeps the shared lock held while the recommendation callback runs', async () => {
    let releaseCallback
    let callbackStarted
    const started = new Promise((resolve) => {
      callbackStarted = resolve
    })
    const callbackGate = new Promise((resolve) => {
      releaseCallback = resolve
    })
    const { changeImpact } = createServices({
      compare: async () => ({
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        totalCommits: 1,
        baseSha: BASE_SHA,
        mergeBaseSha: BASE_SHA,
        changes: [],
        isTruncated: false,
        invalidPathCount: 0,
        unknownStatusCount: 0,
      }),
    })

    const first = changeImpact.withAnalysisContext(
      UUID,
      { base: 'v1.0.0' },
      async (context) => {
        callbackStarted()
        await callbackGate
        return context.repositoryId
      },
    )

    await started
    await assert.rejects(
      changeImpact.analyze(UUID, { base: 'v1.0.0' }),
      (error) => error.status === 409,
    )
    releaseCallback()
    assert.equal(await first, UUID)
  })

  test('rejects a stale analysis revision after the comparison and before recommending', async () => {
    const snapshot = {
      repository: {
        owner: 'octocat',
        name: 'demo',
        defaultBranch: 'main',
        latestCommitSha: HEAD_SHA,
      },
      scan: { files: [{ path: 'tests/auth.test.js' }] },
    }
    let revisionReads = 0
    let compareCount = 0
    const changeImpact = createChangeImpactService({
      store: {
        getSnapshot: async () => snapshot,
        getAnalysisRevision: async () => (++revisionReads === 1 ? 7 : 8),
        getDependencyGraph: async () => graphOf([
          parsed('src/auth.js'),
          parsed('tests/auth.test.js', [statement('../src/auth.js')]),
        ]),
      },
      compareService: {
        assertNotBlocked() {},
        async compare() {
          compareCount += 1
          return {
            status: 'ahead',
            aheadBy: 1,
            behindBy: 0,
            totalCommits: 1,
            baseSha: BASE_SHA,
            mergeBaseSha: BASE_SHA,
            changes: [change('src/auth.js')],
            isTruncated: false,
            invalidPathCount: 0,
            unknownStatusCount: 0,
          }
        },
      },
      github: {},
    })
    let callbackCalled = false

    await assert.rejects(
      changeImpact.withAnalysisContext(UUID, { base: 'v1.0.0' }, () => {
        callbackCalled = true
      }),
      (error) => error.status === 409,
    )
    assert.equal(compareCount, 1)
    assert.equal(callbackCalled, false)
  })

  test('rejects an expired repository before attempting a comparison', async () => {
    let compareCount = 0
    const snapshot = {
      repository: { owner: 'o', name: 'r', defaultBranch: 'main', latestCommitSha: HEAD_SHA },
      scan: { files: [] },
    }
    const changeImpact = createChangeImpactService({
      store: {
        getSnapshot: async () => null,
        getAnalysisRevision: async () => 1,
        getDependencyGraph: async () => graphOf([]),
      },
      compareService: {
        assertNotBlocked() {},
        compare: async () => {
          compareCount += 1
          return {}
        },
      },
      github: {},
    })

    await assert.rejects(
      changeImpact.withAnalysisContext(UUID, { base: 'v1.0.0' }, () => null),
      (error) => error.status === 404,
    )
    assert.equal(compareCount, 0)
    assert.ok(snapshot)
  })
})

describe('test recommendation service boundary', () => {
  test('delegates exactly once to the lock-protected Module 7 operation', async () => {
    let calls = 0
    const expected = { recommendationStatus: 'complete', recommendedTests: [] }
    const service = createTestRecommendationService({
      changeImpact: {
        async withAnalysisContext(repositoryId, body, callback) {
          calls += 1
          assert.equal(repositoryId, UUID)
          assert.deepEqual(body, { base: 'v1.0.0' })
          assert.equal(typeof callback, 'function')
          return expected
        },
      },
    })

    assert.equal(await service.recommend(UUID, { base: 'v1.0.0' }), expected)
    assert.equal(calls, 1)
  })
})
