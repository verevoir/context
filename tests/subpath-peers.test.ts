import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** What the compiler makes of the modules: the names they export and the
 * packages their declarations refer to. Every peer is optional, so a
 * consumer that type-checks declaration files installs only what its
 * subpath's declarations name: a stray package there breaks that
 * consumer's build. The declarations are read as emitted because the
 * compiler writes inferred types into them as `import("…")`, which no
 * source import line shows. */

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** A decided ceiling, not a measurement: six times vitest's 10s hook
 * default, to leave room for compiling all of `src` on a cold runner.
 * Too low and the suite flakes; too high and a hung compile is reported
 * that much later. */
const COMPILE_TIMEOUT_MS = 60_000;

const manifest = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
  exports: Record<string, { types?: string }>;
};

const ALLOWED_PEERS: Array<[string, string[]]> = [
  ['.', ['@verevoir/sources']],
  ['./github', ['@verevoir/sources']],
  ['./gitlab', ['@verevoir/sources']],
  ['./fs', ['@verevoir/sources']],
  ['./notion', ['@verevoir/sources']],
  // No peer, as README.md says of `/code`: deliberately stricter than
  // allowing the tree-sitter packages it imports when it runs.
  ['./code', []],
  ['./concept-network', []],
  ['./workflows', ['@verevoir/workflows']],
];

const ROOT_EXPORTS = [
  'CachedContent',
  'CallEdge',
  'CodeEdges',
  'ContextStore',
  'CreateContextStoreOptions',
  'DEFAULT_VALIDATION_TTL_MS',
  'DEFAULT_WARM_EXCLUDE',
  'DEFAULT_WARM_INCLUDE',
  'GrepHit',
  'GrepOptions',
  'GrepScope',
  'ImportEdge',
  'IndexKey',
  'SymbolEntry',
  'SymbolKind',
  'WarmSourceOptions',
  'WarmSourceResult',
  'WrapWithCacheOptions',
  'contextStore',
  'createContextStore',
  'grep',
  'grepSource',
  'warmSource',
  'wrapWithCache',
];

const WORKFLOWS_EXPORTS = ['WrapWorkflowWithCacheOptions', 'wrapWorkflowWithCache'];

const declarations = new Map<string, string>();
let program: ts.Program;

const diagnosticsHost: ts.FormatDiagnosticsHost = {
  getCurrentDirectory: () => ROOT,
  getCanonicalFileName: (fileName) => fileName,
  getNewLine: () => ts.sys.newLine,
};

function failOn(what: string, diagnostics: readonly ts.Diagnostic[]): void {
  if (diagnostics.length === 0) return;
  throw new Error(`${what}:\n${ts.formatDiagnostics(diagnostics, diagnosticsHost)}`);
}

function readBuildConfig(path: string): ts.ParsedCommandLine {
  const { config, error } = ts.readConfigFile(path, ts.sys.readFile);
  failOn(`could not read ${path}; restore or correct it`, error ? [error] : []);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
  failOn(`could not use ${path}; correct what the compiler reports`, parsed.errors);
  return parsed;
}

function checkEmit({ emitSkipped, diagnostics }: ts.EmitResult): void {
  failOn('could not emit declarations; correct what the compiler reports', diagnostics);
  if (emitSkipped) {
    throw new Error('the compiler skipped the emit; run `npm run build` to see why');
  }
}

/** One program serves both the export names and the declarations. It
 * reads the build's own config, so what is checked is what is published. */
beforeAll(() => {
  const parsed = readBuildConfig(resolve(ROOT, 'tsconfig.build.json'));
  program = ts.createProgram(parsed.fileNames, {
    ...parsed.options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    declarationMap: false,
    sourceMap: false,
  });
  const result = program.emit(undefined, (fileName, text) => {
    declarations.set(resolve(fileName), text);
  });
  checkEmit(result);
}, COMPILE_TIMEOUT_MS);

