
import { Router } from 'express'
import { changeImpactService } from '../services/change-impact.service.js'
import { testRecommendationService } from '../services/test-recommendation.service.js'
import { testScenarioService } from '../services/test-scenario.service.js'
import { codeParserService } from '../services/code-parser.service.js'
import { dependencyGraphService } from '../services/dependency-graph.service.js'
import { fileContentService } from '../services/file-content.service.js'
import { ragService } from '../services/rag.service.js'
import { repositoryService } from '../services/repository.service.js'
import { AppError } from '../utils/app-error.js'

function sendSnapshot(res, status, { repository, scan }) {
  res.set('Cache-Control', 'no-store')
  res.status(status).json({ success: true, repository, scan })
}

export function createRepositoryRouter(
  service = repositoryService,
  contentService = fileContentService,
  parserService = codeParserService,
  graphService = dependencyGraphService,
  knowledgeService = ragService,
  impactService = changeImpactService,
  recommendationService = testRecommendationService,
  scenarioService = testScenarioService,
) {
  const router = Router()

  // Set before the handler runs, so that error responses are not cached either.
  const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  }

  // Express 5 forwards errors thrown by async handlers to the error middleware.
  router.post('/connect', async (req, res) => {
    const snapshot = await service.connect(req.body?.repositoryUrl)

    sendSnapshot(res, 201, snapshot)
  })

  router.get('/:id', async (req, res) => {
    const snapshot = await service.getById(req.params.id)

    sendSnapshot(res, 200, snapshot)
  })

  // The request body is ignored: what gets fetched comes only from the stored snapshot.
  router.post('/:id/fetch-files', async (req, res) => {
    const result = await contentService.fetchFiles(req.params.id)

    res.set('Cache-Control', 'no-store')
    res.json({ success: true, ...result })
  })

  // Lists files and retrieval status. File contents are never included.
  router.get('/:id/files', async (req, res) => {
    const result = await contentService.listFiles(req.params.id)

    res.set('Cache-Control', 'no-store')
    res.json({ success: true, ...result })
  })

  // Parses the stored source files. The request body is ignored.
  router.post('/:id/parse', async (req, res) => {
    const result = await parserService.parseRepository(req.params.id)

    res.set('Cache-Control', 'no-store')
    res.json({ success: true, ...result })
  })

  router.get('/:id/analysis', async (req, res) => {
    const result = await parserService.getAnalysis(req.params.id)

    res.set('Cache-Control', 'no-store')
    res.json({ success: true, ...result })
  })

  // Builds the graph from the stored analysis. The request body is ignored.
  router.post('/:id/dependency-graph/build', async (req, res) => {
    const result = await graphService.buildGraph(req.params.id)

    res.set('Cache-Control', 'no-store')
    res.json({ success: true, ...result })
  })

  router.get('/:id/dependency-graph', async (req, res) => {
    const result = await graphService.getGraph(req.params.id)

    res.set('Cache-Control', 'no-store')
    res.json({ success: true, ...result })
  })

  // Builds the knowledge index. The request body is ignored.
  router.post('/:id/knowledge-base/index', noStore, async (req, res) => {
    const result = await knowledgeService.buildIndex(req.params.id)

    res.json({ success: true, ...result })
  })

  router.get('/:id/knowledge-base/status', noStore, async (req, res) => {
    const result = await knowledgeService.getStatus(req.params.id)

    res.json({ success: true, ...result })
  })

  router.post('/:id/ask', noStore, async (req, res) => {
    // Stop the model requests if the client goes away before the answer is sent.
    const controller = new AbortController()

    res.on('close', () => {
      if (!res.writableFinished) controller.abort()
    })

    const result = await knowledgeService.ask(req.params.id, req.body, {
      signal: controller.signal,
    })

    res.json({ success: true, ...result })
  })

  // Compares a Git reference with the connected commit. Nothing is stored.
  router.post('/:id/impact-analysis', noStore, async (req, res) => {
    const result = await impactService.analyze(req.params.id, req.body)

    res.json({ success: true, ...result })
  })

  // Reuses the same validated comparison and graph revision as Module 7.
  // Repository tests and scripts are not run.
  router.post('/:id/test-recommendations', noStore, async (req, res) => {
    const result = await recommendationService.recommend(req.params.id, req.body)

    res.json({ success: true, ...result })
  })

  // AI-assisted candidate scenarios use the same validated comparison and graph revision.
  // Repository code is sent only to the configured local Ollama instance; no tests are run.
  router.post('/:id/test-scenarios', noStore, async (req, res) => {
    const controller = new AbortController()

    res.on('close', () => {
      if (!res.writableFinished) controller.abort()
    })

    const result = await scenarioService.generate(req.params.id, req.body, {
      signal: controller.signal,
    })

    res.json({ success: true, ...result })
  })

  // Expected errors keep their message, including 5xx ones such as GitHub timeouts.
  // Anything else goes to the application's error handler, which hides the details.
  router.use((error, req, res, next) => {
    if (!(error instanceof AppError) || res.headersSent) {
      return next(error)
    }

    if (error.retryAfterSeconds) {
      res.set('Retry-After', String(error.retryAfterSeconds))
    }

    res.status(error.status).json({ success: false, message: error.message })
  })

  return router
}

export default createRepositoryRouter()
