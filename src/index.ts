#!/usr/bin/env node
/**
 * focus-mcp — token-saving MCP server for Claude Code.
 *
 * Instead of letting Claude Code grep/read half the repo to find "that one card",
 * these 4 tools return only the exact component + the imports it really uses.
 *
 *   find_target    -> which file/symbol/lines match "PricingCard" / "Get Started" / ".card-title"
 *   get_component  -> only that component's code (+ used imports, resolved paths)
 *   get_lines      -> a small, capped slice of a file (max 200 lines)
 *   who_imports    -> who uses this file (blast radius before editing shared UI)
 *
 * Root folder = FOCUS_ROOT env var, else the process cwd (Claude Code starts the
 * server in your project folder).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";

// ───────────────────────── config ─────────────────────────
const ROOT = path.resolve(process.env.FOCUS_ROOT ?? process.cwd());
const MAX_SLICE = 200; // max lines get_lines returns
const MAX_COMPONENT = 400; // max lines get_component returns
const MAX_FILE_BYTES = 300_000; // skip huge/generated files
const CODE_EXT = new Set([".tsx", ".jsx", ".ts", ".js", ".mjs"]);
const SCAN_EXT = new Set([
  ".tsx", ".jsx", ".ts", ".js", ".mjs", ".vue", ".svelte", ".astro",
  ".css", ".scss", ".html",
]);
const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vercel",
  ".cache", "dist", "build", "out", "coverage", "storybook-static", "public",
  ...(process.env.FOCUS_IGNORE ?? "").split(",").map((s) => s.trim()).filter(Boolean),
]);
// never expose secrets through this server
const BLOCKED = /(^|\/)(\.env[^/]*|[^/]*\.pem|[^/]*\.key|id_rsa[^/]*|[^/]*secret[^/]*|[^/]*credential[^/]*)$/i;

// ───────────────────────── file helpers ─────────────────────────
let fileCache: { t: number; files: string[]; set: Set<string> } | null = null;

function listFiles(): { files: string[]; set: Set<string> } {
  if (fileCache && Date.now() - fileCache.t < 5000) return fileCache;
  const files: string[] = [];
  const stack: string[] = [ROOT];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith(".") || IGNORE_DIRS.has(e.name)) continue;
        stack.push(full);
      } else if (e.isFile() && SCAN_EXT.has(path.extname(e.name))) {
        const rel = path.relative(ROOT, full).split(path.sep).join("/");
        if (BLOCKED.test(rel)) continue;
        try {
          if (fs.statSync(full).size > MAX_FILE_BYTES) continue;
        } catch {
          continue;
        }
        files.push(rel);
      }
    }
  }
  files.sort();
  fileCache = { t: Date.now(), files, set: new Set(files) };
  return fileCache;
}

/** Resolve a user-supplied path safely inside ROOT. Returns the relative posix path. */
function safeRel(input: string): string {
  const abs = path.resolve(ROOT, input);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) {
    throw new Error("Path is outside the project root.");
  }
  const rel = path.relative(ROOT, abs).split(path.sep).join("/");
  if (BLOCKED.test(rel)) throw new Error("This file is blocked (secrets).");
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`File not found: ${rel}. Use find_target first to get the exact path.`);
  }
  return rel;
}

function readLines(rel: string): string[] {
  return fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/);
}

// ───────────────────────── code analysis ─────────────────────────
const DECL =
  /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function|[A-Za-z_$][\w$]*\s*=>|React\.(?:memo|forwardRef)|memo|forwardRef))/;

type Sym = { name: string; line: number }; // line = 0-based

function topLevelSymbols(lines: string[]): Sym[] {
  const out: Sym[] = [];
  lines.forEach((l, i) => {
    const m = DECL.exec(l);
    if (m) out.push({ name: m[1] ?? m[2] ?? m[3], line: i });
  });
  return out;
}

function clean(line: string): string {
  return line
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '""')
    .replace(/\/\*.*?\*\//g, "")
    .replace(/\/\/.*$/, "");
}

