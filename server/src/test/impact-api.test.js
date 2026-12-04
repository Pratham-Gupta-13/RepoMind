// End-to-end API tests for change impact analysis with a fake GitHub. The real
// services, store, parser and graph builder are used. No network, token or model.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import express from 'express'
import app from '../app.js'
import { createRepositoryRouter } from '../routes/repository.routes.js'
import { createChangeImpactService } from '../services/change-impact.service.js'
import { createCodeParserService } from '../services/code-parser.service.js'
import { createDependencyGraphService } from '../services/dependency-graph.service.js'
import { computeGitBlobHash, createFileContentService } from '../services/file-content.service.js'
import { createGitCompareService } from '../services/git-compare.service.js'
import { createGitHubClient } from '../services/github-api.service.js'
import { createRepositoryStore } from '../services/repository-store.js'
import { createRepositoryService } from '../services/repository.service.js'

const FAKE_TOKEN = 'test-token-not-real'
const MARKER = 'UNIQUE_SOURCE_MARKER'
const DIFF_MARKER = 'UNIQUE_DIFF_MARKER'
const MESSAGE_MARKER = 'UNIQUE_COMMIT_MESSAGE_MARKER'
const FAKE_SECRET = 'ghp_' + 'q'.repeat(36)
const HEAD = 'a'.repeat(40)
const BASE = 'c'.repeat(40)
const OTHER = 'd'.repeat(40)

const REPOSITORIES = {
  demo: {
    'package.json': `{ "description": "${MARKER}" }\n`,
    // page -> app -> run -> util, and app -> style.css (a file the graph does not hold).
    'src/page.js': `import { app } from './app.js'\n// ${MARKER}\nexport const page = app\n`,
    'src/app.js': `import { run } from './run.js'\nimport './style.css'\nexport const app = run\n`,
    'src/run.js': `import { util } from './util.js'\nexport const run = util\n`,
    'src/util.js': `export const util = '${MARKER}'\n`,
    'src/lonely.js': `export const lonely = 1\n`,
    // These import paths that were deleted or renamed in the comparison.
    'src/uses-old.js': `import { gone } from './old.js'\nimport { was } from './oldname.js'\n`,
    'src/newname.js': `export const was = 1\n`,
    // A cycle.
    'src/ping.js': `import { pong } from './pong.js'\nexport const ping = 1\n`,
    'src/pong.js': `import { ping } from './ping.js'\nexport const pong = 2\n`,
  },
  other: { 'src/util.js': `export const util = 'OTHER_REPOSITORY_MARKER'\n` },
}

const raw = (filename, status = 'modified', extra = {}) => ({
  filename,
  status,
  additions: 4,
  deletions: 2,
  changes: 6,
  sha: 'e'.repeat(40),
  patch: `@@ -1 +1 @@\n-${DIFF_MARKER}\n+${FAKE_SECRET}`,
  ...extra,
})
const compareBody = (files, extra = {}) => ({
  status: 'ahead',
  ahead_by: 3,
  behind_by: 0,
  total_commits: 3,
  base_commit: { sha: BASE },
  merge_base_commit: { sha: BASE },
  commits: [{ sha: HEAD, commit: { message: MESSAGE_MARKER } }],
  files,
  ...extra,
})
const reply = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers })

function fakeGitHub() {
  const calls = []
  const blobs = new Map()
  const trees = new Map()
  const behaviour = { branchSha: HEAD }

  for (const [name, files] of Object.entries(REPOSITORIES)) {
    trees.set(
      name,
      Object.entries(files).map(([path, text]) => {
        const bytes = Buffer.from(text)
        const sha = computeGitBlobHash(bytes, 'sha1')
        blobs.set(sha, {
          sha,
          size: bytes.length,
          encoding: 'base64',
          content: bytes.toString('base64'),
        })

        return { path, type: 'blob', mode: '100644', size: bytes.length, sha }
      }),
    )
  }

  return {
    calls,
    behaviour,
    compareCalls: () => calls.filter((url) => url.includes('/compare/')),
    async fetchImpl(url, { signal } = {}) {
      calls.push(url)
      const name = new URL(url).pathname.split('/')[3]

      if (url.includes('/compare/')) {
        const page = Number(new URL(url).searchParams.get('page'))

        return (
          (await behaviour.compare?.(url, page, signal)) ?? reply(compareBody([raw('src/util.js')]))
        )
      }
      if (url.includes('/git/blobs/')) return reply(blobs.get(url.split('/').at(-1)))
      if (url.includes('/git/trees/')) {
        return reply({ sha: 'b'.repeat(40), truncated: false, tree: trees.get(name) })
      }
      if (url.includes('/branches/')) return reply({ commit: { sha: behaviour.branchSha } })

      return reply({
        full_name: `octocat/${name}`,
        name,
        owner: { login: 'octocat' },
        html_url: `https://github.com/octocat/${name}`,
        default_branch: 'main',
        private: false,
      })
    },
  }
}

