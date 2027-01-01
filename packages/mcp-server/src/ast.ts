import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import ts from "typescript";
import type Parser from "web-tree-sitter";
import { GrammarFailure, GrammarSwitchedOff, parseForIndex } from "./treesitter.js";

export interface SymbolEntry {
  symbol: string;
  kind: string;
  start: number;
  end: number;
  parent?: string;
  calls: string[];
  tokens?: string[];
  bodyTokens?: string[];
}

/** A call made outside every symbol: top-level script code, a module's setup, `if __name__ == "__main__":`. */
export interface ModuleCall {
  name: string;
  line: number;
}

export interface FileAstCache {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  sha256: string;
  totalLines: number;
  symbols: SymbolEntry[];
  moduleCalls: ModuleCall[];
  tokens: string[];
  pathTokenSet: Set<string>;
}

export interface RepoSearchIndex {
  tokenToFiles: Map<string, Set<string>>;
  exactSymToFiles: Map<string, Set<string>>;
  callToFiles: Map<string, Set<string>>;
  fileTokens: Map<string, string[]>;
  fileSyms: Map<string, string[]>;
  fileCalls: Map<string, string[]>;
  fileMeta: Map<string, { abs: string; mtimeMs: number; ctimeMs: number; size: number }>;
  skippedFiles: Map<string, string>;
}

export const MAX_CODE_FILE_BYTES = 1024 * 1024;
export const MAX_CODE_LINE_BYTES = 16 * 1024;

/** Constructs known to make the bundled Bash grammar throw: a heredoc or a `case` statement. */
const BASH_GRAMMAR_CRASHERS = /(?<!<)<<(?!<)|\bcase\b/;

/** Files a grammar failed on, so an unchanged file is not parsed (and does not crash it) again. */
const failedParses = new Map<string, { mtimeMs: number; ctimeMs: number; size: number; reason: string }>();

const codeContentValidationCache = new Map<string, { mtimeMs: number; ctimeMs: number; size: number; error?: string }>();

/** Reject binary files, files > 1 MiB, and minified/single-line blobs with lines > 16 KiB. */
export function checkCodeContentLimits(raw: Buffer, relPath: string): void {
  if (raw.length > MAX_CODE_FILE_BYTES) {
    throw new Error(`File exceeds 1 MiB limit: ${relPath}`);
  }
  if (raw.includes(0)) {
    throw new Error(`Binary file not supported: ${relPath}`);
  }
  if (raw.length > MAX_CODE_LINE_BYTES) {
    let start = 0;
    while (start < raw.length) {
      const nl = raw.indexOf(10, start);
      const end = nl === -1 ? raw.length : nl;
      if (end - start > MAX_CODE_LINE_BYTES) {
        throw new Error(`Line exceeds 16 KiB limit: ${relPath}`);
      }
      if (nl === -1) break;
      start = nl + 1;
    }
  }
}

export function validateCodeFileContent(
  absPath: string,
  relPath: string,
  st: { size: number; mtimeMs: number; ctimeMs: number },
  alwaysCheckBinary: boolean,
): void {
  if (st.size > MAX_CODE_FILE_BYTES) {
    throw new Error(`File exceeds 1 MiB limit: ${relPath}`);
  }
  if (!alwaysCheckBinary && st.size <= MAX_CODE_LINE_BYTES) return;
  const cached = codeContentValidationCache.get(absPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size) {
    if (cached.error) throw new Error(cached.error);
    return;
  }
  let errorMsg: string | undefined;
  try {
    checkCodeContentLimits(readFileSync(absPath), relPath);
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  }
  codeContentValidationCache.set(absPath, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, error: errorMsg });
  if (errorMsg) throw new Error(errorMsg);
}

const repoIndexes = new Map<string, RepoSearchIndex>();

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "where", "how",
  "does", "when", "why", "which", "function", "method", "class", "symbol", "implemented", "work",
]);

function stemWord(w: string): string {
  if (w.length < 5) return w;
  if (w.endsWith("ies") && w.length >= 6) return w.slice(0, -3) + "y";
  if (w.endsWith("ied") && w.length >= 6) return w.slice(0, -3) + "y";
  if (w.endsWith("ing") && w.length >= 6) {
    let base = w.slice(0, -3);
    if (
      base.length >= 4 &&
      base[base.length - 1] === base[base.length - 2] &&
      !/(?:ll|ss|ff|zz)$/.test(base)
    ) {
      base = base.slice(0, -1);
    }
    return base;
  }
  if (w.endsWith("ed") && w.length >= 6) {
    let base = w.slice(0, -2);
    if (
      base.length >= 4 &&
      base[base.length - 1] === base[base.length - 2] &&
      !/(?:ll|ss|ff|zz)$/.test(base)
    ) {
      base = base.slice(0, -1);
    }
    return base;
  }
  if (w.endsWith("es") && w.length >= 6) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && w.length >= 5) return w.slice(0, -1);
  if (w.endsWith("e") && !w.endsWith("ee") && w.length >= 5) return w.slice(0, -1);
  return w;
}

export function tokenizeText(text: string): string[] {
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const out = new Set<string>();
  for (const w of spaced.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (w.length <= 2 || STOP_WORDS.has(w)) continue;
    out.add(w);
    const stem = stemWord(w);
    if (stem.length > 2 && stem !== w && !STOP_WORDS.has(stem)) {
      out.add(stem);
    }
  }
  return [...out];
}

