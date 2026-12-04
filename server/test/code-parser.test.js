// Extractor, parser service and analysis storage. No network request is made.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  extractStructure,
  getParserOptions,
  isSupportedSourcePath,
} from '../src/services/ast-extractor.js'
import { createCodeParserService, createWorkerRunner } from '../src/services/code-parser.service.js'
import { createFileContentService } from '../src/services/file-content.service.js'
import { createRepositoryStore } from '../src/services/repository-store.js'

const MARKER = 'UNIQUE_SOURCE_MARKER'
// Valid TypeScript that makes Babel backtrack for an extremely long time.
const SLOW_SOURCE = `x = ${'a < (b = '.repeat(40)}1${') > c'.repeat(40)}`

const lines = (...text) => text.join('\n')

function parseFile(filePath, ...source) {
  const result = extractStructure({ filePath, content: lines(...source) })

  assert.equal(result.parseStatus, 'parsed', JSON.stringify(result.error))

  return result
}

// Compact [type, name, startLine, endLine] rows.
const rows = (items) => items.map((i) => [i.type, i.name, i.startLine, i.endLine])
const names = (items) => items.map((i) => i.name)
const find = (items, name) => items.find((item) => item.name === name)

describe('language support', () => {
  test('selects supported extensions only', () => {
    for (const path of ['a.js', 'a.jsx', 'a.mjs', 'a.cjs', 'a.ts', 'a.tsx', 'a.d.ts', 'A.TSX']) {
      assert.ok(isSupportedSourcePath(path), path)
    }
    for (const path of ['package.json', 'README.md', 'README', 'a.js.map', 'a.mts', 'js']) {
      assert.ok(!isSupportedSourcePath(path), path)
    }
  })

  test('configures the parser from the extension', () => {
    const plugins = (path) => JSON.stringify(getParserOptions(path).plugins)

    assert.match(plugins('a.js'), /"jsx"/)
    assert.doesNotMatch(plugins('a.js'), /typescript/)
    assert.match(plugins('a.ts'), /typescript/)
    assert.doesNotMatch(plugins('a.ts'), /"jsx"/)
    assert.match(plugins('a.tsx'), /typescript.*jsx/)
    assert.match(plugins('a.d.ts'), /"dts":true/)
    assert.equal(getParserOptions('a.mjs').sourceType, 'module')
    assert.equal(getParserOptions('a.cjs').sourceType, 'script')
    assert.equal(getParserOptions('a.js').sourceType, 'unambiguous')
  })

  test('parses JavaScript, including CommonJS with a top-level return', () => {
    parseFile('a.js', '#!/usr/bin/env node', 'export const a = 1')
    parseFile('a.mjs', "import a from 'a'", 'await a()')
    parseFile('a.cjs', "const a = require('a')", 'if (!a) return', 'module.exports = a')
  })

  test('parses JSX in .js and .jsx files', () => {
    for (const path of ['App.jsx', 'App.js']) {
      const result = parseFile(
        path,
        'export default function App() {',
        '  return <List items={load()} />',
        '}',
      )

      assert.deepEqual(rows(result.calls), [['identifier_call', 'load', 2, 2]])
    }
  })

  test('parses TypeScript', () => {
    const result = parseFile(
      'user.ts',
      'interface User { id: number }',
      'export class Repo<T extends User> {',
      '  constructor(private readonly items: T[] = []) {}',
      '  find(id: number): T | undefined {',
      '    return this.items.find((item) => item.id === id) as T',
      '  }',
      '}',
      'const first = <const>[1]',
    )

    assert.deepEqual(names(result.declarations), ['Repo', 'constructor', 'find', 'first'])
    assert.equal(result.calls[0].name, 'this.items.find')
  })

  test('parses TSX', () => {
    const result = parseFile(
      'Card.tsx',
      "import type { Props } from './types'",
      'export const Card = <T,>({ title }: Props) => <h1>{format(title)}</h1>',
    )

    assert.equal(result.imports[0].typeOnly, true)
    assert.deepEqual(rows(result.declarations), [['arrow_function', 'Card', 2, 2]])
    assert.equal(result.calls[0].enclosingFunction, 'Card')
  })

  test('parses TypeScript declaration files', () => {
    const result = parseFile(
      'index.d.ts',
      'export declare function greet(name: string): void',
      'export declare class Greeter {',
      '  greet(): void',
      '}',
      'export interface Options {}',
      'export type Id = string',
      "declare module 'legacy' {",
      '  export const version: string',
      '}',
      'export as namespace Greetings',
    )

    assert.deepEqual(
      result.exports.map((e) => [e.name, e.declarationType, e.typeOnly, e.startLine]),
      [
        ['greet', 'function', false, 1],
        ['Greeter', 'class', false, 2],
        ['Options', 'interface', true, 5],
        ['Id', 'type_alias', true, 6],
        ['version', 'variable', false, 8],
        ['Greetings', undefined, false, 10],
      ],
    )
    assert.equal(find(result.exports, 'version').container, 'legacy')
    assert.equal(find(result.declarations, 'greet').signatureOnly, true)
    assert.deepEqual(rows(result.declarations).slice(1, 3), [
      ['class_declaration', 'Greeter', 2, 4],
      ['class_method', 'greet', 3, 3],
    ])
  })

  test('accepts a TypeScript export of a name declared elsewhere', () => {
    const result = parseFile(
      'buffer.d.ts',
      "declare module 'node:buffer' {",
      '  export { Buffer }',
      '}',
    )

    assert.deepEqual(rows(result.exports), [['named', 'Buffer', 2, 2]])
  })

  test('still analyzes TypeScript that defeats Babel scope analysis', () => {
    const result = parseFile(
      'merge.ts',
      "import { Config } from './config'",
      'declare const Config: number',
      'start()',
    )

    assert.deepEqual(names(result.imports), ['./config'])
    assert.deepEqual(names(result.declarations), ['Config'])
    assert.deepEqual(names(result.calls), ['start'])
  })
})