async function withApi(run, { storeOptions, clientOptions } = {}) {
  const github = fakeGitHub()
  const client = createGitHubClient({
    token: FAKE_TOKEN,
    fetchImpl: github.fetchImpl,
    ...clientOptions,
  })
  const store = createRepositoryStore(storeOptions)
  const contentService = createFileContentService({ github: client, store })
  const impactService = createChangeImpactService({
    store,
    compareService: createGitCompareService({ github: client }),
    github: client,
  })
  const application = express()
  application.use(express.json())
  application.use(
    '/api/repositories',
    createRepositoryRouter(
      createRepositoryService({ github: client, store }),
      contentService,
      createCodeParserService({ contentService, store }),
      createDependencyGraphService({ store }),
      undefined,
      impactService,
    ),
  )
  // The same behaviour as the error handler in app.js.
  application.use((error, req, res, next) => {
    if (res.headersSent) return next(error)
    const status = error.status ?? 500
    if (status >= 500) console.error(error)
    res
      .status(status)
      .json({ success: false, message: status >= 500 ? 'Internal server error' : error.message })
  })

  const server = application.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/repositories`
  const seen = []

  async function call(path, method = 'GET', body) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: typeof body === 'string' || body === undefined ? body : JSON.stringify(body),
    })
    const text = await response.text()
    seen.push(text + JSON.stringify([...response.headers]))

    return { status: response.status, headers: response.headers, body: JSON.parse(text) }
  }

  const api = {
    call,
    github,
    store,
    seen,
    connect: async (name = 'demo') =>
      (await call('/connect', 'POST', { repositoryUrl: `https://github.com/octocat/${name}` })).body
        .repository.id,
    fetchFiles: (id) => call(`/${id}/fetch-files`, 'POST'),
    parse: (id) => call(`/${id}/parse`, 'POST'),
    buildGraph: (id) => call(`/${id}/dependency-graph/build`, 'POST'),
    graph: (id) => call(`/${id}/dependency-graph`),
    impact: (id, body = { base: 'v1.0.0' }) => call(`/${id}/impact-analysis`, 'POST', body),
    /** Connects, fetches, parses and builds the graph; returns the repository ID. */
    async prepare(name) {
      const id = await api.connect(name)
      await api.fetchFiles(id)
      await api.parse(id)
      assert.equal((await api.buildGraph(id)).status, 200)

      return id
    },
  }

  try {
    await run(api)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

function assertFailure(response, status, message) {
  assert.equal(response.status, status, response.body.message)
  assert.deepEqual(Object.keys(response.body), ['success', 'message'])
  assert.equal(response.body.success, false)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  if (message) assert.match(response.body.message, message)
}

const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000'
const affectedOf = (response) =>
  response.body.affectedFiles.map(({ path, impact, distance }) => [path, impact, distance])

describe('impact analysis through the API', () => {
  test('finds direct and transitive importers of a changed file, with chains', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()
      const response = await impact(id, { base: 'v1.0.0' })

      assert.equal(response.status, 200, response.body.message)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.body.success, true)
      assert.equal(response.body.repositoryId, id)
      assert.deepEqual(affectedOf(response), [
        ['src/run.js', 'direct', 1],
        ['src/app.js', 'transitive', 2],
        ['src/page.js', 'transitive', 3],
      ])
      assert.deepEqual(response.body.affectedFiles[2].paths[0].files, [
        'src/page.js',
        'src/app.js',
        'src/run.js',
        'src/util.js',
      ])
      assert.deepEqual(response.body.comparison, {
        base: { ref: 'v1.0.0', sha: BASE },
        head: { ref: HEAD, sha: HEAD },
        mergeBaseSha: BASE,
        status: 'ahead',
        aheadBy: 3,
        behindBy: 0,
        totalCommits: 3,
        comparedFileCount: 1,
        isTruncated: false,
        graphCommitSha: HEAD,
      })
      assert.equal(response.body.summary.changedFileCount, 1)
      assert.equal(response.body.summary.directlyAffectedFileCount, 1)
      assert.equal(response.body.summary.transitivelyAffectedFileCount, 2)

      // The comparison asks for the connected commit by its SHA, never by a branch name.
      const [url] = github.compareCalls()

      assert.equal(
        url,
        `https://api.github.com/repos/octocat/demo/compare/v1.0.0...${HEAD}?per_page=100&page=1`,
      )
    })
  })

  test('a changed importing file does not affect what it imports', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () => reply(compareBody([raw('src/page.js')]))

      const response = await impact(id)

      assert.deepEqual(response.body.affectedFiles, [])
      assert.equal(response.body.changedFiles[0].graph, 'mapped')
    })
  })

  test('handles several changed files, cycles and a changed file in a cycle', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () =>
        reply(compareBody([raw('src/util.js'), raw('src/run.js'), raw('src/ping.js')]))

      const response = await impact(id)

      assert.deepEqual(affectedOf(response), [
        ['src/app.js', 'direct', 1],
        ['src/pong.js', 'direct', 1],
        ['src/page.js', 'transitive', 2],
      ])
      assert.deepEqual(response.body.circularDependencies, [
        { files: ['src/ping.js', 'src/pong.js'], includesChangedFile: true },
      ])
      assert.equal(response.body.affectedFiles[0].changedFileCount, 2)
    })
  })

  test('handles added, deleted and renamed files, and files the graph cannot map', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () =>
        reply(
          compareBody([
            raw('src/lonely.js', 'added'),
            raw('src/old.js', 'removed'),
            raw('src/newname.js', 'renamed', { previous_filename: 'src/oldname.js' }),
            raw('src/style.css'),
            raw('docs/guide.md', 'added'),
            raw('generated/big.js'),
          ]),
        )

      const response = await impact(id)
      const { body } = response

      assert.equal(response.status, 200, body.message)
      assert.deepEqual(
        body.changedFiles.map(({ path, status, graph }) => [path, status, graph]),
        [
          ['docs/guide.md', 'added', 'unmapped'],
          ['generated/big.js', 'modified', 'unmapped'],
          ['src/lonely.js', 'added', 'mapped'],
          ['src/newname.js', 'renamed', 'mapped'],
          ['src/old.js', 'deleted', 'removed'],
          ['src/style.css', 'modified', 'unmapped'],
        ],
      )
      assert.equal(body.changedFiles[3].previousPath, 'src/oldname.js')
      assert.deepEqual(
        body.unresolvedReferences.map(({ path, referencedPath, change }) => [
          path,
          referencedPath,
          change,
        ]),
        [
          ['src/app.js', 'src/style.css', 'unmapped'],
          ['src/uses-old.js', 'src/old.js', 'deleted'],
          ['src/uses-old.js', 'src/oldname.js', 'renamed_from'],
        ],
      )
      assert.deepEqual(
        body.unmappedFiles.map(({ path, reason }) => [path, reason]),
        [
          ['docs/guide.md', 'unsupported_file_type'],
          ['generated/big.js', 'not_selected'],
          ['src/style.css', 'unsupported_file_type'],
        ],
      )
      // app is reached through its stylesheet import; page imports app.
      assert.deepEqual(affectedOf(response), [
        ['src/app.js', 'direct', 1],
        ['src/uses-old.js', 'direct', 1],
        ['src/page.js', 'transitive', 2],
      ])
      assert.equal(body.analysisStatus, 'partial')
      assert.ok(body.partialReasons.includes('unmapped_source_files'))
      assert.ok(body.notices.includes('removed_paths_importers_unknown'))
    })
  })

  test('reports an incomplete comparison list as an incomplete analysis', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()
      const files = Array.from({ length: 300 }, (_, i) => raw(`gen/f${i}.md`))

      github.behaviour.compare = (url, page) => reply(compareBody(page === 1 ? files : []))

      const { body } = await impact(id)

      assert.equal(body.analysisStatus, 'partial')
      assert.deepEqual(body.partialReasons, ['comparison_truncated'])
      assert.equal(body.comparison.isTruncated, true)
      assert.equal(body.summary.changedFileCount, 300)
    })
  })

  test('reports unusable entries from GitHub instead of trusting them', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () =>
        reply(
          compareBody([
            raw('src/util.js'),
            raw('../outside.js'),
            raw('/abs.js'),
            raw('a.js', 'weird'),
          ]),
        )

      const { body } = await impact(id)

      assert.deepEqual(body.partialReasons, [
        'unmapped_source_files',
        'invalid_paths',
        'unknown_file_status',
      ])
      assert.deepEqual(
        body.changedFiles.map((file) => file.path),
        ['a.js', 'src/util.js'],
      )
    })
  })

  test('an empty comparison is a complete analysis with a notice', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () =>
        reply(compareBody([], { status: 'identical', ahead_by: 0, total_commits: 0 }))

      const { body } = await impact(id, { base: 'main' })

      assert.equal(body.analysisStatus, 'complete')
      assert.deepEqual(body.notices, ['no_changes'])
      assert.deepEqual(body.changedFiles, [])
    })
  })

  test('limits the depth of the search', async () => {
    await withApi(async ({ prepare, impact }) => {
      const id = await prepare()
      const response = await impact(id, { base: 'v1', maxDepth: 1 })

      assert.deepEqual(affectedOf(response), [['src/run.js', 'direct', 1]])
      assert.ok(response.body.partialReasons.includes('depth_limit'))
      assert.equal(response.body.summary.maxDepth, 1)
    })
  })

  test('does not change the stored graph', async () => {
    await withApi(async ({ prepare, impact, graph }) => {
      const id = await prepare()
      const before = await graph(id)

      await impact(id)
      assert.deepEqual((await graph(id)).body, before.body)
    })
  })

  test('ignores a repository, owner or URL in the request body', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      await impact(id, {
        base: 'v1',
        owner: 'evil',
        repo: 'other',
        repositoryUrl: 'https://example.com/x/y',
        url: 'https://example.com',
      })

      for (const url of github.compareCalls()) {
        assert.match(url, /^https:\/\/api\.github\.com\/repos\/octocat\/demo\/compare\//)
      }
    })
  })
})

