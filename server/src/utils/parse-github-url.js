import { AppError } from './app-error.js'

const MAX_URL_LENGTH = 300
const EXPECTED_FORMAT = 'https://github.com/OWNER/REPO'


const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/

const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/

export function isValidOwner(owner) {
  return typeof owner === 'string' && OWNER_PATTERN.test(owner)
}

export function isValidRepositoryName(repo) {
  return (
    typeof repo === 'string' &&
    REPO_PATTERN.test(repo) &&
    repo !== '.' &&
    repo !== '..' &&
    !repo.toLowerCase().endsWith('.git')
  )
}

function invalid(message) {
  return new AppError(400, message)
}


export function parseGitHubUrl(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw invalid('Enter a GitHub repository URL.')
  }

  const value = input.trim()

  if (value.length > MAX_URL_LENGTH) {
    throw invalid('The repository URL is too long.')
  }

  if (/[\s\\\p{Cc}]/u.test(value)) {
    throw invalid('The repository URL cannot contain spaces or backslashes.')
  }

  if (!/^https:\/\//i.test(value)) {
    throw invalid(`Only HTTPS URLs are supported. Use ${EXPECTED_FORMAT}.`)
  }


  if (value.includes('?') || value.includes('#')) {
    throw invalid('Remove the query string or fragment from the URL.')
  }

  const [authority, ...segments] = value.slice('https://'.length).split('/')

  if (authority.includes('@')) {
    throw invalid('The URL must not contain a username or password.')
  }

  if (authority.toLowerCase() !== 'github.com') {
    throw invalid('Only repositories on github.com are supported.')
  }


  if (segments.at(-1) === '') {
    segments.pop()
  }

  if (segments.length !== 2) {
    throw invalid(
      `Use the repository's main URL, ${EXPECTED_FORMAT}, without extra paths such as /tree/main.`,
    )
  }

  const [owner, rawRepo] = segments
  const repo = rawRepo.replace(/\.git$/i, '')

  if (!isValidOwner(owner)) {
    throw invalid('The repository owner in the URL is not a valid GitHub name.')
  }

  if (!isValidRepositoryName(repo)) {
    throw invalid('The repository name in the URL is not a valid GitHub name.')
  }

  return { owner, repo }
}