const value = (item) => (item === null || item === undefined || item === '' ? 'Not available' : String(item))
const count = (item) => Number(item ?? 0).toLocaleString()
const sha = (item) => (typeof item === 'string' ? item : 'Not available')
const limitationText = (item) =>
  typeof item === 'string'
    ? item
    : item?.message ?? item?.description ?? item?.reason ?? item?.code ?? 'A coverage limitation was reported.'

export function createImpactReportSections({ repository, impact, recommendations, scenarios }) {
  const comparison = impact.comparison ?? {}
  const summary = impact.summary ?? {}
  const changedDetails = (impact.changedFiles ?? []).map((file) =>
    `${file.previousPath ? `${file.previousPath} → ` : ''}${file.path} — ${value(file.status)}; +${count(file.additions)} / −${count(file.deletions)} lines; graph ${value(file.graph)}${file.parseStatus ? `; parse ${file.parseStatus}` : ''}${file.reason ? `; ${file.reason}` : ''}`,
  )
  const directlyAffected = (impact.affectedFiles ?? []).filter((file) => file.impact === 'direct')
    .map((file) => `${file.path} — ${file.distance} import step${file.distance === 1 ? '' : 's'}${file.inCircularDependency ? '; circular dependency' : ''}`)
  const transitivelyAffected = (impact.affectedFiles ?? []).filter((file) => file.impact === 'transitive')
    .map((file) => `${file.path} — ${file.distance} import steps${file.inCircularDependency ? '; circular dependency' : ''}`)
  const chains = (impact.affectedFiles ?? []).flatMap((file) =>
    (file.paths ?? []).map((chain) => {
      const hops = (chain.hops ?? []).map((hop) =>
        `${hop.importer ?? hop.source ?? 'unknown'}:${value(hop.line ?? hop.startLine)} imports ${hop.imported ?? hop.target ?? 'unknown'}${hop.statementType ? ` (${hop.statementType})` : ''}`,
      )
      return `${chain.files.join(' → ')}${hops.length ? ` — ${hops.join('; ')}` : ''}`
    }),
  )
  const unresolved = (impact.unresolvedReferences ?? []).map((item) =>
    `${item.path}:${item.line} references ${item.referencedPath} (${item.change}; ${item.statementType ?? 'import'})`,
  )
  const unmapped = (impact.unmappedFiles ?? []).map((file) => `${file.path} — ${file.status}; ${file.reason}`)
  const cycles = (impact.circularDependencies ?? []).map((group) =>
    `${group.files.join(' ↔ ')}${group.includesChangedFile ? ' — includes a changed file' : ''}`,
  )
  const recommendationItems = (recommendations.recommendedTests ?? []).flatMap((test) => [
    `${test.path} — ${test.relationship} relationship; ${test.distance} import step${test.distance === 1 ? '' : 's'}; ${test.recommendationReason}`,
    ...(test.dependencyChains ?? []).map((chain) => {
      const hops = (chain.hops ?? []).map((hop) =>
        `${hop.importer ?? hop.source ?? 'unknown'}:${value(hop.line ?? hop.startLine)} imports ${hop.imported ?? hop.target ?? 'unknown'}`,
      )
      return `  ${chain.files.join(' → ')}${hops.length ? ` — ${hops.join('; ')}` : ''}`
    }),
  ])
  const changedTests = (recommendations.changedTestFiles ?? []).map((file) =>
    `${file.path}${file.previousPath ? ` (from ${file.previousPath})` : ''} — ${file.status}; ${file.canRun ? 'exists at head' : 'not runnable at head'}; ${file.reasonCode}`,
  )
  const uncovered = (recommendations.uncoveredChangedFiles ?? []).map((file) =>
    `${file.path} — ${file.status}; ${file.reasonCode}`,
  )

  let scenarioStatus
  let scenarioItems
  if (!scenarios) {
    scenarioStatus = 'Not generated'
    scenarioItems = ['Not generated for this comparison.']
  } else if (scenarios.scenarioStatus === 'unavailable') {
    scenarioStatus = 'Unavailable'
    scenarioItems = [`Unavailable: ${scenarios.unavailableReason || 'scenario generation did not return a usable result.'}`]
  } else if (!scenarios.scenarios?.length) {
    scenarioStatus = 'No validated candidates'
    scenarioItems = ['Generation returned no defensible scenario; none was invented.']
  } else {
    scenarioStatus = scenarios.scenarioStatus
    scenarioItems = scenarios.scenarios.flatMap((item) => [
      `Scenario: ${item.title}`,
      `Related changed files: ${(item.relatedChangedFiles ?? []).join(', ') || 'None'}`,
      `Suggested existing test files: ${(item.suggestedTestFiles ?? []).join(', ') || 'None identified'}`,
      `Preconditions: ${(item.preconditions ?? []).join('; ') || 'None stated'}`,
      `Action: ${value(item.action)}`,
      `Expected result: ${value(item.expectedResult)}`,
      `Rationale: ${value(item.rationale)}`,
      `Evidence: ${(item.evidence ?? []).map((e) => `${e.filePath}:${e.startLine}-${e.endLine}`).join(', ') || 'None'}`,
    ])
  }
  const limitations = [
    ...(impact.partialReasons ?? []).map((reason) => `Impact analysis: ${reason}`),
    ...(impact.notices ?? []).map((notice) => `Impact analysis notice: ${notice}`),
    ...(recommendations.limitations ?? []).map((item) => `Test recommendations: ${limitationText(item)}`),
    ...(scenarios?.limitations ?? []).map((item) => `Candidate scenarios: ${limitationText(item)}`),
    ...(scenarios?.notes ?? []).map((item) => `Candidate scenario note: ${limitationText(item)}`),
    ...(impact.graphCoverage?.statusReasons ?? []).map((reason) => `Dependency graph: ${reason}`),
    ...(recommendations.reasonCodes ?? []).map((reason) => `Test recommendation coverage: ${reason}`),
  ]

  return [
    ['Report overview', [`Generated: ${new Date().toLocaleString()}`, `Repository: ${value(repository.fullName ?? `${repository.owner}/${repository.name}`)}`, `Repository URL: ${value(repository.htmlUrl)}`, `Default branch: ${value(repository.defaultBranch)}`, `Analysis status: ${value(impact.analysisStatus)}`]],
    ['Comparison', [`Base: ${value(comparison.base?.ref)} (${sha(comparison.base?.sha)})`, `Head: ${value(comparison.head?.ref)} (${sha(comparison.head?.sha)})`, `Status: ${value(comparison.status)}`, `Commits ahead / behind: ${count(comparison.aheadBy)} / ${count(comparison.behindBy)}`]],
    ['Change summary', [`${count(summary.changedFileCount)} changed · ${count(summary.addedCount)} added · ${count(summary.modifiedCount)} modified · ${count(summary.deletedCount)} deleted · ${count(summary.renamedCount)} renamed`, `${count(summary.directlyAffectedFileCount)} directly affected · ${count(summary.transitivelyAffectedFileCount)} transitively affected`, `Analysis status: ${value(impact.analysisStatus)}`]],
    ['Changed file details', changedDetails.length ? changedDetails : ['No changed files were reported.']],
    ['Directly affected files', directlyAffected.length ? directlyAffected : ['None identified by the available dependency graph.']],
    ['Transitively affected files', transitivelyAffected.length ? transitivelyAffected : ['None identified by the available dependency graph.']],
    ['Dependency chains', chains.length ? chains : ['No dependency chains identified.']],
    ['Circular dependencies', cycles.length ? cycles : ['None identified in the affected graph.']],
    ['Unresolved references', unresolved.length ? unresolved : ['None reported.']],
    ['Files outside the dependency graph', unmapped.length ? unmapped : ['None reported.']],
    ['Dependency graph coverage', [`Status: ${value(impact.graphCoverage?.status)}`, `${count(impact.graphCoverage?.parsedFileCount)} of ${count(impact.graphCoverage?.codeFileCount)} code files parsed`, `${count(impact.graphCoverage?.unparsedFileCount)} unparsed code files`, `${count(impact.graphCoverage?.unknownDependencyFileCount)} files with unknown dependencies`, `${count(impact.graphCoverage?.aliasImportCount)} unresolved aliases`, `${count(impact.graphCoverage?.nonLiteralImportCount)} computed imports`, `${count(summary.unresolvedReferenceCount)} unresolved references`]],
    ['Regression test recommendations', recommendationItems.length ? recommendationItems : ['No existing test recommendations were returned.']],
    ['Changed test files', changedTests.length ? changedTests : ['No changed test files were reported.']],
    ['Uncovered changed files', uncovered.length ? uncovered : ['No uncovered changed files were reported.']],
    ['AI-assisted test scenarios', [`Scenario status: ${scenarioStatus}`, ...scenarioItems]],
    ['Analysis limitations', limitations.length ? [...new Set(limitations)] : ['No additional limitations were reported.']],
    ['Verification note', ['Test recommendations and AI-assisted scenarios are suggestions only. RepoMind did not execute repository code or tests.']],
  ]
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
}

