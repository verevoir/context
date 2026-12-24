import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Parser from 'tree-sitter';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { LANGUAGE_PROBLEM_REASONS, loadGrammars } from '../../src/code/grammars.js';
import { createContextStore, type ContextStore } from '../../src/index.js';

type CodeModule = typeof import('../../src/code/index.js');

const TABLE: Array<[string, string]> = [
  ['typescript', 'tree-sitter-typescript'],
  ['tsx', 'tree-sitter-typescript'],
  ['javascript', 'tree-sitter-javascript'],
  ['python', 'tree-sitter-python'],
  ['java', 'tree-sitter-java'],
  ['csharp', 'tree-sitter-c-sharp'],
  ['go', 'tree-sitter-go'],
  ['scala', 'tree-sitter-scala'],
  ['c', 'tree-sitter-c'],
  ['cpp', 'tree-sitter-cpp'],
  ['shell', 'tree-sitter-bash'],
  ['powershell', 'tree-sitter-powershell'],
];

const STUB_MODULE = { default: { typescript: {}, tsx: {} } };

/** An import function on which only `name` behaves differently. */
function importing(name: string, load: () => Promise<unknown>) {
  return (requested: string): Promise<unknown> =>
    requested === name ? load() : Promise.resolve(STUB_MODULE);
}

