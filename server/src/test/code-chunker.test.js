import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { extractStructure } from '../services/ast-extractor.js'
import { chunkFile, chunkRepository, MAX_CHUNK_BYTES } from '../services/code-chunker.service.js'

const source = (path, content, extra = {}) => ({ path, content, category: 'source', ...extra })

/** A synthetic Module 4 result for one file. */
const analysis = (path, declarations = [], exports = [], parseStatus = 'parsed') => ({
  path,
  parseStatus,
  imports: [],
  exports,
  declarations,
  calls: [],
})

const declaration = (name, startLine, endLine, type = 'function_declaration', extra = {}) => ({
  name,
  type,
  startLine,
  endLine,
  ...extra,
})

/** A function of "size" lines, each about 40 bytes. */
const block = (name, size) => [
  `export function ${name}(input) {`,
  ...Array.from({ length: size - 2 }, (_, i) => `  const ${name}${i} = transform(input, ${i})`),
  '}',
]

const ranges = (chunks) => chunks.map((chunk) => [chunk.startLine, chunk.endLine])

/** The chunk text must be exactly the cited lines of the file. */
function assertTextMatchesLines(chunks, content) {
  const lines = content.split('\n')

  for (const chunk of chunks) {
    assert.equal(chunk.text, lines.slice(chunk.startLine - 1, chunk.endLine).join('\n'))
  }
}

