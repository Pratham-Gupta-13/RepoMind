import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { describe, test } from 'node:test'
import { createRepositoryRouter } from '../routes/repository.routes.js'
import { AppError } from '../utils/app-error.js'

const inertRepositoryService = {
  connect: async () => ({}),
  getById: async () => ({}),
}
const inertContentService = { fetchFiles: async () => ({}), listFiles: async () => ({}) }
const inertParserService = { parseRepository: async () => ({}), getAnalysis: async () => ({}) }
const inertGraphService = { buildGraph: async () => ({}), getGraph: async () => ({}) }
const inertKnowledgeService = {
  buildIndex: async () => ({}),
  getStatus: async () => ({}),
  ask: async () => ({}),
}
const inertImpactService = { analyze: async () => ({}) }

async function withServer(router, callback) {
  const app = express()
  app.use(express.json())
  app.use('/api/repositories', router)
  const server = createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')

  try {
    const { port } = server.address()
    await callback(`http://127.0.0.1:${port}`)
  } finally {
    server.close()
    await once(server, 'close')
  }
}

describe('POST /api/repositories/:id/test-recommendations', () => {
  test('returns the recommendation result and disables caching', async () => {
    let received = null
    const expected = {
      repositoryId: 'repo-123',
      recommendationStatus: 'complete',
      comparison: { status: 'ahead' },
      summary: { identifiedTestFileCount: 1, recommendedTestCount: 1 },
      graphCoverage: {},
      testCoverage: {},
      changedTestFiles: [],
      recommendedTests: [{ path: 'tests/auth.test.js', relationship: 'direct' }],
      uncoveredChangedFiles: [],
      reasonCodes: [],
      limitations: [],
      notices: [],
    }
    const recommendationService = {
      async recommend(repositoryId, body) {
        received = { repositoryId, body }
        return expected
      },
    }
    const router = createRepositoryRouter(
      inertRepositoryService,
      inertContentService,
      inertParserService,
      inertGraphService,
      inertKnowledgeService,
      inertImpactService,
      recommendationService,
    )

    await withServer(router, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/repositories/repo-123/test-recommendations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base: 'v1.0.0', maxDepth: 10 }),
      })
      const data = await response.json()

      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.deepEqual(data, { success: true, ...expected })
    })

    assert.deepEqual(received, {
      repositoryId: 'repo-123',
      body: { base: 'v1.0.0', maxDepth: 10 },
    })
  })

  test('keeps existing AppError handling and Retry-After headers', async () => {
    const recommendationService = {
      async recommend() {
        throw new AppError(429, 'GitHub rate limit reached.', { retryAfterSeconds: 90 })
      },
    }
    const router = createRepositoryRouter(
      inertRepositoryService,
      inertContentService,
      inertParserService,
      inertGraphService,
      inertKnowledgeService,
      inertImpactService,
      recommendationService,
    )

    await withServer(router, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/repositories/repo-123/test-recommendations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base: 'v1.0.0' }),
      })
      const data = await response.json()

      assert.equal(response.status, 429)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('retry-after'), '90')
      assert.equal(data.message, 'GitHub rate limit reached.')
    })
  })
})