describe('the head must match the dependency graph', () => {
  test('accepts no head, the connected SHA in any case, or the default branch name', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      for (const head of [undefined, null, '', HEAD, HEAD.toUpperCase(), 'main']) {
        const response = await impact(id, { base: 'v1', head })

        assert.equal(response.status, 200, `${head}: ${response.body.message}`)
        assert.equal(response.body.comparison.head.sha, HEAD)
      }

      // Connecting looked up the branch once; only the branch name needed another
      // lookup, and every comparison asked for the commit by its SHA.
      assert.equal(github.calls.filter((url) => url.includes('/branches/')).length, 2)
      assert.equal(github.compareCalls().length, 6)

      for (const url of github.compareCalls()) assert.match(url, new RegExp(`\\.\\.\\.${HEAD}\\?`))
    })
  })

  test('refuses a different commit, because the graph was built from another one', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      assertFailure(
        await impact(id, { base: 'v1', head: OTHER }),
        409,
        /not the commit the dependency graph was built from/,
      )
      assertFailure(await impact(id, { base: 'v1', head: 'feature/x' }), 409, /connected at/)
      assert.equal(github.compareCalls().length, 0)
    })
  })

  test('refuses the default branch after it has moved on', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.branchSha = OTHER
      assertFailure(
        await impact(id, { base: 'v1', head: 'main' }),
        409,
        /Connect the repository again/,
      )
      assert.equal(github.compareCalls().length, 0)
    })
  })

  test('refuses abbreviated SHAs, bad references and non-text heads', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      assertFailure(await impact(id, { base: 'v1', head: HEAD.slice(0, 7) }), 400, /full SHA/)
      assertFailure(await impact(id, { base: 'v1', head: 'main...x' }), 400, /head reference/)
      assertFailure(await impact(id, { base: 'v1', head: 'a b' }), 400, /head reference/)
      assertFailure(await impact(id, { base: 'v1', head: 5 }), 400, /head reference must be text/)
      assertFailure(await impact(id, { base: 'v1', head: ['main'] }), 400)
      assert.equal(github.compareCalls().length, 0)
    })
  })
})

