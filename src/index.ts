// @verevoir/context — in-process content + symbol cache for LLM
// context windows.
//
// Keyed `(sourceId, version, itemId)` — today realised as
// `(repoUrl, ref, path)` for git-style sources but the shape is
// generic. Two payload types:
//
//   - content cache: bytes (or text) the consumer has fetched
//   - symbol cache: parsed-symbol view of the same item (when the
//     payload is code; populated lazily by the `/code` subpath)
//
// Pure in-memory. No I/O — the cache holds what consumers put in it.
// The root has `wrapWithCache`, `warmSource` and `grepSource` over a
// `SourceAdapter`, and re-exports the in-memory store and `grep` from
// `./store.js`. Its declarations name `@verevoir/sources` and no other
// package. The workflow cache is `@verevoir/context/workflows`.
//
// Scope: per-process. A Cloud Run instance, a long-running worker,
// a CLI invocation — each holds its own. Cross-instance share lands
// when projects grow past per-process working sets.

import {
  contextStore,
  DEFAULT_GREP_CONTEXT,
  DEFAULT_GREP_MAX,
  DEFAULT_VALIDATION_TTL_MS,
  matchContent,
  type ContextStore,
  type GrepHit,
  type GrepOptions,
} from './store.js';

// Named one by one: `./store.js` also exports what `grepSource` shares
// with `grep`, which is not part of the package's surface.
export { contextStore, createContextStore, DEFAULT_VALIDATION_TTL_MS, grep } from './store.js';
export type {
  CachedContent,
  CallEdge,
  CodeEdges,
  ContextStore,
  CreateContextStoreOptions,
  GrepHit,
  GrepOptions,
  GrepScope,
  ImportEdge,
  IndexKey,
  SymbolEntry,
  SymbolKind,
} from './store.js';

// ============================================================
// wrapWithCache — adds read-through caching to any SourceAdapter
// ============================================================

import type {
  SourceAdapter,
  SourceEnv,
  ReadFileResult,
  DirEntry,
  RepoTree,
  SourceFailureKind,
} from '@verevoir/sources';

type FoundReadResult = Extract<ReadFileResult, { kind: 'found' }>;

/** Whether a read gave text. A result with no `kind`, from an adapter on `@verevoir/sources` before 0.11 (the peer
 * range is `*`), never returns binary, so it counts as found. */
function isFoundReadResult(result: ReadFileResult): result is FoundReadResult {
  const kind = (result as { kind?: unknown }).kind;
  return kind === undefined || kind === 'found';
}

/** A cache hit, tagged `found` as a live fetch's text is: the cache holds only found results. */
function foundReadResult(content: string, sha: string): ReadFileResult {
  return { kind: 'found', content, sha };
}

export interface WrapWithCacheOptions {
  /** Store to read/write. Defaults to the module's singleton. */
  store?: ContextStore;
  /** Skip the `isFresh` check entirely when the cached entry's
   * `cachedAt` is younger than this many milliseconds. Default
   * 10000. Set to 0 to validate on every cache hit; set to
   * `Infinity` to never validate (pre-isFresh behaviour). */
  validationTtlMs?: number;
  /** Clock injection for tests. Defaults to `Date.now`. */
  now?: () => number;
}

/** Returns a `SourceAdapter`-shaped facade that reads through the
 * ContextStore with read-through-with-validation semantics:
 *
 * - **`readFile`**: cache lookup first. If a hit and the entry is
 *   younger than `validationTtlMs` (default 10s), serve from cache.
 *   Otherwise call `source.isFresh(env, url, path, version, ref)`;
 *   on `true` refresh `cachedAt` and serve cache, on `false` fall
 *   through to fetch. Misses fetch + populate the cache.
 * - **`isFresh`**: pass-through to the source. The wrapper doesn't
 *   second-guess the source's freshness check — that's its whole
 *   reason for existing in the contract.
 * - **`writeFile`**: passes through, then populates the cache with
 *   the just-written content. The post-write source version isn't
 *   known (writeFile is `Promise<void>`), so the cached entry has
 *   `version: ''` and is forced-stale on its next freshness check
 *   — readers re-fetch and pick up the real sha.
 * - **`commitFiles`**: the multi-file twin of `writeFile` — passes
 *   through, then applies the identical cache treatment to every
 *   file in the set (populate forced-stale, drop the `''`
 *   default-branch alias).
 * - **Other methods**: pure pass-throughs. The symbol cache and
 *   grep operate on what `readFile` has populated. Per-method
 *   caching (listFiles, getRepoTree) can layer in later if
 *   profiling shows it matters.
 *
 * Per Adam's foundation model (2026-05-23): a specific cache IS a
 * specific source — same contract — so the consumer just imports
 * `@verevoir/context/<kind>` and gets caching + freshness for free.
 */
