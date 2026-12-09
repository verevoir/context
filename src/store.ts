// The store and its search, in a module that imports no package:
// `/code` and `/workflows` need them, and their declarations must
// not reach `@verevoir/sources`.

/** Symbol payload — language-agnostic structural shape. The `/code`
 * subpath populates these from tree-sitter parses; consumers can
 * also populate from their own parsers. */
export type SymbolKind = 'function' | 'class' | 'method' | 'interface' | 'type' | 'enum';

// ============================================================
// Code-graph edge types (import + call edges)
// ============================================================

/** One `import … from '…'` statement in a source file. */
export interface ImportEdge {
  /** Module specifier string (e.g. `'./auth.js'`, `'react'`). */
  module: string;
  /** Imported identifiers: named bindings, the default import name,
   * and namespace alias (`* as X`). Empty for bare side-effect
   * imports (`import './polyfill'`). */
  names: string[];
  /** 1-indexed line of the import statement. */
  line: number;
}

/** One call site inside a source file. Name-based, no type
 * resolution — approximate is expected and fine. */
export interface CallEdge {
  /** Name of the enclosing symbol (function / method / class), or
   * `null` when the call is at module top-level. */
  from: string | null;
  /** Bare callee name. For member calls (`a.b()`) this is the
   * property name (`b`); for plain calls it is the identifier. */
  to: string;
  /** 1-indexed line of the call expression. */
  line: number;
}

/** The full set of import + call edges extracted from one source file. */
export interface CodeEdges {
  imports: ImportEdge[];
  calls: CallEdge[];
}

export interface SymbolEntry {
  /** Bare identifier — `AuthHandler`, not `class AuthHandler`. */
  name: string;
  kind: SymbolKind;
  /** 1-indexed line in the source. */
  startLine: number;
  /** 1-indexed line at the end of the declaration. */
  endLine: number;
}

/** Three-part lookup key for content + symbols. The `sourceId` is
 * the canonical identifier (typically a URL); `version` is the
 * source-specific version handle (git ref, etag, content hash); the
 * `itemId` is the source-local path (file path, page id, etc.). */
export interface IndexKey {
  /** Today named `repoUrl` for git sources; generalises to source
   * URLs (S3 bucket URL, wiki space URL) for other adapters. */
  sourceId: string;
  /** Git ref for code; etag / last-modified / content-hash for
   * non-git sources. Empty string is the canonical "default" /
   * "latest" sentinel. */
  version: string;
  /** Item identifier within the source — usually a path. */
  itemId: string;
}

// NUL byte as separator: never appears in URLs, refs, or paths, so
// concatenation can't collide. The NUL also makes the
// `(sourceId, version)` prefix a clean substring boundary for bulk
// invalidations + listIndexedItems.
const SEP = '\x00';
function flatKey(key: IndexKey): string {
  return `${key.sourceId}${SEP}${key.version}${SEP}${key.itemId}`;
}
function versionPrefix(sourceId: string, version: string): string {
  return `${sourceId}${SEP}${version}${SEP}`;
}

/** Cached content + the metadata needed to validate it later.
 * `version` is the source-specific version handle (git blob sha,
 * FS content hash, Trello dateLastActivity, etc.) — the value
 * `SourceAdapter.isFresh` will be called with. `cachedAt` is the
 * ms-epoch timestamp of the last successful fetch or refresh;
 * `wrapWithCache` uses it to gate freshness checks behind a TTL. */
export interface CachedContent {
  content: string;
  version: string;
  cachedAt: number;
}

/** A ContextStore instance — content cache + symbol cache + the
 * housekeeping that keeps them in sync (set-content drops the
 * matching symbols entry; set-symbols presumes content is fresh).
 *
 * The module exports a default singleton (`contextStore`) plus a
 * factory (`createContextStore`) so tests and multi-tenant
 * consumers can spin up isolated instances. */
