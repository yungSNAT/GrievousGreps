/**
 * The MCP tools, as pure functions over the existing engine.
 * `callTool` never throws — hosts get soft errors as isError content.
 */
import { Graft } from '../engine.js';
import { join } from 'node:path';
import { formatAsk, formatAskWithSaved, skeleton, formatSkeleton } from '../ask/ask.js';
import { budgetAsk, parseMaxTokens } from '../ask/budget.js';
import { formatCheckReport } from '../context/check.js';
import { formatGraphCheckReport } from '../graph/check.js';
import { loadGraphCached } from '../graph/load.js';
import { ensureFreshChildren, ensureFreshGraph, indexLine, refreshNote } from '../graph/refresh.js';
import { contextDirFor } from '../context/node-file.js';
import { resolveSymbol, edgeWalk, type Direction } from '../graph/traverse.js';
import { callerBlocks, callersSavings, noSymbolText, unresolvedNoteFor } from '../graph/traverse-cli.js';
import { withSavings, setInputRate } from '../context/savings.js';
import { sessionInputRate } from '../claude/session-metrics.js';
import { grepGraph } from '../search/grep.js';
import { formatGrepResult, zeroHitNote } from '../search/grep-cli.js';
import { ignoredCode } from '../search/ignored-code.js';
import { buildRepoMap, formatRepoMap } from '../graph/map.js';
import { computeHubs, formatHubsText, parseHubLimit } from '../graph/hubs.js';
import { formatProvenanceText } from '../graph/provenance.js';
import {
  federateAsk,
  federateCallers,
  federateCheck,
  federateGrep,
  federateMap,
  federateSkeleton,
  loadWorkspace,
} from '../graph/workspace.js';
import { recordLookup } from '../cloud/lookup-activity.js';
import { canonicalToolName } from './tool-names.js';
import { cmd } from '../brand.js';

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: object;
}

const noGraph = (): string => `no graph found — run \`${cmd('graft build')}\` first`;

/** `graft_trace_calls`'s depth: `"all"` (or `"full"`) walks the full transitive
 * closure, terminating when no new node is reached; a number of 1 or more is
 * floored; anything else is 1. */
function traceDepth(depth: unknown): number {
  if (depth === 'all' || depth === 'full') return Number.POSITIVE_INFINITY;
  return typeof depth === 'number' && Number.isFinite(depth) && depth >= 1 ? Math.floor(depth) : 1;
}

/** `graft_trace_calls`'s direction: absent (or null, which some clients send for
 * an omitted field) is "in"; anything outside the schema's enum is refused, as
 * the CLI's `--direction` is, rather than read as "in". */
function traceDirection(direction: unknown): Direction | null {
  if (direction === undefined || direction === null) return 'in';
  return direction === 'in' || direction === 'out' ? direction : null;
}

const badDirectionText = (direction: unknown): string =>
  `graft_trace_calls: direction must be "in" or "out", got ${JSON.stringify(direction)}`;