const GENERIC_PROPERTY_METHODS = new Set([
  "get", "set", "has", "add", "delete", "clear", "keys", "values", "entries",
  "push", "pop", "shift", "unshift", "map", "filter", "reduce", "forEach",
  "some", "every", "find", "slice", "splice", "join", "split", "trim",
  "sort", "reverse", "test", "exec", "match", "matchAll", "replace",
  "startsWith", "endsWith", "includes", "indexOf", "lastIndexOf", "concat",
  "repeat", "padStart", "padEnd", "toLowerCase", "toUpperCase", "toString",
  "valueOf", "resolve", "dirname", "basename", "relative", "extname",
  "readFileSync", "writeFileSync", "existsSync", "statSync", "lstatSync",
  "readdirSync", "mkdirSync", "rmSync", "unlinkSync", "stringify", "parse",
  "log", "error", "warn", "info", "debug", "from", "isArray", "assign",
  "freeze", "now", "next", "done", "exit", "kill", "unref", "ref",
  "trimEnd", "trimStart", "flat", "flatMap", "fill", "copyWithin",
]);

const BUILTINS = new Set([
  "String", "Number", "Boolean", "Object", "Array", "Date", "Error", "TypeError",
  "RangeError", "JSON", "Math", "BigInt", "RegExp", "Promise", "Set", "Map",
  "parseInt", "parseFloat", "isNaN", "console", "useState", "useEffect", "useMemo",
  "useCallback", "useRef", "useContext",
]);

const cache = new Map<string, FileAstCache>();

interface TreeSitterSpec {
  wasm: string;
  query: string;
}

const TS_LANG_SPECS: Record<string, TreeSitterSpec> = {
  ".py": {
    wasm: "tree-sitter-python.wasm",
    query: `
      (function_definition name: (identifier) @name) @def.function
      (class_definition name: (identifier) @name) @def.class
    `,
  },
  ".go": {
    wasm: "tree-sitter-go.wasm",
    query: `
      (function_declaration name: (identifier) @name) @def.function
      (method_declaration name: (field_identifier) @name) @def.method
      (type_spec name: (type_identifier) @name) @def.type
    `,
  },
  ".rs": {
    wasm: "tree-sitter-rust.wasm",
    query: `
      (function_item name: (identifier) @name) @def.function
      (function_signature_item name: (identifier) @name) @def.function
      (struct_item name: (type_identifier) @name) @def.struct
      (enum_item name: (type_identifier) @name) @def.enum
      (trait_item name: (type_identifier) @name) @def.trait
      (impl_item type: (_) @name) @def.impl
    `,
  },
  ".java": {
    wasm: "tree-sitter-java.wasm",
    query: `
      (method_declaration name: (identifier) @name) @def.method
      (constructor_declaration name: (identifier) @name) @def.constructor
      (class_declaration name: (identifier) @name) @def.class
      (interface_declaration name: (identifier) @name) @def.interface
      (record_declaration name: (identifier) @name) @def.record
      (compact_constructor_declaration name: (identifier) @name) @def.constructor
      (enum_declaration name: (identifier) @name) @def.enum
      (annotation_type_declaration name: (identifier) @name) @def.annotation
    `,
  },
  ".c": {
    wasm: "tree-sitter-c.wasm",
    query: `
      (function_definition declarator: (function_declarator declarator: (identifier) @name)) @def.function
      (function_definition declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @name))) @def.function
      (function_definition declarator: (pointer_declarator declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @name)))) @def.function
      (struct_specifier name: (type_identifier) @name body: (field_declaration_list)) @def.struct
      (enum_specifier name: (type_identifier) @name body: (enumerator_list)) @def.enum
      (type_definition declarator: (type_identifier) @name) @def.typedef
    `,
  },
  ".h": {
    wasm: "tree-sitter-c.wasm",
    query: `
      (function_definition declarator: (function_declarator declarator: (identifier) @name)) @def.function
      (function_definition declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @name))) @def.function
      (function_definition declarator: (pointer_declarator declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @name)))) @def.function
      (struct_specifier name: (type_identifier) @name body: (field_declaration_list)) @def.struct
      (enum_specifier name: (type_identifier) @name body: (enumerator_list)) @def.enum
      (type_definition declarator: (type_identifier) @name) @def.typedef
    `,
  },
  ".cpp": {
    wasm: "tree-sitter-cpp.wasm",
    query: `
      (function_definition declarator: (function_declarator declarator: (identifier) @name)) @def.function
      (function_definition declarator: (function_declarator declarator: (qualified_identifier name: (identifier) @name))) @def.function
      (function_definition declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @name))) @def.function
      (function_definition declarator: (reference_declarator (function_declarator declarator: (identifier) @name))) @def.function
      (function_definition declarator: (function_declarator declarator: (field_identifier) @name)) @def.method
      (function_definition declarator: (pointer_declarator declarator: (function_declarator declarator: (field_identifier) @name))) @def.method
      (function_definition declarator: (reference_declarator (function_declarator declarator: (field_identifier) @name))) @def.method
      (function_definition declarator: (function_declarator declarator: (destructor_name) @name)) @def.method
      (function_definition declarator: (function_declarator declarator: (operator_name) @name)) @def.method
      (class_specifier name: (type_identifier) @name body: (field_declaration_list)) @def.class
      (struct_specifier name: (type_identifier) @name body: (field_declaration_list)) @def.struct
      (enum_specifier name: (type_identifier) @name body: (enumerator_list)) @def.enum
    `,
  },
  ".sh": {
    wasm: "tree-sitter-bash.wasm",
    query: `
      (function_definition name: (word) @name) @def.function
    `,
  },
  ".bash": {
    wasm: "tree-sitter-bash.wasm",
    query: `
      (function_definition name: (word) @name) @def.function
    `,
  },
};

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The name a call is indexed under, or undefined for builtins and generic property methods. */
function tsCallName(n: ts.CallExpression): string | undefined {
  if (ts.isIdentifier(n.expression) && !BUILTINS.has(n.expression.text)) return n.expression.text;
  if (
    ts.isPropertyAccessExpression(n.expression) &&
    !BUILTINS.has(n.expression.name.text) &&
    !GENERIC_PROPERTY_METHODS.has(n.expression.name.text)
  ) {
    return n.expression.name.text;
  }
  return undefined;
}