export function wrapWithCache(
  source: SourceAdapter,
  options: WrapWithCacheOptions = {}
): SourceAdapter {
  const store = options.store ?? contextStore;
  const ttl = options.validationTtlMs ?? DEFAULT_VALIDATION_TTL_MS;
  const now = options.now ?? Date.now;
  return {
    async readFile(
      env: SourceEnv,
      sourceUrl: string,
      path: string,
      ref?: string
    ): Promise<ReadFileResult> {
      const versionKey = ref ?? '';
      const key = { sourceId: sourceUrl, version: versionKey, itemId: path };
      const cached = store.getCached(key);
      if (cached !== undefined) {
        const age = now() - cached.cachedAt;
        if (age < ttl) {
          // Inside the grace window — serve cache without asking.
          return foundReadResult(cached.content, cached.version);
        }
        // Past the grace window — validate before serving.
        const fresh = await source.isFresh(env, sourceUrl, path, cached.version, ref);
        if (fresh) {
          // Refresh cachedAt so we don't recheck on the next read.
          store.touch(key, now);
          return foundReadResult(cached.content, cached.version);
        }
        // Stale — fall through to fetch.
      }
      const result = await source.readFile(env, sourceUrl, path, ref);
      if (!isFoundReadResult(result)) {
        // A result that is not text is passed through and never cached.
        return result;
      }
      store.setContent(key, result.content, result.sha, now);
      return result;
    },
    async listFiles(
      env: SourceEnv,
      sourceUrl: string,
      prefix: string,
      ref?: string
    ): Promise<DirEntry[]> {
      return source.listFiles(env, sourceUrl, prefix, ref);
    },
    async getRepoTree(env: SourceEnv, sourceUrl: string, ref?: string): Promise<RepoTree> {
      return source.getRepoTree(env, sourceUrl, ref);
    },
    async isFresh(
      env: SourceEnv,
      sourceUrl: string,
      path: string,
      version: string,
      ref?: string
    ): Promise<boolean> {
      return source.isFresh(env, sourceUrl, path, version, ref);
    },
    async writeFile(
      env: SourceEnv,
      sourceUrl: string,
      path: string,
      content: string,
      branch: string,
      commitMessage: string
    ): Promise<void> {
      await source.writeFile(env, sourceUrl, path, content, branch, commitMessage);
      // Populate cache with the just-written content. Version is
      // unknown (writeFile returns void), so the entry is forced-
      // stale next time it leaves the grace window — readers
      // re-fetch and pick up the real sha. `setContent`
      // invalidates any cached symbols for the same key, so
      // downstream find_symbol re-parses on the next query.
      const key = { sourceId: sourceUrl, version: branch, itemId: path };
      store.setContent(key, content, '', now);
      // A no-ref read keys version '' — the "default branch" sentinel.
      // If this write targets the default branch, that '' entry now
      // holds pre-write content; left alone, a no-ref read inside the
      // validation TTL would serve it stale. The cache can't tell
      // whether `branch` is the default without resolving it, so drop
      // the '' alias unconditionally. Cost is at most one extra fetch
      // on the next no-ref read after a non-default-branch write; the
      // payoff is never serving stale content. (Skip when branch is
      // itself '' — that's the slot we just populated.)
      if (branch !== '') {
        store.invalidateItem({ sourceId: sourceUrl, version: '', itemId: path });
      }
    },
    async commitFiles(
      env: SourceEnv,
      sourceUrl: string,
      branch: string,
      files: { path: string; content: string }[],
      commitMessage: string
    ): Promise<void> {
      await source.commitFiles(env, sourceUrl, branch, files, commitMessage);
      // Same cache treatment as writeFile, applied per committed file.
      for (const { path, content } of files) {
        store.setContent({ sourceId: sourceUrl, version: branch, itemId: path }, content, '', now);
        if (branch !== '') {
          store.invalidateItem({ sourceId: sourceUrl, version: '', itemId: path });
        }
      }
    },
    async ensureBranch(env: SourceEnv, sourceUrl: string, branch: string): Promise<void> {
      return source.ensureBranch(env, sourceUrl, branch);
    },
    async ensureFork(env: SourceEnv, upstreamUrl: string): Promise<string> {
      return source.ensureFork(env, upstreamUrl);
    },
    async openPullRequest(
      env: SourceEnv,
      targetUrl: string,
      head: string,
      base: string,
      title: string,
      body: string
    ): Promise<string> {
      return source.openPullRequest(env, targetUrl, head, base, title, body);
    },
    async getDefaultBranch(env: SourceEnv, sourceUrl: string): Promise<string> {
      return source.getDefaultBranch(env, sourceUrl);
    },
  };
}

