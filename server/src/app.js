import express from 'express'
import healthRoutes from './routes/health.routes.js'
import repositoryRoutes from './routes/repository.routes.js'

const app = express()

app.disable('x-powered-by')
app.use(express.json())

// Feature routers are mounted here, one per module.
app.use('/api/health', healthRoutes)
app.use('/api/repositories', repositoryRoutes)

// Not found: reached only when no route above handled the request.
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  })
})

// Errors (for example, malformed JSON) are returned as JSON, not an HTML page.
app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error)
  }

  const status = error.status ?? 500

  if (status >= 500) {
    console.error(error)
  }

  res.status(status).json({
    success: false,
    message: status >= 500 ? 'Internal server error' : error.message,
  })
})

export default app