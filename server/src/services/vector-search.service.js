export const MAX_TOP_K = 20
export const MAX_RELATED_CHUNKS = 2
// A chunk is a near duplicate if this share of its lines is already selected.
const OVERLAP_LIMIT = 0.5

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

/** Cosine similarity of two vectors of equal length, from -1 to 1. */
export function cosineSimilarity(a, b) {
  if (!a?.length || a.length !== b?.length) {
    throw new RangeError('Vectors must have the same, non-zero number of dimensions.')
  }

  let dot = 0
  let normA = 0
  let normB = 0

  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }

  const similarity = dot / Math.sqrt(normA * normB)

  if (!Number.isFinite(similarity)) throw new RangeError('A vector cannot be compared.')

  return Math.max(-1, Math.min(1, similarity))
}

/** Returns [{ chunk, score }], most similar first. Ties are ordered by chunk ID. */
export function rankChunks(queryVector, chunks) {
  return chunks
    .map((chunk) => ({ chunk, score: cosineSimilarity(queryVector, chunk.embedding) }))
    .sort((a, b) => b.score - a.score || compare(a.chunk.chunkId, b.chunk.chunkId))
}

const textKey = (chunk) => chunk.text.replace(/\s+/g, ' ').trim()

/** True if the chunk adds little to the ones already selected. */
function isDuplicate(chunk, selected) {
  return selected.some(({ chunk: other }) => {
    if (textKey(other) === textKey(chunk)) return true
    if (other.path !== chunk.path) return false

    const shared =
      Math.min(other.endLine, chunk.endLine) - Math.max(other.startLine, chunk.startLine) + 1
    const shorter = Math.min(other.endLine - other.startLine, chunk.endLine - chunk.startLine)

    // Parts of one long line share its line number but not its text.
    return shorter > 0 && shared / (shorter + 1) > OVERLAP_LIMIT
  })
}

/** Files that import, or are imported by, any of the given files. */
function relatedPaths(graph, paths) {
  const related = new Set()

  for (const node of graph.nodes) {
    if (!paths.has(node.path)) continue

    for (const path of [...node.dependencies, ...node.dependents]) {
      if (!paths.has(path)) related.add(path)
    }
  }

  return related
}

/**
 * Takes the topK most similar distinct chunks that fit into maxBytes. If there is
 * a dependency graph, adds the best chunk of up to two directly related files.
 * size(chunk) is the number of bytes the chunk takes in the prompt.
 * Returns { selected: [{ chunk, score, related }], omittedForSizeCount, bytes }.
 */
export function selectContext(
  ranked,
  { topK, maxBytes, graph = null, size = (chunk) => Buffer.byteLength(chunk.text) },
) {
  const selected = []
  let bytes = 0
  let omittedForSizeCount = 0

  function take(candidate, related) {
    if (isDuplicate(candidate.chunk, selected)) return false

    const needed = size(candidate.chunk)

    if (bytes + needed > maxBytes) {
      omittedForSizeCount += 1
      return false
    }

    selected.push({ ...candidate, related })
    bytes += needed

    return true
  }

  for (const candidate of ranked) {
    if (selected.length >= topK) break
    take(candidate, false)
  }

  if (graph) {
    const related = relatedPaths(graph, new Set(selected.map(({ chunk }) => chunk.path)))
    let added = 0

    for (const candidate of ranked) {
      if (added >= MAX_RELATED_CHUNKS) break

      // One chunk per related file: the first one is the most similar.
      if (related.has(candidate.chunk.path) && take(candidate, true)) {
        related.delete(candidate.chunk.path)
        added += 1
      }
    }
  }

  return { selected, bytes, omittedForSizeCount }
}