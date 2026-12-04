import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  createModuleResolver,
  isRelativeSpecifier,
  joinRepositoryPath,
} from '../src/services/module-resolver.js'

/** Resolves one specifier against a list of repository paths. */
const resolve = (paths, importer, specifier) =>
  createModuleResolver(paths).resolve(importer, specifier)

function assertTarget(paths, importer, specifier, target) {
  assert.deepEqual(resolve(paths, importer, specifier), { resolutionStatus: 'resolved', target })
}

function assertUnresolved(paths, importer, specifier, reason) {
  const result = resolve(paths, importer, specifier)

  assert.equal(result.resolutionStatus, 'unresolved_local', specifier)
  assert.equal(result.reason, reason, specifier)
  assert.equal(result.target, undefined)
}

describe('repository paths', () => {
  test('joins relative specifiers with forward slashes', () => {
    assert.equal(joinRepositoryPath('src/app/a.js', './b'), 'src/app/b')
    assert.equal(joinRepositoryPath('src/app/a.js', '../lib/b'), 'src/lib/b')
    assert.equal(joinRepositoryPath('src/app/a.js', './x/.//../b'), 'src/app/b')
    assert.equal(joinRepositoryPath('src/app/a.js', '../..'), '')
    assert.equal(joinRepositoryPath('a.js', './b'), 'b')
  })

  test('returns null for a path above the repository root', () => {
    assert.equal(joinRepositoryPath('a.js', '../b'), null)
    assert.equal(joinRepositoryPath('src/a.js', '../../b'), null)
    assert.equal(joinRepositoryPath('src/a.js', './../x/../../../src/a.js'), null)
  })

  test('recognizes relative specifiers', () => {
    for (const specifier of ['.', '..', './a', '../a', './', '../../a']) {
      assert.ok(isRelativeSpecifier(specifier), specifier)
    }
    for (const specifier of ['a', '.a', '..a', '/a', '@/a', '', '.\\a']) {
      assert.ok(!isRelativeSpecifier(specifier), specifier)
    }
  })
})

describe('local resolution', () => {
  const paths = [
    'index.js',
    'src/main.js',
    'src/module.js',
    'src/components/Button.jsx',
    'src/utils/index.js',
    'lib/helper.mjs',
    'lib/legacy.cjs',
    'lib/types.d.ts',
  ]

  test('resolves sibling and parent-directory imports', () => {
    assertTarget(paths, 'src/main.js', './module', 'src/module.js')
    assertTarget(paths, 'src/components/Button.jsx', '../module', 'src/module.js')
    assertTarget(paths, 'src/main.js', './components/Button', 'src/components/Button.jsx')
    assertTarget(paths, 'src/main.js', '../lib/helper', 'lib/helper.mjs')
  })

  test('resolves a specifier with an exact extension', () => {
    assertTarget(paths, 'src/main.js', './utils/index.js', 'src/utils/index.js')
    assertTarget(paths, 'src/main.js', '../lib/legacy.cjs', 'lib/legacy.cjs')
    assertTarget(paths, 'src/main.js', '../lib/types.d.ts', 'lib/types.d.ts')
    assertTarget(['a.js', 'package.json'], 'a.js', './package.json', 'package.json')
  })

  test('resolves every supported extension without it being written', () => {
    for (const extension of ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.d.ts']) {
      assertTarget(['a.js', `x${extension}`], 'a.js', './x', `x${extension}`)
    }
    assertTarget(['a.ts', 'user.service.ts'], 'a.ts', './user.service', 'user.service.ts')
  })

  test('uses a documented candidate order that depends on the importer', () => {
    const both = ['a.js', 'a.ts', 'x.d.ts', 'x.tsx', 'x.ts', 'x.jsx', 'x.js']

    assertTarget(both, 'a.js', './x', 'x.js')
    assertTarget(both, 'a.ts', './x', 'x.ts')
    assertTarget(['a.ts', 'x.js', 'x.d.ts'], 'a.ts', './x', 'x.d.ts')
    assertTarget([...both].reverse(), 'a.js', './x', 'x.js')
  })

  test('prefers an exact file over added extensions', () => {
    assertTarget(['a.js', 'x', 'x.js'], 'a.js', './x', 'x')
    assertTarget(['a.ts', 'x.js', 'x.ts'], 'a.ts', './x.js', 'x.js')
  })

  test('resolves index files, preferring a file over a directory', () => {
    assertTarget(paths, 'src/main.js', './utils', 'src/utils/index.js')
    assertTarget(['a.ts', 'ui/index.tsx'], 'a.ts', './ui', 'ui/index.tsx')
    assertTarget(['a.js', 'ui.js', 'ui/index.js'], 'a.js', './ui', 'ui.js')
  })

  test('treats ".", ".." and a trailing slash as directories', () => {
    const tree = ['index.js', 'ui.js', 'ui/index.js', 'ui/deep/file.js']

    assertTarget(tree, 'ui.js', './ui/', 'ui/index.js')
    assertTarget(tree, 'ui/other.js', '.', 'ui/index.js')
    assertTarget(tree, 'ui/deep/file.js', '..', 'ui/index.js')
    assertTarget(tree, 'ui.js', '.', 'index.js')
    assertTarget(tree, 'ui/index.js', '..', 'index.js')
  })

  test('can resolve a file to itself', () => {
    assertTarget(['index.js'], 'index.js', '.', 'index.js')
    assertTarget(['src/a.js'], 'src/a.js', './a', 'src/a.js')
  })

  test('matches case sensitively', () => {
    assertUnresolved(paths, 'src/main.js', './Module', 'not_found')
    assertUnresolved(paths, 'src/main.js', './components/button', 'not_found')
    assertUnresolved(paths, 'src/main.js', './Utils', 'not_found')
    assertUnresolved(paths, 'src/main.js', './Module.js', 'not_found')
    assertUnresolved(paths, 'src/main.js', './utils/Index.js', 'not_found')
  })

  test('never resolves outside the repository root', () => {
    assertUnresolved(paths, 'index.js', '../index', 'outside_repository')
    assertUnresolved(paths, 'src/main.js', '../../src/module', 'outside_repository')
    assertUnresolved(paths, 'src/main.js', './../../../../etc/passwd', 'outside_repository')
  })

  test('uses only the listed paths, never the filesystem', () => {
    // These files exist on disk next to this test, but are not in the list.
    assertUnresolved(['test/a.js'], 'test/a.js', './module-resolver.test.js', 'not_found')
    assertUnresolved(['a.js'], 'a.js', './package.json', 'not_found')
  })

  test('handles path names that are special in JavaScript objects', () => {
    assertTarget(['a.js', '__proto__.js'], 'a.js', './__proto__', '__proto__.js')
    assertUnresolved(['a.js'], 'a.js', './constructor', 'not_found')
  })

  test('explains imports that cannot be resolved', () => {
    assertUnresolved(paths, 'src/main.js', './missing', 'not_found')
    assertUnresolved(paths, 'src/main.js', './styles.css', 'unsupported_file_type')
    assertUnresolved(paths, 'src/main.js', './logo.svg?url', 'query_suffix_not_supported')
    assertUnresolved(paths, 'src/main.js', `./${'a'.repeat(498)}…`, 'specifier_truncated')
  })
})

