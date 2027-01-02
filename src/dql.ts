import { types as utilTypes } from "node:util";
import { hasCustomToJsonBehaviour } from "./mcp-result.js";
import { foldTag, lookupFoldedKey, nfcLower } from "./name-fold.js";
import type { FileEntry, Vault } from "./vault.js";
import { compileLikeTokens, matchWildcardTokens } from "./wildcard-match.js";

/**
 * The `FROM` clause of a parsed DQL query. `"all"` means scan every note;
 * `"folder"` restricts to a vault-relative subtree; `"tag"` restricts to
 * notes carrying the given tag (frontmatter or inline).
 */
export type Source = { type: "all" } | { type: "folder"; path: string } | { type: "tag"; tag: string };

/** Supported predicate operators in a DQL `WHERE` clause. `like` uses
 *  SQL-LIKE-style `*` wildcards (case-insensitive). */
export type Op = "=" | "!=" | "contains" | "like";

/** A single `WHERE` predicate (`field op value`). */
export interface Predicate {
  /** Field path — either a `file.*` virtual field or a frontmatter key. */
  field: string;
  /** Operator. See {@link Op}. */
  op: Op;
  /** RHS literal. Coerced at parse time: bare numbers → number, `true`/`false`
   *  → boolean, `null` → null, quoted strings → string, bare ident → string. */
  value: string | number | boolean | null;
}

/** A WHERE clause is a disjunction of conjunctions: (A AND B) OR (C AND D). */
export type WhereGroups = Predicate[][];

/**
 * Fully parsed Dataview-Query-Language (DQL) query, ready for
 * {@link runDql}.
 */
export interface DataviewQuery {
  /** Result shape: `LIST` returns one row per note; `TABLE` returns named columns. */
  kind: "LIST" | "TABLE";
  /** Column expressions (TABLE only). Empty for LIST. */
  columns: string[];
  /** Source restriction — see {@link Source}. */
  source: Source;
  /** Disjunction-of-conjunctions WHERE clause. Empty array means no filter. */
  where: WhereGroups;
  /** Optional sort spec. Default is unsorted (source order). */
  sort?: { field: string; dir: "ASC" | "DESC" };
  /** Optional row cap. Falls back to {@link DEFAULT_DQL_ROW_LIMIT} when undefined. */
  limit?: number;
}

/** Thrown by {@link parseDql} when input is not a valid DQL query.
 *  Error message describes the failure point. */
export class DqlParseError extends Error {}

const KEYWORDS = ["FROM", "WHERE", "SORT", "LIMIT"];

/**
 * Parse a Dataview-Query-Language string into a {@link DataviewQuery}.
 * Supports `LIST` / `TABLE` queries with `FROM`, `WHERE`, `SORT`, `LIMIT`
 * clauses. WHERE supports `AND` / `OR` and the {@link Op} operators.
 *
 * Quoted strings are recognized via a simple quote-aware tokenizer so
 * folder names with spaces or operator keywords survive.
 *
 * @param input - Raw DQL text. Whitespace-only input throws.
 * @returns Parsed query ready for {@link runDql}.
 * @throws {DqlParseError} On syntax errors (with a message pointing at the failing clause).
 * @example
 * ```ts
 * const q = parseDql('TABLE file.name FROM "Inbox" WHERE status = "open" SORT mtime DESC LIMIT 10');
 * q.kind;    // "TABLE"
 * q.columns; // ["file.name"]
 * q.source;  // { type: "folder", path: "Inbox" }
 * ```
 */
/**
 * Max DQL query length (chars). v3.10.0-rc.57 (DQL-PARSE-QUADRATIC-DOS) — the
 * `obsidian_dataview_query` tool is always-registered and read-only (no CLI gate),
 * so an unbounded query string fed to the char-by-char clause tokenizer is a
 * main-event-loop CPU-DoS reachable by any serve-http client. This boundary cap
 * (mirroring {@link MAX_LIKE_PATTERN_LEN} / `MAX_QUESTION_PATTERN_LEN`) bounds the
 * input so even a superlinear parser stage stays trivial; the tokenizer is also
 * linearized (no whole-tail `slice`/`toUpperCase` per position).
 */
