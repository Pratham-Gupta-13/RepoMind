import { isBuiltin } from 'node:module'

// Candidate order for a specifier without an exact match. It depends on the importer.
export const JAVASCRIPT_EXTENSION_ORDER = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.d.ts']
export const TYPESCRIPT_EXTENSION_ORDER = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs']

// TypeScript source often imports the JavaScript file that the compiler will produce.
// Each group is tried in turn; two matches within one group are ambiguous.
const TYPESCRIPT_SUBSTITUTIONS = {
  '.js': [['.ts', '.tsx'], ['.d.ts']],
  '.jsx': [['.tsx']],
}

const ASSET_PATTERN =
  /\.(css|scss|sass|less|styl|svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|wav|pdf|txt|html?|ya?ml|toml|graphql|gql|wasm|node|vue|svelte)$/i

const TRUNCATION_MARK = '…'
const MAX_SPECIFIER_LENGTH = 500

const isTypeScript = (path) => /\.tsx?$/i.test(path)

/** True for "./x", "../x", "." and "..". */
export function isRelativeSpecifier(specifier) {
  return /^\.\.?(\/|$)/.test(specifier)
}

/**
 * Joins a relative specifier to the importer's directory. Returns null if the
 * result would be outside the repository. The root directory is "".
 */
export function joinRepositoryPath(importerPath, specifier) {
  const segments = importerPath.split('/').slice(0, -1)

  for (const segment of specifier.split('/')) {
    if (segment === '' || segment === '.') continue

    if (segment === '..') {
      if (segments.length === 0) return null
      segments.pop()
    } else {
      segments.push(segment)
    }
  }

  return segments.join('/')
}

/** Describes a specifier that is not a relative path. */
function classifyOtherSpecifier(specifier) {
  const external = (classification) => ({ resolutionStatus: 'external', classification })
  const uncertain = (classification) => ({
    resolutionStatus: 'external_or_unresolved_alias',
    classification,
  })
  const unsupported = (reason) => ({ resolutionStatus: 'unresolved_local', reason })

  if (isBuiltin(specifier)) return external('node_builtin')
  if (specifier.startsWith('/')) return unsupported('absolute_path')
  if (specifier === '' || specifier.startsWith('.\\') || specifier.startsWith('..\\')) {
    return unsupported('unsupported_specifier')
  }
  if (/^file:/i.test(specifier)) return unsupported('unsupported_specifier')
  if (/^(https?:|data:)/i.test(specifier)) return external('url')
  if (specifier.startsWith('#')) return uncertain('subpath_import')
  // "@/x" and "~/x" are not valid package names; they are usually path aliases.
  if (/^(@\/|~)/.test(specifier)) return uncertain('path_alias_pattern')

  // This may be an installed package or a tsconfig/jsconfig path alias.
  return uncertain('package_or_alias')
}

/**
 * Returns resolve(importerPath, specifier) for a fixed set of repository paths.
 * Matching is case sensitive.
 */
export function createModuleResolver(repositoryPaths) {
  const paths = new Set(repositoryPaths)
  const found = (target) => ({ resolutionStatus: 'resolved', target })
  const notResolved = (reason, details) => ({
    resolutionStatus: 'unresolved_local',
    reason,
    ...details,
  })

  /** The first existing path made of base + each extension, in order. */
  const firstExisting = (base, extensions) =>
    extensions.map((extension) => base + extension).find((candidate) => paths.has(candidate))

  function resolveRelative(importerPath, specifier) {
    const base = joinRepositoryPath(importerPath, specifier)

    if (base === null) return notResolved('outside_repository')

    // "./dir/", "." and ".." name a directory, so only its index file can match.
    const isDirectory = base === '' || /(^|\/)\.{0,2}$/.test(specifier)

    if (!isDirectory) {
      // 1. The exact path.
      if (paths.has(base)) return found(base)

      // 2. TypeScript importers: "./x.js" may mean x.ts, x.tsx or x.d.ts.
      const written = /\.jsx?$/.exec(base)?.[0]

      if (written && isTypeScript(importerPath)) {
        const stem = base.slice(0, -written.length)

        for (const group of TYPESCRIPT_SUBSTITUTIONS[written]) {
          const matches = group.map((ext) => stem + ext).filter((path) => paths.has(path))

          if (matches.length === 1) return found(matches[0])
          if (matches.length > 1) return notResolved('ambiguous', { candidates: matches })
        }
      }
    }

    const order = isTypeScript(importerPath)
      ? TYPESCRIPT_EXTENSION_ORDER
      : JAVASCRIPT_EXTENSION_ORDER
    const target =
      // 3. The path with an extension added.
      (isDirectory ? undefined : firstExisting(base, order)) ??
      // 4. An index file in a directory with that path.
      firstExisting(base === '' ? 'index' : `${base}/index`, order)

    if (target) return found(target)

    if (specifier.length > MAX_SPECIFIER_LENGTH && specifier.endsWith(TRUNCATION_MARK)) {
      return notResolved('specifier_truncated')
    }
    if (specifier.includes('?')) return notResolved('query_suffix_not_supported')
    if (ASSET_PATTERN.test(specifier)) return notResolved('unsupported_file_type')

    return notResolved('not_found')
  }

  return {
    /**
     * Returns { resolutionStatus, target?, reason?, candidates?, classification? }.
     * resolutionStatus is "resolved", "unresolved_local", "unresolved_non_literal",
     * "external" or "external_or_unresolved_alias".
     */
    resolve(importerPath, specifier) {
      if (typeof specifier !== 'string') {
        return { resolutionStatus: 'unresolved_non_literal', reason: 'non_literal_specifier' }
      }

      return isRelativeSpecifier(specifier)
        ? resolveRelative(importerPath, specifier)
        : classifyOtherSpecifier(specifier)
    },
  }
}