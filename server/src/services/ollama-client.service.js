import { AppError } from '../utils/app-error.js'

export const DEFAULT_BASE_URL = 'http://127.0.0.1:11434'
export const DEFAULT_EMBED_MODEL = 'embeddinggemma'
export const DEFAULT_CHAT_MODEL = 'qwen2.5-coder:7b'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
// [host/][namespace/]name[:tag]
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,150}(:[A-Za-z0-9._-]{1,80})?$/
const CLOUD_MODEL_PATTERN = /[:-]cloud$/i
const CONTEXT_ERROR_PATTERN = /context (length|window|size)|too long|too large|exceed/i

const MAX_ERROR_BYTES = 16 * 1024
const MAX_LIST_BYTES = 4 * 1024 * 1024
const MAX_EMBED_BYTES = 16 * 1024 * 1024
const MAX_CHAT_BYTES = 2 * 1024 * 1024

// name: [default, minimum, maximum]. Node and browsers stop waiting for a response
// after about 300 seconds, so one request must finish within that.
const NUMBER_SETTINGS = {
  OLLAMA_NUM_CTX: [8192, 4096, 32768],
  OLLAMA_CHAT_TIMEOUT_SECONDS: [180, 10, 230],
  RAG_INDEX_TIMEOUT_SECONDS: [240, 30, 270],
  RAG_DEFAULT_TOP_K: [5, 1, 20],
  RAG_MAX_CONTEXT_BYTES: [12000, 2000, 48000],
}

const configError = (message) => new AppError(503, `Invalid configuration: ${message}`)

function readNumber(env, name) {
  const [fallback, minimum, maximum] = NUMBER_SETTINGS[name]
  const text = env[name]?.trim()

  if (!text) return fallback

  const value = Number(text)

  if (!/^\d+$/.test(text) || value < minimum || value > maximum) {
    throw configError(`${name} must be a whole number from ${minimum} to ${maximum}.`)
  }

  return value
}

/**
 * Accepts only a plain http(s) address of this computer, so that repository text
 * cannot be sent anywhere else. Returns the origin to use.
 */
export function parseBaseUrl(value) {
  const invalid = () =>
    configError(`OLLAMA_BASE_URL must be an address on this computer, such as ${DEFAULT_BASE_URL}.`)
  let url

  try {
    url = new URL(value)
  } catch {
    throw invalid()
  }

  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !LOOPBACK_HOSTS.has(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw invalid()
  }

  // Use the address itself, so that name resolution cannot redirect the request.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'

  return url.origin
}

function readModel(env, name, fallback) {
  const model = env[name]?.trim() || fallback

  if (!MODEL_NAME_PATTERN.test(model)) throw configError(`${name} is not a valid model name.`)

  if (CLOUD_MODEL_PATTERN.test(model)) {
    throw configError(`${name} names a cloud model. RepoMind uses local models only.`)
  }

  return model
}

/** Reads the settings when they are needed, so that .env is already loaded. */
export function readRagConfig(env = process.env) {
  return {
    baseUrl: parseBaseUrl(env.OLLAMA_BASE_URL?.trim() || DEFAULT_BASE_URL),
    embedModel: readModel(env, 'OLLAMA_EMBED_MODEL', DEFAULT_EMBED_MODEL),
    chatModel: readModel(env, 'OLLAMA_CHAT_MODEL', DEFAULT_CHAT_MODEL),
    numCtx: readNumber(env, 'OLLAMA_NUM_CTX'),
    chatTimeoutMs: readNumber(env, 'OLLAMA_CHAT_TIMEOUT_SECONDS') * 1000,
    indexTimeoutMs: readNumber(env, 'RAG_INDEX_TIMEOUT_SECONDS') * 1000,
    defaultTopK: readNumber(env, 'RAG_DEFAULT_TOP_K'),
    maxContextBytes: readNumber(env, 'RAG_MAX_CONTEXT_BYTES'),
  }
}

/** "Name" and "name:latest" are the same model. */
function canonicalName(name) {
  const lower = String(name).toLowerCase()

  return lower.slice(lower.lastIndexOf('/') + 1).includes(':') ? lower : `${lower}:latest`
}

