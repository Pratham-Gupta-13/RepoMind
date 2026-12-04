// API tests with a fake GitHub. They make no requests to the real GitHub API.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import express from 'express'
import app from '../src/app.js'
import { createRepositoryRouter } from '../src/routes/repository.routes.js'
import { createGitHubClient } from '../src/services/github-api.service.js'
import { createRepositoryStore } from '../src/services/repository-store.js'
import { createRepositoryService } from '../src/services/repository.service.js'

const COMMIT_SHA = 'a'.repeat(40)
const URL_BODY = { repositoryUrl: 'https://github.com/octocat/demo' }

const repositoryData = {
  full_name: 'octocat/demo',
  name: 'demo',
  owner: { login: 'octocat' },
  html_url: 'https://github.com/octocat/demo',
  description: 'Test data',
  default_branch: 'release/v1',
  private: false,
  stargazers_count: 3,
  language: 'JavaScript',
  updated_at: '2026-01-01T00:00:00Z',
  size: 12,
}

const treeData = {
  sha: 'b'.repeat(40),
  truncated: false,
  tree: [{ path: 'index.js', type: 'blob', mode: '100644', sha: 'c'.repeat(40), size: 5 }],
}

const reply = (body, status = 200, headers = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })

/** A fetch replacement that answers the three GitHub endpoints. */
function fakeGitHub(overrides = {}) {
  const calls = []
  const responses = {
    repository: () => reply(repositoryData),
    branch: () => reply({ commit: { sha: COMMIT_SHA } }),
    tree: () => reply(treeData),
    ...overrides,
  }

  async function fetchImpl(url, options) {
    calls.push({ url, options })

    if (url.includes('/git/trees/')) return responses.tree(options)
    if (url.includes('/branches/')) return responses.branch(options)
    return responses.repository(options)
  }

  return { calls, fetchImpl }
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

async function withApi({ github = fakeGitHub(), store, timeoutMs } = {}, run) {
  const service = createRepositoryService({
    github: createGitHubClient({ fetchImpl: github.fetchImpl, timeoutMs }),
    store: store ?? createRepositoryStore(),
  })
  const application = express()
  application.use(express.json())
  application.use('/api/repositories', createRepositoryRouter(service))

  await withServer(application, async (baseUrl) => {
    const call = async (path, options) => {
      const response = await fetch(`${baseUrl}/api/repositories${path}`, options)
      return { status: response.status, headers: response.headers, body: await response.json() }
    }
    const connect = (body = URL_BODY) =>
      call('/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

    await run({ call, connect, github })
  })
}

describe('POST /api/repositories/connect', () => {
  test('returns 201 with the repository and scan, then serves it by ID', async () => {
    await withApi({}, async ({ call, connect, github }) => {
      const created = await connect()

      assert.equal(created.status, 201)
      assert.equal(created.body.success, true)
      assert.deepEqual(Object.keys(created.body), ['success', 'repository', 'scan'])
      assert.equal(created.body.repository.fullName, 'octocat/demo')
      assert.equal(created.body.repository.latestCommitSha, COMMIT_SHA)
      assert.equal(created.body.scan.totalTreeEntries, 1)
      assert.equal(created.body.scan.includedFileCount, 1)

      assert.deepEqual(
        github.calls.map((c) => c.url),
        [
          'https://api.github.com/repos/octocat/demo',
          'https://api.github.com/repos/octocat/demo/branches/release%2Fv1',
          `https://api.github.com/repos/octocat/demo/git/trees/${COMMIT_SHA}?recursive=1`,
        ],
      )
      assert.equal(github.calls[0].options.headers['X-GitHub-Api-Version'], '2026-03-10')
      assert.equal(github.calls[0].options.headers['User-Agent'], 'RepoMind')
      assert.equal(github.calls[0].options.headers.Authorization, undefined)

      const fetched = await call(`/${created.body.repository.id}`)

      assert.equal(fetched.status, 200)
      assert.deepEqual(fetched.body, created.body)
    })
  })

  test('returns 400 for an invalid URL without calling GitHub', async () => {
    await withApi({}, async ({ connect, github }) => {
      for (const body of [{}, { repositoryUrl: 'https://example.com/a/b' }]) {
        const result = await connect(body)

        assert.equal(result.status, 400)
        assert.equal(result.body.success, false)
      }

      assert.equal(github.calls.length, 0)
    })
  })

  test('returns 201 with no files for a repository without supported files', async () => {
    const tree = [{ path: 'main.py', type: 'blob', mode: '100644', sha: 'd', size: 5 }]
    const github = fakeGitHub({ tree: () => reply({ ...treeData, tree }) })

    await withApi({ github }, async ({ connect }) => {
      const result = await connect()

      assert.equal(result.status, 201)
      assert.deepEqual(result.body.scan.files, [])
      assert.equal(result.body.scan.skippedUnsupportedCount, 1)
    })
  })

  const manyEntries = Array.from({ length: 20_001 }, (_, i) => ({
    path: `f${i}.js`, type: 'blob', mode: '100644', sha: 'd', size: 1,
  }))

  const failures = [
    ['a missing repository', { repository: () => reply({}, 404) }, 404, /not found/i],
    ['a private repository', { repository: () => reply({ ...repositoryData, private: true }) }, 404, /not publicly accessible/],
    ['a moved repository', { repository: () => reply('', 301, { location: 'https://evil.example' }) }, 404, /moved/],
    ['restricted access', { repository: () => reply({ message: 'Blocked' }, 403) }, 403, /restricted/],
    ['a 429 response', { repository: () => reply({}, 429) }, 429, /rate limit/i],
    ['a secondary rate limit', { tree: () => reply({ message: 'You have exceeded a secondary rate limit' }, 403) }, 429, /rate limit/i],
    ['a GitHub server error', { branch: () => reply('Oops', 503) }, 502, /having problems/],
    ['invalid JSON', { repository: () => reply('<html>') }, 502, /invalid response/],
    ['unexpected JSON', { repository: () => reply('null') }, 502, /invalid response/],
    ['a missing commit SHA', { branch: () => reply({}) }, 502, /invalid response/],
    ['a malformed tree', { tree: () => reply({ ...treeData, tree: [{}] }) }, 502, /invalid response/],
    ['a network failure', { repository: () => Promise.reject(new TypeError('fetch failed')) }, 502, /Could not reach GitHub/],
    ['a repository without commits', { branch: () => reply({}, 404) }, 422, /no commits/],
    ['an empty Git repository', { tree: () => reply({}, 409) }, 422, /no commits/],
    ['a truncated tree', { tree: () => reply({ ...treeData, truncated: true }) }, 422, /too large.*Partial inspection is not supported/],
    ['more than 20,000 entries', { tree: () => reply({ ...treeData, tree: manyEntries }) }, 422, /20,000/],
  ]

  for (const [name, overrides, status, message] of failures) {
    test(`returns ${status} for ${name}`, async () => {
      await withApi({ github: fakeGitHub(overrides) }, async ({ connect }) => {
        const result = await connect()

        assert.equal(result.status, status)
        assert.equal(result.body.success, false)
        assert.match(result.body.message, message)
        assert.equal(result.body.stack, undefined)
      })
    })
  }

  test('reports the wait time when the primary rate limit is used up', async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 600)
    const github = fakeGitHub({
      repository: () =>
        reply({}, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }),
    })

    await withApi({ github }, async ({ connect }) => {
      const result = await connect()

      assert.equal(result.status, 429)
      assert.match(result.body.message, /about 10 minutes/)
      assert.ok(Number(result.headers.get('retry-after')) > 590)
    })
  })

  test('returns 504 when GitHub does not answer in time', async () => {
    const hang = ({ signal }) =>
      new Promise((_, reject) => {
        // Keeps the event loop alive while waiting for the timeout signal.
        const timer = setTimeout(() => {}, 5_000)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(signal.reason)
        })
      })

    await withApi(
      { github: fakeGitHub({ repository: hang }), timeoutMs: 50 },
      async ({ connect }) => {
        const result = await connect()

        assert.equal(result.status, 504)
        assert.match(result.body.message, /timed out/)
      },
    )
  })
})

