import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { describe, test } from 'node:test'
import { createRepositoryRouter } from '../routes/repository.routes.js'
import { AppError } from '../utils/app-error.js'

const inertRepositoryService = { connect: async () => ({}), getById: async () => ({}) }
const inertContentService = { fetchFiles: async () => ({}), listFiles: async () => ({}) }
const inertParserService = { parseRepository: async () => ({}), getAnalysis: async () => ({}) }
const inertGraphService = { buildGraph: async () => ({}), getGraph: async () => ({}) }
const inertKnowledgeService = { buildIndex: async () => ({}), getStatus: async () => ({}), ask: async () => ({}) }
const inertImpactService = { analyze: async () => ({}) }
const inertRecommendationService = { recommend: async () => ({}) }

async function withServer(router, callback) {
  const app = express()
  app.use(express.json())
  app.use('/api/repositories', router)
  const server = createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await callback(`http://127.0.0.1:${server.address().port}`)
  } finally {
    server.close()
    await once(server, 'close')
  }
}

const services = (scenarioService) => createRepositoryRouter(
  inertRepositoryService,
  inertContentService,
  inertParserService,
  inertGraphService,
  inertKnowledgeService,
  inertImpactService,
  inertRecommendationService,
  scenarioService,
)

describe('POST /api/repositories/:id/test-scenarios', () => {
  test('returns the evidence-linked scenario response and disables caching', async () => {
    const expected = {
      repositoryId: 'repo-123',
      scenarioStatus: 'partial',
      comparison: { status: 'ahead' },
      recommendationSummary: { recommendedTestCount: 1 },
      summary: { scenarioCount: 1, evidenceChunkCount: 2, omittedEvidenceChunkCount: 0 },
      scenarios: [{ id: 'scenario-1', title: 'Example', evidence: [{ filePath: 'src/a.js', startLine: 1, endLine: 5 }] }],
      notes: [],
      limitations: ['Evidence is partial.'],
      testsWereExecuted: false,
    }
    let received
    const scenarioService = {
      async generate(repositoryId, body, options) {
        received = { repositoryId, body, options }
        return expected
      },
    }

    await withServer(services(scenarioService), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/repositories/repo-123/test-scenarios`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base: 'v1.0.0', maxDepth: 10 }),
      })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await response.json(), { success: true, ...expected })
    })

    assert.equal(received.repositoryId, 'repo-123')
    assert.deepEqual(received.body, { base: 'v1.0.0', maxDepth: 10 })
    assert.ok(received.options.signal instanceof AbortSignal)
  })

  test('preserves AppError status and Retry-After while keeping response non-cacheable', async () => {
    const scenarioService = {
      async generate() {
        throw new AppError(503, 'Local model busy.', { retryAfterSeconds: 10 })
      },
    }

    await withServer(services(scenarioService), async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/repositories/repo-123/test-scenarios`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base: 'v1.0.0' }),
      })
      const body = await response.json()
      assert.equal(response.status, 503)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('retry-after'), '10')
      assert.equal(body.message, 'Local model busy.')
    })
  })
})