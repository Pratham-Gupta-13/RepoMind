# RepoMind

AI-powered codebase intelligence and change impact analysis.

## Current status

- Module 1: React/Vite application, Express API and health status.
- Modules 2–5: public GitHub inspection, screened source retrieval, JavaScript and
  TypeScript parsing, and a file-level dependency graph.
- Module 6: local Ollama embeddings, knowledge indexing, retrieval, Q&A and citations.
- Module 7: Git reference comparison and direct/transitive dependency impact analysis.
- Module 8: deterministic existing-test recommendations; repository tests are never run.
- Module 9: evidence-linked AI candidate scenarios; output that fails validation is
  withheld and any accepted partial result is labeled as partial.
- Module 10: downloadable Markdown and HTML impact reports, plus a print view that
  can be saved as PDF in the browser. Reports include scenarios only when available.

RepoMind supports public GitHub repositories and local Ollama inference. It does not
run repository code, execute tests, or provide user authentication.

## Requirements

- Node.js 22.12 or newer (developed against 24.13.1)
- npm (developed against 11.8.0)

## Setup

Run from the project root in PowerShell:

```powershell
npm install --prefix server
npm install --prefix client
if (-not (Test-Path server\.env)) { Copy-Item server\.env.example server\.env }
```

## Run

Terminal 1 (API, http://localhost:5000):

```powershell
cd server
npm run dev
```

Terminal 2 (web app, http://localhost:5173):

```powershell
cd client
npm run dev
```

## Check

```powershell
Invoke-RestMethod http://localhost:5000/api/health   # API directly
Invoke-RestMethod http://localhost:5173/api/health   # through the Vite proxy
npm run lint --prefix client
npm run build --prefix client
```

## Module 2: public repository inspection

### Features

- Validates a GitHub repository URL.
- Reads repository metadata, the default branch's latest commit and the recursive Git tree.
- Selects supported files and counts why others were skipped.
- Keeps the result in server memory and shows it in the web app.

Connecting a repository does not download file contents. Module 3 does that on request.

### API

| Method and path                  | Success | Purpose                              |
| -------------------------------- | ------- | ------------------------------------ |
| `POST /api/repositories/connect` | 201     | Inspect `{ "repositoryUrl": "..." }` |
| `GET /api/repositories/:id`      | 200     | Read a stored inspection             |

Both return `{ success, repository, scan }`. Errors return `{ success: false, message }`.

| Status | Meaning                                                                  |
| ------ | ------------------------------------------------------------------------ |
| 400    | Invalid URL or malformed JSON                                            |
| 403    | GitHub restricted access                                                 |
| 404    | Repository not found, moved or private; unknown or expired ID            |
| 422    | Repository has no commits or is too large                                |
| 429    | GitHub rate limit reached                                                |
| 502    | GitHub failed, was unreachable or sent an invalid response               |
| 504    | A GitHub request took longer than 10 seconds                             |
| 500    | Unexpected server error                                                  |

### Supported scope

- Public repositories on github.com, as `https://github.com/OWNER/REPO`, optionally
  ending in `/` or `.git`.
- Source files: `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`.
- Supporting files: `package.json`, `tsconfig.json`, `jsconfig.json`, `README.md`, `README`.
- File names, extensions and excluded directory names are matched without regard to case.
- Excluded directories: `node_modules`, `.git`, `dist`, `build`, `coverage`, `.next`,
  `.nuxt`, `.turbo`, `vendor`, `out`, `target`, `.cache`.
- Excluded files: `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.crt`, `*.cer`,
  `*.der`, SSH private key names, `*.lock`, `package-lock.json`, `pnpm-lock.yaml`, `*.map`.
- Symbolic links and submodules are skipped.
- Limits: 20,000 tree entries, 250 selected files, 256 KB (262,144 bytes) per file.

When more than 250 files qualify, root-level supporting files are kept first, then
files in GitHub's tree order.

### Limitations

- Private repositories, OAuth, GitHub Apps and other Git hosts are not supported.
- Renamed or transferred repositories must be connected with their current URL.
- Without a token, GitHub allows 60 requests per hour per public IP address. One
  connection uses up to three (see Module 3 for the optional token).
- Truncated or oversized trees are rejected; there is no partial inspection.
- Storage is temporary: 30 minutes, at most 10 inspections (the oldest is removed
  first), cleared on server restart. Reconnecting a repository creates a new entry.
- Reloading the web page returns to the connect form.
- During inspection, sensitive files are excluded by name only.
- The API has no authentication or request limiting of its own. Use it for local development.

### Test the endpoint

```powershell
npm test --prefix server
npm test --prefix client
npm run lint --prefix client
npm run build --prefix client

$body = @{ repositoryUrl = 'https://github.com/octocat/Hello-World' } | ConvertTo-Json
$result = Invoke-RestMethod -Method Post -Uri http://localhost:5000/api/repositories/connect -ContentType 'application/json' -Body $body
$result.repository
$result.scan
Invoke-RestMethod "http://localhost:5000/api/repositories/$($result.repository.id)"
```

Automated tests use a fake GitHub and make no requests to the real API.

## Module 3: source file retrieval

### What it does

For the files Module 2 selected, the server downloads each Git blob one at a time,
decodes it, checks its SHA, size and Git object hash, requires UTF-8 text without
null bytes, screens it for obvious secrets and keeps the safe text in memory. Only
the stored owner, repository name and blob SHAs are used. The request body is ignored.

### Optional GitHub token

Add a token to `server/.env`, then restart the server:

```text
GITHUB_TOKEN=
```

- Put the value after `=` in `.env` only. Never add it to `.env.example`, this
  README, frontend code or Git.
- Use a fine-grained personal access token with an expiry date, no extra
  permissions and no access to private repositories. GitHub gives such tokens
  read-only access to public repositories, which is all RepoMind needs.
- The server sends it only to `https://api.github.com`. It is not returned by the
  API or logged by RepoMind.
- A `GITHUB_TOKEN` already set in your shell takes priority over `.env`.

### Limits

| Limit                          | Without token | With token |
| ------------------------------ | ------------- | ---------- |
| Files requested per run        | 30            | 250        |
| Size per file                  | 256 KB        | 256 KB     |
| Decoded content per repository | 5 MB          | 5 MB       |

- The server reads GitHub's `x-ratelimit-remaining` and `x-ratelimit-reset` headers
  and stops while 5 requests are still unused. No fixed quota is assumed.
- Nothing is retried after a rate-limit error.
- One retrieval runs at a time, for at most 4 minutes (plus the request in progress).
- Running it again continues with the files not yet retrieved.

### API

| Method and path                         | Purpose                                      |
| --------------------------------------- | -------------------------------------------- |
| `POST /api/repositories/:id/fetch-files` | Retrieve and store files; returns a summary |
| `GET /api/repositories/:id/files`       | File paths, sizes, categories and status     |

Neither returns file contents.

`status` is `complete` when every selected file has a final result (stored, or
rejected as sensitive, binary, invalid or too large). It is `partial` when some files
were not retrieved. `stopReason` is then `rate_limit`, `file_limit`,
`total_size_limit`, `time_limit` or `github_error`, and `message` explains it.
`GET .../files` also reports `not_started`.

| Status | Meaning                                                              |
| ------ | -------------------------------------------------------------------- |
| 200    | Complete or partial result                                           |
| 404    | Unknown or expired ID, or GitHub no longer has the file              |
| 409    | A retrieval is already running                                       |
| 403    | GitHub restricted access                                             |
| 502    | GitHub failed, was unreachable, rejected the token or replied badly  |
| 504    | A GitHub request timed out                                           |

An error status is returned only when the run received no file. If GitHub fails after
that, the response is 200 `partial` and retrieved files are kept. A rate limit always
gives 200 `partial`.

### Temporary storage

Contents are held in server memory with their repository record. They share its
30-minute expiry (fetching does not extend it), are removed with it when more than 10
repositories are stored, and are lost on restart. Expired data is deleted the next
time the store is used. If a record expires during a retrieval, nothing from that run
is stored.

Server code reads contents with `fileContentService.getContents(repositoryId)`.

### Secret screening limitations

Files matching patterns for private-key headers, GitHub tokens, AWS access-key IDs,
Slack tokens, Stripe secret keys or Google API keys are not stored. Their path and
category are recorded; the matched value is not stored, returned or logged.

This is not a complete secret scanner. It can miss secrets (passwords, connection
strings, encoded or split values, other providers) and can flag harmless examples.
A repository that passes has not been proven free of secrets.

### Test

```powershell
npm test --prefix server
```

Automated tests use a fake GitHub and fake credentials only.

## Module 4: code parsing and AST analysis

### What it does

The server parses each retrieved JavaScript or TypeScript file on its own with Babel
and lists what the file contains. It uses only the contents Module 3 stored: nothing
is downloaded again, repository code is never run or imported, and the request body is
ignored. No source code or syntax tree is returned.

Babel 7 is pinned: `@babel/parser` 7.29.15 and `@babel/traverse` 7.29.16.

### API

| Method and path                    | Purpose                                         |
| ---------------------------------- | ----------------------------------------------- |
| `POST /api/repositories/:id/parse` | Parse the retrieved files and store the result  |
| `GET /api/repositories/:id/analysis` | Return the stored result                      |

Both return `{ success, repositoryId, status, summary, files }`.

| Status | Meaning                                                                       |
| ------ | ----------------------------------------------------------------------------- |
| 200    | Complete or partial result                                                    |
| 404    | Unknown or expired ID, or (`GET`) no analysis is stored                       |
| 409    | Files not fetched yet, a parse is already running, or files changed meanwhile |
| 500    | Unexpected server error                                                       |

`status` is `complete` when every selected file of a supported type was parsed without
errors or cut-offs. Otherwise it is `partial`. Files of other types, such as JSON and
Markdown, do not make a result partial.

### Summary fields

| Field                         | Meaning                                              |
| ----------------------------- | ---------------------------------------------------- |
| `selectedFileCount`           | Files Module 2 selected                              |
| `availableContentFileCount`   | Selected files with stored content, of any type      |
| `parsedFileCount`             | Files parsed                                         |
| `parseErrorCount`             | Files that could not be parsed                       |
| `skippedUnsupportedTypeCount` | Files that are not JavaScript or TypeScript          |
| `skippedUnavailableCount`     | Supported files without usable content               |
| `skippedTimeLimitCount`       | Supported files not started before the time limit    |
| `truncatedFileCount`          | Parsed files whose lists were cut off at a limit     |
| `importCount`, `exportCount`, `declarationCount`, `callSiteCount` | Extracted items |

The parsed, parse-error and three skipped counts add up to `selectedFileCount`.

### Files

Every selected file has `path`, `parseStatus` (`parsed`, `parse_error` or `skipped`),
`imports`, `exports`, `declarations` and `calls`. The lists are empty unless the file
was parsed.

- A skipped file has `skipReason`: `unsupported_type`, `sensitive`, `binary`,
  `invalid`, `too_large`, `not_retrieved` or `time_limit`. `retrievalReason` repeats
  Module 3's reason, such as `rate_limit`.
- A failed file has `error`: `{ code, message, line, column }`. Lines and columns start
  at 1 and are `null` when unknown. Messages are built from Babel's error code and
  never quote the file.
- A file cut off at a limit has `truncated: true`.

Every item has `filePath`, `name`, `type`, `startLine` and `endLine`.

| List           | `type` values                                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `imports`      | `es_import`, `side_effect_import`, `dynamic_import`, `commonjs_require`, `ts_import_equals`, `ts_import_type`                                       |
| `exports`      | `named`, `default`, `re_export`, `export_all`, `commonjs`, `ts_export_assignment`, `ts_namespace_export`                                            |
| `declarations` | `function_declaration`, `arrow_function`, `function_expression`, `class_declaration`, `class_expression`, `class_method`, `variable`                |
| `calls`        | `identifier_call`, `member_call`, `constructor_call`, `super_call`, `other_call`                                                                    |

- **Imports:** `name` and `specifier` are the module specifier as written. For a
  computed specifier, `specifier` is `null` and `name` is `(non-literal)`. `bindings`
  lists `{ kind, imported, local, typeOnly }`.
- **Exports:** `name` is the exported name. Where they apply, `localName`, `specifier`,
  `declarationType`, `typeOnly` and `container` (TypeScript namespace or module) are
  included.
- **Declarations and calls:** `enclosingFunction` and `enclosingClass` name the nearest
  named function and class, or are `null`.
- **Methods:** `methodKind` is `constructor`, `method`, `get`, `set` or `field` (a class
  field holding a function); `static` is a boolean. A signature without a body has
  `signatureOnly: true` when it is a function.
- **Calls:** `name` is built only from identifiers, for example `this.repo.save`,
  `table[computed]` or `(call)`. `optional` is `true` inside an optional chain.
  `require()` and `import()` are listed as imports, not calls.

### Language support

| Extension              | Parsed as                                   |
| ---------------------- | ------------------------------------------- |
| `.js`, `.jsx`          | Module or script, with JSX                  |
| `.mjs`                 | ES module, with JSX                         |
| `.cjs`                 | CommonJS script, with JSX                   |
| `.ts`                  | TypeScript                                  |
| `.tsx`                 | TypeScript with JSX                         |
| `.d.ts`                | TypeScript declaration file                 |

Legacy decorators and `accessor` fields are accepted in all of them.

### Limits

| Limit                              | Value     |
| ---------------------------------- | --------- |
| Parsing time for one file          | 5 seconds |
| Time for starting new files        | 1 minute  |
| Items per file                     | 5,000     |
| Items per repository               | 100,000   |
| Bindings per import                | 200       |
| Characters in a name               | 200       |
| Characters in a module specifier   | 500       |

Names and specifiers longer than the limit end in `…`.

Parsing runs in a worker thread, because some very small TypeScript files can keep
Babel busy for an extremely long time. Such a file is reported as `ParseTimeout`, and
the API stays responsive. The worker has a 256 MB memory limit and no environment
variables. It protects availability; it is not a security sandbox. Only one parse runs
at a time.

### Storage

The analysis is kept in the same in-memory record as the repository and its files, so
it shares the 30-minute expiry and the limit of 10 repositories. Parsing does not
extend the expiry. Parsing again replaces the result. Any later successful
`fetch-files` run deletes it, even if no new file was retrieved.

Server code can read it with `repositoryStore.getAnalysis(repositoryId)`.

### Limitations

- Each file is analyzed alone. Module 5 resolves relative specifiers between files.
- Flow type annotations, `export name from 'module'` and other syntax that needs further
  Babel plugins are reported as syntax errors.
- Babel reports only the first syntax error of a file, and none of that file's items.
- Deeply nested code, such as thousands of chained operators, is reported as
  `TooComplex`.
- Interfaces, type aliases and enums are not listed as declarations; they appear in
  `exports` when exported. Object-literal methods, class fields that do not hold
  functions and local variables are not declarations either.
- Tagged template literals are not listed as calls. Decorators written without
  parentheses are not calls.
- CommonJS exports are recognized only as assignments to `module.exports`,
  `module.exports.name` and `exports.name`. The keys of an assigned object are not
  listed, and `Object.defineProperty(exports, ...)` is not recognized.
- `require` is treated as an import unless the file declares its own `require` (other
  than with `createRequire`). If Babel's scope analysis rejects a file, for example an
  import and a `declare const` with the same name, extraction continues without it, and
  a local `require` or `exports` in that file is treated as the CommonJS one.
- Names and module specifiers are copied from the source, so they can reveal text that
  secret screening missed.
- Both endpoints return every item at once. There is no paging, and the response for a
  large repository can be many megabytes.

### Test

```powershell
npm test --prefix server
```

With a repository connected (see Module 2), in PowerShell:

```powershell
$id = $result.repository.id
Invoke-RestMethod -Method Post -Uri "http://localhost:5000/api/repositories/$id/fetch-files"
$analysis = Invoke-RestMethod -Method Post -Uri "http://localhost:5000/api/repositories/$id/parse"
$analysis.summary
$analysis.files | Select-Object path, parseStatus, skipReason
Invoke-RestMethod "http://localhost:5000/api/repositories/$id/analysis"
```

## Module 5: dependency graph

### What it does

The server builds a graph of which selected files import which, using only the stored
Module 4 analysis. It does not parse source code again, call GitHub, run repository
code or read the filesystem. The request body is ignored.

An edge points from the **importing** file to the **imported** file.

### API

| Method and path                                    | Purpose                    |
| -------------------------------------------------- | -------------------------- |
| `POST /api/repositories/:id/dependency-graph/build` | Build and store the graph |
| `GET /api/repositories/:id/dependency-graph`       | Return the stored graph    |

Both return `{ success, repositoryId, status, statusReasons, summary, nodes, edges,
externalDependencies, circularDependencies }`.

| Status | Meaning                                                                       |
| ------ | ----------------------------------------------------------------------------- |
| 200    | Complete or partial graph                                                     |
| 404    | Unknown or expired ID, or (`GET`) no graph is stored                          |
| 409    | No analysis yet, a build is already running, or the analysis changed meanwhile |
| 500    | Unexpected server error                                                       |

`status` is `partial` if any of these `statusReasons` applies, otherwise `complete`:

| Reason                     | Meaning                                           |
| -------------------------- | ------------------------------------------------- |
| `analysis_partial`         | The Module 4 analysis is partial                  |
| `unresolved_local_imports` | A local import matched no file, or several        |
| `non_literal_imports`      | An import uses a computed module name             |

`complete` covers only the selected files. Package names and aliases are not resolved.

### Data model

**Node** (one per file in the analysis):

| Field                              | Meaning                                                 |
| ---------------------------------- | ------------------------------------------------------- |
| `id`, `path`                       | Repository-relative path                                |
| `category`                         | `javascript`, `typescript`, `type_declaration`, `config`, `documentation` or `other` |
| `parseStatus`, `skipReason`        | Taken from the analysis                                 |
| `dependenciesKnown`                | `false` if the file was not parsed or its lists were cut off |
| `dependencies`, `dependencyCount`  | Files this file imports (fan-out)                       |
| `dependents`, `dependentCount`     | Files that import this file (fan-in)                    |

Counts are of unique files. A file that imports itself appears in both of its lists.

**Edge** (one per local or computed import statement):
`source`, `target` (or `null`), `type`, `specifier`, `startLine`, `endLine`,
`typeOnly`, `bindings`, `resolutionStatus`, and where relevant `reason` and
`candidates`.

`type` is one of Module 4's import types, `re_export` or `export_all`. For a
re-export, a binding's `local` is the exported name.

| `resolutionStatus`       | `target` | Meaning                                        |
| ------------------------ | -------- | ---------------------------------------------- |
| `resolved`               | a path   | The imported file was found and parsed         |
| `target_parse_error`     | a path   | Found, but it has a parse error                |
| `target_skipped`         | a path   | Found, but not parsed; `reason` says why       |
| `unresolved_local`       | `null`   | No single file matches; see `reason`           |
| `unresolved_non_literal` | `null`   | Computed module name                           |

`reason` for `unresolved_local`: `not_found`, `outside_repository`, `ambiguous`,
`absolute_path`, `unsupported_specifier`, `unsupported_file_type`,
`query_suffix_not_supported` or `specifier_truncated`.

**External dependency** (one per other import statement): the edge fields without
`target` or `reason`, plus `classification`.

| `classification`     | `resolutionStatus`             | Meaning                                   |
| -------------------- | ------------------------------ | ----------------------------------------- |
| `node_builtin`       | `external`                     | A module built into Node.js               |
| `url`                | `external`                     | An `http:`, `https:` or `data:` URL       |
| `package_or_alias`   | `external_or_unresolved_alias` | A package, or a path alias                |
| `path_alias_pattern` | `external_or_unresolved_alias` | Starts with `@/` or `~`; usually an alias |
| `subpath_import`     | `external_or_unresolved_alias` | Starts with `#`                           |

**Circular dependency group:** `{ files, isSelfImport, includesTypeOnlyImports }`.
Groups are the strongly connected components (Tarjan's algorithm) with more than one
file, plus files that import themselves. Every file in a group can reach every other,
not necessarily in one simple loop. Type-only and dynamic imports count, so a group is
not always a problem at run time.

### Summary fields

Statement counts (one per import or re-export statement):

| Field                            | Counts                                              |
| -------------------------------- | --------------------------------------------------- |
| `dependencyStatementCount`       | All statements: edges plus external dependencies    |
| `edgeCount`                      | Edges                                               |
| `resolvedDependencyCount`        | `resolved` edges                                    |
| `unparsedTargetDependencyCount`  | `target_parse_error` and `target_skipped` edges     |
| `unresolvedLocalDependencyCount` | `unresolved_local` edges                            |
| `unresolvedNonLiteralCount`      | `unresolved_non_literal` edges                      |
| `externalDependencyCount`        | External dependencies, including possible aliases   |
| `dynamicImportCount`             | `dynamic_import` statements of any kind             |
| `typeOnlyDependencyCount`        | Type-only statements of any kind                    |
| `reExportCount`                  | Re-export statements of any kind                    |

The four edge counts add up to `edgeCount`.

Other counts: `selectedFileCount`, `parsedFileCount`, `graphNodeCount`,
`uniqueDependencyCount` (distinct importer and target pairs, including unparsed
targets), `circularDependencyGroupCount` and `isolatedFileCount` (parsed files with no
fan-in and no fan-out).

### Resolution rules

Only specifiers that are `.` or `..` or start with `./` or `../` are resolved, against
the paths in the analysis, case sensitively. A path may not leave the repository root.
The first rule that matches wins:

1. The exact path.
2. TypeScript importers only: for a `.js` specifier, `.ts` or `.tsx`, then `.d.ts`; for
   a `.jsx` specifier, `.tsx`. If both `.ts` and `.tsx` exist, the import is
   `ambiguous`.
3. The path plus an extension.
4. `index` plus an extension, inside a directory of that name.

Extension order for rules 3 and 4:

| Importer                  | Order                                                          |
| ------------------------- | -------------------------------------------------------------- |
| `.ts`, `.tsx`, `.d.ts`    | `.ts`, `.tsx`, `.d.ts`, `.js`, `.jsx`, `.mjs`, `.cjs`          |
| `.js`, `.jsx`, `.mjs`, `.cjs` | `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.d.ts`      |

A specifier ending in `/`, `.` or `..` names a directory, so only rule 4 applies.

### Storage

The graph is kept in the same in-memory record as the repository and shares its
30-minute expiry and the limit of 10 repositories. Building does not extend the
expiry, and building again replaces the graph. A successful `fetch-files` run or a new
parse deletes it. A build whose analysis changes is not saved.

Server code can read it with `repositoryStore.getDependencyGraph(repositoryId)`.

### Limitations

- `tsconfig.json` and `jsconfig.json` aliases (`paths`, `baseUrl`), `package.json`
  (`main`, `exports`, `imports`), workspaces and bundler aliases are not read.
- A bare name that is really a local alias is listed as external or unresolved, so
  dependencies and cycles through it are missing.
- Resolution is one set of rules. It does not reproduce a particular runtime, bundler or
  TypeScript configuration, and does not distinguish `import` from `require`.
- It differs from TypeScript in places: an exact file wins (TypeScript may prefer
  `x.ts` or `x.d.ts` for `./x.js`), `.js` is not mapped to `.jsx`, `.jsx` is mapped
  only to `.tsx`, and a written `.ts` is not replaced.
- `.mts`, `.cts`, JSON by extensionless name, and asset files are not resolved unless
  the analysis contains the exact path.
- Two re-export statements for the same module on the same line become one edge.
- Dependencies of unparsed or cut-off files are unknown, so fan-in can be too low.
- Triple-slash references, `jest.mock` paths, URLs in `new URL()` and other implicit
  dependencies are not included.
- Specifiers are copied from the source.
- The response lists everything at once and can be many megabytes.

### Test

```powershell
npm test --prefix server
```

With files fetched and parsed (see Module 4), in PowerShell:

```powershell
$graph = Invoke-RestMethod -Method Post -Uri "http://localhost:5000/api/repositories/$id/dependency-graph/build"
$graph.summary
$graph.nodes | Sort-Object dependentCount -Descending | Select-Object path, dependentCount, dependencyCount
Invoke-RestMethod "http://localhost:5000/api/repositories/$id/dependency-graph"
```

## Configuration

| Variable       | File          | Default | Purpose                       |
| -------------- | ------------- | ------- | ----------------------------- |
| `PORT`         | `server/.env` | `5000`  | API port                      |
| `HOST`         | `server/.env` | `127.0.0.1` | API bind address; loopback by default. Set explicitly only for a trusted deployment. |
| `GITHUB_TOKEN` | `server/.env` | empty   | Optional GitHub API token for higher public API limits |
| `OLLAMA_BASE_URL` | `server/.env` | `http://127.0.0.1:11434` | Local Ollama address (loopback only) |
| `OLLAMA_EMBED_MODEL` | `server/.env` | `embeddinggemma` | Local embedding model |
| `OLLAMA_CHAT_MODEL` | `server/.env` | `qwen2.5-coder:7b` | Local chat model |
| `OLLAMA_NUM_CTX` | `server/.env` | `8192` | Chat context window; accepted range 4096–32768 |
| `OLLAMA_CHAT_TIMEOUT_SECONDS` | `server/.env` | `180` | Chat request timeout |
| `RAG_INDEX_TIMEOUT_SECONDS` | `server/.env` | `240` | Indexing timeout |
| `RAG_DEFAULT_TOP_K` | `server/.env` | `5` | Default number of retrieved passages |
| `RAG_MAX_CONTEXT_BYTES` | `server/.env` | `12000` | Maximum repository text passed to Q&A |

If you change `PORT`, update the proxy target in `client/vite.config.js` too. The API binds only to `127.0.0.1` by default; setting `HOST` explicitly opts into another interface.
The proxy applies to local development and `vite preview`; a production deployment
needs its own routing for `/api`.

### Local AI setup

Install Ollama, then pull the model names configured in `server/.env`:

```powershell
ollama pull embeddinggemma
ollama pull qwen2.5-coder:7b
```

Start Ollama before building the knowledge index or requesting AI answers and
scenarios. The API accepts loopback Ollama URLs only so repository excerpts are not
sent to a remote service. Scenario generation can return a partial result when an
individual model proposal fails path, evidence or content validation; rejected text
is not included in the API response.

### Impact report exports

Build the dependency graph, run Change Impact and request Regression Test
Recommendations. The report section then offers Markdown and HTML downloads and a
print view. The report uses those actual analysis results; scenarios are marked as
not generated or unavailable when Module 9 has no result. Use the browser's print
dialog and choose **Save as PDF** for a PDF copy.

## Structure

```text
client/src/api          HTTP requests to the backend
client/src/hooks        React state and side effects
client/src/components   UI components
server/src/routes       Express routers
server/src/services     GitHub client, repository logic, parsing, dependency graph and storage
server/src/utils        URL parsing and shared errors
server/test             Unit and API tests
server/src/app.js       Express app: middleware and route mounting
server/src/server.js    Environment loading and startup
```