function notFound(name: string): Error {
  return Object.assign(new Error(`Cannot find package '${name}' imported from /app/grammars.js`), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
}

const acceptAll = (): void => {};

const readRoot = (file: string): string =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

const manifest = JSON.parse(readRoot('package.json')) as {
  devDependencies: Record<string, string>;
  peerDependenciesMeta: Record<string, { optional?: boolean }>;
};

describe('loadGrammars with an injected import', () => {
  // Errors as Node itself words them, collected in a child process so that
  // the test runner's own handling of import() has no part in them.
  const nodeErrors: Record<string, { code: string; message: string }> = {};
  let scratch: string;

  function fakePackage(name: string, files: Record<string, string>): void {
    const folder = join(scratch, 'node_modules', name);
    mkdirSync(folder, { recursive: true });
    const manifestText = JSON.stringify({ name, type: 'module', main: 'index.js' });
    writeFileSync(join(folder, 'package.json'), manifestText);
    for (const [file, text] of Object.entries(files)) writeFileSync(join(folder, file), text);
  }

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), 'grammar-errors-'));
    fakePackage('tree-sitter-go', {});
    fakePackage('tree-sitter-python', { 'index.js': "import 'tree-sitter-absent-dependency';" });
    fakePackage('tree-sitter-scala', {
      'index.js':
        "import { createRequire } from 'node:module';\n" +
        "createRequire(import.meta.url)('./binding.node');",
      'binding.node': 'not a binary',
    });
    const names = ['tree-sitter-java', 'tree-sitter-go', 'tree-sitter-python', 'tree-sitter-scala'];
    const probe = join(scratch, 'probe.mjs');
    writeFileSync(
      probe,
      `const errors = {};
for (const name of ${JSON.stringify(names)}) {
  try {
    await import(name);
  } catch (error) {
    errors[name] = { code: error.code, message: error.message };
  }
}
process.stdout.write(JSON.stringify(errors));
`
    );
    Object.assign(
      nodeErrors,
      JSON.parse(execFileSync(process.execPath, [probe], { encoding: 'utf8' }))
    );
    const imported = names.filter((name) => !(name in nodeErrors));
    if (imported.length > 0) {
      throw new Error(
        `${imported.join(', ')} imported without failing from ${scratch}: ` +
          'a node_modules above the temporary folder may hold it'
      );
    }
  });

  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it('one missing package leaves every other language loaded', async () => {
    const { grammars } = await loadGrammars(
      acceptAll,
      importing('tree-sitter-java', () => Promise.reject(notFound('tree-sitter-java')))
    );

    expect([...grammars.keys()].sort()).toEqual(
      TABLE.map(([language]) => language)
        .filter((language) => language !== 'java')
        .sort()
    );
  });

  it('with every package missing, problems name each language and its package in table order', async () => {
    const { problems } = await loadGrammars(acceptAll, (name) => Promise.reject(notFound(name)));

    expect(problems.map((problem) => [problem.language, problem.package])).toEqual(TABLE);
  });

  it('a missing tree-sitter-typescript is reported for typescript and for tsx', async () => {
    const { problems } = await loadGrammars(
      acceptAll,
      importing('tree-sitter-typescript', () => Promise.reject(notFound('tree-sitter-typescript')))
    );

    expect(problems.map((problem) => problem.language)).toEqual(['typescript', 'tsx']);
  });

  it('every grammar is requested before any has arrived', async () => {
    const requested: string[] = [];
    const release: Array<() => void> = [];
    const loading = loadGrammars(acceptAll, (name) => {
      requested.push(name);
      return new Promise((resolve) => release.push(() => resolve(STUB_MODULE)));
    });
    await new Promise((resolve) => setImmediate(resolve));
    const requestedWhileNoneHadArrived = [...requested];
    release.forEach((arrive) => arrive());
    await loading;

    expect(requestedWhileNoneHadArrived).toEqual(TABLE.map(([, name]) => name));
  });

  it('an import function that throws synchronously gives a problem, not a rejection', async () => {
    const { problems } = await loadGrammars(
      acceptAll,
      importing('tree-sitter-java', () => {
        throw new Error('thrown at once');
      })
    );

    expect(problems.map((problem) => problem.language)).toEqual(['java']);
  });

  it.each([
    ['the grammar package absent', 'grammar-not-installed', 'tree-sitter-java'],
    ['installed, its main file missing', 'grammar-load-failed', 'tree-sitter-go'],
    ['installed, a dependency missing', 'grammar-load-failed', 'tree-sitter-python'],
    ['installed, native binary unreadable', 'grammar-load-failed', 'tree-sitter-scala'],
  ])('%s is reported as %s', async (_case, reason, name) => {
    const { code, message } = nodeErrors[name];
    const error = Object.assign(new Error(message), { code });

    const { problems } = await loadGrammars(
      acceptAll,
      importing(name, () => Promise.reject(error))
    );

    expect(problems.map((problem) => problem.reason)).toEqual([reason]);
  });

  it('a grammar the parser check refuses is reported as grammar-load-failed', async () => {
    const refused = {};
    const { problems } = await loadGrammars(
      (grammar) => {
        if (grammar === refused) throw new Error('incompatible language version');
      },
      importing('tree-sitter-java', () => Promise.resolve({ default: refused }))
    );

    expect(problems.map((problem) => problem.reason)).toEqual(['grammar-load-failed']);
  });

  it.each([
    [
      'an absent default export',
      'java',
      'tree-sitter-java',
      {},
      'tree-sitter-java has no default export',
    ],
    [
      'an absent tsx member',
      'tsx',
      'tree-sitter-typescript',
      { default: { typescript: {} } },
      'tree-sitter-typescript has no tsx export',
    ],
  ])(
    '%s is a load failure in our own words, never offered to the parser',
    async (_case, language, name, module, message) => {
      const offered: unknown[] = [];
      const { problems } = await loadGrammars(
        (grammar) => {
          offered.push(grammar);
        },
        importing(name, () => Promise.resolve(module))
      );

      expect({ problems, offeredUndefined: offered.includes(undefined) }).toEqual({
        problems: [{ language, package: name, reason: 'grammar-load-failed', message }],
        offeredUndefined: false,
      });
    }
  );

  it.each([
    ['an Error', new Error('the binary is for another platform')],
    ['a plain string', 'the binary is for another platform'],
  ])(
    'the message is what the import threw, unchanged, when it throws %s',
    async (_case, thrown) => {
      const { problems } = await loadGrammars(
        acceptAll,
        importing('tree-sitter-java', () => Promise.reject(thrown))
      );

      expect(problems.map((problem) => problem.message)).toEqual([
        'the binary is for another platform',
      ]);
    }
  );

  it('the grammar packages are exactly the optional tree-sitter-* peers in package.json', async () => {
    const { problems } = await loadGrammars(acceptAll, (name) => Promise.reject(notFound(name)));

    const optionalPeers = Object.entries(manifest.peerDependenciesMeta)
      .filter(([name, meta]) => name.startsWith('tree-sitter-') && meta.optional)
      .map(([name]) => name);
    expect([...new Set(problems.map((problem) => problem.package))].sort()).toEqual(
      optionalPeers.sort()
    );
  });
});

