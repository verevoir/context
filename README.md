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
- `@verevoir/context/code` — tree-sitter symbol extraction (`parseSymbols`, `detectLanguage`) + `findSymbols` over the store. When it runs it imports `tree-sitter` and every grammar the [Install](#install) command lists. Declarations name: no peer.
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
npm install tree-sitter tree-sitter-typescript tree-sitter-javascript tree-sitter-python tree-sitter-java tree-sitter-c-sharp tree-sitter-go tree-sitter-scala tree-sitter-c tree-sitter-cpp
```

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

`@verevoir/context/code` populates these from tree-sitter parses (TypeScript / TSX / JavaScript today). Consumers can also populate from their own parsers.

## Per-instance + singleton

The default singleton `contextStore` is shared across imports of the same module. Tests and multi-tenant consumers can call `createContextStore()` to get an isolated instance and pass it via the `store` option on `grep`, `findSymbols`, `wrapWithCache`, and `wrapWorkflowWithCache`.

## What this is NOT

- Not LSP. Tree-sitter gives structure (symbols, locations); no type resolution, no cross-reference. The LSP comparison is in ADR 019 in the aigency docs repo if relevant.
- Not a fetch layer. Reads happen via `@verevoir/sources` or whatever adapter you bring. The store caches what's handed to it.
- Not persistent. Per-process, in-memory. Cross-instance shared cache lands when forcing functions arrive.

## Checks

`npm run check-names` fails when two tracked file names differ only by case (`Docs/a.md` and `docs/a.md`), because a folder on macOS or Windows cannot hold both.

## See also

- [`@verevoir/sources`](https://github.com/verevoir/sources) — the SourceAdapter contract + implementations the cached-read bridge pairs with.
- [`@verevoir/llm`](https://github.com/verevoir/llm) — provider-agnostic LLM call surface.

## License

Apache-2.0.
