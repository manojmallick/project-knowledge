import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { isAbsolute, posix, resolve, sep } from "node:path";
import {
  getExactSymbolFileFreq,
  getFileAst,
  getIndexedFileCount,
  getTokenFileFreq,
  lookupExactSymbolFiles,
  MAX_CODE_FILE_BYTES,
  MAX_CODE_LINE_BYTES,
  queryCallerFiles,
  queryCandidateFiles,
  sha256,
  tokenizeText,
  validateCodeFileContent,
  type SymbolEntry,
} from "./ast.js";

export interface RecordDoc {
  path: string;
  text: string;
  kind: string;
  topics: string[];
  stale: boolean;
  staleReasons: string[];
}

export interface CodeBlock {
  ref: string;
  path: string;
  symbol: string;
  parent?: string;
  kind: string;
  start: number;
  end: number;
  line?: number;
  text: string;
  completeSymbol: boolean;
  directCalls?: string[];
}

export interface CallerReference {
  file: string;
  enclosingSymbol: string;
  parent?: string;
  kind: string;
  start: number;
  end: number;
  line: number;
  text: string;
}

export interface FindReferencesResult {
  schema: "knowledge-mcp-refs/v1";
  projectId: string;
  symbol: string;
  path?: string;
  note: string;
  totalReferences: number;
  truncated: boolean;
  references: CallerReference[];
  skippedFiles?: SkippedCatalogFile[];
}

export interface OutlinePreview {
  path: string;
  symbol: string;
  start: number;
  end: number;
  totalLines: number;
  completeSymbol: false;
  headPreview: string;
  innerSymbols: { symbol: string; kind: string; start: number; end: number }[];
  note: string;
}

const MAX_FILE_BYTES = 256 * 1024;
const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".sh", ".bash",
]);

function resolveVerifiedLocalPath(root: string, relPath: string): { abs: string; st: Stats } {
  const realRoot = realpathSync(root);
  if (
    !relPath ||
    relPath.length > 240 ||
    isAbsolute(relPath) ||
    relPath.includes("\\") ||
    relPath.split("/").some(p => !p || p === "." || p === ".." || [".git", "node_modules"].includes(p) || p.startsWith(".env"))
  ) {
    throw new Error(`Unsafe relative path: ${relPath}`);
  }
  const abs = resolve(realRoot, relPath);
  if (!abs.startsWith(realRoot + sep)) throw new Error(`Path escapes project root: ${relPath}`);
  let curr = realRoot;
  let st: Stats | undefined;
  for (const part of relPath.split("/")) {
    curr = resolve(curr, part);
    try {
      st = lstatSync(curr);
    } catch (err) {
      // Never echo the absolute path of the project back to the caller.
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const wrapped = new Error(code === "ENOENT" || code === "ENOTDIR" ? `Missing file: ${relPath}` : `Unreadable file (${code ?? "error"}): ${relPath}`) as NodeJS.ErrnoException;
      wrapped.code = code;
      throw wrapped;
    }
    if (st.isSymbolicLink()) throw new Error(`Symlink not supported: ${relPath}`);
  }
  if (!st || !st.isFile()) throw new Error(`Not a file: ${relPath}`);
  return { abs, st };
}

export function safeLocalFile(root: string, relPath: string): string {
  const { abs, st } = resolveVerifiedLocalPath(root, relPath);
  if (st.size > MAX_FILE_BYTES) throw new Error(`File exceeds 256 KiB limit: ${relPath}`);
  return abs;
}

export function safeLocalCodeFile(root: string, relPath: string): string {
  const { abs, st } = resolveVerifiedLocalPath(root, relPath);
  validateCodeFileContent(abs, relPath, st, true);
  return abs;
}

export interface ProjectCatalog {
  projectId?: string;
  codeFiles?: string[];
  records?: { path: string; topics?: string[] }[];
  evidenceFiles?: string[];
}

/** Parse knowledge-project.json and reject wrong shapes with a clear message instead of a raw TypeError later. */
export function parseCatalog(raw: string): ProjectCatalog {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`knowledge-project.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("knowledge-project.json must be a JSON object");
  }
  const cat = data as Record<string, unknown>;
  const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");
  if (cat.codeFiles !== undefined && !isStringArray(cat.codeFiles)) {
    throw new Error("knowledge-project.json: codeFiles must be an array of strings");
  }
  if (cat.evidenceFiles !== undefined && !isStringArray(cat.evidenceFiles)) {
    throw new Error("knowledge-project.json: evidenceFiles must be an array of strings");
  }
  if (cat.records !== undefined) {
    const ok =
      Array.isArray(cat.records) &&
      cat.records.every(r => {
        if (!r || typeof r !== "object" || Array.isArray(r)) return false;
        const rec = r as Record<string, unknown>;
        return typeof rec.path === "string" && (rec.topics === undefined || isStringArray(rec.topics));
      });
    if (!ok) throw new Error("knowledge-project.json: records must be an array of { path, topics? } objects");
  }
  if (cat.projectId !== undefined && typeof cat.projectId !== "string") {
    throw new Error("knowledge-project.json: projectId must be a string");
  }
  return cat as ProjectCatalog;
}

export function resolveCatalogFile(root: string, relPath: string): string {
  const realRoot = realpathSync(root);
  const catalogPath = safeLocalFile(realRoot, "knowledge-project.json");
  const catalog = parseCatalog(readFileSync(catalogPath, "utf8"));
  const codeSet = new Set<string>(catalog.codeFiles ?? []);
  const allowed = new Set<string>(["PROJECT.md", ...codeSet]);
  for (const r of catalog.records ?? []) {
    if (r.path) allowed.add(r.path);
  }
  for (const e of catalog.evidenceFiles ?? []) allowed.add(e);
  try {
    const entryFm = parseFrontmatter(readFileSync(safeLocalFile(realRoot, "PROJECT.md"), "utf8"));
    for (const role of RECORD_ROLES) {
      const p = entryFm[role];
      if (typeof p === "string") allowed.add(p);
    }
  } catch {
    // Optional PROJECT.md frontmatter
  }
  if (!allowed.has(relPath) && !/^docs\/project\/decisions\/[A-Za-z0-9_.-]+\.md$/.test(relPath)) {
    throw new Error(`File is not in knowledge-project.json catalog: ${relPath}`);
  }
  return codeSet.has(relPath) ? safeLocalCodeFile(realRoot, relPath) : safeLocalFile(realRoot, relPath);
}

const RECORD_ROLES = ["scope", "architecture", "roadmap", "decisions", "worklog"] as const;

function tokenize(text: string): Set<string> {
  return new Set(tokenizeText(text));
}

const SHORT_STOPWORDS = new Set(["or", "in", "on", "to", "is", "at", "as", "by", "of", "an", "if", "do", "go", "it", "be", "we", "no"]);

const COMMON_PROSE_SYMBOLS = new Set([
  "get", "set", "has", "add", "put", "run", "skip", "scan", "stop", "start",
  "init", "open", "close", "read", "write", "send", "next", "done", "find",
  "check", "make", "keep", "work", "used", "load", "save", "emit", "call",
  "list", "show", "test", "fail", "pass", "copy", "move", "sort", "trim",
  "config", "upload", "choose", "default", "handler", "options", "schema",
  "types", "setup", "index", "create", "update", "remove", "delete", "error",
  "field", "client", "server", "value", "order", "route", "build", "clean",
  "cache", "reset", "state", "props", "files", "params", "query",
]);

function unquoteScalar(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function stripYamlComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i);
  }
  return raw;
}

// Shared record grammar. tools/check_record_drift.py implements the same rules and both are
// exercised by tools/drift-conformance.json; change them together.
const LINE_BREAKS = /\r\n?|\u0085|\u2028|\u2029/g;
const FENCE_LINE = /^---(?:[ \t]+#.*|[ \t]*)$/;
const CODE_REFS_KEY = /^(?:code_refs|"code_refs"|'code_refs')[ \t]*:/;
// Looser on purpose: wrong case, indentation or a `? ` complex-key prefix is a near miss that must fail closed.
const CODE_REFS_KEY_ANY_INDENT = /^[ \t]*(?:\?[ \t]+)?(?:code_refs|"code_refs"|'code_refs')[ \t]*(?::|$)/i;
const BLANK_LINE = /^[ \t]*$/;

/**
 * True when a line that looks like a `code_refs:` key sits outside recognised frontmatter
 * (and outside fenced code blocks). Such a record must fail closed instead of being skipped.
 */
function hasStrayCodeRefs(lines: string[]): boolean {
  let fence: string | null = null;
  for (const line of lines) {
    const m = /^[ \t]*(```|~~~)/.exec(line);
    if (m) {
      if (fence === null) fence = m[1];
      else if (fence === m[1]) fence = null;
      continue;
    }
    if (fence === null && CODE_REFS_KEY_ANY_INDENT.test(line)) return true;
  }
  return false;
}

