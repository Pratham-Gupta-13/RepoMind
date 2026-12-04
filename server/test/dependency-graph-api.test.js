// End-to-end API tests with a fake GitHub. No real token or network request is used.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import express from 'express'
import app from '../src/app.js'
import { createRepositoryRouter } from '../src/routes/repository.routes.js'
import { createCodeParserService } from '../src/services/code-parser.service.js'
import { createDependencyGraphService } from '../src/services/dependency-graph.service.js'
import {
  computeGitBlobHash,
  createFileContentService,
} from '../src/services/file-content.service.js'
import { createGitHubClient } from '../src/services/github-api.service.js'
import { createRepositoryStore } from '../src/services/repository-store.js'
import { createRepositoryService } from '../src/services/repository.service.js'

const FAKE_TOKEN = 'test-token-not-real'
const MARKER = 'UNIQUE_SOURCE_MARKER'
const FAKE_SECRET = 'ghp_' + 'q'.repeat(36)

const contents = {
  'src/app.js': `// ${MARKER}\nimport { run } from './run.js'\nimport express from 'express'\nrun('${MARKER}')\n`,
  'src/run.js': `import './app.js'\nexport const run = () => '${MARKER}'\n`,
  'src/config.js': `export const token = '${FAKE_SECRET}'\n`,
  'src/use.js': `import { token } from './config'\n`,
  'package.json': `{ "description": "${MARKER}" }\n`,
}

const entries = Object.entries(contents).map(([path, text]) => {
  const bytes = Buffer.from(text)

  return {
    path,
    type: 'blob',
    mode: '100644',
    size: bytes.length,
    sha: computeGitBlobHash(bytes, 'sha1'),
    content: bytes.toString('base64'),
  }
})

function fakeFetch() {
  const calls = []
  const reply = (body) => new Response(JSON.stringify(body), { status: 200 })

  return {
    calls,
    async fetchImpl(url) {
      calls.push(url)

      if (url.includes('/git/blobs/')) {
        const { sha, size, content } = entries.find((item) => url.endsWith(item.sha))

        return reply({ sha, size, encoding: 'base64', content })
      }

      if (url.includes('/git/trees/')) {
        return reply({ sha: 'b'.repeat(40), truncated: false, tree: entries })
      }

      if (url.includes('/branches/')) return reply({ commit: { sha: 'a'.repeat(40) } })

      return reply({
        full_name: 'octocat/demo',
        name: 'demo',
        owner: { login: 'octocat' },
        html_url: 'https://github.com/octocat/demo',
        default_branch: 'main',
        private: false,
      })
    },
  }
}