function collectCalls(node: ts.Node): string[] {
  const calls = new Set<string>();
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const name = tsCallName(n);
      if (name) calls.add(name);
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return [...calls].sort();
}

function extractTsSymbols(filePath: string, text: string, allCalls?: ModuleCall[]): SymbolEntry[] {
  const isJsx = /\.[jt]sx$/i.test(filePath);
  const sf = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const symbols: SymbolEntry[] = [];
  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const visit = (node: ts.Node, parentName?: string): void => {
    let name: string | undefined;
    let kind: string | undefined;
    let bodyNode: ts.Node | undefined;

    const memberName = (n: ts.PropertyName | undefined): string | undefined => {
      if (!n) return undefined;
      if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) return n.text;
      if (ts.isStringLiteral(n) || ts.isNumericLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
      return undefined; // computed names have no stable symbol
    };
    const isAbstract = (n: ts.Node): boolean =>
      ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some(m => m.kind === ts.SyntaxKind.AbstractKeyword);
    const isDefaultExport = (n: ts.Node): boolean =>
      ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some(m => m.kind === ts.SyntaxKind.DefaultKeyword);

    if (ts.isFunctionDeclaration(node) && node.body && (node.name || isDefaultExport(node))) {
      name = node.name?.text ?? "default";
      kind = "function";
      bodyNode = node.body;
    } else if (ts.isMethodDeclaration(node) && memberName(node.name) && (node.body || isAbstract(node))) {
      name = memberName(node.name);
      kind = "method";
      bodyNode = node.body;
    } else if (ts.isConstructorDeclaration(node) && node.body && parentName) {
      name = "constructor";
      kind = "constructor";
      bodyNode = node.body;
    } else if ((ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) && memberName(node.name) && node.body) {
      name = memberName(node.name);
      kind = ts.isGetAccessorDeclaration(node) ? "getter" : "setter";
      bodyNode = node.body;
    } else if (
      ts.isPropertyDeclaration(node) &&
      memberName(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      name = memberName(node.name);
      kind = "method";
      bodyNode = node.initializer.body;
    } else if (ts.isEnumDeclaration(node)) {
      name = node.name.text;
      kind = "enum";
    } else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name) && node.body) {
      name = node.name.text;
      kind = "namespace";
      bodyNode = node.body;
    } else if (ts.isClassDeclaration(node) && (node.name || isDefaultExport(node))) {
      name = node.name?.text ?? "default";
      kind = "class";
      bodyNode = node;
    } else if (ts.isInterfaceDeclaration(node)) {
      name = node.name.text;
      kind = "interface";
    } else if (ts.isTypeAliasDeclaration(node)) {
      name = node.name.text;
      kind = "type";
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      name = node.name.text;
      kind = parentName ? "handler" : "function";
      bodyNode = node.initializer.body;
    } else if (
      !parentName &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      /^[A-Z][A-Z0-9_]{2,}$/.test(node.name.text)
    ) {
      const declList = node.parent;
      const varStmt = ts.isVariableDeclarationList(declList) && declList.declarations.length === 1 ? declList.parent : undefined;
      const spanNode = varStmt && ts.isVariableStatement(varStmt) ? varStmt : node;
      const start = lineOf(spanNode.getStart(sf));
      const end = lineOf(Math.max(spanNode.getStart(sf), spanNode.getEnd() - 1));
      if (end - start <= 25) {
        symbols.push({
          symbol: node.name.text,
          kind: "const",
          start,
          end,
          calls: collectCalls(node.initializer),
        });
      }
      // Functions and methods defined inside the constant are symbols of their own, whatever its length.
      ts.forEachChild(node, child => visit(child, parentName));
      return;
    } else if (ts.isReturnStatement(node) && parentName && node.expression && isJsx) {
      const start = lineOf(node.getStart(sf));
      const end = lineOf(Math.max(node.getStart(sf), node.getEnd() - 1));
      if (end - start >= 15) {
        symbols.push({
          symbol: `${parentName}.render`,
          kind: "jsx_return",
          start,
          end,
          parent: parentName,
          calls: [],
        });
      }
    }

    if (name && kind) {
      const start = lineOf(node.getStart(sf));
      const end = lineOf(Math.max(node.getStart(sf), node.getEnd() - 1));
      symbols.push({
        symbol: name,
        kind,
        start,
        end,
        ...(parentName ? { parent: parentName } : {}),
        calls: bodyNode && kind !== "namespace" ? collectCalls(bodyNode) : [],
      });
      if (bodyNode && kind === "namespace") {
        // Namespace members stay searchable as top-level symbols; the namespace is their container only in the outline.
        ts.forEachChild(bodyNode, child => visit(child, parentName));
        return;
      }
      if (bodyNode && ["function", "class", "method", "constructor", "getter", "setter"].includes(kind)) {
        ts.forEachChild(bodyNode, child => visit(child, name));
        return;
      }
    }
    ts.forEachChild(node, child => visit(child, parentName));
  };

  visit(sf);
  if (allCalls) {
    // Every call with its line; the caller keeps those outside all symbols.
    const walk = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const name = tsCallName(n);
        if (name) allCalls.push({ name, line: lineOf(n.getStart(sf)) });
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return symbols.sort((a, b) => a.start - b.start || a.symbol.localeCompare(b.symbol));
}

