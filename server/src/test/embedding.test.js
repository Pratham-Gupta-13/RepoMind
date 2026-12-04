import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, test } from 'node:test'
import {
  createEmbeddingService,
  documentInput,
  EMBED_BATCH_SIZE,
  queryInput,
  validateEmbeddings,
} from '../services/embedding.service.js'
import {
  createOllamaClient,
  parseBaseUrl,
  readRagConfig,
} from '../services/ollama-client.service.js'

const MARKER = 'PRIVATE_TEXT_MARKER'
const config = readRagConfig({})
const reply = (body, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const clientFor = (handler) =>
  createOllamaClient({ fetchImpl: async (url, options) => handler(url, options) })

/** Checks that an operation fails safely: with a status and without the marker. */
async function assertFails(promise, status, message) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, 'AppError')
    assert.equal(error.status, status)
    if (message) assert.match(error.message, message)
    assert.ok(!`${error.message}${error.cause ?? ''}`.includes(MARKER))
    return true
  })
}

describe('embedding inputs', () => {
  test('adds the EmbeddingGemma task prefixes', () => {
    assert.equal(
      documentInput('embeddinggemma', { path: 'src/a.js', text: 'code' }),
      'title: src/a.js | text: code',
    )
    assert.equal(
      queryInput('embeddinggemma:300m', 'where?'),
      'task: code retrieval | query: where?',
    )
  })

  test('uses plain text for other models', () => {
    assert.equal(documentInput('nomic-embed-text', { path: 'a.js', text: 'code' }), 'a.js\ncode')
    assert.equal(queryInput('nomic-embed-text', 'where?'), 'where?')
  })

  test('shortens a long path from the front, so an input stays small', () => {
    const input = documentInput('embeddinggemma', {
      path: `${'é/'.repeat(500)}name.js`,
      text: '',
    })

    assert.ok(Buffer.byteLength(input) <= 300 + 'title:  | text: '.length)
    assert.ok(input.includes('name.js'))
  })

  test('shortens a very long path without delay', () => {
    const document = { path: 'a/'.repeat(20_000), text: '' }
    const started = performance.now()

    for (let i = 0; i < EMBED_BATCH_SIZE; i += 1) documentInput('embeddinggemma', document)

    assert.ok(performance.now() - started < 1000)
  })
})

describe('embedding validation', () => {
  const check =
    (embeddings, count = embeddings?.length, dimensions) =>
    () =>
      validateEmbeddings({ embeddings }, count, dimensions)

  test('returns one 32-bit vector per input', () => {
    const vectors = validateEmbeddings(
      {
        embeddings: [
          [1, 0],
          [0, 1],
        ],
      },
      2,
    )

    assert.deepEqual(vectors, [Float32Array.of(1, 0), Float32Array.of(0, 1)])
  })

  for (const [name, call, message] of [
    ['missing vectors', check(undefined, 1), /number of vectors/],
    ['too few vectors', check([[1]], 2), /number of vectors/],
    ['too many vectors', check([[1], [1]], 1), /number of vectors/],
    ['an empty vector', check([[]]), /unusable length/],
    ['an oversized vector', check([Array(4097).fill(1)]), /unusable length/],
    ['a vector that is not a list', check(['abc']), /unusable length/],
    ['different dimensions', check([[1, 2], [1]]), /inconsistent/],
    ['dimensions unlike the index', check([[1, 2]], 1, 3), /inconsistent/],
    ['null values', check([[1, null]]), /not a finite number/],
    ['text values', check([[1, '2']]), /not a finite number/],
    ['NaN', check([[Number.NaN]]), /not a finite number/],
    ['Infinity', check([[Number.POSITIVE_INFINITY]]), /not a finite number/],
    ['values too large for 32 bits', check([[1e200]]), /cannot be used/],
    ['a zero vector', check([[0, 0]]), /cannot be used/],
    ['values that become zero', check([[1e-200]]), /cannot be used/],
  ]) {
    test(`rejects ${name}`, () => {
      assert.throws(call, { status: 503, message })
    })
  }
})

