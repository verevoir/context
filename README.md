# @verevoir/context

In-process content + symbol cache for LLM context windows. Keyed `(sourceId, version, itemId)`. Tree-sitter symbol extraction, grep and a cached-read bridge to `@verevoir/sources`; see [Subpaths](#subpaths).

## Purpose

Lets an LLM agent navigate a codebase (or any versioned content source) without re-fetching the same files every turn. The cache is purpose-built for LLM-context flows: lazy population, cheap repeated lookups, symbol-aware indexing for files where that helps.

Pairs naturally with [`@verevoir/sources`](https://github.com/verevoir/sources) for the read side, but consumers can populate the store from any source.

## Most consumers reach this via MCP

If you're driving an LLM agent and want cached source reads + symbol search as tools, you usually don't import `@verevoir/context` directly — you run the [`@verevoir/mcp`](https://github.com/verevoir/mcp) server. That server wires `@verevoir/context/github` + `@verevoir/context/fs` (the cached drop-ins) under the hood, so its `read_file` / `grep` / `find_symbol` tools transparently benefit from the in-process cache and `wrapWithCache`'s read-through-with-validation (default 10s TTL). See [`@verevoir/mcp`](https://github.com/verevoir/mcp) for Claude Code config; key recommendation is `"alwaysLoad": true` so the tools surface as first-class instead of being deferred behind `ToolSearch`.

Direct in-process consumption (the usage shown below) is for: writing your own MCP server, embedding cached source reads in a non-MCP runtime, customising `validationTtlMs` per-call, or building higher-level libraries that share a `ContextStore` across multiple sources.

## Subpaths

Every peer dependency is optional. "Declarations name" below lists the peers referred to by the `.d.ts` files each subpath reaches: a consumer that type-checks every declaration file (`skipLibCheck: false`) must install them.

- `@verevoir/context` — core `ContextStore` (content + symbol cache), `grep` over cached content, the generic `warmSource` / `grepSource` cold ops (see [Cold ops](#cold-ops--eager-warm-lazy-grep)), `wrapWithCache` decorator that adds read-through caching to any `@verevoir/sources` adapter, `IndexKey` + `SymbolEntry` types. Imports no package when it runs. Declarations name: `@verevoir/sources`.
- `@verevoir/context/code` — tree-sitter symbol and code-graph extraction (`parseCode`, `parseSymbols`, `detectLanguage`), `findSymbols` / `edgesForItem` over the store, and `languageProblems()`. When it runs it imports `tree-sitter`, which must be installed, and tries each `tree-sitter-*` grammar package in the [Install](#install) command once, with `import()`. A grammar that is missing stops neither the module nor the other languages (see [When a grammar does not load](#when-a-grammar-does-not-load)). The module uses top-level await: load it with `import`, not `require()`, and a bundler must support top-level await. Declarations name: no peer.
- `@verevoir/context/github` — cached GitHub source. Drop-in replacement for `@verevoir/sources/github` that adds read-through caching. Identical contract. Declarations name: `@verevoir/sources`.
- `@verevoir/context/gitlab` — cached GitLab source (gitlab.com + `GITLAB_HOSTS` instances). Drop-in replacement for `@verevoir/sources/gitlab` that adds read-through caching, plus gitlab bindings of `warmSource` / `grepSource`; re-exports `isGitlabUrl` / `parseGitlabProjectUrl` for routers. Identical contract; the adapter's host allowlist and token handling are unchanged behind the cache. Needs `@verevoir/sources@^0.9.0`. Declarations name: `@verevoir/sources`.
- `@verevoir/context/fs` — cached local-filesystem source. Drop-in replacement for `@verevoir/sources/fs` that adds read-through caching. Identical contract. Declarations name: `@verevoir/sources`.
- `@verevoir/context/notion` — cached Notion source. Drop-in replacement for `@verevoir/sources/notion` that adds read-through caching. Identical contract. Declarations name: `@verevoir/sources`.
- `@verevoir/context/concept-network` — file-backed concept-link accumulator. Imports only Node's built-ins. Declarations name: no peer.
- `@verevoir/context/workflows` — `wrapWorkflowWithCache` and `WrapWorkflowWithCacheOptions` (see [Caching a workflow source](#caching-a-workflow-source)). Declarations name: `@verevoir/workflows`.

## Install

```bash
npm install @verevoir/context

# Peers: add those the subpaths you import need.
npm install @verevoir/sources
npm install @verevoir/workflows
npm install "tree-sitter@^0.25.1" "tree-sitter-typescript@^0.23.2" "tree-sitter-javascript@^0.25.0" "tree-sitter-python@^0.25.0" "tree-sitter-java@^0.23.5" "tree-sitter-c-sharp@^0.23.5" "tree-sitter-go@^0.25.0" "tree-sitter-scala@^0.24.0" "tree-sitter-c@0.23.2" "tree-sitter-cpp@0.23.2" "tree-sitter-bash@^0.25.1" "tree-sitter-powershell@^0.26.6"
```

`tree-sitter-c` and `tree-sitter-cpp` are exact versions, as in `package.json`.

An application that installs these `tree-sitter` packages itself must move to these versions together with this library. An older parser may refuse newer grammars; a refused grammar is reported as `grammar-load-failed`.

The root alone runs with no peer installed; type-checking its declarations with `skipLibCheck: false` needs the peers its [Subpaths](#subpaths) entry names. For the other subpaths, see [Subpaths](#subpaths).

## Canonical usage

### Store + grep (root only)

```ts
import { contextStore, grep } from '@verevoir/context';

// Populate the store with content from any source.
contextStore.setContent(
  { sourceId: 'https://github.com/acme/charts', version: '', itemId: 'README.md' },
  '# Charts\n\nA collection of charts.\n'
);

// Grep across cached items in a scope.
const hits = grep('charts', {
  sources: [{ sourceId: 'https://github.com/acme/charts', version: '' }],
});
```

### Symbol search (with tree-sitter)

```ts
import { contextStore } from '@verevoir/context';
import { findSymbols } from '@verevoir/context/code';

contextStore.setContent(
  { sourceId: 'https://github.com/acme/charts', version: '', itemId: 'src/auth.ts' },
  'export class AuthHandler { authenticate() {} }'
);

const hits = findSymbols('auth', {
  sources: [{ sourceId: 'https://github.com/acme/charts', version: '' }],
});
// → [{ name: 'AuthHandler', kind: 'class', ... }, { name: 'authenticate', kind: 'method', ... }]
```

### When a grammar does not load

`languageProblems()`, from `@verevoir/context/code`, returns one entry for each language whose grammar did not load, and an empty list when all did. Each entry has `language`, `package`, `reason` and `message`. The `message` is in the words of what was caught: the failed import's, the parser's when it refuses the grammar, or this library's when the package lacks the expected export.

| `reason`                | Meaning                                  | What to do                                                                                     |
| ----------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `grammar-not-installed` | The grammar's package is not installed.  | Install it at the version in the install command, then restart.                                |
| `grammar-load-failed`   | The grammar could not be loaded or used. | Reinstall it together with `tree-sitter` at the versions in the install command, then restart. |

Each remedy ends in a restart because grammars load once.

| `language`   | Package                  |
| ------------ | ------------------------ |
| `typescript` | `tree-sitter-typescript` |
| `tsx`        | `tree-sitter-typescript` |
| `javascript` | `tree-sitter-javascript` |
| `python`     | `tree-sitter-python`     |
| `java`       | `tree-sitter-java`       |
| `csharp`     | `tree-sitter-c-sharp`    |
| `go`         | `tree-sitter-go`         |
| `scala`      | `tree-sitter-scala`      |
| `c`          | `tree-sitter-c`          |
| `cpp`        | `tree-sitter-cpp`        |
| `shell`      | `tree-sitter-bash`       |
| `powershell` | `tree-sitter-powershell` |

- `parseCode` and `parseSymbols` throw for such a language. The error names the language, package, reason and remedy.
- `findSymbols` and `edgesForItem` pass over its files, giving no hits or an empty graph, and store nothing for them. Anything already cached is still returned. Read an empty answer together with `languageProblems()`.

`message`, which the thrown error repeats, may contain local file paths: it is for operators, not for an application's own users.

Shell and PowerShell grammars load too when their packages are installed, but no symbols are read from them yet.

```ts
import { languageProblems } from '@verevoir/context/code';

for (const { language, package: name, reason } of languageProblems()) {
  console.warn(`${language} is not read: ${reason} (${name})`);
}
```

### Cached source — convenience subpaths

Drop-in replacements for `@verevoir/sources/<kind>` that add read-through caching. Same `SourceAdapter` contract; consumers swap the import path to gain caching, no other code changes.

```ts
import { envFromProcessEnv } from '@verevoir/sources';
import { readFile, writeFile } from '@verevoir/context/github';

const env = envFromProcessEnv();
if (!env) throw new Error('GITHUB_TOKEN not set');

// First call hits the GitHub API; second call serves from cache.
const a = await readFile(env, 'https://github.com/acme/charts', 'README.md');
const b = await readFile(env, 'https://github.com/acme/charts', 'README.md');

// Writes pass through and populate the cache.
await writeFile(
  env,
  'https://github.com/acme/charts',
  'docs/notes.md',
  '# Notes\n',
  'feature/notes',
  'Add notes'
);
```

```ts
import { readFile } from '@verevoir/context/fs';
const env = { token: '', forkOrg: '' }; // fs adapter ignores both

const r = await readFile(env, '/path/to/project', 'src/index.ts');
```

### Cached source — custom adapters

Bring your own SourceAdapter implementation; wrap it once to get the same caching behaviour.

```ts
import { wrapWithCache } from '@verevoir/context';
import { mySource } from 'my-source-pkg'; // implements @verevoir/sources's SourceAdapter

const cached = wrapWithCache(mySource);
const r = await cached.readFile(env, sourceUrl, path);
```

`wrapWithCache(source, { store?, validationTtlMs?, now? })` returns a `SourceAdapter`-shaped facade. Cache hits preserve the source-returned `sha` (so callers can use it as a freshness handle).

### Freshness validation

`wrapWithCache` uses the source's `isFresh` primitive (from `@verevoir/sources@^0.3.0`) to validate cache entries instead of returning forever within the process.

- Inside `validationTtlMs` (default **10s**), cache hits serve without asking the source — same fast path as before.
- After the window elapses, the wrapper calls `source.isFresh(env, url, path, version, ref)`. `true` → refresh `cachedAt` and serve cache; `false` → re-fetch.
- `validationTtlMs: 0` validates every cache hit; `validationTtlMs: Infinity` never validates.

The 10s default covers a tool-loop's burst of correlated reads without piling up upstream pings. It's a dial — tune based on observed cost vs staleness.

```ts
import { wrapWithCache } from '@verevoir/context';
import { github } from '@verevoir/sources/github';

// Default 10s TTL.
const cached = wrapWithCache(github);

// Or tune it explicitly.
const eager = wrapWithCache(github, { validationTtlMs: 1000 }); // probe every second
const lazy = wrapWithCache(github, { validationTtlMs: 60_000 }); // once a minute
```

### Cold ops — eager warm, lazy grep

`warmSource(adapter, env, sourceUrl, options)` pulls a file source into the store (enumerate via `getRepoTree`, bounded-concurrency reads, skipping binary + oversized files and already-warm entries) so the pure cache-only ops — `grep`, `findSymbols` — then work across everything warmed. `grepSource(adapter, env, sourceUrl, pattern, options)` is cold grep over the same eligibility rules. The fs, github and gitlab subpaths export bindings of both. `warmSource` returns `{ truncated, failed }`: the source tree’s truncation flag, so callers can report incomplete enumeration, and the eligible files whose read threw, counted by the failure’s kind (`SourceApiError.kind`, `other` where an error carries none), so a warm in which every read failed is told apart from a complete one, and a removed file from a refused or rate-limited source. Neither counts files skipped by filters or size limits. Awaiting and discarding the result still works; callers explicitly typed as returning `Promise<void>` must discard the result in an async wrapper or update to `Promise<WarmSourceResult>`.

`WarmSourceOptions`: `store`, `ref`, `concurrency` (default 8), `prefix`, `include` / `exclude` globs. `prefix` scopes the op to one subtree (`'src'` and `'src/'` are equivalent; matching is segment-aware, so `'src'` never covers `'srcx/…'`).

The two ops split eager vs lazy deliberately:

- **`warmSource` is eager by choice** — a long-session consumer warms the whole tree (or a chosen `prefix`) up front and every later op is a pure cache hit. Its behaviour is unchanged by the laziness below.
- **`grepSource` is lazy** — it processes files in the deterministic search order (sorted item ids, the same order `grep` scans a warmed store) with `concurrency` as a bounded read-ahead window, and stops scheduling reads once `maxResults` hits are settled by a contiguous completed prefix of that order. Contract: the hits are exactly what warm-then-`grep` would return for the same options (prefix included — a prefix-scoped call compares against a prefix-scoped warm) — early termination changes how much is _read_, never what is _returned_. Whatever it does read is warmed into the store; already-warm entries serve from cache without a re-read.

```ts
import { warmSource, grepSource } from '@verevoir/context/fs';

// One-shot question: reads only as many files as the answer needs.
const hits = await grepSource(env, '/repo', 'AuthHandler', { maxResults: 10 });

// Long session: warm a subtree deliberately, then everything is a cache hit.
await warmSource(env, '/repo', { prefix: 'src' });
```

### Caching a workflow source

`wrapWorkflowWithCache(adapter, { store?, validationTtlMs?, now? })` is the workflow twin of `wrapWithCache` — it returns a `WorkflowAdapter`-shaped facade backed by the same `ContextStore`, so board state parks and restores for free alongside file content (see below).

```ts
import { wrapWorkflowWithCache } from '@verevoir/context/workflows';
import { notion } from '@verevoir/workflows/notion';

const cached = wrapWorkflowWithCache(notion);
await cached.getCard(env, boardUrl, cardId); // read-through-with-validation via isCardFresh
```

For an isolated store, take `createContextStore` from the root; type-checking the root's declarations needs the peers its [Subpaths](#subpaths) entry names.

`getCard` validates the held `Card.lastActivity` via the adapter's `isCardFresh` once past the TTL window; the list reads (`listColumns` / `listCards` / `listComments` / `listCustomFields`) are TTL-only cached (no per-list freshness primitive), with `listCards` keyed per filter. Writes pass through and invalidate the touched card plus the list views (or the card's comments). Cross-surface invalidation between a workflow cache and a source cache (e.g. a Notion DB-row write dropping the page's source entry) is a separate concern, not yet wired.

## Key shape

The cache key is `(sourceId, version, itemId)`:

- **`sourceId`** — opaque identifier for the source. Typically a URL.
- **`version`** — version handle for the source. Git ref for code sources; etag / last-modified / content-hash for non-git. Empty string `''` is the canonical "default branch / latest" sentinel.
- **`itemId`** — item identifier within the source. Usually a path.

Different versions of the same item are independent cache entries. The store doesn't fetch — it caches what consumers put in it.

## Symbol shape

```ts
interface SymbolEntry {
  name: string; // bare identifier: `AuthHandler`, not `class AuthHandler`
  kind: SymbolKind; // 'function' | 'class' | 'method' | 'interface' | 'type' | 'enum'
  startLine: number; // 1-indexed
  endLine: number; // 1-indexed
}
```

`@verevoir/context/code` populates these from tree-sitter parses (TypeScript, TSX, JavaScript, Python, Java, C#, Go, Scala, C and C++). Consumers can also populate from their own parsers.

## Per-instance + singleton

The default singleton `contextStore` is shared across imports of the same module. Tests and multi-tenant consumers can call `createContextStore()` to get an isolated instance and pass it via the `store` option on `grep`, `findSymbols`, `wrapWithCache`, and `wrapWorkflowWithCache`.

## What this is NOT

- Not LSP. Tree-sitter gives structure (symbols, locations); no type resolution, no cross-reference. The LSP comparison is in ADR 019 in the aigency docs repo if relevant.
- Not a fetch layer. Reads happen via `@verevoir/sources` or whatever adapter you bring. The store caches what's handed to it.
- Not persistent. Per-process, in-memory. Cross-instance shared cache lands when forcing functions arrive.

## See also

- [`@verevoir/sources`](https://github.com/verevoir/sources) — the SourceAdapter contract + implementations the cached-read bridge pairs with.
- [`@verevoir/llm`](https://github.com/verevoir/llm) — provider-agnostic LLM call surface.

## License

Apache-2.0.