export const MAX_DQL_QUERY_LEN = 4096;
/** Hard upper bound for explicit and programmatic DQL result row limits. */
export const MAX_DQL_ROW_LIMIT = 1000;
const MAX_DQL_COLUMNS = 64;
const MAX_DQL_SCAN_FILES = 50_000;
const MAX_DQL_VISITED_ENTRIES = 200_000;
const MAX_DQL_SCAN_UTF8_BYTES = 64 * 1024 * 1024;
const MAX_DQL_RESPONSE_UTF8_BYTES = 8 * 1024 * 1024;
const MAX_DQL_RESPONSE_NODES = 100_000;
const MAX_DQL_ROW_UTF8_BYTES = 256 * 1024;
const MAX_DQL_ROW_NODES = 10_000;
const MAX_DQL_VALUE_DEPTH = 32;

export function parseDql(input: string): DataviewQuery {
  // v3.10.0-rc.57 (DQL-PARSE-QUADRATIC-DOS) — fail-closed length cap at the shared
  // sink (defense-in-depth past the zod `.max()` at the tool boundary).
  if (input.length > MAX_DQL_QUERY_LEN) {
    throw new DqlParseError(`Query too long (${input.length} > ${MAX_DQL_QUERY_LEN} chars)`);
  }
  // No global whitespace collapse here — splitClauses is quote-aware and would
  // otherwise see post-collapsed quoted strings, which silently mangles real
  // folder names and frontmatter values containing repeated whitespace.
  const trimmed = input.trim();
  if (!trimmed) throw new DqlParseError("Empty query");

  const kindMatch = /^(LIST|TABLE)\b\s*(.*)$/i.exec(trimmed);
  if (!kindMatch || kindMatch[1] === undefined) throw new DqlParseError("Query must start with LIST or TABLE");
  const kind = kindMatch[1].toUpperCase() as "LIST" | "TABLE";
  const rest = kindMatch[2] ?? "";

  const clauses = splitClauses(rest);

  const columnsRaw = clauses.head;
  const columns: string[] =
    kind === "TABLE"
      ? columnsRaw
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean)
      : [];

  if (columns.length > MAX_DQL_COLUMNS) {
    throw new DqlParseError(`TABLE has too many columns (${columns.length} > ${MAX_DQL_COLUMNS})`);
  }

  if (kind === "LIST" && columnsRaw.trim()) {
    throw new DqlParseError(`LIST does not take columns: got "${columnsRaw}"`);
  }

  const source = parseSource(clauses.from ?? "");
  const where = clauses.where ? parseWhere(clauses.where) : [];
  const sort = clauses.sort ? parseSort(clauses.sort) : undefined;
  const limit = clauses.limit !== undefined ? parseLimit(clauses.limit) : undefined;

  return { kind, columns, source, where, sort, limit };
}

interface Clauses {
  head: string;
  from?: string;
  where?: string;
  sort?: string;
  limit?: string;
}

function splitClauses(input: string): Clauses {
  const out: Clauses = { head: "" };
  const parts: Array<{ kw: string | "HEAD"; content: string }> = [{ kw: "HEAD", content: "" }];
  let lastEnd = 0;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"') {
      i++;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < input.length) i++;
        i++;
      }
      i++;
      continue;
    }
    const prev = i > 0 ? input[i - 1] : undefined;
    if (i === 0 || (prev !== undefined && /\s/.test(prev))) {
      // v3.10.0-rc.57 (DQL-PARSE-QUADRATIC-DOS) — fixed-length compare per keyword
      // (slice ≤ keyword length), NOT `input.slice(i).toUpperCase()` which re-allocated
      // + upcased the whole tail per whitespace boundary → O(n²). KEYWORDS are uppercase.
      const matched = KEYWORDS.find((k) => {
        if (input.length - i < k.length) return false;
        if (input.slice(i, i + k.length).toUpperCase() !== k) return false;
        const after = input[i + k.length];
        return after === undefined || /\s/.test(after);
      });
      if (matched) {
        const tail = parts[parts.length - 1];
        if (tail) tail.content = input.slice(lastEnd, i).trim();
        parts.push({ kw: matched, content: "" });
        i += matched.length;
        lastEnd = i;
        continue;
      }
    }
    i++;
  }
  const last = parts[parts.length - 1];
  if (last) last.content = input.slice(lastEnd).trim();
  for (const p of parts) {
    if (p.kw === "HEAD") out.head = p.content;
    else if (p.kw === "FROM") out.from = p.content;
    else if (p.kw === "WHERE") out.where = p.content;
    else if (p.kw === "SORT") out.sort = p.content;
    else if (p.kw === "LIMIT") out.limit = p.content;
  }
  return out;
}