describe('request validation', () => {
  test('rejects a missing or invalid base without contacting GitHub', async () => {
    await withApi(async ({ prepare, impact, call, github }) => {
      const id = await prepare()
      const before = github.calls.length

      for (const body of [
        {},
        { base: '' },
        { base: 5 },
        { base: ['main'] },
        { base: 'main...feature' },
        { base: 'user:branch' },
        { base: 'a b' },
        { base: '../x' },
        { base: 'a'.repeat(201) },
        { base: 'main~1' },
      ]) {
        assertFailure(await impact(id, body), 400, /base reference/)
      }

      assertFailure(await call(`/${id}/impact-analysis`, 'POST'), 400, /base reference/)
      assertFailure(
        await call(`/${id}/impact-analysis`, 'POST', '[]'.length ? [] : {}),
        400,
        /base reference/,
      )
      assert.equal(github.calls.length, before)
    })
  })

  test('rejects an invalid maxDepth', async () => {
    await withApi(async ({ prepare, impact }) => {
      const id = await prepare()

      for (const maxDepth of [0, 51, -1, 1.5, '5', 'x', true, []]) {
        assertFailure(
          await impact(id, { base: 'v1', maxDepth }),
          400,
          /"maxDepth" must be a whole number from 1 to 50/,
        )
      }

      assert.equal((await impact(id, { base: 'v1', maxDepth: 50 })).status, 200)
      assert.equal((await impact(id, { base: 'v1', maxDepth: null })).status, 200)
    })
  })

  test('does not repeat the rejected value in the message', async () => {
    await withApi(async ({ prepare, impact }) => {
      const id = await prepare()
      const response = await impact(id, { base: 'bad value REFLECTED_TEXT' })

      assert.equal(response.status, 400)
      assert.ok(!JSON.stringify(response.body).includes('REFLECTED_TEXT'))
    })
  })
})

