/**
 * Generic "breadth" extractor tier — one language-agnostic extractor over any
 * tree-sitter grammar + its `tags.scm` (the standard tree-sitter tags convention). This is how
 * graft covers the long tail of languages for ~one registry row each, instead of
 * a hand-written extractor per language (the depth tier in extract.ts).
 *
 * Grammars are WASM (`tree-sitter-wasm` bundle) loaded via `web-tree-sitter`, so
 * a new language needs no native node-gyp build. Loading is async (WASM init), so
 * callers MUST `await warmGenericGrammars([...])` once before the synchronous
 * `extractGeneric()` is used in a build/check loop. If a grammar isn't warmed,
 * `extractGeneric` degrades to a file node only (never throws).
 *
 * What it emits (signature-only): a file node + one node per `@definition.<kind>`
 * capture, and bare-name `calls` raw edges from `@reference.call` attributed to
 * the innermost enclosing definition. resolve.ts then resolves those calls by
 * name for free (same-file → extracted, unique-global → inferred). Member-call
 * receiver typing (recvType) is NOT produced here — that needs a per-language
 * binding pass; the opt-in LSP tier fills that gap for popular languages.
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { contentHash } from "../util/id.js";
import type { Kind, NodeV1 } from "./types.js";
import type { ExtractResult, Language, RawEdge } from "./extract.js";
import { webTreeSitter } from "./wasm-runtime.js";
import { csharpClasses } from "./csharp.js";
import type { Node as WasmNode } from "web-tree-sitter";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
// queries/ ships beside the compiled JS (copied by the build); fall back to src.
const QUERY_DIRS = [join(HERE, "queries"), join(HERE, "..", "..", "src", "graph", "queries")];

/** A breadth-tier language: graft name, file extensions, and the wasm basename
 * in tree-sitter-wasm/<wasm>/tree-sitter-<wasm>.wasm. One row per language. */
export interface GenericLang {
  name: string;
  exts: string[];
  wasm: string;
  /** Bundle dirs whose `tags.scm` to use, concatenated, when there is no vendored
   * queries/<name>.scm. Only the depth-tier stand-ins below set it. */
  bundledTags?: string[];
}

/** The breadth registry. Add a row + a queries/<name>.scm to support a language.
 * Extensions here must NOT collide with the depth tier's EXTENSIONS (extract.ts). */
export const GENERIC_LANGS: readonly GenericLang[] = [
  { name: "rust", exts: [".rs"], wasm: "rust" },
  { name: "java", exts: [".java"], wasm: "java" },
  { name: "c", exts: [".c", ".h"], wasm: "c" },
  { name: "cpp", exts: [".cpp", ".cc", ".cxx", ".hpp", ".hh"], wasm: "cpp" },
  { name: "ruby", exts: [".rb"], wasm: "ruby" },
  { name: "c_sharp", exts: [".cs"], wasm: "c_sharp" },
  // These ship a tags.scm (calls + symbols); ocaml/zig have none and use the
  // node-kind walker fallback (symbols only) — still one row, zero query.
  { name: "scala", exts: [".scala", ".sc"], wasm: "scala" },
  { name: "elixir", exts: [".ex", ".exs"], wasm: "elixir" },
  { name: "solidity", exts: [".sol"], wasm: "solidity" },
  { name: "ocaml", exts: [".ml", ".mli"], wasm: "ocaml" },
  { name: "zig", exts: [".zig"], wasm: "zig" },
  { name: "dart", exts: [".dart"], wasm: "dart" }, // surfaced by PR #38 (@muneebshere)
  { name: "clojure", exts: [".clj", ".cljs", ".cljc", ".bb"], wasm: "clojure" },
  { name: "nix", exts: [".nix"], wasm: "nix" },
  { name: "lua", exts: [".lua"], wasm: "lua" },
  { name: "gleam", exts: [".gleam"], wasm: "gleam" },
  { name: "powershell", exts: [".ps1", ".psm1"], wasm: "powershell" },
  { name: "julia", exts: [".jl"], wasm: "julia" },
  { name: "glsl", exts: [".glsl"], wasm: "glsl" },
  { name: "bash", exts: [".sh", ".bash"], wasm: "bash" },
  { name: "perl", exts: [".pl", ".pm"], wasm: "perl" },
  { name: "objc", exts: [".m", ".mm"], wasm: "objc" },
  { name: "gdscript", exts: [".gd"], wasm: "gdscript" },
  { name: "rescript", exts: [".res", ".resi"], wasm: "rescript" },
  { name: "groovy", exts: [".groovy", ".gradle"], wasm: "groovy" },
  { name: "elm", exts: [".elm"], wasm: "elm" },
  { name: "haskell", exts: [".hs"], wasm: "haskell" },
  // Free-form Fortran only: fixed-form `.f`/`.for` files read badly in this grammar.
  { name: "fortran", exts: [".f90", ".f95", ".f03", ".f08"], wasm: "fortran" },
];

/**
 * Stand-ins for the depth tier, used only for a language whose own grammar did not
 * load (depth-parser.ts), as after a broken install. They claim no extension, so
 * `genericLangOf` never returns them; the build picks one by asking
 * {@link fallbackLangOf}. Output is the
 * breadth tier's: symbols and bare-name calls, no receiver types or bindings.
 * Kotlin, Swift and PHP use their vendored queries/<name>.scm; the rest use the
 * bundle's own tags.scm (typescript's builds on javascript's, as upstream does).
 */
const FALLBACK_LANGS: Record<Exclude<Language, "java">, GenericLang> = {
  typescript: { name: "typescript", exts: [], wasm: "typescript", bundledTags: ["javascript", "typescript"] },
  tsx: { name: "tsx", exts: [], wasm: "tsx", bundledTags: ["javascript", "tsx"] },
  python: { name: "python", exts: [], wasm: "python", bundledTags: ["python"] },
  go: { name: "go", exts: [], wasm: "go", bundledTags: ["go"] },
  r: { name: "r", exts: [], wasm: "r", bundledTags: ["r"] },
  kotlin: { name: "kotlin", exts: [], wasm: "kotlin" },
  swift: { name: "swift", exts: [], wasm: "swift" },
  php: { name: "php", exts: [], wasm: "php" },
};

/** The breadth-tier grammar that stands in for a depth-tier language whose native
 * grammar can't load. Java already has a breadth row, so it is its own stand-in. */
export function fallbackLangOf(lang: Language): GenericLang {
  return lang === "java" ? GENERIC_LANGS.find((l) => l.name === "java")! : FALLBACK_LANGS[lang];
}

function rowNamed(name: string): GenericLang | undefined {
  return GENERIC_LANGS.find((l) => l.name === name) ?? Object.values(FALLBACK_LANGS).find((l) => l.name === name);
}

const byExt = new Map<string, GenericLang>();
for (const l of GENERIC_LANGS) for (const e of l.exts) byExt.set(e, l);

/** The generic language for a path, or null if no breadth grammar claims it. */
export function genericLangOf(path: string): GenericLang | null {
  const lower = path.toLowerCase();
  for (const [ext, l] of byExt) if (lower.endsWith(ext)) return l;
  return null;
}

/** Every file extension a breadth-tier (generic tree-sitter) grammar claims. */
export function genericExtensions(): string[] {
  return GENERIC_LANGS.flatMap((l) => l.exts);
}

// tags.scm @definition.<X>  →  graft Kind (types.ts). Unmapped → "function".
const KIND: Record<string, Kind> = {
  function: "function", method: "method", class: "class", interface: "interface",
  type: "type", struct: "struct", enum: "enum", module: "module",
  constant: "constant", variable: "variable", field: "variable",
  object: "class", property: "variable", // Scala object; Swift/Scala property
};

// Loaded grammars + compiled tags queries, keyed by graft lang name. Populated by
// warmGenericGrammars; read synchronously by extractGeneric.
export interface Loaded { language: unknown; query: unknown | null }
const loaded = new Map<string, Loaded>();
let tsMod: typeof import("web-tree-sitter") | null = null;

/** A file of the tree-sitter-wasm bundle: from dist/vendor/grammars/bundle/ in a build,
 * else (run from src/) from the package, whose `exports` maps the bare "<lang>/…" subpath
 * to the actual "out/<lang>/…" file. */
function bundledFile(rel: string): string {
  const vendored = join(HERE, "..", "vendor", "grammars", "bundle", rel);
  return existsSync(vendored) ? vendored : require.resolve(`tree-sitter-wasm/${rel}`);
}

/** Test seam: grammars to treat as deleted. */
let hiddenGrammars: ReadonlySet<string> = new Set();
export function hideGenericGrammarsForTest(wasm: Iterable<string>): void {
  hiddenGrammars = new Set(wasm);
}

function requireWasm(wasm: string): Buffer | null {
  if (hiddenGrammars.has(wasm)) return null;
  try {
    const p = bundledFile(`${wasm}/tree-sitter-${wasm}.wasm`);
    return readFileSync(p);
  } catch {
    return null;
  }
}