function parseSource(raw: string): Source {
  const s = raw.trim();
  if (!s) return { type: "all" };
  const strMatch = /^"([^"]*)"$/.exec(s);
  if (strMatch && strMatch[1] !== undefined) {
    if (!strMatch[1]) throw new DqlParseError(`FROM "" is not allowed; omit the FROM clause to scan the whole vault`);
    return { type: "folder", path: strMatch[1] };
  }
  if (s.startsWith("#")) {
    const tag = s.slice(1).trim();
    if (!tag) throw new DqlParseError(`FROM # requires a tag name (e.g. FROM #idea)`);
    return { type: "tag", tag };
  }
  throw new DqlParseError(`Unsupported FROM source: ${raw}. Use "folder" or #tag.`);
}

function parseWhere(raw: string): WhereGroups {
  const orClauses = splitOnKeyword(raw, "OR");
  if (orClauses.length === 0) throw new DqlParseError(`WHERE clause is empty`);
  const groups: WhereGroups = [];
  for (const orClause of orClauses) {
    if (!orClause.trim()) {
      throw new DqlParseError(`WHERE has an empty OR group — check for trailing or duplicated OR`);
    }
    const andClauses = splitOnKeyword(orClause, "AND");
    if (andClauses.length === 0) {
      throw new DqlParseError(`WHERE has an empty AND group — check for trailing or duplicated AND`);
    }
    for (const ac of andClauses) {
      if (!ac.trim()) {
        throw new DqlParseError(`WHERE has an empty predicate — check for trailing or duplicated AND`);
      }
    }
    groups.push(andClauses.map(parsePredicate));
  }
  return groups;
}

function splitOnKeyword(input: string, keyword: string): string[] {
  const out: string[] = [];
  let last = 0;
  let i = 0;
  let foundAny = false;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"') {
      i++;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < input.length) i++;
        i++;
      }
      i++;
      continue;
    }
    const prev = i > 0 ? input[i - 1] : undefined;
    if (i === 0 || (prev !== undefined && /\s/.test(prev))) {
      const slice = input.slice(i, i + keyword.length).toUpperCase();
      const after = input[i + keyword.length];
      if (slice === keyword.toUpperCase() && (after === undefined || /\s/.test(after))) {
        out.push(input.slice(last, i).trim());
        i += keyword.length;
        last = i;
        foundAny = true;
        continue;
      }
    }
    i++;
  }
  // Always push the tail when we saw at least one separator — preserves trailing-empty so
  // validators upstream (parseWhere) can detect malformed `... OR` / `... AND` queries.
  // When no separator was found at all and the whole thing trims to empty, return [].
  const tail = input.slice(last).trim();
  if (foundAny || tail) out.push(tail);
  return out;
}

function parsePredicate(raw: string): Predicate {
  const m = /^([\w.]+)\s*(=|!=|contains|like)\s*(.+)$/i.exec(raw.trim());
  if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined) {
    throw new DqlParseError(`Cannot parse predicate: ${raw}`);
  }
  return {
    field: m[1],
    op: m[2].toLowerCase() as Op,
    value: parseValue(m[3].trim())
  };
}