describe('imports', () => {
  test('extracts named, default, namespace and side-effect imports', () => {
    const { imports } = parseFile(
      'a.js',
      "import React, { useState as useLocal } from 'react'",
      "import * as path from 'node:path'",
      "import './styles.css'",
      'import {',
      '  one,',
      "} from '../lib/one.js'",
    )

    assert.deepEqual(rows(imports), [
      ['es_import', 'react', 1, 1],
      ['es_import', 'node:path', 2, 2],
      ['side_effect_import', './styles.css', 3, 3],
      ['es_import', '../lib/one.js', 4, 6],
    ])
    assert.deepEqual(
      imports[0].bindings.map((b) => [b.kind, b.imported, b.local]),
      [
        ['default', 'default', 'React'],
        ['named', 'useState', 'useLocal'],
      ],
    )
    assert.equal(imports[1].bindings[0].kind, 'namespace')
    assert.equal(imports[0].filePath, 'a.js')
    assert.equal(imports[0].specifier, 'react')
  })

  test('extracts dynamic imports without exposing computed expressions', () => {
    const { imports, calls } = parseFile(
      'a.js',
      "const page = () => import('./page.js')",
      'async function load(name) {',
      "  const { helper: h } = await import('./helper.js')",
      '  await import(`./static.js`)',
      '  await import(`./locale/${name}.js`)',
      `  await import(base + '${MARKER}')`,
      '}',
    )

    assert.deepEqual(
      imports.map((i) => [i.type, i.specifier, i.startLine]),
      [
        ['dynamic_import', './page.js', 1],
        ['dynamic_import', './helper.js', 3],
        ['dynamic_import', './static.js', 4],
        ['dynamic_import', null, 5],
        ['dynamic_import', null, 6],
      ],
    )
    assert.deepEqual(imports[1].bindings, [
      { kind: 'named', imported: 'helper', local: 'h', typeOnly: false },
    ])
    assert.equal(imports[3].name, '(non-literal)')
    assert.deepEqual(calls, [])
    assert.ok(!JSON.stringify(imports).includes(MARKER))
  })

  test('extracts CommonJS require calls', () => {
    const { imports, calls } = parseFile(
      'a.cjs',
      "const fs = require('node:fs')",
      "const { join, resolve: r } = require('node:path')",
      "const run = require('./tasks').run",
      "require('./setup')",
      'function lazy(name) { return require(name) }',
      "require.resolve('pkg')",
    )

    assert.deepEqual(
      imports.map((i) => [i.type, i.specifier, i.startLine, i.bindings.map((b) => b.local)]),
      [
        ['commonjs_require', 'node:fs', 1, ['fs']],
        ['commonjs_require', 'node:path', 2, ['join', 'r']],
        ['commonjs_require', './tasks', 3, ['run']],
        ['commonjs_require', './setup', 4, []],
        ['commonjs_require', null, 5, []],
      ],
    )
    assert.deepEqual(names(calls), ['require.resolve'])
  })

  test('distinguishes a local require function from CommonJS require', () => {
    const local = parseFile('a.js', 'function f(require) {', "  require('x')", '}')
    const created = parseFile(
      'a.mjs',
      "import { createRequire } from 'node:module'",
      'const require = createRequire(import.meta.url)',
      "require('y')",
    )

    assert.deepEqual(local.imports, [])
    assert.deepEqual(names(local.calls), ['require'])
    assert.deepEqual(names(created.imports), ['node:module', 'y'])
  })

  test('extracts TypeScript import forms', () => {
    const { imports } = parseFile(
      'a.ts',
      "import fs = require('fs')",
      "let user: import('./types').User",
      'import Alias = Some.Namespace',
    )

    assert.deepEqual(rows(imports), [
      ['ts_import_equals', 'fs', 1, 1],
      ['ts_import_type', './types', 2, 2],
    ])
  })
})