// Sanitize editor-specific query predicates the tree-sitter Query compiler rejects.
function sanitizeQuery(raw: string): string {
  return raw.replace(/\(#(?:strip!|set!|set-adjacent!|select-adjacent!|make-range!|offset!|gsub!)[^()]*\)/g, "");
}

function loadQuery(row: GenericLang): string | null {
  for (const dir of QUERY_DIRS) {
    try {
      return sanitizeQuery(readFileSync(join(dir, `${row.name}.scm`), "utf8"));
    } catch {
      /* try next dir */
    }
  }
  if (!row.bundledTags) return null;
  const parts: string[] = [];
  for (const dir of row.bundledTags) {
    try {
      parts.push(readFileSync(bundledFile(`${dir}/tags.scm`), "utf8"));
    } catch {
      /* no tags.scm for this one */
    }
  }
  return parts.length > 0 ? sanitizeQuery(parts.join("\n")) : null;
}

/** Warm the WASM grammars for the given graft lang names. Idempotent; must be
 * awaited once before extractGeneric is used in a sync loop. Unknown/unavailable
 * grammars are silently skipped (their files then extract as file-only). */
export async function warmGenericGrammars(langNames: Iterable<string>): Promise<void> {
  const want = new Set(langNames);
  const need = [...want].filter((n) => !loaded.has(n) && rowNamed(n) !== undefined);
  if (need.length === 0) return;
  tsMod = await webTreeSitter();
  const { Language, Query } = tsMod;
  for (const name of need) {
    const row = rowNamed(name)!;
    const bytes = requireWasm(row.wasm);
    if (!bytes) continue;
    try {
      const language = await Language.load(bytes);
      const scm = loadQuery(row);
      let query: unknown | null = null;
      if (scm) {
        try { query = new Query(language, scm); } catch { query = null; }
      }
      loaded.set(name, { language, query });
    } catch {
      /* grammar failed to instantiate — skip; files extract as file-only */
    }
  }
}

/** True if a grammar has been warmed for this lang (else extractGeneric is file-only). */
export function isWarm(langName: string): boolean {
  return loaded.has(langName);
}

/** Test seam: swap in (or, with null, remove) a grammar entry, returning the
 * previous one so the caller can restore it. The parse-failure path in
 * extractGeneric needs a grammar that throws deterministically; the real crash
 * that motivated it (tree-sitter-wasm PHP on heredocs, #139) is heap-state
 * dependent, so tests inject a fake here instead of depending on it. */
export function swapGrammarForTest(name: string, entry: Loaded | null): Loaded | null {
  const prev = loaded.get(name) ?? null;
  if (entry) loaded.set(name, entry);
  else loaded.delete(name);
  return prev;
}

/** Load one grammar from the tree-sitter-wasms bundle, initialising
 * web-tree-sitter on first call. Null when the wasm is missing or won't
 * instantiate — never throws, so a caller degrades instead of failing the build.
 *
 * Shared with the container tier (container.ts), which needs a grammar to find
 * where an embedded language starts but none of the tags.scm machinery above.
 * The runtime itself is shared with every WASM tier (wasm-runtime.ts). */
export async function loadWasmLanguage(wasm: string): Promise<unknown | null> {
  tsMod = await webTreeSitter();
  const bytes = requireWasm(wasm);
  if (!bytes) return null;
  try {
    return await tsMod.Language.load(bytes);
  } catch {
    return null;
  }
}

const PARSE_CHUNK = 16384; // <32KB slices — same tree-sitter limit workaround as extract.ts

/** Parse with an already-loaded grammar. Returns the root node, or null if the
 * grammar was never warmed or the parse blew up. Companion to
 * `loadWasmLanguage` for callers outside this module. */
export function parseWasm(language: unknown, source: string): TsNode | null {
  if (!tsMod) return null;
  try {
    const parser = new tsMod.Parser();
    parser.setLanguage(language as never);
    const tree = parser.parse((i: number) => source.slice(i, i + PARSE_CHUNK));
    return (tree?.rootNode as TsNode) ?? null;
  } catch {
    return null;
  }
}

function fileNode(rel: string, source: string): NodeV1 {
  return {
    id: rel, name: rel.split("/").pop() ?? rel, kind: "file", path: rel,
    span: `L1-L${Math.max(1, source.split("\n").length)}`, signature: null,
    exported: true, origin: "generic", body_hash: contentHash(source),
    chars: Buffer.byteLength(source), summary_state: "pending", summary: null, crux: null,
  };
}

interface Def { id: string; startIndex: number; endIndex: number; owner?: string }

/** The innermost definition whose span covers the token at byte offset `at` —
 * the caller a reference found there belongs to. Shared by the tags.scm path and
 * the per-language passes below so both attribute edges the same way. */
function enclosingDef(defs: Def[], at: number): Def | undefined {
  return defs
    .filter((d) => d.startIndex <= at && at < d.endIndex)
    .sort((a, b) => (a.endIndex - a.startIndex) - (b.endIndex - b.startIndex))[0];
}

/** Extract a single generic-tier file. Synchronous; needs the grammar pre-warmed.
 * Uses the grammar's compiled tags.scm when present (symbols + call edges);
 * otherwise falls back to a node-kind tree walker (symbols only) so ANY warmed
 * grammar yields a graph even with no vendored query. */
export function extractGeneric(rel: string, source: string, langName: string): ExtractResult {
  const nodes: NodeV1[] = [fileNode(rel, source)];
  const rawEdges: RawEdge[] = [];
  const entry = loaded.get(langName);
  if (!entry || !tsMod) return { nodes, rawEdges };

  let tree;
  let macroRegions: { macro: string; start: number; end: number }[] = [];
  try {
    const parser = new tsMod.Parser();
    parser.setLanguage(entry.language as never);
    const parse = (text: string) => parser.parse((i: number) => text.slice(i, i + PARSE_CHUNK));
    const unwrapped = langName === "rust" ? rustUnwrapItemMacros(source, parse) : undefined;
    macroRegions = unwrapped?.regions ?? [];
    tree = unwrapped ? unwrapped.tree : parse(source);
  } catch (err) {
    // A grammar that throws (e.g. a WASM "memory access out of bounds" from an
    // external scanner) is not a per-file syntax problem: swallowing it here left
    // the file with only its file node and the build reporting success. Rethrow so
    // build.ts records it in `errors`, the CLI prints it, and the extract cache
    // remembers the failure instead of caching an empty result as clean.
    throw new Error(`${langName} grammar threw: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!tree) throw new Error(`${langName} grammar gave no tree`);

  const minted = new Set<string>([rel]);
  const lines = source.split("\n");
  const defs: Def[] = [];
  // One definition per source span: a grammar's tags.scm can capture the same node
  // under two @definition kinds (Swift `func` is method AND function), and the
  // walker can revisit a nested match — both would emit near-duplicate nodes.
  const spanSeen = new Set<number>();
  // Rust definitions, the inline module each sits in, and whether a `#[cfg(…)]` sits on each.
  const rustItems: { id: string; at: number; cfg: boolean; mod: string }[] = [];
  const rustMacroScopes: NonNullable<RawEdge["rustMacroScopes"]> = [];
  // Mint one definition node from a whole-definition tree node. Shared by both
  // the tags.scm path and the walker fallback so id/span/signature/body_text are
  // built identically.
  const mkDef = (name: string, kind: Kind, whole: TsNode): void => {
    if (spanSeen.has(whole.startIndex)) return;
    spanSeen.add(whole.startIndex);
    const idBase = `${rel}#${name}`;
    let id = idBase, n = 2;
    while (minted.has(id)) id = `${idBase}~${n++}`;
    minted.add(id);
    const startRow = whole.startPosition.row, endRow = whole.endPosition.row;
    const line = (lines[startRow] ?? "").trim();
    // A trailing `{` and the gap before it go, read once from the end.
    const sigLine = line.endsWith("{") ? line.slice(0, -1).trimEnd() : line;
    const owner = langName === "rust" ? rustOwnerOf(whole) : undefined;
    const returns = langName === "rust" ? whole.childForFieldName?.("return_type")?.text : undefined;
    nodes.push({
      id, name, kind, path: rel,
      span: `L${startRow + 1}-L${endRow + 1}`,
      signature: sigLine || null, exported: true, origin: "generic",
      ...(owner ? { owner } : {}),
      ...(returns ? { returns } : {}),
      body_hash: contentHash(source.slice(whole.startIndex, whole.endIndex)),
      body_text: source.slice(whole.startIndex, whole.endIndex).replace(/\s+/g, " ").slice(0, 5000),
      summary_state: "pending", summary: null, crux: null,
    });
    defs.push({ id, startIndex: whole.startIndex, endIndex: whole.endIndex, ...(owner ? { owner } : {}) });
    if (langName === "rust") {
      rustItems.push({ id, at: whole.startIndex, cfg: rustCfgGated(whole), mod: rustInlineModule(whole) });
      const scope = whole.type === "macro_definition" ? rustMacroScope(whole, rel) : undefined;
      if (scope) rustMacroScopes.push([id, scope]);
    }
  };

  if (entry.query) {
    tagsExtract(entry.query, tree.rootNode as TsNode, rel, mkDef, defs, rawEdges, langName);
  } else {
    walkExtract(tree.rootNode as TsNode, mkDef); // no tags.scm → symbols only
  }
  // The preprocessor is invisible to tags.scm, but in C/C++ a local `#include "x.h"`
  // IS the dependency graph — capture it as a file→file import. Likewise a Rust
  // `use crate::…` is an in-crate module dependency.
  if (langName === "c" || langName === "cpp") extractIncludes(tree.rootNode as TsNode, rel, rawEdges);
  else if (langName === "rust") {
    extractUses(tree.rootNode as TsNode, rel, rawEdges);
    extractRustMacroCalls(tree.rootNode as TsNode, rel, defs, rawEdges);
    extractRustAliases(tree.rootNode as TsNode, rel, rawEdges);
    extractRustPubUses(tree.rootNode as TsNode, rel, rawEdges, macroRegions);
    extractRustModUses(tree.rootNode as TsNode, rel, rawEdges);
    extractRustMacroDefs(tree.rootNode as TsNode, rel, rawEdges);
    extractRustFields(tree.rootNode as TsNode, rel, rawEdges);
    const cfgItems = rustItems
      .filter((d) => d.cfg || macroRegions.some((r) => r.start <= d.at && d.at < r.end))
      .map((d): [string, string] => [d.id, d.mod]);
    if (cfgItems.length) rawEdges.push({ source: rel, relation: "imports", file: rel, rustCfgItems: cfgItems });
    if (rustMacroScopes.length) rawEdges.push({ source: rel, relation: "imports", file: rel, rustMacroScopes });
    for (const { macro, start, end } of macroRegions) {
      const ids = defs.filter((d) => start <= d.startIndex && d.startIndex < end).map((d) => d.id);
      if (ids.length) rawEdges.push({ source: rel, relation: "imports", file: rel, rustMacroItems: { macro, ids } });
    }
  }
  else if (langName === "php") extractPhpUses(tree.rootNode as TsNode, rel, rawEdges);
  else if (langName === "gleam") extractGleamModules(tree.rootNode as TsNode, rel, defs, rawEdges);
  else if (langName === "elixir") extractElixir(tree.rootNode as TsNode, rel, nodes, defs, rawEdges);
  return { nodes, rawEdges };
}

/** Rust source with each item macro whose body is plain items unwrapped, so the grammar parses
 * those items. tokio defines `spawn` inside `cfg_rt! { … }` and re-exports it there, and
 * a macro body is a token tree that holds no definition, `use` or call of its own. The
 * header (`cfg_rt! {`) and closing brace become spaces, so every offset is unchanged. A body
 * that does not parse alone as items, such as `cfg_if!`'s or `lazy_static!`'s, stays a macro.
 * Nested item macros unwrap on the next pass. `regions` gives each unwrapped body and its
 * macro's name, as resolve.ts trusts the items only while the macro, where the repo defines it,
 * emits what it captures. `tree` is the parse of the final text; the trees of earlier passes and
 * of each body are freed, so a file without item macros is parsed once. */
function rustUnwrapItemMacros<T extends { rootNode: unknown; delete(): void }>(source: string, parse: (text: string) => T | null): { tree: T | null; regions: { macro: string; start: number; end: number }[] } {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  const regions: { macro: string; start: number; end: number }[] = [];
  const parsesAsItems = (text: string): boolean => {
    const body = parse(text);
    const clean = (body?.rootNode as TsNode | undefined)?.hasError === false;
    body?.delete();
    return clean;
  };
  let text = source;
  for (let pass = 0; ; pass++) {
    const tree = parse(text);
    const root = tree?.rootNode as TsNode | undefined;
    if (!root || pass === 4) return { tree, regions };
    const cuts: [number, number][] = [];
    const visit = (list: TsNode): void => {
      for (let i = 0; i < (list.namedChildCount ?? 0); i++) {
        const c = list.namedChild?.(i);
        const item = c?.type === "expression_statement" ? c.namedChild?.(0) : c;
        if (item?.type === "macro_invocation") {
          const body = item.namedChild?.((item.namedChildCount ?? 1) - 1);
          if (body?.type !== "token_tree" || !body.text.startsWith("{")) continue;
          if (parsesAsItems(text.slice(body.startIndex + 1, body.endIndex - 1))) {
            cuts.push([item.startIndex, body.startIndex + 1], [body.endIndex - 1, body.endIndex]);
            const macro = item.childForFieldName?.("macro")?.text.split("::").pop();
            if (macro) regions.push({ macro, start: body.startIndex, end: body.endIndex });
          }
        } else if (c && /^(mod|impl|trait)_item$/.test(c.type)) {
          const inner = c.childForFieldName?.("body");
          if (inner) visit(inner);
        }
      }
    };
    visit(root);
    if (!cuts.length) return { tree, regions };
    tree!.delete();
    let out = "";
    let at = 0;
    for (const [start, end] of cuts) {
      out += text.slice(at, start) + blank(text.slice(start, end));
      at = end;
    }
    text = out + text.slice(at);
  }
}

/** PHP `use App\Models\User;` → a file→class-file `imports` raw edge, one per imported
 * name (a `{ … }` group expands to several). `use function`/`use const` are skipped —
 * those name a symbol, not a PSR-4 class file. resolve.ts settles the fully-qualified
 * name to the in-repo file by namespace suffix, and drops it when it can't. */
function extractPhpUses(root: TsNode, rel: string, rawEdges: RawEdge[]): void {
  const visit = (n: TsNode): void => {
    if (n.type === "namespace_use_declaration") {
      for (const fqn of phpUseNames(n)) rawEdges.push({ source: rel, relation: "imports", specifier: fqn, file: rel });
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c);
    }
  };
  visit(root);
}

/** The fully-qualified class names a PHP `use` declaration imports. Handles a plain
 * `use A\B\C;`, a comma list `use A\B, C\D;`, a group `use A\B\{C, D};`, and `as` aliases;
 * leaves out `use function`/`use const` and those entries of a mixed group (symbol imports, not class files). */
function phpUseNames(decl: TsNode): string[] {
  const type = decl.childForFieldName?.("type");
  if (type && !phpKeywordNamespace(decl, type)) return [];
  const prefix = (type?.text ?? "") + phpImportPath(decl).replace(/\\$/, "");
  const body = decl.childForFieldName?.("body") ?? decl;
  // Outside a group, the first clause's import kind applies to the whole list.
  if (body === decl) {
    for (let i = 0; i < (decl.namedChildCount ?? 0); i++) {
      const first = decl.namedChild?.(i);
      if (first?.type !== "namespace_use_clause") continue;
      const kind = first.childForFieldName?.("type");
      if (kind && !phpKeywordNamespace(first, kind)) return [];
      break;
    }
  }
  const names: string[] = [];
  for (let i = 0; i < (body.namedChildCount ?? 0); i++) {
    const clause = body.namedChild?.(i);
    if (clause?.type !== "namespace_use_clause") continue;
    const kind = clause.childForFieldName?.("type");
    if (kind && !phpKeywordNamespace(clause, kind)) continue;
    for (let j = 0; j < (clause.namedChildCount ?? 0); j++) {
      const target = clause.namedChild?.(j);
      if (target?.type !== "name" && target?.type !== "qualified_name") continue;
      const name = (kind?.text ?? "") + phpImportPath(target);
      names.push(prefix ? `${prefix}\\${name}` : name);
      break; // The alias, when present, is another direct name child.
    }
  }
  return names;
}

// The breadth grammar labels PHP 8's `function\Widget` as an import type and
// a rooted name. Only an adjoining separator makes that keyword a name segment;
// `function \Widget` and `function /* comment */ \Widget` import a function.
function phpKeywordNamespace(node: TsNode, keyword: TsNode): boolean {
  return node.text.charAt(keyword.endIndex - node.startIndex) === "\\";
}

/** Reconstruct a name from syntax tokens, leaving comments and aliases out. */
function phpImportPath(node: TsNode): string {
  if (node.type === "name") return node.text;
  let path = "";
  for (let i = 0; i < (node.childCount ?? 0); i++) {
    const child = node.child?.(i);
    if (child?.type === "\\") path += "\\";
    else if (child?.type === "name" || child?.type === "qualified_name" || child?.type === "namespace_name") path += phpImportPath(child);
  }
  return path;
}

/** The type a Rust `impl` or `trait` block's item belongs to, with its generics off. */
function rustOwnerOf(item: TsNode): string | undefined {
  const list = item.parent;
  const block = list?.type === "declaration_list" ? list.parent : null;
  if (block?.type === "trait_item") return block.childForFieldName?.("name")?.text;
  return block?.type === "impl_item" ? rustImplType(block) : undefined;
}

/** The type an `impl` block is for: `impl Tr for &'a mut T<R>` is an impl for T, the reference
 * coming off before the generics. */
function rustImplType(block: TsNode): string | undefined {
  let type = block.childForFieldName?.("type");
  while (type?.type === "reference_type") type = type.childForFieldName?.("type");
  const name = type?.childForFieldName?.("type") ?? type?.childForFieldName?.("name") ?? type;
  return name?.text.replace(/^.*::/, "");
}

/** Whether an `impl` block defines a function called `name`. */
function rustImplDefines(block: TsNode, name: string): boolean {
  const body = block.childForFieldName?.("body");
  for (let i = 0; body && i < body.namedChildCount!; i++) {
    const item = body.namedChild!(i)!;
    if (item.type === "function_item" && item.childForFieldName?.("name")?.text === name) return true;
  }
  return false;
}

/** The lines of the `impl` block a `self.name(...)` call sits in, when that block defines `name`:
 * Rust finds the method there before in another impl of the type. Not for a trait impl when an
 * inherent `impl` of the same type in the file defines `name`, as Rust takes the type's own first.
 * The last element is whether the block is a trait impl. */
function rustSelfImplLines(field: TsNode | undefined, name: string): [number, number, boolean] | undefined {
  const value = field?.parent?.childForFieldName?.("value");
  if (value?.type !== "self") return undefined;
  let block = value.parent;
  while (block && block.type !== "impl_item") block = block.parent;
  if (!block || !rustImplDefines(block, name)) return undefined;
  const type = rustImplType(block);
  const list = block.parent!;
  for (let i = 0; block.childForFieldName?.("trait") && i < list.namedChildCount!; i++) {
    const other = list.namedChild!(i)!;
    if (other.type === "impl_item" && !other.childForFieldName?.("trait") && rustImplType(other) === type && rustImplDefines(other, name)) return undefined;
  }
  return [block.startPosition.row + 1, block.endPosition.row + 1, !!block.childForFieldName?.("trait")];
}

/** Whether a method call's receiver is plainly a standard library value: a chain through
 * `.iter()` or a range, a literal, or a std constructor. Its `.map()` is not the repo's,
 * however few `map`s the repo has. A chain through rayon's `par_` adaptors is not one.
 *
 * shortcut: reads the receiver's text, so a std value held in a variable still binds a
 * repo method with that name. The upgrade is receiver types from the bindings pass. */
function rustStdReceiver(call: TsNode | undefined): boolean {
  const text = call?.parent?.childForFieldName?.("value")?.text;
  if (!text || /\bpar_|_par_/.test(text)) return false;
  return /\.(iter|iter_mut|into_iter|chars|bytes|lines|keys|values|values_mut|drain|split_whitespace)\(\)/.test(text)
    || (/^\([^()]*\)$/.test(text) && text.includes(".."))
    || /^(std::|Vec::|String::|Box::|vec!|format!|Some\(|Ok\(|Err\(|")/.test(text);
}

/** The type a Rust path's owner really is at `at`: a `use ... as` rename undone. */
function rustRealOwner(owner: string | undefined, scopes: RustUseScope[], at: number): string | undefined {
  if (!owner) return owner;
  const around = scopes.filter((s) => s.start <= at && at < s.end).sort((a, b) => b.start - a.start);
  for (const scope of around) {
    const real = scope.renames.get(owner);
    if (real) return real;
    if (scope.closed) break;
  }
  return owner;
}

/** `Self::accept(self)` inside a trait impl's own `accept`: Rust takes the type's inherent
 * method first, and only without one is it the impl calling itself. */
function rustSelfCallInOwnImpl(path: string | undefined, name: string, from: TsNode | undefined): boolean {
  if (path !== "Self") return false;
  let inFn = false;
  for (let n: TsNode | null | undefined = from; n; n = n.parent) {
    if (n.type === "function_item" && !inFn) {
      if (n.childForFieldName?.("name")?.text !== name) return false;
      inFn = true;
    }
    if (n.type === "impl_item") return inFn && !!n.childForFieldName?.("trait");
  }
  return false;
}

/** The type a Rust type expression names, past references and smart pointers: `&mut Arc<Foo>` → `Foo`. */
function rustTypeName(type: TsNode | null | undefined, owner: string | undefined): string | undefined {
  let n = type;
  for (let hops = 0; n && hops < 6; hops++) {
    if (n.type === "reference_type") n = n.childForFieldName?.("type");
    else if (n.type === "dynamic_type" || n.type === "abstract_type") n = n.childForFieldName?.("trait");
    else if (n.type === "generic_type") {
      const base = n.childForFieldName?.("type")?.text.replace(/^.*::/, "");
      if (base === "Box" || base === "Arc" || base === "Rc") n = n.childForFieldName?.("type_arguments")?.namedChild?.(0);
      else return base;
    } else {
      const name = n.text.replace(/^.*::/, "");
      if (n.type === "type_identifier" || n.type === "scoped_type_identifier") return name === "Self" ? owner : name;
      return undefined;
    }
  }
  return undefined;
}

type RustChain = NonNullable<RawEdge["rustChain"]>;

/** What an expression's value starts from and the methods called on the way, past `.await`;
 * `?`, `.unwrap()` and `.expect()` are each a step `?`. resolve.ts reads the signatures along it. Undefined past anything
 * else, so a value this cannot follow stays unknown. */
function rustValueChain(value: TsNode | null | undefined, owner: string | undefined, scopes: RustUseScope[], depth = 0): RustChain | undefined {
  if (!value || depth > 12) return undefined;
  const n = value;
  if (n.type === "try_expression") {
    const inner = rustValueChain(n.namedChild?.(0), owner, scopes, depth + 1);
    return inner && { ...inner, methods: [...inner.methods, "?"] };
  }
  if (n.type === "await_expression" || n.type === "parenthesized_expression" || n.type === "reference_expression") {
    return rustValueChain(n.childForFieldName?.("value") ?? n.namedChild?.(0), owner, scopes, depth + 1);
  }
  if (n.type === "self") return owner ? { type: owner, methods: [] } : undefined;
  if (n.type === "macro_invocation" && n.childForFieldName?.("macro")?.text === "vec") return { type: "Vec", methods: [] };
  if (n.type === "identifier") return rustLocalChain(n.text, n, owner, scopes, depth + 1);
  if (n.type === "struct_expression") {
    const type = rustTypeName(n.childForFieldName?.("name"), owner);
    return type ? { type, root: rustPathRoot(undefined, scopes, n.startIndex, type), methods: [] } : undefined;
  }
  if (n.type === "field_expression") {
    const field = n.childForFieldName?.("field")?.text;
    return n.childForFieldName?.("value")?.type === "self" && owner && field ? { field: { owner, field }, methods: [] } : undefined;
  }
  if (n.type !== "call_expression") return undefined;
  let fn = n.childForFieldName?.("function");
  if (fn?.type === "generic_function") fn = fn.childForFieldName?.("function");
  if (fn?.type === "field_expression") {
    const method = fn.childForFieldName?.("field")?.text;
    const inner = rustValueChain(fn.childForFieldName?.("value"), owner, scopes, depth + 1);
    if (!inner || !method) return undefined;
    return { ...inner, methods: [...inner.methods, /^(unwrap|expect)$/.test(method) ? "?" : method] };
  }
  if (fn?.type === "identifier") return { fn: rustWholePath(undefined, fn.text, scopes, n.startIndex) ?? fn.text, root: rustPathRoot(undefined, scopes, n.startIndex, fn.text), methods: [] };
  if (fn?.type !== "scoped_identifier") return undefined;
  const path = rustPathNoGenerics(fn.childForFieldName?.("path")?.text);
  const name = fn.childForFieldName?.("name")?.text;
  if (!path || !name) return undefined;
  const root = rustPathRoot(path, scopes, n.startIndex);
  const last = path.replace(/^.*::/, "");
  if (last === "Self" && owner) return { type: owner, methods: [name] };
  if (/^[A-Z]/.test(last)) return { type: last, root, ...(path.includes("::") ? { pathed: true } : {}), methods: [name] };
  return { fn: rustWholePath(path, name, scopes, n.startIndex) ?? `${path}::${name}`, root, methods: [] };
}

/** Whether an `if` or `while` condition binds a name: only its `let` patterns do. */
function rustConditionBinds(condition: TsNode, named: RegExp): boolean {
  if (condition.type === "let_condition") return named.test(condition.childForFieldName?.("pattern")?.text ?? "");
  if (condition.type !== "let_chain") return false;
  for (let i = 0; i < (condition.namedChildCount ?? 0); i++) {
    const part = condition.namedChild?.(i);
    if (part && rustConditionBinds(part, named)) return true;
  }
  return false;
}

/** The local `name` as seen from `from`: the nearest binding before it. A binding this cannot read
 * (a pattern, a loop, a closure's argument) answers nothing, so it never reads past a shadowing
 * one to an older type. */
function rustLocalChain(name: string, from: TsNode, owner: string | undefined, scopes: RustUseScope[], depth: number): RustChain | undefined {
  const named = new RegExp(`\\b${name}\\b`);
  const typed = (type: TsNode | null | undefined): RustChain | undefined => {
    const t = rustTypeName(type, owner);
    if (!t) return undefined;
    const path = /^&?\s*(?:'\w+\s+)?(?:mut\s+)?((?:\w+::)+)/.exec(type?.text ?? "")?.[1]?.slice(0, -2);
    return { type: t, root: rustPathRoot(path, scopes, from.startIndex, t), ...(path ? { pathed: true } : {}), methods: [] };
  };
  let child: TsNode = from;
  for (let n = from.parent; n; child = n, n = n.parent) {
    if (n.type === "block") {
      for (let i = (n.namedChildCount ?? 0) - 1; i >= 0; i--) {
        const stmt = n.namedChild?.(i);
        if (!stmt || stmt.startIndex >= from.startIndex || stmt.type !== "let_declaration") continue;
        const pattern = stmt.childForFieldName?.("pattern");
        if (!pattern || !named.test(pattern.text)) continue;
        if (pattern.text.replace(/^mut\s+/, "") !== name) return undefined;
        const declared = stmt.childForFieldName?.("type");
        return declared ? typed(declared) : rustValueChain(stmt.childForFieldName?.("value"), owner, scopes, depth + 1);
      }
    } else if (n.type === "match_arm" || n.type === "for_expression" || n.type === "if_expression" || n.type === "while_expression" || n.type === "closure_expression") {
      const head = n.type === "match_arm" || n.type === "for_expression" ? n.childForFieldName?.("pattern") : n.type === "closure_expression" ? n.childForFieldName?.("parameters") : n.childForFieldName?.("condition");
      if (head && child !== head && (n.type === "if_expression" || n.type === "while_expression" ? rustConditionBinds(head, named) : named.test(head.text))) return undefined;
    } else if (n.type === "function_item") {
      const params = n.childForFieldName?.("parameters");
      for (let i = 0; i < (params?.namedChildCount ?? 0); i++) {
        const p = params?.namedChild?.(i);
        if (p?.type === "parameter" && p.childForFieldName?.("pattern")?.text.replace(/^mut\s+/, "") === name) return typed(p.childForFieldName?.("type"));
      }
      return undefined;
    }
  }
  return undefined;
}

/** A path with its generic arguments and their `::` removed: `a::Foo::<Vec<u8>>::new` is `a::Foo::new`.
 * Inside the arguments, a `<` or `>` within brackets (a `{ 1 < 2 }` const block) and the `>` of `->` are not
 * angle brackets, and nothing inside a string or char literal (`'}'`) counts. */
export function withoutGenerics(path: string): string {
  let out = "";
  let angles = 0;
  let brackets = 0;
  let i = 0;
  while (i < path.length) {
    const c = path[i]!;
    if (angles === 0) {
      if (c !== "<") out += c;
      else {
        angles = 1;
        out = out.trimEnd();
        if (out.endsWith("::")) out = out.slice(0, -2);
      }
    } else if (c === '"' || (c === "'" && (path[i + 1] === "\\" || path[i + 2] === "'"))) {
      // A lifetime (`'a`) has no closing quote, so it is not skipped. A raw string (`r#"…"#`, also `br` and `cr`)
      // has no escapes and ends at a quote followed by as many `#` as it opened with.
      let hashes = 0;
      while (c === '"' && path[i - 1 - hashes] === "#") hashes++;
      if (c === '"' && path[i - 1 - hashes] === "r") {
        const end = path.indexOf('"' + "#".repeat(hashes), i + 1);
        i = end < 0 ? path.length : end + hashes;
      } else {
        i++;
        while (i < path.length && path[i] !== c) i += path[i] === "\\" ? 2 : 1;
      }
    } else if ("([{".includes(c)) brackets++;
    else if (")]}".includes(c)) brackets--;
    else if (brackets === 0 && c === "<") angles++;
    else if (brackets === 0 && c === ">" && path[i - 1] !== "-") angles--;
    i++;
  }
  return out;
}

/** A call as a whole path, its first name spelt out through the `use` in scope at `at`.
 * Undefined for a bare name no `use` binds, which is a name and not a path. */
function rustWholePath(path: string | undefined, name: string, scopes: RustUseScope[], at: number): string | undefined {
  // Whitespace goes after the scan: removed first, `break 'a '}'` would read as the char literal `'a'`.
  const written = withoutGenerics(path ? `${path}::${name}` : name).replace(/\s+/g, "");
  const [first, ...rest] = written.split("::");
  const around = scopes.filter((s) => s.start <= at && at < s.end).sort((a, b) => b.start - a.start);
  for (const scope of around) {
    const full = scope.fulls.get(first!);
    if (full) return [full, ...rest].join("::");
    if (scope.closed) break;
  }
  return rest.length ? written : undefined;
}

/** For a path call whose first name no `use` in scope binds, such as `subscriber::mock()`,
 * the globs in scope at `at` that could bring that name in, walking out until a `mod`.
 * `self` and `super` globs name this file, whose own modules the path already reaches, except
 * a file-level `use super::*`, which names the file that declares this one (`rustSuperGlob`).
 * `rustInMod` marks a call whose walk stopped at an inline `mod`, where the file's own child
 * modules are out of sight. A `mod` of that name declared in scope shadows every glob. */
function rustGlobsFor(path: string | undefined, scopes: RustUseScope[], at: number): Partial<RawEdge> {
  const first = path?.split("::")[0];
  // A capital first name is a type, whose calls go by owner.
  if (!first || /^(crate|self|super|[A-Z].*)$/.test(first) || rustUsedAt(scopes, first, at) !== undefined) return {};
  const out: string[] = [];
  const around = scopes.filter((s) => s.start <= at && at < s.end).sort((a, b) => b.start - a.start);
  let inMod = false;
  let declared = false;
  let parent = false;
  for (const scope of around) {
    declared ||= scope.mods.has(first);
    for (const g of scope.globs) if (!/^(self|super)(::|$)/.test(g)) out.push(g);
    if (scope.start === 0 && scope.end === Number.POSITIVE_INFINITY && scope.globs.includes("super")) parent = true;
    if (scope.closed) {
      inMod = scope.start > 0 || scope.end !== Number.POSITIVE_INFINITY;
      break;
    }
  }
  if (declared) return inMod ? { rustInMod: true } : {};
  return { ...(out.length ? { rustGlobs: out } : {}), ...(parent ? { rustSuperGlob: true } : {}), ...(inMod ? { rustInMod: true } : {}) };
}

/** Whether the name a call's path starts with could be brought in from another file: a path
 * spelling it out, a rename, a `use` naming it, or a glob that may. */
function rustOwnerBrought(path: string | undefined, scopes: RustUseScope[], at: number, anyGlob: boolean): boolean {
  const first = path?.split("::")[0];
  return anyGlob || !!path?.includes("::") || (!!first && rustUsedAt(scopes, first, at) !== undefined);
}

/** The traits a generic parameter is bound by where `from` sits: `T: Job + Clone` or a
 * `where T: Job`, on the enclosing functions and impls. */
function rustBounds(owner: string | undefined, from: TsNode | undefined): string[] {
  const out: string[] = [];
  if (!owner || !/^\w+$/.test(owner)) return out;
  const pattern = new RegExp(`\\b${owner}\\s*:\\s*([^,>{;=]+)`, "g");
  for (let n: TsNode | null | undefined = from; n; n = n.parent) {
    if (n.type !== "function_item" && n.type !== "impl_item" && n.type !== "trait_item") continue;
    const body = n.childForFieldName?.("body");
    const header = body ? n.text.slice(0, body.startIndex - n.startIndex) : n.text;
    for (const m of header.matchAll(pattern)) {
      for (const bound of (m[1] ?? "").split("+")) {
        const text = bound.trim();
        const open = text.indexOf("<", lastLineStart(text));
        const name = (open < 0 ? text : text.slice(0, open)).replace(/^.*::/, "");
        if (/^[A-Z]/.test(name)) out.push(name);
      }
    }
  }
  return out;
}

/** Where a Rust path starts, through the `use` declarations in scope at `at`: `io::Error`
 * with `use std::io;` is `std`. Undefined for a bare name and for a path inside this
 * crate. resolve.ts drops a call whose path starts in `std` or a dependency. */
function rustPathRoot(path: string | undefined, scopes: RustUseScope[], at: number, name?: string): string | undefined {
  // A bare `f()` has a root only if a `use` binds it: otherwise `f` is a name, not a crate.
  if (!path) {
    const used = name ? rustUsedAt(scopes, name, at) : undefined;
    return used && !/^(crate|self|super)$/.test(used) ? used : undefined;
  }
  const first = path?.split("::")[0];
  if (!first || /^(crate|self|super|Self)$/.test(first)) return undefined;
  const root = rustUsedAt(scopes, first, at) ?? first;
  return /^(crate|self|super)$/.test(root) ? undefined : root;
}

/** Where `text`'s last line starts: as far back as a `.` in a pattern that ends at `$` can reach. */
function lastLineStart(text: string): number {
  let at = text.length;
  while (at > 0 && !"\n\r\u2028\u2029".includes(text[at - 1]!)) at--;
  return at;
}

/** `text` cut at the first `open` on its last line, when a `>` ends it after that: what
 * `.replace(/<open>.*>$/, "")` cuts, found in one pass rather than one per `<`. */
function cutAngleTail(text: string, open: string): string {
  if (!text.endsWith(">")) return text;
  const at = text.indexOf(open, lastLineStart(text));
  return at >= 0 && at + open.length < text.length ? text.slice(0, at) : text;
}

/** A path less the generic arguments that end it: a trailing `::<…>` first, then a trailing `<…>`. */
function rustPathNoGenerics(path: string | undefined): string | undefined {
  return path === undefined ? undefined : cutAngleTail(cutAngleTail(path, "::<"), "<");
}

/** `Engine::new` → `Engine`, `Self::new` → the enclosing impl's type. Undefined for a
 * module path (`rules::parse`), which says nothing about an owner. */
function rustCallOwner(path: string | undefined, enc: Def | undefined): string | undefined {
  const last = rustPathNoGenerics(path)?.split("::").pop();
  if (last === "Self") return enc?.owner;
  return last && /^[A-Z]/.test(last) ? last : undefined;
}

/** A Rust call by what its syntax says the target is: `Engine::new` on that type alone,
 * so `Vec::new` or an enum variant finds nothing; `x.f()` on some type's method; `f!()` on
 * a macro; `f()` and `module::f()` on a free function. */
const withRustPath = (path: string | undefined): Partial<RawEdge> => (path ? { rustPath: path } : {});

function rustCallEdge(
  source: string,
  rel: string,
  name: string,
  owner: string | undefined,
  root: string | undefined,
  form: "free" | "method" | "macro",
  bounds: string[],
  at: number,
  brought: boolean,
): RawEdge {
  return {
    source, relation: "calls", file: rel, name,
    ...(owner ? { viaMember: true, recvType: owner, rustAt: at, ...(brought ? { rustOwnerBrought: true } : {}) } : { rustForm: form }),
    ...(root ? { rustRoot: root } : {}),
    ...(bounds.length ? { rustBounds: bounds } : {}),
  };
}

/** What one `use` declaration binds: each local name → the first segment of its path.
 * `use std::{fs, io::{self, Read as R}}` binds fs, io and R to std, and in `use { a::x,
 * b::y }` each item has its own first segment. Globs bind no name; their whole paths go to
 * `globs` when it is given. */
function rustUseBindings(text: string, globs?: string[]): Map<string, { first: string; full: string }> {
  const out = new Map<string, { first: string; full: string }>();
  const walk = (item: string, root: string | undefined, parent: string | undefined, above: string[] = []): void => {
    const brace = item.indexOf("{");
    if (brace >= 0) {
      const prefix = item.slice(0, brace).replace(/::\s*$/, "").trim();
      const segments = prefix ? prefix.split("::") : [];
      const inner = item.slice(brace + 1, item.lastIndexOf("}"));
      let depth = 0;
      let start = 0;
      for (let i = 0; i <= inner.length; i++) {
        const c = inner[i];
        if (c === "{") depth++;
        else if (c === "}") depth--;
        else if (i === inner.length || (c === "," && depth === 0)) {
          const part = inner.slice(start, i).trim();
          if (part) walk(part, root ?? segments[0], segments.at(-1) ?? parent, [...above, ...segments]);
          start = i + 1;
        }
      }
      return;
    }
    const [path, alias] = item.split(/(?<!\s)\s+as\s+/);
    const segments = (path ?? "").trim().split("::");
    const last = segments.at(-1);
    const whole = [...above, ...segments];
    if (last === "*") globs?.push(whole.slice(0, -1).join("::").replace(/\s+/g, ""));
    if (!last || last === "*") return;
    const name = alias?.trim() ?? (last === "self" ? parent : last);
    const first = root ?? segments[0];
    if (last === "self") whole.pop();
    if (name && name !== "_" && first) out.set(name, { first, full: whole.join("::").replace(/\s+/g, "") });
  };
  walk(text.replace(/\/\/[^\n]*/g, "").replace(/^\s*(pub(\s*\([^)]*\))?\s+)?use\s+/, "").replace(/;\s*$/, "").trim(), undefined, undefined);
  return out;
}

/** The `use` declarations of a Rust file by the module or block that holds them. */
interface RustUseScope {
  start: number;
  end: number;
  /** A `mod` body sees nothing of the module around it, unless it globs `super`. */
  closed: boolean;
  names: Map<string, string>;
  /** Each name's whole `use` path. */
  fulls: Map<string, string>;
  /** `use a::Engine as E` → E: Engine. */
  renames: Map<string, string>;
  /** Each glob's whole path: `use tracing_mock::*` → `tracing_mock`. */
  globs: string[];
  /** The modules declared here (`mod a;`, `mod a { … }`), which shadow any glob. */
  mods: Set<string>;
}

function rustUses(root: TsNode): { scopes: RustUseScope[]; names: Set<string>; globs: string[]; anyGlob: boolean } {
  const scopes: RustUseScope[] = [];
  const names = new Set<string>();
  const globs: string[] = [];
  let anyGlob = false;
  const visit = (n: TsNode, scope: RustUseScope): void => {
    if (n.type === "use_declaration") {
      // Each pattern here starts a match only where a run of its characters starts, so a long word is read once.
      const glob = /(?<!\w)(\w+)::\*/.exec(n.text)?.[1];
      if (/\*/.test(n.text)) anyGlob = true;
      if (glob === "super") scope.closed = false;
      // `super::*` and `self::*` in a `mod tests` name this same file.
      if (glob && glob !== "super" && glob !== "self") globs.push(glob);
      for (const [name, { first, full }] of rustUseBindings(n.text, scope.globs)) {
        scope.names.set(name, first);
        scope.fulls.set(name, full);
        names.add(name);
      }
      for (const m of n.text.matchAll(/(?<!\w)(\w+)\s+as\s+(\w+)/g)) scope.renames.set(m[2]!, m[1]!);
      return;
    }
    let inner = scope;
    if (n.type === "mod_item") {
      const name = n.childForFieldName?.("name")?.text;
      if (name) scope.mods.add(name);
    }
    if (n.type === "mod_item" || n.type === "block") {
      inner = { start: n.startIndex, end: n.endIndex ?? n.startIndex, closed: n.type === "mod_item", names: new Map(), fulls: new Map(), renames: new Map(), globs: [], mods: new Set() };
      scopes.push(inner);
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c, inner);
    }
  };
  const top: RustUseScope = { start: 0, end: Number.POSITIVE_INFINITY, closed: true, names: new Map(), fulls: new Map(), renames: new Map(), globs: [], mods: new Set() };
  scopes.push(top);
  visit(root, top);
  return { scopes, names, globs, anyGlob };
}

/** What `name` means at `at`: the innermost `use` that binds it, walking out through
 * blocks and stopping at the first `mod` that does not glob its parent. */
function rustUsedAt(scopes: RustUseScope[], name: string, at: number): string | undefined {
  const around = scopes.filter((s) => s.start <= at && at < s.end).sort((a, b) => b.start - a.start);
  for (const scope of around) {
    const first = scope.names.get(name);
    if (first) return first;
    if (scope.closed) return undefined;
  }
  return undefined;
}

/** Each struct's named fields and the types they plainly are. */
function extractRustFields(root: TsNode, rel: string, rawEdges: RawEdge[]): void {
  const visit = (n: TsNode): void => {
    const implOf = n.type === "impl_item" ? n.childForFieldName?.("trait") : undefined;
    if (implOf) {
      const trait = implOf.text.replace(/<.*$/s, "").replace(/^.*::/, "");
      const written = (n.childForFieldName?.("type")?.text ?? "").replace(/^&\s*('\w+\s+)?(mut\s+)?/, "").replace(/^dyn\s+/, "");
      const type = written.startsWith("[") ? "[]" : written.replace(/<.*$/s, "").replace(/^.*::/, "");
      const params = n.childForFieldName?.("type_parameters");
      let blanket = false;
      for (let i = 0; i < (params?.namedChildCount ?? 0); i++) {
        if (params?.namedChild?.(i)?.text.split(/[:=\s]/)[0] === type) blanket = true;
      }
      rawEdges.push({ source: rel, relation: "imports", file: rel, rustImpl: { trait, type: blanket ? "*" : type } });
    }
    if (n.type === "struct_item") {
      const owner = n.childForFieldName?.("name")?.text;
      const body = n.childForFieldName?.("body");
      const fields: [string, string][] = [];
      for (let i = 0; i < (body?.namedChildCount ?? 0); i++) {
        const f = body?.namedChild?.(i);
        const name = f?.type === "field_declaration" ? f.childForFieldName?.("name")?.text : undefined;
        const type = name ? rustTypeName(f?.childForFieldName?.("type"), owner) : undefined;
        if (name && type) fields.push([name, type]);
      }
      if (owner && fields.length) rawEdges.push({ source: rel, relation: "imports", file: rel, rustFields: { owner, fields } });
      return;
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c);
    }
  };
  visit(root);
}

/** The inline `mod a { mod b { … } }` path a Rust item sits in, `a::b`, which its id does not
 * carry; "" outside one. */
function rustInlineModule(item: TsNode): string {
  const names: string[] = [];
  for (let at = item.parent; at; at = at.parent) if (at.type === "mod_item") names.unshift(at.childForFieldName?.("name")?.text ?? "");
  return names.join("::");
}

/** Where a `macro_rules!` in a function, a const or static, or an inline module stays in scope:
 * the rows of the block its textual scope ends with, and for a module the folder holding its
 * child module files (null for the others, which have none). Undefined when it reaches past its
 * file: at the top level, under `#[macro_export]`, with `#[macro_use]` on each module it sits in,
 * or when a `use` beside it (`pub(crate) use m;`) gives it a path, which is not followed. */
function rustMacroScope(def: TsNode, rel: string): { lines: [number, number]; folder: string | null } | undefined {
  if (rustAttr(def, /^#\[\s*macro_export\b/)) return undefined;
  const name = def.childForFieldName!("name")!.text;
  for (let i = 0; i < def.parent!.namedChildCount!; i++) {
    const sibling = def.parent!.namedChild!(i)!;
    if (sibling.type === "use_declaration" && sibling.text.split(/\W+/).includes(name)) return undefined;
  }
  for (let at = def.parent; at; at = at.parent) {
    const lines: [number, number] = [at.startPosition.row + 1, at.endPosition.row + 1];
    if (at.type === "function_item" || at.type === "const_item" || at.type === "static_item") return { lines, folder: null };
    if (at.type !== "mod_item" || rustAttr(at, /^#\[\s*macro_use\b/)) continue;
    // `mod a { mod b; }` in src/lib.rs reads b from src/a/b.rs; in src/x.rs, from src/x/a/b.rs.
    const base = /(?:^|\/)(?:lib|main|mod)\.rs$/.test(rel) ? rel.slice(0, rel.lastIndexOf("/") + 1) : `${rel.slice(0, -3)}/`;
    const mods = [rustInlineModule(at), at.childForFieldName!("name")!.text].filter(Boolean);
    return { lines, folder: `${base}${mods.join("/").replaceAll("::", "/")}/` };
  }
  return undefined;
}

/** Whether a Rust item carries a `#[cfg(…)]` among the attributes right above it. */
function rustCfgGated(item: TsNode): boolean {
  return rustAttr(item, /^#\[\s*cfg\s*\(/);
}

/** Whether a Rust item carries an attribute matching `attr` among those right above it. */
function rustAttr(item: TsNode, attr: RegExp): boolean {
  const parent = item.parent;
  const count = parent?.namedChildCount ?? 0;
  let i = 0;
  while (i < count && parent!.namedChild?.(i)?.startIndex !== item.startIndex) i++;
  for (let j = i - 1; j >= 0; j--) {
    const sibling = parent!.namedChild?.(j);
    if (sibling?.type === "attribute_item" && attr.test(sibling.text)) return true;
    if (sibling?.type !== "attribute_item" && sibling?.type !== "line_comment" && sibling?.type !== "block_comment") return false;
  }
  return false;
}

/** A file's top-level `pub use` lines, which a path through this module may have to follow.
 * The lines inside unwrapped item macros go in one edge per set of enclosing macros, which
 * resolve.ts drops when one of them may drop its body. */
function extractRustPubUses(root: TsNode, rel: string, rawEdges: RawEdge[], regions: { macro: string; start: number; end: number }[]): void {
  const byMacros = new Map<string, NonNullable<RawEdge["rustPubUses"]>>();
  for (let i = 0; i < (root.namedChildCount ?? 0); i++) {
    const c = root.namedChild?.(i);
    // `pub extern crate grep_cli as cli;` re-exports a crate, as a `pub use` would.
    const crate = c?.type === "extern_crate_declaration" ? /^\s*pub\b.*?\bcrate\s+(\w+)(?:\s+as\s+(\w+))?/.exec(c.text) : null;
    if (!c || (!crate && (c.type !== "use_declaration" || !/^\s*pub\b/.test(c.text)))) continue;
    const macros = regions.filter((r) => r.start <= c.startIndex && c.startIndex < r.end).map((r) => r.macro);
    const key = macros.join(" ");
    let into = byMacros.get(key);
    if (!into) byMacros.set(key, (into = { names: [], globs: [], ...(macros.length ? { macros } : {}) }));
    // `extern crate self as x;` names this crate's root, which a `self::` path would not.
    if (crate) into.names.push([crate[2] ?? crate[1]!, crate[1] === "self" ? "crate" : crate[1]!]);
    else for (const [name, { full }] of rustUseBindings(c.text)) into.names.push([name, full]);
    for (const m of c.text.matchAll(/(?<![\w:])([\w:]+)::\*/g)) into.globs.push(m[1]!);
  }
  for (const pub of byMacros.values()) {
    if (pub.names.length || pub.globs.length) rawEdges.push({ source: rel, relation: "imports", file: rel, rustPubUses: pub });
  }
}

/** For a file that declares module files (`mod option;`), what a `use super::*` in one of them
 * brings in: the file's top-level `use` lines, private ones included, and its globs. Modules
 * declared `pub` or `pub(crate)` are also listed as open, as a sibling module can reach them. */
function extractRustModUses(root: TsNode, rel: string, rawEdges: RawEdge[]): void {
  const into: NonNullable<RawEdge["rustModUses"]> = { mods: [], open: [], names: [], globs: [] };
  for (let i = 0; i < (root.namedChildCount ?? 0); i++) {
    const c = root.namedChild?.(i);
    if (c?.type === "mod_item" && !c.childForFieldName?.("body")) {
      const name = c.childForFieldName?.("name")?.text;
      if (name) into.mods.push(name);
      const vis = c.namedChild?.(0);
      if (name && vis?.type === "visibility_modifier" && /^pub(\(crate\))?$/.test(vis.text.replace(/\s+/g, ""))) into.open.push(name);
    } else if (c?.type === "use_declaration") {
      for (const [name, { full }] of rustUseBindings(c.text, into.globs)) into.names.push([name, full]);
    }
  }
  into.globs = into.globs.filter((g) => !/^(self|super)(::|$)/.test(g));
  if (into.mods.length) rawEdges.push({ source: rel, relation: "imports", file: rel, rustModUses: into });
}

/** Each `macro_rules!` in the file, function bodies included, and whether every arm passes on
 * the items it is given: its matcher holds nothing but attributes and `item` or `tt` captures,
 * and its output names each such capture. An arm that matches an item's tokens otherwise
 * (`pub fn $n:ident() {}`) may drop the item; a dropped attribute, such as `#[doc = $d:expr]`,
 * leaves it. An empty matcher matches no items. A capture named only in a string, a comment or
 * `stringify!` is not passed on. */
function extractRustMacroDefs(root: TsNode, rel: string, rawEdges: RawEdge[]): void {
  const emitted = (tree: TsNode, into: Set<string>): Set<string> => {
    for (let k = 0; k < (tree.childCount ?? 0); k++) {
      const c = tree.child?.(k);
      if (c?.type === "metavariable") into.add(c.text.slice(1));
      else if ((c?.type === "token_tree" || c?.type === "token_repetition") && !(tree.child?.(k - 1)?.type === "!" && tree.child?.(k - 2)?.text === "stringify")) emitted(c, into);
    }
    return into;
  };
  for (const def of root.descendantsOfType?.("macro_definition") ?? []) {
    const name = def?.childForFieldName?.("name")?.text;
    if (!def || !name) continue;
    let emits = true;
    for (let j = 0; j < (def.namedChildCount ?? 0); j++) {
      const rule = def.namedChild?.(j);
      const left = rule?.type === "macro_rule" ? rule.childForFieldName?.("left")?.text ?? "" : "";
      if (!/[^\s()[\]{}]/.test(left)) continue;
      const captures = [...left.matchAll(/\$(\w+)\s*:\s*(?:item|tt)\b/g)].map((m) => m[1]!);
      // What the matcher holds besides attributes, item or tt captures and repetition marks.
      const rest = left.replace(/#!?\s*\[[^\]]*\]/g, "").replace(/\$\w+\s*:\s*(?:item|tt)\b/g, "").replace(/[\s$()[\]{}*+?,;]/g, "");
      const right = rule?.childForFieldName?.("right");
      const named = right ? emitted(right, new Set()) : new Set<string>();
      if (rest || !captures.length || !captures.every((cap) => named.has(cap))) emits = false;
    }
    rawEdges.push({ source: rel, relation: "imports", file: rel, rustMacroDef: { name, emits } });
  }
}

/** `type Alias = Engine;` → a raw edge resolve.ts reads as: Alias's members are Engine's. */
function extractRustAliases(root: TsNode, rel: string, rawEdges: RawEdge[]): void {
  const { scopes } = rustUses(root);
  const visit = (n: TsNode, start: number, end: number): void => {
    if (n.type === "impl_item" || n.type === "trait_item") return; // an associated type is no alias
    if (n.type === "type_item") {
      const alias = n.childForFieldName?.("name")?.text;
      const type = n.childForFieldName?.("type");
      const full = (type?.childForFieldName?.("type") ?? type)?.text;
      const target = full?.replace(/^.*::/, "");
      const crate = target ? rustPathRoot(full?.includes("::") ? full : undefined, scopes, n.startIndex, target) : undefined;
      if (alias && target) rawEdges.push({ source: rel, relation: "imports", file: rel, rustAlias: { alias, target, start, end, ...(crate ? { root: crate } : {}) } });
      return;
    }
    const inner = n.type === "mod_item";
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c, inner ? n.startIndex : start, inner ? n.endIndex : end);
    }
  };
  visit(root, 0, Number.POSITIVE_INFINITY);
}

/** Rust macro arguments are a flat token tree, invisible to tags.scm, so a call inside
 * `assert!(parse(x))` or `vec![make()]` would have no edge. A name directly followed
 * by a `(…)` group there is a call; `a[0]` and `Foo { }` are not. Only targets the
 * tokens decide get an edge: `Type::f(…)` on that type alone, `module::f(…)` on a free
 * function, and bare `f(…)` on one this file defines or a `use` or glob brings in. `x.f(…)` has
 * no receiver type here, and a `cfg!` predicate is not a call at all. */
function extractRustMacroCalls(root: TsNode, rel: string, defs: Def[], rawEdges: RawEdge[]): void {
  const { scopes, names: usedNames, globs, anyGlob } = rustUses(root);
  const scan = (tree: TsNode): void => {
    const count = tree.childCount ?? 0;
    for (let i = 0; i < count; i++) {
      const c = tree.child?.(i);
      if (!c) continue;
      if (c.type === "token_tree") {
        scan(c);
        continue;
      }
      if (c.type !== "identifier" || i + 1 >= count) continue;
      const next = tree.child?.(i + 1);
      if (c.text === "cfg" && next?.type === "!") {
        i += 2; // the name, the `!` and its predicate
        continue;
      }
      if (next?.type !== "token_tree" || !next.text.startsWith("(")) continue;
      const before = i >= 1 ? tree.child?.(i - 1)?.type : undefined;
      if (before === ".") continue;
      const enc = enclosingDef(defs, c.startIndex);
      let path: string | undefined;
      for (let j = i - 1; j >= 1 && tree.child?.(j)?.type === "::"; j -= 2) {
        const part = tree.child?.(j - 1)?.text.replace(/^\$crate$/, "crate");
        path = path ? `${part}::${path}` : part;
      }
      const owner = rustRealOwner(rustCallOwner(path, enc), scopes, c.startIndex);
      const source = enc ? enc.id : rel;
      const pathRoot = rustPathRoot(path, scopes, c.startIndex);
      rawEdges.push({
        ...rustCallEdge(source, rel, c.text, owner, pathRoot, "free", rustBounds(owner, c), c.startIndex, rustOwnerBrought(path, scopes, c.startIndex, anyGlob)),
        ...withRustPath(rustWholePath(path, c.text, scopes, c.startIndex)),
        ...rustGlobsFor(path, scopes, c.startIndex),
        ...(!path && !usedNames.has(c.text) ? { onlyModules: globs } : {}),
        ...(inArm ? { rustTemplate: true } : {}),
      });
    }
  };
  let inArm = false;
  const visit = (n: TsNode): void => {
    if (n.type === "macro_invocation") {
      if (n.childForFieldName?.("macro")?.text === "cfg") return;
      for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild?.(i);
        if (c?.type === "token_tree") scan(c);
      }
      return;
    }
    // A macro's arms hold calls the same way its arguments do, and name no type. An arm is a
    // template that no expansion may use, so its calls are never stated as definite.
    if (n.type === "macro_rule") {
      const body = n.childForFieldName?.("right");
      if (body) {
        inArm = true;
        scan(body);
        inArm = false;
      }
      return;
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c);
    }
  };
  visit(root);
}

/** Rust `use crate::a::b::Item` → a file→module `imports` raw edge whose specifier is the
 * crate-relative module path (`a/b`). Only in-crate imports are captured; `std::`,
 * `super::`, `self::`, external crates, and globs are skipped — resolve.ts settles the
 * path against the file's crate root, and drops it when it can't. */
function extractUses(root: TsNode, rel: string, rawEdges: RawEdge[]): void {
  const visit = (n: TsNode): void => {
    if (n.type === "use_declaration") {
      const spec = rustUseModule(n.text);
      if (spec !== null) rawEdges.push({ source: rel, relation: "imports", specifier: spec ? `crate/${spec}` : "crate", file: rel });
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c);
    }
  };
  visit(root);
}

/** The crate-relative path a Rust `use crate::…` names (`::`→`/`), or null when it is not
 * an in-crate import. The FULL path is returned — including any trailing item segment —
 * because a single `crate::lexical` can be either a module OR a crate-root item; the
 * resolver settles that by finding the longest prefix that is a real module file. A
 * `{ … }` group has no single item, so its prefix (before `{`) is the path. */
function rustUseModule(text: string): string | null {
  let s = text.replace(/^\s*use\s+/, "").replace(/;\s*$/, "").trim();
  const brace = s.indexOf("{");
  if (brace >= 0) s = s.slice(0, brace).replace(/::\s*$/, "");
  else s = s.replace(/(?<!\s)\s+as\s+\w+$/, "");
  s = s.trim();
  if (s !== "crate" && !s.startsWith("crate::")) return null; // only in-crate absolute imports
  if (s.includes("*")) return null; // glob — no single module target
  return s.replace(/^crate::?/, "").replace(/\s+/g, "").replace(/::/g, "/"); // "" = crate root
}

/** C/C++ `#include "header.h"` → a file→file `imports` raw edge. Only LOCAL includes
 * (quoted) are captured; system includes (`<stdio.h>`) are skipped — high volume, and
 * there is no in-repo target to navigate to. resolve.ts settles the quoted path to an
 * in-repo header (relative to the including file, else a unique path-suffix match), and
 * keeps it as an external string when it cannot — never a guessed edge. */
function extractIncludes(root: TsNode, rel: string, rawEdges: RawEdge[]): void {
  const visit = (n: TsNode): void => {
    if (n.type === "preproc_include") {
      const raw = n.childForFieldName?.("path")?.text ?? "";
      if (raw.startsWith('"')) {
        const spec = raw.replace(/^"|"$/g, "").trim();
        if (spec) rawEdges.push({ source: rel, relation: "imports", specifier: spec, file: rel });
      }
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c);
    }
  };
  visit(root);
}

/**
 * Gleam's module system IS its dependency graph, and it is unusually exact: an
 * `import app/thing` names one module file, every reference to another module
 * goes through a qualifier that import binds (`thing.helper()`), and there is no
 * ambient global scope for a name to arrive from. This pass reads that table and
 * uses it for two things.
 *
 * First, a file→file `imports` raw edge per import, which resolve.ts settles
 * against the repo's `.gleam` files (`app/thing` → `…/src/app/thing.gleam`).
 *
 * Second, precision on calls. tags.scm sees `list.map(…)` as the bare label
 * `map`, and because EVERY stdlib call in Gleam is spelled that way, resolving
 * those by name alone is a false-edge machine — `map`, `filter`, `try`, `new`
 * and `to_string` all collide with in-repo functions. So qualified calls are
 * emitted here instead, stamped with the module the qualifier names: resolve.ts
 * then looks the label up in that one file, or drops the call when the module is
 * out of repo (the stdlib, a hex dependency). Unqualified imports
 * (`import app/thing.{helper}`, then a bare `helper()`) give the same two halves,
 * so the bare edge tags.scm already emitted is upgraded in place.
 *
 * A function is as often piped into or handed over as it is called outright
 * (`xs |> thing.helper`, `list.map(xs, thing.helper)`), and neither is a
 * `function_call` node, so both are read here too: a pipe's right side is a
 * call, a name passed as a value is a `references` edge.
 */
function extractGleamModules(root: TsNode, rel: string, defs: Def[], rawEdges: RawEdge[]): void {
  // `list` in `list.map(…)` → the module path it was bound to. The qualifier is
  // the `as` alias when there is one, else the module path's last segment.
  const byQualifier = new Map<string, string>();
  // An unqualified import can give a symbol a different name in this file.
  const byName = new Map<string, { module: string; name: string }>();
  const tagCount = rawEdges.length;
  for (let i = 0; i < (root.namedChildCount ?? 0); i++) {
    const imp = root.namedChild?.(i);
    if (imp?.type !== "import") continue;
    const mod = imp.childForFieldName?.("module")?.text;
    if (!mod) continue;
    rawEdges.push({ source: rel, relation: "imports", specifier: mod, file: rel });
    byQualifier.set(imp.childForFieldName?.("alias")?.text || mod.slice(mod.lastIndexOf("/") + 1), mod);
    const unqualified = imp.childForFieldName?.("imports");
    for (let j = 0; j < (unqualified?.namedChildCount ?? 0); j++) {
      const u = unqualified?.namedChild?.(j);
      if (u?.type !== "unqualified_import") continue;
      // `{ other as o }` binds `o`; `{ type Handler }` binds a type, harmless here.
      const name = u.childForFieldName?.("name")?.text;
      const local = u.childForFieldName?.("alias")?.text ?? name;
      if (name && local) byName.set(local, { module: mod, name });
    }
  }
  // This file's own functions, and the module path that names this file, so a
  // name that can only be local resolves in this file alone.
  const ownFns = new Set<string>();
  for (let i = 0; i < (root.namedChildCount ?? 0); i++) {
    const fn = root.namedChild?.(i);
    const name = fn?.type === "function" ? fn.childForFieldName?.("name")?.text : undefined;
    if (name) ownFns.add(name);
  }
  const ownModule = rel.replace(/\.gleam$/, "");
  const ownNames = new Set(defs.map((d) => d.id.slice(rel.length + 1).replace(/~\d+$/, "")));

  // Every name a function binds — parameters, `let`, `use` and `case` patterns,
  // at any depth. There is no scope analysis here, so a name bound ANYWHERE in
  // the function is treated as a local throughout it. Coarser than real scoping,
  // and only ever in the direction of dropping an edge.
  const boundIn = (fn: TsNode): Set<string> => {
    const bound = new Set<string>();
    const names = (n: TsNode | null | undefined): void => {
      // `thing.Busy(x)` and `x: thing.State` spell a module, not a binding.
      if (!n || n.type === "remote_constructor_name" || n.type === "remote_type_identifier") return;
      if (n.type === "identifier") bound.add(n.text);
      // `Busy(since:)` is shorthand for `Busy(since: since)` — the label binds.
      if (n.type === "record_pattern_argument" && n.namedChildCount === 1 && n.namedChild?.(0)?.type === "label")
        bound.add(n.namedChild(0)!.text);
      for (let i = 0; i < (n.namedChildCount ?? 0); i++) names(n.namedChild?.(i));
    };
    const walk = (n: TsNode): void => {
      if (n.type === "function_parameters" || n.type === "use_assignments" || n.type === "case_clause_patterns") names(n);
      else if (n.type === "let" || n.type === "let_assert") names(n.childForFieldName?.("pattern"));
      for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const c = n.namedChild?.(i);
        if (c) walk(c);
      }
    };
    walk(fn);
    return bound;
  };
  const same = (a: TsNode | null | undefined, b: TsNode): boolean =>
    !!a && a.startIndex === b.startIndex && a.endIndex === b.endIndex;
  // `xs |> thing.helper` — the right of a pipe is applied, with or without `()`.
  const piped = (n: TsNode, parent: TsNode | null): boolean =>
    parent?.type === "binary_expression" &&
    parent.childForFieldName?.("operator")?.type === "|>" &&
    same(parent.childForFieldName?.("right"), n);
  // Where a bare name is a value being handed on rather than a binding or a call.
  const passed = (n: TsNode, parent: TsNode | null): boolean =>
    parent?.type === "argument" || parent?.type === "list" || parent?.type === "tuple" ||
    ((parent?.type === "let" || parent?.type === "let_assert") && same(parent.childForFieldName?.("value"), n));

  const NONE = new Set<string>();
  // The ways a Gleam file names something in another module. All carry the
  // qualifier, so all get scoped to one file rather than guessed by name.
  const emit = (
    qualifier: TsNode | null,
    name: TsNode | null,
    relation: "calls" | "references",
    locals: Set<string> = NONE,
  ): void => {
    // Only a bare identifier can be a module qualifier. `field_access` is also how
    // the grammar spells record access, so `cfg.handler.run()` is a field chain,
    // and a qualifier no import bound is a record field holding a function.
    // Neither names a module, and neither gets a guessed edge.
    const mod =
      qualifier?.type === "identifier" && name && !locals.has(qualifier.text) ? byQualifier.get(qualifier.text) : undefined;
    if (!mod || !name) return;
    const enc = enclosingDef(defs, name.startIndex);
    if (relation === "references" && !enc) return; // no sound source to hang it on
    rawEdges.push({ source: enc ? enc.id : rel, relation, file: rel, name: name.text, specifier: mod });
  };
  const definitionIds = new Map(defs.map((d) => [d.startIndex, d.id]));
  const localsBySource = new Map<string, Set<string>>();
  const visit = (n: TsNode, parent: TsNode | null, bound: Set<string>): void => {
    if (n.type === "function") {
      bound = boundIn(n);
      const id = definitionIds.get(n.startIndex);
      if (id) localsBySource.set(id, bound);
    }
    if (n.type === "function_call") {
      // `list.map(…)` — a remote function call.
      const fn = n.childForFieldName?.("function");
      if (fn?.type === "field_access")
        emit(fn.childForFieldName?.("record") ?? null, fn.childForFieldName?.("field") ?? null, "calls");
    } else if (n.type === "field_access") {
      // `thing.helper` with no call around it: applied when it sits on the right
      // of a pipe, otherwise named as a value — a callback (`list.map(xs,
      // thing.helper)`) or a constant (`thing.limit`). Either way the module's
      // symbol is in use, and without the edge it reads as dead code.
      //
      // A local may share the module's name (`fn show(user: User)` under `import
      // app/user`), and Gleam then reads `user.x` as the record's field first and
      // the module's `x` only if there is no such field. Applied, that is nearly
      // always the module (`user.to_string(user)`), so calls keep their edge; read
      // as a value it is nearly always the field (`user.name`), so that is dropped.
      if (!(parent?.type === "function_call" && same(parent.childForFieldName?.("function"), n))) {
        const record = n.childForFieldName?.("record") ?? null;
        const field = n.childForFieldName?.("field") ?? null;
        if (piped(n, parent)) emit(record, field, "calls");
        else emit(record, field, "references", bound);
      }
    } else if (n.type === "identifier" && !bound.has(n.text)) {
      // The same two shapes for a bare name, which is only ever this file's own
      // function or an unqualified import — anything a local could be is dropped.
      const enc = enclosingDef(defs, n.startIndex);
      const imported = byName.get(n.text);
      const mod = imported?.module ?? (ownFns.has(n.text) ? ownModule : undefined);
      const name = imported?.name ?? n.text;
      if (!mod || !enc || enc.id === `${rel}#${n.text}`) {
        // not a function this file can name, or the function naming itself
      } else if (piped(n, parent)) {
        rawEdges.push({ source: enc.id, relation: "calls", file: rel, name, specifier: mod });
      } else if (passed(n, parent)) {
        rawEdges.push({ source: enc.id, relation: "references", file: rel, name, specifier: mod });
      }
    } else if (n.type === "remote_constructor_name") {
      // `thing.Busy(since: 1)`, a record update, or a `case` pattern — all apply
      // or take apart the same callable, the way the local forms do in tags.scm.
      emit(n.childForFieldName?.("module") ?? null, n.childForFieldName?.("name") ?? null, "calls");
    } else if (n.type === "remote_type_identifier") {
      // `thing.State` in an annotation — names the type without calling it.
      emit(n.childForFieldName?.("module") ?? null, n.childForFieldName?.("name") ?? null, "references");
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c, n, bound);
    }
  };
  visit(root, null, NONE);

  // The initial Gleam tags are named, bare calls and references. Resolve them
  // using the same local-binding check as for piped and passed values.
  for (let i = tagCount - 1; i >= 0; i--) {
    const e = rawEdges[i];
    const name = e.name!;
    const imported = byName.get(name);
    if (imported && (imported.name === name || !localsBySource.get(e.source)?.has(name))) {
      e.name = imported.name;
      e.specifier = imported.module;
    } else if (!imported && ownNames.has(name)) {
      e.specifier = ownModule;
    } else {
      rawEdges.splice(i, 1);
    }
  }
}

/** Elixir: module-scoped alias resolution for remote calls.
 *
 * The tags query captures `Cart.total(x)` as the bare name `total` (the `dot`'s right
 * identifier) and throws the receiver away, so resolve.ts has to drop it as ambiguous the
 * moment a second `total` exists anywhere in the repo — which in Elixir is always. This pass
 * re-walks the tree with a `defmodule` scope stack and each scope's `alias` table and
 * emits the remote call receiver-typed (`recvType` = the aliased module's full name), so
 * `resolveTypedMember` settles it through the ownerMethod index. It also stamps each `def*`
 * with its module (`owner`) and arity — what populates that index for Elixir — and each
 * module with its full name (`fqn`; a nested module's `name` is the bare last segment).
 *
 * Handled: `alias A.B.C`, `as:`, `alias A.{B, C}`, `alias __MODULE__.{..}`, `defmodule`
 * under an aliased prefix, nested-`defmodule` auto-aliases, `__MODULE__.fun()`, `&Mod.fun/N`
 * captures, and the extra argument a `|>` supplies. Not handled (needs the compiler):
 * `import`, macro-generated functions (resolve.ts lands those on the module node),
 * `apply/3`, module attributes as receivers. An alias declared inside a function body is
 * treated as module-scoped (leaks forward): over-approximates rather than under-resolves. */
function extractElixir(root: TsNode, rel: string, nodes: NodeV1[], defs: Def[], rawEdges: RawEdge[]): void {
  const DEF_HEADS = new Set([
    "def", "defp", "defmacro", "defmacrop", "defguard", "defguardp", "defdelegate", "defn", "defnp",
  ]);
  const defByStart = new Map(defs.map((d) => [d.startIndex, d]));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const enclosing = (at: number): Def | undefined =>
    defs
      .filter((d) => d.startIndex <= at && at < d.endIndex)
      .sort((a, b) => a.endIndex - a.startIndex - (b.endIndex - b.startIndex))[0];
  const kids = (n: TsNode): TsNode[] => {
    const out: TsNode[] = [];
    const count = n.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) {
      const c = n.namedChild?.(i);
      if (c) out.push(c);
    }
    return out;
  };
  const field = (n: TsNode | null | undefined, k: string): TsNode | null =>
    n?.childForFieldName?.(k) ?? null;

  type Scope = { fqn: string | null; aliases: Map<string, string> };
  const scopes: Scope[] = [{ fqn: null, aliases: new Map() }];
  const cur = (): Scope => scopes[scopes.length - 1];
  const lookup = (first: string): string | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const v = scopes[i].aliases.get(first);
      if (v) return v;
    }
    return null;
  };
  // "Cart.Sub" → "Shop.Checkout.Cart.Sub" when `Cart` is aliased; else as written.
  const expand = (text: string): string => {
    const segs = text.split(".");
    const hit = lookup(segs[0]);
    return hit ? [hit, ...segs.slice(1)].join(".") : text;
  };
  const argsOf = (call: TsNode): TsNode | null => kids(call).find((c) => c.type === "arguments") ?? null;
  const headOf = (call: TsNode): string | null => {
    const t = field(call, "target");
    return t?.type === "identifier" ? t.text : null;
  };
  const opOf = (n: TsNode | null): string | null => field(n, "operator")?.text ?? null;
  // The module a `dot`'s left side names, fully qualified; null when it isn't a module
  // (a variable receiver, a map access, an erlang atom).
  const receiverOf = (left: TsNode): string | null => {
    if (left.type === "alias") return expand(left.text);
    if (left.type === "identifier" && left.text === "__MODULE__") return cur().fqn;
    if (left.type === "dot") {
      const l = field(left, "left"), r = field(left, "right");
      const fqn = cur().fqn;
      const isSelf = l?.type === "identifier" && l.text === "__MODULE__";
      if (fqn && isSelf && r?.type === "alias") return `${fqn}.${r.text}`;
    }
    return null;
  };
  const recordAlias = (args: TsNode): void => {
    let asName: string | null = null;
    const kw = kids(args).find((c) => c.type === "keywords");
    if (kw) {
      for (const pair of kids(kw)) {
        const [k, v] = kids(pair);
        if (k?.text.trim() === "as:" && v?.type === "alias") asName = v.text;
      }
    }
    const first = kids(args)[0];
    if (!first) return;
    if (first.type === "alias") {
      const segs = first.text.split(".");
      cur().aliases.set(asName ?? segs[segs.length - 1], expand(first.text));
      return;
    }
    if (first.type === "dot") {
      // alias A.B.{C, D}  /  alias __MODULE__.{C, D}
      const l = field(first, "left"), r = field(first, "right");
      const base =
        l?.type === "alias" ? expand(l.text)
        : l?.type === "identifier" && l.text === "__MODULE__" ? cur().fqn
        : null;
      if (!base || r?.type !== "tuple") return;
      for (const a of kids(r)) {
        if (a.type !== "alias") continue;
        const segs = a.text.split(".");
        cur().aliases.set(segs[segs.length - 1], `${base}.${a.text}`);
      }
    }
  };
  // Parameter count of a `def` head; null when a default (`\\`) makes the arity a range.
  const arityOf = (args: TsNode | null): number | null => {
    let sig: TsNode | null = args ? (kids(args)[0] ?? null) : null;
    if (!sig) return null;
    if (sig.type === "binary_operator" && opOf(sig) === "when") sig = field(sig, "left");
    if (sig?.type === "identifier") return 0;
    if (sig?.type !== "call") return null;
    const ps = argsOf(sig);
    if (!ps) return 0;
    const params = kids(ps);
    for (const p of params) if (p.type === "binary_operator" && opOf(p) === "\\\\") return null;
    return params.length;
  };
  const visit = (n: TsNode): void => {
    if (n.type === "call") {
      const head = headOf(n);
      const args = argsOf(n);
      const firstArg = args ? (kids(args)[0] ?? null) : null;
      if (head === "defmodule" && firstArg?.type === "alias") {
        // `alias Shop.Payments` … `defmodule Payments.Gateway` defines Shop.Payments.Gateway:
        // defmodule expands aliases in scope exactly like a remote call does.
        const name = expand(firstArg.text);
        const parent = cur().fqn;
        // `defmodule Foo.Bar` inside `A` defines `A.Foo.Bar` and aliases `Foo` → `A.Foo`.
        if (parent) cur().aliases.set(name.split(".")[0], `${parent}.${name.split(".")[0]}`);
        const fqn = parent ? `${parent}.${name}` : name;
        const md = defByStart.get(n.startIndex);
        const mnode = md ? nodeById.get(md.id) : undefined;
        if (mnode) mnode.fqn = fqn;
        scopes.push({ fqn, aliases: new Map() });
        for (const c of kids(n)) visit(c);
        scopes.pop();
        return;
      }
      if (head === "alias" && args) {
        recordAlias(args);
        return;
      }
      if (head && DEF_HEADS.has(head)) {
        const d = defByStart.get(n.startIndex);
        const node = d ? nodeById.get(d.id) : undefined;
        const fqn = cur().fqn;
        if (node && fqn) {
          node.owner = fqn;
          const ar = arityOf(args);
          if (ar !== null) node.arity = ar;
        }
      }
      const t = field(n, "target");
      if (t?.type === "dot") {
        const l = field(t, "left"), r = field(t, "right");
        const recv = l && r?.type === "identifier" ? receiverOf(l) : null;
        if (recv && r) {
          let argCount = args ? kids(args).length : 0;
          const p = n.parent;
          const op = p?.type === "binary_operator" ? opOf(p) : null;
          const rhs = op ? field(p, "right") : null;
          // `&Mod.fun/2`: no call args, the arity is the `/ N` operand.
          if (args && argCount === 0 && op === "/" && rhs?.type === "integer") argCount = Number(rhs.text);
          // `x |> Mod.fun(a)` supplies one more argument than written.
          if (op === "|>" && rhs?.startIndex === n.startIndex) argCount += 1;
          const enc = enclosing(r.startIndex);
          rawEdges.push({
            source: enc ? enc.id : rel, relation: "calls", file: rel, name: r.text,
            viaMember: true, recvType: recv, argCount,
          });
        }
      }
    }
    for (const c of kids(n)) visit(c);
  };
  visit(root);
}

/** An Objective-C method's whole selector: `setValue:forKey:`, or `draw` with no
 * arguments. Its first part alone would make `setValue:forKey:` and
 * `setValue:forHTTPHeaderField:` one name. A definition's parts are its own
 * identifiers; a message's are the name after the receiver and each name before a `:`. */
function objcSelector(n: TsNode | undefined): string | undefined {
  if (n?.type !== "method_definition" && n?.type !== "message_expression") return undefined;
  const kids = Array.from({ length: n.childCount ?? 0 }, (_, i) => n.child!(i)!);
  const receiver = n.childForFieldName?.("receiver");
  let selector = "";
  kids.forEach((k, i) => {
    const next = kids[i + 1]?.type;
    const part = n.type === "method_definition"
      ? k.type === "identifier"
      : k.type === "identifier" && (next === ":" || (!!receiver && kids[i - 1]?.startIndex === receiver.startIndex));
    if (part) selector += k.text + (next === ":" || next === "method_parameter" ? ":" : "");
  });
  return selector;
}

/** Fortran writes an array element as it writes a call, `name(i)`: a name that a
 * declaration in an enclosing unit makes a variable, or a `dimension` statement an
 * array, is not a call. Fortran names ignore case. */
function fortranDeclared(n: TsNode, name: string): boolean {
  const lower = name.toLowerCase();
  for (let at = n.parent; at; at = at.parent) {
    for (let i = 0; i < (at.namedChildCount ?? 0); i++) {
      const decl = at.namedChild!(i)!;
      if (decl.type !== "variable_declaration" && decl.type !== "variable_modification") continue;
      for (let j = 0; j < (decl.namedChildCount ?? 0); j++) {
        const d = decl.namedChild!(j)!;
        const id = d.type.endsWith("declarator") ? d.namedChild?.(0) : d;
        if (id?.type === "identifier" && id.text.toLowerCase() === lower) return true;
      }
    }
  }
  return false;
}

/** tags.scm path: @definition.<kind> → nodes, @reference.call/@reference.send →
 * bare-name call edges attributed to the innermost enclosing definition. */
function tagsExtract(
  query: unknown,
  root: TsNode,
  rel: string,
  mkDef: (name: string, kind: Kind, whole: TsNode) => void,
  defs: Def[],
  rawEdges: RawEdge[],
  langName: string,
): void {
  const q = query as { matches(n: unknown): Array<{ captures: Array<{ name: string; node: TsNode }> }> };
  const matches = q.matches(root);
  // Some grammars' tags.scm capture a definition's own NAME token as a
  // @reference.call too (Ruby tags `def foo`'s `foo` as both @name and a call),
  // producing bogus self-loops (foo→foo). Skip any call at a definition's name token.
  const defNameAt = new Set<number>();
  const calls: Array<{ name: string; at: number; path?: string; form?: "free" | "method" | "macro"; node?: TsNode }> = [];
  const rustUsed = langName === "rust" ? rustUses(root) : undefined;
  const rustScopes = rustUsed?.scopes ?? [];
  const refs: Array<{ name: string; at: number }> = [];
  for (const m of matches) {
    const cap: Record<string, TsNode> = {};
    for (const c of m.captures) cap[c.name] = c.node;
    const defKey = Object.keys(cap).find((k) => k.startsWith("definition."));
    if (defKey && cap.name) {
      defNameAt.add(cap.name.startIndex);
      const name = (langName === "objc" && objcSelector(cap[defKey])) || cap.name.text;
      const equations = langName === "haskell" ? haskellEquations(cap[defKey]) : undefined;
      if (!equations?.later) mkDef(name, KIND[defKey.slice("definition.".length)] ?? "function", equations?.whole ?? defScope(cap[defKey], langName));
    }
    // Elixir remote call (`Mod.fun`): the bare `fun` is ambiguous repo-wide by
    // construction; extractElixir re-emits it receiver-typed instead.
    if (("reference.call" in cap || "reference.send" in cap) && cap.name && !(langName === "fortran" && fortranDeclared(cap.name, cap.name.text)) && !(langName === "elixir" && cap.name.parent?.type === "dot"))
      calls.push({
        name: (langName === "objc" && objcSelector(cap["reference.call"])) || cap.name.text,
        at: cap.name.startIndex,
        ...(langName === "rust" && cap.name.parent?.type === "scoped_identifier" && cap["reference.call"]?.type === "call_expression"
          ? { path: cap.name.parent.childForFieldName?.("path")?.text }
          : {}),
        ...(langName === "rust"
          ? { node: cap.name, form: cap["reference.call"]?.type === "macro_invocation" ? "macro" as const : cap.name.parent?.type === "field_expression" ? "method" as const : "free" as const }
          : {}),
      });
    // Structural references the grammar already marks: a supertype (extends), an
    // implemented interface, an object creation (`new Foo`), a module alias. Grammars
    // label these @reference.class/.interface/.implementation/.module — heterogeneous
    // syntactically but all "names this symbol without calling it". They become
    // `references` edges the same precision-first resolver settles to a type-like def
    // (same-file certain, unique cross-file inferred, ambiguous dropped), so a data
    // class that's only ever extended or instantiated stops being an orphan.
    if (("reference.class" in cap || "reference.interface" in cap ||
         "reference.implementation" in cap || "reference.module" in cap) && cap.name)
      refs.push({ name: cap.name.text, at: cap.name.startIndex });
  }
  const csharp = langName === "c_sharp" ? csharpClasses(root as WasmNode, rel, defs, rawEdges) : undefined;
  for (const c of calls) {
    if (defNameAt.has(c.at)) continue;
    const enc = enclosingDef(defs, c.at);
    if (langName === "rust" && c.form === "method" && rustStdReceiver(c.node)) continue;
    const chain = langName === "rust" && c.form === "method" && c.node?.parent?.type === "field_expression"
      ? rustValueChain(c.node.parent.childForFieldName?.("value"), enc?.owner, rustScopes)
      : undefined;
    const owner = langName === "rust" ? rustRealOwner(rustCallOwner(c.path, enc), rustScopes, c.at) : undefined;
    if (chain) {
      const brought = chain.pathed || (!!chain.type && rustOwnerBrought(chain.type, rustScopes, c.at, !!rustUsed?.anyGlob));
      rawEdges.push({ source: enc ? enc.id : rel, relation: "calls", file: rel, name: c.name, viaMember: true, rustForm: "method", rustChain: chain, rustAt: c.at, ...(brought ? { rustOwnerBrought: true } : {}) });
      const block = rustSelfImplLines(c.node, c.name);
      if (block) rawEdges.at(-1)!.rustSelfImpl = block;
      continue;
    }
    rawEdges.push(
      langName === "rust"
        ? { ...(rustSelfCallInOwnImpl(c.path, c.name, c.node) ? { rustSelfInImpl: true } : {}), ...rustCallEdge(enc ? enc.id : rel, rel, c.name, owner, rustPathRoot(c.path, rustScopes, c.at, c.form === "method" ? undefined : c.name), c.form ?? "free", rustBounds(owner, c.node), c.at, rustOwnerBrought(c.path, rustScopes, c.at, !!rustUsed?.anyGlob)), ...(c.form === "method" ? {} : { ...withRustPath(rustWholePath(c.path, c.name, rustScopes, c.at)), ...rustGlobsFor(c.path, rustScopes, c.at) }) }
        : { source: enc ? enc.id : rel, relation: "calls", file: rel, name: c.name, ...csharp?.get(c.at) },
    );
  }
  if (rustUsed && (rustUsed.names.size || rustUsed.anyGlob)) {
    rawEdges.push({ source: rel, relation: "imports", file: rel, rustUseNames: { names: [...rustUsed.names], glob: rustUsed.anyGlob } });
  }
  for (const r of refs) {
    if (defNameAt.has(r.at)) continue;
    const enc = enclosingDef(defs, r.at);
    if (!enc) continue; // a reference with no enclosing definition has no sound source
    rawEdges.push({ source: enc.id, relation: "references", file: rel, name: r.name });
  }
}

// Node-type → Kind for the walker fallback. A node is a definition when its type
// ends with a declaration-ish suffix AND names a construct — matched most-specific
// first (method before function). Covers the common tree-sitter grammar vocab
// without any per-language query.
const DEF_SUFFIX = /(declaration|definition|_item|_specifier|_decl|_def|_binding)$/;
function classifyKind(type: string): Kind | null {
  const t = type.toLowerCase();
  if (!DEF_SUFFIX.test(t) && !/^(class|struct|enum|interface|trait|module|namespace)/.test(t)) return null;
  if (/method|constructor/.test(t)) return "method";
  if (/func|function|def\b|subroutine|procedure/.test(t)) return "function";
  if (/class/.test(t)) return "class";
  if (/struct|record/.test(t)) return "struct";
  if (/interface|trait|protocol/.test(t)) return "interface";
  if (/enum/.test(t)) return "enum";
  if (/module|namespace|package|mod_/.test(t)) return "module";
  if (/const/.test(t)) return "constant";
  if (/typedef|type_alias|type_def|alias/.test(t)) return "type";
  if (/type/.test(t)) return "type";
  if (/(^|_)(val|var|let|field|property)/.test(t)) return "variable";
  return null;
}
/** The declared name of a node: its `name` field, else the first identifier-ish
 * descendant within a couple of levels. */
function nodeName(node: TsNode): string | null {
  const byField = node.childForFieldName?.("name");
  if (byField?.text) return byField.text;
  const stack: Array<{ n: TsNode; d: number }> = [{ n: node, d: 0 }];
  while (stack.length) {
    const { n, d } = stack.shift()!;
    if (d > 0 && /identifier|name/.test(n.type) && n.text && !n.text.includes("\n")) return n.text;
    if (d < 3) for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) stack.push({ n: c, d: d + 1 });
    }
  }
  return null;
}
/** Walker fallback: DFS every named node, emit a def for each classified one
 * (symbols only — no call resolution without a query). */