function parseValue(raw: string): string | number | boolean | null {
  // v3.10.0-rc.69 (round-3 re-sweep, NFC) — NFC-normalize string literals so a predicate value
  // (user-authored, NFC) matches a `file.name`/`file.path` projection that is filesystem-derived
  // (NFD, as a filesystem can return it). Without this, `WHERE file.name = "Café"` silently returned zero rows for
  // an accented note. The comparators handle CASE (looseEq/contains lowercase, `like` uses `iu`),
  // so only Unicode form needs normalizing here — matching the projection's `.normalize("NFC")`.
  const strMatch = /^"([^"]*)"$/.exec(raw);
  if (strMatch && strMatch[1] !== undefined) return strMatch[1].normalize("NFC");
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw new DqlParseError(`Numeric literal is outside the finite range: ${raw}`);
    return parsed;
  }
  return raw.normalize("NFC");
}

function parseSort(raw: string): { field: string; dir: "ASC" | "DESC" } {
  const m = /^([\w.]+)(?:\s+(ASC|DESC))?$/i.exec(raw.trim());
  if (!m || m[1] === undefined) throw new DqlParseError(`Cannot parse SORT: ${raw}`);
  return { field: m[1], dir: (m[2]?.toUpperCase() as "ASC" | "DESC") ?? "ASC" };
}

function parseLimit(raw: string): number {
  const spelling = raw.trim();
  if (!/^[1-9][0-9]*$/u.test(spelling)) {
    throw new DqlParseError(`Invalid LIMIT: ${raw} (canonical positive decimal required)`);
  }
  const n = Number(spelling);
  if (!Number.isSafeInteger(n) || n > MAX_DQL_ROW_LIMIT) {
    throw new DqlParseError(`Invalid LIMIT: ${raw} (maximum ${MAX_DQL_ROW_LIMIT})`);
  }
  return n;
}

interface RetainedRow {
  values: Record<string, unknown>;
  sortValue: string | number | boolean | null;
  ordinal: number;
  utf8Bytes: number;
  nodes: number;
}

function jsonStringUtf8Bytes(value: string, maximum: number): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    let additional: number;
    if (code === 0x22 || code === 0x5c || [0x08, 0x09, 0x0a, 0x0c, 0x0d].includes(code)) {
      additional = 2;
    } else if (code <= 0x1f) {
      additional = 6;
    } else if (code <= 0x7f) {
      additional = 1;
    } else if (code <= 0x7ff) {
      additional = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        additional = 4;
        index += 1;
      } else {
        additional = 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      additional = 6;
    } else {
      additional = 3;
    }
    if (additional > maximum - bytes) throw new RangeError("DQL projection exceeds its UTF-8 byte budget");
    bytes += additional;
  }
  return bytes;
}