function extractFrontmatterLines(text: string): { status: "none" | "ok" | "malformed"; lines: string[] } {
  let norm = text.replace(LINE_BREAKS, "\n");
  if (norm.startsWith("\uFEFF")) norm = norm.slice(1);
  const allLines = norm.split("\n");
  let idx = 0;
  while (idx < allLines.length && BLANK_LINE.test(allLines[idx])) idx++;
  if (idx >= allLines.length) return { status: "none", lines: [] };
  const first = allLines[idx];
  if (FENCE_LINE.test(first)) {
    let closeIdx = -1;
    for (let j = idx + 1; j < allLines.length; j++) {
      if (FENCE_LINE.test(allLines[j])) {
        closeIdx = j;
        break;
      }
    }
    if (closeIdx === -1) return { status: "malformed", lines: [] };
    return { status: "ok", lines: allLines.slice(idx + 1, closeIdx) };
  }
  if (/^-{2,}[ \t]*$/.test(first)) return { status: "malformed", lines: [] };
  // No recognised frontmatter: a stray `code_refs:` line means the author intended one.
  if (hasStrayCodeRefs(allLines)) return { status: "malformed", lines: [] };
  return { status: "none", lines: [] };
}

function parseCodeRefsFromLines(fmLines: string[]): { kind: "none" | "empty" | "list" | "malformed"; items?: unknown[] } {
  const hits: number[] = [];
  for (let i = 0; i < fmLines.length; i++) {
    if (CODE_REFS_KEY.test(fmLines[i])) hits.push(i);
  }
  if (hits.length === 0) {
    // An indented or nested `code_refs:` would otherwise be skipped without a check.
    return fmLines.some(l => CODE_REFS_KEY_ANY_INDENT.test(l)) ? { kind: "malformed" } : { kind: "none" };
  }
  if (hits.length > 1) return { kind: "malformed" };

  const startIdx = hits[0];
  const colonIdx = fmLines[startIdx].indexOf(":");
  const afterColon = fmLines[startIdx].slice(colonIdx + 1);
  const afterClean = stripYamlComment(afterColon).trim();

  if (afterClean.startsWith("[")) {
    const openCol = afterColon.indexOf("[");
    let buf = "";
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let closed = false;
    for (let li = startIdx; li < fmLines.length; li++) {
      const seg = li === startIdx ? afterColon.slice(openCol) : fmLines[li];
      for (let ci = 0; ci < seg.length; ci++) {
        const ch = seg[ci];
        buf += ch;
        if (escaped) { escaped = false; continue; }
        if (inStr) {
          if (ch === "\\") escaped = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === "[") depth++;
        else if (ch === "]") {
          depth--;
          if (depth === 0) {
            if (stripYamlComment(seg.slice(ci + 1)).trim()) return { kind: "malformed" };
            closed = true;
            break;
          }
        }
      }
      if (closed) break;
      buf += "\n";
    }
    if (!closed) return { kind: "malformed" };
    try {
      const parsed = JSON.parse(buf);
      if (!Array.isArray(parsed)) return { kind: "malformed" };
      if (parsed.length === 0) return { kind: "empty", items: [] };
      return { kind: "list", items: parsed };
    } catch {
      return { kind: "malformed" };
    }
  }

  if (afterClean.length > 0) return { kind: "malformed" };

  const items: unknown[] = [];
  let current: Record<string, unknown> | null = null;
  for (let li = startIdx + 1; li < fmLines.length; li++) {
    const line = fmLines[li];
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;
    if (!/^[ \t]/.test(line) && !stripped.startsWith("-") && /^(?:[A-Za-z0-9_.-]+|"[A-Za-z0-9_.-]+"|'[A-Za-z0-9_.-]+')\s*:/.test(line)) {
      break;
    }
    const itemMatch = /^[ \t]*-(?:\s+(.*)|\s*)$/.exec(line);
    if (itemMatch) {
      if (current !== null) {
        items.push(current);
        current = null;
      }
      const body = stripYamlComment(itemMatch[1] ?? "").trim();
      if (!body) {
        current = {};
      } else if (body.startsWith("{")) {
        try {
          const obj = JSON.parse(body);
          if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { kind: "malformed" };
          items.push(obj);
        } catch {
          return { kind: "malformed" };
        }
      } else {
        const kv = /^(?:([A-Za-z0-9_.-]+)|"([A-Za-z0-9_.-]+)"|'([A-Za-z0-9_.-]+)')\s*:\s*(.*)$/.exec(body);
        if (!kv) return { kind: "malformed" };
        const k = kv[1] || kv[2] || kv[3];
        current = { [k]: unquoteScalar(kv[4]) };
      }
      continue;
    }
    const attrMatch = /^[ \t]+(?:([A-Za-z0-9_.-]+)|"([A-Za-z0-9_.-]+)"|'([A-Za-z0-9_.-]+)')\s*:\s*(.*)$/.exec(line);
    if (attrMatch && current !== null) {
      const k = attrMatch[1] || attrMatch[2] || attrMatch[3];
      if (Object.prototype.hasOwnProperty.call(current, k)) return { kind: "malformed" };
      current[k] = unquoteScalar(stripYamlComment(attrMatch[4]));
      continue;
    }
    return { kind: "malformed" };
  }
  if (current !== null) items.push(current);
  if (items.length === 0) return { kind: "malformed" };
  return { kind: "list", items };
}

function parseFrontmatter(text: string): Record<string, unknown> {
  const fm = extractFrontmatterLines(text);
  if (fm.status === "none") return {};
  if (fm.status === "malformed") return { __malformedCodeRefs: true };
  const result: Record<string, unknown> = {};
  const lines = fm.lines;
  const codeRefs = parseCodeRefsFromLines(lines);
  if (codeRefs.kind === "malformed") {
    result.__malformedCodeRefs = true;
  } else if (codeRefs.kind === "list" || codeRefs.kind === "empty") {
    result.code_refs = codeRefs.items ?? [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (CODE_REFS_KEY.test(line)) continue;
    const m = /^([a-z_]+):(?:\s*(.*))?$/.exec(line);
    if (!m) continue;
    const key = m[1];
    const val = stripYamlComment(m[2] ?? "").trim();
    if (val) {
      try {
        result[key] = JSON.parse(val);
      } catch {
        result[key] = unquoteScalar(val);
      }
      continue;
    }

    // Parse simple YAML block list under non-code_refs keys (e.g. `evidence:`)
    const items: unknown[] = [];
    let currentObj: Record<string, unknown> | null = null;
    while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
      i++;
      const sub = lines[i];
      const itemMatch = /^[ \t]*-\s*(.*)$/.exec(sub);
      if (itemMatch) {
        if (currentObj) {
          items.push(currentObj);
          currentObj = null;
        }
        const body = stripYamlComment(itemMatch[1]).trim();
        const kv = /^([a-z_]+):\s*(.*)$/.exec(body);
        if (kv) {
          currentObj = { [kv[1]]: unquoteScalar(kv[2]) };
        } else if (body) {
          items.push(unquoteScalar(body));
        }
        continue;
      }
      const attrMatch = /^[ \t]+([a-z_]+):\s*(.*)$/.exec(sub);
      if (attrMatch && currentObj) {
        currentObj[attrMatch[1]] = unquoteScalar(stripYamlComment(attrMatch[2]));
      }
    }
    if (currentObj) items.push(currentObj);
    result[key] = items;
  }
  return result;
}