describe('GET /api/repositories/:id', () => {
  test('returns 404 for an unknown ID', async () => {
    await withApi({}, async ({ call }) => {
      const result = await call('/00000000-0000-0000-0000-000000000000')

      assert.equal(result.status, 404)
      assert.match(result.body.message, /not found or expired/)
    })
  })

  test('returns 404 for an expired ID', async () => {
    let time = 0
    const store = createRepositoryStore({ now: () => time })

    await withApi({ store }, async ({ call, connect }) => {
      const { body } = await connect()
      time = 30 * 60 * 1000

      assert.equal((await call(`/${body.repository.id}`)).status, 404)
    })
  })
})

describe('application', () => {
  test('mounts the repository router and keeps the health endpoint', async () => {
    await withServer(app, async (baseUrl) => {
      const health = await fetch(`${baseUrl}/api/health`)
      assert.equal(health.status, 200)
      assert.equal((await health.json()).status, 'ok')

      const unknown = await fetch(`${baseUrl}/api/repositories/unknown`)
      assert.equal(unknown.status, 404)
      assert.match((await unknown.json()).message, /not found or expired/)

      const route = await fetch(`${baseUrl}/api/nope`)
      assert.equal(route.status, 404)
      assert.match((await route.json()).message, /Route not found/)
    })
  })
})