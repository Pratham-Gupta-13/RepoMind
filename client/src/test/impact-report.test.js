import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  buildImpactReportHtml,
  buildImpactReportMarkdown,
  createImpactReportSections,
  getImpactReportFilename,
} from '../lib/impact-report.js'
import { isCurrentAnalysisRequest } from '../lib/analysis-request-state.js'

const repository = {
  fullName: 'octocat/demo <img src=x onerror=alert(1)>',
  owner: 'octocat',
  name: 'demo',
  defaultBranch: 'main',
  latestCommitSha: 'a'.repeat(40),
}
const impact = {
  analysisStatus: 'partial',
  comparison: {
    base: { ref: 'v1', sha: 'b'.repeat(40) },
    head: { ref: 'main', sha: 'a'.repeat(40) },
    status: 'ahead', aheadBy: 2, behindBy: 0,
  },
  summary: { changedFileCount: 1, addedCount: 0, modifiedCount: 1, deletedCount: 0, renamedCount: 0, directlyAffectedFileCount: 1, transitivelyAffectedFileCount: 2 },
  changedFiles: [{ path: 'src/a.js', status: 'modified', additions: 4, deletions: 2, graph: 'mapped', parseStatus: 'parsed' }],
  affectedFiles: [{ path: 'src/b.js', impact: 'direct', distance: 1, paths: [{ files: ['src/b.js', 'src/a.js'], distance: 1, hops: [{ importer: 'src/b.js', imported: 'src/a.js', line: 12, statementType: 'import' }] }] }],
  unresolvedReferences: [],
  unmappedFiles: [{ path: 'src/orphan.js', status: 'modified', reason: 'not_selected' }],
  circularDependencies: [{ files: ['src/a.js', 'src/b.js'], includesChangedFile: true }],
  partialReasons: ['alias_imports'],
  notices: [],
  graphCoverage: { status: 'partial', parsedFileCount: 2, codeFileCount: 3, unknownDependencyFileCount: 1, aliasImportCount: 1, nonLiteralImportCount: 0 },
}
const recommendations = {
  changedTestFiles: [],
  recommendedTests: [{ path: 'test/a.test.js', relatedChangedFiles: ['src/a.js'], relationship: 'direct', distance: 1, recommendationReason: 'The test imports the changed source.', dependencyChains: [{ files: ['test/a.test.js', 'src/a.js'], distance: 1, hops: [{ importer: 'test/a.test.js', imported: 'src/a.js', line: 4 }] }] }],
  uncoveredChangedFiles: [],
  limitations: [{ code: 'config_files_changed', message: 'Project or test-runner configuration changed. Its effect on test selection is not analyzed.' }],
}