function markdownText(text) {
  return Array.from(String(text), (character) => {
    const code = character.codePointAt(0)
    if (code === 10 || code === 13 || code < 32 || code === 127) return ' '
    if (character === '&') return '&amp;'
    if (character === '<') return '&lt;'
    if (character === '>') return '&gt;'
    return '\\`*_{}[]()#+.!|<>'.includes(character) ? `\\${character}` : character
  }).join('')
}

export function buildImpactReportMarkdown(sections, generatedAt = new Date()) {
  const generated = markdownText(generatedAt.toLocaleString())
  return `# RepoMind Impact Report\n\nGenerated: ${generated}\n\n${sections.map(([heading, items]) => `## ${markdownText(heading)}\n\n${items.map((item) => `- ${markdownText(item)}`).join('\n')}`).join('\n\n')}\n`
}

export function getImpactReportFilename(format) {
  const extensions = { markdown: 'md', html: 'html' }
  const extension = extensions[format]
  if (!extension) throw new TypeError('Unsupported impact report format.')
  return `repomind-impact-report.${extension}`
}

export function buildImpactReportHtml(repository, sections, generatedAt = new Date()) {
  const name = escapeHtml(repository.fullName ?? `${repository.owner}/${repository.name}`)
  const generated = escapeHtml(generatedAt.toLocaleString())
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RepoMind Impact Report — ${name}</title><style>
    :root{color-scheme:light;font:15px/1.55 "Segoe UI",Arial,sans-serif;color:#17212b;background:#f4f6f8}body{margin:0}.page{max-width:960px;margin:32px auto;padding:40px;background:#fff;border:1px solid #d9e0e6;border-radius:10px}header{border-bottom:2px solid #d8e3e8;padding-bottom:22px;margin-bottom:28px}h1{font-size:25px;margin:0 0 5px}header p,.date{color:#52616d;margin:0}section{padding:14px 0;border-bottom:1px solid #e5eaee;break-inside:avoid}h2{font-size:16px;margin:0 0 7px;color:#174f5b}ul{margin:0;padding-left:22px}li{margin:3px 0;overflow-wrap:anywhere}.foot{margin-top:22px;color:#52616d;font-size:12px}@media print{body{background:#fff}.page{max-width:none;margin:0;padding:0;border:0;border-radius:0}section{break-inside:avoid}a{color:inherit}}
    </style></head><body><main class="page"><header><h1>Change impact report</h1><p>${name}</p><p class="date">Generated ${generated}</p></header>${sections.map(([heading, items]) => `<section><h2>${escapeHtml(heading)}</h2><ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul></section>`).join('')}<p class="foot">Generated by RepoMind. Impact paths depend on the analyzed dependency graph. Suggested tests and AI scenarios have not been executed.</p></main></body></html>`
}