function checkRecordStaleness(
  root: string,
  text: string,
  dirtyFiles: Set<string>,
): { stale: boolean; reasons: string[]; refsChecked: number } {
  const reasons: string[] = [];
  const fm = parseFrontmatter(text);
  let refsChecked = 0;

  if (fm.__malformedCodeRefs) {
    reasons.push("malformed code_refs frontmatter");
  }

  if (Array.isArray(fm.code_refs)) {
    for (const ref of fm.code_refs) {
      if (!ref || typeof ref !== "object" || typeof (ref as Record<string, unknown>).path !== "string" || !((ref as Record<string, unknown>).path as string).trim()) {
        reasons.push("invalid code_ref entry");
        continue;
      }
      refsChecked++;
      const p = (ref as Record<string, unknown>).path as string;
      const expectedHash = (ref as Record<string, unknown>).verified_hash;
      try {
        const ext = posix.extname(p).toLowerCase();
        const abs = CODE_EXTENSIONS.has(ext) ? safeLocalCodeFile(root, p) : safeLocalFile(root, p);
        if (typeof expectedHash !== "string" || !/^[0-9a-f]{8,}$/i.test(expectedHash)) {
          reasons.push(`short or missing verified_hash for ${p} (require >= 8 hex chars)`);
        } else {
          const actual = sha256(readFileSync(abs));
          if (!actual.toLowerCase().startsWith(expectedHash.toLowerCase())) {
            reasons.push(`code_ref hash mismatch: ${p}`);
          } else if (dirtyFiles.has(p)) {
            reasons.push(`uncommitted change in referenced file: ${p}`);
          }
        }
      } catch (err) {
        reasons.push(`invalid or missing referenced file ${p}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (Array.isArray(fm.evidence)) {
    for (const ev of fm.evidence) {
      if (typeof ev !== "string") continue;
      try {
        safeLocalFile(root, ev);
        if (dirtyFiles.has(ev)) reasons.push(`uncommitted change in evidence file: ${ev}`);
      } catch (err) {
        reasons.push(`invalid or missing evidence file ${ev}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { stale: reasons.length > 0, reasons, refsChecked };
}

const gitDirtyCache = new Map<string, { at: number; dirty: Set<string> }>();

function gitDirtyFiles(root: string): Set<string> {
  if (!existsSync(resolve(root, ".git"))) return new Set();
  const now = Date.now();
  const cached = gitDirtyCache.get(root);
  if (cached && now - cached.at <= 2000) return cached.dirty;
  try {
    const out = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", timeout: 2000 });
    const dirty = new Set<string>();
    for (const line of out.split("\n")) {
      if (line.length > 3) dirty.add(line.slice(3).trim());
    }
    gitDirtyCache.set(root, { at: now, dirty });
    return dirty;
  } catch {
    return new Set();
  }
}

export function classifyTask(query: string): "facts" | "behavior" | "evidence" | "maintenance" {
  if (/^(?:please\s+)?(?:plan|update|implement|change|maintain|write a plan)\b/i.test(query)) return "maintenance";
  if (
    parseCallerIntent(query) ||
    /\b(function|rejects?|accepts?|boundary|return|implemented|implementation|component|props|hook)\b/i.test(query) ||
    /\b[a-z]{2,}[A-Z][a-zA-Z0-9]*\b/.test(query) ||
    /\b[A-Z][a-z0-9]+(?:[A-Z][a-zA-Z0-9]*)+\b/.test(query) ||
    /\b[a-z]+_[a-z0-9_]+\b/.test(query)
  ) {
    return "behavior";
  }
  if (/\b(evidence|observation|sandbox|replay|validated|validation|coverage|verified|E-[a-z0-9-]+)\b/i.test(query)) return "evidence";
  return "facts";
}

const CALLER_IGNORE_TOKENS = new Set([
  "this", "that", "these", "those", "it", "them", "function", "functions",
  "method", "methods", "class", "classes", "symbol", "symbols", "code", "file",
  "the", "a", "an", "for", "with", "from", "into", "on", "at", "by", "to", "in", "of",
]);

function expandTargetTokens(rawClause: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (tok: string) => {
    const clean = tok.replace(/^[`'"]+|[`'"+.,:;!?]+$/g, "").replace(/\(\)$/, "");
    if (clean.length < 2 || CALLER_IGNORE_TOKENS.has(clean.toLowerCase())) return;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
    if (clean.includes(".")) {
      const leaf = clean.split(".").pop();
      if (leaf && leaf.length >= 2 && !CALLER_IGNORE_TOKENS.has(leaf.toLowerCase()) && !seen.has(leaf)) {
        seen.add(leaf);
        out.push(leaf);
      }
    }
  };
  for (const part of rawClause.split(/\s+(?:or|and)\s+/i)) {
    const m = /^[`'"]?([#A-Za-z_][#A-Za-z0-9_.]*)(?:\(\))?[`'"]?/.exec(part.trim());
    if (m) add(m[1]);
  }
  return out;
}

/** Detect caller-intent queries such as "who calls X", "who uses X", "where is X called/used", "where X is invoked", or "caller(s) of X". */
export function parseCallerIntent(query: string): string[] | null {
  const q = query.trim();
  if (!q) return null;
  const symClause = "([`'\"#A-Za-z_][`'\".#A-Za-z0-9_()]*(?:\\s+(?:or|and)\\s+[`'\"#A-Za-z_][`'\".#A-Za-z0-9_()]*)?)";
  const patterns = [
    new RegExp(`\\b(?:who|what)\\s+(?:calls?|uses?|invokes?|references?)\\s+${symClause}`, "i"),
    new RegExp(`\\bwhich\\s+(?:[a-z]+\\s+){1,2}?(?:calls?|uses?|invokes?|references?)\\s+${symClause}`, "i"),
    new RegExp(`\\b(?:callers?|usages|references)\\s+(?:of|to|for)\\s+${symClause}`, "i"),
    new RegExp(`\\bwhere\\s+(?:is|are)\\s+${symClause}(?:\\s+[a-z0-9_./-]+){0,2}?\\s+(?:called|used|invoked|referenced)\\b`, "i"),
    new RegExp(`\\bwhere\\s+${symClause}(?:\\s+[a-z0-9_./-]+){0,2}?\\s+(?:is|are)\\s+(?:called|used|invoked|referenced)\\b`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(q);
    if (!m) continue;
    const targets = expandTargetTokens(m[1]);
    if (targets.length > 0) return targets;
  }
  return null;
}

export interface SessionSeen {
  docs: Map<string, string>;
  code: Map<string, string>;
}

export interface SkippedCatalogFile {
  path: string;
  reason: string;
}

const MAX_SKIPPED_FILES = 10;
const MAX_SKIPPED_CHARS = 1600;

function formatCatalogSkipReason(relPath: string, err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return `Missing catalogued file: ${relPath}`;
  if (code === "EACCES" || code === "EPERM") return `Unreadable catalogued file: ${relPath}`;
  if (err instanceof Error && /^(?:Unsafe relative path|Path escapes project root|Symlink not supported|Not a file|File exceeds (?:256 KiB|1 MiB) limit|Line exceeds 16 KiB limit|Binary file not supported): /.test(err.message)) {
    return err.message;
  }
  return `Skipped catalogued file (${code ?? "error"}): ${relPath}`;
}

interface PreparedCatalogEntry {
  rel: string;
  abs: string;
  dirAbs: string;
  staticError?: string;
}

const preparedCatalogCache = new Map<string, { mtimeMs: number; size: number; uniqueDirs: string[]; entries: PreparedCatalogEntry[]; rawCatalog: { projectId?: string; codeFiles?: string[]; records?: { path: string; topics?: string[] }[]; evidenceFiles?: string[] } }>();

function prepareCatalogEntry(realRoot: string, relPath: string, dirSet: Set<string>): PreparedCatalogEntry {
  const parts = relPath.split("/");
  if (
    !relPath ||
    relPath.length > 240 ||
    isAbsolute(relPath) ||
    relPath.includes("\\") ||
    parts.some(p => !p || p === "." || p === ".." || [".git", "node_modules"].includes(p) || p.startsWith(".env"))
  ) {
    return { rel: relPath, abs: "", dirAbs: "", staticError: `Unsafe relative path: ${relPath}` };
  }
  const abs = resolve(realRoot, relPath);
  if (!abs.startsWith(realRoot + sep)) {
    return { rel: relPath, abs: "", dirAbs: "", staticError: `Path escapes project root: ${relPath}` };
  }
  let curr = realRoot;
  let lastDir = realRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    curr = resolve(curr, parts[i]);
    dirSet.add(curr);
    lastDir = curr;
  }
  return { rel: relPath, abs, dirAbs: lastDir };
}

function getPreparedCatalog(realRoot: string, catalogPath: string) {
  const st = statSync(catalogPath);
  const cached = preparedCatalogCache.get(realRoot);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached;
  }
  const rawCatalog = parseCatalog(readFileSync(catalogPath, "utf8"));
  const dirSet = new Set<string>();
  const entries = (rawCatalog.codeFiles ?? []).map(rel => prepareCatalogEntry(realRoot, rel, dirSet));
  const prepared = { mtimeMs: st.mtimeMs, size: st.size, uniqueDirs: [...dirSet], entries, rawCatalog };
  preparedCatalogCache.set(realRoot, prepared);
  return prepared;
}

function getVerifiedCodeFiles(
  prepared: { uniqueDirs: string[]; entries: PreparedCatalogEntry[] },
): {
  files: { rel: string; abs: string; mtimeMs: number; ctimeMs: number; size: number }[];
  skipped: SkippedCatalogFile[];
} {
  const symlinkDirs = new Set<string>();
  for (const d of prepared.uniqueDirs) {
    try {
      if (lstatSync(d).isSymbolicLink()) symlinkDirs.add(d);
    } catch {
      // Missing directories will surface as ENOENT on entry.abs below.
    }
  }
  const symlinkDirArr = symlinkDirs.size > 0 ? [...symlinkDirs] : null;
  const files: { rel: string; abs: string; mtimeMs: number; ctimeMs: number; size: number }[] = [];
  const skipped: SkippedCatalogFile[] = [];

  for (const entry of prepared.entries) {
    if (entry.staticError) {
      skipped.push({ path: entry.rel, reason: entry.staticError });
      continue;
    }
    try {
      if (symlinkDirArr && (symlinkDirs.has(entry.dirAbs) || symlinkDirArr.some(sd => entry.abs.startsWith(sd + sep)))) {
        throw new Error(`Symlink not supported: ${entry.rel}`);
      }
      const st = lstatSync(entry.abs);
      if (st.isSymbolicLink()) throw new Error(`Symlink not supported: ${entry.rel}`);
      if (!st.isFile()) throw new Error(`Not a file: ${entry.rel}`);
      if (st.size > MAX_CODE_FILE_BYTES) throw new Error(`File exceeds 1 MiB limit: ${entry.rel}`);
      if (st.size > MAX_CODE_LINE_BYTES) validateCodeFileContent(entry.abs, entry.rel, st, false);
      files.push({ rel: entry.rel, abs: entry.abs, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size });
    } catch (err) {
      skipped.push({ path: entry.rel, reason: formatCatalogSkipReason(entry.rel, err) });
    }
  }
  return { files, skipped };
}

function collectRecordCandidates(realRoot: string): string[] {
  const candidates: string[] = [];
  if (existsSync(resolve(realRoot, "PROJECT.md"))) {
    candidates.push("PROJECT.md");
  }
  const projDir = resolve(realRoot, "docs/project");
  if (existsSync(projDir)) {
    const found: string[] = [];
    const walk = (absDir: string, relDir: string) => {
      for (const ent of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.name === ".git" || ent.name === "node_modules") continue;
        const childAbs = resolve(absDir, ent.name);
        const childRel = `${relDir}/${ent.name}`;
        if (ent.isDirectory()) {
          walk(childAbs, childRel);
        } else if (ent.name.toLowerCase().endsWith(".md")) {
          found.push(childRel);
        }
      }
    };
    try {
      if (lstatSync(projDir).isSymbolicLink()) {
        found.push("docs/project/PROJECT.md");
      } else {
        walk(projDir, "docs/project");
      }
    } catch {
      // Unreadable directory
    }
    candidates.push(...found.sort());
  }
  // Records that the server serves from outside docs/project/ must be checked too:
  // PROJECT.md role paths and knowledge-project.json `records[].path`.
  const extra: string[] = [];
  try {
    const entryFm = parseFrontmatter(readFileSync(safeLocalFile(realRoot, "PROJECT.md"), "utf8"));
    for (const role of RECORD_ROLES) {
      const p = entryFm[role];
      if (typeof p === "string" && p.endsWith(".md")) extra.push(p);
    }
  } catch {
    // PROJECT.md itself is already a candidate and reports its own problems.
  }
  if (existsSync(resolve(realRoot, "knowledge-project.json"))) {
    // A broken catalog throws: the caller reports it and fails closed.
    const catalog = parseCatalog(readFileSync(safeLocalFile(realRoot, "knowledge-project.json"), "utf8"));
    for (const r of catalog.records ?? []) {
      if (r.path.endsWith(".md")) extra.push(r.path);
    }
  }
  const seen = new Set(candidates);
  for (const p of extra.sort()) {
    if (!seen.has(p)) {
      seen.add(p);
      candidates.push(p);
    }
  }
  return candidates;
}

export function checkRepoDrift(root: string) {
  const realRoot = realpathSync(root);
  if (!statSync(realRoot).isDirectory()) throw new Error("Project root is not a directory");
  const dirty = gitDirtyFiles(realRoot);
  const stale: { record: string; reasons: string[] }[] = [];
  const warnings: { record: string; reasons: string[] }[] = [];
  let checked = 0;
  let candidates: string[];
  try {
    candidates = collectRecordCandidates(realRoot);
  } catch (err) {
    return {
      schema: "record-drift/v1",
      valid: false,
      checked: 0,
      stale: [{ record: "knowledge-project.json", reasons: [err instanceof Error ? err.message : String(err)] }],
    };
  }
  for (const rel of candidates) {
    try {
      const abs = safeLocalFile(realRoot, rel);
      const text = readFileSync(abs, "utf8");
      const d = checkRecordStaleness(realRoot, text, dirty);
      checked += d.refsChecked;
      // The verdict depends on file content only, so it matches tools/check_record_drift.py and
      // a pre-commit run. Uncommitted edits are reported as warnings, never as a failure.
      const hard = d.reasons.filter(r => !r.startsWith("uncommitted change in "));
      const soft = d.reasons.filter(r => r.startsWith("uncommitted change in "));
      if (hard.length) stale.push({ record: rel, reasons: hard });
      if (soft.length) warnings.push({ record: rel, reasons: soft });
    } catch (err) {
      stale.push({ record: rel, reasons: [err instanceof Error ? err.message : String(err)] });
    }
  }
  return { schema: "record-drift/v1", valid: stale.length === 0, checked, stale, ...(warnings.length ? { warnings } : {}) };
}

const REFS_NAME_BASED_NOTE =
  "Name-based AST/text call scan (not type-resolved); results may include a same-named function from another class or module.";

function isDampedPath(rel: string): boolean {
  return (
    /(?:^|\/)(?:__tests__|tests?|test|test-utils|e2e|fixtures?|__mocks__|mocks?)\/|\.(?:test|spec|stories)\.[a-z0-9]+$|(?:^|\/)fake-[^/]+\.[a-z0-9]+$/i.test(
      rel,
    ) ||
    /\.d\.[cm]?ts$/i.test(rel) ||
    /(?:^|\/)(?:generated|__generated__)\//i.test(rel)
  );
}

function validatePathScope(realRoot: string, rawPath: string, codeFiles: string[]): (rel: string) => boolean {
  const clean = rawPath.replace(/\/+$/, "");
  if (
    !clean ||
    clean.length > 240 ||
    isAbsolute(clean) ||
    clean.includes("\\") ||
    clean.split("/").some(p => !p || p === "." || p === ".." || [".git", "node_modules"].includes(p) || p.startsWith(".env"))
  ) {
    throw new Error(`Unsafe relative path: ${rawPath}`);
  }
  const abs = resolve(realRoot, clean);
  if (!abs.startsWith(realRoot + sep)) throw new Error(`Path escapes project root: ${rawPath}`);
  let curr = realRoot;
  for (const part of clean.split("/")) {
    curr = resolve(curr, part);
    try {
      if (lstatSync(curr).isSymbolicLink()) throw new Error(`Symlink not supported: ${clean}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Symlink not supported: ")) throw err;
      throw new Error(`Path is not in knowledge-project.json catalog: ${clean}`);
    }
  }
  const exactMatch = codeFiles.includes(clean);
  const dirPrefix = `${clean}/`;
  const hasDirMatches = codeFiles.some(f => f.startsWith(dirPrefix));
  if (!exactMatch && !hasDirMatches) {
    throw new Error(`Path is not in knowledge-project.json catalog: ${clean}`);
  }
  return rel => rel === clean || rel.startsWith(dirPrefix);
}

function findMatchingCallLines(lines: string[], sym: SymbolEntry, callName: string): number[] {
  const escaped = callName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefix = /^[A-Za-z0-9_]/.test(callName) ? "\\b" : "";
  const callRe = new RegExp(`${prefix}${escaped}\\s*\\(`);
  const wordRe = new RegExp(`${prefix}${escaped}\\b`);
  const lo = Math.max(1, sym.start);
  const hi = Math.min(lines.length, sym.end);

  const codeCallLines: number[] = [];
  const anyCallLines: number[] = [];
  const wordLines: number[] = [];
  for (let ln = lo; ln <= hi; ln++) {
    const raw = lines[ln - 1] ?? "";
    const trimmed = raw.trim();
    const isComment = /^(?:\/\/|#|\/\*|\*)/.test(trimmed);
    if (callRe.test(raw)) {
      anyCallLines.push(ln);
      if (!isComment) codeCallLines.push(ln);
    } else if (!isComment && wordRe.test(raw)) {
      wordLines.push(ln);
    }
  }
  if (codeCallLines.length > 0) return codeCallLines;
  if (anyCallLines.length > 0) return anyCallLines;
  if (wordLines.length > 0) return wordLines;
  return [lo];
}

export async function findReferences(
  root: string,
  symbolQuery: string | string[],
  opts?: {
    path?: string;
    limit?: number;
    preloaded?: {
      rawCatalog: ProjectCatalog;
      verifiedCatalog: ReturnType<typeof getVerifiedCodeFiles>;
    };
  },
): Promise<FindReferencesResult> {
  const targetList = Array.isArray(symbolQuery) ? symbolQuery : expandTargetTokens(symbolQuery);
  const displaySymbol = Array.isArray(symbolQuery) ? targetList.join(" | ") : symbolQuery.trim();
  if (targetList.length === 0 || !displaySymbol) {
    throw new Error("'symbol' must be a non-empty string");
  }
  const limit = opts?.limit ?? 25;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw new Error("'limit' must be an integer >= 1");
  }

  const realRoot = realpathSync(root);
  let catalog: ProjectCatalog;
  let verifiedCatalog: ReturnType<typeof getVerifiedCodeFiles>;
  if (opts?.preloaded) {
    catalog = opts.preloaded.rawCatalog;
    verifiedCatalog = opts.preloaded.verifiedCatalog;
  } else {
    const catalogPath = safeLocalFile(realRoot, "knowledge-project.json");
    const preparedCatalog = getPreparedCatalog(realRoot, catalogPath);
    catalog = preparedCatalog.rawCatalog;
    verifiedCatalog = getVerifiedCodeFiles(preparedCatalog);
  }

  const codeFiles = catalog.codeFiles ?? [];
  const pathAllowed = opts?.path ? validatePathScope(realRoot, opts.path, codeFiles) : () => true;
  const skippedByPath = new Map<string, string>(verifiedCatalog.skipped.map(s => [s.path, s.reason]));

  const { candidates, skipped: runtimeSkipped } = await queryCallerFiles(realRoot, verifiedCatalog.files, targetList);
  for (const s of runtimeSkipped) skippedByPath.set(s.path, s.reason);

  const exactTargetSet = new Set(targetList);
  const lowerTargetSet = new Set(targetList.map(t => t.toLowerCase()));
  const filteredCandidates = candidates.filter(c => pathAllowed(c.rel));

  // Prefer exact-case call matches across the catalog when any exist.
  let hasExactCaseMatch = false;
  for (const { ast } of filteredCandidates) {
    if (ast.symbols.some(s => s.calls.some(c => exactTargetSet.has(c)))) {
      hasExactCaseMatch = true;
      break;
    }
  }

  const allRefs: CallerReference[] = [];
  for (const { rel, abs, ast } of filteredCandidates) {
    const matchingSyms = ast.symbols.filter(s =>
      s.calls.some(c => (hasExactCaseMatch ? exactTargetSet.has(c) : lowerTargetSet.has(c.toLowerCase()))),
    );
    if (matchingSyms.length === 0) continue;

    let lines: string[];
    try {
      lines = readFileSync(abs, "utf8").split(/\r?\n/);
    } catch {
      continue;
    }

    // Collect every call line across matched symbols, keeping only the tightest (innermost) enclosing symbol per line.
    const matchedCallNames = new Set<string>();
    for (const s of matchingSyms) {
      for (const c of s.calls) {
        if (hasExactCaseMatch ? exactTargetSet.has(c) : lowerTargetSet.has(c.toLowerCase())) matchedCallNames.add(c);
      }
    }

    const lineMatches = new Map<number, SymbolEntry>();
    for (const sym of matchingSyms) {
      for (const callName of sym.calls) {
        if (!matchedCallNames.has(callName)) continue;
        for (const ln of findMatchingCallLines(lines, sym, callName)) {
          const prev = lineMatches.get(ln);
          const span = sym.end - sym.start;
          const prevSpan = prev ? prev.end - prev.start : Infinity;
          if (!prev || span < prevSpan || (span === prevSpan && sym.start > prev.start)) {
            lineMatches.set(ln, sym);
          }
        }
      }
    }

    const seenCallerKeys = new Set<string>();
    const orderedLines = [...lineMatches.entries()].sort((a, b) => a[0] - b[0]);
    for (const [ln, sym] of orderedLines) {
      const key = `${sym.symbol}:${sym.start}:${sym.end}`;
      if (seenCallerKeys.has(key)) continue;
      seenCallerKeys.add(key);
      const lineText = (lines[ln - 1] ?? "").trim();
      const text = lineText.length > 220 ? `${lineText.slice(0, 217)}...` : lineText;
      allRefs.push({
        file: rel,
        enclosingSymbol: sym.symbol,
        ...(sym.parent ? { parent: sym.parent } : {}),
        kind: sym.kind,
        start: sym.start,
        end: sym.end,
        line: ln,
        text,
      });
    }
  }

  allRefs.sort(
    (a, b) =>
      Number(isDampedPath(a.file)) - Number(isDampedPath(b.file)) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.enclosingSymbol.localeCompare(b.enclosingSymbol),
  );

  const skippedFiles = [...skippedByPath.entries()]
    .filter(([p]) => pathAllowed(p))
    .map(([path, reason]) => ({ path, reason }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const bounded = allRefs.slice(0, limit);
  return {
    schema: "knowledge-mcp-refs/v1",
    projectId: catalog.projectId ?? posix.basename(realRoot),
    symbol: displaySymbol,
    ...(opts?.path ? { path: opts.path.replace(/\/+$/, "") } : {}),
    note: REFS_NAME_BASED_NOTE,
    totalReferences: allRefs.length,
    truncated: allRefs.length > bounded.length,
    references: bounded,
    ...(skippedFiles.length ? { skippedFiles } : {}),
  };
}

export async function buildProjectContext(
  root: string,
  query: string,
  budgetTokens = 4000,
  sessionSeen?: SessionSeen,
  dedup = false,
) {
  if (typeof budgetTokens !== "number" || !Number.isFinite(budgetTokens) || budgetTokens <= 0) {
    throw new Error("'budget' must be a positive number of tokens");
  }
  const realRoot = realpathSync(root);
  const catalogPath = safeLocalFile(realRoot, "knowledge-project.json");
  const preparedCatalog = getPreparedCatalog(realRoot, catalogPath);
  const catalog = preparedCatalog.rawCatalog;

  const dirty = gitDirtyFiles(realRoot);
  const task = classifyTask(query);
  const qTokens = tokenize(query);

  // 1. Load & rank canonical records
  const docMap = new Map<string, { topics: string[]; kind: string }>();
  docMap.set("PROJECT.md", { topics: ["project", "status", "scope"], kind: "entry" });
  const entryText = readFileSync(safeLocalFile(realRoot, "PROJECT.md"), "utf8");
  const entryFm = parseFrontmatter(entryText);
  for (const role of RECORD_ROLES) {
    const p = entryFm[role];
    if (typeof p === "string") docMap.set(p, { topics: [role], kind: "record" });
  }
  for (const r of catalog.records ?? []) {
    if (r.path) docMap.set(r.path, { topics: r.topics ?? [], kind: "record" });
  }
  const decisionsDir = resolve(realRoot, "docs/project/decisions");
  if (existsSync(decisionsDir)) {
    for (const file of readdirSync(decisionsDir)) {
      if (file.endsWith(".md")) {
        const rel = `docs/project/decisions/${file}`;
        if (!docMap.has(rel)) docMap.set(rel, { topics: ["decision"], kind: "decision" });
      }
    }
  }

  const docs: RecordDoc[] = [];
  for (const [rel, meta] of docMap) {
    try {
      const abs = safeLocalFile(realRoot, rel);
      const text = readFileSync(abs, "utf8");
      const drift = checkRecordStaleness(realRoot, text, dirty);
      docs.push({ path: rel, text, kind: meta.kind, topics: meta.topics, stale: drift.stale, staleReasons: drift.reasons });
    } catch {
      // Skip missing optional record
    }
  }

  const explicitIds = new Set((query.match(/\bD-\d{4}\b/gi) ?? []).map(x => x.toUpperCase()));
  const rankedDocs = docs
    .filter(d => d.path !== "PROJECT.md")
    .map(d => {
      const topicTokens = tokenize(`${posix.basename(d.path, ".md")} ${d.topics.join(" ")}`);
      const textTokens = tokenize(d.text.slice(0, 800));
      const topicMatch = [...qTokens].filter(t => topicTokens.has(t)).length * 4;
      const overlap = [...qTokens].filter(t => textTokens.has(t)).length;
      const idMatch = [...explicitIds].some(id => d.path.toUpperCase().includes(id)) ? 20 : 0;
      return { doc: d, score: topicMatch + overlap + idMatch };
    })
    .sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path));

  const selectedDocs: RecordDoc[] = [];
  const entryDoc = docs.find(d => d.path === "PROJECT.md");
  if (entryDoc) selectedDocs.push(entryDoc);
  const topDocScore = rankedDocs[0]?.score ?? 0;
  for (const item of rankedDocs.slice(0, 3)) {
    if (topDocScore >= 4) {
      if (item.doc.stale || item.score >= Math.max(2, topDocScore * 0.4)) selectedDocs.push(item.doc);
    } else if (item.doc.stale || item.score > 0 || task === "facts" || task === "maintenance") {
      selectedDocs.push(item.doc);
    }
  }

  // 2. Caller-intent reference inversion or O(k) inverted-index symbol lookup across ALL cataloged files
  const codeFiles = catalog.codeFiles ?? [];
  const symbolCandidates: { file: string; entry: SymbolEntry; score: number; rankScore: number; abs: string; exactBonus: number }[] = [];
  const callerTargets = parseCallerIntent(query);
  const runCodeSearch = task === "behavior" || task === "maintenance" || qTokens.size >= 2;
  const verifiedCatalog = getVerifiedCodeFiles(preparedCatalog);
  const resolvedFiles = runCodeSearch ? verifiedCatalog.files : [];
  const skippedByPath = new Map<string, string>(verifiedCatalog.skipped.map(s => [s.path, s.reason]));

  let matchedCallers: CallerReference[] = [];
  if (callerTargets) {
    const callerRes = await findReferences(realRoot, callerTargets, {
      limit: 25,
      preloaded: { rawCatalog: catalog, verifiedCatalog },
    });
    for (const s of callerRes.skippedFiles ?? []) skippedByPath.set(s.path, s.reason);
    matchedCallers = callerRes.references;
  }

  if (runCodeSearch && matchedCallers.length === 0) {
    const queryWords = new Set(query.toLowerCase().match(/[a-z0-9_]+/g) ?? []);
    const queryRawWords = new Set(query.match(/[a-zA-Z0-9_]+/g) ?? []);
    const queryAllCaps = new Set((query.match(/\b[A-Z][A-Z0-9_]{1,}\b/g) ?? []).map(w => w.toLowerCase()));
    const queryWordsWithUpper = new Set(
      (query.match(/\b[a-zA-Z0-9_]+\b/g) ?? []).filter(w => /[A-Z]/.test(w)).map(w => w.toLowerCase()),
    );
    const queryFileMentions = new Set(
      (query.toLowerCase().match(/\b[a-z0-9._-]+\.(?:[tj]sx?|mjs|cjs|py|go|rs|java|cpp|h|c|bash|sh)\b/g) ?? []),
    );
    const queryWantsTests = /\b(?:tests?|specs?|fixtures?|mocks?|fake|e2e|assert(?:s|ions?)?|expect)\b/i.test(query);
    const queryWantsDts = /(?:\.d\.ts|type\s+definitions?|generated\s+types?)\b/i.test(query);
    const qTokArr = [...qTokens];
    const queryCallSet = new Set([...query.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g)].map(m => m[1].toLowerCase()));
    const { candidates, skipped: runtimeSkipped } = await queryCandidateFiles(realRoot, resolvedFiles, qTokens, query);
    for (const s of runtimeSkipped) skippedByPath.set(s.path, s.reason);
    const indexedCount = Math.max(1, getIndexedFileCount(realRoot));
    const tokenIdf = new Map<string, number>();
    const tokenDf = new Map<string, number>();
    for (const t of qTokArr) {
      const df = getTokenFileFreq(realRoot, t);
      tokenDf.set(t, df);
      tokenIdf.set(t, df > 0 ? Math.log(1 + indexedCount / (1 + df)) : 0);
    }

    for (const { rel, abs, ast } of candidates) {
      const pathTokenSet = ast.pathTokenSet;
      const fileBaseLower = posix.basename(rel).toLowerCase();
      const fileMentioned = queryFileMentions.has(fileBaseLower);
      const isDampedTestFile =
        !queryWantsTests &&
        /(?:^|\/)(?:__tests__|tests?|test|test-utils|e2e|fixtures?|__mocks__|mocks?)\/|\.(?:test|spec|stories)\.[a-z0-9]+$|(?:^|\/)fake-[^/]+\.[a-z0-9]+$/i.test(
          rel,
        );
      const isDampedGeneratedOrDts =
        !queryWantsDts && (/\.d\.[cm]?ts$/i.test(rel) || /(?:^|\/)(?:generated|__generated__)\//i.test(rel));
      const isDampedNonProd = isDampedTestFile || isDampedGeneratedOrDts;
      for (const sym of ast.symbols) {
        const symLower = sym.symbol.toLowerCase();
        const allowExact = sym.symbol.length >= 3 || (sym.symbol.length === 2 && !SHORT_STOPWORDS.has(symLower));
        let exactMatch = false;
        let exactCase = false;
        if (allowExact) {
          if (queryWords.has(symLower)) {
            exactMatch = true;
            exactCase = queryRawWords.has(sym.symbol);
          } else if (symLower.includes(".")) {
            const escaped = sym.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            exactMatch = new RegExp(`(?<![a-zA-Z0-9_])${escaped}(?![a-zA-Z0-9_])`, "i").test(query);
            if (exactMatch) {
              exactCase = new RegExp(`(?<![a-zA-Z0-9_])${escaped}(?![a-zA-Z0-9_])`).test(query);
            }
          }
        }
        const symTokenList = sym.tokens ?? tokenizeText(sym.symbol);
        const symTokenSet = new Set(symTokenList);
        const bodyTokenSet = new Set(sym.bodyTokens ?? []);
        let symMatched = 0;
        let pathMatched = 0;
        let bodyMatched = 0;
        let symScore = 0;
        let pathScore = 0;
        let bodyScore = 0;
        let matchedConcepts = 0;

        for (const t of qTokArr) {
          const idf = tokenIdf.get(t) ?? 0;
          const inSym = symTokenSet.has(t);
          const inPath = pathTokenSet.has(t);
          const inBody = bodyTokenSet.has(t);
          if (inSym) {
            symMatched++;
            symScore += 3 * idf;
          }
          if (inPath) {
            pathMatched++;
            pathScore += 2 * idf;
          }
          if (inBody) {
            bodyMatched++;
            bodyScore += 1.4 * idf;
          }
          if (inSym || inPath || inBody) matchedConcepts++;
        }

        if (sym.parent && !exactMatch) continue; // Nested methods surface unless explicitly named
        const allCapsCaseConflict = exactMatch && !exactCase && /[a-z]/.test(sym.symbol) && queryAllCaps.has(symLower);
        const proseUpperConflict =
          exactMatch &&
          !exactCase &&
          !symLower.includes("_") &&
          /^[A-Z]/.test(sym.symbol) &&
          !queryWordsWithUpper.has(symLower);
        const caseConflict = allCapsCaseConflict || proseUpperConflict;
        const rarePlainToken =
          sym.symbol.length >= 5 &&
          !COMMON_PROSE_SYMBOLS.has(symLower) &&
          getExactSymbolFileFreq(realRoot, symLower) <= Math.max(3, Math.floor(indexedCount * 0.03));
        const rawSpecific =
          /[_A-Z.]/.test(sym.symbol) ||
          queryCallSet.has(symLower) ||
          rarePlainToken;
        const isSpecificIdent = rawSpecific && !caseConflict && !isDampedNonProd;
        const exactBonus = isDampedNonProd
          ? 0
          : exactMatch && !caseConflict
            ? (isSpecificIdent ? 12 : bodyMatched + pathMatched > 0 ? 3 : 0)
            : 0;
        const fileMentionBonus =
          fileMentioned && !isDampedNonProd && matchedConcepts >= 1
            ? Math.round(15 + Math.log(1 + indexedCount) * 4)
            : 0;
        const rawScore = exactBonus + fileMentionBonus + symScore + pathScore + bodyScore;
        const dampFactor = isDampedNonProd ? 0.25 : 1;
        const score = rawScore * dampFactor;
        const rankScore = (rawScore + (exactMatch && exactCase && !caseConflict && !isDampedNonProd ? (isSpecificIdent ? 8 : 1) : 0)) * dampFactor;
        if ((exactMatch && exactBonus >= 10) || matchedConcepts >= 2 || (fileMentioned && matchedConcepts >= 1 && !isDampedNonProd) || (qTokArr.length <= 1 && matchedConcepts >= 1 && score >= 1)) {
          symbolCandidates.push({ file: rel, entry: sym, score, rankScore, abs, exactBonus });
        }
      }
    }
    symbolCandidates.sort((a, b) => b.rankScore - a.rankScore || b.score - a.score || a.file.localeCompare(b.file) || a.entry.start - b.entry.start);
  }

  // 3. Package bounded records + complete code bodies + outlines for oversized symbols
  const codeBlocks: CodeBlock[] = [];
  const outlines: OutlinePreview[] = [];
  const omitted: string[] = [];

  const maxTotalBudgetChars = Math.max(250, budgetTokens * 4);
  // When the query matched code or callers, records may take at most half the budget so code still fits.
  const docShare = matchedCallers.length > 0 || symbolCandidates.length > 0 ? 0.5 : 0.75;
  const maxDocChars = Math.min(12000, Math.floor(maxTotalBudgetChars * docShare));
  const boundedDocs: RecordDoc[] = [];
  let usedDocChars = 0;
  for (const doc of selectedDocs) {
    if (boundedDocs.length === 0) {
      if (doc.text.length > maxDocChars) {
        const slicedText = `${doc.text.slice(0, Math.max(80, maxDocChars - 24))}\n...[truncated to budget]`;
        boundedDocs.push({ ...doc, text: slicedText });
        usedDocChars += slicedText.length;
        omitted.push(`${doc.path}:truncated_to_budget`);
      } else {
        boundedDocs.push(doc);
        usedDocChars += doc.text.length;
      }
      continue;
    }
    if (usedDocChars + doc.text.length > maxDocChars) {
      omitted.push(`${doc.path}:record_exceeds_budget`);
      continue;
    }
    boundedDocs.push(doc);
    usedDocChars += doc.text.length;
  }

  const maxSymbols = 5;
  const maxTotalLines = 240;
  // Code and outlines share what the records left of the budget (minus a JSON envelope reserve),
  // so records + code + outlines stay within `budget` instead of each taking their own share.
  const ENVELOPE_RESERVE_CHARS = 900; // envelope fields plus the `omitted` list
  // Costs are measured on the JSON-escaped text plus per-item metadata, which is what the client receives.
  const ITEM_OVERHEAD_CHARS = 160;
  const jsonCost = (text: string) => JSON.stringify(text).length + ITEM_OVERHEAD_CHARS;
  const usedDocCost = boundedDocs.reduce((sum, d) => sum + jsonCost(d.text), 0);
  const remainingChars = Math.max(0, maxTotalBudgetChars - usedDocCost - ENVELOPE_RESERVE_CHARS);
  const maxTotalChars = Math.min(11000, remainingChars);
  let usedLines = 0;
  let usedChars = 0;
  let usedOutlineChars = 0;
  const maxOutlines = 2;
  const maxOutlineChars = Math.min(3500, remainingChars);

  if (matchedCallers.length > 0) {
    for (const refItem of matchedCallers) {
      const cost = jsonCost(refItem.text);
      if (usedChars + cost > maxTotalChars) {
        omitted.push(`${refItem.file}#${refItem.enclosingSymbol}:reference_exceeds_budget`);
        continue;
      }
      usedChars += cost;
      codeBlocks.push({
        ref: `C${codeBlocks.length + 1}`,
        path: refItem.file,
        symbol: refItem.enclosingSymbol,
        ...(refItem.parent ? { parent: refItem.parent } : {}),
        kind: refItem.kind,
        start: refItem.start,
        end: refItem.end,
        line: refItem.line,
        text: refItem.text,
        completeSymbol: false,
      });
    }
  } else {
    const topCand = symbolCandidates[0];
  const topSemantic = Math.max(0, (topCand?.score ?? 0) - (topCand?.exactBonus ?? 0));
  const filteredCandidates = topCand
    ? symbolCandidates.filter(c =>
        c.exactBonus >= 10 ||
        (c.file === topCand.file && c.score >= Math.max(2, topSemantic * 0.45)) ||
        c.score >= Math.max(topCand.score * 0.5, topSemantic * 0.55),
      )
    : [];

  const chosenCands = new Set<string>();
  const isEnclosedByAddedBlock = (file: string, start: number, end: number) =>
    codeBlocks.some(b => b.path === file && b.start <= start && end <= b.end);

  const distinctExactCands: typeof filteredCandidates = [];
  const seenExactLower = new Set<string>();
  for (const cand of filteredCandidates) {
    if (cand.exactBonus < 10) continue;
    const symLower = cand.entry.symbol.toLowerCase();
    if (seenExactLower.has(symLower)) continue;
    seenExactLower.add(symLower);
    distinctExactCands.push(cand);
  }
  const distinctExactSet = new Set(distinctExactCands);
  const orderedPrimary = [...distinctExactCands, ...filteredCandidates.filter(c => !distinctExactSet.has(c))];
  const primaryCap =
    filteredCandidates.length > 0 && (filteredCandidates[0].entry.calls.length > 0 || filteredCandidates[1]?.entry.calls.length > 0)
      ? Math.max(Math.min(3, maxSymbols), Math.min(maxSymbols, distinctExactCands.length))
      : maxSymbols;

  const appendPrimaryCand = async (cand: (typeof filteredCandidates)[number]) => {
    const candKey = `${cand.file}#${cand.entry.symbol}:${cand.entry.start}`;
    if (chosenCands.has(candKey)) return;
    chosenCands.add(candKey);
    if (isEnclosedByAddedBlock(cand.file, cand.entry.start, cand.entry.end)) return;
    if (codeBlocks.length >= maxSymbols && outlines.length >= maxOutlines) return;
    let lines: string[];
    try {
      lines = readFileSync(cand.abs, "utf8").split(/\r?\n/);
    } catch {
      return;
    }
    const slice = lines.slice(cand.entry.start - 1, cand.entry.end).join("\n");
    const count = cand.entry.end - cand.entry.start + 1;
    if (codeBlocks.length >= maxSymbols || usedLines + count > maxTotalLines || usedChars + usedOutlineChars + jsonCost(slice) > maxTotalChars) {
      omitted.push(`${cand.file}#${cand.entry.symbol}:complete_body_exceeds_budget`);
      if (outlines.length < maxOutlines && usedOutlineChars < maxOutlineChars) {
        let ast;
        try {
          ast = await getFileAst(cand.abs, cand.file);
        } catch {
          return;
        }
        const inner = ast.symbols
          .filter(s => s.parent === cand.entry.symbol)
          .slice(0, 10)
          .map(s => ({ symbol: s.symbol, kind: s.kind, start: s.start, end: s.end }));
        const headPreview = lines
          .slice(cand.entry.start - 1, Math.min(cand.entry.end, cand.entry.start + 19))
          .join("\n");
        const entry: OutlinePreview = {
          path: cand.file,
          symbol: cand.entry.symbol,
          start: cand.entry.start,
          end: cand.entry.end,
          totalLines: count,
          completeSymbol: false,
          headPreview,
          innerSymbols: inner,
          note: "Use get_file_outline or read_code_range for targeted slices before editing.",
        };
        const estChars = JSON.stringify(entry).length;
        if (usedChars + usedOutlineChars + estChars <= remainingChars && usedOutlineChars + estChars <= maxOutlineChars) {
          outlines.push(entry);
          usedOutlineChars += estChars;
        }
      }
      return;
    }
    usedLines += count;
    usedChars += jsonCost(slice);
    codeBlocks.push({
      ref: `C${codeBlocks.length + 1}`,
      path: cand.file,
      symbol: cand.entry.symbol,
      kind: cand.entry.kind,
      start: cand.entry.start,
      end: cand.entry.end,
      text: slice,
      completeSymbol: true,
      ...(cand.entry.calls.length ? { directCalls: cand.entry.calls } : {}),
    });
  };

  for (const cand of orderedPrimary.slice(0, primaryCap)) {
    if (codeBlocks.length >= maxSymbols) break;
    await appendPrimaryCand(cand);
  }

  // 4. Cross-file / same-file callee resolution (prioritizing query-relevant & same-file callees)
  const GENERIC_CALLEES = new Set([
    "get", "set", "has", "add", "delete", "clear", "skip", "run", "log",
    "start", "stop", "init", "open", "close", "read", "write", "send", "next",
  ]);
  const chosenSet = new Set(codeBlocks.map(b => b.symbol));
  const callerPaths = new Set(codeBlocks.map(b => b.path));
  const callerDirs = new Set(codeBlocks.map(b => posix.dirname(b.path)));
  const neededCallees = new Set<string>();
  for (const b of codeBlocks) {
    for (const callee of b.directCalls ?? []) {
      if (chosenSet.has(callee) || callee.length <= 2) continue;
      if (GENERIC_CALLEES.has(callee.toLowerCase())) continue;
      neededCallees.add(callee);
    }
  }
  if (neededCallees.size > 0 && codeBlocks.length < maxSymbols) {
    const calleeFiles = lookupExactSymbolFiles(realRoot, neededCallees);
    const calleeOptions: {
      rel: string;
      sym: SymbolEntry;
      lines: string[];
      relevance: number;
    }[] = [];

    for (const rel of calleeFiles) {
      let abs: string;
      let ast;
      let lines: string[];
      try {
        abs = safeLocalCodeFile(realRoot, rel);
        ast = await getFileAst(abs, rel);
        lines = readFileSync(abs, "utf8").split(/\r?\n/);
      } catch {
        continue;
      }
      const sameFile = callerPaths.has(rel);
      const sameDir = callerDirs.has(posix.dirname(rel));
      for (const sym of ast.symbols) {
        if (sym.parent || !neededCallees.has(sym.symbol)) continue;
        const bodySet = new Set([...(sym.tokens ?? []), ...(sym.bodyTokens ?? [])]);
        let qHits = 0;
        for (const t of qTokens) {
          if (bodySet.has(t)) qHits++;
        }
        const span = Math.min(20, sym.end - sym.start + 1);
        const relevance = (sameFile ? 10 : sameDir ? 4 : 0) + qHits * 3 + span * 0.1;
        calleeOptions.push({ rel, sym, lines, relevance });
      }
    }

    calleeOptions.sort((a, b) => b.relevance - a.relevance || a.rel.localeCompare(b.rel) || a.sym.start - b.sym.start);

    for (const opt of calleeOptions) {
      if (codeBlocks.length >= maxSymbols || neededCallees.size === 0) break;
      if (!neededCallees.has(opt.sym.symbol)) continue;
      if (isEnclosedByAddedBlock(opt.rel, opt.sym.start, opt.sym.end)) {
        neededCallees.delete(opt.sym.symbol);
        continue;
      }
      const slice = opt.lines.slice(opt.sym.start - 1, opt.sym.end).join("\n");
      const count = opt.sym.end - opt.sym.start + 1;
      if (usedLines + count > maxTotalLines || usedChars + usedOutlineChars + jsonCost(slice) > maxTotalChars) {
        omitted.push(`${opt.rel}#${opt.sym.symbol}:complete_body_exceeds_budget`);
        neededCallees.delete(opt.sym.symbol);
        continue;
      }
      usedLines += count;
      usedChars += jsonCost(slice);
      codeBlocks.push({
        ref: `C${codeBlocks.length + 1}`,
        path: opt.rel,
        symbol: opt.sym.symbol,
        kind: opt.sym.kind,
        start: opt.sym.start,
        end: opt.sym.end,
        text: slice,
        completeSymbol: true,
        ...(opt.sym.calls.length ? { directCalls: opt.sym.calls } : {}),
      });
      chosenSet.add(opt.sym.symbol);
      chosenCands.add(`${opt.rel}#${opt.sym.symbol}:${opt.sym.start}`);
      neededCallees.delete(opt.sym.symbol);
    }
  }

  for (const cand of orderedPrimary.slice(primaryCap)) {
    if (codeBlocks.length >= maxSymbols) break;
    await appendPrimaryCand(cand);
  }
  }

  const evidenceAlerts: { id: string; path: string; status: "stale" | "failed" }[] = [];
  for (const evPath of catalog.evidenceFiles ?? []) {
    try {
      const absEv = safeLocalFile(realRoot, evPath);
      const ev = JSON.parse(readFileSync(absEv, "utf8")) as {
        id?: string;
        outcome?: string;
        sourceDigests?: Record<string, string>;
      };
      let stale = false;
      for (const [srcRel, expected] of Object.entries(ev.sourceDigests ?? {})) {
        try {
          const actual = sha256(readFileSync(safeLocalFile(realRoot, srcRel)));
          if (actual !== expected) stale = true;
        } catch {
          stale = true;
        }
      }
      if (stale) {
        evidenceAlerts.push({ id: ev.id ?? evPath, path: evPath, status: "stale" });
      } else if (ev.outcome === "failed") {
        evidenceAlerts.push({ id: ev.id ?? evPath, path: evPath, status: "failed" });
      }
    } catch {
      // Skip malformed/missing evidence files
    }
  }

  // Keep the `omitted` list itself bounded: it is a pointer to what was left out, not a second payload.
  const MAX_OMITTED_ENTRIES = 6;
  if (omitted.length > MAX_OMITTED_ENTRIES) {
    const extra = omitted.length - MAX_OMITTED_ENTRIES;
    omitted.length = MAX_OMITTED_ENTRIES;
    omitted.push(`more_omitted:${extra}`);
  }

  // Final guard: JSON escaping and per-item metadata are not part of the character estimates above,
  // so measure the serialised payload and drop whole items (never partial code) until it fits.
  const serialisedSize = () =>
    JSON.stringify({
      query,
      sources: boundedDocs.map(d => ({ ref: "R0", path: d.path, stale: d.stale, staleReasons: d.staleReasons, text: d.text })),
      code: codeBlocks,
      outlines,
      evidenceAlerts,
      omitted,
    }).length + 160;
  while (serialisedSize() > maxTotalBudgetChars) {
    if (codeBlocks.length > 0) {
      const dropped = codeBlocks.pop()!;
      omitted.push(`${dropped.path}#${dropped.symbol}:complete_body_exceeds_budget`);
    } else if (outlines.length > 0) {
      const dropped = outlines.pop()!;
      omitted.push(`${dropped.path}#${dropped.symbol}:outline_exceeds_budget`);
    } else if (boundedDocs.length > 1) {
      const dropped = boundedDocs.pop()!;
      omitted.push(`${dropped.path}:record_exceeds_budget`);
    } else {
      break; // only the (already truncated) entry record is left: the floor of a response
    }
  }

  const formattedSources = boundedDocs.map((d, i) => {
    const hash = sha256(d.text);
    const seen = dedup && sessionSeen?.docs.get(d.path) === hash;
    if (sessionSeen) sessionSeen.docs.set(d.path, hash);
    return {
      ref: `R${i}`,
      path: d.path,
      stale: d.stale,
      ...(d.staleReasons.length ? { staleReasons: d.staleReasons } : {}),
      ...(seen ? { alreadySentInSession: true } : { text: d.text }),
    };
  });

  const formattedCode = codeBlocks.map(b => {
    const key = b.line !== undefined ? `${b.path}#${b.symbol}:${b.line}` : `${b.path}#${b.symbol}`;
    const hash = sha256(b.text);
    const seen = dedup && sessionSeen?.code.get(key) === hash;
    if (sessionSeen) sessionSeen.code.set(key, hash);
    if (seen) {
      return {
        ref: b.ref,
        path: b.path,
        symbol: b.symbol,
        ...(b.parent ? { parent: b.parent } : {}),
        kind: b.kind,
        start: b.start,
        end: b.end,
        ...(b.line !== undefined ? { line: b.line } : {}),
        alreadySentInSession: true,
      };
    }
    return b;
  });

  const allSkipped: SkippedCatalogFile[] = [...skippedByPath.entries()]
    .map(([path, reason]) => ({ path, reason }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const basePayload = {
    schema: "knowledge-mcp-context/v1",
    projectId: catalog.projectId ?? posix.basename(realRoot),
    task,
    query,
    totalCatalogFiles: codeFiles.length,
    sources: formattedSources,
    code: formattedCode,
    ...(outlines.length ? { outlines } : {}),
    ...(evidenceAlerts.length ? { evidenceAlerts } : {}),
    ...(allSkipped.length ? { skippedFilesCount: allSkipped.length } : {}),
  };

  let skippedFiles: SkippedCatalogFile[] = [];
  if (allSkipped.length > 0) {
    const reserveOmitted = allSkipped.length > MAX_SKIPPED_FILES ? 48 : 0;
    const baseChars = JSON.stringify({ ...basePayload, ...(omitted.length ? { omitted } : {}) }).length + reserveOmitted;
    const remainingBudgetChars = Math.max(0, maxTotalBudgetChars - baseChars);
    const charCap = Math.min(MAX_SKIPPED_CHARS, remainingBudgetChars);

    for (const item of allSkipped.slice(0, MAX_SKIPPED_FILES)) {
      const candidate = [...skippedFiles, item];
      if (JSON.stringify(candidate).length > charCap) break;
      skippedFiles = candidate;
    }
    if (skippedFiles.length < allSkipped.length) {
      omitted.push(`skipped_files:showing_${skippedFiles.length}_of_${allSkipped.length}`);
    }
  }

  return {
    ...basePayload,
    ...(allSkipped.length ? { skippedFiles } : {}),
    ...(omitted.length ? { omitted } : {}),
  };
}