describe('impact report exports', () => {
  test('uses the real impact, graph, recommendation, and scenario evidence fields', () => {
    const sections = createImpactReportSections({
      repository,
      impact,
      recommendations,
      scenarios: { scenarioStatus: 'partial', scenarios: [{ title: 'Reject missing input', action: 'Call the function.', expectedResult: 'It returns an error.', evidence: [{ filePath: 'src/a.js', startLine: 2, endLine: 4 }] }], limitations: ['Model evidence was partial.'] },
    })
    const report = sections.flatMap(([, items]) => items).join('\n')
    assert.match(report, /src\/b\.js → src\/a\.js/)
    assert.match(report, /test\/a\.test\.js/)
    assert.match(report, /\+4 \/ −2 lines/)
    assert.match(report, /src\/b\.js:12 imports src\/a\.js/)
    assert.match(report, /src\/a\.js ↔ src\/b\.js/)
    assert.match(report, /src\/orphan\.js/)
    assert.match(report, /The test imports the changed source/)
    assert.match(report, /src\/a\.js:2-4/)
    assert.match(report, /alias_imports/)
    assert.match(report, /Project or test-runner configuration changed/)
    assert.equal(report.includes('[object Object]'), false)
    assert.match(report, /did not execute repository code or tests/)
  })

  test('clearly records candidate scenarios when they are missing or unavailable', () => {
    const notGenerated = createImpactReportSections({ repository, impact, recommendations, scenarios: null })
    assert.match(notGenerated.find(([heading]) => heading === 'AI-assisted test scenarios')[1][1], /Not generated/)

    const unavailable = createImpactReportSections({
      repository, impact, recommendations,
      scenarios: { scenarioStatus: 'unavailable', unavailableReason: 'Local model timed out.', scenarios: [], limitations: [] },
    })
    assert.match(unavailable.find(([heading]) => heading === 'AI-assisted test scenarios')[1][1], /Unavailable: Local model timed out/)
  })

  test('escapes untrusted repository and report values in HTML and Markdown exports', () => {
    const sections = createImpactReportSections({ repository, impact, recommendations, scenarios: null })
    const html = buildImpactReportHtml(repository, sections, new Date('2026-01-01T00:00:00Z'))
    const markdown = buildImpactReportMarkdown(sections, new Date('2026-01-01T00:00:00Z'))
    assert.equal(html.includes('<img src=x'), false)
    assert.match(html, /&lt;img src=x/)
    assert.equal(markdown.includes('<img src=x'), false)
    assert.match(markdown, /&lt;img src=x/)
    assert.match(html, /@media print/)
  })

  test('handles empty analysis data and produces stable export filenames', () => {
    const emptyImpact = { analysisStatus: 'partial', comparison: {}, summary: {} }
    const sections = createImpactReportSections({
      repository: { owner: 'octocat', name: 'empty' },
      impact: emptyImpact,
      recommendations: {},
      scenarios: null,
    })
    const markdown = buildImpactReportMarkdown(sections, new Date('2026-01-01T00:00:00Z'))
    assert.match(markdown, /No changed files were reported/)
    assert.match(markdown, /Not generated for this comparison/)
    assert.equal(getImpactReportFilename('markdown'), 'repomind-impact-report.md')
    assert.equal(getImpactReportFilename('html'), 'repomind-impact-report.html')
    assert.throws(() => getImpactReportFilename('pdf'), /Unsupported impact report format/)
  })

  test('accepts current scenario callbacks, records failures as unavailable, and rejects stale results', () => {
    let reportScenarios = null
    let currentKey = JSON.stringify(['repo', 'v2', 10, 'head-v2'])
    const onResult = (value, callbackKey) => {
      if (isCurrentAnalysisRequest(currentKey, callbackKey)) reportScenarios = value
    }
    const generated = {
      scenarioStatus: 'partial',
      scenarios: [{
        title: 'Preserve queue order while draining',
        relatedChangedFiles: ['index.js'],
        suggestedTestFiles: ['test.js'],
        preconditions: ['Queue contains two items.'],
        action: 'Drain the queue.',
        expectedResult: 'Items are returned in insertion order.',
        rationale: 'The changed drain method controls iteration order.',
        evidence: [{ filePath: 'index.js', startLine: 15, endLine: 90 }],
      }],
      limitations: [],
    }
    onResult(generated, currentKey)
    const generatedReport = createImpactReportSections({ repository, impact, recommendations, scenarios: reportScenarios })
      .flatMap(([, items]) => items).join('\n')
    assert.match(generatedReport, /Preserve queue order while draining/)
    assert.match(generatedReport, /index\.js:15-90/)

    const unavailable = { scenarioStatus: 'unavailable', unavailableReason: 'Local model timed out.', scenarios: [], limitations: [] }
    onResult(unavailable, currentKey)
    assert.equal(reportScenarios.scenarioStatus, 'unavailable')

    const oldKey = currentKey
    currentKey = JSON.stringify(['repo', 'v3', 10, 'head-v3'])
    reportScenarios = null
    onResult(generated, oldKey)
    assert.equal(reportScenarios, null)
  })
})