async function readLimited(response, maxBytes) {
  const chunks = []
  let size = 0

  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > maxBytes) throw new AppError(503, 'Ollama returned a response that is too large.')
    chunks.push(chunk)
  }

  return Buffer.concat(chunks).toString('utf8')
}

export function createOllamaClient({ fetchImpl = fetch } = {}) {
  /**
   * Sends one request and returns the parsed JSON body. "signal" lets the caller
   * cancel it. Every error thrown is an AppError without any request content.
   */
  async function request(config, path, { body, timeoutMs, maxBytes, signal }) {
    const timeout = AbortSignal.timeout(timeoutMs)
    let response
    let text

    try {
      response = await fetchImpl(`${config.baseUrl}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body && JSON.stringify(body),
        // A redirect could lead away from this computer.
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      text = await readLimited(response, response.ok ? maxBytes : MAX_ERROR_BYTES)
    } catch (error) {
      if (error instanceof AppError) throw error
      if (signal?.aborted) throw new AppError(503, 'The request was cancelled.')

      if (timeout.aborted) {
        const failure = new AppError(503, 'Ollama did not answer in time. Try again.')
        failure.isTimeout = true
        throw failure
      }

      throw new AppError(503, 'Could not reach Ollama. Make sure it is running on this computer.')
    }

    if (!response.ok) {
      // Ollama's own message is only inspected, never passed on: it may quote input.
      if (response.status === 400 && CONTEXT_ERROR_PATTERN.test(text)) {
        const failure = new AppError(413, 'The text is too long for the Ollama model.')
        failure.isContextLength = true
        throw failure
      }

      if (response.status === 404) {
        throw new AppError(
          503,
          'Ollama could not find the model. Pull it with "ollama pull" and try again.',
        )
      }

      throw new AppError(503, `Ollama returned an error (HTTP ${response.status}).`)
    }

    try {
      const data = JSON.parse(text)

      if (data && typeof data === 'object') return data
    } catch {
      // The parser's message would quote the response, so it is dropped.
    }

    throw new AppError(503, 'Ollama returned an invalid response.')
  }

  return {
    /**
     * Checks that Ollama is running and has each model installed locally, before
     * any repository text is sent. Returns { [model]: digest }.
     */
    async requireModels(config, models, { signal } = {}) {
      const data = await request(config, '/api/tags', {
        timeoutMs: 10_000,
        maxBytes: MAX_LIST_BYTES,
        signal,
      })

      if (!Array.isArray(data.models)) {
        throw new AppError(503, 'Ollama returned an invalid response.')
      }

      return Object.fromEntries(
        models.map((model) => {
          const wanted = canonicalName(model)
          const installed = data.models.find((item) =>
            [item?.name, item?.model].some((name) => name && canonicalName(name) === wanted),
          )

          if (!installed) {
            throw new AppError(
              503,
              `The Ollama model "${model}" is not installed. Run: ollama pull ${model}`,
            )
          }

          // A local name can point to a model that runs on Ollama's servers.
          if (installed.remote_host || installed.remote_model) {
            throw new AppError(
              503,
              `The Ollama model "${model}" runs in the cloud. RepoMind uses local models only.`,
            )
          }

          return [model, typeof installed.digest === 'string' ? installed.digest : null]
        }),
      )
    },

    embed(config, input, { timeoutMs, signal }) {
      // "truncate: false" makes Ollama report over-long input instead of cutting it.
      return request(config, '/api/embed', {
        body: { model: config.embedModel, input, truncate: false },
        timeoutMs,
        maxBytes: MAX_EMBED_BYTES,
        signal,
      })
    },

    chat(config, { messages, format, maxOutputTokens }, { signal } = {}) {
      return request(config, '/api/chat', {
        body: {
          model: config.chatModel,
          messages,
          format,
          stream: false,
          // Report an over-long prompt instead of silently dropping part of it.
          truncate: false,
          shift: false,
          options: { temperature: 0, num_ctx: config.numCtx, num_predict: maxOutputTokens },
        },
        timeoutMs: config.chatTimeoutMs,
        maxBytes: MAX_CHAT_BYTES,
        signal,
      })
    },
  }
}

export const ollamaClient = createOllamaClient()