describe('the real packages', () => {
  it.each([
    ['shell', 'echo "hello"\n'],
    ['powershell', 'Write-Output "hello"\n'],
  ] as const)('a line of %s parses without error on the real parser', async (language, line) => {
    const parser = new Parser();
    const { grammars } = await loadGrammars((grammar) => {
      parser.setLanguage(grammar as Parameters<Parser['setLanguage']>[0]);
    });
    parser.setLanguage(grammars.get(language) as Parameters<Parser['setLanguage']>[0]);

    const { rootNode } = parser.parse(line);

    expect({ type: rootNode.type, hasError: rootNode.hasError }).toEqual({
      type: 'program',
      hasError: false,
    });
  });
});

describe('@verevoir/context/code with and without its grammars', () => {
  const GRAMMARS_MODULE = '../../src/code/grammars.js';
  const JAVA = 'class Unread { void run() { helper(); } }';
  const SOURCE_ID = '/repo';
  const scope = { sources: [{ sourceId: SOURCE_ID, version: '' }] };
  const key = (itemId: string) => ({ sourceId: SOURCE_ID, version: '', itemId });
  const nativeError = Object.assign(new Error('invalid ELF header'), { code: 'ERR_DLOPEN_FAILED' });
  const absentError = notFound('tree-sitter-java');

  /** Java and C# are absent, Python's binary fails, Scala's export is no
   * grammar, and the TypeScript package has its `tsx` member only. */
  async function unreadImport(name: string): Promise<unknown> {
    if (name === 'tree-sitter-java') throw absentError;
    if (name === 'tree-sitter-c-sharp') throw notFound(name);
    if (name === 'tree-sitter-python') throw nativeError;
    if (name === 'tree-sitter-scala') return { default: {} };
    if (name === 'tree-sitter-typescript') {
      const real = (await import(name)) as { default: { tsx: unknown } };
      return { default: { tsx: real.default.tsx } };
    }
    return import(name);
  }

  let unread: CodeModule;
  let full: CodeModule;

  beforeAll(async () => {
    // Only the import function is replaced: the parser check that index.ts
    // passes in is the real one.
    vi.doMock(GRAMMARS_MODULE, async () => {
      const real =
        await vi.importActual<typeof import('../../src/code/grammars.js')>(GRAMMARS_MODULE);
      return {
        ...real,
        loadGrammars: (accepts: (grammar: unknown) => void) =>
          real.loadGrammars(accepts, unreadImport),
      };
    });
    vi.resetModules();
    unread = await import('../../src/code/index.js');
    vi.doUnmock(GRAMMARS_MODULE);
    vi.resetModules();
    full = await import('../../src/code/index.js');
  });

  function storeWith(files: Record<string, string>): ContextStore {
    const store = createContextStore();
    for (const [itemId, content] of Object.entries(files)) store.setContent(key(itemId), content);
    return store;
  }

  function thrownBy(act: () => unknown): Error {
    try {
      act();
    } catch (error) {
      return error as Error;
    }
    throw new Error('expected a throw, and nothing was thrown');
  }

  it('languageProblems() is empty when every grammar loads', () => {
    expect(full.languageProblems()).toEqual([]);
  });

  it.each(['run.sh', 'run.ps1'])('%s is not detected as a language', (path) => {
    expect(full.detectLanguage(path)).toBeNull();
  });

  it('a file whose parse throws is stored as having no symbols or edges', () => {
    const store = createContextStore();
    // Malformed source does not make the parser throw; a non-string does.
    store.setContent(key('a.ts'), 42 as unknown as string);

    full.findSymbols('', scope, { store });
    full.edgesForItem(store, SOURCE_ID, '', 'a.ts');

    expect({
      symbols: store.getSymbols(key('a.ts')),
      edges: store.getEdges(key('a.ts')),
    }).toEqual({ symbols: [], edges: { imports: [], calls: [] } });
  });

  it('a grammar the real parser refuses is reported as grammar-load-failed', () => {
    const scala = unread.languageProblems().find((problem) => problem.language === 'scala');

    expect(scala).toMatchObject({
      language: 'scala',
      package: 'tree-sitter-scala',
      reason: 'grammar-load-failed',
    });
  });

  it.each([
    ['missing', 'Unread.java'],
    ['refused by the real parser', 'Unread.scala'],
  ])('neither symbols nor edges are stored for a file whose grammar is %s', (_case, itemId) => {
    const store = storeWith({ [itemId]: 'class Unread {}' });

    unread.findSymbols('', scope, { store });
    unread.edgesForItem(store, SOURCE_ID, '', itemId);

    expect({
      symbols: store.getSymbols(key(itemId)),
      edges: store.getEdges(key(itemId)),
    }).toEqual({ symbols: undefined, edges: undefined });
  });

  const install = 'Install it';
  const reinstall = 'Reinstall it together with tree-sitter';

  it.each([
    ['parseSymbols', 'java', 'tree-sitter-java', 'grammar-not-installed', install, reinstall],
    ['parseCode', 'java', 'tree-sitter-java', 'grammar-not-installed', install, reinstall],
    ['parseCode', 'csharp', 'tree-sitter-c-sharp', 'grammar-not-installed', install, reinstall],
    ['parseCode', 'python', 'tree-sitter-python', 'grammar-load-failed', reinstall, install],
    ['parseCode', 'scala', 'tree-sitter-scala', 'grammar-load-failed', reinstall, install],
    [
      'parseCode',
      'typescript',
      'tree-sitter-typescript',
      'grammar-load-failed',
      reinstall,
      install,
    ],
  ] as const)(
    '%s for %s throws the language, its package %s, reason, own remedy and cause',
    (parse, language, packageName, reason, remedy, otherRemedy) => {
      const underlying = unread
        .languageProblems()
        .find((problem) => problem.language === language)?.message;

      const { message } = thrownBy(() => unread[parse](language, ''));

      const parts = [
        `Cannot parse ${language}`,
        `The package ${packageName}`,
        reason,
        remedy,
        'then restart',
        `Cause: ${underlying}`,
      ];
      expect({
        missing: parts.filter((part) => !message.includes(part)),
        hasOtherRemedy: message.includes(otherRemedy),
      }).toEqual({ missing: [], hasOtherRemedy: false });
    }
  );

  it('parseCode reads tsx when only the typescript member of its package is absent', () => {
    const { symbols } = unread.parseCode('tsx', 'function Shown() { return <p />; }');

    expect(symbols.map((symbol) => symbol.name)).toEqual(['Shown']);
  });

  it.each([
    ['java', absentError],
    ['python', nativeError],
  ] as const)(
    'the error thrown for %s carries what its import threw as its cause',
    (language, thrown) => {
      expect(thrownBy(() => unread.parseCode(language, '')).cause).toBe(thrown);
    }
  );

  it('importing /code rejects when tree-sitter itself cannot be loaded', async () => {
    vi.doMock('tree-sitter', () => {
      throw new Error('no parser here');
    });
    vi.resetModules();
    try {
      const failure: Error | undefined = await import('../../src/code/index.js').then(
        () => undefined,
        (error: Error) => error
      );

      // The test runner may wrap what a mock throws, keeping it as the cause.
      expect(((failure?.cause ?? failure) as Error | undefined)?.message).toBe('no parser here');
    } finally {
      vi.doUnmock('tree-sitter');
      vi.resetModules();
    }
  });

  it('findSymbols finds Go names beside an unread Java file', () => {
    const store = storeWith({
      'Unread.java': JAVA,
      'found.go': 'package main\n\nfunc Findable() {}\n',
    });

    const hits = unread.findSymbols('', scope, { store });

    expect(hits.map((hit) => hit.name)).toEqual(['Findable']);
  });

  it('edgesForItem gives an empty graph for an unread file', () => {
    const store = storeWith({ 'Unread.java': JAVA });

    expect(unread.edgesForItem(store, SOURCE_ID, '', 'Unread.java')).toEqual({
      imports: [],
      calls: [],
    });
  });

  it('symbols and edges already cached for an unread language are still returned', () => {
    const store = storeWith({ 'Unread.java': JAVA });
    const symbol = { name: 'Cached', kind: 'class' as const, startLine: 1, endLine: 1 };
    const edges = { imports: [], calls: [{ from: null, to: 'cached', line: 1 }] };
    store.setSymbols(key('Unread.java'), [symbol]);
    store.setEdges(key('Unread.java'), edges);

    expect({
      names: unread.findSymbols('', scope, { store }).map((hit) => hit.name),
      edges: unread.edgesForItem(store, SOURCE_ID, '', 'Unread.java'),
    }).toEqual({ names: ['Cached'], edges });
  });

  it("a store parked by a run without the grammar gives the file's symbols and edges in a run that has it", () => {
    const parked = storeWith({ 'Unread.java': JAVA });
    unread.findSymbols('', scope, { store: parked });
    unread.edgesForItem(parked, SOURCE_ID, '', 'Unread.java');

    const store = createContextStore({ serialized: parked.serialize() });

    expect({
      names: full.findSymbols('', scope, { store }).map((hit) => hit.name),
      calls: full.edgesForItem(store, SOURCE_ID, '', 'Unread.java')?.calls,
    }).toEqual({ names: ['Unread', 'run'], calls: [{ from: 'run', to: 'helper', line: 1 }] });
  });

  it('changing a returned problem list does not change the next call', () => {
    const before = structuredClone(unread.languageProblems());

    const returned = unread.languageProblems();
    returned[0].message = 'changed by the caller';
    returned.push({ ...returned[0] });

    expect(unread.languageProblems()).toEqual(before);
  });
});

