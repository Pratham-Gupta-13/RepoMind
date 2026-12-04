import { Router } from 'express'

const router = Router()

router.get('/', (req, res) => {
  // A health check must reflect the server's state now, so it is never cached.
  res.set('Cache-Control', 'no-store')
  res.json({
    success: true,
    service: 'RepoMind API',
    status: 'ok',
    timestamp: new Date().toISOString(),
  })
})

export default router