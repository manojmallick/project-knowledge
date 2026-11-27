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
  kind: string;
  start: number;
  end: number;
  text: string;
  completeSymbol: true;
  directCalls?: string[];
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
  for (const part of relPath.split("/")) {
    curr = resolve(curr, part);
    if (lstatSync(curr).isSymbolicLink()) throw new Error(`Symlink not supported: ${relPath}`);
  }
  const st = lstatSync(abs);
  if (!st.isFile()) throw new Error(`Not a file: ${relPath}`);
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

export function resolveCatalogFile(root: string, relPath: string): string {
  const realRoot = realpathSync(root);
  const catalogPath = safeLocalFile(realRoot, "knowledge-project.json");
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8")) as {
    codeFiles?: string[];
    records?: { path: string }[];
    evidenceFiles?: string[];
  };
  const codeSet = new Set<string>(catalog.codeFiles ?? []);
  const allowed = new Set<string>(["PROJECT.md", ...codeSet]);
  for (const r of catalog.records ?? []) {
    if (r.path) allowed.add(r.path);
  }
  for (const e of catalog.evidenceFiles ?? []) allowed.add(e);
  try {
    const entryFm = parseFrontmatter(readFileSync(safeLocalFile(realRoot, "PROJECT.md"), "utf8"));
    for (const role of ["scope", "architecture", "roadmap", "decisions", "worklog"]) {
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

function extractFrontmatterLines(text: string): { status: "none" | "ok" | "malformed"; lines: string[] } {
  let norm = text.replace(/\r\n/g, "\n");
  if (norm.startsWith("\uFEFF")) norm = norm.slice(1);
  const allLines = norm.split("\n");
  let idx = 0;
  while (idx < allLines.length && !allLines[idx].trim()) idx++;
  if (idx >= allLines.length) return { status: "none", lines: [] };
  const first = allLines[idx];
  if (/^---[ \t]*$/.test(first)) {
    let closeIdx = -1;
    for (let j = idx + 1; j < allLines.length; j++) {
      if (/^---[ \t]*$/.test(allLines[j])) {
        closeIdx = j;
        break;
      }
    }
    if (closeIdx === -1) return { status: "malformed", lines: [] };
    return { status: "ok", lines: allLines.slice(idx + 1, closeIdx) };
  }
  if (/^-{2,}[ \t]*$/.test(first)) return { status: "malformed", lines: [] };
  return { status: "none", lines: [] };
}

function parseCodeRefsFromLines(fmLines: string[]): { kind: "none" | "empty" | "list" | "malformed"; items?: unknown[] } {
  const hits: number[] = [];
  for (let i = 0; i < fmLines.length; i++) {
    if (/^(?:code_refs|"code_refs"|'code_refs')\s*:/.test(fmLines[i])) hits.push(i);
  }
  if (hits.length === 0) return { kind: "none" };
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
    if (/^(?:code_refs|"code_refs"|'code_refs')\s*:/.test(line)) continue;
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

function checkRecordStaleness(root: string, text: string, dirtyFiles: Set<string>): { stale: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const fm = parseFrontmatter(text);

  if (fm.__malformedCodeRefs) {
    reasons.push("malformed code_refs frontmatter");
  }

  if (Array.isArray(fm.code_refs)) {
    for (const ref of fm.code_refs) {
      if (!ref || typeof ref !== "object" || typeof (ref as Record<string, unknown>).path !== "string" || !((ref as Record<string, unknown>).path as string).trim()) {
        reasons.push("invalid code_ref entry");
        continue;
      }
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
  return { stale: reasons.length > 0, reasons };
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
  const rawCatalog = JSON.parse(readFileSync(catalogPath, "utf8")) as {
    projectId?: string;
    codeFiles?: string[];
    records?: { path: string; topics?: string[] }[];
    evidenceFiles?: string[];
  };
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
        } else if (ent.name.endsWith(".md")) {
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
  return candidates;
}

export function checkRepoDrift(root: string) {
  const realRoot = realpathSync(root);
  const dirty = gitDirtyFiles(realRoot);
  const candidates = collectRecordCandidates(realRoot);
  const stale: { record: string; reasons: string[] }[] = [];
  let checked = 0;
  for (const rel of candidates) {
    try {
      const abs = safeLocalFile(realRoot, rel);
      const text = readFileSync(abs, "utf8");
      const fm = parseFrontmatter(text);
      if (Array.isArray(fm.code_refs) || Array.isArray(fm.evidence) || fm.__malformedCodeRefs) checked++;
      const d = checkRecordStaleness(realRoot, text, dirty);
      if (d.stale) stale.push({ record: rel, reasons: d.reasons });
    } catch (err) {
      checked++;
      stale.push({ record: rel, reasons: [err instanceof Error ? err.message : String(err)] });
    }
  }
  return { schema: "record-drift/v1", valid: stale.length === 0, checked, stale };
}

export async function buildProjectContext(
  root: string,
  query: string,
  budgetTokens = 4000,
  sessionSeen?: SessionSeen,
  dedup = false,
) {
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
  for (const role of ["scope", "architecture", "roadmap", "decisions", "worklog"]) {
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

  // 2. O(k) Inverted-index symbol lookup across ALL cataloged files (no 64-file cap!)
  const codeFiles = catalog.codeFiles ?? [];
  const symbolCandidates: { file: string; entry: SymbolEntry; score: number; rankScore: number; abs: string; exactBonus: number }[] = [];
  const runCodeSearch = task === "behavior" || task === "maintenance" || qTokens.size >= 2;
  const verifiedCatalog = getVerifiedCodeFiles(preparedCatalog);
  const resolvedFiles = runCodeSearch ? verifiedCatalog.files : [];
  const skippedByPath = new Map<string, string>(verifiedCatalog.skipped.map(s => [s.path, s.reason]));

  if (runCodeSearch) {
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
  const maxDocChars = Math.min(12000, Math.floor(maxTotalBudgetChars * 0.75));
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
  const maxTotalChars = Math.min(9000, Math.max(100, budgetTokens * 3));
  let usedLines = 0;
  let usedChars = 0;
  let usedOutlineChars = 0;
  const maxOutlines = 2;
  const maxOutlineChars = 3500;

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
    if (codeBlocks.length >= maxSymbols || usedLines + count > maxTotalLines || usedChars + slice.length > maxTotalChars) {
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
        if (usedOutlineChars + estChars <= maxOutlineChars || outlines.length === 0) {
          outlines.push(entry);
          usedOutlineChars += estChars;
        }
      }
      return;
    }
    usedLines += count;
    usedChars += slice.length;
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
      if (usedLines + count > maxTotalLines || usedChars + slice.length > maxTotalChars) {
        omitted.push(`${opt.rel}#${opt.sym.symbol}:complete_body_exceeds_budget`);
        neededCallees.delete(opt.sym.symbol);
        continue;
      }
      usedLines += count;
      usedChars += slice.length;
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
    const key = `${b.path}#${b.symbol}`;
    const hash = sha256(b.text);
    const seen = dedup && sessionSeen?.code.get(key) === hash;
    if (sessionSeen) sessionSeen.code.set(key, hash);
    if (seen) {
      return {
        ref: b.ref,
        path: b.path,
        symbol: b.symbol,
        kind: b.kind,
        start: b.start,
        end: b.end,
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