function unknownSymbolText(query: string): string {
  return `no symbol "${query}" in the graph — check spelling or run \`${cmd('graft build')}\``;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'graft_find_code',
    description:
      'Query the repo context graph in plain words. Returns ranked nodes with exact file:line spans and the relevant source inlined — usually the full answer, no file reads needed.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'what you want to understand, in plain words' },
        limit: { type: 'number', description: 'max results (default 5)' },
        full: {
          type: 'boolean',
          description: 'inline whole definition spans instead of the default ≤8-line crux excerpts',
        },
        in: {
          type: 'string',
          description: 'narrow to nodes under this path prefix, filtered before scoring (segment-aware, like scopeOf); from a folder of several repositories, begin with the repository folder',
        },
        max_tokens: { // nosemgrep -- the name of the tool's token budget argument, not a credential
          type: 'integer',
          minimum: 1,
          description: 'fit the answer body to about this many tokens: the top hit whole if it fits, later hits folded to signature and call lines, then pointers only; a footer counts what was folded or left out. Fills up to the budget, so it can cost more than no budget; below about 100 the first pointer alone may not fit',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'graft_file_api',
    description:
      "Signatures-only view of one file — every definition's signature + line span, ~10× cheaper than reading the file ($0, no LLM).",
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'repo-relative path (or unique basename) of the file; from a folder of several repositories, begin with the repository folder, e.g. api/src/index.ts' },
      },
      required: ['file'],
    },
  },
  {
    name: 'graft_check_freshness',
    description: 'Report whether the committed graph is in sync with the code (drift check).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'graft_trace_calls',
    description:
      'Structural edges for a symbol, over call/reference/import/implements/extends ($0, no LLM). Defaults to direct callers (who depends on it). Set direction:"out" for callees (what it calls); set depth>1 (or depth:"all" for the full closure) to walk transitively for the full blast radius — every source that breaks if it changes. Run before a multi-file refactor to find ALL affected files.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'bare name, qualified (Class.method), package-qualified (pkg.Fn), or a node id (path#symbol, or its tail from a path segment; no fallback to the last segment); a file path also works' },
        direction: {
          type: 'string',
          enum: ['in', 'out'],
          description: '"in" (default) = callers/dependents; "out" = callees/dependencies',
        },
        depth: { description: 'transitive walk depth for blast radius (default 1 = direct edges only); pass "all" for the full connected closure — every source that would be affected' },
        in: { type: 'string', description: 'narrow matches to nodes at or under this repo-relative path prefix, e.g. server/src; from a folder of several repositories, begin with the repository folder, e.g. api/server/src' },
        provenance: { type: 'boolean', description: 'when true, tag every edge as EXTRACTED or INFERRED and rate multi-hop paths by their weakest hop' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'graft_find_all',
    description:
      'Regex search over the graph\'s indexed files, hits grouped by innermost enclosing symbol and ranked by incoming-edge count (coupling) — which hit matters, not just where it is.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'regex pattern (or literal string with fixed: true)' },
        in: { type: 'string', description: 'narrow to files at or under this repo-relative path prefix, e.g. server/src; from a folder of several repositories, begin with the repository folder, e.g. api/server/src' },
        ignore_case: { type: 'boolean', description: 'case-insensitive match' },
        fixed: { type: 'boolean', description: 'treat pattern as a literal string, not a regex' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'graft_repo_map',
    description:
      'Token-budgeted repo orientation: directory clusters, per-directory hubs and global hotspots computed purely from the wiring graph ($0, no LLM). Set mode:"hubs" for a compact PageRank and connectivity god-node summary.',
    inputSchema: {
      type: 'object',
      properties: {
        max_dirs: { type: 'number', description: 'max directory entries shown, rest counted into dropped (default 16)' },
        mode: { type: 'string', enum: ['map', 'hubs'], description: '"map" (default) = directory clusters and hotspots; "hubs" = top PageRank/connectivity god-node summary' },
        limit: { type: 'number', description: 'for mode:"hubs", max hub symbols shown (1..100, default 15)' },
        in: { type: 'string', description: 'for mode:"hubs", narrow to symbols at or under this repo-relative path prefix' },
      },
    },
  },
];

/** When the MCP server is rooted at a workspace parent, every tool routes
 * through the workspace — ask/callers/grep/map/check federate across children,
 * and `graft_file_api` routes by child path prefix. Returns null for unknown
 * tool names so the caller falls through to the normal error path. */
async function callWorkspaceTool(
  root: string,
  dirOverride: string | undefined,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean } | null> {
  switch (name) {
    case 'graft_find_code': {
      const query = String(args.query ?? '');
      if (!query) return { text: 'graft_find_code requires a query', isError: true };
      const limit = typeof args.limit === 'number' ? args.limit : 5;
      const inArg = typeof args.in === 'string' && args.in ? args.in : undefined;
      const maxTokens = args.max_tokens === undefined || args.max_tokens === null ? undefined : parseMaxTokens(args.max_tokens);
      if (typeof maxTokens === 'string') return { text: `graft_find_code: ${maxTokens}`, isError: true };
      const r = federateAsk(root, dirOverride, query, { limit, source: true, full: args.full === true || maxTokens !== undefined, in: inArg });
      return { text: maxTokens === undefined ? formatAsk(r) : budgetAsk(r, maxTokens).text, isError: false };
    }
    case 'graft_trace_calls': {
      if (args.provenance === true) {
        return { text: 'graft_trace_calls: provenance is not supported on a workspace parent; run it inside a child repository', isError: true };
      }
      const symbol = String(args.symbol ?? args.file ?? '');
      if (!symbol) return { text: 'graft_trace_calls requires a symbol', isError: true };
      const direction = traceDirection(args.direction);
      if (!direction) return { text: badDirectionText(args.direction), isError: true };
      const { text, found } = federateCallers(root, dirOverride, symbol, {
        direction,
        depth: traceDepth(args.depth),
        in: typeof args.in === 'string' && args.in ? args.in : undefined,
      });
      return { text, isError: !found };
    }
    case 'graft_find_all': {
      const pattern = String(args.pattern ?? '');
      if (!pattern) return { text: 'graft_find_all requires a pattern', isError: true };
      const { result, coverage } = federateGrep(root, dirOverride, pattern, {
        ignoreCase: typeof args.ignore_case === 'boolean' ? args.ignore_case : undefined,
        fixed: typeof args.fixed === 'boolean' ? args.fixed : undefined,
        in: typeof args.in === 'string' && args.in ? args.in : undefined,
      });
      const text = result.totalHits === 0 ? zeroHitNote(result) : formatGrepResult(result);
      return { text: coverage ? `${text}\n${coverage}` : text, isError: false };
    }
    case 'graft_repo_map': {
      if (args.mode === 'hubs' || (args.mode !== undefined && args.mode !== 'map')) {
        return { text: `graft_repo_map: mode "${String(args.mode)}" is not supported on a workspace parent; run it inside a child repository`, isError: true };
      }
      const maxDirs = typeof args.max_dirs === 'number' && Number.isFinite(args.max_dirs) && args.max_dirs > 0 ? args.max_dirs : undefined;
      return { text: federateMap(root, dirOverride, { maxDirs }), isError: false };
    }
    case 'graft_file_api': {
      const file = String(args.file ?? '');
      if (!file) return { text: 'graft_file_api requires a file', isError: true };
      const r = federateSkeleton(root, dirOverride, file);
      return { text: formatSkeleton(r), isError: !r.entries.length && !!r.note };
    }
    case 'graft_check_freshness': {
      const { text } = await federateCheck(root, dirOverride);
      return { text, isError: false };
    }
    default:
      return null;
  }
}

/** Tools whose whole job is to REPORT drift. Rebuilding first would make
 * `graft_check_freshness` answer about a graph it just fixed, i.e. always "OK". */
const NO_REFRESH_TOOLS = new Set(['graft_check_freshness']);

/** A clean graph may intentionally omit supported languages. Keep that scope
 * visible on every answer, including zero hits, without changing unfiltered replies. */
function extensionScopeNote(root: string, override?: string, children?: string[]): string | null {
  const scopes = children
    ? children.map((child) => ({ label: `${child}/: `, outDir: contextDirFor(join(root, child)) }))
    : [{ label: '', outDir: contextDirFor(root, override) }];
  const graphs = scopes.map((scope) => ({ ...scope, graph: loadGraphCached(scope.outDir) }));
  if (!graphs.some(({ graph }) => graph?.meta?.extensions?.length)) return null;
  const selections = graphs.map(({ label, graph }) =>
    label + (graph?.meta?.extensions?.join(', ') || (graph ? 'all supported' : 'not built')));
  return `Indexed extensions: ${selections.join('; ')}. Use ordinary source search for files outside these selections.`;
}

/**
 * The pre-0.8.1 tool names, still accepted, live in the dependency-free
 * `tool-names.ts` (shared with the engine-free session hooks). The names were the
 * reason for renaming: when a host defers graft's schemas it shows the model the
 * *names alone* — no descriptions — so `graft_ask` had to compete with `Grep` on
 * 9 characters. The new names say what they do; the aliases keep old callers
 * (skills, saved prompts, notes) from 404-ing. Re-exported here so existing
 * importers of `canonicalToolName` from this module keep working.
 */
export { canonicalToolName };

export async function callTool(
  root: string,
  requestedName: string,
  args: Record<string, unknown>,
  dirOverride?: string,
): Promise<{ text: string; isError: boolean }> {
  try {
    const name = canonicalToolName(requestedName);
    const ws = loadWorkspace(root, dirOverride); // a linked child is refused, not answered from the parent
    // Freshness first: an answer that cites file:line has to be about the code as
    // it is right now, including edits nobody has committed (or even saved through
    // this agent). ~3ms when nothing moved; a structural, $0 rebuild when it did.
    // Same reason as the CLI's `noteQuery`: price this session's tokens once,
    // here, so the formatters downstream can put a dollar figure in the nudge.
    setInputRate(sessionInputRate(root));
    // Every answer from a graph opens with its freshness, so an agent can tell an
    // answer about the working tree from one about an older build.
    let stamp: string | null = null;
    let note: string | null = null;
    if (!NO_REFRESH_TOOLS.has(name)) {
      const r = ws
        ? await ensureFreshChildren(root, ws.children, { contextDir: dirOverride })
        : await ensureFreshGraph(root, { contextDir: dirOverride });
      stamp = indexLine(r.index);
      note = refreshNote(r);
    }
    const fed = ws ? await callWorkspaceTool(root, dirOverride, name, args) : null;
    const res = fed ?? (await callSingleTool(root, name, args, dirOverride));
    const notes = [res.isError && !stamp?.startsWith("index: stale") ? null : stamp, note, extensionScopeNote(root, dirOverride, ws?.children)].filter(Boolean);
    return notes.length ? { ...res, text: `${notes.join('\n')}\n${res.text}` } : res;
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
}

/** The single-graph path: every tool, answered from one repo's graph. */
async function callSingleTool(
  root: string,
  name: string,
  args: Record<string, unknown>,
  dirOverride?: string,
): Promise<{ text: string; isError: boolean }> {
  switch (name) {
      case 'graft_find_code': {
        const query = String(args.query ?? '');
        if (!query) return { text: 'graft_find_code requires a query', isError: true };
        const limit = typeof args.limit === 'number' ? args.limit : 5;
        const maxTokens = args.max_tokens === undefined || args.max_tokens === null ? undefined : parseMaxTokens(args.max_tokens);
        if (typeof maxTokens === 'string') return { text: `graft_find_code: ${maxTokens}`, isError: true };
        const engine = new Graft({ contextDir: dirOverride });
        const inArg = typeof args.in === 'string' && args.in ? args.in : undefined;
        const r = engine.ask(root, query, { limit, source: true, full: args.full === true || maxTokens !== undefined, in: inArg });
        // Same event the CLI's `ask` reports: the learnings shown and the tokens saved.
        // One render serves both the answer and the saving the event reports.
        const fitted = maxTokens === undefined ? undefined : budgetAsk(r, maxTokens);
        const { text, savedTokens } = fitted ?? formatAskWithSaved(r);
        recordLookup(fitted?.result ?? r, root, undefined, savedTokens);
        return { text, isError: false };
      }
      case 'graft_file_api': {
        const file = String(args.file ?? '');
        if (!file) return { text: 'graft_file_api requires a file', isError: true };
        const r = skeleton(root, file, { contextDir: dirOverride });
        return { text: formatSkeleton(r), isError: !r.entries.length && !!r.note };
      }
      case 'graft_check_freshness': {
        const engine = new Graft({ contextDir: dirOverride });
        const r = engine.check(root);
        const g = await engine.checkGraph(root);
        const parts = [formatCheckReport(r)];
        if (!g.missing) parts.push(formatGraphCheckReport(g));
        return { text: parts.join('\n\n'), isError: false };
      }
      case 'graft_trace_calls': {
        // One tool covers callers (direction:in, the default), callees
        // (direction:out), and blast radius (depth>1). edgeWalk handles the
        // file-seed aggregation that the old graft_blast_radius did: for a
        // file at depth>1 it walks the file node AND every symbol defined in
        // it, so dependents that call into a symbol (targeting the SYMBOL id,
        // never the FILE id) aren't silently dropped.
        const symbol = String(args.symbol ?? args.file ?? '');
        if (!symbol) return { text: 'graft_trace_calls requires a symbol', isError: true };
        const direction = traceDirection(args.direction);
        if (!direction) return { text: badDirectionText(args.direction), isError: true };
        const w = loadGraphCached(contextDirFor(root, dirOverride));
        if (!w) return { text: noGraph(), isError: true };
        const inOpt = typeof args.in === 'string' && args.in ? { in: args.in } : {};
        const matches = resolveSymbol(w, symbol, inOpt);
        if (matches.length === 0) {
          const unresolved = unresolvedNoteFor(w, 'in', symbol);
          return { text: unresolved ? `${unresolved.trim()}\n${noSymbolText(w, symbol) ?? unknownSymbolText(symbol)}` : unknownSymbolText(symbol), isError: true };
        }
        const depth = traceDepth(args.depth);
        const results = matches.map((m) => ({ symbol: m, hits: edgeWalk(w, m, direction, depth, { provenance: args.provenance === true }) }));
        if (args.provenance === true) {
          const text = formatProvenanceText({
            direction,
            showDepth: depth > 1,
            results,
            unresolvedNote: (symName) => unresolvedNoteFor(w, direction, symName),
            saved: callersSavings(w, results),
          });
          return { text, isError: false };
        }
        const body = callerBlocks(w, direction, depth > 1, results).join('\n\n');
        const text = withSavings(body, callersSavings(w, results));
        return { text, isError: false };
      }
      case 'graft_find_all': {
        const pattern = String(args.pattern ?? '');
        if (!pattern) return { text: 'graft_find_all requires a pattern', isError: true };
        const w = loadGraphCached(contextDirFor(root, dirOverride));
        if (!w) return { text: noGraph(), isError: true };
        const result = grepGraph(w, root, pattern, {
          ignoreCase: typeof args.ignore_case === 'boolean' ? args.ignore_case : undefined,
          fixed: typeof args.fixed === 'boolean' ? args.fixed : undefined,
          in: typeof args.in === 'string' && args.in ? args.in : undefined,
        });
        if (result.totalHits === 0) return { text: zeroHitNote(result, ignoredCode(root)), isError: false };
        return { text: formatGrepResult(result), isError: false };
      }
      case 'graft_repo_map': {
        const w = loadGraphCached(contextDirFor(root, dirOverride));
        if (!w) return { text: noGraph(), isError: true };
        if (args.mode === 'hubs') {
          const limit = args.limit === undefined ? undefined : parseHubLimit(typeof args.limit === 'number' || typeof args.limit === 'string' ? args.limit : String(args.limit));
          const inArg = typeof args.in === 'string' && args.in ? args.in : undefined;
          const hubs = computeHubs(w, { limit, in: inArg });
          return { text: formatHubsText(hubs), isError: false };
        }
        const maxDirs = typeof args.max_dirs === 'number' && Number.isFinite(args.max_dirs) && args.max_dirs > 0 ? args.max_dirs : undefined;
        const map = buildRepoMap(w, { maxDirs });
        return { text: formatRepoMap(map), isError: false };
      }
    default:
      return { text: `unknown tool: ${name}`, isError: true };
  }
}
