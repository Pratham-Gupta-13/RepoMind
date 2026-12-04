import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  MAX_FILES_WITHOUT_TOKEN,
  MAX_FILES_WITH_TOKEN,
  MAX_TOTAL_BYTES,
  RATE_LIMIT_BUFFER,
  computeGitBlobHash,
  createFileContentService,
  decodeBase64,
  verifyBlob,
} from '../src/services/file-content.service.js'
import { createRepositoryStore } from '../src/services/repository-store.js'
import { MAX_FILE_SIZE_BYTES } from '../src/services/repository.service.js'
import { AppError } from '../src/utils/app-error.js'

/** Builds matching file metadata and a GitHub-style blob for the given content. */
function makeFile(path, content = `// ${path}\n`, algorithm = 'sha1') {
  const bytes = Buffer.from(content)
  const sha = computeGitBlobHash(bytes, algorithm)
  // GitHub wraps Base64 content with newlines.
  const encoded = bytes.toString('base64').replace(/.{60}/g, '$&\n')

  return {
    file: { path, sha, size: bytes.length, extension: '.js', category: 'source' },
    blob: { sha, size: bytes.length, encoding: 'base64', content: encoded },
  }
}

const manyFiles = (count) => Array.from({ length: count }, (_, i) => makeFile(`f${i}.js`))

/** A fake GitHub client. It makes no network requests. */
function fakeGitHub(items, { isAuthenticated = false, rateLimit = {}, onRequest } = {}) {
  const calls = []
  const blobs = new Map(items.map(({ file, blob }) => [file.sha, blob]))
  const state = { remaining: null, reset: null, blockedUntil: null, ...rateLimit }
  let active = 0

  return {
    calls,
    state,
    maxActive: 0,
    isAuthenticated,
    getRateLimit: () => ({ ...state }),
    async getBlob(owner, repo, sha) {
      calls.push({ owner, repo, sha })
      this.maxActive = Math.max(this.maxActive, ++active)

      try {
        await new Promise((resolve) => setImmediate(resolve))
        onRequest?.(calls.length, state)
        return { blob: blobs.get(sha), rateLimit: { ...state } }
      } finally {
        active -= 1
      }
    },
  }
}

async function setup(items, options = {}) {
  const store = createRepositoryStore(options.storeOptions)
  const { repository } = await store.saveSnapshot({
    repository: { owner: 'octocat', name: 'demo' },
    scan: { files: items.map((item) => item.file) },
  })
  const github = options.github ?? fakeGitHub(items, options)
  const service = createFileContentService({ github, store, ...options.serviceOptions })

  return { id: repository.id, store, github, service }
}

describe('decodeBase64', () => {
  test('decodes Base64', () => {
    assert.equal(decodeBase64('aGVsbG8=').toString(), 'hello')
    assert.equal(decodeBase64('').length, 0)
  })

  test('ignores whitespace inserted into the content', () => {
    assert.equal(decodeBase64('aGVs\nbG8g\r\n d29y bGQ=\n').toString(), 'hello world')
  })

  test('rejects invalid Base64', () => {
    for (const value of ['abc', 'ab=c', 'a===', 'aGVsbG8*', 'aGVs-G8_', undefined, 42]) {
      assert.equal(decodeBase64(value), null, String(value))
    }
  })
})

describe('computeGitBlobHash', () => {
  // Expected values are those produced by `git hash-object`.
  test('matches Git for SHA-1 and SHA-256 object IDs', () => {
    assert.equal(
      computeGitBlobHash(Buffer.from('hello\n'), 'sha1'),
      'ce013625030ba8dba906f756967f9e9ca394464a',
    )
    assert.equal(
      computeGitBlobHash(Buffer.alloc(0), 'sha1'),
      'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
    )
    assert.equal(
      computeGitBlobHash(Buffer.alloc(0), 'sha256'),
      '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
    )
  })
})