describe('exports', () => {
  test('extracts named and default exports and exported declarations', () => {
    const { exports } = parseFile(
      'a.js',
      'export function one() {}',
      'export class Two {}',
      'export const three = 3, { four, five: [six] } = obj',
      'const seven = 7',
      'export { seven, seven as eight }',
      'export default class Nine {}',
    )

    assert.deepEqual(rows(exports), [
      ['named', 'one', 1, 1],
      ['named', 'Two', 2, 2],
      ['named', 'three', 3, 3],
      ['named', 'four', 3, 3],
      ['named', 'six', 3, 3],
      ['named', 'seven', 5, 5],
      ['named', 'eight', 5, 5],
      ['default', 'default', 6, 6],
    ])
    assert.equal(find(exports, 'eight').localName, 'seven')
    assert.equal(find(exports, 'default').localName, 'Nine')
    assert.equal(find(exports, 'default').declarationType, 'class')
  })

  test('extracts export-all and re-exports', () => {
    const { exports, imports } = parseFile(
      'a.js',
      "export * from './all'",
      "export * as tools from './tools'",
      "export { a, b as c, default as d } from './other'",
      'const e = 1',
      'export { e as default }',
    )

    assert.deepEqual(
      exports.map((x) => [x.type, x.name, x.specifier ?? null]),
      [
        ['export_all', '*', './all'],
        ['export_all', 'tools', './tools'],
        ['re_export', 'a', './other'],
        ['re_export', 'c', './other'],
        ['re_export', 'd', './other'],
        ['default', 'default', null],
      ],
    )
    assert.deepEqual(imports, [])
  })

  test('extracts CommonJS and TypeScript export assignments', () => {
    const js = parseFile(
      'a.cjs',
      'module.exports = Service',
      'exports.helper = helper',
      "module.exports['other'] = 1",
      'exports.deep.value = 2',
      'function f(exports) { exports.local = 1 }',
    )
    const ts = parseFile('a.ts', 'const api = {}', 'export = api')

    assert.deepEqual(rows(js.exports), [
      ['commonjs', 'module.exports', 1, 1],
      ['commonjs', 'helper', 2, 2],
      ['commonjs', 'other', 3, 3],
    ])
    assert.deepEqual(rows(ts.exports), [['ts_export_assignment', 'export =', 2, 2]])
  })
})