describe('declaration boundaries', () => {
  const lines = [...block('first', 12), '', ...block('second', 12), '', ...block('third', 12)]
  const content = lines.join('\n')
  const declarations = [
    declaration('first', 1, 12),
    declaration('second', 14, 25),
    declaration('third', 27, 38),
  ]
  const chunks = chunkFile(source('src/a.js', content), analysis('src/a.js', declarations))

  test('gives each substantial declaration its own chunk and line range', () => {
    assert.deepEqual(ranges(chunks), [
      [1, 12],
      [14, 25],
      [27, 38],
    ])
    assert.deepEqual(
      chunks.map((chunk) => chunk.symbol),
      ['first', 'second', 'third'],
    )
    assertTextMatchesLines(chunks, content)
  })

  test('records metadata without any syntax tree', () => {
    assert.deepEqual(Object.keys(chunks[0]).sort(), [
      'category',
      'chunkId',
      'endLine',
      'language',
      'path',
      'startLine',
      'symbol',
      'symbols',
      'text',
    ])
    assert.equal(chunks[0].language, 'javascript')
    assert.deepEqual(chunks[0].symbols, [
      { name: 'first', type: 'function_declaration', startLine: 1, endLine: 12 },
    ])
  })

  test('joins small neighbouring pieces and gives no single name to several', () => {
    const small = 'import a from "a"\nconst x = () => 1\nconst y = () => 2'
    const result = chunkFile(
      source('s.js', small),
      analysis('s.js', [
        declaration('x', 2, 2, 'arrow_function'),
        declaration('y', 3, 3, 'arrow_function'),
      ]),
    )

    assert.deepEqual(ranges(result), [[1, 3]])
    assert.equal(result[0].symbol, null)
    assert.deepEqual(
      result[0].symbols.map((symbol) => symbol.name),
      ['x', 'y'],
    )
  })

  test('keeps comments and decorators with the declaration below them', () => {
    const text = [
      ...block('first', 12),
      '',
      '/**',
      ' * Signs a user in.',
      ' */',
      '@logged',
      ...block('login', 12),
    ].join('\n')
    const result = chunkFile(
      source('c.ts', text),
      analysis('c.ts', [declaration('first', 1, 12), declaration('login', 18, 29)]),
    )

    assert.deepEqual(ranges(result), [
      [1, 12],
      [14, 29],
    ])
    assert.equal(result[1].symbol, 'login')
  })

  test('splits a large class at its methods', () => {
    const method = (name) => [
      `  ${name}(order) {`,
      ...Array.from({ length: 24 }, (_, i) => `    this.steps.push(order.item${i} + ${i})`),
      '  }',
    ]
    const text = ['class Checkout {', ...method('pay'), ...method('refund'), '}'].join('\n')
    const result = chunkFile(
      source('checkout.js', text),
      analysis('checkout.js', [
        declaration('Checkout', 1, 54, 'class_declaration'),
        declaration('pay', 2, 27, 'class_method', { enclosingClass: 'Checkout' }),
        declaration('refund', 28, 53, 'class_method', { enclosingClass: 'Checkout' }),
      ]),
    )

    assert.deepEqual(
      result.map((chunk) => [chunk.startLine, chunk.endLine, chunk.symbol]),
      [
        [1, 27, 'Checkout.pay'],
        [28, 54, 'Checkout.refund'],
      ],
    )
    assertTextMatchesLines(result, text)
  })

  test('cuts an oversized function into overlapping windows that keep its name', () => {
    const text = block('huge', 150).join('\n')
    const result = chunkFile(source('h.js', text), analysis('h.js', [declaration('huge', 1, 150)]))

    assert.ok(result.length > 2)
    assert.equal(result[0].startLine, 1)
    assert.equal(result.at(-1).endLine, 150)
    for (const [i, chunk] of result.entries()) {
      assert.ok(Buffer.byteLength(chunk.text) <= MAX_CHUNK_BYTES)
      assert.equal(chunk.symbol, 'huge')
      if (i === 0) continue
      const overlap = result[i - 1].endLine - chunk.startLine + 1
      assert.ok(overlap >= 1 && overlap <= 3, `overlap was ${overlap}`)
    }
    assertTextMatchesLines(result, text)
  })

  test('uses exported types and CommonJS exports as named blocks', () => {
    const text = ['export interface User {', '  id: number', '}'].join('\n')
    const [typed] = chunkFile(
      source('u.ts', text),
      analysis(
        'u.ts',
        [],
        [{ name: 'User', type: 'named', declarationType: 'interface', startLine: 1, endLine: 3 }],
      ),
    )
    const [common] = chunkFile(
      source('r.cjs', 'exports.register = async (req) => req.body'),
      analysis('r.cjs', [], [{ name: 'register', type: 'commonjs', startLine: 1, endLine: 1 }]),
    )

    assert.equal(typed.symbol, 'User')
    assert.equal(common.symbol, 'register')
  })

  test('names the outer declaration, whatever order they were found in', () => {
    const text = block('outer', 12).join('\n')
    const [chunk] = chunkFile(
      source('o.js', text),
      analysis('o.js', [
        declaration('late', 6, 12),
        declaration('inner', 2, 4),
        declaration('outer', 1, 12),
        declaration('same', 2, 4),
      ]),
    )

    assert.equal(chunk.symbol, 'outer')
  })

  test('handles thousands of declarations on one very long line quickly', () => {
    const names = Array.from({ length: 5000 }, (_, i) => `f${i}`)
    const text = `var ${names.map((name) => `${name}=()=>"${'x'.repeat(35)}"`).join(',')}`
    const declarations = names.map((name) => declaration(name, 1, 1, 'arrow_function'))
    const started = performance.now()
    const chunks = chunkFile(source('min.js', text), analysis('min.js', declarations))

    // Comparing every pair for every piece took many seconds.
    assert.ok(performance.now() - started < 2000)
    assert.ok(chunks.length > 100)
    assert.ok(chunks.every((chunk) => chunk.symbol === null && chunk.symbols.length === 10))
  })

  test('ignores line ranges that do not fit the file', () => {
    const result = chunkFile(
      source('b.js', 'const a = 1'),
      analysis('b.js', [declaration('x', 0, 1), declaration('y', 1, 9), declaration('z', 2, 1)]),
    )

    assert.deepEqual(result[0].symbols, [])
  })
})