/** Find the last line of the declaration that starts at `start` (bracket-depth scan). */
function blockEnd(lines: string[], start: number, cap = MAX_COMPONENT) {
  let depth = 0;
  let seen = false;
  for (let i = start; i < lines.length && i < start + cap; i++) {
    const s = clean(lines[i]);
    for (const ch of s) {
      if (ch === "{" || ch === "(" || ch === "[") { depth++; seen = true; }
      else if (ch === "}" || ch === ")" || ch === "]") depth--;
    }
    if (depth <= 0 && (seen || /;\s*$/.test(s))) return { end: i, truncated: false };
  }
  return { end: Math.min(lines.length - 1, start + cap - 1), truncated: true };
}

type Imp = { line: number; text: string; names: string[]; spec: string };

function parseImports(lines: string[]): Imp[] {
  const src = lines.join("\n");
  const out: Imp[] = [];
  const re = /import\s+(?:type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    out.push({
      line: src.slice(0, m.index).split("\n").length, // 1-based
      text: m[0].replace(/\s+/g, " "),
      names: importNames(m[1]),
      spec: m[2],
    });
  }
  const side = /import\s+['"]([^'"]+\.(?:css|scss))['"]/g;
  while ((m = side.exec(src))) {
    out.push({
      line: src.slice(0, m.index).split("\n").length,
      text: m[0],
      names: [],
      spec: m[1],
    });
  }
  return out;
}

function importNames(clause: string): string[] {
  const names: string[] = [];
  const braces = clause.match(/\{([\s\S]*)\}/);
  let rest = clause;
  if (braces) {
    rest = clause.replace(braces[0], "");
    for (const part of braces[1].split(",")) {
      const p = part.trim().replace(/^type\s+/, "");
      if (!p) continue;
      const as = p.split(/\s+as\s+/);
      names.push((as[1] ?? as[0]).trim());
    }
  }
  rest = rest.replace(/,/g, " ").trim();
  if (rest) {
    const ns = rest.match(/\*\s+as\s+([\w$]+)/);
    if (ns) names.push(ns[1]);
    else if (/^[\w$]+$/.test(rest)) names.push(rest);
  }
  return names;
}

function resolveSpec(fromRel: string, spec: string): string | null {
  let bases: string[];
  if (spec.startsWith(".")) bases = [path.posix.join(path.posix.dirname(fromRel), spec)];
  else if (spec.startsWith("@/") || spec.startsWith("~/")) bases = [spec.slice(2), "src/" + spec.slice(2)];
  else return null; // external package
  const { set } = listFiles();
  const suffixes = ["", ".tsx", ".ts", ".jsx", ".js", ".mjs", ".vue", ".svelte", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];
  for (const b of bases) for (const s of suffixes) if (set.has(b + s)) return b + s;
  return null;
}

// ───────────────────────── formatting ─────────────────────────
const num = (lines: string[], from: number, to: number) =>
  lines
    .slice(from, to + 1)
    .map((l, i) => `${String(from + i + 1).padStart(4)}| ${l}`)
    .join("\n");

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const fail = (e: unknown) => ({
  content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true,
});
const short = (s: string, n = 120) => (s.trim().length > n ? s.trim().slice(0, n) + "…" : s.trim());

// ───────────────────────── server ─────────────────────────
const server = new McpServer(
  { name: "focus-mcp", version: "1.0.0" },
  {
    instructions:
      "Focus MCP saves tokens. For ANY request to change one UI element/card/section/function: " +
      "(1) call find_target with the name or visible text, " +
      "(2) call get_component(file, symbol) to read ONLY that component, " +
      "(3) edit only those lines, " +
      "(4) call who_imports first if the component looks shared. " +
      "Do NOT grep the repo or Read whole files unless these tools fail. Use get_lines for small slices (max 200 lines).",
  },
);