describe('declarations', () => {
  test('extracts functions, arrow functions and function expressions', () => {
    const { declarations } = parseFile(
      'a.js',
      'async function load() {',
      '  const parse = (text) => text',
      '  function inner() {}',
      '}',
      'const save = function () {',
      '}',
      'export default function () {}',
    )

    assert.deepEqual(rows(declarations), [
      ['function_declaration', 'load', 1, 4],
      ['arrow_function', 'parse', 2, 2],
      ['function_declaration', 'inner', 3, 3],
      ['function_expression', 'save', 5, 6],
      ['function_declaration', '(anonymous)', 7, 7],
    ])
    assert.equal(declarations[1].enclosingFunction, 'load')
  })

  test('extracts classes, class expressions and methods', () => {
    const { declarations } = parseFile(
      'a.js',
      'class Service {',
      '  #cache = new Map()',
      '  constructor() {}',
      '  static create() {}',
      '  get size() { return 0 }',
      '  #reset() {}',
      '  handle = () => {}',
      '  [Symbol.iterator]() {}',
      '  [dynamicName]() {}',
      '}',
      'const Model = class Internal {}',
      'register(class {})',
    )

    assert.deepEqual(
      declarations.map((d) => [d.type, d.name, d.startLine, d.methodKind, d.static]),
      [
        ['class_declaration', 'Service', 1, undefined, undefined],
        ['class_method', 'constructor', 3, 'constructor', false],
        ['class_method', 'create', 4, 'method', true],
        ['class_method', 'size', 5, 'get', false],
        ['class_method', '#reset', 6, 'method', false],
        ['class_method', 'handle', 7, 'field', false],
        ['class_method', '[Symbol.iterator]', 8, 'method', false],
        ['class_method', '[computed]', 9, 'method', false],
        ['class_expression', 'Model', 11, undefined, undefined],
        ['class_expression', '(anonymous)', 12, undefined, undefined],
      ],
    )
    assert.equal(declarations[0].endLine, 10)
    assert.equal(declarations[1].enclosingClass, 'Service')
  })

  test('extracts top-level variables but not ordinary local variables', () => {
    const { declarations } = parseFile(
      'a.js',
      'const a = 1, b = 2',
      'let { c, d: e = 1, ...rest } = obj',
      'var [f, , g] = list',
      'function h() { const local = 1 }',
      'if (a) { const block = 1 }',
    )

    assert.deepEqual(names(declarations), ['a', 'b', 'c', 'e', 'rest', 'f', 'g', 'h'])
    assert.equal(find(declarations, 'c').variableKind, 'let')
  })
})

describe('calls', () => {
  test('extracts identifier, member, optional, constructor and super calls', () => {
    const { calls } = parseFile(
      'a.js',
      'calculateTotal()',
      'service.run()',
      'service?.stop()',
      'callback?.()',
      'new UserService()',
      'factory()()',
      `table['${MARKER}']()`,
      'class A extends B { constructor() { super() } }',
    )

    assert.deepEqual(
      calls.map((c) => [c.type, c.name, c.startLine, c.optional]),
      [
        ['identifier_call', 'calculateTotal', 1, false],
        ['member_call', 'service.run', 2, false],
        ['member_call', 'service.stop', 3, true],
        ['identifier_call', 'callback', 4, true],
        ['constructor_call', 'UserService', 5, false],
        ['other_call', '(call)', 6, false],
        ['identifier_call', 'factory', 6, false],
        ['member_call', 'table[computed]', 7, false],
        ['super_call', 'super', 8, false],
      ],
    )
  })

  test('records the enclosing function and class', () => {
    const { calls } = parseFile(
      'a.js',
      'top()',
      'class Cart {',
      '  total() {',
      '    return this.items.map((item) => price(item))',
      '  }',
      '}',
      'const checkout = () => pay()',
    )
    const context = (name) => {
      const call = find(calls, name)

      return [call.enclosingFunction, call.enclosingClass]
    }

    assert.deepEqual(context('top'), [null, null])
    assert.deepEqual(context('this.items.map'), ['total', 'Cart'])
    assert.deepEqual(context('price'), ['total', 'Cart'])
    assert.deepEqual(context('pay'), ['checkout', null])
  })

  test('reports exact start and end lines with Windows line endings', () => {
    const content = ['', '// comment', 'send({', '  id: 1,', '})', ''].join('\r\n')
    const { calls } = extractStructure({ filePath: 'a.js', content })

    assert.deepEqual(rows(calls), [['identifier_call', 'send', 3, 5]])
  })
})

