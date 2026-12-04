// Reference and path validation, change normalization, paging, and GitHub's compare
// endpoint through the real client with a fake fetch. No network or token is used.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AppError } from '../utils/app-error.js'
import { createGitHubClient } from '../services/github-api.service.js'
import {
  createGitCompareService,
  isSafeRepositoryPath,
  MAX_COMPARE_FILES,
  normalizeChanges,
  parseReference,
} from '../services/git-compare.service.js'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const FAKE_TOKEN = 'test-token-not-real'

describe('parseReference', () => {
  test('accepts branch names, tags and commit SHAs', () => {
    for (const value of [
      'main',
      'release/1.2.0',
      'v1.0.0',
      'feature/add_login-form',
      'HEAD',
      SHA_A,
      'a.b',
      ' main ',
    ]) {
      assert.equal(parseReference(value, 'The base reference'), value.trim())
    }
  })

  test('rejects everything else with a 400', () => {
    const bad = [
      undefined,
      null,
      42,
      {},
      ['main'],
      '',
      '   ',
      'a'.repeat(201),
      'main...feature',
      'main..feature',
      'a b',
      'a\nb',
      'a\u0000b',
      'user:branch',
      'main~1',
      'main^',
      'main@{1}',
      'who?',
      'star*',
      '[x]',
      'back\\slash',
      '/leading',
      '-leading',
      '.hidden',
      'trailing/',
      'trailing.',
      'double//slash',
      'a/.b',
      'name.lock',
      'dir.lock/x',
      '../etc/passwd',
      'a%2Fb',
      'a?b=c',
      'a#b',
      'https://github.com/x/y',
      'ünïcode',
    ]

    for (const value of bad) {
      assert.throws(
        () => parseReference(value, 'The base reference'),
        (error) =>
          error instanceof AppError &&
          error.status === 400 &&
          /^The base reference /.test(error.message),
        JSON.stringify(value),
      )
    }
  })

  test('does not repeat the rejected value in its message', () => {
    assert.throws(
      () => parseReference('bad value SECRET_TEXT', 'The base reference'),
      (error) => !error.message.includes('SECRET_TEXT'),
    )
  })
})

describe('isSafeRepositoryPath', () => {
  test('accepts ordinary repository paths', () => {
    for (const path of [
      'a.js',
      'src/a.js',
      'src/deep/er/file.test.tsx',
      '.github/workflows/ci.yml',
      'dir with space/a.js',
      'ü/ä.js',
    ]) {
      assert.equal(isSafeRepositoryPath(path), true, path)
    }
  })

  test('rejects traversal, absolute paths, control characters and odd separators', () => {
    for (const path of [
      '',
      undefined,
      null,
      42,
      '/etc/passwd',
      'a/',
      'a//b',
      './a.js',
      'a/./b.js',
      '../a.js',
      'a/../b.js',
      'a\\b.js',
      'C:\\x.js',
      'a\u0000.js',
      'a\n.js',
      'a\u200b.js',
      'a\u2028b.js',
      'a\u202e.js',
      '.git/config',
      'sub/.git/config',
      'a/'.repeat(600) + 'b.js',
    ]) {
      assert.equal(isSafeRepositoryPath(path), false, JSON.stringify(path))
    }
  })
})

const file = (filename, status = 'modified', extra = {}) => ({
  filename,
  status,
  previousFilename: null,
  additions: 2,
  deletions: 1,
  ...extra,
})

