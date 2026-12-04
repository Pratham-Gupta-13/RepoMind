import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createRepositoryStore } from '../services/repository-store.js'
import { cosineSimilarity, rankChunks, selectContext } from '../services/vector-search.service.js'

let nextId = 0

function chunk(path, startLine, endLine, vector, text) {
  nextId += 1

  return {
    chunkId: `chk_${String(nextId).padStart(4, '0')}`,
    path,
    startLine,
    endLine,
    symbols: [],
    text: text ?? `text of chunk ${nextId}`,
    embedding: Float32Array.from(vector),
  }
}

describe('cosine similarity', () => {
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual}`)

  test('compares directions, not lengths', () => {
    close(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1)
    close(cosineSimilarity([1, 2, 3], [10, 20, 30]), 1)
    close(cosineSimilarity([1, 0], [0, 1]), 0)
    close(cosineSimilarity([1, 1], [-1, -1]), -1)
    close(cosineSimilarity(Float32Array.of(3, 4), Float32Array.of(4, 3)), 0.96)
  })

  test('refuses vectors that cannot be compared', () => {
    for (const [a, b] of [
      [[1], [1, 2]],
      [[], []],
      [undefined, [1]],
      [
        [0, 0],
        [1, 1],
      ],
      [[Number.NaN], [1]],
    ]) {
      assert.throws(() => cosineSimilarity(a, b), RangeError)
    }
  })
})

describe('ranking and context selection', () => {
  const chunks = [
    chunk('far.js', 1, 5, [0, 1]),
    chunk('near.js', 1, 5, [1, 0.1]),
    chunk('exact.js', 1, 5, [1, 0]),
    chunk('middle.js', 1, 5, [1, 1]),
  ]
  const paths = (result) => result.selected.map((item) => item.chunk.path)
  const select = (ranked, options) =>
    selectContext(ranked, { topK: 5, maxBytes: 10_000, ...options })
  const ranked = rankChunks([1, 0], chunks)

  test('orders by similarity, with ties ordered by chunk ID', () => {
    assert.deepEqual(
      ranked.map((item) => item.chunk.path),
      ['exact.js', 'near.js', 'middle.js', 'far.js'],
    )

    const tied = [chunk('b.js', 1, 2, [1, 0]), chunk('a.js', 1, 2, [1, 0])]
    assert.deepEqual(
      rankChunks([1, 0], tied.toReversed()).map((item) => item.chunk.chunkId),
      tied.map((item) => item.chunkId),
    )
  })

  test('takes no more than topK', () => {
    assert.deepEqual(paths(select(ranked, { topK: 2 })), ['exact.js', 'near.js'])
    assert.equal(select(ranked, { topK: 20 }).selected.length, 4)
  })

  test('stays within the size limit, skipping what does not fit', () => {
    const sized = rankChunks(
      [1, 0],
      [
        chunk('big.js', 1, 2, [1, 0], 'x'.repeat(60)),
        chunk('huge.js', 1, 2, [1, 0.1], 'y'.repeat(90)),
        chunk('small.js', 1, 2, [1, 0.2], 'z'.repeat(30)),
      ],
    )
    const result = select(sized, { maxBytes: 100 })

    assert.deepEqual(paths(result), ['big.js', 'small.js'])
    assert.equal(result.bytes, 90)
    assert.equal(result.omittedForSizeCount, 1)
    assert.deepEqual(select(sized, { maxBytes: 5 }).selected, [])
  })

  test('removes repeated text and mostly overlapping ranges', () => {
    const result = select(
      rankChunks(
        [1, 0],
        [
          chunk('a.js', 1, 20, [1, 0], 'same  words'),
          chunk('copy.js', 1, 20, [1, 0.1], 'same words'),
          chunk('a.js', 5, 22, [1, 0.2]),
          chunk('a.js', 18, 40, [1, 0.3]),
        ],
      ),
    )

    assert.deepEqual(
      result.selected.map((item) => [item.chunk.path, item.chunk.startLine]),
      [
        ['a.js', 1],
        ['a.js', 18],
      ],
    )
  })

  test('keeps different parts of one long line', () => {
    const parts = [chunk('min.js', 1, 1, [1, 0]), chunk('min.js', 1, 1, [1, 0.1])]

    assert.equal(select(rankChunks([1, 0], parts)).selected.length, 2)
  })

  describe('with a dependency graph', () => {
    const node = (path, dependencies = [], dependents = []) => ({ path, dependencies, dependents })
    const graph = {
      status: 'partial',
      nodes: [
        node('exact.js', ['far.js'], ['middle.js']),
        node('far.js', [], ['exact.js']),
        node('middle.js', ['exact.js']),
        node('near.js'),
      ],
    }

    test('adds the best chunk of directly connected files and marks it', () => {
      const result = select(ranked, { topK: 1, graph })

      assert.deepEqual(
        result.selected.map((item) => [item.chunk.path, item.related]),
        [
          ['exact.js', false],
          ['middle.js', true],
          ['far.js', true],
        ],
      )
    })

    test('adds at most two chunks, one per file, within the size limit', () => {
      const many = [
        chunk('hub.js', 1, 5, [1, 0]),
        ...['a', 'b', 'c'].flatMap((name) => [
          chunk(`${name}.js`, 1, 5, [0.5, 1]),
          chunk(`${name}.js`, 10, 15, [0.4, 1]),
        ]),
      ]
      const hub = { nodes: [node('hub.js', ['a.js', 'b.js', 'c.js'])] }
      const result = select(rankChunks([1, 0], many), { topK: 1, graph: hub })

      assert.deepEqual(paths(result), ['hub.js', 'a.js', 'b.js'])
      assert.equal(
        select(rankChunks([1, 0], many), { topK: 1, graph: hub, maxBytes: 20 }).selected.length,
        1,
      )
    })

    test('works without a graph', () => {
      assert.deepEqual(paths(select(ranked, { topK: 1, graph: null })), ['exact.js'])
    })
  })
})

describe('index storage', () => {
  const index = (chunks = [chunk('a.js', 1, 2, [1, 0], 'stored text')], extra = {}) => ({
    indexId: 'one',
    status: 'complete',
    dimensions: 2,
    chunks,
    ...extra,
  })

  /** A store with repositories that have contents and an analysis. */
  async function seeded(options) {
    const store = createRepositoryStore(options)
    const add = async () => {
      const { repository } = await store.saveSnapshot({ repository: {} })
      const { id } = repository
      await store.saveFileContents(id, [], {})
      await store.saveAnalysis(id, { files: [] }, await store.getContentRevision(id))
      return id
    }
    const revisions = async (id) => ({
      contentRevision: await store.getContentRevision(id),
      analysisRevision: await store.getAnalysisRevision(id),
    })
    const save = async (id, value = index()) =>
      store.saveKnowledgeIndex(id, value, await revisions(id))

    return { store, add, save, revisions, id: await add() }
  }

  test('stores the index with the revisions on it and every chunk', async () => {
    const { store, id, save, revisions } = await seeded()

    assert.equal(await save(id), 'saved')

    const stored = await store.getKnowledgeIndex(id)
    const expected = await revisions(id)
    assert.partialDeepStrictEqual(stored, expected)
    assert.partialDeepStrictEqual(stored.chunks[0], expected)
    assert.ok(stored.chunks[0].embedding instanceof Float32Array)
  })

  test('gives and takes copies', async () => {
    const { store, id, save } = await seeded()
    const original = index()
    await save(id, original)
    original.chunks[0].text = 'changed'
    original.chunks[0].embedding[0] = 99

    const first = await store.getKnowledgeIndex(id)
    first.chunks[0].embedding[0] = 42
    first.chunks.length = 0
    const second = await store.getKnowledgeIndex(id)

    assert.equal(second.chunks[0].text, 'stored text')
    assert.equal(second.chunks[0].embedding[0], 1)
  })

  test('offers a summary without text or vectors', async () => {
    const { store, id, save } = await seeded()
    await save(id)
    const summary = await store.getKnowledgeIndexSummary(id)

    assert.equal(summary.indexId, 'one')
    assert.equal('chunks' in summary, false)
  })

  test('keeps repositories apart', async () => {
    const { store, id, add, save } = await seeded()
    const other = await add()
    await save(id)

    assert.equal(await store.getKnowledgeIndex(other), null)
    assert.equal(await store.getKnowledgeIndex('unknown'), null)

    await save(other, index([chunk('b.js', 1, 2, [0, 1], 'other text')], { indexId: 'two' }))
    assert.equal((await store.getKnowledgeIndex(id)).chunks[0].text, 'stored text')
    assert.equal((await store.getKnowledgeIndex(other)).chunks[0].text, 'other text')
  })

  test('replaces the earlier index when rebuilt', async () => {
    const { store, id, save } = await seeded()
    await save(id)
    await save(id, index(undefined, { indexId: 'two' }))

    assert.equal((await store.getKnowledgeIndex(id)).indexId, 'two')
  })

  for (const [name, change] of [
    ['files are fetched again', (store, id) => store.saveFileContents(id, [], {})],
    [
      'the files are parsed again',
      async (store, id) =>
        store.saveAnalysis(id, { files: [] }, await store.getContentRevision(id)),
    ],
  ]) {
    test(`discards the index when ${name}, and refuses one built before`, async () => {
      const { store, id, save, revisions } = await seeded()
      const before = await revisions(id)
      await save(id)

      await change(store, id)

      assert.equal(await store.getKnowledgeIndex(id), null)
      assert.equal(await store.getKnowledgeIndexSummary(id), null)
      assert.equal(await store.saveKnowledgeIndex(id, index(), before), 'stale')
      assert.equal(await store.getKnowledgeIndex(id), null)
    })
  }

  test('keeps the index when the dependency graph is rebuilt', async () => {
    const { store, id, save } = await seeded()
    await save(id)
    await store.saveDependencyGraph(id, { nodes: [] }, await store.getAnalysisRevision(id))

    assert.ok(await store.getKnowledgeIndex(id))
  })

  test('refuses an index without contents or analysis', async () => {
    const { store } = await seeded()
    const { repository } = await store.saveSnapshot({ repository: {} })
    const none = { contentRevision: undefined, analysisRevision: undefined }

    assert.equal(await store.saveKnowledgeIndex(repository.id, index(), none), 'stale')
    assert.equal(await store.saveKnowledgeIndex('unknown', index(), none), 'missing')
  })

  test('refuses vectors that do not have the index dimensions', async () => {
    const { id, save } = await seeded()

    for (const bad of [[1, 2, 3], [1]]) {
      await assert.rejects(save(id, index([chunk('a.js', 1, 1, bad)])), RangeError)
    }
    await assert.rejects(
      save(id, index([{ ...chunk('a.js', 1, 1, [1, 0]), embedding: [1, 0] }])),
      RangeError,
    )
  })

  const sized = (textLength, count = 1) =>
    index(Array.from({ length: count }, () => chunk('a.js', 1, 1, [1, 0], 'x'.repeat(textLength))))

  test('limits the chunks and size of one repository', async () => {
    const { store, id, save } = await seeded({ maxIndexChunks: 2, maxIndexBytes: 100 })

    assert.equal(await save(id, sized(1, 3)), 'too_large')
    // 8 bytes of vector and 93 bytes of text.
    assert.equal(await save(id, sized(93)), 'too_large')
    assert.equal(await store.getKnowledgeIndex(id), null)
    assert.equal(await save(id, sized(92)), 'saved')
  })

  test('limits the total size, without counting the index being replaced', async () => {
    const { add, id, save, store } = await seeded({ maxTotalIndexBytes: 150 })
    const other = await add()

    assert.equal(await save(id, sized(92)), 'saved')
    assert.equal(await save(id, sized(92)), 'saved')
    assert.equal(await save(other, sized(50)), 'too_large')
    assert.equal(await save(other, sized(42)), 'saved')

    // Discarding an index frees its share.
    await store.saveFileContents(id, [], {})
    assert.equal(await save(other, sized(100)), 'saved')
  })

  test('expires with its repository, and saving or reading does not extend that', async () => {
    let time = 0
    const { store, id, save, revisions } = await seeded({ ttlMs: 100, now: () => time })
    const before = await revisions(id)

    time = 90
    await save(id)
    time = 99
    assert.ok(await store.getKnowledgeIndex(id))
    time = 100

    assert.equal(await store.getKnowledgeIndex(id), null)
    assert.equal(await store.saveKnowledgeIndex(id, index(), before), 'missing')
  })

  test('is evicted with its repository', async () => {
    const { store, id, add, save } = await seeded({ maxEntries: 2 })
    await save(id)
    await add()
    await add()

    assert.equal(await store.getKnowledgeIndex(id), null)
  })
})