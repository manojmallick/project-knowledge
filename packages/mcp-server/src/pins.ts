/**
 * Symbol-pin resolution for `code_refs` entries that carry `symbol`.
 *
 * Ranges come from real parsers only (TypeScript Compiler API, Tree-sitter), and anything the parser
 * cannot vouch for fails closed: unsupported extension, non UTF-8 content, a syntax error anywhere in
 * the file, a missing symbol or an ambiguous one. There is no text-scanning fallback.
 *
 * The hash is SHA-256 over the symbol's whole lines: UTF-8 text without a BOM, every line break
 * normalised to "\n", lines start..end joined with "\n", no trailing newline.
 * Decorators, annotations and Rust attributes belong to the symbol; doc comments above it do not.
 */
import { posix } from "node:path";
import ts from "typescript";
import type Parser from "web-tree-sitter";
import { sha256 } from "./ast.js";
import { createGrammarRuntime, type GrammarRuntime } from "./treesitter.js";

export interface PinSymbol {
  name: string;
  parent?: string;
  kind: string;
  start: number;
  end: number;
}

export type SymbolPinFailure = "invalid_symbol" | "missing_symbol" | "ambiguous_symbol" | "unverifiable_symbol";

export class SymbolResolutionError extends Error {
  readonly code: SymbolPinFailure;
  constructor(code: SymbolPinFailure, message: string) {
    super(message);
    this.code = code;
  }
}

const LINE_BREAKS = /\r\n?|\u0085|\u2028|\u2029/g;
const TS_KINDS: Record<string, ts.ScriptKind> = {
  ".ts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
};
const GRAMMAR_BY_EXT: Record<string, string> = {
  ".py": "tree-sitter-python.wasm",
  ".go": "tree-sitter-go.wasm",
  ".rs": "tree-sitter-rust.wasm",
  ".java": "tree-sitter-java.wasm",
  ".c": "tree-sitter-c.wasm",
  ".h": "tree-sitter-c.wasm",
  ".cpp": "tree-sitter-cpp.wasm",
};

// Pin verification has its own runtime, so a crash while indexing cannot touch a verdict. Grammars load
// up front because drift verification is synchronous; one that fails to load leaves its files unverifiable.
let pinRuntime: GrammarRuntime | undefined;
async function loadPinRuntime(): Promise<void> {
  try {
    const runtime = await createGrammarRuntime();
    for (const wasm of new Set(Object.values(GRAMMAR_BY_EXT))) await runtime.language(wasm).catch(() => undefined);
    pinRuntime = runtime;
  } catch {
    pinRuntime = undefined;
  }
}
await loadPinRuntime();

function unverifiable(relPath: string, why: string): SymbolResolutionError {
  return new SymbolResolutionError(
    "unverifiable_symbol",
    `cannot verify symbol pin in ${relPath}: ${why}; use a whole-file pin instead`,
  );
}

function typescriptSymbols(relPath: string, ext: string, text: string): PinSymbol[] {
  const sf = ts.createSourceFile(`pin${ext}`, text, ts.ScriptTarget.Latest, true, TS_KINDS[ext]);
  // Not in the public typings, but the only syntax check that needs no Program. Absent means unverifiable.
  const diagnostics = (sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics;
  if (!diagnostics || diagnostics.length > 0) throw unverifiable(relPath, "the file has syntax errors");

  const symbols: PinSymbol[] = [];
  const add = (name: string, kind: string, node: ts.Node, parent?: string): void => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(Math.max(node.getStart(sf), node.getEnd() - 1)).line + 1;
    symbols.push({ name, kind, start, end, ...(parent ? { parent } : {}) });
  };
  const propertyName = (n: ts.PropertyName): string | undefined =>
    ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) ? n.text : undefined;
  const isDefaultExport = (n: ts.Node): boolean =>
    ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
  const isFunctionValue = (n: ts.Expression | undefined): boolean =>
    n !== undefined && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

  const visit = (node: ts.Node, parent?: string): void => {
    let name: string | undefined;
    let kind = "";
    let range: ts.Node = node;
    const inClass = node.parent !== undefined && ts.isClassLike(node.parent);

    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
      // Overload signatures count as declarations, so a bare overloaded name is ambiguous.
      name = node.name?.text ?? (isDefaultExport(node) ? "default" : undefined);
      kind = ts.isClassDeclaration(node) ? "class" : "function";
    } else if (inClass && (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))) {
      name = propertyName(node.name);
      kind = "method";
    } else if (inClass && ts.isConstructorDeclaration(node)) {
      name = "constructor";
      kind = "constructor";
    } else if (ts.isPropertyDeclaration(node) && isFunctionValue(node.initializer)) {
      name = propertyName(node.name);
      kind = "method";
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isFunctionValue(node.initializer)) {
      name = node.name.text;
      kind = "function";
      const list = node.parent;
      if (ts.isVariableDeclarationList(list) && list.declarations.length === 1 && ts.isVariableStatement(list.parent)) {
        range = list.parent;
      }
    } else if (ts.isInterfaceDeclaration(node)) {
      name = node.name.text;
      kind = "interface";
    } else if (ts.isTypeAliasDeclaration(node)) {
      name = node.name.text;
      kind = "type";
    } else if (ts.isEnumDeclaration(node)) {
      name = node.name.text;
      kind = "enum";
    } else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
      name = node.name.text;
      kind = "namespace";
    }

    if (name !== undefined) add(name, kind, range, parent);
    ts.forEachChild(node, child => visit(child, name ?? parent));
  };
  visit(sf);
  return symbols;
}

