import { randomUUID } from 'node:crypto'

export const REPOSITORY_TTL_MS = 30 * 60 * 1000
export const MAX_REPOSITORIES = 10
export const MAX_INDEX_CHUNKS = 2000
// Chunk text plus vectors, for one repository and for all of them together.
export const MAX_INDEX_BYTES = 32 * 1024 * 1024
export const MAX_TOTAL_INDEX_BYTES = 96 * 1024 * 1024

/**
 * Temporary in-memory storage. It is not a database: a server restart clears it.
 *
 * All methods are async and return copies, so a database-backed store with the
 * same methods can replace this one without changing the services or routes.
 */
export function createRepositoryStore({
  ttlMs = REPOSITORY_TTL_MS,
  maxEntries = MAX_REPOSITORIES,
  maxIndexChunks = MAX_INDEX_CHUNKS,
  maxIndexBytes = MAX_INDEX_BYTES,
  maxTotalIndexBytes = MAX_TOTAL_INDEX_BYTES,
  now = Date.now,
} = {}) {
  // A Map keeps insertion order, so its first key is always the oldest entry.
  const entries = new Map()

  function removeExpired() {
    const currentTime = now()

    for (const [id, entry] of entries) {
      if (entry.expiresAt <= currentTime) {
        entries.delete(id)
      }
    }
  }

  // File contents, analysis, dependency graph and knowledge index live in the same
  // entry as their snapshot, so they always expire or get evicted together.
  function readContent(id, key) {
    removeExpired()

    const content = entries.get(id)?.content

    return content ? structuredClone(content[key]) : null
  }

  return {
    /** Stores a snapshot and returns it with a new repository.id. */
    async saveSnapshot(snapshot) {
      removeExpired()

      while (entries.size >= maxEntries) {
        entries.delete(entries.keys().next().value)
      }

      const id = randomUUID()
      const stored = structuredClone({
        ...snapshot,
        repository: { id, ...snapshot.repository },
      })

      entries.set(id, { snapshot: stored, expiresAt: now() + ttlMs })

      return structuredClone(stored)
    },

    /** Returns the snapshot, or null if it is unknown or expired. */
    async getSnapshot(id) {
      removeExpired()

      const entry = entries.get(id)

      return entry ? structuredClone(entry.snapshot) : null
    },

    /**
     * Replaces the stored file contents and retrieval summary of a repository.
     * Returns false, storing nothing, if the repository is unknown or expired.
     */
    async saveFileContents(repositoryId, files, summary) {
      removeExpired()

      const entry = entries.get(repositoryId)

      if (!entry) return false

      entry.content = structuredClone({ files, summary })
      entry.contentRevision = (entry.contentRevision ?? 0) + 1
      // Any earlier analysis, graph and index describe the previous contents.
      delete entry.analysis
      delete entry.graph
      delete entry.knowledge
      entry.analysisRevision = (entry.analysisRevision ?? 0) + 1

      return true
    },

    /** Returns the stored files with their contents, or null if there are none. */
    async getFileContents(repositoryId) {
      return readContent(repositoryId, 'files')
    },

    /** Returns the retrieval summary without contents, or null if there is none. */
    async getFileContentSummary(repositoryId) {
      return readContent(repositoryId, 'summary')
    },

    /**
     * A number that changes whenever file contents are saved. Returns null if the
     * repository is unknown or expired.
     */
    async getContentRevision(repositoryId) {
      removeExpired()

      const entry = entries.get(repositoryId)

      return entry ? (entry.contentRevision ?? 0) : null
    },

    /**
     * Replaces the stored analysis. Returns false, storing nothing, if the
     * repository is gone or its contents changed since contentRevision was read.
     */
    async saveAnalysis(repositoryId, analysis, contentRevision) {
      removeExpired()

      const entry = entries.get(repositoryId)

      if (!entry || contentRevision !== (entry.contentRevision ?? 0)) return false

      entry.analysis = structuredClone(analysis)
      entry.analysisRevision = (entry.analysisRevision ?? 0) + 1
      // A graph or index built from the earlier analysis is now outdated.
      delete entry.graph
      delete entry.knowledge

      return true
    },

    /** Returns the stored analysis, or null if there is none. */
    async getAnalysis(repositoryId) {
      removeExpired()

      const analysis = entries.get(repositoryId)?.analysis

      return analysis ? structuredClone(analysis) : null
    },

    /**
     * A number that changes whenever the analysis is saved or discarded. Returns
     * null if the repository is unknown or expired.
     */
    async getAnalysisRevision(repositoryId) {
      removeExpired()

      const entry = entries.get(repositoryId)

      return entry ? (entry.analysisRevision ?? 0) : null
    },

    /**
     * Replaces the stored dependency graph. Returns false, storing nothing, if the
     * repository or its analysis is gone, or the analysis changed since
     * analysisRevision was read.
     */
    async saveDependencyGraph(repositoryId, graph, analysisRevision) {
      removeExpired()

      const entry = entries.get(repositoryId)

      if (!entry?.analysis || analysisRevision !== entry.analysisRevision) return false

      entry.graph = structuredClone(graph)

      return true
    },

    /** Returns the stored dependency graph, or null if there is none. */
    async getDependencyGraph(repositoryId) {
      removeExpired()

      const graph = entries.get(repositoryId)?.graph

      return graph ? structuredClone(graph) : null
    },

    /**
     * Replaces the knowledge index. Nothing is stored unless the result is "saved":
     * "missing" (unknown or expired repository), "stale" (the contents or analysis
     * changed since the revisions were read) or "too_large".
     */
    async saveKnowledgeIndex(repositoryId, index, { contentRevision, analysisRevision }) {
      removeExpired()

      const entry = entries.get(repositoryId)

      if (!entry) return 'missing'

      if (
        !entry.content ||
        !entry.analysis ||
        contentRevision !== entry.contentRevision ||
        analysisRevision !== entry.analysisRevision
      ) {
        return 'stale'
      }

      const { chunks, dimensions } = index
      let bytes = 0

      for (const { embedding, text } of chunks) {
        if (!(embedding instanceof Float32Array) || embedding.length !== dimensions) {
          throw new RangeError('Every chunk needs a vector with the dimensions of the index.')
        }

        bytes += embedding.byteLength + Buffer.byteLength(text)
      }

      // The index being replaced does not count toward the total.
      let otherBytes = 0

      for (const other of entries.values()) {
        if (other !== entry) otherBytes += other.knowledge?.bytes ?? 0
      }

      if (
        chunks.length > maxIndexChunks ||
        bytes > maxIndexBytes ||
        bytes + otherBytes > maxTotalIndexBytes
      ) {
        return 'too_large'
      }

      entry.knowledge = {
        bytes,
        index: structuredClone({
          ...index,
          contentRevision,
          analysisRevision,
          chunks: chunks.map((chunk) => ({ ...chunk, contentRevision, analysisRevision })),
        }),
      }

      return 'saved'
    },

    /** Returns the knowledge index with its text and vectors, or null. */
    async getKnowledgeIndex(repositoryId) {
      removeExpired()

      const knowledge = entries.get(repositoryId)?.knowledge

      return knowledge ? structuredClone(knowledge.index) : null
    },

    /** Returns the index without its chunks, so without text or vectors, or null. */
    async getKnowledgeIndexSummary(repositoryId) {
      removeExpired()

      const knowledge = entries.get(repositoryId)?.knowledge

      if (!knowledge) return null

      const { chunks, ...summary } = knowledge.index

      return structuredClone(summary)
    },
  }
}

export const repositoryStore = createRepositoryStore()