export interface ContextStore {
  /** Returns just the cached content string. Sugar over `getCached`
   * for consumers (like `grep`) that don't care about version /
   * cachedAt. */
  getContent(key: IndexKey): string | undefined;
  /** Returns the full cached record (content + version handle +
   * cachedAt timestamp). Used by `wrapWithCache` for freshness
   * validation. */
  getCached(key: IndexKey): CachedContent | undefined;
  /** Stores content with an optional version handle. `cachedAt` is
   * set to `now()` (defaults to `Date.now`; injectable for tests).
   * Pass an empty `version` when the source has no version concept
   * (or the caller doesn't have one to record). */
  setContent(key: IndexKey, content: string, version?: string, now?: () => number): void;
  getSymbols(key: IndexKey): SymbolEntry[] | undefined;
  setSymbols(key: IndexKey, entries: SymbolEntry[]): void;
  getEdges(key: IndexKey): CodeEdges | undefined;
  setEdges(key: IndexKey, edges: CodeEdges): void;
  /** Refreshes the `cachedAt` timestamp on an existing entry
   * without touching content or version. `wrapWithCache` calls this
   * after a successful `isFresh` check so the next read can serve
   * from cache without re-checking. No-op when the entry is absent. */
  touch(key: IndexKey, now?: () => number): void;
  /** Drop content, symbols, and edges for one item. */
  invalidateItem(key: IndexKey): void;
  /** Drop every entry (content + symbols + edges) for one
   * `(sourceId, version)` — used when a commit lands on the ref,
   * or an etag changes. */
  invalidateVersion(sourceId: string, version: string): void;
  /** Items under a given `(sourceId, version)` that have cached
   * content. Backs `grep` and repo-map style listings. */
  listIndexedItems(sourceId: string, version: string): string[];
  /** Drop everything. Test affordance; in production state lives
   * the lifetime of the host process. */
  clearAll(): void;
  /** Serialise the whole store (content + symbols) to a JSON string —
   * the *park* half of park/restore. Restore by passing the result to
   * `createContextStore({ serialized })`. Versioned + round-trips, so a
   * stateless host can put a warm cache down and pick it up later. */
  serialize(): string;
}

/** Wire snapshot of a ContextStore — both maps as entry arrays,
 * versioned so a format change is detectable on restore. */
interface StoreSnapshot {
  v: number;
  contents: Array<[string, CachedContent]>;
  symbols: Array<[string, SymbolEntry[]]>;
  edges: Array<[string, CodeEdges]>;
}
const SNAPSHOT_VERSION = 2;

export interface CreateContextStoreOptions {
  /** Restore from a prior `serialize()` snapshot. Malformed input or a
   * version mismatch yields an empty store (never throws) — a stale
   * snapshot format degrades to a cold start, not a crash. */
  serialized?: string;
}

export function createContextStore(options: CreateContextStoreOptions = {}): ContextStore {
  const contents = new Map<string, CachedContent>();
  const symbols = new Map<string, SymbolEntry[]>();
  const edges = new Map<string, CodeEdges>();

  if (options.serialized !== undefined) {
    try {
      const snap = JSON.parse(options.serialized) as StoreSnapshot;
      if (snap && snap.v === SNAPSHOT_VERSION) {
        for (const [k, v] of snap.contents ?? []) contents.set(k, v);
        for (const [k, v] of snap.symbols ?? []) symbols.set(k, v);
        for (const [k, v] of snap.edges ?? []) edges.set(k, v);
      }
    } catch {
      // Malformed snapshot → cold start (empty store).
    }
  }

  return {
    getContent(key) {
      return contents.get(flatKey(key))?.content;
    },
    getCached(key) {
      return contents.get(flatKey(key));
    },
    setContent(key, content, version = '', now = Date.now) {
      const k = flatKey(key);
      contents.set(k, { content, version, cachedAt: now() });
      // Content changed → any cached symbols and edges for this
      // item are stale; drop them. The next getSymbols / getEdges
      // miss tells the caller to re-parse.
      symbols.delete(k);
      edges.delete(k);
    },
    getSymbols(key) {
      return symbols.get(flatKey(key));
    },
    setSymbols(key, entries) {
      symbols.set(flatKey(key), entries);
    },
    getEdges(key) {
      return edges.get(flatKey(key));
    },
    setEdges(key, codeEdges) {
      edges.set(flatKey(key), codeEdges);
    },
    touch(key, now = Date.now) {
      const k = flatKey(key);
      const existing = contents.get(k);
      if (existing) {
        contents.set(k, { ...existing, cachedAt: now() });
      }
    },
    invalidateItem(key) {
      const k = flatKey(key);
      contents.delete(k);
      symbols.delete(k);
      edges.delete(k);
    },
    invalidateVersion(sourceId, version) {
      const prefix = versionPrefix(sourceId, version);
      for (const k of contents.keys()) {
        if (k.startsWith(prefix)) contents.delete(k);
      }
      for (const k of symbols.keys()) {
        if (k.startsWith(prefix)) symbols.delete(k);
      }
      for (const k of edges.keys()) {
        if (k.startsWith(prefix)) edges.delete(k);
      }
    },
    listIndexedItems(sourceId, version) {
      const prefix = versionPrefix(sourceId, version);
      const out: string[] = [];
      for (const k of contents.keys()) {
        if (k.startsWith(prefix)) {
          out.push(k.slice(prefix.length));
        }
      }
      return out.sort();
    },
    clearAll() {
      contents.clear();
      symbols.clear();
      edges.clear();
    },
    serialize() {
      const snap: StoreSnapshot = {
        v: SNAPSHOT_VERSION,
        contents: [...contents.entries()],
        symbols: [...symbols.entries()],
        edges: [...edges.entries()],
      };
      return JSON.stringify(snap);
    },
  };
}