describe('verifyBlob', () => {
  const check = (item, changes = {}) => verifyBlob({ ...item.blob, ...changes }, item.file)

  test('decodes UTF-8 text', () => {
    const text = 'const greeting = "नमस्ते 👋"\r\n'

    assert.deepEqual(check(makeFile('a.js', text)), { status: 'retrieved', content: text })
  })

  test('accepts an empty file and a SHA-256 object ID', () => {
    assert.equal(check(makeFile('a.js', '')).status, 'retrieved')
    assert.equal(check(makeFile('a.js', 'x', 'sha256')).status, 'retrieved')
  })

  test('rejects invalid UTF-8', () => {
    const item = makeFile('a.js', Buffer.from([0x61, 0xc3, 0x28]))

    assert.deepEqual(check(item), { status: 'binary', reason: 'invalid_utf8' })
  })

  test('rejects content with a null byte', () => {
    assert.deepEqual(check(makeFile('a.js', 'a\0b')), { status: 'binary', reason: 'null_byte' })
  })

  test('applies the 256 KB file limit', () => {
    assert.equal(check(makeFile('a.js', 'a'.repeat(MAX_FILE_SIZE_BYTES))).status, 'retrieved')
    assert.equal(check(makeFile('a.js', 'a'.repeat(MAX_FILE_SIZE_BYTES + 1))).status, 'too_large')
  })

  test('rejects an encoding other than base64', () => {
    assert.equal(check(makeFile('a.js'), { encoding: 'utf-8' }).reason, 'unsupported_encoding')
  })

  test('rejects a blob SHA mismatch', () => {
    assert.equal(check(makeFile('a.js'), { sha: 'f'.repeat(40) }).reason, 'sha_mismatch')
  })

  test('rejects an API size mismatch', () => {
    const item = makeFile('a.js')

    assert.equal(check(item, { size: item.file.size + 1 }).reason, 'size_mismatch')
  })

  test('rejects a decoded length mismatch', () => {
    const content = Buffer.from('short').toString('base64')

    assert.equal(check(makeFile('a.js'), { content }).reason, 'size_mismatch')
  })

  test('rejects invalid Base64 content', () => {
    assert.equal(check(makeFile('a.js'), { content: '!!!!' }).reason, 'invalid_base64')
  })

  test('rejects altered content of the right size using the Git hash', () => {
    const content = Buffer.from('const a = 2\n').toString('base64')

    assert.equal(check(makeFile('a.js', 'const a = 1\n'), { content }).reason, 'hash_mismatch')
  })
})

