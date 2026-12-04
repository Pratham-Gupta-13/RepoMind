import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  MAX_REPOSITORIES,
  REPOSITORY_TTL_MS,
  createRepositoryStore,
} from '../src/services/repository-store.js'

const snapshot = (name = 'repo') => ({ repository: { name }, scan: { files: [] } })

describe('repository store', () => {
  test('saves a snapshot under a generated UUID', async () => {
    const store = createRepositoryStore()
    const saved = await store.saveSnapshot(snapshot())

    assert.match(saved.repository.id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    assert.deepEqual(await store.getSnapshot(saved.repository.id), saved)
  })

  test('returns null for an unknown ID', async () => {
    assert.equal(await createRepositoryStore().getSnapshot('unknown'), null)
  })

  test('expires a snapshot after 30 minutes', async () => {
    let time = 1_000
    const store = createRepositoryStore({ now: () => time })
    const { repository } = await store.saveSnapshot(snapshot())

    time += REPOSITORY_TTL_MS - 1
    assert.ok(await store.getSnapshot(repository.id))

    time += 1
    assert.equal(await store.getSnapshot(repository.id), null)
  })

  test('removes expired entries when saving', async () => {
    let time = 0
    const store = createRepositoryStore({ now: () => time, maxEntries: 2, ttlMs: 100 })
    const first = await store.saveSnapshot(snapshot('first'))
    time = 50
    const second = await store.saveSnapshot(snapshot('second'))
    time = 100
    await store.saveSnapshot(snapshot('third'))

    assert.equal(await store.getSnapshot(first.repository.id), null)
    assert.ok(await store.getSnapshot(second.repository.id))
  })

  test('keeps at most 10 repositories and evicts the oldest', async () => {
    const store = createRepositoryStore()
    const ids = []

    for (let i = 0; i <= MAX_REPOSITORIES; i += 1) {
      ids.push((await store.saveSnapshot(snapshot(`repo-${i}`))).repository.id)
    }

    const found = await Promise.all(ids.map((id) => store.getSnapshot(id)))

    assert.equal(found[0], null)
    assert.equal(found.filter(Boolean).length, MAX_REPOSITORIES)
  })

  test('cannot be changed through returned objects', async () => {
    const store = createRepositoryStore()
    const saved = await store.saveSnapshot(snapshot())
    saved.scan.files.push('changed')

    assert.deepEqual((await store.getSnapshot(saved.repository.id)).scan.files, [])
  })
})