function cloneDqlProjection(
  root: unknown,
  limits: Readonly<{ maxUtf8Bytes: number; maxNodes: number; maxDepth: number }>
): { value: Record<string, unknown>; utf8Bytes: number; nodes: number } {
  let utf8Bytes = 0;
  let nodes = 0;
  const active = new WeakSet<object>();
  const addBytes = (additional: number): void => {
    if (!Number.isSafeInteger(additional) || additional < 0 || additional > limits.maxUtf8Bytes - utf8Bytes) {
      throw new RangeError("DQL projection exceeds its UTF-8 byte budget");
    }
    utf8Bytes += additional;
  };
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > limits.maxDepth) throw new RangeError(`DQL projection exceeds depth ${limits.maxDepth}`);
    if (nodes >= limits.maxNodes) throw new RangeError(`DQL projection exceeds ${limits.maxNodes} nodes`);
    nodes += 1;
    if (value === null) {
      addBytes(4);
      return null;
    }
    if (typeof value === "string") {
      addBytes(jsonStringUtf8Bytes(value, limits.maxUtf8Bytes - utf8Bytes));
      return value;
    }
    if (typeof value === "boolean") {
      addBytes(value ? 4 : 5);
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new TypeError("DQL projection contains a non-finite number");
      addBytes(String(value).length);
      return value;
    }
    if (typeof value !== "object") throw new TypeError(`DQL projection contains unsupported ${typeof value}`);
    if (utilTypes.isProxy(value)) throw new TypeError("DQL projection contains a Proxy");
    if (active.has(value)) throw new TypeError("DQL projection contains a YAML alias cycle");
    // A1-06 — an own `toJSON` is custom JSON behaviour only when it is an accessor or a function; a
    // data property of that name is ordinary frontmatter data. An array that carries one stays rejected.
    const arrayToJson = Array.isArray(value) && Object.hasOwn(value, "toJSON");
    const customToJson = hasCustomToJsonBehaviour(value) || arrayToJson;
    if (Object.getOwnPropertySymbols(value).length > 0 || customToJson) {
      throw new TypeError("DQL projection contains custom JSON behavior");
    }
    active.add(value);
    try {
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype)
          throw new TypeError("DQL projection contains an exotic array");
        if (value.length > limits.maxNodes - nodes) {
          throw new RangeError(`DQL projection exceeds ${limits.maxNodes} nodes`);
        }
        const clone: unknown[] = [];
        addBytes(1);
        for (let index = 0; index < value.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
            throw new TypeError("DQL projection contains a sparse or accessor-backed array");
          }
          if (index > 0) addBytes(1);
          clone.push(visit(descriptor.value, depth + 1));
        }
        for (const key of Object.keys(value)) {
          const index = Number(key);
          if (!Number.isSafeInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
            throw new TypeError("DQL projection contains a custom array property");
          }
        }
        addBytes(1);
        return clone;
      }

      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("DQL projection contains an exotic object");
      }
      const clone = Object.create(null) as Record<string, unknown>;
      addBytes(1);
      let index = 0;
      for (const key of Object.keys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
          throw new TypeError("DQL projection contains an accessor-backed object");
        }
        if (index > 0) addBytes(1);
        addBytes(jsonStringUtf8Bytes(key, limits.maxUtf8Bytes - utf8Bytes));
        addBytes(1);
        clone[key] = visit(descriptor.value, depth + 1);
        index += 1;
      }
      addBytes(1);
      return clone;
    } finally {
      active.delete(value);
    }
  };
  const value = visit(root, 1);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("DQL row projection must be an object");
  }
  return { value: value as Record<string, unknown>, utf8Bytes, nodes };
}

function admitDqlSortValue(value: unknown): string | number | boolean | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new TypeError("DQL SORT fields must resolve to a finite scalar or null");
}

function compareRetainedRows(
  left: Pick<RetainedRow, "sortValue" | "ordinal">,
  right: Pick<RetainedRow, "sortValue" | "ordinal">,
  direction: "ASC" | "DESC"
): number {
  const byValue = compare(left.sortValue, right.sortValue) * (direction === "ASC" ? 1 : -1);
  return byValue !== 0 ? byValue : left.ordinal - right.ordinal;
}

function pushWorstFirstHeap(heap: RetainedRow[], row: RetainedRow, direction: "ASC" | "DESC"): void {
  heap.push(row);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    const parentRow = heap[parent];
    const childRow = heap[index];
    if (!parentRow || !childRow || compareRetainedRows(childRow, parentRow, direction) <= 0) break;
    heap[parent] = childRow;
    heap[index] = parentRow;
    index = parent;
  }
}

function replaceWorstHeapRoot(heap: RetainedRow[], row: RetainedRow, direction: "ASC" | "DESC"): RetainedRow {
  const removed = heap[0];
  if (!removed) throw new Error("DQL top-K heap is unexpectedly empty");
  heap[0] = row;
  let index = 0;
  for (;;) {
    const left = index * 2 + 1;
    const right = left + 1;
    let worst = index;
    if (
      heap[left] &&
      heap[worst] &&
      compareRetainedRows(heap[left] as RetainedRow, heap[worst] as RetainedRow, direction) > 0
    ) {
      worst = left;
    }
    if (
      heap[right] &&
      heap[worst] &&
      compareRetainedRows(heap[right] as RetainedRow, heap[worst] as RetainedRow, direction) > 0
    ) {
      worst = right;
    }
    if (worst === index) break;
    const current = heap[index] as RetainedRow;
    heap[index] = heap[worst] as RetainedRow;
    heap[worst] = current;
    index = worst;
  }
  return removed;
}