describe('file content service', () => {
  test('stores safe files and counts every rejected one', async () => {
    const items = [
      makeFile('good.js'),
      makeFile('binary.js', 'a\0b'),
      makeFile('wrong.js', 'wrong'),
      makeFile('secret.js', `const t = "${'ghp_' + 'z'.repeat(36)}"`),
      makeFile('large.js', 'a'.repeat(MAX_FILE_SIZE_BYTES + 1)),
    ]
    items[2].blob.sha = 'f'.repeat(40)
    const { id, service, github } = await setup(items)
    const result = await service.fetchFiles(id)

    assert.equal(result.status, 'complete')
    assert.deepEqual(result.summary, {
      selectedFileCount: 5,
      retrievedFileCount: 1,
      skippedSensitiveCount: 1,
      skippedBinaryCount: 1,
      skippedInvalidCount: 1,
      skippedTooLargeCount: 1,
      skippedRateLimitCount: 0,
      skippedFileLimitCount: 0,
      skippedTotalSizeCount: 0,
      skippedNotAttemptedCount: 0,
      totalBytes: items[0].file.size,
      totalSizeLimitBytes: MAX_TOTAL_BYTES,
    })
    // The oversized file is never requested.
    assert.equal(github.calls.length, 4)
  })

  test('requests only stored SHAs, one at a time', async () => {
    const items = manyFiles(5)
    const { id, service, github } = await setup(items)
    await service.fetchFiles(id)

    assert.deepEqual(
      github.calls,
      items.map(({ file }) => ({ owner: 'octocat', repo: 'demo', sha: file.sha })),
    )
    assert.equal(github.maxActive, 1)
  })

  test('does not store a file containing a secret', async () => {
    const key = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
    const { id, service } = await setup([makeFile('ok.js'), makeFile('key.js', key)])
    await service.fetchFiles(id)

    assert.deepEqual((await service.getContents(id)).map((f) => f.path), ['ok.js'])
    assert.ok(!JSON.stringify(await service.getContents(id)).includes(key))

    const listed = (await service.listFiles(id)).files[1]
    assert.equal(listed.retrievalStatus, 'sensitive')
    assert.deepEqual(listed.secretCategories, ['private-key'])
    assert.ok(!JSON.stringify(listed).includes(key))
  })

  test('gives internal callers the stored text and metadata', async () => {
    const item = makeFile('a.js', 'export default 1\n')
    const { id, service } = await setup([item])
    await service.fetchFiles(id)

    assert.deepEqual(await service.getContents(id), [
      { ...item.file, content: 'export default 1\n' },
    ])
  })

  test('limits one run to 30 files without a token, then continues', async () => {
    const { id, service, github } = await setup(manyFiles(MAX_FILES_WITHOUT_TOKEN + 5))
    const first = await service.fetchFiles(id)

    assert.equal(first.status, 'partial')
    assert.equal(first.stopReason, 'file_limit')
    assert.equal(first.summary.retrievedFileCount, 30)
    assert.equal(first.summary.skippedFileLimitCount, 5)
    assert.equal(github.calls.length, 30)

    const second = await service.fetchFiles(id)

    assert.equal(second.status, 'complete')
    assert.equal(second.summary.retrievedFileCount, 35)
    assert.equal(github.calls.length, 35)
    assert.equal((await service.getContents(id)).length, 35)

    // Nothing is left, so another run sends no requests.
    assert.equal((await service.fetchFiles(id)).status, 'complete')
    assert.equal(github.calls.length, 35)
  })

  test('allows 250 files when a token is configured', async () => {
    const { id, service, github } = await setup(manyFiles(MAX_FILES_WITH_TOKEN), {
      isAuthenticated: true,
    })
    const result = await service.fetchFiles(id)

    assert.equal(result.status, 'complete')
    assert.equal(github.calls.length, 250)
  })

  test('never exceeds 250 files in one run', async () => {
    const { id, service, github } = await setup(manyFiles(MAX_FILES_WITH_TOKEN + 1), {
      isAuthenticated: true,
    })

    assert.equal((await service.fetchFiles(id)).stopReason, 'file_limit')
    assert.equal(github.calls.length, 250)
  })

  test('stops before exceeding 5 MB of content', async () => {
    // 20 files of 256 KB are exactly 5 MB, so the 21st does not fit.
    const items = Array.from({ length: 22 }, (_, i) =>
      makeFile(`f${i}.js`, String.fromCharCode(97 + i).repeat(MAX_FILE_SIZE_BYTES)),
    )
    const { id, service, github } = await setup(items)
    const result = await service.fetchFiles(id)

    assert.equal(result.stopReason, 'total_size_limit')
    assert.equal(result.summary.totalBytes, MAX_TOTAL_BYTES)
    assert.equal(result.summary.retrievedFileCount, 20)
    assert.equal(result.summary.skippedTotalSizeCount, 2)
    assert.equal(github.calls.length, 20)

    // The limit applies to the repository, not to one run.
    assert.equal((await service.fetchFiles(id)).stopReason, 'total_size_limit')
    assert.equal(github.calls.length, 20)
  })

  test('stops at the rate-limit buffer and keeps retrieved files', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600
    const { id, service, github } = await setup(manyFiles(10), {
      onRequest: (count, state) => {
        Object.assign(state, { remaining: RATE_LIMIT_BUFFER + 3 - count, reset })
      },
    })
    const result = await service.fetchFiles(id)

    assert.equal(result.status, 'partial')
    assert.equal(result.stopReason, 'rate_limit')
    assert.match(result.message, /about 10 minutes/)
    assert.equal(result.summary.retrievedFileCount, 3)
    assert.equal(result.summary.skippedRateLimitCount, 7)
    assert.equal((await service.getContents(id)).length, 3)

    // A second run respects the same quota without sending anything.
    await service.fetchFiles(id)
    assert.equal(github.calls.length, 3)
  })

  test('sends nothing when the quota is already too low', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600
    const { id, service, github } = await setup(manyFiles(2), {
      rateLimit: { remaining: RATE_LIMIT_BUFFER, reset },
    })
    const result = await service.fetchFiles(id)

    assert.equal(result.stopReason, 'rate_limit')
    assert.equal(result.summary.retrievedFileCount, 0)
    assert.equal(github.calls.length, 0)
  })

  test('ignores a quota whose reset time has passed', async () => {
    const { id, service } = await setup(manyFiles(2), {
      rateLimit: { remaining: 0, reset: Math.floor(Date.now() / 1000) - 1 },
    })

    assert.equal((await service.fetchFiles(id)).status, 'complete')
  })

  const failOn = (count, error) => ({
    onRequest: (n) => {
      if (n === count) throw error
    },
  })

  test('stops on a rate-limit error without retrying', async () => {
    const error = new AppError(429, 'GitHub API rate limit reached.', { retryAfterSeconds: 120 })
    const { id, service, github } = await setup(manyFiles(5), failOn(3, error))
    const result = await service.fetchFiles(id)

    assert.equal(result.stopReason, 'rate_limit')
    assert.equal(result.retryAfterSeconds, 120)
    assert.equal(result.summary.retrievedFileCount, 2)
    assert.equal(result.summary.skippedRateLimitCount, 3)
    assert.equal(github.calls.length, 3)
  })

  test('keeps retrieved files when GitHub fails part way', async () => {
    const error = new AppError(504, 'The request to GitHub timed out. Try again.')
    const { id, service, github } = await setup(manyFiles(5), failOn(3, error))
    const result = await service.fetchFiles(id)

    assert.equal(result.stopReason, 'github_error')
    assert.match(result.message, /timed out.*3 files not retrieved/)
    assert.equal(result.summary.retrievedFileCount, 2)
    assert.equal(result.summary.skippedNotAttemptedCount, 3)
    assert.equal(github.calls.length, 3)
  })

  test('fails the request when GitHub fails before any file arrives', async () => {
    const error = new AppError(502, 'GitHub is having problems right now.')
    const { id, service } = await setup(manyFiles(2), failOn(1, error))

    await assert.rejects(service.fetchFiles(id), { status: 502 })
    assert.equal((await service.listFiles(id)).status, 'not_started')
    // The failed run does not leave the service locked.
    assert.equal((await service.fetchFiles(id)).status, 'complete')
  })

  test('stops at the time limit', async () => {
    let time = 0
    const { id, service } = await setup(manyFiles(5), {
      serviceOptions: { now: () => time, maxDurationMs: 20 },
      onRequest: () => {
        time += 10
      },
    })
    const result = await service.fetchFiles(id)

    assert.equal(result.stopReason, 'time_limit')
    assert.equal(result.summary.retrievedFileCount, 2)
  })

  test('rejects a second retrieval while one is running', async () => {
    const { id, service } = await setup(manyFiles(3))
    const running = service.fetchFiles(id)

    await assert.rejects(service.fetchFiles(id), { status: 409 })
    assert.equal((await running).status, 'complete')
  })

  test('rejects an unknown repository ID', async () => {
    const { service, github } = await setup(manyFiles(1))

    await assert.rejects(service.fetchFiles('unknown'), { status: 404 })
    await assert.rejects(service.listFiles('unknown'), { status: 404 })
    await assert.rejects(service.getContents('unknown'), { status: 404 })
    assert.equal(github.calls.length, 0)
  })

  test('rejects an expired repository snapshot', async () => {
    let time = 0
    const { id, service, github } = await setup(manyFiles(1), {
      storeOptions: { now: () => time, ttlMs: 100 },
    })
    time = 100

    await assert.rejects(service.fetchFiles(id), { status: 404 })
    assert.equal(github.calls.length, 0)
  })

  test('stores nothing if the snapshot expires during retrieval', async () => {
    let time = 0
    const { id, service, store } = await setup(manyFiles(2), {
      storeOptions: { now: () => time, ttlMs: 100 },
      onRequest: () => {
        time = 100
      },
    })

    await assert.rejects(service.fetchFiles(id), { status: 404 })
    assert.equal(await store.getFileContents(id), null)
  })
})