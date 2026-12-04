import { createHash } from 'node:crypto'

export const MAX_CHUNK_BYTES = 1600
export const MAX_CHUNKS = 1500
export const MAX_TOTAL_TEXT_BYTES = 2 * 1024 * 1024

// Lines repeated between two windows when one block has to be cut by lines.
const OVERLAP_LINES = 3
const OVERLAP_BYTES = 200
// Neighbouring blocks are joined only if one of them is smaller than this.
const SMALL_CHUNK_BYTES = 300
const MAX_SYMBOLS_PER_CHUNK = 10
const MAX_NESTING = 20

const LANGUAGES = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  tsx: 'tsx',
  json: 'json',
  md: 'markdown',
}
// Exports that describe a named block which is not listed as a declaration.
const EXPORTED_BLOCK_TYPES = new Set(['interface', 'type_alias', 'enum', 'namespace'])
// Comments and decorators directly above a declaration belong to it.
const LEADING_LINE = /^\s*(\/\/|\/\*|\*|@)/

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const byteLength = (text) => Buffer.byteLength(text, 'utf8')

function languageOf(path) {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()

  if (name === 'readme') return 'markdown'

  return LANGUAGES[name.slice(name.lastIndexOf('.') + 1)] ?? 'text'
}

/** Line numbers here match the ones the parser reports. */
function splitLines(content, language) {
  const isCode = !['markdown', 'json', 'text'].includes(language)
  const lines = content
    .replace(/^\uFEFF/, '')
    .split(isCode ? /\r\n|[\n\r\u2028\u2029]/ : /\r\n|[\n\r]/)

  // A final line break does not start another line.
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()

  return lines
}

/** Named line ranges from the analysis of one file, outermost first. */
function collectSymbols(analysis, lineCount) {
  if (analysis?.parseStatus !== 'parsed') return []

  const declarations = (analysis.declarations ?? []).map((item) => ({
    name:
      item.enclosingClass && item.type === 'class_method'
        ? `${item.enclosingClass}.${item.name}`
        : item.name,
    type: item.type,
    startLine: item.startLine,
    endLine: item.endLine,
  }))
  const exported = (analysis.exports ?? [])
    .filter((item) => item.type === 'commonjs' || EXPORTED_BLOCK_TYPES.has(item.declarationType))
    .map((item) => ({
      name: item.name,
      type: item.declarationType ?? 'commonjs_export',
      startLine: item.startLine,
      endLine: item.endLine,
    }))

  return [...declarations, ...exported]
    .filter(
      ({ startLine, endLine }) =>
        Number.isInteger(startLine) &&
        Number.isInteger(endLine) &&
        startLine >= 1 &&
        startLine <= endLine &&
        endLine <= lineCount,
    )
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine || compare(a.name, b.name))
}

/** Markdown sections, found from headings outside fenced code blocks. */
function markdownSections(lines) {
  const starts = []
  let inFence = false

  for (const [index, line] of lines.entries()) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence
    else if (!inFence && /^#{1,6}\s/.test(line)) starts.push(index + 1)
  }

  return starts.map((startLine, index) => ({
    startLine,
    endLine: (starts[index + 1] ?? lines.length + 1) - 1,
  }))
}

/** Splits a line that is longer than a chunk into pieces of whole characters. */
function splitLongLine(line, maxBytes) {
  const pieces = []
  let piece = ''
  let size = 0

  for (const character of line) {
    const bytes = byteLength(character)

    if (size + bytes > maxBytes) {
      pieces.push(piece)
      piece = ''
      size = 0
    }

    piece += character
    size += bytes
  }

  if (piece) pieces.push(piece)

  return pieces
}

/**
 * Returns the line ranges of a file in order. Each is { start, end, group } or,
 * for part of a very long line, { start, end, text, part }.
 */