describe('what must exist first', () => {
  test('needs a known repository', async () => {
    await withApi(async ({ impact }) => {
      for (const id of [UNKNOWN_ID, 'not-an-id', '..%2F..%2Fetc', '%00']) {
        assertFailure(await impact(id), 404, /Repository not found/)
      }
    })
  })

  test('needs a dependency graph', async () => {
    await withApi(async ({ connect, fetchFiles, parse, impact, github }) => {
      const id = await connect()

      assertFailure(await impact(id), 409, /Build the dependency graph/)
      await fetchFiles(id)
      assertFailure(await impact(id), 409, /Build the dependency graph/)
      await parse(id)
      assertFailure(await impact(id), 409, /Build the dependency graph/)
      assert.equal(github.compareCalls().length, 0)
    })
  })

  test('is refused again when the files or analysis are replaced', async () => {
    await withApi(async ({ prepare, impact, parse, fetchFiles, buildGraph }) => {
      const id = await prepare()

      assert.equal((await impact(id)).status, 200)
      await parse(id)
      assertFailure(await impact(id), 409, /Build the dependency graph/)
      await buildGraph(id)
      assert.equal((await impact(id)).status, 200)
      await fetchFiles(id)
      assertFailure(await impact(id), 409, /Build the dependency graph/)
    })
  })

  test('uses only the graph of the repository it is asked about', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const demo = await prepare('demo')
      const other = await prepare('other')
      const first = await impact(demo)
      const second = await impact(other)

      assert.equal(first.body.affectedFiles.length, 3)
      assert.deepEqual(second.body.affectedFiles, [])
      assert.ok(github.compareCalls().at(-1).includes('/repos/octocat/other/compare/'))
      assert.ok(!JSON.stringify(second.body).includes('src/page.js'))
    })
  })

  test('does not read a repository whose data expired', async () => {
    let time = 0

    await withApi(
      async ({ prepare, impact }) => {
        const id = await prepare()

        time += 31 * 60 * 1000
        assertFailure(await impact(id), 404, /Repository not found/)
      },
      { storeOptions: { now: () => time } },
    )
  })
})