/**
 * Default row cap for {@link runDql} when the query has no `LIMIT` clause.
 * Prevents accidental "TABLE FROM" returning thousands of rows on a
 * large vault.
 */
export const DEFAULT_DQL_ROW_LIMIT = 1000;

/**
 * Execute a parsed DQL query against a vault. Iterates the source
 * restriction, evaluates the WHERE filter per note, sorts (if requested),
 * and applies the row cap. Each result row carries `file.path`,
 * `file.name`, `file.mtime` plus any TABLE-requested columns.
 *
 * @param vault - The vault to query.
 * @param query - Parsed query (from {@link parseDql}).
 * @param opts - Optional overrides; `defaultLimit` replaces
 *   {@link DEFAULT_DQL_ROW_LIMIT} when the query has no `LIMIT`.
 * @returns Result rows in sort order (or source order when unsorted),
 *   truncated to the limit.
 * @example
 * ```ts
 * const q = parseDql('LIST FROM "Inbox" WHERE status = "open"');
 * const rows = await runDql(vault, q);
 * for (const row of rows) console.log(row["file.path"]);
 * ```
 */
export async function runDql(
  vault: Vault,
  query: DataviewQuery,
  opts: { defaultLimit?: number } = {}
): Promise<Array<Record<string, unknown>>> {
  const defaultLimit = opts.defaultLimit ?? DEFAULT_DQL_ROW_LIMIT;
  if (!Number.isSafeInteger(defaultLimit) || defaultLimit < 1 || defaultLimit > MAX_DQL_ROW_LIMIT) {
    throw new TypeError(`defaultLimit must be a positive safe integer no greater than ${MAX_DQL_ROW_LIMIT}`);
  }
  const cap = query.limit ?? defaultLimit;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > MAX_DQL_ROW_LIMIT) {
    throw new TypeError(`DQL row limit must be a positive safe integer no greater than ${MAX_DQL_ROW_LIMIT}`);
  }
  if (query.kind !== "LIST" && query.kind !== "TABLE") throw new TypeError("DQL kind must be LIST or TABLE");
  if (!Array.isArray(query.columns) || query.columns.length > MAX_DQL_COLUMNS) {
    throw new TypeError(`DQL columns must be an array with at most ${MAX_DQL_COLUMNS} entries`);
  }
  if (query.sort && query.sort.dir !== "ASC" && query.sort.dir !== "DESC") {
    throw new TypeError("DQL sort direction must be ASC or DESC");
  }
  const folder = query.source.type === "folder" ? query.source.path : undefined;
  const listing = await vault.listFilesByExtensionsBounded(
    [".md"],
    MAX_DQL_SCAN_FILES,
    MAX_DQL_VISITED_ENTRIES,
    folder
  );
  if (!listing.complete) {
    throw new RangeError(
      `DQL source inventory is incomplete within ${MAX_DQL_SCAN_FILES} files / ${MAX_DQL_VISITED_ENTRIES} visited entries`
    );
  }
  const entries = listing.entries;
  // v3.11.0-rc.9 (audit re-verify) — NFC-fold the `FROM #tag` source filter too.
  // rc.8 NFC-fixed the WHERE-value comparators (looseEq/contains) but left this
  // dedicated source path on plain .toLowerCase(), so `FROM #café` silently missed
  // an NFD-stored tag while `WHERE file.tags contains "café"` matched it.
  const wantTag = query.source.type === "tag" ? foldTag(query.source.tag) : null;

  const rows: RetainedRow[] = [];
  let retainedUtf8Bytes = 0;
  let retainedNodes = 0;
  let scannedUtf8Bytes = 0;
  let ordinal = 0;
  for (const entry of entries) {
    const { content, parsed, mtimeMs } = await vault.readNoteUncached(entry.absPath, entry.mtimeMs);
    const contentBytes = Buffer.byteLength(content, "utf8");
    if (contentBytes > MAX_DQL_SCAN_UTF8_BYTES - scannedUtf8Bytes) {
      throw new RangeError(`DQL source content exceeds ${MAX_DQL_SCAN_UTF8_BYTES} aggregate UTF-8 bytes`);
    }
    scannedUtf8Bytes += contentBytes;
    if (wantTag && !parsed.tags.some((t) => foldTag(t) === wantTag)) continue;

    const fieldVal = (field: string) => resolveField(field, entry, parsed.frontmatter, parsed.tags, mtimeMs);
    if (!evalWhere(query.where, fieldVal)) continue;

    const sortValue = query.sort ? admitDqlSortValue(fieldVal(query.sort.field)) : null;
    const candidateOrdinal = ordinal;
    ordinal += 1;
    const worst = query.sort && rows.length >= cap ? rows[0] : undefined;
    if (
      query.sort &&
      worst &&
      compareRetainedRows({ sortValue, ordinal: candidateOrdinal }, worst, query.sort.dir) >= 0
    ) {
      continue;
    }

    const out = Object.assign(Object.create(null) as Record<string, unknown>, {
      // rc.69 — project the NFC-canonical name/path (consistent with the WHERE comparison above).
      "file.path": entry.relPath.normalize("NFC"),
      "file.name": stripMd(entry.basename).normalize("NFC"),
      "file.mtime": new Date(mtimeMs).toISOString()
    });
    if (query.kind === "TABLE") {
      for (const col of query.columns) {
        const value = fieldVal(col);
        if (value !== undefined) out[col] = value;
      }
    }
    const reusableBytes = worst?.utf8Bytes ?? 0;
    const reusableNodes = worst?.nodes ?? 0;
    const availableBytes = MAX_DQL_RESPONSE_UTF8_BYTES - (retainedUtf8Bytes - reusableBytes);
    const availableNodes = MAX_DQL_RESPONSE_NODES - (retainedNodes - reusableNodes);
    const projected = cloneDqlProjection(out, {
      maxUtf8Bytes: Math.min(MAX_DQL_ROW_UTF8_BYTES, availableBytes),
      maxNodes: Math.min(MAX_DQL_ROW_NODES, availableNodes),
      maxDepth: MAX_DQL_VALUE_DEPTH
    });
    const row: RetainedRow = {
      values: projected.value,
      sortValue,
      ordinal: candidateOrdinal,
      utf8Bytes: projected.utf8Bytes,
      nodes: projected.nodes
    };

    if (query.sort) {
      if (rows.length < cap) {
        pushWorstFirstHeap(rows, row, query.sort.dir);
        retainedUtf8Bytes += row.utf8Bytes;
        retainedNodes += row.nodes;
      } else {
        const removed = replaceWorstHeapRoot(rows, row, query.sort.dir);
        retainedUtf8Bytes += row.utf8Bytes - removed.utf8Bytes;
        retainedNodes += row.nodes - removed.nodes;
      }
    } else {
      rows.push(row);
      retainedUtf8Bytes += row.utf8Bytes;
      retainedNodes += row.nodes;
      if (rows.length >= cap) break;
    }
  }

  if (query.sort) rows.sort((left, right) => compareRetainedRows(left, right, query.sort?.dir ?? "ASC"));
  return rows.map((row) => row.values);
}