describe('embedding service', () => {
  test('sends one batch with the configured model and refuses larger ones', async () => {
    const sent = []
    const service = createEmbeddingService({
      ollama: clientFor((url, options) => {
        const body = JSON.parse(options.body)
        sent.push({ url, body })

        return reply({ embeddings: body.input.map(() => [1, 2]) })
      }),
    })
    const documents = Array.from({ length: EMBED_BATCH_SIZE }, () => ({ path: 'a', text: 'b' }))

    assert.equal((await service.embedDocuments(config, documents)).length, EMBED_BATCH_SIZE)
    await service.embedQuery(config, 'question', { dimensions: 2 })
    await assert.rejects(service.embedDocuments(config, [...documents, documents[0]]), /too large/)

    assert.equal(sent.length, 2)
    assert.equal(sent[0].url, 'http://127.0.0.1:11434/api/embed')
    // The same model embeds chunks and questions, and input is never cut silently.
    assert.deepEqual(
      sent.map(({ body }) => [body.model, body.truncate]),
      [
        ['embeddinggemma', false],
        ['embeddinggemma', false],
      ],
    )
  })

  test('rejects a question vector with other dimensions', async () => {
    const service = createEmbeddingService({
      ollama: clientFor(() => reply({ embeddings: [[1, 2, 3]] })),
    })

    await assertFails(service.embedQuery(config, 'q', { dimensions: 2 }), 503, /inconsistent/)
  })
})

describe('Ollama configuration', () => {
  test('has local defaults', () => {
    assert.deepEqual(readRagConfig({}), {
      baseUrl: 'http://127.0.0.1:11434',
      embedModel: 'embeddinggemma',
      chatModel: 'qwen2.5-coder:7b',
      numCtx: 8192,
      chatTimeoutMs: 180_000,
      indexTimeoutMs: 240_000,
      defaultTopK: 5,
      maxContextBytes: 12_000,
    })
  })

  test('reads every setting from the environment', () => {
    const result = readRagConfig({
      OLLAMA_BASE_URL: 'http://localhost:9999/',
      OLLAMA_EMBED_MODEL: 'nomic-embed-text',
      OLLAMA_CHAT_MODEL: 'library/llama3.2:3b',
      OLLAMA_NUM_CTX: '16384',
      OLLAMA_CHAT_TIMEOUT_SECONDS: '230',
      RAG_INDEX_TIMEOUT_SECONDS: '30',
      RAG_DEFAULT_TOP_K: '8',
      RAG_MAX_CONTEXT_BYTES: ' 20000 ',
    })

    assert.deepEqual(Object.values(result), [
      'http://127.0.0.1:9999',
      'nomic-embed-text',
      'library/llama3.2:3b',
      16384,
      230_000,
      30_000,
      8,
      20000,
    ])
  })

  for (const url of [
    'http://127.0.0.1:11434',
    'http://localhost:11434',
    'https://[::1]:11434',
    'http://127.1:11434',
  ]) {
    test(`accepts the local address ${url}`, () => {
      assert.match(parseBaseUrl(url), /^https?:\/\/(127\.0\.0\.1|\[::1\]):11434$/)
    })
  }

  for (const url of [
    'http://example.com',
    'http://192.168.1.10:11434',
    'http://169.254.169.254',
    'http://0.0.0.0:11434',
    'http://127.0.0.1.example.com',
    'http://localhost.example.com',
    'http://127.0.0.1@example.com',
    'http://user:secret@127.0.0.1:11434',
    'http://127.0.0.1:11434/api',
    'http://127.0.0.1:11434?next=x',
    'http://127.0.0.1:11434#x',
    'file:///etc/passwd',
    'ftp://127.0.0.1',
    'https://ollama.com',
    '127.0.0.1:11434',
    'not a url',
  ]) {
    test(`refuses the address ${url}`, () => {
      assert.throws(() => parseBaseUrl(url), { status: 503, message: /on this computer/ })
    })
  }

  for (const model of ['gpt-oss:120b-cloud', 'gemma4:cloud', 'x:20b-CLOUD']) {
    test(`refuses the cloud model ${model}`, () => {
      for (const name of ['OLLAMA_CHAT_MODEL', 'OLLAMA_EMBED_MODEL']) {
        assert.throws(() => readRagConfig({ [name]: model }), { message: /cloud model/ })
      }
    })
  }

  test('keeps each request shorter than the 300 seconds that fetch will wait', () => {
    assert.throws(() => readRagConfig({ OLLAMA_CHAT_TIMEOUT_SECONDS: '231' }), /10 to 230/)
    assert.throws(() => readRagConfig({ RAG_INDEX_TIMEOUT_SECONDS: '271' }), /30 to 270/)
  })

  test('refuses unusable model names and numbers', () => {
    assert.throws(() => readRagConfig({ OLLAMA_CHAT_MODEL: 'a b' }), { status: 503 })
    for (const value of ['0', '21', '2.5', '-1', 'five', '1e1']) {
      assert.throws(() => readRagConfig({ RAG_DEFAULT_TOP_K: value }), {
        status: 503,
        message: /RAG_DEFAULT_TOP_K must be a whole number from 1 to 20/,
      })
    }
  })
})