// ============================================================
// Cold ops — warmSource (the one eager cache-warming mechanism)
// and the lazy per-file passes built beside it, any file source
// ============================================================

/** Files larger than this are skipped while warming — too big to be
 * worth pulling into an in-memory index, and almost never source. */
const MAX_WARM_FILE_BYTES = 1_500_000;

/** Default concurrent file reads while warming. Bounded so a remote
 * source (GitHub API) can't fire hundreds of requests at once; fine
 * for local fs too (libuv caps fs I/O underneath regardless). */
const DEFAULT_WARM_CONCURRENCY = 8;

/** Binary-content heuristic (ripgrep's): a NUL byte in the leading
 * chunk. Char-code scan so no control-char literal sits in source. */
function looksBinary(content: string): boolean {
  const limit = Math.min(content.length, 8000);
  for (let i = 0; i < limit; i++) {
    if (content.charCodeAt(i) === 0) return true;
  }
  return false;
}

/** Default `include` for warming — every file. The `exclude` list does
 * the filtering; `include` is the positive scope — narrow it to warm
 * only certain file types when you want a leaner index. */
export const DEFAULT_WARM_INCLUDE: readonly string[] = ['**'];

/** Default `exclude` for warming — paths never worth pulling into a
 * search index: dependency trees, VCS internals, tool output /
 * coverage, and minified bundles. Deliberately excludes `dist` /
 * `build` / `out`, which are legitimately committed source-output in
 * some repos and should stay searchable; auto-respecting a source's
 * own `.gitignore` is a separate, deeper concern. Override per call via
 * `WarmSourceOptions.exclude`. */
export const DEFAULT_WARM_EXCLUDE: readonly string[] = [
  '**/node_modules/**',
  '**/.git/**',
  '**/coverage/**',
  '**/.nyc_output/**',
  '**/.next/**',
  '**/.turbo/**',
  '**/.svelte-kit/**',
  '**/.cache/**',
  '**/*.min.js',
  '**/*.min.css',
];