describe('line-based fallback and formats', () => {
  const text = Array.from(
    { length: 120 },
    (_, i) => `value${i} = compute(${i}) // ${'-'.repeat(20)}`,
  ).join('\n')

  for (const [name, metadata] of [
    ['there is no analysis', undefined],
    ['the file has a parse error', analysis('f.js', [], [], 'parse_error')],
    ['the analysis skipped the file', analysis('f.js', [], [], 'skipped')],
  ]) {
    test(`cuts by lines when ${name}`, () => {
      const result = chunkFile(source('f.js', text), metadata)

      assert.ok(result.length > 1)
      assert.ok(result.every((chunk) => chunk.symbol === null && chunk.symbols.length === 0))
      assert.equal(result[0].startLine, 1)
      assert.equal(result.at(-1).endLine, 120)
      assertTextMatchesLines(result, text)
    })
  }

  test('splits Markdown at headings, but not at "#" lines inside code fences', () => {
    const section = (title) => [
      `## ${title}`,
      ...Array.from({ length: 8 }, () => 'word '.repeat(10)),
    ]
    const markdown = [...section('Setup'), '```sh', '# not a heading', '```', ...section('Usage')]
    const result = chunkFile(
      source('README.md', markdown.join('\n'), { category: 'documentation' }),
    )

    assert.deepEqual(ranges(result), [
      [1, 12],
      [13, 21],
    ])
    assert.equal(result[0].language, 'markdown')
  })

  test('handles JSON, a README without an extension, TSX and JSX', () => {
    const language = (path) => chunkFile(source(path, '{"name": "demo"}'))[0].language

    assert.equal(language('package.json'), 'json')
    assert.equal(language('docs/README'), 'markdown')
    assert.equal(language('a.tsx'), 'tsx')
    assert.equal(language('a.jsx'), 'jsx')
  })

  test('splits a very long line into pieces of whole characters', () => {
    const line = `const art = "${'é😀'.repeat(900)}"`
    const result = chunkFile(source('min.js', line))

    assert.ok(result.length > 2)
    assert.equal(result.map((chunk) => chunk.text).join(''), line)
    assert.ok(result.every((chunk) => Buffer.byteLength(chunk.text) <= MAX_CHUNK_BYTES))
    assert.ok(result.every((chunk) => chunk.startLine === 1 && chunk.endLine === 1))
    assert.equal(new Set(result.map((chunk) => chunk.chunkId)).size, result.length)
  })

  test('does not repeat a window because of blank lines around a cut', () => {
    const cut = (lines, maxChunkBytes) =>
      ranges(chunkFile(source('g.js', lines.join('\n')), undefined, { maxChunkBytes }))
    const trailing = ['a'.repeat(100), 'b'.repeat(50), '', '', 'c'.repeat(120)]
    const leading = ['', 'a'.repeat(10), '', '', 'b'.repeat(100)]

    assert.deepEqual(cut(trailing, 151), [
      [1, 2],
      [5, 5],
    ])
    assert.deepEqual(cut(leading, 113), [[2, 5]])
  })

  test('returns nothing for empty files or files of only brackets', () => {
    for (const content of ['', '\n\n   \n', '}\n);\n']) {
      assert.deepEqual(chunkFile(source('e.js', content)), [])
    }
  })

  test('numbers lines like the parser for CRLF, byte order marks and U+2028', () => {
    const content = '\uFEFFconst a = 1\r\n// note\u2028function target() {\r\n  return a\r\n}\r\n'
    const parsed = { path: 'w.js', ...extractStructure({ filePath: 'w.js', content }) }
    const [target] = parsed.declarations.filter((item) => item.name === 'target')
    const [chunk] = chunkFile(source('w.js', content), parsed)

    assert.equal(target.startLine, 3)
    assert.equal(chunk.endLine, 5)
    assert.equal(chunk.text.split('\n')[target.startLine - 1], 'function target() {')
  })
})

describe('chunks from real Module 4 results', () => {
  const content = [
    "import db from './db.js'",
    '',
    '// Creates an account.',
    'export async function registerUser(email, password) {',
    ...Array.from({ length: 12 }, (_, i) => `  await db.check(email, password, ${i})`),
    '}',
    '',
    'export class Session {',
    '  start() {',
    ...Array.from({ length: 12 }, (_, i) => `    this.log("step number ${i} of the session")`),
    '  }',
    '}',
  ].join('\n')
  const parsed = { path: 's.js', ...extractStructure({ filePath: 's.js', content }) }

  test('names the declarations the parser found', () => {
    const chunks = chunkFile(source('s.js', content), parsed)

    assert.deepEqual(
      chunks.map((chunk) => chunk.symbol),
      ['registerUser', 'Session'],
    )
    assert.equal(chunks[0].startLine, 1)
    assertTextMatchesLines(chunks, content)
  })
})