describe('Ollama client', () => {
  const tags = (...models) => reply({ models })
  const installed = (name, extra = {}) => ({ name, model: name, digest: `d-${name}`, ...extra })

  test('finds installed models, with or without the "latest" tag', async () => {
    const client = clientFor(() =>
      tags(installed('embeddinggemma:latest'), installed('qwen2.5-coder:7b')),
    )

    assert.deepEqual(await client.requireModels(config, ['embeddinggemma', 'qwen2.5-coder:7b']), {
      embeddinggemma: 'd-embeddinggemma:latest',
      'qwen2.5-coder:7b': 'd-qwen2.5-coder:7b',
    })
  })

  test('says which model to pull when it is missing', async () => {
    const client = clientFor(() => tags(installed('qwen2.5-coder:3b')))

    await assertFails(
      client.requireModels(config, ['qwen2.5-coder:7b']),
      503,
      /ollama pull qwen2\.5-coder:7b/,
    )
  })

  for (const field of ['remote_host', 'remote_model']) {
    test(`refuses a local name that has a ${field}`, async () => {
      const client = clientFor(() => tags(installed('embeddinggemma:latest', { [field]: 'x' })))

      await assertFails(client.requireModels(config, ['embeddinggemma']), 503, /cloud/)
    })
  }

  test('reports that Ollama is not running', async () => {
    // A port with nothing listening.
    const server = createServer()
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    await new Promise((resolve) => server.close(resolve))

    await assertFails(
      createOllamaClient().requireModels({ ...config, baseUrl: `http://127.0.0.1:${port}` }, [
        'embeddinggemma',
      ]),
      503,
      /Could not reach Ollama/,
    )
  })

  test('never follows a redirect', async () => {
    let redirected = 0
    const target = createServer((req, res) => {
      redirected += 1
      res.end('{}')
    })
    await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
    const server = createServer((req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${target.address().port}/` })
      res.end()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

    try {
      const local = { ...config, baseUrl: `http://127.0.0.1:${server.address().port}` }

      await assertFails(createOllamaClient().embed(local, [MARKER], { timeoutMs: 5000 }), 503)
      assert.equal(redirected, 0)
    } finally {
      server.close()
      target.close()
    }
  })

  /** A request that ends only when its signal aborts. */
  const hang = (url, { signal }) =>
    new Promise((resolve, reject) => {
      const keepAlive = setTimeout(() => resolve(reply({})), 5000)
      signal.addEventListener('abort', () => {
        clearTimeout(keepAlive)
        reject(signal.reason)
      })
    })

  test('stops waiting after the time limit', async () => {
    await assert.rejects(
      createOllamaClient({ fetchImpl: hang }).embed(config, [MARKER], { timeoutMs: 20 }),
      { status: 503, message: /did not answer in time/, isTimeout: true },
    )
  })

  test('stops when the caller cancels', async () => {
    const controller = new AbortController()
    const pending = createOllamaClient({ fetchImpl: hang }).chat(
      config,
      { messages: [] },
      { signal: controller.signal },
    )
    controller.abort()

    await assertFails(pending, 503, /cancelled/)
  })

  for (const [name, response, status, message] of [
    ['an error page', () => reply(`boom ${MARKER}`, 500), 503, /HTTP 500/],
    ['an error that quotes input', () => reply({ error: MARKER }, 400), 503, /HTTP 400/],
    ['an unknown model', () => reply({ error: 'model not found' }, 404), 503, /ollama pull/],
    [
      'over-long input',
      () => reply({ error: `the input length exceeds the context length ${MARKER}` }, 400),
      413,
      /too long/,
    ],
    ['text instead of JSON', () => reply(`${MARKER} not json`), 503, /invalid response/],
    ['a JSON value that is not an object', () => reply('7'), 503, /invalid response/],
    ['an oversized response', () => reply('x'.repeat(3 * 1024 * 1024)), 503, /too large/],
  ]) {
    test(`reports ${name} safely`, async () => {
      await assertFails(clientFor(response).chat(config, { messages: [] }), status, message)
    })
  }

  test('asks for a complete, non-streamed answer and sends no credentials', async () => {
    let request
    const client = clientFor((url, options) => {
      request = { url, ...options }
      return reply({})
    })

    await client.chat(config, {
      messages: [{ role: 'user', content: 'hi' }],
      format: { type: 'object' },
      maxOutputTokens: 99,
    })

    assert.equal(request.url, 'http://127.0.0.1:11434/api/chat')
    assert.equal(request.redirect, 'error')
    assert.deepEqual(request.headers, { 'Content-Type': 'application/json' })
    assert.deepEqual(JSON.parse(request.body), {
      model: 'qwen2.5-coder:7b',
      messages: [{ role: 'user', content: 'hi' }],
      format: { type: 'object' },
      stream: false,
      truncate: false,
      shift: false,
      options: { temperature: 0, num_ctx: 8192, num_predict: 99 },
    })
  })
})