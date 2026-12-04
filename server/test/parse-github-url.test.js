import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parseGitHubUrl } from '../src/utils/parse-github-url.js'

const expected = { owner: 'octocat', repo: 'Hello-World' }

function assertRejected(input, message) {
  assert.throws(
    () => parseGitHubUrl(input),
    (error) => error.status === 400 && message.test(error.message),
    `expected ${JSON.stringify(input)} to be rejected`,
  )
}

describe('parseGitHubUrl', () => {
  test('accepts a repository URL', () => {
    assert.deepEqual(parseGitHubUrl('https://github.com/octocat/Hello-World'), expected)
  })

  test('accepts a trailing slash', () => {
    assert.deepEqual(parseGitHubUrl('https://github.com/octocat/Hello-World/'), expected)
  })

  test('removes a .git suffix', () => {
    assert.deepEqual(parseGitHubUrl('https://github.com/octocat/Hello-World.git'), expected)
  })

  test('trims surrounding spaces and allows dots and underscores', () => {
    assert.deepEqual(parseGitHubUrl('  https://github.com/a-b/my_repo.js  '), {
      owner: 'a-b',
      repo: 'my_repo.js',
    })
  })

  test('rejects empty and non-string input', () => {
    for (const input of ['', '   ', undefined, null, 42, {}]) {
      assertRejected(input, /Enter a GitHub repository URL/)
    }
  })

  test('rejects malformed URLs', () => {
    for (const input of [
      'not a url',
      'github.com/octocat/Hello-World',
      'https:github.com/octocat/Hello-World',
      'https://',
      'https://github.com',
      'https://github.com/octocat',
      'https://github.com//Hello-World',
      'https://github.com/octocat/Hello-World//',
      'https://github.com\\octocat\\Hello-World',
    ]) {
      assert.throws(() => parseGitHubUrl(input), { status: 400 }, input)
    }
  })

  test('rejects non-HTTPS URLs', () => {
    for (const input of [
      'http://github.com/octocat/Hello-World',
      'git@github.com:octocat/Hello-World.git',
      'ssh://github.com/octocat/Hello-World',
    ]) {
      assertRejected(input, /HTTPS|spaces/)
    }
  })

  test('rejects other hosts', () => {
    for (const input of [
      'https://gitlab.com/octocat/Hello-World',
      'https://www.github.com/octocat/Hello-World',
      'https://api.github.com/octocat/Hello-World',
      'https://github.com:443/octocat/Hello-World',
      'https://127.0.0.1/octocat/Hello-World',
    ]) {
      assertRejected(input, /Only repositories on github\.com/)
    }
  })

  test('rejects github.com.evil.example', () => {
    assertRejected('https://github.com.evil.example/octocat/Hello-World', /github\.com/)
  })

  test('rejects credentials', () => {
    assertRejected('https://user:pass@github.com/octocat/Hello-World', /username or password/)
    assertRejected('https://github.com@evil.example/octocat/Hello-World', /username or password/)
  })

  test('rejects extra path segments', () => {
    assertRejected('https://github.com/octocat/Hello-World/tree/main', /extra paths/)
  })

  test('rejects query strings and fragments, even empty ones', () => {
    for (const suffix of ['?tab=readme', '#readme', '?', '#']) {
      assertRejected(`https://github.com/octocat/Hello-World${suffix}`, /query string or fragment/)
    }
  })

  test('rejects invalid owner and repository values', () => {
    for (const path of [
      '-owner/repo',
      'own_er/repo',
      `${'a'.repeat(40)}/repo`,
      'owner/..',
      'owner/.',
      'owner/.git',
      'owner/repo.git.git',
      'owner/re%2Fpo',
      'owner/re$po',
      `owner/${'r'.repeat(101)}`,
    ]) {
      assert.throws(() => parseGitHubUrl(`https://github.com/${path}`), { status: 400 }, path)
    }
  })
})