function parseDeclarations(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

function specifiersIn(file: ts.SourceFile): string[] {
  const found = file.typeReferenceDirectives.map((directive) => directive.fileName);
  // A reference path is relative to its file even when written without `./`.
  for (const { fileName } of file.referencedFiles) {
    found.push(fileName.startsWith('.') ? fileName : `./${fileName}`);
  }
  const add = (node: ts.Node): void => {
    if (ts.isStringLiteral(node)) found.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      add(node.moduleReference.expression);
    } else if (ts.isModuleDeclaration(node)) {
      add(node.name);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function packageName(specifier: string): string {
  const segments = specifier.split('/');
  return segments.slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
}

function isNodeBuiltin(specifier: string): boolean {
  return (
    specifier === 'node' ||
    specifier.startsWith('node:') ||
    builtinModules.includes(packageName(specifier))
  );
}

function entryFor(subpath: string): string {
  const types = manifest.exports[subpath]?.types;
  if (!types) throw new Error(`package.json exports no types for ${subpath}`);
  return resolve(ROOT, types);
}

function packagesReachedFrom(entry: string, emitted: ReadonlyMap<string, string>): string[] {
  const packages = new Set<string>();
  const pending = [entry];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const path = pending.pop() as string;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = emitted.get(path);
    // A missing file must fail: skipping it would pass on what was never read.
    if (text === undefined) throw new Error(`no declarations emitted at ${path}`);
    for (const specifier of specifiersIn(parseDeclarations(path, text))) {
      if (specifier.startsWith('.')) {
        pending.push(resolve(dirname(path), specifier.replace(/\.js$/, '.d.ts')));
      } else if (!isNodeBuiltin(specifier)) {
        packages.add(packageName(specifier));
      }
    }
  }
  return [...packages].sort();
}

function packagesNamedBy(subpath: string): string[] {
  return packagesReachedFrom(entryFor(subpath), declarations);
}

/** Read through the type checker, since type-only exports leave nothing
 * on the module object at runtime. */
function exportedNames(modulePath: string): string[] {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(resolve(ROOT, modulePath));
  const symbol = source && checker.getSymbolAtLocation(source);
  if (!symbol) throw new Error(`no module at ${modulePath}`);
  return checker
    .getExportsOfModule(symbol)
    .map((exported) => exported.name)
    .sort();
}

describe('what the root and the workflows subpath export', () => {
  it.each([
    ['src/index.ts', ROOT_EXPORTS],
    ['src/workflows/index.ts', WORKFLOWS_EXPORTS],
  ])('%s exports exactly its listed names, types included', (modulePath, names) => {
    expect(exportedNames(modulePath)).toEqual([...names].sort());
  });
});

describe('the peers each subpath declares', () => {
  it('has a peer row for every subpath package.json exports', () => {
    expect(ALLOWED_PEERS.map(([subpath]) => subpath).sort()).toEqual(
      Object.keys(manifest.exports).sort()
    );
  });

  it.each(ALLOWED_PEERS)(
    '%s: its emitted declarations name no package but its allowed peers',
    (subpath, allowed) => {
      const foreign = packagesNamedBy(subpath).filter((name) => !allowed.includes(name));

      expect(foreign, 'see "Subpaths" in README.md: each peer is optional').toEqual([]);
    }
  );

  it.each([
    ['.', '@verevoir/sources'],
    ['./notion', '@verevoir/sources'],
    ['./workflows', '@verevoir/workflows'],
  ])('%s: the declaration walk finds %s', (subpath, peer) => {
    expect(packagesNamedBy(subpath)).toContain(peer);
  });

  it.each([
    ['import = require', "import dep = require('required-pkg');", 'required-pkg'],
    ['declare module', "declare module 'augmented-pkg' {}", 'augmented-pkg'],
    ['reference types', '/// <reference types="typed-pkg" />', 'typed-pkg'],
    ['reference path', '/// <reference path="sibling.d.ts" />', './sibling.d.ts'],
  ])('a specifier written as %s is reported by the walk', (_form, text, specifier) => {
    expect(specifiersIn(parseDeclarations('form.d.ts', text))).toEqual([specifier]);
  });

  it('the walk throws, naming the file, when a relative import was not emitted', () => {
    const entry = resolve(ROOT, 'dist/synthetic.d.ts');
    const emitted = new Map([[entry, "import './missing.js';"]]);

    expect(() => packagesReachedFrom(entry, emitted)).toThrow(
      `no declarations emitted at ${resolve(ROOT, 'dist/missing.d.ts')}`
    );
  });
});

describe('a compile that fails', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'subpath-peers-'));
  const unknownOption = join(scratch, 'unknown-option.json');
  writeFileSync(unknownOption, '{ "compilerOptions": { "nope": true } }');
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it.each([
    ['a missing config', join(scratch, 'absent.json'), /could not read .*absent\.json/],
    ['an unknown option', unknownOption, /unknown-option\.json[\s\S]*Unknown compiler option/],
  ])('%s is reported with the file and the reason', (_case, path, message) => {
    expect(() => readBuildConfig(path)).toThrow(message);
  });

  const diagnostic: ts.Diagnostic = {
    category: ts.DiagnosticCategory.Error,
    code: 4025,
    file: undefined,
    start: undefined,
    length: undefined,
    messageText: 'a private name is exported',
  };

  it.each([
    ['an emit diagnostic is reported with its reason', [diagnostic], /a private name is exported/],
    ['a skipped emit is reported with where to look', [], /skipped the emit; run `npm run build`/],
  ])('%s', (_case, diagnostics, message) => {
    expect(() => checkEmit({ emitSkipped: true, diagnostics })).toThrow(message);
  });
});
