/*
 * A small, high-confidence secret check based on text patterns.
 * It is not a complete scanner: a file that passes may still contain secrets,
 * and example values that look real are flagged too.
 */
const SECRET_PATTERNS = [
  {
    category: 'private-key',
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
  },
  {
    category: 'github-token',
    // ghs_ installation tokens can be long and contain dots, hyphens and underscores.
    pattern:
      /(?<![A-Za-z0-9])(?:gh[pour]_[A-Za-z0-9]{36,}|ghs_[A-Za-z0-9._-]{36,}|github_pat_[A-Za-z0-9_]{22,})/,
  },
  {
    category: 'aws-access-key-id',
    pattern: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/,
  },
  {
    category: 'slack-token',
    pattern: /(?<![A-Za-z0-9])(?:xox[abeoprs]|xapp)-[A-Za-z0-9-]{10,}/,
  },
  {
    category: 'stripe-secret-key',
    pattern: /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  },
  {
    category: 'google-api-key',
    pattern: /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/,
  },
]

/**
 * Returns the categories of suspected secrets found in the text.
 * The matched values are deliberately never returned or logged.
 */
export function scanForSecrets(text) {
  return SECRET_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(
    ({ category }) => category,
  )
}