/** Compile a glob to a RegExp over POSIX-style ('/'-separated) paths.
 * Supports the subset we need:
 *   - `**` — any number of path segments, including zero
 *   - `*`  — any run of non-`/` characters within a single segment
 *   - `?`  — exactly one non-`/` character
 * Everything else matches literally. Braces, negation, and character
 * classes are intentionally unsupported — reach for a real glob
 * library before growing this. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i += 2;
      if (glob[i] === '/') {
        // `**/` — zero or more whole path segments.
        i++;
        re += '(?:[^/]+/)*';
      } else {
        re += '.*';
      }
    } else if (c === '*') {
      re += '[^/]*';
      i++;
    } else if (c === '?') {
      re += '[^/]';
      i++;
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i++;
    }
  }
  return new RegExp(`^${re}$`);
}

/** True if `path` matches at least one of `globs`. */
function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

/** The kind a source adapter's failure carries (`SourceApiError.kind`), or
 * `other` for an error that carries none. Read by shape, so the root does
 * not load `@verevoir/sources` at runtime. */
function failureKind(err: unknown): SourceFailureKind {
  const kind = (err as { kind?: unknown } | null)?.kind;
  return typeof kind === 'string' ? (kind as SourceFailureKind) : 'other';
}

/** What a completed warm pass can say about how complete it was. */
export interface WarmSourceResult {
  /** True when the source adapter returned an incomplete tree. This
   * describes enumeration, not files skipped by filters or read errors. */
  truncated: boolean;
  /** The eligible files whose read threw, counted by the failure's kind
   * (`@verevoir/sources`' `SourceApiError.kind`; `other` for an error that
   * carries none), since each kind has its own remedy: `not-found` is a
   * file removed since the tree was listed, `refused` a token to mend,
   * `rate-limited` a wait. None of them is warmed. Empty when every read
   * succeeded. Binary files and files skipped by `include`, `exclude` or
   * size are not counted. */
  failed: Partial<Record<SourceFailureKind, number>>;
}

export interface WarmSourceOptions {
  /** Store to warm. Defaults to the module's singleton. */
  store?: ContextStore;
  /** Source version handle (git ref for GitHub). Defaults to '' — the
   * adapter's "default / latest". Threaded into the cache key + reads
   * so warmed entries line up with `readFile` and the search scope. */
  ref?: string;
  /** Max concurrent file reads. Default 8. */
  concurrency?: number;
  /** Path prefix scoping which tree entries are considered — only
   * entries at or under this directory are warmed. Normalised so
   * `'src'` and `'src/'` select the same subtree, and matching is
   * segment-aware (`'src'` does not cover `'srcx/…'`). Applied
   * alongside `include` / `exclude`; omitted (or `''`) means the
   * whole tree. */
  prefix?: string;
  /** Glob patterns selecting which files to warm — a file is warmed
   * only if it matches at least one. Defaults to `DEFAULT_WARM_INCLUDE`
   * (`['**']`, i.e. everything). Supports `**` / `*` / `?`. */
  include?: readonly string[];
  /** Glob patterns to skip — a file is dropped if it matches any, even
   * when `include` matched. Defaults to `DEFAULT_WARM_EXCLUDE`
   * (dependency trees, VCS internals, tool output, minified bundles).
   * Extend with `[...DEFAULT_WARM_EXCLUDE, '**' + '/*.snap']`, replace
   * wholesale, or pass `[]` to warm everything `include` matched. */
  exclude?: readonly string[];
}

/** Normalise a `WarmSourceOptions.prefix`: trailing slashes are
 * stripped so `'dir'` and `'dir/'` select the same subtree; `''`
 * (or a bare `'/'`) means "no prefix filter" and normalises to
 * `undefined`. */
function normalisePrefix(prefix: string | undefined): string | undefined {
  if (prefix === undefined) return undefined;
  const p = prefix.replace(/\/+$/, '');
  return p === '' ? undefined : p;
}

/** Segment-aware prefix test: the path is the prefix itself or lives
 * under it as a directory — `'src'` covers `'src/a.ts'` but never
 * `'srcx/a.ts'`. An `undefined` prefix covers everything. */
function underPrefix(path: string, prefix: string | undefined): boolean {
  return prefix === undefined || path === prefix || path.startsWith(`${prefix}/`);
}

/** The tree entries a warm pass would read: blobs under the
 * (normalised) `prefix`, matching `include` and not `exclude`, within
 * the size cap. Shared by `warmSource` and the lazy `grepSource` so
 * eligibility can never drift between the two. */
function eligibleBlobs(tree: RepoTree, options: WarmSourceOptions): string[] {
  const include = options.include ?? DEFAULT_WARM_INCLUDE;
  const exclude = options.exclude ?? DEFAULT_WARM_EXCLUDE;
  const prefix = normalisePrefix(options.prefix);
  return tree.entries
    .filter(
      (e) =>
        e.type === 'blob' &&
        underPrefix(e.path, prefix) &&
        matchesAnyGlob(e.path, include) &&
        !matchesAnyGlob(e.path, exclude) &&
        !(e.size !== undefined && e.size > MAX_WARM_FILE_BYTES)
    )
    .map((e) => e.path);
}

/** Pull a whole file-source into the `ContextStore` — *the* cache-
 * warming mechanism, identical across file sources. What varies per
 * source is only how files are enumerated and read, which the
 * `SourceAdapter` abstracts (`getRepoTree` + `readFile`). Skips binary
 * + oversized files, reads up to `concurrency` at a time, and leaves
 * already-warm entries alone. Scope with `prefix` / `include` /
 * `exclude` to warm a subtree or file-type slice instead of the whole
 * tree. Once warm, the pure cache-only ops (`grep`, and `findSymbols`
 * from `@verevoir/context/code`) work across everything warmed.
 *
 * Design stance: this is the *deliberate*, eager half of the cold-op
 * pair — a long-session consumer warms up front (whole tree or a
 * chosen prefix) and every later op is a pure cache hit. One-shot
 * cold ops (`grepSource`) are lazy instead: they read only as much of
 * the tree as the result needs.
 *
 * **Return value.** Resolves to a {@link WarmSourceResult}.
 * `truncated` is `true` exactly when the adapter's `getRepoTree`
 * reported an incomplete tree (e.g. the host capped the listing), and
 * `false` otherwise — including when the tree is empty or no file is
 * eligible. When it is `true`, files beyond the cap were never
 * enumerated, so the store is only partially warmed and `grep` /
 * `findSymbols` results may be missing matches: surface this to the
 * user. A `prefix` filters the tree after it is listed, so warming
 * again with one does not recover what the listing left out. The flag
 * describes enumeration only; files skipped by `include` / `exclude`,
 * binary or oversized files, and read failures do not set it.
 * `failed` counts the reads that threw by kind, so a warm in which every
 * read failed is told apart from a complete one, and a removed file from
 * a refused or rate-limited source. */
export async function warmSource(
  adapter: SourceAdapter,
  env: SourceEnv,
  sourceUrl: string,
  options: WarmSourceOptions = {}
): Promise<WarmSourceResult> {
  const store = options.store ?? contextStore;
  const ref = options.ref;
  const version = ref ?? '';
  const concurrency = options.concurrency ?? DEFAULT_WARM_CONCURRENCY;

  const tree = await adapter.getRepoTree(env, sourceUrl, ref);
  const blobs = eligibleBlobs(tree, options);

  let next = 0;
  const failed: Partial<Record<SourceFailureKind, number>> = {};
  async function worker(): Promise<void> {
    while (next < blobs.length) {
      const path = blobs[next++];
      const key = { sourceId: sourceUrl, version, itemId: path };
      if (store.getContent(key) !== undefined) continue;
      try {
        const result = await adapter.readFile(env, sourceUrl, path, ref);
        // 'binary' (sources >= 0.11): never decoded, so never warmed.
        if (!isFoundReadResult(result)) continue;
        if (looksBinary(result.content)) continue;
        store.setContent(key, result.content, result.sha);
      } catch (err) {
        const kind = failureKind(err);
        failed[kind] = (failed[kind] ?? 0) + 1;
      }
    }
  }
  const workers = Math.max(1, Math.min(concurrency, blobs.length || 1));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return { truncated: tree.truncated, failed };
}

/** Cold grep over any file source — *lazily*. Files are processed in
 * the deterministic search order (sorted item ids — the same order
 * the pure `grep` scans a fully-warmed store) with the warm
 * `concurrency` as a bounded read-ahead window, and no further reads
 * are scheduled once `maxResults` hits have been collected from a
 * contiguous completed prefix of that order.
 *
 * **Contract: the hits returned are exactly what `warmSource` +
 * `grep` would return for the same options** (prefix included — a
 * prefix-scoped call compares against a prefix-scoped warm) — early
 * termination changes how much is read, never what is returned. The
 * per-file rules are `warmSource`'s: binary + oversized files are
 * skipped, files the lazy pass does read are warmed into the store,
 * already-warm entries (and cached items outside the tree scope)
 * serve from cache without a re-read, and unreadable files contribute
 * nothing.
 *
 * Design stance: laziness lives in the cold-op path — a small /
 * one-shot grep stops reading as soon as its result is settled. A
 * deliberate `warmSource` stays whole-scope by choice, so
 * long-session consumers that warm eagerly up front (the multi-day
 * regime) are unaffected. */
export async function grepSource(
  adapter: SourceAdapter,
  env: SourceEnv,
  sourceUrl: string,
  pattern: string,
  options: WarmSourceOptions & GrepOptions = {}
): Promise<GrepHit[]> {
  const store = options.store ?? contextStore;
  const version = options.ref ?? '';
  const max = options.maxResults ?? DEFAULT_GREP_MAX;
  const context = options.contextLines ?? DEFAULT_GREP_CONTEXT;
  const ignoreCase = options.ignoreCase ?? false;
  const needle = ignoreCase ? pattern.toLowerCase() : pattern;
  const concurrency = options.concurrency ?? DEFAULT_WARM_CONCURRENCY;

  const tree = await adapter.getRepoTree(env, sourceUrl, options.ref);
  const readable = new Set(eligibleBlobs(tree, options));
  // The search space is exactly what a warm of the requested scope
  // (the same prefix / include / exclude) would leave
  // indexed: everything already cached for this (source, version)
  // plus every eligible tree blob — in the sorted order `grep` scans.
  const items = [...new Set([...store.listIndexedItems(sourceUrl, version), ...readable])].sort();

  const results: GrepHit[][] = new Array(items.length);
  const done: boolean[] = new Array(items.length).fill(false);
  let next = 0;
  let prefixEnd = 0; // items [0, prefixEnd) are all complete…
  let prefixHits = 0; // …and hold this many hits between them.
  // The result is settled once the contiguous completed prefix holds
  // `max` hits: nothing an unread later item contains can surface.
  // (Hits in a *non*-contiguous completion can't settle anything — an
  // earlier still-pending item could displace them.)
  const settled = (): boolean => prefixHits >= max;

  async function matchItem(index: number): Promise<void> {
    const itemId = items[index];
    const key = { sourceId: sourceUrl, version, itemId };
    let content = store.getContent(key);
    if (content === undefined && readable.has(itemId)) {
      try {
        const r = await adapter.readFile(env, sourceUrl, itemId, options.ref);
        // 'binary' (sources >= 0.11): never decoded, so never warmed or
        // matched against — same as the unreadable case below.
        if (isFoundReadResult(r) && !looksBinary(r.content)) {
          store.setContent(key, r.content, r.sha);
          content = r.content;
        }
      } catch {
        // Raced (file changed/removed since enumeration) or unreadable.
      }
    }
    results[index] =
      content === undefined
        ? []
        : matchContent(sourceUrl, itemId, content, needle, ignoreCase, context, max);
    done[index] = true;
    while (prefixEnd < items.length && done[prefixEnd]) {
      prefixHits += results[prefixEnd].length;
      prefixEnd++;
    }
  }

  async function worker(): Promise<void> {
    while (!settled() && next < items.length) {
      await matchItem(next++);
    }
  }
  const workers = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: workers }, () => worker()));

  // Assemble in item order; hits past `max` (and items never
  // scheduled — all of which sort after the settling prefix) fall
  // away exactly as `grep`'s own cap would drop them.
  const hits: GrepHit[] = [];
  for (let i = 0; i < items.length && hits.length < max; i++) {
    for (const hit of results[i] ?? []) {
      if (hits.length >= max) break;
      hits.push(hit);
    }
  }
  return hits;
}