describe('GitHub errors', () => {
  const failures = [
    [
      'a missing reference',
      () => reply({ message: 'Not Found' }, 404),
      404,
      /could not find the base reference/,
    ],
    [
      'references without shared history',
      () => reply({}, 422),
      422,
      /could not compare these references/,
    ],
    [
      'a rejected server token',
      () => reply({ message: 'Bad credentials' }, 401),
      502,
      /rejected the server credentials/,
    ],
    ['restricted access', () => reply({ message: 'Forbidden' }, 403), 403, /restricted access/],
    ['a GitHub outage', () => reply({}, 503), 502, /having problems/],
    ['an unexpected status', () => reply({}, 418), 502, /unexpected response \(HTTP 418\)/],
    ['a moved repository', () => new Response(null, { status: 301 }), 404, /moved/],
    ['an invalid reply', () => new Response('<html>', { status: 200 }), 502, /invalid response/],
    ['an incomplete reply', () => reply({ status: 'ahead' }), 502, /invalid response/],
    [
      'a network failure',
      () => {
        throw new TypeError(`connect ECONNREFUSED ${MARKER}`)
      },
      502,
      /Could not reach GitHub/,
    ],
  ]

  for (const [name, respond, status, message] of failures) {
    test(`maps ${name} to ${status}`, async () => {
      await withApi(async ({ prepare, impact, github }) => {
        const id = await prepare()

        github.behaviour.compare = respond

        const response = await impact(id)

        assertFailure(response, status, message)
        assert.ok(!JSON.stringify(response.body).includes(FAKE_TOKEN))
        assert.ok(!JSON.stringify(response.body).includes(MARKER))
      })
    })
  }

  test('reports a rate limit with Retry-After, then waits without contacting GitHub', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () =>
        reply({ message: 'rate limit exceeded' }, 429, { 'retry-after': '120' })

      const first = await impact(id)

      assertFailure(first, 429, /rate limit.*2 minutes/i)
      assert.equal(first.headers.get('retry-after'), '120')

      const calls = github.calls.length
      const second = await impact(id)

      assertFailure(second, 429, /rate limit/i)
      assert.ok(Number(second.headers.get('retry-after')) > 0)
      assert.equal(github.calls.length, calls)
    })
  })

  test('reports an exhausted quota announced by headers', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()
      const reset = String(Math.floor(Date.now() / 1000) + 600)

      github.behaviour.compare = () =>
        reply({ message: 'API rate limit exceeded' }, 403, {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': reset,
        })

      const response = await impact(id)

      assertFailure(response, 429, /rate limit/i)
      assert.ok(Number(response.headers.get('retry-after')) > 500)
    })
  })

  test('times out', async () => {
    await withApi(
      async ({ prepare, impact, github }) => {
        const id = await prepare()

        github.behaviour.compare = (url, page, signal) =>
          new Promise((resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason)),
          )

        assertFailure(await impact(id), 504, /timed out/)
      },
      { clientOptions: { timeoutMs: 300 } },
    )
  })

  test('asks GitHub for nothing, not even the branch, while a wait is required', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () => reply({}, 429, { 'retry-after': '120' })
      assert.equal((await impact(id)).status, 429)

      const calls = github.calls.length

      assertFailure(await impact(id, { base: 'v1', head: 'main' }), 429, /rate limit/i)
      assert.equal(github.calls.length, calls)
    })
  })

  test('says so when the base is newer than the head', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () =>
        reply(compareBody([], { status: 'behind', ahead_by: 0, behind_by: 4, total_commits: 0 }))

      const { body } = await impact(id)

      assert.deepEqual(body.notices, ['no_changes', 'head_behind_base'])
      assert.equal(body.comparison.behindBy, 4)
    })
  })

  test('works again after an error', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () => reply({}, 503)
      assert.equal((await impact(id)).status, 502)
      github.behaviour.compare = undefined
      assert.equal((await impact(id)).status, 200)
    })
  })
})

describe('changes while a comparison is running', () => {
  const gate = () => {
    let open
    const opened = new Promise((resolve) => {
      open = resolve
    })

    return { opened, open }
  }

  async function waitFor(condition) {
    for (let i = 0; i < 500; i += 1) {
      if (condition()) return
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    assert.fail('The expected state was not reached.')
  }

  test('discards the result when the analysis is replaced meanwhile', async () => {
    await withApi(async ({ prepare, impact, parse, github }) => {
      const id = await prepare()
      const waiting = gate()

      github.behaviour.compare = async () => {
        await waiting.opened

        return reply(compareBody([raw('src/util.js')]))
      }

      const running = impact(id)

      await waitFor(() => github.compareCalls().length === 1)
      assert.equal((await parse(id)).status, 200)
      waiting.open()
      assertFailure(await running, 409, /changed while the comparison was running/)
    })
  })

  test('reports an expired repository as not found', async () => {
    let time = 0

    await withApi(
      async ({ prepare, impact, github }) => {
        const id = await prepare()
        const waiting = gate()

        github.behaviour.compare = async () => {
          await waiting.opened

          return reply(compareBody([raw('src/util.js')]))
        }

        const running = impact(id)

        await waitFor(() => github.compareCalls().length === 1)
        time += 31 * 60 * 1000
        waiting.open()
        assertFailure(await running, 404, /Repository not found/)
      },
      { storeOptions: { now: () => time } },
    )
  })

  test('runs one analysis at a time', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()
      const waiting = gate()

      github.behaviour.compare = async () => {
        await waiting.opened

        return reply(compareBody([raw('src/util.js')]))
      }

      const first = impact(id)

      await waitFor(() => github.compareCalls().length === 1)
      assertFailure(await impact(id), 409, /already running/)
      waiting.open()
      assert.equal((await first).status, 200)
      assert.equal((await impact(id)).status, 200)
    })
  })

  test('is not blocked by a failed analysis', async () => {
    await withApi(async ({ prepare, impact, github }) => {
      const id = await prepare()

      github.behaviour.compare = () => {
        throw new TypeError('connect ECONNREFUSED')
      }
      assert.equal((await impact(id)).status, 502)
      github.behaviour.compare = undefined
      assert.equal((await impact(id)).status, 200)
    })
  })
})