describe('parse errors and limits', () => {
  for (const [name, path, source] of [
    ['unterminated string', 'a.js', `const a = 1\nconst b = '${MARKER}`],
    ['mismatched JSX tag', 'a.jsx', `const a = 1\nconst b = <${MARKER}></div>`],
    ['redeclared name', 'a.js', `let ${MARKER} = 1\nlet ${MARKER} = 2`],
    ['import in a script', 'a.cjs', `const a = 1\nimport ${MARKER} from 'x'`],
  ]) {
    test(`returns a safe error for an ${name}`, () => {
      const result = extractStructure({ filePath: path, content: source })

      assert.equal(result.parseStatus, 'parse_error')
      assert.match(result.error.message, /^Syntax error: [a-z ]+\.$/)
      assert.ok(Number.isInteger(result.error.line) && result.error.column >= 1)
      assert.ok(!JSON.stringify(result).includes(MARKER))
      assert.deepEqual(result.calls, [])
    })
  }

  test('reports the position of a syntax error', () => {
    const { error } = extractStructure({ filePath: 'a.js', content: 'const a = 1\nconst = 2' })

    assert.deepEqual([error.line, error.column], [2, 7])
  })

  test('reports excessively nested code instead of throwing', () => {
    const content = `x = ${'['.repeat(100_000)}${']'.repeat(100_000)}`

    assert.equal(extractStructure({ filePath: 'a.js', content }).error.code, 'TooComplex')
  })

  test('limits the number of items and the length of names', () => {
    const long = 'n'.repeat(1000)
    const limited = extractStructure({ filePath: 'a.js', content: 'f();g();h()', maxItems: 2 })
    const { imports, calls } = parseFile('a.js', `import { ${long} } from '${long}'`, `${long}()`)

    assert.equal(limited.calls.length, 2)
    assert.equal(limited.truncated, true)
    assert.equal(calls[0].name.length, 201)
    assert.equal(imports[0].bindings[0].local.length, 201)
    assert.equal(imports[0].specifier.length, 501)
  })

  test('never returns comments, string values or the syntax tree', () => {
    const result = parseFile(
      'a.js',
      `// ${MARKER}`,
      `const a = '${MARKER}'`,
      `run('${MARKER}', { ${MARKER}: 1 })`,
    )
    const json = JSON.stringify(result)

    assert.ok(!json.includes(MARKER))
    assert.doesNotMatch(json, /"(body|loc|comments|program|ast|content)":/)
  })
})

/** Stores a repository the way Modules 2 and 3 do. */
async function seed(store, files) {
  const scanFiles = files.map(({ path }) => ({ path, size: 1, category: 'source' }))
  const { repository } = await store.saveSnapshot({
    repository: { fullName: 'o/r' },
    scan: { files: scanFiles },
  })
  const save = (list) => saveContents(store, repository.id, list)

  await save(files)

  return { id: repository.id, save }
}