function evalWhere(where: WhereGroups, fieldVal: (field: string) => unknown): boolean {
  if (where.length === 0) return true;
  return where.some((group) => group.every((pred) => evalPredicate(pred, fieldVal(pred.field))));
}

function resolveField(
  field: string,
  entry: FileEntry,
  frontmatter: Record<string, unknown>,
  tags: string[],
  mtimeMs: number
): unknown {
  switch (field) {
    // v3.10.0-rc.69 (round-3 re-sweep, NFC) — NFC-normalize the filesystem-derived name/path
    // (NFD, as a filesystem can return it) so it compares equal to a NFC predicate literal (see parseValue). The
    // bases.ts `file.name ==` twin was folded in rc.46; this DQL sink was the missed sibling.
    case "file.name":
      return stripMd(entry.basename).normalize("NFC");
    case "file.path":
      return entry.relPath.normalize("NFC");
    case "file.mtime":
      return new Date(mtimeMs).toISOString();
    case "file.tags":
      return tags;
    default:
      // v3.11.0-rc.10 (H1) — case/NFC-insensitive frontmatter KEY resolution
      // (Dataview accesses fields by normalized name); rc.69 folded file.name/path
      // but the frontmatter key was still exact-string.
      return lookupFoldedKey(frontmatter, field).value;
  }
}