function segment(lines, units, maxBytes) {
  // offsets[n] is the size of the first n lines, counting a line break for each.
  const offsets = [0]

  for (const line of lines) offsets.push(offsets.at(-1) + byteLength(line) + 1)

  const size = (start, end) => offsets[end] - offsets[start - 1] - 1
  const segments = []

  function addWindows(start, end, group) {
    let from = start

    while (from <= end) {
      // A window starts with text, so that the next one starts further down.
      if (lines[from - 1].trim() === '') {
        from += 1
        continue
      }

      if (size(from, from) > maxBytes) {
        splitLongLine(lines[from - 1], maxBytes).forEach((text, part) => {
          segments.push({ start: from, end: from, text, part, group })
        })
        from += 1
        continue
      }

      let to = from

      while (to < end && size(from, to + 1) <= maxBytes) to += 1
      segments.push({ start: from, end: to, group })

      let following = to + 1

      while (following <= end && lines[following - 1].trim() === '') following += 1

      // Nothing but blank lines is left, so another window would only repeat text.
      if (following > end) return

      // Step back a few lines so that text at the cut appears with its context.
      let next = to + 1

      while (
        next - 1 > from &&
        to - next + 2 <= OVERLAP_LINES &&
        size(next - 1, to) <= OVERLAP_BYTES
      ) {
        next -= 1
      }

      // Overlap is useless if the next window could not add any new text.
      from = size(next, following) <= maxBytes ? next : to + 1
    }
  }

  function split(start, end, inner, group, depth) {
    const pieces = []
    let cursor = start

    for (const unit of inner) {
      // Skip blocks inside an earlier block; recursion handles them if needed.
      if (unit.startLine < cursor || unit.endLine > end) continue

      let from = unit.startLine

      while (from > cursor && LEADING_LINE.test(lines[from - 2])) from -= 1
      if (from > cursor) pieces.push({ start: cursor, end: from - 1 })
      pieces.push({ start: from, end: unit.endLine, unit })
      cursor = unit.endLine + 1
    }

    if (cursor <= end) pieces.push({ start: cursor, end })

    for (const piece of pieces) {
      if (size(piece.start, piece.end) <= maxBytes) {
        segments.push({ start: piece.start, end: piece.end, group })
        continue
      }

      const { unit } = piece
      const nested =
        unit && depth < MAX_NESTING
          ? inner.filter(
              (other) =>
                other.startLine >= unit.startLine &&
                other.endLine <= unit.endLine &&
                (other.startLine > unit.startLine || other.endLine < unit.endLine),
            )
          : []
      const ownGroup = unit ? `${piece.start}-${piece.end}` : group

      if (nested.length > 0) split(piece.start, piece.end, nested, ownGroup, depth + 1)
      else addWindows(piece.start, piece.end, ownGroup)
    }
  }

  split(1, lines.length, units, null, 0)

  // Join neighbours that fit together, unless both are substantial separate blocks.
  const joined = []

  for (const next of segments) {
    const last = joined.at(-1)

    if (
      last &&
      last.text === undefined &&
      next.text === undefined &&
      next.start === last.end + 1 &&
      size(last.start, next.end) <= maxBytes &&
      ((last.group !== null && last.group === next.group) ||
        size(last.start, last.end) < SMALL_CHUNK_BYTES ||
        size(next.start, next.end) < SMALL_CHUNK_BYTES)
    ) {
      last.end = next.end
      if (last.group !== next.group) last.group = null
    } else {
      joined.push({ ...next })
    }
  }

  return joined
}