describe('TypeScript source convention', () => {
  test('maps a .js import to a .ts, .tsx or .d.ts file', () => {
    assertTarget(['a.ts', 'x.ts'], 'a.ts', './x.js', 'x.ts')
    assertTarget(['a.tsx', 'x.tsx'], 'a.tsx', './x.js', 'x.tsx')
    assertTarget(['a.ts', 'x.d.ts'], 'a.ts', './x.js', 'x.d.ts')
    assertTarget(['a.d.ts', 'x.ts', 'x.d.ts'], 'a.d.ts', './x.js', 'x.ts')
    assertTarget(['a.ts', 'x.tsx'], 'a.ts', './x.jsx', 'x.tsx')
    assertTarget(['a.ts', 'd/index.ts'], 'a.ts', './d/index.js', 'd/index.ts')
  })

  test('does not guess between .ts and .tsx', () => {
    assert.deepEqual(resolve(['a.ts', 'x.tsx', 'x.ts'], 'a.ts', './x.js'), {
      resolutionStatus: 'unresolved_local',
      reason: 'ambiguous',
      candidates: ['x.ts', 'x.tsx'],
    })
  })

  test('applies only to TypeScript importers', () => {
    assertUnresolved(['a.js', 'x.ts'], 'a.js', './x.js', 'not_found')
  })

  test('does not map other extensions', () => {
    assertUnresolved(['a.ts', 'x.ts'], 'a.ts', './x.mjs', 'not_found')
    assertUnresolved(['a.ts', 'x.ts'], 'a.ts', './x.jsx', 'not_found')
  })
})

describe('other specifiers', () => {
  const describeSpecifier = (specifier) => {
    const result = resolve(['a.ts', 'react.ts', 'src/utils.ts'], 'a.ts', specifier)

    assert.equal(result.target, undefined, specifier)

    return [result.resolutionStatus, result.classification ?? result.reason]
  }

  test('identifies Node.js built-in modules', () => {
    for (const specifier of ['node:path', 'path', 'fs/promises', 'node:test']) {
      assert.deepEqual(describeSpecifier(specifier), ['external', 'node_builtin'])
    }
  })

  test('does not claim that a bare specifier is a package', () => {
    for (const specifier of ['react', 'express', '@scope/package', 'src/utils', 'node:nothing']) {
      assert.deepEqual(describeSpecifier(specifier), [
        'external_or_unresolved_alias',
        'package_or_alias',
      ])
    }
  })

  test('reports alias patterns and subpath imports as unresolved aliases', () => {
    for (const [specifier, classification] of [
      ['@/utils', 'path_alias_pattern'],
      ['~/utils', 'path_alias_pattern'],
      ['#internal/utils', 'subpath_import'],
    ]) {
      assert.deepEqual(describeSpecifier(specifier), [
        'external_or_unresolved_alias',
        classification,
      ])
    }
  })

  test('identifies URLs and unsupported local forms', () => {
    assert.deepEqual(describeSpecifier('https://cdn.example/x.js'), ['external', 'url'])
    assert.deepEqual(describeSpecifier('/src/utils'), ['unresolved_local', 'absolute_path'])
    for (const specifier of ['', '.\\utils', 'file:///etc/passwd']) {
      assert.deepEqual(describeSpecifier(specifier), ['unresolved_local', 'unsupported_specifier'])
    }
  })

  test('does not guess non-literal specifiers', () => {
    for (const specifier of [null, undefined]) {
      assert.deepEqual(resolve(['a.js'], 'a.js', specifier), {
        resolutionStatus: 'unresolved_non_literal',
        reason: 'non_literal_specifier',
      })
    }
  })
})