describe('normalizeChanges', () => {
  test('identifies added, modified, deleted and renamed files', () => {
    const { changes, invalidPathCount, unknownStatusCount } = normalizeChanges([
      file('b.js', 'removed'),
      file('a.js', 'added'),
      file('d.js', 'modified'),
      file('c.js', 'renamed', { previousFilename: 'old/c.js' }),
    ])

    assert.deepEqual(
      changes.map(({ path, previousPath, status }) => [path, previousPath, status]),
      [
        ['a.js', null, 'added'],
        ['b.js', null, 'deleted'],
        ['c.js', 'old/c.js', 'renamed'],
        ['d.js', null, 'modified'],
      ],
    )
    assert.equal(invalidPathCount, 0)
    assert.equal(unknownStatusCount, 0)
  })

  test('treats a copy as a new file and "changed" as modified', () => {
    const { changes } = normalizeChanges([
      file('copy.js', 'copied', { previousFilename: 'orig.js' }),
      file('x.js', 'changed'),
    ])

    assert.deepEqual(
      changes.map(({ path, previousPath, status }) => [path, previousPath, status]),
      [
        ['copy.js', null, 'added'],
        ['x.js', null, 'modified'],
      ],
    )
  })

  test('counts unknown statuses and ignores unchanged files', () => {
    const { changes, unknownStatusCount } = normalizeChanges([
      file('a.js', 'unchanged'),
      file('b.js', 'something_new'),
    ])

    assert.deepEqual(
      changes.map((c) => [c.path, c.status]),
      [['b.js', 'modified']],
    )
    assert.equal(unknownStatusCount, 1)
  })

  test('drops unsafe paths and counts them', () => {
    const { changes, invalidPathCount } = normalizeChanges([
      file('../escape.js'),
      file('/abs.js'),
      file('ok.js'),
      file('a\nb.js', 'added'),
    ])

    assert.deepEqual(
      changes.map((c) => c.path),
      ['ok.js'],
    )
    assert.equal(invalidPathCount, 3)
  })

  test('keeps a rename whose old path is unusable, but counts it', () => {
    const { changes, invalidPathCount } = normalizeChanges([
      file('new.js', 'renamed', { previousFilename: '../old.js' }),
      file('same.js', 'renamed', { previousFilename: 'same.js' }),
      file('none.js', 'renamed'),
    ])

    assert.deepEqual(
      changes.map((c) => [c.path, c.previousPath, c.status]),
      [
        ['new.js', null, 'renamed'],
        ['none.js', null, 'renamed'],
        ['same.js', null, 'renamed'],
      ],
    )
    assert.equal(invalidPathCount, 3)
  })

  test('keeps one entry per path and sorts by code unit order', () => {
    const { changes } = normalizeChanges([file('b.js'), file('B.js'), file('a.js'), file('b.js')])

    assert.deepEqual(
      changes.map((c) => c.path),
      ['B.js', 'a.js', 'b.js'],
    )
  })

  test('keeps only names, statuses and line counts', () => {
    const { changes } = normalizeChanges([
      { ...file('a.js'), patch: '@@ -1 +1 @@\n-SECRET_DIFF_TEXT', sha: 'x', raw_url: 'u' },
    ])

    assert.deepEqual(Object.keys(changes[0]).sort(), [
      'additions',
      'deletions',
      'path',
      'previousPath',
      'status',
    ])
  })
})

/** GitHub's reply for a comparison. */
const compareBody = (files, extra = {}) => ({
  status: 'ahead',
  ahead_by: 2,
  behind_by: 0,
  total_commits: 2,
  base_commit: { sha: SHA_A },
  merge_base_commit: { sha: SHA_A },
  commits: [{ sha: SHA_B, commit: { message: 'MESSAGE_TEXT' } }],
  files,
  ...extra,
})
const rawFile = (filename, status = 'modified', extra = {}) => ({
  filename,
  status,
  additions: 2,
  deletions: 1,
  changes: 3,
  sha: 'f'.repeat(40),
  patch: '@@ -1,2 +1,2 @@\n-SECRET_DIFF_TEXT\n+more',
  ...extra,
})

function clientWith(respond, options = {}) {
  const calls = []
  const client = createGitHubClient({
    token: FAKE_TOKEN,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })

      return respond(url, init, calls.length)
    },
    ...options,
  })

  return { client, calls }
}

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers })

describe('GitHub client: compareCommits', () => {
  test('calls the fixed API host with encoded references and the stored token', async () => {
    const { client, calls } = clientWith(() => json(compareBody([])))

    await client.compareCommits('octocat', 'demo', 'release/1.0', SHA_B)

    assert.equal(
      calls[0].url,
      `https://api.github.com/repos/octocat/demo/compare/release%2F1.0...${SHA_B}?per_page=100&page=1`,
    )
    assert.equal(calls[0].init.redirect, 'manual')
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${FAKE_TOKEN}`)
  })

  test('keeps only names, statuses and counts, and drops diffs and commit messages', async () => {
    const { client } = clientWith(() =>
      json(
        compareBody([rawFile('a.js'), rawFile('b.js', 'renamed', { previous_filename: 'old.js' })]),
      ),
    )
    const result = await client.compareCommits('octocat', 'demo', 'main', SHA_B)
    const text = JSON.stringify(result)

    assert.deepEqual(result.files, [
      { filename: 'a.js', status: 'modified', previousFilename: null, additions: 2, deletions: 1 },
      {
        filename: 'b.js',
        status: 'renamed',
        previousFilename: 'old.js',
        additions: 2,
        deletions: 1,
      },
    ])
    assert.doesNotMatch(text, /SECRET_DIFF_TEXT|MESSAGE_TEXT|patch|raw_url/)
    assert.equal(result.status, 'ahead')
    assert.equal(result.baseSha, SHA_A)
    assert.equal(result.mergeBaseSha, SHA_A)
  })

  test('accepts a reply without a file list', async () => {
    const { client } = clientWith(() => json(compareBody(undefined, { status: 'identical' })))

    assert.deepEqual((await client.compareCommits('o', 'r', 'main', SHA_B)).files, [])
  })

  test('maps GitHub failures to safe errors', async () => {
    const cases = [
      [() => json({ message: 'Not Found' }, 404), 404, /could not find the base reference/],
      [
        () => json({ message: 'No common ancestor' }, 422),
        422,
        /could not compare these references/,
      ],
      [() => json({}, 401), 502, /rejected the server credentials/],
      [() => json({}, 500), 502, /having problems/],
      [() => json({}, 418), 502, /unexpected response \(HTTP 418\)/],
      [() => json({}, 301), 404, /moved/],
      [() => new Response('not json', { status: 200 }), 502, /invalid response/],
      [
        () =>
          json({ message: 'rate limit' }, 403, {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 120),
          }),
        429,
        /rate limit/,
      ],
      [() => json({}, 429, { 'retry-after': '90' }), 429, /2 minutes/],
      [() => json({ message: 'Resource not accessible' }, 403), 403, /restricted access/],
    ]

    for (const [respond, status, message] of cases) {
      const { client } = clientWith(respond)

      await assert.rejects(
        client.compareCommits('o', 'r', 'main', SHA_B),
        (error) =>
          error instanceof AppError && error.status === status && message.test(error.message),
        String(message),
      )
    }
  })

  test('reports a rate limit with a wait time, and never the token', async () => {
    const { client } = clientWith(() => json({}, 429, { 'retry-after': '90' }))

    await assert.rejects(client.compareCommits('o', 'r', 'main', SHA_B), (error) => {
      assert.equal(error.retryAfterSeconds, 90)
      assert.ok(!error.message.includes(FAKE_TOKEN))

      return true
    })
    assert.ok(client.getRateLimit().blockedUntil > Date.now())
  })

  test('reports network failures and timeouts', async () => {
    const offline = createGitHubClient({
      fetchImpl: async () => {
        throw new TypeError('connect ECONNREFUSED')
      },
    })
    const slow = createGitHubClient({
      timeoutMs: 20,
      fetchImpl: (url, { signal }) =>
        new Promise((resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    })

    await assert.rejects(offline.compareCommits('o', 'r', 'main', SHA_B), {
      status: 502,
      message: /Could not reach GitHub/,
    })
    await assert.rejects(slow.compareCommits('o', 'r', 'main', SHA_B), {
      status: 504,
      message: /timed out/,
    })
  })

  test('rejects malformed replies', async () => {
    const broken = [
      null,
      [],
      {},
      compareBody([], { status: 'sideways' }),
      compareBody([], { ahead_by: -1 }),
      compareBody([], { ahead_by: 1.5 }),
      compareBody([], { total_commits: '2' }),
      compareBody([], { base_commit: {} }),
      compareBody([], { base_commit: { sha: 'not-a-sha' } }),
      compareBody([], { merge_base_commit: { sha: 'zz' } }),
      compareBody('files'),
      compareBody([null]),
      compareBody([{ filename: 'a.js' }]),
      compareBody([{ filename: 7, status: 'added' }]),
      compareBody([rawFile('a.js', 'renamed', { previous_filename: 5 })]),
      compareBody([rawFile('a.js', 'added', { additions: 'x' })]),
    ]

    for (const body of broken) {
      const { client } = clientWith(() => json(body))

      await assert.rejects(
        client.compareCommits('o', 'r', 'main', SHA_B),
        { status: 502, message: /invalid response/ },
        JSON.stringify(body)?.slice(0, 60),
      )
    }
  })

  test('refuses empty references and page numbers', async () => {
    const { client, calls } = clientWith(() => json(compareBody([])))

    for (const args of [
      ['', SHA_B],
      ['main', ''],
      [undefined, SHA_B],
      ['main', 5],
    ]) {
      await assert.rejects(client.compareCommits('o', 'r', ...args), { status: 502 })
    }

    await assert.rejects(client.compareCommits('o', 'r', 'main', SHA_B, 0), { status: 502 })
    await assert.rejects(client.compareCommits('o', 'r', 'main', SHA_B, 1.5), { status: 502 })
    assert.equal(calls.length, 0)
  })
})

describe('compare service', () => {
  const names = (count, prefix = 'f') => Array.from({ length: count }, (_, i) => `${prefix}${i}.js`)

  /** A GitHub stand-in whose compareCommits answers with a list of files per page. */
  function fakeGithub(pages, { blockedUntil = null } = {}) {
    const calls = []

    return {
      calls,
      getRateLimit: () => ({ remaining: null, reset: null, blockedUntil }),
      async compareCommits(owner, repo, base, head, page) {
        calls.push({ owner, repo, base, head, page })

        return {
          status: 'ahead',
          aheadBy: 1,
          behindBy: 0,
          totalCommits: 1,
          baseSha: SHA_A,
          mergeBaseSha: SHA_A,
          files: (pages[page - 1] ?? []).map((filename) => file(filename)),
        }
      },
    }
  }

  const run = (github) =>
    createGitCompareService({ github }).compare({
      owner: 'o',
      repo: 'r',
      base: 'main',
      headSha: SHA_B,
    })

  test('makes one request when a single page holds everything', async () => {
    const github = fakeGithub([names(5)])
    const result = await run(github)

    assert.equal(github.calls.length, 1)
    assert.equal(result.changes.length, 5)
    assert.equal(result.isTruncated, false)
    assert.deepEqual(github.calls[0], { owner: 'o', repo: 'r', base: 'main', head: SHA_B, page: 1 })
  })

  test('reads further pages while they are full and add new files', async () => {
    const github = fakeGithub([names(100, 'a'), names(100, 'b'), names(20, 'c')])
    const result = await run(github)

    assert.equal(github.calls.length, 3)
    assert.equal(result.changes.length, 220)
    assert.equal(result.isTruncated, false)
  })

  test('stops when a later page repeats files or adds nothing', async () => {
    const same = names(100)
    const github = fakeGithub([same, same, same])
    const result = await run(github)

    assert.equal(github.calls.length, 2)
    assert.equal(result.changes.length, 100)
  })

  test('marks a list of 300 files as possibly cut short, because GitHub stops there', async () => {
    const result = await run(fakeGithub([names(100, 'a'), names(100, 'b'), names(100, 'c')]))

    assert.equal(result.changes.length, MAX_COMPARE_FILES)
    assert.equal(result.isTruncated, true)

    const single = await run(fakeGithub([names(300)]))

    assert.equal(single.isTruncated, true)
  })

  test('never asks for more than three pages', async () => {
    const github = fakeGithub([names(100, 'a'), names(100, 'b'), names(100, 'c'), names(100, 'd')])

    await run(github)
    assert.equal(github.calls.length, 3)
  })

  test('passes the comparison facts through', async () => {
    const result = await run(fakeGithub([[]]))

    assert.deepEqual(
      [
        result.status,
        result.aheadBy,
        result.behindBy,
        result.totalCommits,
        result.baseSha,
        result.mergeBaseSha,
      ],
      ['ahead', 1, 0, 1, SHA_A, SHA_A],
    )
  })

  test('does not contact GitHub again while it asks for a wait', async () => {
    const github = fakeGithub([[]], { blockedUntil: Date.now() + 90_000 })

    await assert.rejects(run(github), (error) => {
      assert.equal(error.status, 429)
      assert.ok(error.retryAfterSeconds >= 89 && error.retryAfterSeconds <= 90)
      assert.match(error.message, /2 minutes/)

      return true
    })
    assert.equal(github.calls.length, 0)
  })

  test('lets errors from GitHub through unchanged', async () => {
    const failure = new AppError(502, 'GitHub is having problems right now. Try again later.')
    const github = {
      getRateLimit: () => ({ blockedUntil: null }),
      compareCommits: async () => {
        throw failure
      },
    }

    await assert.rejects(run(github), (error) => error === failure)
  })

  test('counts unusable entries without failing', async () => {
    const github = fakeGithub([['ok.js', '../bad.js']])
    const result = await run(github)

    assert.deepEqual(
      result.changes.map((c) => c.path),
      ['ok.js'],
    )
    assert.equal(result.invalidPathCount, 1)
  })
})