interface Declared {
  /** Name used both for matching and as the parent of nested declarations. */
  name: string;
  /** Absent for a scope that is not itself pinnable (a Rust `impl` block). */
  kind?: string;
  /** Parent taken from the declaration itself (Go receiver, C++ `Foo::bar`). */
  parent?: string;
  first?: Parser.SyntaxNode;
  range?: Parser.SyntaxNode;
}

const baseTypeName = (text: string): string => text.replace(/<[\s\S]*$/, "").split("::").pop()!.trim();

function findType(node: Parser.SyntaxNode, type: string): Parser.SyntaxNode | undefined {
  if (node.type === type) return node;
  for (const child of node.namedChildren) {
    const found = findType(child, type);
    if (found) return found;
  }
  return undefined;
}

/** Walk a C/C++ declarator chain (pointers, references, parentheses) down to the declared name. */
function declaratorName(node: Parser.SyntaxNode): { name: string; parent?: string } | undefined {
  let current = node.childForFieldName("declarator");
  let isFunction = false;
  while (current) {
    if (current.type === "function_declarator") isFunction = true;
    if (["identifier", "field_identifier", "destructor_name", "operator_name", "type_identifier"].includes(current.type)) {
      return isFunction ? { name: current.text } : undefined;
    }
    if (current.type === "qualified_identifier") {
      let parent: string | undefined;
      let inner: Parser.SyntaxNode | null = current;
      while (inner && inner.type === "qualified_identifier") {
        const scope: Parser.SyntaxNode | null = inner.childForFieldName("scope");
        if (scope) parent = baseTypeName(scope.text);
        inner = inner.childForFieldName("name");
      }
      return inner && isFunction ? { name: inner.text, parent } : undefined;
    }
    current = current.childForFieldName("declarator") ?? current.namedChildren.find(c => c.type.endsWith("declarator") || c.type.endsWith("identifier")) ?? null;
  }
  return undefined;
}

function declare(ext: string, node: Parser.SyntaxNode): Declared | undefined {
  const named = (kind: string, extra: Partial<Declared> = {}): Declared | undefined => {
    const name = node.childForFieldName("name")?.text;
    return name ? { name, kind, ...extra } : undefined;
  };
  const type = node.type;

  if (ext === ".py") {
    if (type !== "function_definition" && type !== "class_definition") return undefined;
    const range = node.parent?.type === "decorated_definition" ? node.parent : node;
    return named(type === "class_definition" ? "class" : "function", { first: range, range });
  }

  if (ext === ".go") {
    if (type === "function_declaration") return named("function");
    if (type === "method_declaration") {
      const receiver = node.childForFieldName("receiver");
      return named("method", { parent: receiver ? findType(receiver, "type_identifier")?.text : undefined });
    }
    if (type === "type_spec" || type === "type_alias") {
      const group = node.parent;
      const alone = group?.type === "type_declaration" && group.namedChildren.filter(c => c.type !== "comment").length === 1;
      return named("type", alone ? { first: group, range: group } : {});
    }
    return undefined;
  }

  if (ext === ".rs") {
    if (type === "impl_item") {
      const target = node.childForFieldName("type");
      return target ? { name: baseTypeName(target.text) } : undefined;
    }
    const kinds: Record<string, string> = {
      function_item: "function", function_signature_item: "function", struct_item: "struct", enum_item: "enum",
      union_item: "union", trait_item: "trait", mod_item: "module", type_item: "type",
    };
    if (!kinds[type]) return undefined;
    let first = node;
    for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
      if (prev.type === "attribute_item") first = prev;
      else if (prev.type !== "line_comment" && prev.type !== "block_comment") break;
    }
    return named(kinds[type], { first });
  }

  if (ext === ".java") {
    const kinds: Record<string, string> = {
      class_declaration: "class", interface_declaration: "interface", enum_declaration: "enum",
      record_declaration: "record", annotation_type_declaration: "annotation", method_declaration: "method",
      constructor_declaration: "constructor", compact_constructor_declaration: "constructor",
    };
    return kinds[type] ? named(kinds[type]) : undefined;
  }

  // C and C++
  let outer = node;
  while (outer.parent?.type === "template_declaration") outer = outer.parent;
  const wrapped = { first: outer, range: outer };
  if (type === "function_definition") {
    const found = declaratorName(node);
    return found ? { ...found, kind: "function", ...wrapped } : undefined;
  }
  if (["struct_specifier", "union_specifier", "enum_specifier", "class_specifier"].includes(type)) {
    if (!node.childForFieldName("body")) return undefined;
    const typedefName = node.parent?.type === "type_definition" ? node.parent.childForFieldName("declarator")?.text : undefined;
    // `typedef struct S {…} S;` is one definition of S, reported by the typedef.
    return typedefName && typedefName === node.childForFieldName("name")?.text ? undefined : named("type", wrapped);
  }
  if (type === "type_definition") {
    const name = node.childForFieldName("declarator");
    return name?.type === "type_identifier" ? { name: name.text, kind: "type" } : undefined;
  }
  if (type === "alias_declaration" || type === "namespace_definition") return named(type === "alias_declaration" ? "type" : "namespace", wrapped);
  return undefined;
}