// 1) find_target ───────────────────────────────────────────
server.registerTool(
  "find_target",
  {
    title: "Find the exact file/component to change",
    description:
      "Search by component name, file name, visible text, className or data-testid " +
      "(e.g. 'PricingCard', 'Get Started', '.card-title'). Returns the top matching files with symbol " +
      "line-ranges and matching lines. Call this FIRST instead of grep or reading files.",
    inputSchema: {
      query: z.string().min(2).describe("Component name, visible text, className or file name"),
      limit: z.number().int().min(1).max(10).default(5).describe("Max results"),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query, limit }) => {
    try {
      const nq = query.toLowerCase().replace(/[^a-z0-9]/g, "");
      const toks = query
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length > 1);
      const phrase = query.toLowerCase();
      const results: { rel: string; score: number; total: number; syms: string[]; hits: string[] }[] = [];

      for (const rel of listFiles().files) {
        let score = 0;
        const lowerPath = rel.toLowerCase();
        const base = path.posix.basename(rel, path.posix.extname(rel)).toLowerCase().replace(/[^a-z0-9]/g, "");
        if (nq.length >= 2) {
          if (base === nq) score += 12;
          else if (nq.length >= 3 && base.includes(nq)) score += 8;
        }
        let tokHits = 0;
        for (const t of toks) if (lowerPath.includes(t)) { score += 2; tokHits++; }
        if (toks.length > 1 && tokHits === toks.length) score += 4;

        const lines = readLines(rel);
        const syms: string[] = [];
        if (CODE_EXT.has(path.extname(rel))) {
          const all = topLevelSymbols(lines);
          for (const s of all) {
            const ns = s.name.toLowerCase();
            const ln = s.name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
            let add = 0;
            if (ns === nq) add = 12;
            else if (nq.length >= 3 && ns.includes(nq)) add = 8;
            else if (toks.length && toks.every((t) => ln.includes(t))) add = 5;
            if (add) {
              score += add;
              const { end } = blockEnd(lines, s.line);
              syms.push(`${s.name} L${s.line + 1}-${end + 1}`);
            }
          }
        }

        const hits: string[] = [];
        if (phrase.length >= 3) {
          for (let i = 0; i < lines.length && hits.length < 3; i++) {
            if (lines[i].toLowerCase().includes(phrase)) {
              hits.push(`L${i + 1} ${short(lines[i])}`);
              score += 3;
            }
          }
        }
        if (!hits.length && toks.length > 1) {
          for (let i = 0; i < lines.length && hits.length < 2; i++) {
            const lw = lines[i].toLowerCase();
            if (toks.every((t) => lw.includes(t))) { hits.push(`L${i + 1} ${short(lines[i])}`); score += 1; }
          }
        }
        if (score > 0) results.push({ rel, score, total: lines.length, syms, hits });
      }

      results.sort((a, b) => b.score - a.score);
      const top = results.slice(0, limit);
      if (!top.length) {
        return ok(`No match for "${query}". Try the visible text, a className, or a shorter name.`);
      }
      const body = top
        .map((r, i) => {
          const parts = [`${i + 1}. ${r.rel}  (score ${r.score}, ${r.total} lines)`];
          if (r.syms.length) parts.push(`   symbols: ${r.syms.join(", ")}`);
          for (const h of r.hits) parts.push(`   ${h}`);
          return parts.join("\n");
        })
        .join("\n");
      return ok(
        `${body}\n\nNext: get_component(file, symbol) for the code, or get_lines(file, start, end) for a slice.`,
      );
    } catch (e) {
      return fail(e);
    }
  },
);

