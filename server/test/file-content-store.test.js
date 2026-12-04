import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createRepositoryStore } from '../src/services/repository-store.js'

const snapshot = () => ({ repository: { name: 'demo' }, scan: { files: [] } })
const files = () => [{ path: 'a.js', content: 'text' }]
const summary = () => ({ status: 'complete', counts: {} })

async function setup(options) {
  const store = createRepositoryStore(options)
  const { repository } = await store.saveSnapshot(snapshot())

  return { store, id: repository.id }
}

describe('repository store file contents', () => {
  test('returns null before anything is saved', async () => {
    const { store, id } = await setup()

    assert.equal(await store.getFileContents(id), null)
    assert.equal(await store.getFileContentSummary(id), null)
  })

  test('keeps contents with their own repository', async () => {
    const { store, id } = await setup()
    const other = (await store.saveSnapshot(snapshot())).repository.id

    assert.equal(await store.saveFileContents(id, files(), summary()), true)
    assert.deepEqual(await store.getFileContents(id), files())
    assert.deepEqual(await store.getFileContentSummary(id), summary())
    assert.equal(await store.getFileContents(other), null)
  })

  test('keeps contents out of the snapshot', async () => {
    const { store, id } = await setup()
    await store.saveFileContents(id, files(), summary())

    assert.ok(!JSON.stringify(await store.getSnapshot(id)).includes('text'))
  })

  test('stores and returns copies', async () => {
    const { store, id } = await setup()
    const input = files()
    await store.saveFileContents(id, input, summary())
    input[0].content = 'changed'
    ;(await store.getFileContents(id))[0].content = 'changed'
    ;(await store.getFileContentSummary(id)).status = 'changed'

    assert.equal((await store.getFileContents(id))[0].content, 'text')
    assert.equal((await store.getFileContentSummary(id)).status, 'complete')
  })

  test('rejects contents for unknown repositories', async () => {
    const { store } = await setup()

    assert.equal(await store.saveFileContents('unknown', files(), summary()), false)
  })

  test('expires contents with the snapshot and does not extend its life', async () => {
    let time = 0
    const { store, id } = await setup({ now: () => time, ttlMs: 100 })
    time = 99
    await store.saveFileContents(id, files(), summary())
    time = 100

    assert.equal(await store.getFileContents(id), null)
    assert.equal(await store.getFileContentSummary(id), null)
    assert.equal(await store.saveFileContents(id, files(), summary()), false)
  })

  test('removes contents when a repository is evicted', async () => {
    const { store, id } = await setup({ maxEntries: 1 })
    await store.saveFileContents(id, files(), summary())
    await store.saveSnapshot(snapshot())

    assert.equal(await store.getFileContents(id), null)
  })
})