function saveContents(store, id, files) {
  const isRetrieved = (file) => (file.status ?? 'retrieved') === 'retrieved'

  return store.saveFileContents(
    id,
    files.filter(isRetrieved).map(({ path, content }) => ({ path, content })),
    {
      status: files.every(isRetrieved) ? 'complete' : 'partial',
      stopReason: null,
      counts: {},
      fileResults: files.map(({ path, status = 'retrieved', reason }) => ({
        path,
        status,
        reason,
      })),
    },
  )
}

function setup({ storeOptions, ...options } = {}) {
  const store = createRepositoryStore(storeOptions)
  const contentService = createFileContentService({ github: {}, store })
  const service = createCodeParserService({ contentService, store, ...options })

  return { store, contentService, service }
}

/** A stand-in for the worker runner that records what it is asked to parse. */
function fakeRunner({ onRun } = {}) {
  const jobs = []
  let closed = 0

  return {
    jobs,
    closedCount: () => closed,
    createRunner: () => ({
      async run(job) {
        jobs.push(job)
        await onRun?.(job)

        return extractStructure(job)
      },
      async close() {
        closed += 1
      },
    }),
  }
}

const file = (path, content, status, reason) => ({ path, content, status, reason })

describe('code parser service', () => {
  test('parses every eligible file even when one is malformed', async () => {
    const { store, service } = setup()
    const { id } = await seed(store, [
      file('a.js', "import x from 'x'\nexport const a = x()"),
      file('broken.ts', 'const = '),
      file('b.tsx', 'export default () => <div>{go()}</div>'),
    ])

    const result = await service.parseRepository(id)

    assert.equal(result.status, 'partial')
    assert.deepEqual(
      result.files.map((f) => [f.path, f.parseStatus]),
      [
        ['a.js', 'parsed'],
        ['broken.ts', 'parse_error'],
        ['b.tsx', 'parsed'],
      ],
    )
    assert.equal(result.files[1].error.line, 1)
    assert.deepEqual(result.summary, {
      selectedFileCount: 3,
      availableContentFileCount: 3,
      parsedFileCount: 2,
      parseErrorCount: 1,
      skippedUnsupportedTypeCount: 0,
      skippedUnavailableCount: 0,
      skippedTimeLimitCount: 0,
      truncatedFileCount: 0,
      importCount: 1,
      exportCount: 2,
      declarationCount: 1,
      callSiteCount: 2,
    })
  })

  test('skips unsupported files without treating them as errors', async () => {
    const { store, service } = setup()
    const { id } = await seed(store, [
      file('package.json', '{ not json'),
      file('README.md', '# Title'),
      file('index.js', 'go()'),
    ])

    const result = await service.parseRepository(id)

    assert.equal(result.status, 'complete')
    assert.equal(result.summary.skippedUnsupportedTypeCount, 2)
    assert.equal(result.summary.parseErrorCount, 0)
    assert.deepEqual(result.files[0], {
      path: 'package.json',
      parseStatus: 'skipped',
      skipReason: 'unsupported_type',
      imports: [],
      exports: [],
      declarations: [],
      calls: [],
    })
  })

  test('never parses sensitive, rejected or missing files', async () => {
    const runner = fakeRunner()
    const { store, service } = setup(runner)
    const unavailable = ['sensitive', 'binary', 'invalid', 'too_large', 'not_retrieved']
    const { id } = await seed(store, [
      file('ok.js', 'go()'),
      ...unavailable.map((status) => file(`${status}.js`, MARKER, status)),
    ])

    const result = await service.parseRepository(id)

    assert.deepEqual(
      runner.jobs.map((job) => job.filePath),
      ['ok.js'],
    )
    assert.deepEqual(
      result.files.slice(1).map((f) => f.skipReason),
      unavailable,
    )
    assert.equal(result.summary.skippedUnavailableCount, 5)
    assert.equal(result.summary.availableContentFileCount, 1)
    assert.equal(result.status, 'partial')
    assert.ok(!JSON.stringify(result).includes(MARKER))
  })

  test('parses the available files of a partial retrieval and reports why others were skipped', async () => {
    const { store, service } = setup()
    const { id } = await seed(store, [
      file('a.js', 'a()'),
      file('b.js', undefined, 'not_retrieved', 'rate_limit'),
    ])

    const result = await service.parseRepository(id)

    assert.equal(result.status, 'partial')
    assert.equal(result.summary.parsedFileCount, 1)
    assert.equal(result.files[1].skipReason, 'not_retrieved')
    assert.equal(result.files[1].retrievalReason, 'rate_limit')
  })

  test('requires a known repository and fetched files', async () => {
    const { store, service } = setup()
    const { repository } = await store.saveSnapshot({ repository: {}, scan: { files: [] } })

    await assert.rejects(service.parseRepository('unknown'), { status: 404 })
    await assert.rejects(service.getAnalysis('unknown'), { status: 404 })
    await assert.rejects(service.parseRepository(repository.id), {
      status: 409,
      message: /Fetch the source files/,
    })
    await assert.rejects(service.getAnalysis(repository.id), {
      status: 404,
      message: /No analysis/,
    })
  })

  test('returns the stored analysis and replaces it when parsing again', async () => {
    const maxItems = { value: 10 }
    const { store, contentService } = setup()
    const create = () =>
      createCodeParserService({ contentService, store, maxItemsPerFile: maxItems.value })
    const { id } = await seed(store, [file('a.js', 'a(); b()')])

    const first = await create().parseRepository(id)

    assert.deepEqual(await create().getAnalysis(id), first)

    maxItems.value = 1
    const second = await create().parseRepository(id)

    assert.equal(second.summary.callSiteCount, 1)
    assert.deepEqual(await create().getAnalysis(id), second)
  })

  test('discards the analysis when file contents are saved again', async () => {
    const { store, service } = setup()
    const { id, save } = await seed(store, [file('a.js', 'a()')])
    await service.parseRepository(id)

    await save([file('a.js', 'a(); b()')])

    await assert.rejects(service.getAnalysis(id), { status: 404 })
    assert.equal((await service.parseRepository(id)).summary.callSiteCount, 2)
  })

  test('does not store an analysis of contents that changed during parsing', async () => {
    let change
    const runner = fakeRunner({ onRun: () => change() })
    const { store, service } = setup(runner)
    const { id, save } = await seed(store, [file('a.js', 'a()')])
    change = () => save([file('a.js', 'b()')])

    await assert.rejects(service.parseRepository(id), { status: 409, message: /changed/ })
    assert.equal(await store.getAnalysis(id), null)
    assert.equal(runner.closedCount(), 1)
  })

  test('reports a repository that expires during parsing', async () => {
    let time = 0
    const runner = fakeRunner({ onRun: () => (time = 100) })
    const { store, service } = setup({ ...runner, storeOptions: { ttlMs: 50, now: () => time } })
    const { id } = await seed(store, [file('a.js', 'a()')])

    await assert.rejects(service.parseRepository(id), { status: 404 })
  })

  test('runs one parse at a time and recovers after a failure', async () => {
    let release
    let fail = true
    const gate = new Promise((resolve) => (release = resolve))
    const runner = fakeRunner({
      onRun: async () => {
        await gate
        if (fail) throw new Error('unexpected')
      },
    })
    const { store, service } = setup(runner)
    const { id } = await seed(store, [file('a.js', 'a()')])
    const first = service.parseRepository(id)

    await assert.rejects(service.parseRepository(id), { status: 409, message: /already running/ })
    release()
    await assert.rejects(first, /unexpected/)
    fail = false
    assert.equal((await service.parseRepository(id)).status, 'complete')
    assert.equal(runner.closedCount(), 2)
  })

  test('stops starting new files at the time limit', async () => {
    let time = 0
    const runner = fakeRunner({ onRun: () => (time += 40) })
    const { store, service } = setup({ ...runner, now: () => time, maxDurationMs: 50 })
    const { id } = await seed(store, [
      file('a.js', 'a()'),
      file('b.js', 'b()'),
      file('c.js', 'c()'),
    ])

    const result = await service.parseRepository(id)

    assert.deepEqual(
      result.files.map((f) => f.skipReason ?? f.parseStatus),
      ['parsed', 'parsed', 'time_limit'],
    )
    assert.equal(result.summary.skippedTimeLimitCount, 1)
    assert.equal(result.status, 'partial')
  })

  test('limits the items stored for one repository', async () => {
    const { store, service } = setup({ maxItemsPerRepository: 3 })
    const { id } = await seed(store, [file('a.js', 'a(); b()'), file('b.js', 'c(); d()')])

    const result = await service.parseRepository(id)

    assert.equal(result.summary.callSiteCount, 3)
    assert.equal(result.files[1].truncated, true)
    assert.equal(result.summary.truncatedFileCount, 1)
    assert.equal(result.status, 'partial')
  })
})

