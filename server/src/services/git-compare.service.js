import { AppError } from '../utils/app-error.js'
import { githubClient } from './github-api.service.js'

// GitHub lists at most 300 changed files for one comparison.
export const MAX_COMPARE_FILES = 300
const PAGE_SIZE = 100
const MAX_PAGES = 3
const MAX_REFERENCE_LENGTH = 200
const MAX_PATH_LENGTH = 1024
const FULL_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

// Plain code unit order, so that results do not depend on the server's locale.
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

const FILE_STATUSES = {
  added: 'added',
  removed: 'deleted',
  modified: 'modified',
  changed: 'modified',
  renamed: 'renamed',
  // A copy adds a new path; the file it was copied from is not changed.
  copied: 'added',
}

export const isFullSha = (value) => typeof value === 'string' && FULL_SHA_PATTERN.test(value)

/**
 * Checks a branch name, tag or commit SHA. Only a small set of characters is
 * accepted, which also rules out "user:branch" (another repository), "..." and
 * "~", "^", "@{" and "?" revision syntax. Returns the trimmed reference.
 */
export function parseReference(value, label) {
  const fail = (detail) => new AppError(400, `${label} ${detail}`)

  if (typeof value !== 'string' || value.trim() === '') {
    throw fail('is required. Enter a branch name, tag or commit SHA.')
  }

  const reference = value.trim()

  if (reference.length > MAX_REFERENCE_LENGTH) {
    throw fail(`is longer than ${MAX_REFERENCE_LENGTH} characters.`)
  }

  const isValid =
    /^[A-Za-z0-9._/-]+$/.test(reference) &&
    !/^[-./]/.test(reference) &&
    !/[/.]$/.test(reference) &&
    !reference.includes('..') &&
    !reference.includes('//') &&
    !reference.includes('/.') &&
    !reference.endsWith('.lock') &&
    !reference.includes('.lock/')

  if (!isValid) {
    throw fail(
      'is not a valid branch name, tag or commit SHA. Use letters, digits and . _ - / only.',
    )
  }

  return reference
}

/**
 * True for a safe repository-relative path in the form GitHub uses: forward
 * slashes, no leading or trailing slash, no empty, "." or ".." segment and no
 * control characters.
 */
export function isSafeRepositoryPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_LENGTH) {
    return false
  }

  if (/[\p{Cc}\p{Cf}\\\u2028\u2029]/u.test(path)) return false

  return path
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..' && segment !== '.git')
}

/**
 * Turns GitHub's file list into changes: { path, previousPath, status, additions,
 * deletions }, sorted by path. Status is "added", "modified", "deleted" or "renamed".
 */
export function normalizeChanges(files) {
  const changes = new Map()
  let invalidPathCount = 0
  let unknownStatusCount = 0

  for (const file of files) {
    if (file.status === 'unchanged') continue

    if (!isSafeRepositoryPath(file.filename)) {
      invalidPathCount += 1
      continue
    }

    let status = FILE_STATUSES[file.status]

    if (!status) {
      status = 'modified'
      unknownStatusCount += 1
    }

    let previousPath = null

    if (status === 'renamed') {
      if (isSafeRepositoryPath(file.previousFilename) && file.previousFilename !== file.filename) {
        previousPath = file.previousFilename
      } else {
        invalidPathCount += 1
      }
    }

    if (changes.has(file.filename)) continue

    changes.set(file.filename, {
      path: file.filename,
      previousPath,
      status,
      additions: file.additions,
      deletions: file.deletions,
    })
  }

  return {
    changes: [...changes.values()].sort((a, b) => compare(a.path, b.path)),
    invalidPathCount,
    unknownStatusCount,
  }
}

export function createGitCompareService({ github, now = Date.now }) {
  /** Refuses at once while GitHub has asked us to wait. */
  function assertNotBlocked() {
    const { blockedUntil } = github.getRateLimit()

    // GitHub already refused requests; do not send more until the wait is over.
    if (blockedUntil && blockedUntil > now()) {
      const seconds = Math.max(1, Math.ceil((blockedUntil - now()) / 1000))
      const minutes = Math.ceil(seconds / 60)

      throw new AppError(
        429,
        `GitHub API rate limit reached. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        { retryAfterSeconds: seconds },
      )
    }
  }

  return {
    assertNotBlocked,

    /**
     * Compares base with the head commit SHA of a repository. owner and repo come
     * from the stored snapshot, base from parseReference and headSha from the stored
     * snapshot too.
     */
    async compare({ owner, repo, base, headSha }) {
      assertNotBlocked()

      let first = null
      const files = new Map()

      // One request normally returns every file. Further pages are asked for only
      // when a page is full, because GitHub's paging of the file list is not documented
      // in detail; files that repeat are ignored.
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const result = await github.compareCommits(owner, repo, base, headSha, page)

        first ??= result
        let added = 0

        for (const file of result.files) {
          const key = `${file.status}\0${file.filename}\0${file.previousFilename}`

          if (!files.has(key)) {
            files.set(key, file)
            added += 1
          }
        }

        if (result.files.length < PAGE_SIZE || added === 0) break
      }

      const listed = [...files.values()]
      const isTruncated = listed.length >= MAX_COMPARE_FILES

      return {
        status: first.status,
        aheadBy: first.aheadBy,
        behindBy: first.behindBy,
        totalCommits: first.totalCommits,
        baseSha: first.baseSha,
        mergeBaseSha: first.mergeBaseSha,
        isTruncated,
        listedFileCount: Math.min(listed.length, MAX_COMPARE_FILES),
        ...normalizeChanges(listed.slice(0, MAX_COMPARE_FILES)),
      }
    },
  }
}

export const gitCompareService = createGitCompareService({ github: githubClient })