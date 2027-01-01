/**
 * The only place Tree-sitter is loaded.
 *
 * A grammar can throw from the middle of a WASM call: this bundle's Bash grammar imports `isalpha` and
 * `strcmp`, which the runtime does not provide, so heredocs and `case` throw. The WASM stack is never
 * unwound, so reusing that runtime corrupts later parses and eventually hangs the process. A runtime that
 * has thrown is therefore discarded and a new instance loaded, and a grammar that keeps failing is
 * switched off for the rest of the process.
 */
import { createRequire } from "node:module";
import type Parser from "web-tree-sitter";

const require = createRequire(import.meta.url);

/** Discarded runtimes are reclaimed lazily (about 10 MB each), so failures per grammar are capped. */
export const MAX_GRAMMAR_FAILURES = 20;
const PARSE_TIMEOUT_MICROS = 5_000_000;

export class GrammarFailure extends Error {}
/** The grammar was not even tried: it had already failed too often. */
export class GrammarSwitchedOff extends GrammarFailure {}

export interface GrammarRuntime {
  readonly Parser: typeof Parser;
  /** Set once a call has thrown: the instance must not be used again. */
  dead: boolean;
  language(wasmFile: string): Promise<Parser.Language>;
  loaded(wasmFile: string): Parser.Language | undefined;
  /**
   * Parse and hand the tree to `use`. Anything thrown inside is treated as a crash of this runtime,
   * so `use` must report expected outcomes by returning them, not by throwing.
   */
  parse<T>(language: Parser.Language, text: string, use: (tree: Parser.Tree) => T): T;
}

/** A private web-tree-sitter instance with its own WASM memory. */
export async function createGrammarRuntime(): Promise<GrammarRuntime> {
  const modulePath = require.resolve("web-tree-sitter");
  delete require.cache[modulePath];
  const ParserClass = require(modulePath) as typeof Parser;
  await ParserClass.init();
  const pending = new Map<string, Promise<Parser.Language>>();
  const ready = new Map<string, Parser.Language>();

  const runtime: GrammarRuntime = {
    Parser: ParserClass,
    dead: false,
    language(wasmFile) {
      let load = pending.get(wasmFile);
      if (!load) {
        load = ParserClass.Language.load(require.resolve(`tree-sitter-wasms/out/${wasmFile}`)).then(language => {
          ready.set(wasmFile, language);
          return language;
        });
        pending.set(wasmFile, load);
      }
      return load;
    },
    loaded: wasmFile => ready.get(wasmFile),
    parse(language, text, use) {
      try {
        const parser = new runtime.Parser();
        parser.setLanguage(language);
        parser.setTimeoutMicros(PARSE_TIMEOUT_MICROS);
        const tree = parser.parse(text);
        const result = use(tree);
        // Only reached on success: a crashed runtime is dropped whole, never cleaned up from inside.
        tree.delete();
        parser.delete();
        return result;
      } catch (err) {
        runtime.dead = true;
        throw new GrammarFailure(err instanceof Error ? err.message : String(err));
      }
    },
  };
  return runtime;
}

let indexRuntime: Promise<GrammarRuntime> | undefined;
const failures = new Map<string, number>();

/** The runtime the search index is currently using. */
export function loadIndexRuntime(): Promise<GrammarRuntime> {
  if (!indexRuntime) {
    indexRuntime = createGrammarRuntime();
    indexRuntime.catch(() => {
      indexRuntime = undefined;
    });
  }
  return indexRuntime;
}

/** Parse for indexing. A failing file throws GrammarFailure and leaves later files unaffected. */
export async function parseForIndex<T>(
  wasmFile: string,
  text: string,
  use: (tree: Parser.Tree, language: Parser.Language) => T,
): Promise<T> {
  if ((failures.get(wasmFile) ?? 0) >= MAX_GRAMMAR_FAILURES) throw new GrammarSwitchedOff("grammar switched off after repeated failures");
  const runtime = await loadIndexRuntime();
  const language = await runtime.language(wasmFile);
  // Another request may have crashed this runtime while the grammar was loading.
  if (runtime.dead) return parseForIndex(wasmFile, text, use);
  try {
    return runtime.parse(language, text, tree => use(tree, language));
  } catch (err) {
    indexRuntime = undefined;
    failures.set(wasmFile, (failures.get(wasmFile) ?? 0) + 1);
    throw err;
  }
}