describe('worker thread parsing', () => {
  test('ends a very slow file at the time limit without blocking the server', async () => {
    const { store, service } = setup({
      createRunner: () => createWorkerRunner({ timeoutMs: 2000 }),
    })
    const { id } = await seed(store, [
      file('slow.ts', SLOW_SOURCE),
      file('after.ts', 'const a: number = f()'),
    ])
    let ticks = 0
    const timer = setInterval(() => (ticks += 1), 50)

    const result = await service.parseRepository(id)
    clearInterval(timer)

    assert.equal(result.files[0].error.code, 'ParseTimeout')
    assert.equal(result.files[1].parseStatus, 'parsed')
    assert.ok(ticks >= 10, `the event loop only ran ${ticks} timer ticks`)
  })

  test('returns the same result as the extractor', async () => {
    const runner = createWorkerRunner()
    const job = { filePath: 'a.ts', content: "import a from 'a'\na.b()", maxItems: 100 }

    try {
      assert.deepEqual(await runner.run(job), extractStructure(job))
    } finally {
      await runner.close()
    }
  })
})

describe('analysis storage', () => {
  const analysis = { status: 'complete', summary: {}, files: [{ path: 'a.js' }] }

  test('removes the analysis when the repository expires', async () => {
    let time = 0
    const store = createRepositoryStore({ ttlMs: 100, now: () => time })
    const { id } = await seed(store, [file('a.js', 'a()')])
    assert.equal(await store.saveAnalysis(id, analysis, 1), true)

    time = 99
    assert.deepEqual(await store.getAnalysis(id), analysis)
    time = 100
    assert.equal(await store.getAnalysis(id), null)
    assert.equal(await store.getContentRevision(id), null)
    assert.equal(await store.saveAnalysis(id, analysis, 1), false)
  })

  test('saving an analysis does not extend the lifetime', async () => {
    let time = 0
    const store = createRepositoryStore({ ttlMs: 100, now: () => time })
    const { id } = await seed(store, [file('a.js', 'a()')])

    time = 90
    await store.saveAnalysis(id, analysis, 1)
    time = 100
    assert.equal(await store.getSnapshot(id), null)
  })

  test('removes the analysis when the repository is evicted', async () => {
    const store = createRepositoryStore({ maxEntries: 2 })
    const { id } = await seed(store, [file('a.js', 'a()')])
    await store.saveAnalysis(id, analysis, 1)

    await seed(store, [])
    assert.ok(await store.getAnalysis(id))
    await seed(store, [])
    assert.equal(await store.getAnalysis(id), null)
  })

  test('rejects an outdated revision and returns copies', async () => {
    const store = createRepositoryStore()
    const { id, save } = await seed(store, [file('a.js', 'a()')])
    await save([file('a.js', 'b()')])

    assert.equal(await store.getContentRevision(id), 2)
    assert.equal(await store.saveAnalysis(id, analysis, 1), false)
    assert.equal(await store.saveAnalysis(id, analysis, 2), true)
    ;(await store.getAnalysis(id)).files.pop()
    assert.deepEqual(await store.getAnalysis(id), analysis)
    assert.equal((await store.getFileContents(id))[0].content, 'b()')
  })
})