describe('invariants on random files', () => {
  let seed = 11
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n

  test('covers every meaningful line, within the size limit, with correct text', () => {
    for (let round = 0; round < 300; round += 1) {
      const lineCount = 1 + random(80)
      const lines = Array.from({ length: lineCount }, () => {
        const kind = random(6)
        if (kind === 0) return ''
        if (kind === 1) return '// comment'
        return `item${random(1000)} ${'x'.repeat(random(90))}`
      })
      const declarations = Array.from({ length: random(12) }, (_, i) => {
        const startLine = 1 + random(lineCount)
        return declaration(`d${i}`, startLine, startLine + random(lineCount - startLine + 1))
      })
      const limit = 120 + random(500)
      const chunks = chunkFile(source('r.js', lines.join('\n')), analysis('r.js', declarations), {
        maxChunkBytes: limit,
      })
      const covered = new Set()

      assertTextMatchesLines(chunks, lines.join('\n'))
      for (const chunk of chunks) {
        assert.ok(Buffer.byteLength(chunk.text) <= limit)
        assert.ok(chunk.startLine <= chunk.endLine)
        for (let n = chunk.startLine; n <= chunk.endLine; n += 1) covered.add(n)
      }
      lines.forEach((line, i) => {
        if (line.trim()) assert.ok(covered.has(i + 1), `round ${round}: line ${i + 1} is missing`)
      })
      // Chunks never go backwards and never repeat each other.
      for (let i = 1; i < chunks.length; i += 1) {
        assert.ok(chunks[i].startLine > chunks[i - 1].startLine)
        assert.ok(chunks[i].endLine > chunks[i - 1].endLine)
      }
    }
  })
})

describe('chunk identifiers', () => {
  const file = source('a.js', block('first', 12).join('\n'))

  test('are the same every time for the same input', () => {
    assert.deepEqual(chunkFile(file), chunkFile(structuredClone(file)))
    assert.match(chunkFile(file)[0].chunkId, /^chk_[0-9a-f]{16}$/)
  })

  test('change with the path or the content', () => {
    const [id, renamed, edited] = [
      file,
      { ...file, path: 'b.js' },
      { ...file, content: `${file.content}\n// edited` },
    ].map((input) => chunkFile(input)[0].chunkId)

    assert.equal(new Set([id, renamed, edited]).size, 3)
  })
})

describe('repository limits', () => {
  const files = [
    source('src/b.js', block('b', 12).join('\n')),
    source('src/a.js', block('a', 12).join('\n')),
    source('README.md', 'About this project', { category: 'documentation' }),
  ]

  test('processes supporting files first, then source files by path', () => {
    const result = chunkRepository(files, [])

    assert.deepEqual(
      result.chunks.map((chunk) => chunk.path),
      ['README.md', 'src/a.js', 'src/b.js'],
    )
    assert.deepEqual(result.limitReasons, [])
    assert.equal(result.indexedFileCount, 3)
    assert.equal(
      result.totalBytes,
      result.chunks.reduce((total, chunk) => total + Buffer.byteLength(chunk.text), 0),
    )
  })

  test('stops at the chunk limit and says so', () => {
    const result = chunkRepository(files, [], { maxChunks: 2 })

    assert.equal(result.chunks.length, 2)
    assert.deepEqual(result.limitReasons, ['chunk_limit'])
    assert.equal(result.omittedFileCount, 1)
  })

  test('stops at the total text limit and says so', () => {
    const result = chunkRepository(files, [], { maxTotalBytes: 100 })

    assert.deepEqual(
      result.chunks.map((chunk) => chunk.path),
      ['README.md'],
    )
    assert.deepEqual(result.limitReasons, ['text_limit'])
    assert.equal(result.omittedFileCount, 2)
  })
})