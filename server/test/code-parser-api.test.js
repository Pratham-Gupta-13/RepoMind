// End-to-end API tests with a fake GitHub. No real token or network request is used.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import express from 'express'
import app from '../src/app.js'
import { createRepositoryRouter } from '../src/routes/repository.routes.js'
import { createCodeParserService } from '../src/services/code-parser.service.js'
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
  'index.js': `// ${MARKER}\nimport { run } from './run.js'\nexport const value = run('${MARKER}')\n`,
  'broken.ts': `const value = '${MARKER}\n`,
  'config.js': `export const token = '${FAKE_SECRET}'\n`,
  'package.json': '{ "name": "demo" }\n',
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

async function withApi(run) {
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

    await run({ call, connect, fake, bodies })
  })
}

describe('code analysis API', () => {
  test('parses fetched files and returns the stored analysis', async () => {
    await withApi(async ({ call, connect, fake }) => {
      const id = await connect()
      await call(`/${id}/fetch-files`, 'POST')
      const githubRequests = fake.calls.length

      const parsed = await call(`/${id}/parse`, 'POST')

      assert.equal(parsed.status, 200)
      assert.equal(parsed.headers.get('cache-control'), 'no-store')
      assert.deepEqual(Object.keys(parsed.body), [
        'success',
        'repositoryId',
        'status',
        'summary',
        'files',
      ])
      assert.equal(parsed.body.success, true)
      assert.equal(parsed.body.repositoryId, id)
      assert.equal(parsed.body.status, 'partial')
      assert.deepEqual(
        parsed.body.files.map((f) => [f.path, f.parseStatus, f.skipReason ?? null]),
        [
          ['package.json', 'skipped', 'unsupported_type'],
          ['index.js', 'parsed', null],
          ['broken.ts', 'parse_error', null],
          ['config.js', 'skipped', 'sensitive'],
        ],
      )
      assert.equal(parsed.body.summary.importCount, 1)
      assert.equal(parsed.body.summary.exportCount, 1)
      assert.equal(parsed.body.summary.callSiteCount, 1)

      const stored = await call(`/${id}/analysis`)

      assert.equal(stored.status, 200)
      assert.equal(stored.headers.get('cache-control'), 'no-store')
      assert.deepEqual(stored.body, parsed.body)
      assert.equal(fake.calls.length, githubRequests, 'parsing must not call GitHub')
    })
  })

  test('never returns or logs source code, secrets or the token', async (t) => {
    const logs = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
      t.mock.method(console, method, () => {}),
    )

    await withApi(async ({ call, connect, bodies }) => {
      const id = await connect()
      await call(`/${id}/fetch-files`, 'POST')
      await call(`/${id}/parse`, 'POST')
      await call(`/${id}/analysis`)

      const output = [
        ...bodies,
        ...logs.flatMap((log) => log.mock.calls.map((c) => String(c.arguments))),
      ].join('\n')

      for (const hidden of [MARKER, FAKE_SECRET, FAKE_TOKEN, ...entries.map((e) => e.content)]) {
        assert.ok(!output.includes(hidden), 'private data leaked')
      }
    })
  })

  test('explains the order of steps', async () => {
    await withApi(async ({ call, connect }) => {
      const id = await connect()
      const early = await call(`/${id}/parse`, 'POST')

      assert.equal(early.status, 409)
      assert.deepEqual(Object.keys(early.body), ['success', 'message'])

      await call(`/${id}/fetch-files`, 'POST')
      const none = await call(`/${id}/analysis`)

      assert.equal(none.status, 404)
      assert.match(none.body.message, /Parse the source files first/)
    })
  })

  test('discards the analysis after another file retrieval', async () => {
    await withApi(async ({ call, connect }) => {
      const id = await connect()
      await call(`/${id}/fetch-files`, 'POST')
      await call(`/${id}/parse`, 'POST')
      await call(`/${id}/fetch-files`, 'POST')

      assert.equal((await call(`/${id}/analysis`)).status, 404)
      assert.equal((await call(`/${id}/parse`, 'POST')).status, 200)
      assert.equal((await call(`/${id}/analysis`)).status, 200)
    })
  })

  test('ignores content and paths sent by the caller', async () => {
    await withApi(async ({ call, connect }) => {
      const id = await connect()
      await call(`/${id}/fetch-files`, 'POST')
      const result = await call(`/${id}/parse`, 'POST', {
        path: '../../server/.env',
        files: [{ path: 'evil.js', content: 'evil()' }],
      })

      assert.deepEqual(result.body.files.map((f) => f.path).sort(), Object.keys(contents).sort())
    })
  })

  test('serves both new routes from the application', async () => {
    await withServer(app, async (baseUrl) => {
      for (const [path, method] of [
        ['parse', 'POST'],
        ['analysis', 'GET'],
      ]) {
        const response = await fetch(`${baseUrl}/api/repositories/unknown/${path}`, { method })

        assert.equal(response.status, 404)
        assert.match((await response.json()).message, /not found or expired/)
      }
    })
  })
})