describe('nothing sensitive leaves the server', () => {
  test('responses and logs hold no diff, source, commit message, token or secret', async () => {
    const logged = []
    const originals = {}

    for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
      originals[method] = console[method]
      console[method] = (...args) => logged.push(args.map(String).join(' '))
    }

    try {
      await withApi(async ({ prepare, impact, github, seen }) => {
        const id = await prepare()

        github.behaviour.compare = () =>
          reply(
            compareBody([
              raw('src/util.js'),
              raw('src/old.js', 'removed'),
              raw('src/newname.js', 'renamed', { previous_filename: 'src/oldname.js' }),
            ]),
          )

        assert.equal((await impact(id)).status, 200)

        // Failures too: a broken GitHub reply carrying the markers.
        github.behaviour.compare = () =>
          reply({ message: `${MARKER} ${DIFF_MARKER} ${FAKE_TOKEN}`, files: 'x' }, 200)
        assert.equal((await impact(id)).status, 502)
        github.behaviour.compare = () => {
          throw new TypeError(`${MARKER} ${FAKE_TOKEN}`)
        }
        assert.equal((await impact(id)).status, 502)
        github.behaviour.compare = () => reply({ message: `${MARKER} ${FAKE_TOKEN}` }, 500)
        assert.equal((await impact(id)).status, 502)

        const everything = [...seen, ...logged].join('\n')

        for (const secret of [
          MARKER,
          DIFF_MARKER,
          MESSAGE_MARKER,
          FAKE_TOKEN,
          FAKE_SECRET,
          'patch',
          '@@ -1',
        ]) {
          assert.ok(!everything.includes(secret), `${secret} leaked`)
        }
      })
    } finally {
      Object.assign(console, originals)
    }

    assert.deepEqual(logged, [])
  })

  test('the result has only the documented fields', async () => {
    await withApi(async ({ prepare, impact }) => {
      const { body } = await impact(await prepare())

      assert.deepEqual(Object.keys(body), [
        'success',
        'repositoryId',
        'comparison',
        'analysisStatus',
        'partialReasons',
        'notices',
        'summary',
        'graphCoverage',
        'changedFiles',
        'affectedFiles',
        'unresolvedReferences',
        'unmappedFiles',
        'circularDependencies',
      ])
      assert.deepEqual(Object.keys(body.changedFiles[0]).sort(), [
        'additions',
        'deletions',
        'directDependentCount',
        'graph',
        'parseStatus',
        'path',
        'reachedFileCount',
        'status',
      ])
    })
  })
})

describe('the rest of the application', () => {
  test('the route exists in the real application and answers 404 JSON for an unknown repository', async () => {
    const server = app.listen(0, '127.0.0.1')

    await new Promise((resolve) => server.once('listening', resolve))

    try {
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/api/repositories/${UNKNOWN_ID}/impact-analysis`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"base":"main"}',
        },
      )

      assert.equal(response.status, 404)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.match((await response.json()).message, /Repository not found/)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  test('earlier routes behave as before', async () => {
    await withApi(async ({ prepare, graph, call }) => {
      const id = await prepare()
      const response = await graph(id)

      assert.equal(response.status, 200)
      assert.equal(response.body.status, 'partial')
      assert.equal((await call(`/${id}/files`)).status, 200)
      assert.equal((await call(`/${id}/analysis`)).status, 200)
      assert.equal((await call(`/${id}`)).status, 200)
    })
  })
})