function walkExtract(root: TsNode, mkDef: (name: string, kind: Kind, whole: TsNode) => void): void {
  const visit = (n: TsNode): void => {
    const kind = classifyKind(n.type);
    if (kind) {
      const name = nodeName(n);
      if (name) mkDef(name, kind, n);
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
      const c = n.namedChild?.(i);
      if (c) visit(c);
    }
  };
  visit(root);
}

/** Minimal structural view of a web-tree-sitter node — shared with container.ts. */
export interface TsNode {
  type: string;
  text: string;
  startIndex: number;
  endIndex: number;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  parent: TsNode | null;
  namedChildCount?: number;
  namedChild?(i: number): TsNode | null;
  childCount?: number;
  child?(i: number): TsNode | null;
  childForFieldName?(field: string): TsNode | null;
  hasError?: boolean;
  descendantsOfType?(type: string): (TsNode | null)[];
}

// Some grammars' tags.scm put @definition.<X> on a narrow node (C tags the
// `function_declarator`, not the whole `function_definition` with its body), so
// the capture's span stops before the body and calls inside it can't be
// attributed to the function. Expand up to the outermost enclosing
// declaration/definition node so a def's span covers its body.
const DEF_CONTAINER = /(definition|declaration|specifier|_item)$/;
function nextNamedSibling(n: TsNode): TsNode | null {
  const tagged = n as TsNode & { nextNamedSibling?: TsNode | null };
  if ("nextNamedSibling" in tagged) return tagged.nextNamedSibling ?? null;
  const p = n.parent;
  if (!p?.namedChild) return null;
  const count = p.namedChildCount ?? 0;
  for (let i = 0; i < count - 1; i++) {
    const c = p.namedChild(i);
    if (c && c.startIndex === n.startIndex && c.endIndex === n.endIndex) return p.namedChild(i + 1);
  }
  return null;
}
/** A Haskell function written as several equations (`area (Circle r) = ...` then
 * `area (Square s) = ...`) is one definition: the first equation's span reaches to the
 * end of the run of adjacent equations of its name, comments between them included, and
 * a later equation is no definition of its own, so the name stays unique in its file. */
