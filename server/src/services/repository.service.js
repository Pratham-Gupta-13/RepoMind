import { posix } from 'node:path'
import { AppError } from '../utils/app-error.js'
import {
  isValidOwner,
  isValidRepositoryName,
  parseGitHubUrl,
} from '../utils/parse-github-url.js'
import { githubClient } from './github-api.service.js'
import { repositoryStore } from './repository-store.js'

export const MAX_TREE_ENTRIES = 20_000
export const MAX_SELECTED_FILES = 250
export const MAX_FILE_SIZE_BYTES = 256 * 1024

const SOURCE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'])
const CONFIG_FILES = new Set(['package.json', 'tsconfig.json', 'jsconfig.json'])
const DOCUMENTATION_FILES = new Set(['readme.md', 'readme'])

const EXCLUDED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  'vendor',
  'out',
  'target',
  '.cache',
])

// Sensitive or unnecessary files. These are matched against the lower-case file name.
const EXCLUDED_FILE_PATTERNS = [
  /^\.env(\..*)?$/, // environment files
  /\.(pem|key|p12|pfx|crt|cer|der)$/, // keys and certificates
  /^id_(rsa|dsa|ecdsa|ed25519)$/, // SSH private keys
  /\.lock$/, // includes yarn.lock
  /^(package-lock\.json|pnpm-lock\.yaml)$/,
  /\.map$/, // source maps
]

// Git file modes for regular files. 120000 is a symbolic link, 160000 a submodule.
const REGULAR_FILE_MODES = new Set(['100644', '100755'])

function categorize(fileName, extension) {
  if (CONFIG_FILES.has(fileName)) return 'config'
  if (DOCUMENTATION_FILES.has(fileName)) return 'documentation'
  if (SOURCE_EXTENSIONS.has(extension)) return 'source'
  return null
}

/**
 * Chooses which files from a recursive Git tree RepoMind will work with.
 * Every non-directory entry is either selected or counted under exactly one reason.
 */
export function selectRepositoryFiles(tree) {
  const eligible = []
  const skipped = {
    unsupported: 0,
    tooLarge: 0,
    excludedPath: 0,
    excludedFile: 0,
    nonRegular: 0,
  }

  for (const entry of tree) {
    if (entry.type === 'tree') continue

    const directories = entry.path.split('/')
    const fileName = directories.pop().toLowerCase()

    if (directories.some((name) => EXCLUDED_DIRECTORIES.has(name.toLowerCase()))) {
      skipped.excludedPath += 1
      continue
    }

    if (entry.type !== 'blob' || !REGULAR_FILE_MODES.has(entry.mode)) {
      skipped.nonRegular += 1
      continue
    }

    if (EXCLUDED_FILE_PATTERNS.some((pattern) => pattern.test(fileName))) {
      skipped.excludedFile += 1
      continue
    }

    const extension = posix.extname(fileName)
    const category = categorize(fileName, extension)

    if (!category) {
      skipped.unsupported += 1
      continue
    }

    if (entry.size > MAX_FILE_SIZE_BYTES) {
      skipped.tooLarge += 1
      continue
    }

    eligible.push({
      path: entry.path,
      sha: entry.sha,
      size: entry.size,
      extension,
      category,
    })
  }

  // Root-level config and README files go first so the file limit cannot drop them.
  // The sort is stable, so all other files keep GitHub's order.
  const isRootSupportingFile = (file) =>
    file.category !== 'source' && !file.path.includes('/')

  eligible.sort(
    (a, b) => Number(isRootSupportingFile(b)) - Number(isRootSupportingFile(a)),
  )

  const files = eligible.slice(0, MAX_SELECTED_FILES)

  return {
    includedFileCount: files.length,
    skippedUnsupportedCount: skipped.unsupported,
    skippedTooLargeCount: skipped.tooLarge,
    skippedExcludedPathCount: skipped.excludedPath,
    skippedExcludedFileCount: skipped.excludedFile,
    skippedNonRegularCount: skipped.nonRegular,
    skippedOverLimitCount: eligible.length - files.length,
    fileLimitReached: eligible.length > files.length,
    files,
  }
}

function repositoryTooLarge(reason) {
  return new AppError(
    422,
    `Repository is too large to inspect: ${reason}. Partial inspection is not supported in this module.`,
  )
}

export function createRepositoryService({ github, store }) {
  return {
    async connect(repositoryUrl) {
      const requested = parseGitHubUrl(repositoryUrl)

      // The three GitHub requests run one after another; each needs the previous result.
      const metadata = await github.getRepository(requested.owner, requested.repo)

      if (metadata.private) {
        throw new AppError(404, 'Repository not found, or it is not publicly accessible.')
      }

      const owner = metadata.owner.login
      const repo = metadata.name

      if (!isValidOwner(owner) || !isValidRepositoryName(repo)) {
        throw new AppError(502, 'GitHub returned an invalid response. Try again later.')
      }

      const commitSha = await github.getBranchCommitSha(owner, repo, metadata.default_branch)
      const tree = await github.getRecursiveTree(owner, repo, commitSha)

      if (tree.truncated) {
        throw repositoryTooLarge('GitHub could not return its complete file tree')
      }

      if (tree.tree.length > MAX_TREE_ENTRIES) {
        throw repositoryTooLarge(
          `its file tree has more than ${MAX_TREE_ENTRIES.toLocaleString('en-US')} entries`,
        )
      }

      return store.saveSnapshot({
        repository: {
          fullName: metadata.full_name,
          owner,
          name: repo,
          description: metadata.description ?? null,
          htmlUrl: metadata.html_url,
          defaultBranch: metadata.default_branch,
          latestCommitSha: commitSha,
          language: metadata.language ?? null,
          stars: metadata.stargazers_count ?? 0,
          updatedAt: metadata.updated_at ?? null,
        },
        scan: {
          totalTreeEntries: tree.tree.length,
          ...selectRepositoryFiles(tree.tree),
        },
        // Kept for later modules; not part of the API response.
        details: {
          sizeKb: metadata.size ?? null,
          treeSha: tree.sha,
        },
      })
    },

    async getById(id) {
      const snapshot = await store.getSnapshot(id)

      if (!snapshot) {
        throw new AppError(404, 'Repository not found or expired. Connect it again.')
      }

      return snapshot
    },
  }
}

export const repositoryService = createRepositoryService({
  github: githubClient,
  store: repositoryStore,
})