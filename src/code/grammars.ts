// How each grammar arrives, and what is said when it does not.
//
// `import()`, because the PowerShell and C# packages cannot be loaded with
// `require`. The native parser rather than the WebAssembly one, which would
// need no binary for each platform, because PowerShell's grammar takes a
// WebAssembly parser's process to 2.4 GB.

// Type-only, and it must stay so: `index.ts` awaits this module's loader
// at top level, so a value import back would be a runtime cycle.
import type { SupportedLanguage } from './index.js';

/** Every language a grammar is loaded for. `shell` and `powershell` stand
 * apart from `SupportedLanguage`: their grammars load, but no symbol is
 * read from them. */
export type GrammarLanguage = SupportedLanguage | 'shell' | 'powershell';

export const LANGUAGE_PROBLEM_REASONS = ['grammar-not-installed', 'grammar-load-failed'] as const;

/** `grammar-not-installed`: the grammar's own package is not there.
 * `grammar-load-failed`: anything else kept the grammar from being used. */
export type LanguageProblemReason = (typeof LANGUAGE_PROBLEM_REASONS)[number];

/** One language whose grammar did not load. */
export interface LanguageProblem {
  language: GrammarLanguage;
  /** The npm package the grammar comes from. */
  package: string;
  reason: LanguageProblemReason;
  /** The words of what was caught: the failed import's, the parser's when
   * it refuses the grammar, or this library's when the package lacks the
   * expected export. May contain local file paths. */
  message: string;
}

interface GrammarSource {
  package: string;
  /** Set where the package's default export holds more than one grammar. */
  member?: string;
}

// Importing a package runs its code, so specifiers come only from this
// table: never from a caller, a setting or a repository being read.
// The order here is the order of the problems reported.
const GRAMMARS: Readonly<Record<GrammarLanguage, GrammarSource>> = {
  typescript: { package: 'tree-sitter-typescript', member: 'typescript' },
  tsx: { package: 'tree-sitter-typescript', member: 'tsx' },
  javascript: { package: 'tree-sitter-javascript' },
  python: { package: 'tree-sitter-python' },
  java: { package: 'tree-sitter-java' },
  csharp: { package: 'tree-sitter-c-sharp' },
  go: { package: 'tree-sitter-go' },
  scala: { package: 'tree-sitter-scala' },
  c: { package: 'tree-sitter-c' },
  cpp: { package: 'tree-sitter-cpp' },
  shell: { package: 'tree-sitter-bash' },
  powershell: { package: 'tree-sitter-powershell' },
};

function grammarIn(module: unknown, source: GrammarSource): unknown {
  const exported = (module as { default?: unknown } | null | undefined)?.default;
  const grammar =
    source.member === undefined
      ? exported
      : (exported as Record<string, unknown> | undefined)?.[source.member];
  if (grammar === undefined) {
    throw new Error(`${source.package} has no ${source.member ?? 'default'} export`);
  }
  return grammar;
}

/** Node gives the same code for a missing file inside an installed package
 * and for a missing dependency of it, so the name it quotes has to be the
 * grammar package exactly: a path that merely contains it does not count.
 * This relies on Node's wording. A wording not recognised here falls to
 * `grammar-load-failed`, the safe side: a broken grammar is never called
 * not installed. */
function reasonFor(error: unknown, packageName: string): LanguageProblemReason {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const missing = /Cannot find package '([^']+)'/.exec(String(message))?.[1];
  return code === 'ERR_MODULE_NOT_FOUND' && missing === packageName
    ? 'grammar-not-installed'
    : 'grammar-load-failed';
}

/** Load every grammar at once. Never rejects: a language that fails is
 * listed in `problems`, with what was caught in `causes`.
 *
 * `accepts` throws to refuse a grammar the parser cannot use. */
export async function loadGrammars(
  accepts: (grammar: unknown) => void,
  importPackage: (name: string) => Promise<unknown> = (name) => import(name)
): Promise<{
  grammars: ReadonlyMap<GrammarLanguage, unknown>;
  problems: LanguageProblem[];
  causes: ReadonlyMap<GrammarLanguage, unknown>;
}> {
  const grammars = new Map<GrammarLanguage, unknown>();
  const causes = new Map<GrammarLanguage, unknown>();
  const languages = Object.keys(GRAMMARS) as GrammarLanguage[];

  await Promise.all(
    languages.map(async (language) => {
      const source = GRAMMARS[language];
      try {
        const grammar = grammarIn(await importPackage(source.package), source);
        accepts(grammar);
        grammars.set(language, grammar);
      } catch (error) {
        causes.set(language, error);
      }
    })
  );

  // Built from the table, not as each import settles, to keep its order.
  const problems = languages
    .filter((language) => causes.has(language))
    .map((language): LanguageProblem => {
      const error = causes.get(language);
      const packageName = GRAMMARS[language].package;
      return {
        language,
        package: packageName,
        reason: reasonFor(error, packageName),
        message: error instanceof Error ? error.message : String(error),
      };
    });

  return { grammars, problems, causes };
}
