import 'dotenv/config'
import app from './app.js'

const DEFAULT_PORT = 5000
const DEFAULT_HOST = '127.0.0.1'

function resolvePort(value) {
  if (value === undefined || value === '') {
    return DEFAULT_PORT
  }

  const port = Number(value)

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${value}". Use a whole number from 1 to 65535.`)
  }

  return port
}

function exitWithStartupError(error) {
  const reason =
    error.code === 'EADDRINUSE'
      ? `Port ${error.port ?? process.env.PORT ?? DEFAULT_PORT} is already in use. Stop the other process or change PORT.`
      : error.code === 'EACCES'
        ? 'Permission denied while opening the API listener.'
        : `Server startup failed${error.code ? ` (${error.code})` : ''}.`

  console.error(`Failed to start RepoMind API: ${reason}`)
  process.exitCode = 1
}

export function startServer({ port = process.env.PORT, host = process.env.HOST } = {}) {
  let resolvedPort
  try {
    resolvedPort = resolvePort(port)
  } catch (error) {
    exitWithStartupError(error)
    return null
  }
  const resolvedHost = typeof host === 'string' && host.trim() ? host.trim() : DEFAULT_HOST
  const server = app.listen(resolvedPort, resolvedHost)
  server.on('error', exitWithStartupError)
  server.on('listening', () => {
    console.log(`RepoMind API listening on http://${resolvedHost}:${resolvedPort}`)
  })
  return server
}

try {
  startServer()
} catch (error) {
  exitWithStartupError(error)
}