// 2) get_component ─────────────────────────────────────────
server.registerTool(
  "get_component",
  {
    title: "Read ONLY one component/function",
    description:
      "Returns just one top-level component/function/class from a file (numbered lines) plus the imports it " +
      "actually uses, with resolved local paths. Omit `symbol` to get a compact outline of the file instead. " +
      "Use this instead of reading the whole file.",
    inputSchema: {
      file: z.string().describe("Relative file path from find_target"),
      symbol: z.string().optional().describe("Component/function name. Omit for an outline."),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ file, symbol }) => {
    try {
      const rel = safeRel(file);
      const lines = readLines(rel);
      if (!CODE_EXT.has(path.extname(rel))) {
        return ok(`${rel} has ${lines.length} lines and is not a JS/TS file. Use get_lines(file, start, end) with line numbers from find_target.`);
      }
      const syms = topLevelSymbols(lines);

      if (!symbol) {
        const outline = syms
          .slice(0, 40)
          .map((s) => `  ${s.name}  L${s.line + 1}-${blockEnd(lines, s.line).end + 1}`)
          .join("\n");
        return ok(`${rel} (${lines.length} lines) outline:\n${outline || "  (no top-level symbols found)"}`);
      }

      const sym =
        syms.find((s) => s.name === symbol) ??
        syms.find((s) => s.name.toLowerCase() === symbol.toLowerCase());
      if (!sym) {
        return ok(
          `Symbol "${symbol}" not found in ${rel}. Available: ${syms.map((s) => s.name).join(", ") || "(none)"}`,
        );
      }
      const { end, truncated } = blockEnd(lines, sym.line);
      const code = num(lines, sym.line, end);
      const body = lines.slice(sym.line, end + 1).join("\n");

      const used = parseImports(lines).filter(
        (imp) =>
          imp.names.length === 0 ||
          imp.names.some((n) => new RegExp(`(?<![\\w$])${n.replace(/\$/g, "\\$")}(?![\\w$])`).test(body)),
      );
      // side-effect css imports are always relevant; named ones only if used
      const impText = used
        .map((imp) => {
          const r = resolveSpec(rel, imp.spec);
          return `  L${imp.line} ${imp.text}${r ? `  -> ${r}` : imp.spec.startsWith(".") || imp.spec.startsWith("@/") ? "  -> (unresolved)" : ""}`;
        })
        .join("\n");

      return ok(
        `${rel}  ${sym.name}  L${sym.line + 1}-${end + 1}${truncated ? "  (TRUNCATED at " + MAX_COMPONENT + " lines)" : ""}\n` +
          `${code}\n\nImports used by this component:\n${impText || "  (none)"}\n\n` +
          `Edit only these lines. Use get_component on a "->" path only if you must change that file too.`,
      );
    } catch (e) {
      return fail(e);
    }
  },
);

// 3) get_lines ─────────────────────────────────────────────
server.registerTool(
  "get_lines",
  {
    title: "Read a small slice of a file",
    description: `Returns lines start..end of a file (numbered). Hard cap ${MAX_SLICE} lines per call. Use for CSS, HTML, config, or context around a line.`,
    inputSchema: {
      file: z.string().describe("Relative file path"),
      start: z.number().int().min(1).describe("First line (1-based)"),
      end: z.number().int().min(1).describe("Last line (1-based)"),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ file, start, end }) => {
    try {
      const rel = safeRel(file);
      const lines = readLines(rel);
      const s = Math.max(1, Math.min(start, lines.length));
      let e = Math.min(Math.max(end, s), lines.length);
      let note = "";
      if (e - s + 1 > MAX_SLICE) {
        e = s + MAX_SLICE - 1;
        note = `\n(capped at ${MAX_SLICE} lines; call again with start=${e + 1} for more)`;
      }
      return ok(`${rel}  L${s}-${e} of ${lines.length}\n${num(lines, s - 1, e - 1)}${note}`);
    } catch (e) {
      return fail(e);
    }
  },
);

// 4) who_imports ───────────────────────────────────────────
server.registerTool(
  "who_imports",
  {
    title: "Who uses this file? (blast radius)",
    description:
      "Lists files that import the given file. Call before editing a shared component so you know what else changes.",
    inputSchema: { file: z.string().describe("Relative file path") },
    annotations: { readOnlyHint: true },
  },
  async ({ file }) => {
    try {
      const target = safeRel(file);
      const baseName = path.posix.basename(target, path.posix.extname(target));
      const needle = baseName === "index" ? path.posix.basename(path.posix.dirname(target)) : baseName;
      const found: string[] = [];
      for (const rel of listFiles().files) {
        if (rel === target || !CODE_EXT.has(path.extname(rel))) continue;
        const lines = readLines(rel);
        if (!lines.some((l) => l.includes(needle))) continue; // cheap prefilter
        for (const imp of parseImports(lines)) {
          if (resolveSpec(rel, imp.spec) === target) {
            found.push(`  ${rel}  L${imp.line}`);
            break;
          }
        }
        if (found.length >= 30) break;
      }
      return ok(
        found.length
          ? `${target} is imported by ${found.length} file(s):\n${found.join("\n")}${found.length >= 30 ? "\n  …(list capped at 30)" : ""}`
          : `${target} is not imported by any scanned file (safe to change locally, or it is a route/page).`,
      );
    } catch (e) {
      return fail(e);
    }
  },
);

// ───────────────────────── start ─────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[focus-mcp] ready. root=${ROOT}`); // stderr only — stdout is the protocol