function evalPredicate(pred: Predicate, value: unknown): boolean {
  switch (pred.op) {
    case "=":
      if (Array.isArray(value)) return value.some((v) => looseEq(v, pred.value));
      return looseEq(value, pred.value);
    case "!=":
      if (Array.isArray(value)) return !value.some((v) => looseEq(v, pred.value));
      return !looseEq(value, pred.value);
    case "contains":
      if (Array.isArray(value)) {
        // Membership test (case-insensitive exact match) for arrays — matches
        // the Dataview convention. Substring matching on array elements (the
        // pre-v0.8 behavior) caused `file.tags contains "core"` to falsely
        // match a `core-team` tag.
        return value.some((v) => looseEq(v, pred.value));
      }
      if (typeof value === "string" && typeof pred.value === "string") {
        // Strings keep substring semantics — `title contains "draft"` is
        // typically what users want. v3.11.0-rc.8 (pre-promotion audit) — NFC-fold both
        // operands (see {@link nfcLower}) so an NFC literal matches an NFD-stored value.
        return nfcLower(value).includes(nfcLower(pred.value));
      }
      return false;
    case "like": {
      if (typeof pred.value !== "string") return false;
      const matcher = compileLike(pred.value);
      if (Array.isArray(value)) {
        return value.some((v) => typeof v === "string" && matcher.test(v));
      }
      if (typeof value === "string") return matcher.test(value);
      return false;
    }
  }
}

/**
 * Defensive cap on a DQL `like` pattern length (v3.9.0-rc.9 audit). Bounds the
 * tokenize + match work on an absurdly long user-supplied LIKE value from a
 * `.base` / DQL query. (Matching is already O(tokens × value.length) — see
 * {@link compileLike} — so this is a cheap secondary bound, not the ReDoS guard.)
 *
 * v3.10.0-rc.71 (post-rc.66 re-sweep, ReDoS class): the ReDoS guard is structural —
 * {@link compileLike} matches via a NON-backtracking DP ({@link matchWildcardTokens}),
 * NOT a `RegExp`. The pre-rc.71 {@link compileLike} compiled `*`→`.*` and (rc.63)
 * collapsed only ADJACENT `*` runs; a LIKE value with wildcards SEPARATED BY LITERALS
 * (`*a*a*…` → `^.*a.*a…$`) was still catastrophic (measured 110 s for `*a`×14), since
 * the catastrophe scales with the SUBJECT length and so cannot be bounded by any
 * wildcard count cap. The linear matcher removes the backtracking engine entirely.
 */
export const MAX_LIKE_PATTERN_LEN = 512;

/**
 * Compile a DQL `like` pattern into a NON-backtracking matcher (case-insensitive,
 * consistent with the file's other string ops which `.toLowerCase()`). `*` is the
 * only wildcard (any run of chars); see {@link compileLikeTokens} for the escape
 * rules (`\*` literal asterisk, etc.). The returned object exposes `.test(value)`
 * so call sites read like the old `likeToRegex(...).test(...)`.
 *
 * @internal exported for unit tests; not part of the package `exports` map.
 */
export function compileLike(pattern: string): { test(value: string): boolean } {
  if (pattern.length > MAX_LIKE_PATTERN_LEN) {
    throw new Error(`dql: LIKE pattern too long (${pattern.length} > ${MAX_LIKE_PATTERN_LEN} chars).`);
  }
  const tokens = compileLikeTokens(pattern);
  return { test: (value: string): boolean => matchWildcardTokens(tokens, value, { caseInsensitive: true }) };
}

function looseEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "string" && typeof b === "string") return nfcLower(a) === nfcLower(b);
  if (a == null || b == null) return false;
  return String(a) === String(b);
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

function stripMd(name: string): string {
  return name.replace(/\.md$/i, "");
}