function haskellEquations(n: TsNode): { later: boolean; whole?: TsNode } {
  const nameOf = (c: TsNode | null | undefined) => (c?.type === "function" ? c.childForFieldName?.("name")?.text : undefined);
  const name = nameOf(n);
  const p = n.parent;
  if (name === undefined || !p?.namedChild) return { later: false };
  const kids = Array.from({ length: p.namedChildCount ?? 0 }, (_, i) => p.namedChild!(i)!).filter((c) => c.type !== "comment");
  const at = kids.findIndex((c) => c.startIndex === n.startIndex);
  if (at > 0 && nameOf(kids[at - 1]) === name) return { later: true };
  let last = at;
  while (nameOf(kids[last + 1]) === name) last += 1;
  if (last === at) return { later: false };
  const end = kids[last];
  return { later: false, whole: { type: n.type, text: n.text, startIndex: n.startIndex, endIndex: end.endIndex, startPosition: n.startPosition, endPosition: end.endPosition, parent: p } };
}

function defScope(node: TsNode, langName?: string): TsNode {
  let n = node;
  while (n.parent && DEF_CONTAINER.test(n.parent.type)) n = n.parent;
  // Dart's grammar leaves `function_signature` / `method_signature` as a sibling
  // of `function_body` (no wrapping function_definition). Expand so a def's span
  // covers its body and calls inside it attribute to the function, not the file
  // or enclosing class. Gated on Dart so other breadth-tier languages are untouched.
  if (langName === "dart") {
    const body = nextNamedSibling(n);
    if (body?.type === "function_body") {
      return {
        type: n.type,
        text: n.text,
        startIndex: n.startIndex,
        endIndex: body.endIndex,
        startPosition: n.startPosition,
        endPosition: body.endPosition,
        parent: n.parent,
      };
    }
  }
  return n;
}