/** Calls on lines outside every symbol. Non-TS files are scanned as text, as their symbols' calls are. */
function findModuleCalls(lines: string[], symbols: SymbolEntry[], astCalls: ModuleCall[] | undefined, isShell: boolean): ModuleCall[] {
  const covered = new Uint8Array(lines.length + 2);
  for (const s of symbols) {
    for (let ln = Math.max(1, s.start); ln <= Math.min(lines.length, s.end); ln++) covered[ln] = 1;
  }
  const out: ModuleCall[] = [];
  const seen = new Set<string>();
  const add = (name: string, line: number) => {
    const key = `${name}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name, line });
  };
  if (astCalls) {
    for (const c of astCalls) if (!covered[c.line]) add(c.name, c.line);
    return out;
  }
  // Shell calls its own functions without parentheses (`main "$@"`).
  const shellFns = isShell ? new Set(symbols.filter(s => s.kind === "function").map(s => s.symbol)) : new Set<string>();
  for (let ln = 1; ln <= lines.length; ln++) {
    if (covered[ln]) continue;
    const raw = lines[ln - 1];
    if (/^\s*(?:\/\/|#|\/\*|\*)/.test(raw)) continue;
    for (const name of extractCallsFromText(raw, "")) add(name, ln);
    if (shellFns.size > 0) {
      for (const m of raw.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) if (shellFns.has(m[1])) add(m[1], ln);
    }
  }
  return out;
}

const CALL_STOPWORDS = new Set([
  "if", "elif", "else", "for", "while", "switch", "case", "return", "sizeof",
  "typeof", "await", "throw", "try", "except", "assert", "yield", "print",
  "make", "len", "append", "panic", "new", "delete", "fmt", "match", "let",
  "mut", "fn", "def", "struct", "impl", "type", "function", "const", "var",
  "import", "export", "class", "catch", "def", "async",
]);

function extractCallsFromText(text: string, selfSymbol: string): string[] {
  const calls = new Set<string>();
  for (const m of text.matchAll(/(?:\.(\s*))?\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g)) {
    const isMethodProp = m[0].startsWith(".");
    const name = m[2];
    if (
      name !== selfSymbol &&
      !CALL_STOPWORDS.has(name) &&
      !BUILTINS.has(name) &&
      !(isMethodProp && GENERIC_PROPERTY_METHODS.has(name))
    ) {
      calls.add(name);
    }
  }
  return [...calls].sort();
}

async function extractTreeSitterSymbols(ext: string, text: string): Promise<SymbolEntry[]> {
  const spec = TS_LANG_SPECS[ext];
  if (!spec) return [];
  return parseForIndex(spec.wasm, text, (tree, lang) => collectTreeSitterSymbols(ext, spec, tree, lang));
}

function collectTreeSitterSymbols(ext: string, spec: TreeSitterSpec, tree: Parser.Tree, lang: Parser.Language): SymbolEntry[] {
  const query = lang.query(spec.query);
  const matches = query.matches(tree.rootNode);
  const symbols: SymbolEntry[] = [];

  // Containment is decided on byte offsets, not rows, so members of a one-line
  // container (`interface Api { void call(); }`) get the right parent.
  const containers: { symbol: string; from: number; to: number }[] = [];
  const spans = new Map<SymbolEntry, { from: number; to: number }>();
  const seen = new Set<string>();
  const containerKinds: Record<string, string[]> = {
    ".py": ["class", "function"],
    ".java": ["class", "interface", "record", "enum", "annotation"],
    ".rs": ["trait"],
    ".cpp": ["class", "struct"],
  };
  for (const m of matches) {
    const defCap = m.captures.find(c => c.name.startsWith("def."));
    const nameCap = m.captures.find(c => c.name === "name");
    if (!defCap || !nameCap) continue;
    const kind = defCap.name.slice("def.".length);
    // Python decorators belong to the definition they decorate.
    const rangeNode = ext === ".py" && defCap.node.parent?.type === "decorated_definition" ? defCap.node.parent : defCap.node;
    const start = rangeNode.startPosition.row + 1;
    const end = rangeNode.endPosition.row + 1;
    const from = rangeNode.startIndex;
    const to = rangeNode.endIndex;
    if (kind === "impl") {
      const cleanImpl = nameCap.node.text.replace(/<.*$/, "").trim();
      containers.push({ symbol: cleanImpl, from, to });
      continue;
    }
    const key = `${kind}:${nameCap.node.text}:${from}:${to}`;
    if (seen.has(key)) continue; // overlapping query patterns
    seen.add(key);
    if ((containerKinds[ext] ?? []).includes(kind)) {
      containers.push({ symbol: nameCap.node.text, from, to });
    }
    const entry: SymbolEntry = {
      symbol: nameCap.node.text,
      kind,
      start,
      end,
      calls: extractCallsFromText(defCap.node.text, nameCap.node.text),
    };
    spans.set(entry, { from, to });
    symbols.push(entry);
  }
  for (const sym of symbols) {
    if (sym.kind !== "function" && sym.kind !== "method" && sym.kind !== "constructor") continue;
    const span = spans.get(sym)!;
    const enclosing = containers
      .filter(c => c.from <= span.from && span.to <= c.to && !(c.from === span.from && c.to === span.to))
      .sort((a, b) => (a.to - a.from) - (b.to - b.from))[0];
    if (enclosing) sym.parent = enclosing.symbol;
  }
  query.delete();
  return symbols.sort((a, b) => a.start - b.start || a.symbol.localeCompare(b.symbol));
}

function enrichShellSiblingCalls(text: string, symbols: SymbolEntry[]): void {
  const fnNames = new Set(symbols.filter(s => s.kind === "function").map(s => s.symbol));
  if (fnNames.size === 0) return;
  const lines = text.split(/\r?\n/);
  for (const sym of symbols) {
    if (sym.kind !== "function") continue;
    const body = lines
      .slice(sym.start - 1, sym.end)
      .filter(l => !/^\s*#/.test(l))
      .join("\n");
    const calls = new Set(sym.calls);
    for (const m of body.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      const tok = m[1];
      if (tok !== sym.symbol && fnNames.has(tok)) calls.add(tok);
    }
    sym.calls = [...calls].sort();
  }
}

/**
 * Blanks the places where `<<` is not a heredoc: a here-string (`<<<`), and `(( ))` arithmetic, where `<<` is a shift
 * (one level of parentheses inside, on one line). A `(( ))` that starts inside quotes is text, not arithmetic.
 * `$(( ))` is tracked by the lexer instead, so it can span lines. The length is kept, so no offset moves.
 */
function blankNonHeredocShifts(code: string, quoted: boolean[]): string {
  return code
    .replace(/<<</g, "   ")
    .replace(/\(\((?:[^()]|\([^()]*\))*\)\)/g, (match, offset: number) => (quoted[offset] ? match : " ".repeat(match.length)));
}

/**
 * Line-based fallback for Bash, used only when the bundled grammar throws (it does for heredocs and `case`).
 * Known limits: a function header is recognised when its `{` is on the same line or on the very next line, so a
 * comment, a blank line or a trailing comment between them is not recognised; nested function definitions are not
 * listed; a function defined inside `$( )` is not listed; a multi-line `(( ))` with `<<` on a continuation line can
 * hide the symbols after it; backticks are not tracked; an unbalanced `{` in a `${...[{]...}}` pattern can throw off
 * the brace count.
 */
function extractShellFallbackSymbols(text: string): SymbolEntry[] {
  const lines = text.split(/\r?\n/);
  const symbols: SymbolEntry[] = [];
  const fnRe = /^\s*(?:function\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(\s*\))?|([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\))\s*\{/;
  // A header alone on its line, whose brace is on the next line (the grammar accepts that form too).
  const fnHeaderRe = /^\s*(?:function\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\(\s*\))?|([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\))\s*$/;
  const constRe = /^\s*(?:readonly\s+|export\s+)?([A-Z][A-Z0-9_]{2,})=/;
  const heredocRe = /<<(-?)\s*(?:\\?'([^'\n]+)'|\\?"([^"\n]+)"|\\?([A-Za-z_][A-Za-z0-9_.-]*))/;

  let heredocEnd: { delim: string; stripTabs: boolean } | null = null;
  let active: { symbol: string; start: number; depth: number } | null = null;
  let quote: Lex = { frames: [], leaf: "" };

  // Bash quoting, carried from line to line: a quoted string or a $( ) or ${ } can span lines, and nothing
  // inside a quote is code. Frames are "dq" (double quotes), "cmd" ($( ) and $(( ))) and "param" (${ }); an empty
  // frame stack is top-level code. Single quotes and ANSI-C quotes ($'...') are leaves, where nothing nests.
  type Frame = { kind: "dq" | "cmd" | "param" | "arith"; depth: number };
  type Lex = { frames: Frame[]; leaf: "" | "'" | "$'" };
  // The innermost frame that is not a ${ }: a parameter expansion takes its quoting from what encloses it.
  const codeFrame = (frames: Frame[]): Frame["kind"] | undefined => {
    for (let k = frames.length - 1; k >= 0; k--) {
      if (frames[k].kind !== "param") return frames[k].kind;
    }
    return undefined;
  };
  const scanLineBraces = (line: string, lex: Lex): { opens: number; closes: number; heredoc?: { delim: string; stripTabs: boolean } } => {
    let opens = 0;
    let closes = 0;
    let codePrefixEnd = line.length;
    let escaped = false;
    let skip = 0;
    let dollar = false;
    const quoted: boolean[] = [];
    const arith: boolean[] = [];
    const escapedAt: boolean[] = [];
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const top = lex.frames[lex.frames.length - 1];
      const code = codeFrame(lex.frames);
      quoted[i] = lex.leaf !== "" || code === "dq";
      arith[i] = code === "arith";
      if (escaped) { escaped = false; escapedAt[i] = true; continue; }
      if (skip > 0) { skip--; continue; }
      if (lex.leaf === "'") {
        if (ch === "'") lex.leaf = "";
        continue;
      }
      if (lex.leaf === "$'") {
        // ANSI-C quoting: a backslash escapes the next character, as it does in double quotes.
        if (ch === "\\") escaped = true;
        else if (ch === "'") lex.leaf = "";
        continue;
      }
      if (top?.kind === "dq") {
        if (ch === "\\") escaped = true;
        else if (ch === '"') lex.frames.pop();
        else if (ch === "$" && line[i + 1] === "(" && line[i + 2] === "(") {
          lex.frames.push({ kind: "arith", depth: 0 });
          skip = 2;
        } else if (ch === "$" && (line[i + 1] === "(" || line[i + 1] === "{")) {
          lex.frames.push({ kind: line[i + 1] === "(" ? "cmd" : "param", depth: 0 });
          skip = 1;
        }
        continue;
      }
      // Code: top level, or inside $( ), $(( )) or ${ }.
      if (ch === "\\") { escaped = true; dollar = false; continue; }
      // Inside a ${ } that is itself inside double quotes, a single quote is an ordinary character.
      if (ch === "'" && code !== "dq") { lex.leaf = dollar ? "$'" : "'"; dollar = false; continue; }
      if (ch === '"') { lex.frames.push({ kind: "dq", depth: 0 }); dollar = false; continue; }
      if (ch === "$" && line[i + 1] === "$") {
        // $$ is the process id: the second $ is not the start of an ANSI-C quote.
        skip = 1;
        dollar = false;
        continue;
      }
      if (ch === "$" && line[i + 1] === "(" && line[i + 2] === "(") {
        lex.frames.push({ kind: "arith", depth: 0 });
        skip = 2;
        dollar = false;
        continue;
      }
      if (ch === "$" && (line[i + 1] === "(" || line[i + 1] === "{")) {
        lex.frames.push({ kind: line[i + 1] === "(" ? "cmd" : "param", depth: 0 });
        skip = 1;
        dollar = false;
        continue;
      }
      // A # starts a comment where a word starts, at top level and inside $( ): bash reads it so after a blank or
      // an operator. A ) is left out, because after $( ) a # continues the word.
      if (ch === "#" && (top === undefined || top.kind === "cmd") && (i === 0 || /[\s;&|(<>]/.test(line[i - 1]))) {
        codePrefixEnd = i;
        break;
      }
      dollar = ch === "$";
      if (top?.kind === "cmd" && ch === "(") top.depth++;
      else if (top?.kind === "cmd" && ch === ")") { if (top.depth === 0) lex.frames.pop(); else top.depth--; }
      else if (top?.kind === "arith" && ch === "(") top.depth++;
      else if (top?.kind === "arith" && ch === ")") {
        // $(( )) closes on two parentheses: the second one is skipped.
        if (top.depth === 0) { lex.frames.pop(); skip = line[i + 1] === ")" ? 1 : 0; }
        else top.depth--;
      }
      else if (top?.kind === "param" && ch === "{") top.depth++;
      else if (top?.kind === "param" && ch === "}") { if (top.depth === 0) lex.frames.pop(); else top.depth--; }
      else if (!top) {
        if (ch === "{") opens++;
        else if (ch === "}") closes++;
      }
    }
    // A heredoc operator counts only where it is code: not quoted, not arithmetic, not escaped. Here-strings and
    // (( )) shifts are masked first, so their << cannot match.
    const masked = blankNonHeredocShifts(line.slice(0, codePrefixEnd), quoted);
    const re = new RegExp(heredocRe.source, "g");
    let hm: RegExpExecArray | null = null;
    for (let m = re.exec(masked); m !== null; m = re.exec(masked)) {
      if (!quoted[m.index] && !arith[m.index] && !escapedAt[m.index]) { hm = m; break; }
    }
    const heredoc = hm ? { delim: hm[2] || hm[3] || hm[4], stripTabs: hm[1] === "-" } : undefined;
    return { opens, closes, heredoc };
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (heredocEnd) {
      const candidate = heredocEnd.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === heredocEnd.delim) heredocEnd = null;
      continue;
    }

    if (!active && quote.frames.length === 0 && quote.leaf === "") {
      // The brace may sit alone on the line after the header, which the grammar accepts as well.
      const sameLine = fnRe.exec(line);
      const header = sameLine ?? (i + 1 < lines.length && /^\s*\{/.test(lines[i + 1]) ? fnHeaderRe.exec(line) : null);
      if (header) {
        const symName = header[1] || header[2];
        const braceLine = sameLine ? i : i + 1;
        const scan = scanLineBraces(lines[braceLine], quote);
        const depth = scan.opens - scan.closes;
        if (depth <= 0) {
          const body = lines.slice(i, braceLine + 1).join("\n");
          symbols.push({ symbol: symName, kind: "function", start: i + 1, end: braceLine + 1, calls: extractCallsFromText(body, symName) });
        } else {
          active = { symbol: symName, start: i + 1, depth };
        }
        if (scan.heredoc) heredocEnd = scan.heredoc;
        i = braceLine;
        continue;
      }
      const cm = constRe.exec(line);
      if (cm) {
        const scan = scanLineBraces(line, quote);
        if (!scan.heredoc) {
          symbols.push({ symbol: cm[1], kind: "const", start: i + 1, end: i + 1, calls: [] });
        } else {
          heredocEnd = scan.heredoc;
        }
        continue;
      }
    }

    const scan = scanLineBraces(line, quote);
    if (active) {
      active.depth += scan.opens - scan.closes;
      if (active.depth <= 0) {
        const body = lines.slice(active.start - 1, i + 1).join("\n");
        symbols.push({
          symbol: active.symbol,
          kind: "function",
          start: active.start,
          end: i + 1,
          calls: extractCallsFromText(body, active.symbol),
        });
        active = null;
      }
    }
    if (scan.heredoc) heredocEnd = scan.heredoc;
  }
  enrichShellSiblingCalls(text, symbols);
  return symbols;
}

export async function getFileAst(absPath: string, relPath: string): Promise<FileAstCache> {
  const st = statSync(absPath);
  if (st.size > MAX_CODE_FILE_BYTES) {
    throw new Error(`File exceeds 1 MiB limit: ${relPath}`);
  }
  const existing = cache.get(absPath);
  if (
    existing &&
    existing.mtimeMs === st.mtimeMs &&
    existing.ctimeMs === st.ctimeMs &&
    existing.size === st.size
  ) {
    return existing;
  }
  const failed = failedParses.get(absPath);
  if (failed && failed.mtimeMs === st.mtimeMs && failed.ctimeMs === st.ctimeMs && failed.size === st.size) {
    throw new GrammarFailure(failed.reason);
  }
  const raw = readFileSync(absPath);
  checkCodeContentLimits(raw, relPath);
  const text = raw.toString("utf8");
  const digest = sha256(text);
  if (existing && existing.sha256 === digest) {
    existing.mtimeMs = st.mtimeMs;
    existing.ctimeMs = st.ctimeMs;
    existing.size = st.size;
    return existing;
  }
  const ext = extname(relPath).toLowerCase();
  // read_code_range and text tools end a line only at LF (CRLF included). TypeScript also ends one at a
  // lone CR, U+2028 and U+2029, and a tree-sitter grammar may too, so those become spaces before parsing.
  // Spaces keep every UTF-16 offset unchanged, so the parse still lines up with the original text.
  const parseText = text.replace(/\r(?!\n)|[\u0085\u2028\u2029]/g, " ");
  let symbols: SymbolEntry[] = [];
  let tsCalls: ModuleCall[] | undefined;
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
    tsCalls = [];
    symbols = extractTsSymbols(relPath, parseText, tsCalls);
  } else if ((ext === ".sh" || ext === ".bash") && BASH_GRAMMAR_CRASHERS.test(text)) {
    // Not worth a crash and a fresh runtime: go straight to the second extractor, and keep the
    // grammar's failure budget for causes that are not known in advance.
    symbols = extractShellFallbackSymbols(text);
  } else if (TS_LANG_SPECS[ext]) {
    try {
      symbols = await extractTreeSitterSymbols(ext, parseText);
      if (ext === ".sh" || ext === ".bash") enrichShellSiblingCalls(text, symbols);
    } catch (err) {
      if (ext === ".sh" || ext === ".bash") {
        // Shell has a second extractor, so a grammar failure costs precision, not the file.
        symbols = extractShellFallbackSymbols(text);
      } else {
        const reason = err instanceof GrammarSwitchedOff
          ? `Grammar switched off after repeated failures, catalogued file skipped: ${relPath}`
          : `Grammar failed on catalogued file: ${relPath}`;
        failedParses.set(absPath, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, reason });
        throw new GrammarFailure(reason);
      }
    }
  }
  const lines = text.split(/\r?\n/);
  const pathTokens = tokenizeText(relPath);
  const tokenSet = new Set<string>(pathTokens);
  for (const sym of symbols) {
    sym.tokens = tokenizeText(sym.symbol);
    let commentStart = Math.max(0, sym.start - 1);
    let commentLines = 0;
    while (commentStart > 0 && commentLines < 12) {
      const prevLine = lines[commentStart - 1];
      if (!/^\s*(?:\/\/|\/\*|\*|\*\/|#)/.test(prevLine)) break;
      commentStart--;
      commentLines++;
    }
    const bodyLimit = sym.end - sym.start >= 60 ? 128 : 64;
    const sliceEnd = Math.min(lines.length, sym.end, sym.start + 159);
    const bodyText = lines.slice(sym.start - 1, sliceEnd).concat(lines.slice(commentStart, sym.start - 1)).join(" ");
    const symBodyToks = tokenizeText(bodyText).slice(0, bodyLimit);
    sym.bodyTokens = symBodyToks;
    for (const t of sym.tokens) tokenSet.add(t);
    for (const t of symBodyToks) tokenSet.add(t);
  }
  const entry: FileAstCache = {
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    sha256: digest,
    totalLines: lines.length,
    symbols,
    moduleCalls: TS_LANG_SPECS[ext] || tsCalls ? findModuleCalls(lines, symbols, tsCalls, ext === ".sh" || ext === ".bash") : [],
    tokens: [...tokenSet],
    pathTokenSet: new Set(pathTokens),
  };
  cache.set(absPath, entry);
  return entry;
}

function removeFromRepoIndex(idx: RepoSearchIndex, relPath: string): void {
  for (const tok of idx.fileTokens.get(relPath) ?? []) {
    idx.tokenToFiles.get(tok)?.delete(relPath);
  }
  for (const sym of idx.fileSyms.get(relPath) ?? []) {
    idx.exactSymToFiles.get(sym)?.delete(relPath);
  }
  for (const callee of idx.fileCalls.get(relPath) ?? []) {
    idx.callToFiles.get(callee)?.delete(relPath);
  }
}

function evictFile(idx: RepoSearchIndex, relPath: string, absPath?: string): void {
  removeFromRepoIndex(idx, relPath);
  idx.fileTokens.delete(relPath);
  idx.fileSyms.delete(relPath);
  idx.fileCalls.delete(relPath);
  const meta = idx.fileMeta.get(relPath);
  idx.fileMeta.delete(relPath);
  if (absPath) cache.delete(absPath);
  if (meta) cache.delete(meta.abs);
}

export interface CandidateQueryResult {
  candidates: { rel: string; abs: string; ast: FileAstCache }[];
  skipped: { path: string; reason: string }[];
}

type CatalogFileInput = { rel: string; abs: string; mtimeMs?: number; ctimeMs?: number; size?: number };

async function ensureRepoIndex(
  rootKey: string,
  files: CatalogFileInput[],
): Promise<{ idx: RepoSearchIndex; skipped: { path: string; reason: string }[] }> {
  let idx = repoIndexes.get(rootKey);
  if (!idx) {
    idx = {
      tokenToFiles: new Map(),
      exactSymToFiles: new Map(),
      callToFiles: new Map(),
      fileTokens: new Map(),
      fileSyms: new Map(),
      fileCalls: new Map(),
      fileMeta: new Map(),
      skippedFiles: new Map(),
    };
    repoIndexes.set(rootKey, idx);
  }

  idx.skippedFiles.clear();

  for (const f of files) {
    const { rel, abs } = f;
    let mtimeMs = f.mtimeMs;
    let ctimeMs = f.ctimeMs;
    let size = f.size;
    if (mtimeMs === undefined || ctimeMs === undefined || size === undefined) {
      try {
        const st = statSync(abs);
        mtimeMs = st.mtimeMs;
        ctimeMs = st.ctimeMs;
        size = st.size;
      } catch (err) {
        evictFile(idx, rel, abs);
        const code = (err as NodeJS.ErrnoException)?.code;
        idx.skippedFiles.set(rel, code === "ENOENT" ? `Missing catalogued file: ${rel}` : `Unreadable catalogued file: ${rel}`);
        continue;
      }
    }
    if (size > MAX_CODE_FILE_BYTES) {
      evictFile(idx, rel, abs);
      idx.skippedFiles.set(rel, `File exceeds 1 MiB limit: ${rel}`);
      continue;
    }
    const prev = idx.fileMeta.get(rel);
    if (prev) {
      if (prev.abs === abs && prev.mtimeMs === mtimeMs && prev.ctimeMs === ctimeMs && prev.size === size) continue;
    }

    try {
      removeFromRepoIndex(idx, rel);
      const ast = await getFileAst(abs, rel);
      const symNames = [...new Set(ast.symbols.map(s => s.symbol.toLowerCase()))];
      const callNames = [...new Set([
        ...ast.symbols.flatMap(s => s.calls.map(c => c.toLowerCase())),
        ...ast.moduleCalls.map(c => c.name.toLowerCase()),
      ])];
      for (const tok of ast.tokens) {
        let set = idx.tokenToFiles.get(tok);
        if (!set) { set = new Set(); idx.tokenToFiles.set(tok, set); }
        set.add(rel);
      }
      for (const sym of symNames) {
        let set = idx.exactSymToFiles.get(sym);
        if (!set) { set = new Set(); idx.exactSymToFiles.set(sym, set); }
        set.add(rel);
      }
      for (const callee of callNames) {
        let set = idx.callToFiles.get(callee);
        if (!set) { set = new Set(); idx.callToFiles.set(callee, set); }
        set.add(rel);
      }
      idx.fileTokens.set(rel, ast.tokens);
      idx.fileSyms.set(rel, symNames);
      idx.fileCalls.set(rel, callNames);
      idx.fileMeta.set(rel, { abs, mtimeMs: ast.mtimeMs, ctimeMs: ast.ctimeMs, size: ast.size });
    } catch (err) {
      evictFile(idx, rel, abs);
      const msg = err instanceof Error ? err.message : "";
      idx.skippedFiles.set(
        rel,
        err instanceof GrammarFailure || /^(?:File exceeds (?:1 MiB|256 KiB) limit|Line exceeds 16 KiB limit|Binary file not supported): /.test(msg)
          ? msg
          : `Unparseable or unreadable catalogued file: ${rel}`,
      );
    }
  }

  // Always prune files that left the catalog. Comparing counts is not enough: a known file evicted in this
  // pass (e.g. it stopped parsing) offsets a removed one, and the removed file would keep being served.
  const currentRels = new Set(files.map(f => f.rel));
  for (const cachedRel of [...idx.fileMeta.keys()]) {
    if (!currentRels.has(cachedRel)) evictFile(idx, cachedRel);
  }

  const skipped = [...idx.skippedFiles.entries()]
    .map(([path, reason]) => ({ path, reason }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { idx, skipped };
}

function collectCandidateAsts(idx: RepoSearchIndex, rels: Iterable<string>): { rel: string; abs: string; ast: FileAstCache }[] {
  const out: { rel: string; abs: string; ast: FileAstCache }[] = [];
  for (const rel of rels) {
    const meta = idx.fileMeta.get(rel);
    if (!meta) continue;
    const ast = cache.get(meta.abs);
    if (ast) out.push({ rel, abs: meta.abs, ast });
  }
  return out;
}

export async function queryCandidateFiles(
  rootKey: string,
  files: CatalogFileInput[],
  qTokens: Set<string>,
  query: string,
): Promise<CandidateQueryResult> {
  const { idx, skipped } = await ensureRepoIndex(rootKey, files);
  const candidateRels = new Set<string>();
  for (const tok of qTokens) {
    for (const rel of idx.tokenToFiles.get(tok) ?? []) candidateRels.add(rel);
  }
  const queryWords = new Set((query.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter(w => w.length >= 2));
  for (const w of queryWords) {
    for (const rel of idx.exactSymToFiles.get(w) ?? []) candidateRels.add(rel);
  }
  return { candidates: collectCandidateAsts(idx, candidateRels), skipped };
}

export async function queryCallerFiles(
  rootKey: string,
  files: CatalogFileInput[],
  targetSymbols: Iterable<string>,
): Promise<CandidateQueryResult> {
  const { idx, skipped } = await ensureRepoIndex(rootKey, files);
  const candidateRels = new Set<string>();
  for (const sym of targetSymbols) {
    for (const rel of idx.callToFiles.get(sym.toLowerCase()) ?? []) candidateRels.add(rel);
  }
  return { candidates: collectCandidateAsts(idx, candidateRels), skipped };
}

export function lookupExactSymbolFiles(rootKey: string, symbols: Iterable<string>): string[] {
  const idx = repoIndexes.get(rootKey);
  if (!idx) return [];
  const files = new Set<string>();
  for (const sym of symbols) {
    for (const rel of idx.exactSymToFiles.get(sym.toLowerCase()) ?? []) files.add(rel);
  }
  return [...files];
}

export function getTokenFileFreq(rootKey: string, tok: string): number {
  return repoIndexes.get(rootKey)?.tokenToFiles.get(tok)?.size ?? 0;
}

export function getExactSymbolFileFreq(rootKey: string, symLower: string): number {
  return repoIndexes.get(rootKey)?.exactSymToFiles.get(symLower)?.size ?? 0;
}

export function getIndexedFileCount(rootKey: string): number {
  return repoIndexes.get(rootKey)?.fileMeta.size ?? 0;
}
