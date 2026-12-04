// End-to-end API tests with a fake GitHub. No real token or network request is used.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import express from 'express'
import app from '../src/app.js'
import { createRepositoryRouter } from '../src/routes/repository.routes.js'
import { computeGitBlobHash, createFileContentService } from '../src/services/file-content.service.js'
import { createGitHubClient } from '../src/services/github-api.service.js'
import { createRepositoryStore } from '../src/services/repository-store.js'
import { createRepositoryService } from '../src/services/repository.service.js'

const FAKE_TOKEN = 'test-token-not-real'
const SOURCE_MARKER = 'UNIQUE_SOURCE_MARKER'
const FAKE_SECRET = 'ghp_' + 'q'.repeat(36)

const contents = {
  'index.js': `export const value = '${SOURCE_MARKER}'\n`,
  'config.js': `export const token = '${FAKE_SECRET}'\n`,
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

const reply = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers })

function fakeFetch({ blobResponse } = {}) {
  const calls = []

  return {
    calls,
    async fetchImpl(url, options) {
      calls.push({ url, options })

      if (url.includes('/git/blobs/')) {
        const entry = entries.find((item) => url.endsWith(item.sha))

        return (
          blobResponse?.() ??
          reply({ sha: entry.sha, size: entry.size, encoding: 'base64', content: entry.content })
        )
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

async function withApi({ token, ...fakeOptions } = {}, run) {
  const fake = fakeFetch(fakeOptions)
  const github = createGitHubClient({ token, fetchImpl: fake.fetchImpl })
  const store = createRepositoryStore()
  const application = express()
  application.use(express.json())
  application.use(
    '/api/repositories',
    createRepositoryRouter(
      createRepositoryService({ github, store }),
      createFileContentService({ github, store }),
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

      return { status: response.status, body: JSON.parse(text) }
    }
    const connect = async () =>
      (
        await call('/connect', 'POST', {
          repositoryUrl: 'https://github.com/octocat/demo',
        })
      ).body.repository.id

    await run({ call, connect, fake, github, bodies })
  })
}

describe('file content API', () => {
  test('fetches files and never returns contents or secrets', async () => {
    await withApi({}, async ({ call, connect, bodies }) => {
      const id = await connect()
      const before = await call(`/${id}/files`)

      assert.equal(before.body.status, 'not_started')
      assert.equal(before.body.summary, null)

      const fetched = await call(`/${id}/fetch-files`, 'POST')

      assert.equal(fetched.status, 200)
      assert.deepEqual(Object.keys(fetched.body), ['success', 'repositoryId', 'status', 'summary'])
      assert.equal(fetched.body.status, 'complete')
      assert.equal(fetched.body.summary.retrievedFileCount, 1)
      assert.equal(fetched.body.summary.skippedSensitiveCount, 1)

      const listed = await call(`/${id}/files`)

      assert.deepEqual(
        listed.body.files.map((f) => [f.path, f.retrievalStatus]),
        [['index.js', 'retrieved'], ['config.js', 'sensitive']],
      )
      await call(`/${id}`)

      const everything = bodies.join('\n')
      for (const hidden of [SOURCE_MARKER, FAKE_SECRET, ...entries.map((e) => e.content)]) {
        assert.ok(!everything.includes(hidden), 'content leaked into a response')
      }
    })
  })

  test('ignores paths, SHAs and URLs sent by the caller', async () => {
    await withApi({}, async ({ call, connect, fake }) => {
      const id = await connect()
      await call(`/${id}/fetch-files`, 'POST', {
        sha: 'f'.repeat(40),
        path: 'other.js',
        url: 'https://evil.example',
      })

      assert.deepEqual(
        fake.calls.slice(3).map((c) => c.url),
        entries.map((e) => `https://api.github.com/repos/octocat/demo/git/blobs/${e.sha}`),
      )
    })
  })

  test('sends no Authorization header without a token', async () => {
    await withApi({}, async ({ call, connect, fake, github }) => {
      await call(`/${await connect()}/fetch-files`, 'POST')

      assert.equal(github.isAuthenticated, false)
      assert.ok(fake.calls.every((c) => c.options.headers.Authorization === undefined))
    })
  })

  test('sends the token only to GitHub', async () => {
    await withApi({ token: `  ${FAKE_TOKEN}\n` }, async ({ call, connect, fake, github, bodies }) => {
      await call(`/${await connect()}/fetch-files`, 'POST')

      assert.equal(github.isAuthenticated, true)
      for (const { url, options } of fake.calls) {
        assert.ok(url.startsWith('https://api.github.com/'))
        assert.equal(options.headers.Authorization, `Bearer ${FAKE_TOKEN}`)
        assert.equal(options.redirect, 'manual')
      }
      assert.ok(!bodies.join('').includes(FAKE_TOKEN))
      assert.ok(!JSON.stringify(github).includes(FAKE_TOKEN))
    })
  })

  test('ignores a malformed token without printing it', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {})
    const client = createGitHubClient({ token: 'bad token value' })

    assert.equal(client.isAuthenticated, false)
    assert.equal(warn.mock.callCount(), 1)
    assert.ok(!String(warn.mock.calls[0].arguments).includes('bad token value'))
  })

  test('explains a rejected token', async () => {
    const blobResponse = () => reply({ message: 'Bad credentials' }, 401)

    await withApi({ token: FAKE_TOKEN, blobResponse }, async ({ call, connect, bodies }) => {
      const result = await call(`/${await connect()}/fetch-files`, 'POST')

      assert.equal(result.status, 502)
      assert.match(result.body.message, /GITHUB_TOKEN/)
      assert.ok(!bodies.join('').includes(FAKE_TOKEN))
    })
  })

  test('reads rate-limit headers and stops before using the buffer', async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 600)
    const entry = entries[0]
    const blobResponse = () =>
      reply(
        { sha: entry.sha, size: entry.size, encoding: 'base64', content: entry.content },
        200,
        { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset': reset },
      )

    await withApi({ blobResponse }, async ({ call, connect, github }) => {
      const result = await call(`/${await connect()}/fetch-files`, 'POST')

      assert.equal(result.status, 200)
      assert.equal(result.body.status, 'partial')
      assert.equal(result.body.stopReason, 'rate_limit')
      assert.equal(result.body.summary.retrievedFileCount, 1)
      assert.equal(result.body.summary.skippedRateLimitCount, 1)
      assert.equal(github.getRateLimit().remaining, 5)
    })
  })

  test('does not repeat a request after a secondary rate limit', async () => {
    const blobResponse = () => reply({}, 429, { 'retry-after': '90' })

    await withApi({ blobResponse }, async ({ call, connect, fake }) => {
      const id = await connect()
      const first = await call(`/${id}/fetch-files`, 'POST')
      const second = await call(`/${id}/fetch-files`, 'POST')

      assert.equal(first.body.stopReason, 'rate_limit')
      assert.equal(second.body.stopReason, 'rate_limit')
      assert.equal(fake.calls.length, 4)
    })
  })

  for (const [name, response, status] of [
    ['a missing blob', () => reply({}, 404), 404],
    ['a malformed blob', () => reply({ sha: 'x' }), 502],
    ['a GitHub server error', () => reply({}, 500), 502],
  ]) {
    test(`returns ${status} for ${name}`, async () => {
      await withApi({ blobResponse: response }, async ({ call, connect }) => {
        const result = await call(`/${await connect()}/fetch-files`, 'POST')

        assert.equal(result.status, status)
        assert.deepEqual(Object.keys(result.body), ['success', 'message'])
      })
    })
  }

  test('serves both new routes from the application', async () => {
    await withServer(app, async (baseUrl) => {
      for (const [path, method] of [['fetch-files', 'POST'], ['files', 'GET']]) {
        const response = await fetch(`${baseUrl}/api/repositories/unknown/${path}`, { method })

        assert.equal(response.status, 404)
        assert.match((await response.json()).message, /not found or expired/)
      }
    })
  })
})