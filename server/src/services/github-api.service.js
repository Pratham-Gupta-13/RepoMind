import { AppError } from '../utils/app-error.js'

const GITHUB_API_URL = 'https://api.github.com'
const REQUEST_TIMEOUT_MS = 10_000

const GITHUB_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2026-03-10',
  'User-Agent': 'RepoMind',
}

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const COMPARE_STATUSES = new Set(['ahead', 'behind', 'identical', 'diverged'])
// Used when GitHub reports a rate limit without saying how long to wait.
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 60

/**
 * Returns a usable token, or an empty string. The value is never logged.
 * Tokens are treated as opaque: only characters that cannot go in a header are refused.
 */
export function normalizeToken(value) {
  const token = typeof value === 'string' ? value.trim() : ''

  if (token && !/^[\x21-\x7e]+$/.test(token)) {
    console.warn('GITHUB_TOKEN is ignored because it contains spaces or invalid characters.')
    return ''
  }

  return token
}

/** Reads a numeric header, returning null when it is missing or not a number. */
function numericHeader(headers, name) {
  const value = headers.get(name)
  const number = Number(value)

  return value !== null && value !== '' && Number.isFinite(number) ? number : null
}

function invalidResponse() {
  return new AppError(502, 'GitHub returned an invalid response. Try again later.')
}

function emptyRepository() {
  return new AppError(
    422,
    'The repository has no commits on its default branch, so there is nothing to inspect.',
  )
}