function collectSymbols(ext: string, root: Parser.SyntaxNode): PinSymbol[] {
  const symbols: PinSymbol[] = [];
  const pending: { node: Parser.SyntaxNode; parent?: string }[] = [{ node: root }];
  while (pending.length > 0) {
    const { node, parent } = pending.pop()!;
    const found = declare(ext, node);
    if (found?.kind) {
      const last = (found.range ?? node).endPosition;
      const start = (found.first ?? node).startPosition.row + 1;
      // A node that ends at column 0 ended with the previous line's newline.
      const end = Math.max(start, last.column === 0 ? last.row : last.row + 1);
      const owner = found.parent ?? parent;
      symbols.push({ name: found.name, kind: found.kind, start, end, ...(owner ? { parent: owner } : {}) });
    }
    const inner = found?.name ?? parent;
    for (const child of node.namedChildren) pending.push({ node: child, parent: inner });
  }
  return symbols.sort((a, b) => a.start - b.start || a.name.localeCompare(b.name));
}

function treeSitterSymbols(relPath: string, ext: string, text: string): PinSymbol[] {
  const runtime = pinRuntime;
  const language = runtime?.loaded(GRAMMAR_BY_EXT[ext]);
  if (!runtime || !language) throw unverifiable(relPath, "the parser for this language is not loaded");
  let symbols: PinSymbol[] | null;
  try {
    // Error recovery can end a node early, so a damaged tree is never trusted.
    symbols = runtime.parse(language, text, tree => (tree.rootNode.hasError() ? null : collectSymbols(ext, tree.rootNode)));
  } catch {
    // Verification is synchronous, so the replacement runtime only serves later calls.
    pinRuntime = undefined;
    void loadPinRuntime();
    throw unverifiable(relPath, "the parser crashed on this file");
  }
  if (!symbols) throw unverifiable(relPath, "the parser reports syntax errors in the file");
  return symbols;
}

/** Decode file bytes the way symbol pins hash them. Invalid UTF-8 fails closed. */
export function decodePinText(relPath: string, raw: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw).replace(LINE_BREAKS, "\n");
  } catch {
    throw unverifiable(relPath, "the file is not valid UTF-8");
  }
}

export function listPinSymbols(relPath: string, text: string): PinSymbol[] {
  const ext = posix.extname(relPath).toLowerCase();
  const normalised = text.replace(LINE_BREAKS, "\n");
  if (ext in TS_KINDS) return typescriptSymbols(relPath, ext, normalised);
  if (ext in GRAMMAR_BY_EXT) return treeSitterSymbols(relPath, ext, normalised);
  // Never parse Bash here: this grammar build throws on heredocs and `case`, and repeated crashes corrupt
  // the shared WASM runtime for every other language in the process.
  if (ext === ".sh" || ext === ".bash") throw unverifiable(relPath, "the bundled Bash parser is unreliable");
  throw unverifiable(relPath, `no parser for '${ext || "files without an extension"}'`);
}

export function resolveSymbolPin(relPath: string, raw: Uint8Array, symbolQuery: string, length = 12) {
  const target = symbolQuery.trim();
  if (!target) throw new SymbolResolutionError("invalid_symbol", `Empty code_ref symbol for ${relPath}`);
  const text = decodePinText(relPath, raw);
  const symbols = listPinSymbols(relPath, text);
  const dot = target.lastIndexOf(".");
  const matches = dot === -1
    ? symbols.filter(s => s.name === target)
    : symbols.filter(s => s.name === target.slice(dot + 1) && s.parent === target.slice(0, dot));
  if (matches.length === 0) {
    throw new SymbolResolutionError("missing_symbol", `code_ref symbol not found: ${relPath}#${target}`);
  }
  if (matches.length > 1) {
    throw new SymbolResolutionError(
      "ambiguous_symbol",
      `ambiguous code_ref symbol ${relPath}#${target} (${matches.length} matches; qualify as Parent.symbol)`,
    );
  }
  const found = matches[0];
  const slice = text.split("\n").slice(found.start - 1, found.end).join("\n");
  return { hash: sha256(slice).slice(0, length), start: found.start, end: found.end, kind: found.kind, parent: found.parent };
}