/** The declarations a chunk shows, and the one that best describes it. */
function describeSymbols(symbols, startLine, endLine) {
  const touching = symbols.filter((s) => s.startLine <= endLine && s.endLine >= startLine)
  const enclosing = touching.filter((s) => s.startLine <= startLine && s.endLine >= endLine)
  const starting = touching.filter((s) => s.startLine >= startLine && s.endLine <= endLine)
  // Declarations in the chunk that are not inside another declaration in it. One
  // pass is enough, as the symbols are sorted with outer ranges first. A minified
  // line can hold thousands, so they must not be compared pair by pair.
  const outermost = []
  let widest = null

  for (const symbol of starting) {
    if (!widest || symbol.endLine > widest.endLine) widest = symbol
    // Anything else lies inside an earlier, larger range.
    if (symbol.startLine === widest.startLine && symbol.endLine === widest.endLine) {
      outermost.push(symbol)
    }
  }
  // The one declaration shown, if it fills most of the chunk; otherwise the
  // declaration that contains the chunk. Several side by side give no single name.
  const only = outermost.length === 1 ? outermost[0] : null
  const fillsChunk = only && (only.endLine - only.startLine + 1) * 2 >= endLine - startLine + 1
  const innermost = enclosing.at(-1)
  // Of different declarations on the very same lines, none describes them better.
  const isShared = enclosing.some(
    (s) =>
      s.startLine === innermost.startLine &&
      s.endLine === innermost.endLine &&
      s.name !== innermost.name,
  )
  const primary = fillsChunk ? only : ((isShared ? null : innermost) ?? only)

  return {
    symbol: primary?.name ?? null,
    symbols: [...new Set([...enclosing.slice(-2), ...starting])].slice(0, MAX_SYMBOLS_PER_CHUNK),
  }
}

/** All chunks of one file, in order. */
export function chunkFile(file, analysis, { maxChunkBytes = MAX_CHUNK_BYTES } = {}) {
  const language = languageOf(file.path)
  const lines = splitLines(file.content, language)
  const symbols = collectSymbols(analysis, lines.length)
  const units = language === 'markdown' ? markdownSections(lines) : symbols
  const chunks = []

  for (const range of segment(lines, units, maxChunkBytes)) {
    let { start, end } = range

    if (range.text === undefined) {
      while (start <= end && lines[start - 1].trim() === '') start += 1
      while (end >= start && lines[end - 1].trim() === '') end -= 1
    }

    const text = range.text ?? lines.slice(start - 1, end).join('\n')

    // Blank lines and lone brackets carry nothing worth searching.
    if (start > end || !/[\p{L}\p{N}]/u.test(text)) continue

    const hash = createHash('sha256')
      .update(JSON.stringify([file.path, start, end, range.part ?? 0, text]))
      .digest('hex')

    chunks.push({
      chunkId: `chk_${hash.slice(0, 16)}`,
      path: file.path,
      startLine: start,
      endLine: end,
      language,
      category: file.category,
      ...describeSymbols(symbols, start, end),
      text,
    })
  }

  return chunks
}

/**
 * Chunks all files within the repository limits. Supporting files such as the
 * README come first, then source files, each in path order.
 * Returns { chunks, totalBytes, indexedFileCount, omittedFileCount, limitReasons }.
 */
export function chunkRepository(
  files,
  analysisFiles,
  { maxChunks = MAX_CHUNKS, maxTotalBytes = MAX_TOTAL_TEXT_BYTES, maxChunkBytes } = {},
) {
  const analyses = new Map(analysisFiles.map((file) => [file.path, file]))
  const rank = (file) => (file.category === 'source' ? 1 : 0)
  const ordered = [...files].sort((a, b) => rank(a) - rank(b) || compare(a.path, b.path))
  const chunks = []
  const limitReasons = new Set()
  const indexed = new Set()
  let omittedFileCount = 0
  let totalBytes = 0

  for (const file of ordered) {
    if (limitReasons.size > 0) {
      omittedFileCount += 1
      continue
    }

    for (const chunk of chunkFile(file, analyses.get(file.path), { maxChunkBytes })) {
      const bytes = byteLength(chunk.text)

      if (chunks.length >= maxChunks) limitReasons.add('chunk_limit')
      else if (totalBytes + bytes > maxTotalBytes) limitReasons.add('text_limit')

      if (limitReasons.size > 0) break

      chunks.push(chunk)
      totalBytes += bytes
      indexed.add(file.path)
    }

    if (limitReasons.size > 0 && !indexed.has(file.path)) omittedFileCount += 1
  }

  return {
    chunks,
    totalBytes,
    indexedFileCount: indexed.size,
    omittedFileCount,
    limitReasons: [...limitReasons],
  }
}