describe('the listings in the documents', () => {
  /** The rows of the table headed by `column`, without their backticks. */
  function tableRows(file: string, column: string): string[][] {
    const after = readRoot(file).split(/^#+ When a grammar does not load$/m)[1] ?? '';
    const lines = after.split(/^#/m)[0].split('\n');
    const header = lines.findIndex((line) => line.startsWith(`| \`${column}\``));
    if (header === -1) return [];
    const rows = lines.slice(header + 2);
    const end = rows.findIndex((line) => !line.startsWith('|'));
    return rows.slice(0, end).map((row) =>
      row
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim().replaceAll('`', ''))
    );
  }

  it.each(['README.md', 'llms.txt'])('%s lists exactly the reasons a caller can meet', (file) => {
    const listed = tableRows(file, 'reason').map(([reason]) => reason);

    expect(listed.sort()).toEqual([...LANGUAGE_PROBLEM_REASONS].sort());
  });

  it('README.md and llms.txt give each reason the same meaning and remedy', () => {
    expect(tableRows('llms.txt', 'reason')).toEqual(tableRows('README.md', 'reason'));
  });

  it.each(['README.md', 'llms.txt'])(
    '%s lists exactly the language ids, each with its package',
    async (file) => {
      const { problems } = await loadGrammars(acceptAll, (name) => Promise.reject(notFound(name)));

      expect(tableRows(file, 'language').sort()).toEqual(
        problems.map((problem) => [problem.language, problem.package]).sort()
      );
    }
  );
});

describe('the install command in the documents', () => {
  it.each(['README.md', 'llms.txt'])(
    '%s names every tree-sitter package at its package.json range',
    (file) => {
      const named = [...readRoot(file).matchAll(/"(tree-sitter[a-z-]*)@([^"\s]+)"/g)].map(
        ([, name, range]) => [name, range]
      );
      const tested = Object.entries(manifest.devDependencies).filter(([name]) =>
        name.startsWith('tree-sitter')
      );

      expect(Object.fromEntries(named)).toEqual(Object.fromEntries(tested));
    }
  );
});