async function withServer(application, run) {
  const server = application.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))

  try {
    await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

async function withApi(run, { graphStore } = {}) {
  const fake = fakeFetch()
  const github = createGitHubClient({ token: FAKE_TOKEN, fetchImpl: fake.fetchImpl })
  const store = createRepositoryStore()
  const contentService = createFileContentService({ github, store })
  const application = express()
  application.use(express.json())
  application.use(
    '/api/repositories',
    createRepositoryRouter(
      createRepositoryService({ github, store }),
      contentService,
      createCodeParserService({ contentService, store }),
      createDependencyGraphService({ store: graphStore?.(store) ?? store }),
    ),
  )

  await withServer(application, async (baseUrl) => {
    const bodies = []
    const call = async (path, method = 'GET', body) => {
      const response = await fetch(`${baseUrl}/api/repositories${path}`, {
        method,
        headers: body && { 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      })
      const text = await response.text()
      bodies.push(text + JSON.stringify([...response.headers]))

      return { status: response.status, headers: response.headers, body: JSON.parse(text) }
    }
    const connect = async () =>
      (
        await call('/connect', 'POST', {
          repositoryUrl: 'https://github.com/octocat/demo',
        })
      ).body.repository.id
    /** Connects, fetches and parses; returns the repository ID. */
    const prepare = async () => {
      const id = await connect()
      await call(`/${id}/fetch-files`, 'POST')
      await call(`/${id}/parse`, 'POST')

      return id
    }
    const build = (id, body) => call(`/${id}/dependency-graph/build`, 'POST', body)
    const read = (id) => call(`/${id}/dependency-graph`)

    await run({ call, connect, prepare, build, read, fake, bodies })
  })
}

describe('dependency graph API', () => {
  test('builds the graph from the analysis and returns the stored copy', async () => {
    await withApi(async ({ prepare, build, read, fake }) => {
      const id = await prepare()
      const githubRequests = fake.calls.length

      const built = await build(id)

      assert.equal(built.status, 200)
      assert.equal(built.headers.get('cache-control'), 'no-store')
      assert.deepEqual(Object.keys(built.body), [
        'success',
        'repositoryId',
        'status',
        'statusReasons',
        'summary',
        'nodes',
        'edges',
        'externalDependencies',
        'circularDependencies',
      ])
      assert.equal(built.body.success, true)
      assert.equal(built.body.repositoryId, id)
      // config.js holds a fake secret, so the analysis is partial.
      assert.equal(built.body.status, 'partial')
      assert.deepEqual(built.body.statusReasons, ['analysis_partial'])
      assert.deepEqual(
        built.body.edges.map((e) => [e.source, e.target, e.resolutionStatus]),
        [
          ['src/app.js', 'src/run.js', 'resolved'],
          ['src/run.js', 'src/app.js', 'resolved'],
          ['src/use.js', 'src/config.js', 'target_skipped'],
        ],
      )
      assert.equal(built.body.externalDependencies[0].specifier, 'express')
      assert.deepEqual(built.body.circularDependencies[0].files, ['src/app.js', 'src/run.js'])
      assert.equal(built.body.summary.graphNodeCount, entries.length)

      const stored = await read(id)

      assert.equal(stored.status, 200)
      assert.equal(stored.headers.get('cache-control'), 'no-store')
      assert.deepEqual(stored.body, built.body)
      assert.equal(fake.calls.length, githubRequests, 'the graph must not call GitHub')
    })
  })

  test('never returns or logs source code, secrets or the token', async (t) => {
    const logs = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
      t.mock.method(console, method, () => {}),
    )

    await withApi(async ({ prepare, build, read, bodies }) => {
      const id = await prepare()
      await build(id)
      await read(id)

      const output = [
        ...bodies,
        ...logs.flatMap((log) => log.mock.calls.map((c) => String(c.arguments))),
      ].join('\n')

      for (const hidden of [MARKER, FAKE_SECRET, FAKE_TOKEN, ...entries.map((e) => e.content)]) {
        assert.ok(!output.includes(hidden), 'private data leaked')
      }
      assert.doesNotMatch(bodies.at(-1), /"(content|calls|declarations|ast)":/)
    })
  })

  test('explains the order of steps', async () => {
    await withApi(async ({ call, connect, build, read }) => {
      const id = await connect()

      assert.equal((await build(id)).status, 409)
      await call(`/${id}/fetch-files`, 'POST')
      const early = await build(id)

      assert.equal(early.status, 409)
      assert.deepEqual(Object.keys(early.body), ['success', 'message'])
      assert.match(early.body.message, /Parse the source files/)

      await call(`/${id}/parse`, 'POST')
      assert.equal((await read(id)).status, 404)
    })
  })

  for (const [name, path] of [
    ['parsing again', 'parse'],
    ['another retrieval', 'fetch-files'],
  ]) {
    test(`discards the graph after ${name}`, async () => {
      await withApi(async ({ call, prepare, build, read }) => {
        const id = await prepare()
        await build(id)
        await call(`/${id}/${path}`, 'POST')

        assert.equal((await read(id)).status, 404)

        if (path === 'fetch-files') await call(`/${id}/parse`, 'POST')
        assert.equal((await build(id)).status, 200)
        assert.equal((await read(id)).status, 200)
      })
    })
  }

  test('rejects a second build while one is running', async () => {
    let release
    let started
    const gate = new Promise((resolve) => (release = resolve))
    const running = new Promise((resolve) => (started = resolve))
    let reads = 0
    const graphStore = (store) => ({
      ...store,
      async getAnalysis(id) {
        // Only the first build is held, so a missing lock fails instead of hanging.
        reads += 1

        if (reads === 1) {
          started()
          await gate
        }

        return store.getAnalysis(id)
      },
    })

    await withApi(
      async ({ prepare, build }) => {
        const id = await prepare()
        const first = build(id)
        await running
        const second = await build(id)
        release()

        assert.equal(second.status, 409)
        assert.match(second.body.message, /already being built/)
        assert.equal((await first).status, 200)
      },
      { graphStore },
    )
  })

  test('ignores graph data sent by the caller', async () => {
    await withApi(async ({ prepare, build }) => {
      const id = await prepare()
      const result = await build(id, {
        files: [{ path: '../../server/.env', parseStatus: 'parsed' }],
      })

      assert.deepEqual(
        result.body.nodes.map((n) => n.path),
        Object.keys(contents).sort(),
      )
    })
  })

  test('serves both new routes from the application', async () => {
    await withServer(app, async (baseUrl) => {
      for (const id of ['unknown', '00000000-0000-4000-8000-000000000000']) {
        for (const [path, method] of [
          ['dependency-graph/build', 'POST'],
          ['dependency-graph', 'GET'],
        ]) {
          const response = await fetch(`${baseUrl}/api/repositories/${id}/${path}`, { method })

          assert.equal(response.status, 404)
          assert.match((await response.json()).message, /not found or expired/)
        }
      }
    })
  })
})