/** Default singleton used by typical consumers. Tests and isolated
 * use cases should prefer `createContextStore()`. */
export const contextStore: ContextStore = createContextStore();

// ============================================================
// Grep — substring search over cached content
// ============================================================

export interface GrepScope {
  /** Set of `(sourceId, version)` pairs to search across. */
  sources: Array<{ sourceId: string; version: string }>;
}

export interface GrepHit {
  sourceId: string;
  itemId: string;
  /** 1-indexed line number. */
  lineNumber: number;
  /** The full matching line. */
  line: string;
  /** Up to `contextLines` lines before the hit (default 2). */
  contextBefore: string[];
  /** Up to `contextLines` lines after the hit (default 2). */
  contextAfter: string[];
}

export interface GrepOptions {
  /** Hard cap on hits returned. Default 50. */
  maxResults?: number;
  /** Case-insensitive substring match. Default false (case-sensitive). */
  ignoreCase?: boolean;
  /** Lines of context before + after each hit. Default 2. */
  contextLines?: number;
  /** Store to search. Defaults to the module's singleton. */
  store?: ContextStore;
}

export const DEFAULT_GREP_MAX = 50;
export const DEFAULT_GREP_CONTEXT = 2;

/** Match one item's content against the (pre-lowercased, when
 * case-insensitive) needle, producing at most `budget` hits. The
 * single matching kernel shared by the pure `grep` and the lazy
 * `grepSource` path. Sharing it makes per-line matching identical,
 * but the equal-hits contract also depends on the call sites: `grep`
 * passes its remaining capacity (`max - hits.length`) per call, while
 * `grepSource` passes the full `max` per file — so one file may yield
 * up to `max` hits on its own — and applies the cap once, over the
 * ordered accumulation, when assembling the settled prefix. */
export function matchContent(
  sourceId: string,
  itemId: string,
  content: string,
  needle: string,
  ignoreCase: boolean,
  context: number,
  budget: number
): GrepHit[] {
  const hits: GrepHit[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (hits.length >= budget) break;
    const haystack = ignoreCase ? lines[i].toLowerCase() : lines[i];
    if (!haystack.includes(needle)) continue;
    hits.push({
      sourceId,
      itemId,
      lineNumber: i + 1,
      line: lines[i],
      contextBefore: lines.slice(Math.max(0, i - context), i),
      contextAfter: lines.slice(i + 1, i + 1 + context),
    });
  }
  return hits;
}

/** Plain-substring search across cached content. Operates on items
 * the consumer has fetched into the store — does not fan out to
 * the underlying source. Pure local lookup. */
export function grep(pattern: string, scope: GrepScope, options: GrepOptions = {}): GrepHit[] {
  const max = options.maxResults ?? DEFAULT_GREP_MAX;
  const context = options.contextLines ?? DEFAULT_GREP_CONTEXT;
  const ignoreCase = options.ignoreCase ?? false;
  const store = options.store ?? contextStore;
  const needle = ignoreCase ? pattern.toLowerCase() : pattern;
  const hits: GrepHit[] = [];

  for (const { sourceId, version } of scope.sources) {
    const items = store.listIndexedItems(sourceId, version);
    for (const itemId of items) {
      if (hits.length >= max) return hits;
      const content = store.getContent({ sourceId, version, itemId });
      if (content === undefined) continue;
      hits.push(
        ...matchContent(sourceId, itemId, content, needle, ignoreCase, context, max - hits.length)
      );
    }
  }
  return hits;
}

/** Default ms-window during which the wrapper serves cache without
 * asking the source whether the held version is still current.
 * 10s is the starting position — long enough to cover a tool-loop's
 * burst of correlated reads, short enough that the cheap upstream
 * ping doesn't pile up. Per-call override via `validationTtlMs`.
 * It's a dial; tune from observed cost vs staleness, not theory. */
export const DEFAULT_VALIDATION_TTL_MS = 10_000;
