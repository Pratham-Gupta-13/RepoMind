import { AppError } from '../utils/app-error.js'
import { ollamaClient } from './ollama-client.service.js'

export const EMBED_BATCH_SIZE = 16
export const MAX_DIMENSIONS = 4096
export const EMBED_TIMEOUT_MS = 60_000
export const MAX_TITLE_BYTES = 300

const invalid = (detail) =>
  new AppError(503, `The embedding model returned invalid data: ${detail}.`)

/** Cuts text to a number of UTF-8 bytes, keeping the end (the file name). */
function keepEnd(text, maxBytes) {
  const characters = Array.from(text)
  let start = characters.length
  let bytes = 0

  while (start > 0) {
    bytes += Buffer.byteLength(characters[start - 1])
    if (bytes > maxBytes) break
    start -= 1
  }

  return characters.slice(start).join('')
}

/**
 * EmbeddingGemma expects a task prefix, which Ollama does not add. Other models
 * get the file path followed by the text.
 */
export function documentInput(model, { path, text }) {
  const title = keepEnd(path, MAX_TITLE_BYTES)

  return /(^|\/)embeddinggemma(:|$)/i.test(model)
    ? `title: ${title} | text: ${text}`
    : `${title}\n${text}`
}

export function queryInput(model, question) {
  return /(^|\/)embeddinggemma(:|$)/i.test(model)
    ? `task: code retrieval | query: ${question}`
    : question
}

/**
 * Checks a response from /api/embed: one vector per input, all of one length, all
 * numbers finite and not all zero. Returns the vectors as Float32Array.
 */
export function validateEmbeddings(response, expectedCount, expectedDimensions = null) {
  const vectors = response?.embeddings

  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw invalid('the number of vectors does not match the number of inputs')
  }

  let dimensions = expectedDimensions

  return vectors.map((values) => {
    if (!Array.isArray(values) || values.length === 0 || values.length > MAX_DIMENSIONS) {
      throw invalid('a vector has an unusable length')
    }

    dimensions ??= values.length

    if (values.length !== dimensions) throw invalid('vector dimensions are inconsistent')

    if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      throw invalid('a vector contains a value that is not a finite number')
    }

    const vector = Float32Array.from(values)

    // Very large numbers become Infinity, and tiny ones zero, in 32 bits.
    if (!vector.every(Number.isFinite) || !vector.some((value) => value !== 0)) {
      throw invalid('a vector cannot be used for comparison')
    }

    return vector
  })
}

export function createEmbeddingService({ ollama }) {
  return {
    /** Embeds one batch of { path, text }. All vectors must have "dimensions". */
    async embedDocuments(config, documents, { dimensions, timeoutMs, signal } = {}) {
      if (documents.length > EMBED_BATCH_SIZE) throw new Error('The embedding batch is too large.')

      const response = await ollama.embed(
        config,
        documents.map((document) => documentInput(config.embedModel, document)),
        { timeoutMs: Math.min(timeoutMs ?? EMBED_TIMEOUT_MS, EMBED_TIMEOUT_MS), signal },
      )

      return validateEmbeddings(response, documents.length, dimensions)
    },

    /** Embeds a question with the same model that embedded the chunks. */
    async embedQuery(config, question, { dimensions, signal } = {}) {
      const response = await ollama.embed(config, [queryInput(config.embedModel, question)], {
        timeoutMs: EMBED_TIMEOUT_MS,
        signal,
      })

      return validateEmbeddings(response, 1, dimensions)[0]
    },
  }
}

export const embeddingService = createEmbeddingService({ ollama: ollamaClient })