function rateLimitError(headers) {
  const retryAfter = Number(headers.get('retry-after'))
  const reset = Number(headers.get('x-ratelimit-reset'))
  let seconds

  if (retryAfter > 0) {
    seconds = Math.ceil(retryAfter)
  } else if (headers.get('x-ratelimit-remaining') === '0' && reset > 0) {
    seconds = Math.max(1, Math.ceil(reset - Date.now() / 1000))
  }

  const minutes = seconds ? Math.ceil(seconds / 60) : null
  const wait = minutes
    ? `Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
    : 'Wait a few minutes, then try again.'

  return new AppError(429, `GitHub API rate limit reached. ${wait}`, {
    retryAfterSeconds: seconds,
  })
}

function errorForResponse(response, body) {
  const { status, headers } = response

  if (status === 401) {
    return new AppError(
      502,
      'GitHub rejected the server credentials. Check or remove GITHUB_TOKEN in server/.env, then restart the server.',
    )
  }

  if (status === 404) {
    return new AppError(404, 'Repository not found, or it is not publicly accessible.')
  }

  if (status === 403 || status === 429) {
    const isRateLimit =
      status === 429 ||
      headers.get('x-ratelimit-remaining') === '0' ||
      headers.has('retry-after') ||
      /rate limit/i.test(body)

    return isRateLimit
      ? rateLimitError(headers)
      : new AppError(403, 'GitHub restricted access to this repository.')
  }

  if (status === 451) {
    return new AppError(403, 'GitHub restricted access to this repository.')
  }

  if (status >= 500) {
    return new AppError(502, 'GitHub is having problems right now. Try again later.')
  }

  return new AppError(502, `GitHub returned an unexpected response (HTTP ${status}).`)
}

/**
 * Creates a client for the GitHub endpoints RepoMind reads.
 * Callers must pass an owner and repository name that have already been validated.
 * fetchImpl and timeoutMs can be replaced in tests.
 */
export function createGitHubClient({
  token,
  fetchImpl = (...args) => fetch(...args),
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const authToken = normalizeToken(token)
  const requestHeaders = authToken
    ? { ...GITHUB_HEADERS, Authorization: `Bearer ${authToken}` }
    : GITHUB_HEADERS

  // The latest rate-limit information GitHub sent to this client.
  const rateLimit = { remaining: null, reset: null, blockedUntil: null }

  async function request(path) {
    let response
    let body

    try {
      response = await fetchImpl(`${GITHUB_API_URL}${path}`, {
        headers: requestHeaders,
        // Redirects are refused so that requests never leave the fixed API host.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
      // The timeout also covers reading the body.
      body = await response.text()
    } catch (error) {
      if (error.name === 'TimeoutError') {
        throw new AppError(504, 'The request to GitHub timed out. Try again.')
      }

      throw new AppError(502, 'Could not reach GitHub. Check the network connection.')
    }

    const remaining = numericHeader(response.headers, 'x-ratelimit-remaining')
    const reset = numericHeader(response.headers, 'x-ratelimit-reset')

    if (remaining !== null) {
      Object.assign(rateLimit, { remaining, reset })
    }

    if (response.status >= 300 && response.status < 400) {
      throw new AppError(
        404,
        'This repository has moved. Open it on GitHub and use its current URL.',
      )
    }

    // GitHub answers 409 when a repository has no Git data yet.
    if (response.status === 409) {
      throw emptyRepository()
    }

    if (!response.ok) {
      const error = errorForResponse(response, body)

      if (error.status === 429) {
        const waitSeconds = error.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS
        rateLimit.blockedUntil = Date.now() + waitSeconds * 1000
      }

      throw error
    }

    try {
      return { data: JSON.parse(body), rateLimit: { remaining, reset } }
    } catch {
      throw invalidResponse()
    }
  }

  const repositoryPath = (owner, repo) =>
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`

  return {
    isAuthenticated: authToken !== '',

    getRateLimit() {
      return { ...rateLimit }
    },

    async getRepository(owner, repo) {
      const { data } = await request(repositoryPath(owner, repo))

      if (
        typeof data?.full_name !== 'string' ||
        typeof data.name !== 'string' ||
        typeof data.owner?.login !== 'string' ||
        typeof data.html_url !== 'string' ||
        typeof data.default_branch !== 'string' ||
        data.default_branch === '' ||
        typeof data.private !== 'boolean'
      ) {
        throw invalidResponse()
      }

      return data
    },

    async getBranchCommitSha(owner, repo, branch) {
      let data

      try {
        ;({ data } = await request(
          `${repositoryPath(owner, repo)}/branches/${encodeURIComponent(branch)}`,
        ))
      } catch (error) {
        // The repository was just found, so a missing branch means it has no commits.
        if (error.status === 404) {
          throw emptyRepository()
        }

        throw error
      }

      const sha = data?.commit?.sha

      if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
        throw invalidResponse()
      }

      return sha
    },

    async getRecursiveTree(owner, repo, commitSha) {
      const { data } = await request(
        `${repositoryPath(owner, repo)}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`,
      )

      const isValidEntry = (entry) =>
        typeof entry?.path === 'string' &&
        typeof entry.type === 'string' &&
        typeof entry.mode === 'string' &&
        typeof entry.sha === 'string' &&
        (entry.type !== 'blob' || Number.isInteger(entry.size))

      if (
        typeof data?.sha !== 'string' ||
        typeof data.truncated !== 'boolean' ||
        !Array.isArray(data.tree) ||
        !data.tree.every(isValidEntry)
      ) {
        throw invalidResponse()
      }

      return { sha: data.sha, tree: data.tree, truncated: data.truncated }
    },

    /**
     * Compares two Git references: the changes made on head since its common history
     * with base ("base...head"). base and head must be validated by the caller.
     * Only file names, statuses and line counts are kept; GitHub's diffs (the
     * "patch" fields) are dropped here and never stored.
     */
    async compareCommits(owner, repo, base, head, page = 1) {
      if (
        typeof base !== 'string' ||
        typeof head !== 'string' ||
        base === '' ||
        head === '' ||
        !Number.isInteger(page) ||
        page < 1
      ) {
        throw invalidResponse()
      }

      let result

      try {
        result = await request(
          `${repositoryPath(owner, repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=100&page=${page}`,
        )
      } catch (error) {
        // The repository was found earlier, so a "not found" means one of the references.
        // A 404 about a moved repository keeps its own message.
        if (error.status === 404 && /not found/i.test(error.message)) {
          throw new AppError(
            404,
            'GitHub could not find the base reference or the head commit in this repository.',
          )
        }

        // GitHub answers 422 when two references cannot be compared.
        if (error.status === 502 && /\(HTTP 422\)/.test(error.message)) {
          throw new AppError(
            422,
            'GitHub could not compare these references. They may share no history.',
          )
        }

        throw error
      }

      const { data } = result
      const isCount = (value) => Number.isInteger(value) && value >= 0
      const isFile = (file) =>
        typeof file?.filename === 'string' &&
        typeof file.status === 'string' &&
        (file.previous_filename === undefined || typeof file.previous_filename === 'string') &&
        (file.additions === undefined || isCount(file.additions)) &&
        (file.deletions === undefined || isCount(file.deletions))

      if (
        !COMPARE_STATUSES.has(data?.status) ||
        !isCount(data.ahead_by) ||
        !isCount(data.behind_by) ||
        !isCount(data.total_commits) ||
        typeof data.base_commit?.sha !== 'string' ||
        !SHA_PATTERN.test(data.base_commit.sha) ||
        typeof data.merge_base_commit?.sha !== 'string' ||
        !SHA_PATTERN.test(data.merge_base_commit.sha) ||
        (data.files !== undefined && (!Array.isArray(data.files) || !data.files.every(isFile)))
      ) {
        throw invalidResponse()
      }

      return {
        status: data.status,
        aheadBy: data.ahead_by,
        behindBy: data.behind_by,
        totalCommits: data.total_commits,
        baseSha: data.base_commit.sha.toLowerCase(),
        mergeBaseSha: data.merge_base_commit.sha.toLowerCase(),
        files: (data.files ?? []).map((file) => ({
          filename: file.filename,
          status: file.status,
          previousFilename: file.previous_filename ?? null,
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
        })),
        rateLimit: result.rateLimit,
      }
    },

    /** Returns the blob exactly as GitHub encodes it, plus the rate-limit headers. */
    async getBlob(owner, repo, sha) {
      if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
        throw invalidResponse()
      }

      let result

      try {
        result = await request(`${repositoryPath(owner, repo)}/git/blobs/${sha}`)
      } catch (error) {
        if (error.status === 404) {
          throw new AppError(
            404,
            'GitHub could not find a file. The repository may have been removed, moved or made private.',
          )
        }

        throw error
      }

      const { data } = result

      if (
        typeof data?.sha !== 'string' ||
        !Number.isInteger(data.size) ||
        typeof data.encoding !== 'string' ||
        typeof data.content !== 'string'
      ) {
        throw invalidResponse()
      }

      return {
        blob: {
          sha: data.sha,
          size: data.size,
          encoding: data.encoding,
          content: data.content,
        },
        rateLimit: result.rateLimit,
      }
    },
  }
}

// The one client the application uses. server.js loads .env before this module runs.
export const githubClient = createGitHubClient({ token: process.env.GITHUB_TOKEN })