import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  MAX_FILE_SIZE_BYTES,
  MAX_SELECTED_FILES,
  selectRepositoryFiles,
} from '../src/services/repository.service.js'

const blob = (path, overrides = {}) => ({
  path,
  type: 'blob',
  mode: '100644',
  sha: `sha-${path}`,
  size: 10,
  ...overrides,
})

const paths = (result) => result.files.map((file) => file.path)

describe('selectRepositoryFiles', () => {
  test('selects supported source files and skips other extensions', () => {
    const supported = ['a.js', 'b.jsx', 'c.mjs', 'd.cjs', 'e.ts', 'f.tsx']
    const result = selectRepositoryFiles(
      [...supported, 'g.py', 'h.json', 'i.css', 'Makefile'].map((path) => blob(path)),
    )

    assert.deepEqual(paths(result), supported)
    assert.equal(result.skippedUnsupportedCount, 4)
    assert.ok(result.files.every((file) => file.category === 'source'))
  })

  test('returns the documented metadata for each file', () => {
    const result = selectRepositoryFiles([blob('src/App.jsx', { size: 1234, sha: 'abc' })])

    assert.deepEqual(result.files, [
      { path: 'src/App.jsx', sha: 'abc', size: 1234, extension: '.jsx', category: 'source' },
    ])
  })

  test('categorizes configuration and README files', () => {
    const result = selectRepositoryFiles(
      ['package.json', 'tsconfig.json', 'jsconfig.json', 'README.md', 'docs/README'].map((path) =>
        blob(path),
      ),
    )

    assert.deepEqual(
      result.files.map((file) => file.category),
      ['config', 'config', 'config', 'documentation', 'documentation'],
    )
  })

  test('skips excluded directories at any depth', () => {
    const directories = [
      'node_modules', '.git', 'dist', 'build', 'coverage', '.next',
      '.nuxt', '.turbo', 'vendor', 'out', 'target', '.cache',
    ]
    const result = selectRepositoryFiles([
      ...directories.map((name) => blob(`${name}/index.js`)),
      blob('packages/web/node_modules/x/index.js'),
      blob('src/builder/index.js'),
      blob('src/build.js'),
    ])

    assert.deepEqual(paths(result), ['src/builder/index.js', 'src/build.js'])
    assert.equal(result.skippedExcludedPathCount, directories.length + 1)
  })

  test('skips sensitive and unnecessary files', () => {
    const excluded = [
      '.env', '.env.local', 'config/.env.production', '.env.js', 'cert.pem', 'server.KEY',
      'store.p12', 'tls.crt', 'id_rsa', 'Gemfile.lock', 'package-lock.json',
      'pnpm-lock.yaml', 'yarn.lock', 'app.js.map',
    ]
    const result = selectRepositoryFiles(excluded.map((path) => blob(path)))

    assert.deepEqual(result.files, [])
    assert.equal(result.skippedExcludedFileCount, excluded.length)
  })

  test('applies the 256 KB size limit', () => {
    const result = selectRepositoryFiles([
      blob('limit.js', { size: MAX_FILE_SIZE_BYTES }),
      blob('large.js', { size: MAX_FILE_SIZE_BYTES + 1 }),
    ])

    assert.deepEqual(paths(result), ['limit.js'])
    assert.equal(result.skippedTooLargeCount, 1)
  })

  test('skips symbolic links and submodules and ignores directories', () => {
    const result = selectRepositoryFiles([
      { path: 'src', type: 'tree', mode: '040000', sha: 'dir' },
      blob('link.js', { mode: '120000' }),
      { path: 'library', type: 'commit', mode: '160000', sha: 'submodule' },
      blob('run.js', { mode: '100755' }),
    ])

    assert.deepEqual(paths(result), ['run.js'])
    assert.equal(result.skippedNonRegularCount, 2)
  })

  test('does not report the limit at exactly the maximum', () => {
    const tree = Array.from({ length: MAX_SELECTED_FILES }, (_, i) => blob(`f${i}.js`))
    const result = selectRepositoryFiles(tree)

    assert.equal(result.includedFileCount, MAX_SELECTED_FILES)
    assert.equal(result.fileLimitReached, false)
  })

  test('limits the selection and keeps root config and README files', () => {
    const tree = [
      ...Array.from({ length: MAX_SELECTED_FILES + 5 }, (_, i) => blob(`lib/f${i}.js`)),
      blob('package.json'),
      blob('README.md'),
    ]
    const result = selectRepositoryFiles(tree)

    assert.equal(result.includedFileCount, MAX_SELECTED_FILES)
    assert.equal(result.skippedOverLimitCount, 7)
    assert.equal(result.fileLimitReached, true)
    assert.deepEqual(paths(result).slice(0, 3), ['package.json', 'README.md', 'lib/f0.js'])
  })
})