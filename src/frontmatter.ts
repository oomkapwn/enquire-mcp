// v3.10.0-rc.53 — minimal YAML-frontmatter parse/stringify, replacing gray-matter.
// v3.11.0-rc.6 — engine migrated js-yaml@4 → @5 (see DATES / MERGE KEYS / EMPTY INPUT below).
//
// WHY (rc.53): gray-matter@4.0.3 hard-binds js-yaml@3's `safeLoad`/`safeDump` at module load
// (`lib/engines.js`), so it could not run on a modern js-yaml — and js-yaml@3 (<=4.1.1) carried
// the merge-key quadratic-DoS advisory GHSA-h67p-54hq-rp68 with no v3 fix. To remove the
// vulnerable js-yaml from the tree we dropped gray-matter and parse frontmatter ourselves; the
// engine is now js-yaml@5 (`load`/`dump` safe-by-default, YAML 1.2 core — the v3 `safeLoad`/
// `safeDump` semantics).
//
// The stringify logic below is a port of gray-matter's default-delimiter behavior.  The
// structural reader is intentionally stricter: only a standalone `---` logical line opens
// or closes frontmatter.  It recognizes LF, CRLF, CR, U+2028, and U+2029 in one linear pass;
// prefix lines such as `---yaml`, `---trailing`, and `----` are ordinary body/YAML text.
//
// UNTOUCHED KEYS KEEP THEIR OWN LINES (A1-01 / GLM-01 / M4-NEW-01) — an ordinary `frontmatter_set`
// edit used to re-emit the WHOLE block from a canonical dump, so a key the edit never touched was
// silently rewritten: an unquoted integer beyond 2^53 lost its digits (`1234567890123456789` became
// `1234567890123456800`), a numeric scalar lost its spelling (`1.10` → `1.1`, `+79991234567` →
// `79991234567`, `0x1A` → `26`, `1e3` → `1000`), and YAML anchors/aliases lost the link between them
// (`left: *shared` and `right: *shared` became two independent copies).
// `stringifyFrontmatterPreservingUntouchedKeys` keeps every key whose value the edit does not change
// in the bytes the author wrote and re-serializes only the keys it changes; it refuses before any
// write when that preservation is impossible or cannot be verified.
//
// NOT byte-identical on SCALAR RESOLUTION for the keys an edit CHANGES (v3.10.0-rc.54 audit
// FM-1/SC-2; re-verified UNCHANGED on js-yaml@5 in rc.6): the engine is js-yaml@5 (YAML 1.2 core),
// whereas gray-matter used js-yaml@3 (YAML 1.1). They resolve some scalar shapes DIFFERENTLY from the
// old gray-matter behavior, so a `frontmatter_set` edit re-persists them per YAML 1.2 (identical on
// @4 and @5):
//   • bare octal `0755` → 755 (v3: 493)    • leading-zero `0888` → 888 (v3: "0888")
//   • sexagesimal `12:34:56` / `1:30` → string (v3: 45296 / 90 ints)
//   • underscore ints `1_000` → "1_000" string (v3: 1000)
// These are pinned in `tests/frontmatter.test.ts` as the documented contract, not silently
// re-asserted as "byte-identical".
//
// DATES — js-yaml@5 NO LONGER coerces to `Date` (v3.11.0-rc.6): a bare `created: 2026-01-15` OR an
// explicit `2026-01-15T00:00:00Z` now loads as a plain STRING (js-yaml@5 dropped the implicit
// YAML-1.1 `timestamp` type from its default schema). This ROOT-FIXES the rc.58
// FM-DATE-SILENT-MUTATION bug: under js-yaml@4 a bare date loaded as a midnight `Date` and a naive
// `dump` re-serialized it as `2026-01-15T00:00:00.000Z`, silently appending a time on any unrelated
// `frontmatter_set`. On @5 the date string round-trips FAITHFULLY — it re-emits as a quoted
// `'2026-01-15'` (same string value, no time appended, no information loss), and the rc.66
// midnight/timestamp COLLISION cannot occur (the two distinct strings stay distinct). The
// `normalizeDateOnly` helper below is therefore now DEFENSIVE-ONLY: it still demotes a midnight-UTC
// `Date` to `YYYY-MM-DD`, but `parseFrontmatter` no longer yields `Date`s, so it fires only if a
// CALLER passes a `Date` object directly (pinned by a direct-Date unit test in `frontmatter.test.ts`).
//
// MERGE KEYS (`<<`) — js-yaml@5 does NOT resolve them (YAML 1.2 core has no merge key); a literal
// `<<` is kept as a plain mapping key. This is exactly WHY GHSA-h67p-54hq-rp68 (the merge-key
// quadratic DoS) is gone at the ROOT in v5, not merely version-bumped. No enquire feature relies on
// merge-key resolution, so dropping it is a pure security gain.
//
// EMPTY INPUT — js-yaml@5 `load("")` / whitespace-only THROWS ("expected a document") where v4
// returned `undefined`. `parseFrontmatter` never calls `load` on an empty/whitespace/comment-only
// block (the `block !== ""` guard precedes the call); `bases.ts parseBase` guards an empty `.base`
// body explicitly.
//
// Scope vs gray-matter: we support ONLY the default `---` delimiter (Obsidian's
// frontmatter). Language tags (`---yaml`), custom delimiters, excerpts, sections, and a
// non-mapping top-level document (coerced to `{}`, gray-matter parity) are out of scope.
//
// TAB-INDENTED YAML (v3.10.0-rc.56 audit FM-3, verdict: NOT a regression): js-yaml@5
// throws "tab characters must not be used in indentation" — but the YAML spec FORBIDS
// tabs for indentation and js-yaml@3/@4 enforced this identically, so this is
// not a behavior change from the migration. On a throw, callers (`parseNote`) fall back
// to treating the whole file as body — the frontmatter TEXT is still indexed/searchable
// (no data loss), it just isn't parsed into structured `data`. Pinned in tests.
//
// COMMENTS (L4-07) — `stringifyFrontmatter` re-emits the whole block from a canonical dump and drops
// every comment, so an edit that re-serializes a key must keep the comments around it. A comment that
// belongs to a key the edit does NOT change is preserved with that key's own lines, whatever its
// position (a nested comment inside an untouched value keeps both its text and the element it
// describes). Around a key the edit CHANGES: a comment that leads it stays above it, a comment on its
// own line stays on that line, a comment that trails it stays below it, and a comment whose key the
// edit deletes moves to the block footer in source order. A comment that sits INSIDE a key the edit
// changes cannot be kept — re-emitting it next to the top-level key would lose which element it
// describes — so the edit refuses before any write.
// Every comment-looking occurrence the rebuild has to place is classified by re-parsing the block
// without it (an identical mapping proves it is a comment), so a `#` inside a block scalar or a
// quoted scalar is CONTENT and is never re-emitted as a comment the author never wrote. FM-01…FM-04
// and D-73 (re-audit of the 4.0.0 comment closure) — a comment keeps its FORM (an inline comment
// stays on its key's own line), the "value continues below" test is taken in the block's own context,
// the classification variant never repeats the line it replaces (a `#` line inside a block scalar
// stays CONTENT), and the rebuild must be a fixed point of its own re-read.
// DI-02 / DI-03 (audit of cb45ba1) — the candidate scan collects every whitespace-preceded `#` of a
// line that the line's own full-line candidate does not already own, so a real comment that follows
// a `#` inside a value is reached, classified and protected instead of being dropped by the
// canonical dump; an occurrence whose variant does not parse is CONTENT (the block parses as
// written, and a comment never changes whether it parses); and a blank line does not break the
// contiguity between a comment and the key below it, while a comment that belongs to no key keeps
// its place above every key.
//
// BYTE EXACTNESS OF THE EDIT ITSELF (A1-35 / GLM-24 ≡ M4-26 / A1-36 / A1-37 / G-22, audits of
// 2026-12-29) — an explicitly requested key whose own bytes may spell an integer other than the one
// the request carries (`id: 9007199254740993`, which loads as 9007199254740992) is re-serialized
// although the parsed values are equal; a blank line that only separates a changed or deleted key
// from the entry below it is kept whether or not that region carried a comment; a note that opens no
// block keeps its BOM and is refused a key whose canonical dump has no key line a later edit can
// resolve, so the tool never creates a key it can neither change nor delete; and the classification
// ceiling is counted, and reported, in UTF-16 code units.

import { dump, load } from "js-yaml";

export interface Frontmatter {
  /** Parsed YAML object ({} when absent / empty). */
  data: Record<string, unknown>;
  /** Post-frontmatter body — a verbatim suffix of the input. */
  content: string;
  /**
   * v3.10.0-rc.64 (round-3 audit) — true when the frontmatter block was present
   * and NON-EMPTY but its top-level YAML document is NOT a mapping (a bare scalar
   * `---\nhello\n---`, a sequence `---\n- a\n---`, or a non-plain object like a
   * `Date`), so {@link parseFrontmatter} coerced `data` to `{}` to avoid
   * spreading corrupt data. Callers that WRITE frontmatter back (`frontmatter_set`)
   * must refuse fail-closed on this signal — otherwise re-serializing `data` would
   * REPLACE the original scalar/sequence block with a fresh mapping, silently
   * destroying it. `false` for absent / empty / comment-only / valid-mapping
   * frontmatter (the legitimate add/edit paths).
   */
  coerced: boolean;
}

const OPEN = "---";

interface LogicalLine {
  textEnd: number;
  next: number;
}

/** Locate one logical line without allocating or rescanning an already-inspected suffix. */
function logicalLineAt(source: string, start: number): LogicalLine {
  let cursor = start;
  while (cursor < source.length) {
    const code = source.charCodeAt(cursor);
    if (code === 0x0a || code === 0x2028 || code === 0x2029) {
      return { textEnd: cursor, next: cursor + 1 };
    }
    if (code === 0x0d) {
      return { textEnd: cursor, next: source.charCodeAt(cursor + 1) === 0x0a ? cursor + 2 : cursor + 1 };
    }
    cursor += 1;
  }
  return { textEnd: source.length, next: source.length };
}

/** Delimiter offsets of one frontmatter block. */
interface FrontmatterBounds {
  /** Offset just past the opening delimiter line — where the YAML block starts. */
  matterStart: number;
  /** Offset of the closing delimiter line, or -1 when the block is never closed. */
  closeStart: number;
  /** Offset just past the closing delimiter line — where the body starts; `input.length`
   *  (an EMPTY body) when the block is never closed. */
  contentStart: number;
}

/**
 * Locate the `---` delimiters of `input`; `null` when it does not open a block.
 *
 * A block that is never closed is REPORTED (`closeStart === -1`), never repaired:
 * {@link parseFrontmatter} keeps gray-matter parity by treating the rest of the input
 * as the YAML block and returning an empty body.
 */
function frontmatterBounds(input: string): FrontmatterBounds | null {
  const opening = logicalLineAt(input, 0);
  if (input.slice(0, opening.textEnd) !== OPEN) return null;
  const matterStart = opening.next;
  let cursor = matterStart;
  let closeStart = -1;
  let contentStart = input.length;
  while (cursor < input.length) {
    const line = logicalLineAt(input, cursor);
    if (input.slice(cursor, line.textEnd) === OPEN) {
      closeStart = cursor;
      contentStart = line.next;
      break;
    }
    if (line.next === cursor) break;
    cursor = line.next;
  }
  return { matterStart, closeStart, contentStart };
}

/** True when the block contains YAML other than blank or comment-only logical lines. */
function hasYamlContent(source: string): boolean {
  let start = 0;
  while (start < source.length) {
    const line = logicalLineAt(source, start);
    let cursor = start;
    while (cursor < line.textEnd && (source.charCodeAt(cursor) === 0x20 || source.charCodeAt(cursor) === 0x09)) {
      cursor += 1;
    }
    if (cursor < line.textEnd && source.charCodeAt(cursor) !== 0x23) return true;
    if (line.next === start) break;
    start = line.next;
  }
  return false;
}

/**
 * True only for a PLAIN object (a YAML mapping) — rejects `null`, arrays, and
 * built-ins like `Date`/`RegExp` that js-yaml resolves from a bare scalar
 * (e.g. `---\n2026-01-01\n---` → a `Date`). A non-mapping top-level document
 * must coerce to `{}`, never be returned as `data` (which `frontmatter_set`
 * would then spread). js-yaml emits maps as `Object.prototype`-rooted objects.
 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Parse YAML frontmatter from a markdown string (faithful gray-matter port).
 * Throws on malformed YAML — callers that want a fallback wrap in try/catch (the
 * same contract gray-matter had).
 *
 * @param input - Raw note text.
 * @returns `{ data, content }` — `content` is a verbatim suffix of `input`; a block that
 *   is never closed yields an EMPTY `content` (gray-matter parity) — see
 *   {@link hasUnterminatedFrontmatterBlock}.
 */
export function parseFrontmatter(input: string): Frontmatter {
  // gray-matter parity: strip a single leading UTF-8 BOM before fence detection
  // (its toFile() ran strip-bom-string). `content` stays a suffix of the BOM-stripped
  // input — still a suffix of the original (the BOM is at offset 0), so parser.ts's
  // `source.lastIndexOf(body)` for bodyStartLine is unaffected.
  if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);
  if (input === "") return { data: {}, content: "", coerced: false };
  const bounds = frontmatterBounds(input);
  if (bounds === null) return { data: {}, content: input, coerced: false };
  const { matterStart, closeStart, contentStart } = bounds;

  const matterBlock = input.slice(matterStart, closeStart === -1 ? input.length : closeStart);
  let data: Record<string, unknown> = {};
  // v3.10.0-rc.64 (round-3 audit) — track whether a non-empty block was coerced
  // away from a non-mapping document (see the `coerced` field doc on Frontmatter).
  let coerced = false;
  if (hasYamlContent(matterBlock)) {
    // v3.10.0-rc.54 (audit FM-SCALAR) — coerce a NON-MAPPING document (scalar / array /
    // null) to {} the way gray-matter did. Otherwise a frontmatter block that's a bare
    // scalar (`---\nhello\n---`) or a sequence (`---\n- a\n- b\n---`) would be cast to
    // Record and later spread char-indexed by frontmatter_set, writing corrupt YAML back.
    // v3.10.0-rc.55 (FM-SCALAR-DATE) — the rc.54 `typeof === "object" && !Array` check let
    // a bare top-level Date (`---\n2026-01-01\n---`, which js-yaml resolves to a `Date`
    // instance) slip through as `data`; require a PLAIN object (a real mapping) instead.
    const loaded = load(matterBlock);
    if (isPlainObject(loaded)) {
      data = loaded;
    } else {
      data = {};
      coerced = true; // a non-empty block that is NOT a mapping → would be lost on write-back
    }
  }

  const content = closeStart === -1 ? "" : input.slice(contentStart);
  return { data, content, coerced };
}

/**
 * True when `input` OPENS a frontmatter block that is never closed.
 *
 * {@link parseFrontmatter} keeps gray-matter parity there: the rest of the input becomes
 * the YAML block and `content` comes back EMPTY, so a write-back caller that re-serializes
 * `data` + `content` would REPLACE the rest of the file with a fresh block. When that rest
 * is comment-only (`---\n# Title\n## Section\n`) nothing throws and `coerced` stays `false`,
 * so no other signal separates the case from a legitimate edit. Callers that WRITE
 * frontmatter back (`frontmatter_set`) must refuse fail-closed on this signal.
 *
 * @param input - Raw note text (a leading BOM is stripped exactly as in `parseFrontmatter`).
 * @returns `true` only for an opened-but-unclosed block; `false` for no block at all.
 */
export function hasUnterminatedFrontmatterBlock(input: string): boolean {
  if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);
  if (input === "") return false;
  const bounds = frontmatterBounds(input);
  return bounds !== null && bounds.closeStart === -1;
}

/**
 * How many leading lines of `lines` form a frontmatter block the parser ACCEPTS — the `---`
 * line the note opens with, every YAML line below it, and the `---` line that closes it. Zero
 * when the note opens no block, when the block is never closed, and when its YAML does not
 * parse.
 *
 * v4.0.0 (audit A1-02) — a walker over the whole note skips exactly these lines: they are
 * YAML, not Markdown, so a fence-shaped line inside a literal must not open a fence over the
 * body, and the lines themselves stay ordinary text. A malformed block is reported as zero
 * because `parseNote` falls back to reading the whole document as Markdown there, so a fence
 * that crosses such a block must keep shielding its code. The boundary is the one
 * {@link parseFrontmatter} reads, and the acceptance is that same parse, so the two can never
 * disagree about where the body starts.
 *
 * @param lines - The note's lines, terminators stripped (as `splitLinesWithEnds` returns).
 * @param ends - The terminator that followed each line, so the block is validated with its
 *   own bytes: U+2028 / U+2029 end a line for the walker but are content for YAML, and a
 *   rebuilt block would be validated as different text.
 * @returns The number of leading lines a whole-note fence walk must skip.
 * @example
 * acceptedFrontmatterLineCount(["---", "a: 1", "---", "body"], ["\n", "\n", "\n", ""]);  // 3
 * acceptedFrontmatterLineCount(["---", "a: 1", "body"], ["\n", "\n", ""]);               // 0 (never closed)
 */
export function acceptedFrontmatterLineCount(lines: readonly string[], ends: readonly string[]): number {
  const first = lines[0];
  if (first === undefined) return 0;
  const head = first.charCodeAt(0) === 0xfeff ? first.slice(1) : first;
  if (head !== OPEN) return 0;
  const closing = lines.indexOf(OPEN, 1);
  if (closing === -1) return 0;
  const count = closing + 1;
  let block = "";
  for (let i = 0; i < count; i += 1) block += `${lines[i] ?? ""}${ends[i] ?? ""}`;
  try {
    parseFrontmatter(block);
  } catch {
    // Malformed YAML — parseNote reads the whole document as Markdown, and so does the walker.
    return 0;
  }
  return count;
}

/** `s` with a guaranteed trailing newline (gray-matter's `newline()`). */
function withNewline(s: string): string {
  return s.slice(-1) !== "\n" ? `${s}\n` : s;
}

/**
 * v3.10.0-rc.58 (FM-DATE-SILENT-MUTATION) — deep-clone `value`, converting any `Date` with
 * NO time-of-day component (exactly midnight UTC) to a `YYYY-MM-DD` string so `dump` emits a
 * date-only scalar instead of a full ISO timestamp. A genuine timestamp (any non-zero
 * time-of-day) is left as a `Date` (dump → full ISO). Recurses through arrays + plain objects
 * (the rebuild also preserves a literal `__proto__` key via defineProperty — rc.61); all other
 * values pass through untouched. Pure (no input mutation).
 *
 * v3.11.0-rc.6: under js-yaml@5 `parseFrontmatter` yields date STRINGS, not `Date`s, so the Date
 * branch is now DEFENSIVE-ONLY — it fires only if a caller passes a `Date` object directly (the
 * deep-walk + `__proto__` preservation still run on every write). Pinned by a direct-Date unit.
 */
function normalizeDateOnly(value: unknown): unknown {
  if (value instanceof Date) {
    const midnightUtc =
      value.getUTCHours() === 0 &&
      value.getUTCMinutes() === 0 &&
      value.getUTCSeconds() === 0 &&
      value.getUTCMilliseconds() === 0;
    return midnightUtc && !Number.isNaN(value.getTime()) ? value.toISOString().slice(0, 10) : value;
  }
  if (Array.isArray(value)) return value.map(normalizeDateOnly);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // v3.10.0-rc.61 (FM-PROTO-KEY-DROP) — `out[k] = …` would silently DROP a literal
      // `__proto__` frontmatter key (it hits the prototype-setter accessor, not an own
      // property) — data loss vs the direct dump. defineProperty sets a real own enumerable
      // data property for every key, so `__proto__` (and any key) is preserved + re-dumped.
      Object.defineProperty(out, k, {
        value: normalizeDateOnly(v),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  }
  return value;
}

/**
 * Serialize `data` as a YAML frontmatter block prepended to `content` (faithful
 * gray-matter `stringify` port). Empty `{}` → `content` verbatim (with a trailing
 * newline, matching gray-matter).
 *
 * This canonical dump rewrites EVERY key, so an edit over an existing block goes through
 * {@link stringifyFrontmatterPreservingUntouchedKeys} instead; it is the writer for a note that opens
 * no frontmatter block and for the keys that edit changes.
 *
 * @param content - Body (no leading `---` delimiter).
 * @param data - Frontmatter object.
 */
export function stringifyFrontmatter(content: string, data: Record<string, unknown>): string {
  // rc.58 (FM-DATE-SILENT-MUTATION) — render bare/date-only Dates as YYYY-MM-DD, not full ISO.
  const dumped = dump(normalizeDateOnly(data) as Record<string, unknown>).trim();
  const block = dumped !== "{}" ? withNewline(OPEN) + withNewline(dumped) + withNewline(OPEN) : "";
  return block + withNewline(content);
}

/**
 * A column-0 `key:` / `key: value` logical line (the captured key is canonicalized by
 * {@link canonicalYamlKey}).
 *
 * L4-07 — a block-sequence entry is NOT a top-level key line, even when it carries a colon:
 * `- name: Анна` starts a mapping INSIDE a sequence item, so treating it as a top-level key would
 * replace a line that belongs to the sequence item above it.
 */
const TOP_LEVEL_KEY_RE = /^(?!-(?:\s|$))([^\s#][^:]*):(?:\s|$)/;

/** One logical line of a raw frontmatter block. */
interface BlockLine {
  /** The line without its terminator. */
  text: string;
  /** The line exactly as it appears in the block, terminator included. */
  raw: string;
}

/**
 * Hard ceiling on a frontmatter block whose comments the rebuild preserves, counted in UTF-16 code
 * units (`String.prototype.length`) — G-22: not bytes, so a multi-lingual block may be larger in UTF-8.
 */
const MAX_COMMENT_BLOCK_CHARS = 64 * 1024;

/** Hard ceiling on comment-looking occurrences one block may classify (one YAML parse each). */
const MAX_CLASSIFIED_COMMENTS = 64;

/** Split `block` into logical lines, each keeping its terminator. */
function blockLogicalLines(block: string): BlockLine[] {
  const lines: BlockLine[] = [];
  let start = 0;
  while (start < block.length) {
    const line = logicalLineAt(block, start);
    const next = line.next <= start ? block.length : line.next;
    lines.push({ text: block.slice(start, line.textEnd), raw: block.slice(start, next) });
    start = next;
  }
  return lines;
}

/** Logical line texts of `block`, each without its terminator. */
function blockLines(block: string): string[] {
  return blockLogicalLines(block).map((line) => line.text);
}

/**
 * Strip a plain YAML key's surrounding quotes.
 *
 * A wrong result cannot move text silently: {@link canonicalYamlKey} is only one of the two keys a key
 * line may resolve to — {@link loaderKeyOf} is the other — and the preserving rebuild refuses a key
 * this edit changes whose line resolves to neither.
 */
function unquoteYamlKey(captured: string): string {
  if (captured.length >= 2 && captured.startsWith('"') && captured.endsWith('"')) {
    return captured.slice(1, -1).split('\\"').join('"').split("\\\\").join("\\");
  }
  if (captured.length >= 2 && captured.startsWith("'") && captured.endsWith("'")) {
    return captured.slice(1, -1).split("''").join("'");
  }
  return captured;
}

/** True for YAML separation only (space / tab) — a non-breaking space is CONTENT, not separation. */
function isYamlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

/**
 * `text` without its trailing YAML separation.
 *
 * L4-11 — `String.prototype.trimEnd` also strips a non-breaking space (and every other JS
 * whitespace character) that YAML keeps as CONTENT, so trimming with it shortened a value while a
 * comment variant was built; that variant then parsed to a different mapping, so a real comment
 * was classified as content and dropped by the canonical dump.
 *
 * @param text - Text to trim.
 * @returns `text` without trailing space / tab characters.
 */
function trimYamlTrailingSpace(text: string): string {
  let end = text.length;
  while (end > 0 && isYamlSpace(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

/**
 * True when a logical line carries no YAML content at all — every character is YAML separation.
 *
 * A non-breaking space is CONTENT, not separation (L4-11), so `String.prototype.trim` cannot decide
 * this: it strips a non-breaking space too and would call such a line blank.
 *
 * @param text - The logical line, without its terminator.
 * @returns True when the line holds nothing but space / tab characters.
 */
function isBlankYamlLine(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (!isYamlSpace(text.charCodeAt(index))) return false;
  }
  return true;
}

/**
 * The mapping key a top-level key line declares.
 *
 * L4-07 — the captured text may carry YAML node properties (`!!str title`, `&a title`) and YAML
 * separation before the colon (`title : draft`); the parsed mapping carries neither, so a comment
 * attached to the raw spelling found no region in the canonical dump and silently moved to the
 * block footer. Only YAML separation is trimmed — a non-breaking space is CONTENT.
 *
 * @param captured - Key text captured by {@link TOP_LEVEL_KEY_RE}; it never starts with separation.
 * @returns The canonical key the line declares.
 */
function canonicalYamlKey(captured: string): string {
  let start = 0;
  while (start < captured.length) {
    const code = captured.charCodeAt(start);
    if (code !== 0x21 && code !== 0x26) break;
    let index = start + 1;
    while (index < captured.length && !isYamlSpace(captured.charCodeAt(index))) index += 1;
    if (index === captured.length) break;
    while (index < captured.length && isYamlSpace(captured.charCodeAt(index))) index += 1;
    start = index;
  }
  return unquoteYamlKey(trimYamlTrailingSpace(captured.slice(start)));
}

/** One comment-LOOKING occurrence of a raw block, before it is proven to be a comment. */
interface CommentCandidate {
  /** Index of the logical line it sits on. */
  line: number;
  /** Offset inside that line's text where the candidate starts, or -1 for a full-line candidate. */
  at: number;
  /** Candidate text, trimmed at both ends; always starts with `#`. */
  text: string;
}

/**
 * Every comment-LOOKING occurrence of `lines`: a line whose first non-space
 * character is `#`, or every whitespace-preceded `#` of a line that the
 * full-line candidate does not already own.
 *
 * DI-02 — the scan keeps every whitespace-preceded `#`, not the first one alone: a real comment that
 * follows a `#` inside a value was never reached, so it was neither classified nor protected and the
 * canonical dump dropped it without any refusal. A line whose first non-space character is `#`
 * yields BOTH the full-line candidate and every whitespace-preceded occurrence after it, so a real
 * comment to the right of a `#` that belongs to the value is still reached. The scan used to stop
 * there, so that comment was never classified: the edit was refused as ambiguous when no variant of
 * the line parses, and the comment was dropped without any refusal when one does. Occurrences that
 * follow a proven comment on the same line are that comment's own text; {@link classifyComments}
 * settles them.
 *
 * M-01 — one physical `#` is collected ONCE. The full-line candidate already owns the line's FIRST
 * `#`; scanning that same `#` again (an indented one is whitespace-preceded) counted one occurrence
 * twice, so a block scalar of indented `#` lines needed twice the classifications and hit
 * {@link MAX_CLASSIFIED_COMMENTS} at half the occurrences it really carried.
 *
 * This is a superset of the real comments — a `#` inside a block scalar or a
 * quoted scalar looks exactly the same — so each occurrence is classified by
 * {@link classifyComments} before it is treated as a comment.
 */
function commentCandidates(lines: readonly BlockLine[]): CommentCandidate[] {
  const out: CommentCandidate[] = [];
  for (const [index, line] of lines.entries()) {
    const trimmed = line.text.trim();
    let scanFrom = 1;
    if (trimmed.startsWith("#")) {
      out.push({ line: index, at: -1, text: trimmed });
      // M-01 — the candidate above already owns this `#`; scanning it again would classify one
      // physical occurrence twice.
      scanFrom = line.text.indexOf("#") + 1;
    }
    for (let i = scanFrom; i < line.text.length; i += 1) {
      const prev = line.text.charCodeAt(i - 1);
      if (line.text.charCodeAt(i) === 0x23 && (prev === 0x20 || prev === 0x09)) {
        out.push({ line: index, at: i, text: line.text.slice(i).trimEnd() });
      }
    }
  }
  return out;
}

/**
 * The top-level mapping a raw block parses to, mirroring {@link parseFrontmatter}'s admission
 * (a comment-only block yields `{}`).
 *
 * @param block - Raw frontmatter block (no delimiters).
 * @returns The block's top-level mapping.
 * @throws {Error} When the block is not valid YAML or its document is not a mapping.
 */
function parseBlockMapping(block: string): Record<string, unknown> {
  const loaded = hasYamlContent(block) ? load(block) : {};
  if (!isPlainObject(loaded)) throw new Error("the block is not a YAML mapping");
  return loaded;
}

/**
 * Stable JSON signature of a raw block's top-level mapping, mirroring
 * {@link parseFrontmatter}'s admission (a comment-only block yields `{}`).
 *
 * @param block - Raw frontmatter block (no delimiters).
 * @returns The signature two blocks share when they parse to the same mapping.
 * @throws {Error} When the block is not valid YAML or its document is not a mapping.
 */
function blockSignature(block: string): string {
  return JSON.stringify(parseBlockMapping(block));
}

/**
 * Prove which comment-looking occurrences of a raw block are REAL comments.
 *
 * L4-07 — a `#` inside a block scalar or a multi-line quoted scalar is CONTENT:
 * re-emitting it at column 0 would fabricate a comment the author never wrote,
 * and dropping it would silently change a value. The test is exact — an
 * occurrence is a comment iff the block still parses to the same mapping
 * without it.
 *
 * The variant keeps everything the comment does not own: only YAML separation
 * (space / tab) is trimmed before the terminator, because a non-breaking space
 * there is CONTENT of the value (L4-11) — trimming it made the variant parse to
 * a different mapping, so a real comment was classified as content.
 *
 * FM-03 — a full-line comment is replaced by a comment-only line of the SAME
 * indentation, never by dropping the line: the pre-fix variant removed the
 * line AND its terminator, which pulled the following blank line into a `|+`
 * block scalar (an empty line there extends the scalar's trailing newlines),
 * so the variant parsed to a different mapping and a real comment after such a
 * scalar was classified as content and dropped by the canonical dump.
 * D-73 — the replacement never repeats the line it replaces: a line that is
 * exactly `#` becomes `# x`, so a `#` line inside a block scalar still changes
 * the variant's mapping and stays CONTENT instead of being refused as a nested
 * comment.
 *
 * DI-02 — every whitespace-preceded `#` of a line is classified until one of them is proven to be a
 * comment; the occurrences after that one belong to that comment's own text and are not classified,
 * so a line never yields two comments and a `#` inside a comment's text is never re-emitted on its
 * own. A line that starts with `#` is settled by its full-line candidate when that candidate is a
 * comment; when it is content (a block scalar, a quoted scalar), the occurrences to its right are
 * classified as well, so a real comment there is reached.
 *
 * DI-02 / M-05 (the variant that does not parse) — an occurrence whose variant does not parse is
 * CONTENT: the block parses as written, and the parser ignores a comment, so removing a real comment
 * can never stop the block parsing. Such an occurrence therefore neither refuses the line nor settles
 * it; the remaining candidates of that line are classified, and a comment proven further right settles
 * the line — a line carries one comment, and everything before its start is content. A line whose
 * candidates end without a proven comment yields no comment at all. The ceiling counts the
 * classifications this loop performs, so a comment whose own text carries many `#` occurrences costs
 * one classification, not one per occurrence, while a content line that carries several `#`
 * occurrences costs one per occurrence.
 *
 * @param rawBlock - The original frontmatter block.
 * @param lines - {@link blockLogicalLines} of `rawBlock`.
 * @param candidates - {@link commentCandidates} of `lines`.
 * @returns One boolean per candidate, in candidate order.
 * @throws {Error} When the block itself does not parse to a mapping, or when the block needs more
 *   than {@link MAX_CLASSIFIED_COMMENTS} classifications.
 */
function classifyComments(
  rawBlock: string,
  lines: readonly BlockLine[],
  candidates: readonly CommentCandidate[]
): boolean[] {
  const baseline = blockSignature(rawBlock);
  const real = new Array<boolean>(candidates.length).fill(false);
  const settledLines = new Set<number>();
  let classified = 0;
  for (const [index, candidate] of candidates.entries()) {
    if (settledLines.has(candidate.line)) continue;
    if (classified === MAX_CLASSIFIED_COMMENTS) {
      throw new Error(`too many comment-looking occurrences (limit ${MAX_CLASSIFIED_COMMENTS})`);
    }
    classified += 1;
    const variantLines = lines.map((line, lineIndex) => {
      if (lineIndex !== candidate.line) return line.raw;
      if (candidate.at === -1) {
        let indentEnd = 0;
        while (indentEnd < line.text.length && isYamlSpace(line.text.charCodeAt(indentEnd))) indentEnd += 1;
        // D-73 — the replacement must DIFFER from the line it replaces. A line that is exactly `#`
        // would otherwise be replaced by its own bytes, the variant would parse to the baseline
        // mapping for the wrong reason, and a `#` line inside a block scalar would be classified as
        // a comment and refused. A distinguishable comment-only line keeps the test exact: a real
        // comment stays a comment, and scalar content changes its value.
        const replacement = line.text.slice(indentEnd) === "#" ? "# x" : "#";
        return `${line.text.slice(0, indentEnd)}${replacement}${line.raw.slice(line.text.length)}`;
      }
      const before = trimYamlTrailingSpace(line.text.slice(0, candidate.at));
      return `${before}${line.raw.slice(line.text.length)}`;
    });
    const variant = variantLines.join("");
    let signature: string;
    try {
      signature = blockSignature(variant);
    } catch {
      // M-05 — the block parses as written and the parser ignores a comment, so a variant that stops
      // parsing proves this occurrence is CONTENT (a `#` inside a quoted scalar), never an ambiguity.
      continue;
    }
    if (signature === baseline) {
      real[index] = true;
      settledLines.add(candidate.line);
    }
  }
  return real;
}

/**
 * D-73 — the key the LOADER reads from a captured key spelling, or `null` when that spelling does not
 * parse to exactly one key on its own.
 *
 * {@link unquoteYamlKey} decodes only the two escapes it can prove (`\"` and `\\`), so a spelling
 * that carries any other YAML escape (`"\x74itle"`, which the loader reads as `title`) canonicalizes
 * to a string the loader never produces. Parsing the captured spelling on its own settles what the
 * loader reads, so the preserving rebuild can tell WHICH top-level key a line declares before it keeps
 * or replaces that line; a spelling that does not parse to exactly one key is unresolvable.
 *
 * @param captured - Key text captured by {@link TOP_LEVEL_KEY_RE}.
 * @returns The single key that spelling declares, or `null`.
 */
function loaderKeyOf(captured: string): string | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseBlockMapping(`${captured}: 1`);
  } catch {
    return null;
  }
  const keys = Object.keys(parsed);
  const [firstKey] = keys;
  return keys.length === 1 && firstKey !== undefined ? firstKey : null;
}

/**
 * L4-07 / FM-04 — does the text before an inline comment leave a collection open?
 *
 * The test is EXACT instead of literal, and it is taken in the block's own context: every line up
 * to and including the comment's line, with the comment removed, must parse as a mapping that
 * declares the comment line's key at the top level. A value that continues below cannot parse
 * without the rest — `tags: [a, "]" # note` continues with `, b]`, and `tags: [a, # note` with
 * `b]` — so the comment sits INSIDE that collection and describes one of its elements. A value the
 * line completes parses — `title: "only [" # note`, `title: see [1 # note` — and so does an alias
 * whose anchor is defined above (`contact: *name # note`), which the line alone could not resolve.
 * Anything that does not parse to such a mapping refuses instead of guessing.
 *
 * @param lines - {@link blockLogicalLines} of the original block.
 * @param lineIndex - Index of the line the comment sits on.
 * @param commentAt - Offset of the comment inside that line's text.
 * @param key - The top-level key that line declares.
 * @returns True when the text before the comment cannot stand as a mapping that declares `key`.
 */
function commentInsideOpenCollection(
  lines: readonly BlockLine[],
  lineIndex: number,
  commentAt: number,
  key: string | null
): boolean {
  let prefix = "";
  for (const [index, line] of lines.entries()) {
    if (index > lineIndex) break;
    prefix += index === lineIndex ? trimYamlTrailingSpace(line.text.slice(0, commentAt)) : line.raw;
  }
  try {
    const parsed = parseBlockMapping(prefix);
    return key === null || !Object.hasOwn(parsed, key);
  } catch {
    return true;
  }
}

/**
 * M-02 — one scalar re-emitted in a form that is safe INSIDE a flow collection, or `null` when the
 * dumper cannot produce one on a single line. A string is written as a JSON double-quoted scalar,
 * which YAML 1.2 accepts verbatim and which never needs context-dependent quoting; every other
 * scalar goes through the dumper, whose text does not depend on the surrounding style. The caller
 * parses the composed line before using it, so an unsupported scalar falls back to the canonical
 * region.
 *
 * @param value - One scalar frontmatter value.
 * @returns The flow-safe representation, or `null`.
 */
function flowScalar(value: unknown): string | null {
  if (typeof value === "string") {
    const quoted = JSON.stringify(value);
    return quoted.includes("\n") ? null : quoted;
  }
  let dumped: string;
  try {
    dumped = dump(value).trim();
  } catch {
    return null;
  }
  return dumped.includes("\n") ? null : dumped;
}

/**
 * M-02 — one value re-emitted in FLOW style, or `null` when a single-line flow form cannot be built
 * for it. Only a collection needs it (the canonical dump expands one into continuation lines); every
 * leaf goes through {@link flowScalar}, so the quoting rules stay js-yaml's. The caller verifies the
 * composed line by parsing it, so an unsupported shape falls back to the canonical region.
 *
 * @param value - One frontmatter value.
 * @returns The flow representation, or `null`.
 */
function flowValue(value: unknown): string | null {
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      const flow = flowValue(item);
      if (flow === null) return null;
      items.push(flow);
    }
    return `[${items.join(", ")}]`;
  }
  if (isPlainObject(value)) {
    const entries: string[] = [];
    for (const [key, item] of Object.entries(value)) {
      const flowKey = flowScalar(key);
      const flow = flowValue(item);
      if (flowKey === null || flow === null) return null;
      entries.push(`${flowKey}: ${flow}`);
    }
    return `{${entries.join(", ")}}`;
  }
  return flowScalar(value);
}

/**
 * M-02 — one top-level key region re-emitted as a SINGLE flow line, or `null` when that cannot be
 * verified. A comment that leads the NEXT key sat directly under this key's line in the source; the
 * canonical dump would expand this region into continuation lines, and the next read would then
 * count them as content and attach that comment to THIS key instead. The composed line is parsed and
 * compared before it is used, so a shape this cannot represent falls back to the canonical region.
 *
 * @param key - The region's canonical key.
 * @param data - Target frontmatter object.
 * @returns The verified one-line region, or `null`.
 */
function flowRegionLine(key: string | null, data: Record<string, unknown>): string | null {
  if (key === null || !Object.hasOwn(data, key)) return null;
  const value = normalizeDateOnly(data[key]);
  const flow = flowValue(value);
  if (flow === null) return null;
  // The region key stands at the start of its own line, so it keeps the dumper's block-context
  // spelling; only the value sits inside a flow collection.
  let dumpedKey: string;
  try {
    dumpedKey = dump(key).trim();
  } catch {
    return null;
  }
  if (dumpedKey.includes("\n")) return null;
  const line = `${dumpedKey}: ${flow}`;
  const keyMatch = TOP_LEVEL_KEY_RE.exec(line);
  if (keyMatch?.[1] === undefined || canonicalYamlKey(keyMatch[1]) !== key) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseBlockMapping(line);
  } catch {
    return null;
  }
  const keys = Object.keys(parsed);
  const [firstKey] = keys;
  if (keys.length !== 1 || firstKey !== key) return null;
  if (JSON.stringify(parsed[key]) !== JSON.stringify(value)) return null;
  return line;
}

/** One top-level entry region of a raw frontmatter block, as the preserving rebuild reads it. */
interface KeyRegion {
  /** The top-level key the loader reads from this region's first line, or `null` for an opaque entry. */
  key: string | null;
  /** Index of the region's first line. */
  keyLine: number;
  /** Index just past the region — the next entry line, or the end of the block. */
  end: number;
  /** Index just past the region's last value line; `end` until the region's span is analysed. */
  valueEnd: number;
}

/**
 * A logical line's leading YAML separation and the line without it.
 *
 * @param text - The logical line, without its terminator.
 * @returns The leading space / tab run and the rest of the line.
 */
function splitIndent(text: string): { indent: string; rest: string } {
  let end = 0;
  while (end < text.length && isYamlSpace(text.charCodeAt(end))) end += 1;
  return { indent: text.slice(0, end), rest: text.slice(end) };
}

/**
 * True for an entry line, taken without its leading separation, that this rebuild cannot resolve to one
 * of the block's keys (`"z:code": A`, `? complex`, a key line whose spelling names no key of the
 * block). Such a line bounds the region above it and is never replaced.
 *
 * @param rest - The logical line without its leading YAML separation.
 * @returns True when the line starts an entry this rebuild cannot read.
 */
function isOpaqueEntryLine(rest: string): boolean {
  if (rest === "") return false;
  // A `#` line is a comment and a `- ` line is a block-sequence item, so neither starts an entry.
  if (rest.charCodeAt(0) === 0x23) return false;
  if (/^-(\s|$)/.test(rest)) return false;
  return true;
}

/**
 * The block's root indentation: the leading separation of its first entry line. A comment or a blank
 * line does not define it, and an ordinary block has none.
 *
 * @param lines - {@link blockLogicalLines} of the raw block.
 * @returns The root indentation; `""` when the block carries no entry line.
 */
function rootIndentOf(lines: readonly BlockLine[]): string {
  for (const line of lines) {
    if (isBlankYamlLine(line.text)) continue;
    const { indent, rest } = splitIndent(line.text);
    if (rest.charCodeAt(0) === 0x23) continue;
    return indent;
  }
  return "";
}

/**
 * The key an entry line at the root indentation declares: the key the LOADER reads from that spelling
 * when the block's own mapping has it, otherwise the canonical form. An entry line whose spelling
 * resolves to no key of the block is an OPAQUE entry: it bounds the region above it and is never
 * replaced, so a key it declares cannot be changed or deleted by this edit. A deeper line continues
 * the entry above it.
 *
 * @param rest - The logical line without its leading YAML separation.
 * @param sourceMapping - The block's own top-level mapping.
 * @returns The top-level key the line declares, or `null`.
 */
function declaredKeyOfEntryLine(rest: string, sourceMapping: Record<string, unknown>): string | null {
  const captured = TOP_LEVEL_KEY_RE.exec(rest)?.[1];
  if (captured === undefined) return null;
  const loader = loaderKeyOf(captured);
  if (loader !== null && Object.hasOwn(sourceMapping, loader)) return loader;
  const canonical = canonicalYamlKey(captured);
  return Object.hasOwn(sourceMapping, canonical) ? canonical : null;
}

/** The refusal for a comment that sits inside a value this edit has to replace. */
function nestedValueCommentError(lineText: string): string {
  return (
    "Refusing to rewrite frontmatter — a comment is attached to a nested element inside a key this edit " +
    `changes, so replacing that key would lose it: ${lineText.trim()}`
  );
}

/** The refusal for a key whose own line the rebuild cannot locate. */
function unlocatedKeyError(key: string): string {
  return (
    "Refusing to rewrite frontmatter — this line declares one of the block's top-level keys in a spelling " +
    `that cannot be recognized, so its own text cannot be replaced: ${key}`
  );
}

/** The refusal for a key whose canonical dump has no recognizable key line. */
function unregionedKeyError(key: string): string {
  return `Refusing to rewrite frontmatter — the canonical dump has no region for every requested key: ${key}`;
}

/**
 * The refusal for a key the FIRST write would create in a spelling a later edit cannot recognize, so
 * the tool would have written a key it can neither change nor delete (A1-36).
 */
function unwritableKeyError(key: string): string {
  return (
    "Refusing to rewrite frontmatter — this key cannot be written in a spelling a later edit can recognize, " +
    `so writing it now would create a key this tool could neither change nor delete: ${key}`
  );
}

/** The refusal for a neighbouring comment whose attachment would change with the key's shape. */
function reattachedCommentError(key: string): string {
  return (
    "Refusing to rewrite frontmatter — a comment next to this key would come back attached to another key " +
    `on the next read: ${key}`
  );
}

/**
 * The canonical dump of ONE top-level key region, one logical line per entry.
 *
 * @param key - The top-level key to serialize.
 * @param value - The value to serialize.
 * @param refuse - The refusal this function throws with; the first-write caller names its own (A1-36).
 * @returns The region's logical lines, without terminators.
 * @throws {Error} When the dumper cannot emit the region, its first line is not a key line for `key`,
 *   or the region does not parse back to exactly this key and value.
 */
function dumpedRegionLines(
  key: string,
  value: unknown,
  refuse: (key: string) => string = unregionedKeyError
): string[] {
  const normalized = normalizeDateOnly(value);
  let dumped: string;
  try {
    dumped = dump({ [key]: normalized }).trim();
  } catch {
    throw new Error(refuse(key));
  }
  const regionLines = blockLines(dumped);
  const first = regionLines[0];
  const captured = first === undefined ? undefined : TOP_LEVEL_KEY_RE.exec(first)?.[1];
  if (captured === undefined) throw new Error(refuse(key));
  if (loaderKeyOf(captured) !== key && canonicalYamlKey(captured) !== key) throw new Error(refuse(key));
  let parsed: Record<string, unknown>;
  try {
    parsed = parseBlockMapping(dumped);
  } catch {
    throw new Error(refuse(key));
  }
  const keys = Object.keys(parsed);
  const [firstKey] = keys;
  if (keys.length !== 1 || firstKey !== key || JSON.stringify(parsed[key]) !== JSON.stringify(normalized)) {
    throw new Error(refuse(key));
  }
  return regionLines;
}

/**
 * A1-35 — true when a value and the block's own value for the same key are the same integer OUTSIDE
 * the safe range, so the loader may have rounded the author's number to the double both carry and the
 * equality proves nothing about the author's bytes.
 *
 * @param source - The block's own value for the key.
 * @param target - The requested value.
 * @returns True when the two are the same integer beyond `Number.MAX_SAFE_INTEGER`.
 */
function isRoundedIntegerEquality(source: unknown, target: unknown): boolean {
  return (
    typeof source === "number" &&
    typeof target === "number" &&
    Number.isInteger(source) &&
    !Number.isSafeInteger(source) &&
    source === target
  );
}

/**
 * A1-35 — true when a key's own line already spells `target` as its scalar, so an explicit request
 * that parses equal to the block's own value is a no-op after all.
 *
 * @param line - The key's own logical line, or `undefined` when the rebuild cannot locate it.
 * @param target - The requested value.
 * @returns True when the line's scalar text is exactly the requested number's own spelling.
 */
function keyLineSpellsValue(line: BlockLine | undefined, target: unknown): boolean {
  if (line === undefined) return false;
  const { rest } = splitIndent(line.text);
  const captured = TOP_LEVEL_KEY_RE.exec(rest)?.[1];
  if (captured === undefined) return false;
  const scalar = rest.slice(captured.length + 1);
  let start = 0;
  while (start < scalar.length && isYamlSpace(scalar.charCodeAt(start))) start += 1;
  return trimYamlTrailingSpace(scalar.slice(start)) === String(target);
}

/**
 * A1-35 — the explicitly requested keys whose own bytes in `source` may spell a number other than the
 * one the request carries, so a request that parses equal to the block's own value is still a change.
 * `frontmatter_set` reports exactly these keys in `changed_keys` and passes the requested keys to
 * {@link stringifyFrontmatterPreservingUntouchedKeys}, which applies the same rule to their regions.
 *
 * @param source - Raw note text whose frontmatter block is read (a leading BOM is ignored).
 * @param requests - The explicitly requested values, keyed by top-level key.
 * @returns The requested keys the rebuild must rewrite, in request order.
 * @example
 * ```ts
 * explicitKeysNeedingRewrite("---\nid: 9007199254740993\n---\n", { id: 9007199254740992 }); // ["id"]
 * ```
 */
export function explicitKeysNeedingRewrite(source: string, requests: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  const input = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const bounds = input === "" ? null : frontmatterBounds(input);
  if (bounds === null || bounds.closeStart === -1) return out;
  const rawBlock = input.slice(bounds.matterStart, bounds.closeStart);
  let sourceMapping: Record<string, unknown>;
  try {
    sourceMapping = parseBlockMapping(rawBlock);
  } catch {
    return out;
  }
  const lines = blockLogicalLines(rawBlock);
  const rootIndentLength = rootIndentOf(lines).length;
  for (const key of Object.keys(requests)) {
    if (!Object.hasOwn(sourceMapping, key)) continue;
    if (!isRoundedIntegerEquality(sourceMapping[key], requests[key])) continue;
    const keyLine = lines.findIndex((line) => {
      const { indent, rest } = splitIndent(line.text);
      return indent.length === rootIndentLength && declaredKeyOfEntryLine(rest, sourceMapping) === key;
    });
    if (!keyLineSpellsValue(lines[keyLine], requests[key])) out.push(key);
  }
  return out;
}

/**
 * One rebuild of `source` for `data` that keeps every key this edit does not change in the bytes the
 * author wrote; {@link stringifyFrontmatterPreservingUntouchedKeys} runs it a second time, so the
 * result is a fixed point of its own re-read.
 *
 * @param source - Raw note text whose frontmatter block is rebuilt (a leading BOM is preserved).
 * @param body - The exact post-frontmatter body the result must end with.
 * @param data - Target frontmatter object.
 * @param explicitKeys - The keys the caller requested explicitly; see {@link explicitKeysNeedingRewrite}.
 * @returns The rebuilt document; the canonical document, BOM included, when `source` opens no block.
 * @throws {Error} When a key this edit changes cannot be located or replaced without losing text the
 *   author wrote, when a key would be created in a spelling a later edit cannot recognize, or when the
 *   rebuilt document cannot be verified.
 */
function rebuildFrontmatterPreservingUntouched(
  source: string,
  body: string,
  data: Record<string, unknown>,
  explicitKeys?: ReadonlySet<string>
): string {
  const bom = source.charCodeAt(0) === 0xfeff ? "\ufeff" : "";
  const input = bom === "" ? source : source.slice(1);
  const bounds = input === "" ? null : frontmatterBounds(input);
  if (bounds === null) {
    // A1-36 — the first write is held to the rule every later edit applies: a key whose canonical dump
    // has no key line this rebuild can resolve would be written here and could then be neither changed
    // nor deleted.
    for (const key of Object.keys(data)) dumpedRegionLines(key, data[key], unwritableKeyError);
    // GLM-24 / M4-26 — the BOM the note opened with survives this path as it survives a rebuild.
    return `${bom}${stringifyFrontmatter(body, data)}`;
  }
  const { matterStart, closeStart } = bounds;
  if (closeStart === -1) {
    throw new Error("Refusing to rewrite frontmatter — the block is never closed, so its keys cannot be preserved");
  }
  const rawBlock = input.slice(matterStart, closeStart);
  const eol = input.slice(logicalLineAt(input, 0).textEnd, matterStart);
  let sourceMapping: Record<string, unknown>;
  try {
    sourceMapping = parseBlockMapping(rawBlock);
  } catch {
    throw new Error("Refusing to rewrite frontmatter — its block is not a YAML mapping");
  }
  const lines = blockLogicalLines(rawBlock);

  // The block's root indentation: the leading separation of its first entry line. A comment or a blank
  // line does not define it, and an ordinary block has none.
  const rootIndent = rootIndentOf(lines);
  const rootIndentLength = rootIndent.length;
  const isCommentLine = (text: string): boolean => splitIndent(text).rest.charCodeAt(0) === 0x23;
  const isTopLevelCommentLine = (text: string): boolean =>
    isCommentLine(text) && splitIndent(text).indent.length <= rootIndentLength;
  const isNestedCommentLine = (text: string): boolean =>
    isCommentLine(text) && splitIndent(text).indent.length > rootIndentLength;

  // The key an entry line at the root indentation declares: the key the LOADER reads from that spelling
  // when the block's own mapping has it, otherwise the canonical form. An entry line whose spelling
  // resolves to no key of the block is an OPAQUE entry: it bounds the region above it and is never
  // replaced, so a key it declares cannot be changed or deleted by this edit. A deeper line continues
  // the entry above it.
  const regions: KeyRegion[] = [];
  for (const [index, line] of lines.entries()) {
    const { indent, rest } = splitIndent(line.text);
    const key = indent.length === rootIndentLength ? declaredKeyOfEntryLine(rest, sourceMapping) : null;
    if (key !== null) {
      regions.push({ key, keyLine: index, end: lines.length, valueEnd: lines.length });
    } else if (indent.length <= rootIndentLength && isOpaqueEntryLine(rest)) {
      regions.push({ key: null, keyLine: index, end: lines.length, valueEnd: lines.length });
    }
  }
  for (const [index, region] of regions.entries()) {
    const next = regions[index + 1];
    region.end = next === undefined ? lines.length : next.keyLine;
    region.valueEnd = region.end;
  }
  const regionByKey = new Map<string, KeyRegion>();
  for (const region of regions) {
    if (region.key === null) continue;
    if (regionByKey.has(region.key)) {
      throw new Error(
        `Refusing to rewrite frontmatter — two key lines resolve to the same top-level key: ${region.key}`
      );
    }
    regionByKey.set(region.key, region);
  }
  const isDeleted = (key: string | null): boolean => key !== null && !Object.hasOwn(data, key);
  const isTouched = (key: string | null): boolean => {
    if (key === null || isDeleted(key)) return false;
    if (JSON.stringify(sourceMapping[key]) !== JSON.stringify(data[key])) return true;
    // A1-35 — an explicitly requested key whose own bytes may spell another number than the one the
    // request carries is changed even though the parsed values are equal.
    if (explicitKeys === undefined || !explicitKeys.has(key)) return false;
    if (!isRoundedIntegerEquality(sourceMapping[key], data[key])) return false;
    const region = regionByKey.get(key);
    return !keyLineSpellsValue(lines[region?.keyLine ?? -1], data[key]);
  };
  for (const key of Object.keys(sourceMapping)) {
    if (!regionByKey.has(key) && (isDeleted(key) || isTouched(key))) throw new Error(unlocatedKeyError(key));
  }
  const appendedKeys = Object.keys(data).filter((key) => !Object.hasOwn(sourceMapping, key));

  // A region this edit keeps verbatim is never classified: an untouched key's comments cannot move, so
  // only a key the edit changes or deletes needs to know which of its `#` occurrences are comments.
  const candidates = commentCandidates(lines);
  const spans: Array<readonly [number, number]> = [];
  for (const region of regions) {
    if (!isDeleted(region.key) && !isTouched(region.key)) continue;
    const hasCandidate = candidates.some(
      (candidate) => candidate.line >= region.keyLine && candidate.line < region.end
    );
    if (!hasCandidate) continue;
    spans.push([region.keyLine, region.end]);
  }
  const firstRegion = regions[0];
  const headerEnd = firstRegion === undefined ? lines.length : firstRegion.keyLine;
  const firstDeleted = firstRegion !== undefined && isDeleted(firstRegion.key);

  const realByLine = new Map<number, CommentCandidate>();
  const selected = candidates.filter((candidate) =>
    spans.some(([start, end]) => candidate.line >= start && candidate.line < end)
  );
  if (selected.length > 0) {
    if (rawBlock.length > MAX_COMMENT_BLOCK_CHARS) {
      throw new Error(
        `Refusing to rewrite frontmatter — the block is longer than ${MAX_COMMENT_BLOCK_CHARS} UTF-16 code units`
      );
    }
    let real: boolean[];
    try {
      real = classifyComments(rawBlock, lines, selected);
    } catch (err) {
      throw new Error(
        "Refusing to rewrite frontmatter — its comments cannot be classified: " +
          `${err instanceof Error ? err.message : String(err)}`
      );
    }
    for (const [index, candidate] of selected.entries()) {
      if (real[index] === true) realByLine.set(candidate.line, candidate);
    }
  }
  // A1-37 — the value's end is recomputed for EVERY region this edit changes or deletes, whether or not
  // its comments had to be classified: a blank line that only separates the region from the entry below
  // is not part of the value, so the replacement must not swallow it.
  for (const region of regions) {
    if (!isDeleted(region.key) && !isTouched(region.key)) continue;
    let valueEnd = region.keyLine + 1;
    for (let index = region.keyLine + 1; index < region.end; index += 1) {
      const line = lines[index];
      if (line === undefined) continue;
      if (isBlankYamlLine(line.text)) continue;
      if (realByLine.get(index)?.at === -1) continue;
      valueEnd = index + 1;
    }
    region.valueEnd = valueEnd;
  }

  // True when anything but a blank line and a top-level comment follows the region's first line: such a
  // line belongs to the value (scalar content, a sequence item, a nested comment), so every comment of
  // this region trails it instead of leading the entry below.
  const regionContinues = (region: KeyRegion): boolean => {
    for (let index = region.keyLine + 1; index < region.end; index += 1) {
      const text = lines[index]?.text ?? "";
      if (isBlankYamlLine(text)) continue;
      if (isTopLevelCommentLine(text)) continue;
      return true;
    }
    return false;
  };
  // Where an appended key goes inside `[from, to)`: after the lines that belong to the value (its
  // trailing blank lines and a nested comment included) and before the top-level comments that stay in
  // the block footer.
  const appendInsertionPoint = (from: number, to: number): number => {
    let start = to;
    while (start > from) {
      const text = lines[start - 1]?.text ?? "";
      if (isTopLevelCommentLine(text) || isBlankYamlLine(text)) start -= 1;
      else break;
    }
    while (start < to && isBlankYamlLine(lines[start]?.text ?? "")) start += 1;
    return start;
  };

  const out: string[] = [];
  const orphans: string[] = [];
  const pushRaw = (index: number): void => {
    const line = lines[index];
    if (line !== undefined) out.push(line.raw);
  };
  const emitSynthesized = (regionLines: readonly string[]): void => {
    for (const text of regionLines) out.push(`${rootIndent}${text}${eol}`);
  };
  const emitAppended = (): void => {
    for (const key of appendedKeys) emitSynthesized(dumpedRegionLines(key, data[key]));
  };
  for (let index = 0; index < headerEnd; index += 1) {
    const text = lines[index]?.text ?? "";
    if (firstDeleted && isTopLevelCommentLine(text)) {
      orphans.push(text.trim());
      continue;
    }
    pushRaw(index);
  }
  for (const [index, region] of regions.entries()) {
    const next = regions[index + 1];
    const isLast = next === undefined;
    const key = region.key;
    const deleted = isDeleted(key);
    const touched = isTouched(key);
    const nextDeleted = next !== undefined && isDeleted(next.key);
    const appends = isLast && appendedKeys.length > 0;
    if (key !== null && (deleted || touched)) {
      const continued = region.valueEnd > region.keyLine + 1;
      // A comment that trails a key this edit deletes, or that leads the deleted entry below it, has no
      // key left: it moves to the block footer in source order.
      const tailOrphans = (deleted && continued) || (!deleted && !continued && nextDeleted);
      for (let line = region.keyLine + 1; line < region.valueEnd; line += 1) {
        if (realByLine.has(line)) throw new Error(nestedValueCommentError(lines[line]?.text ?? ""));
      }
      // A comment that closes a value which CONTINUES below the key line sits inside that value, so
      // replacing the value would move it. A comment that follows a value the key line completes is
      // outside it: it stays in place, and only a shape change can move it (the attachment check below).
      for (let line = region.valueEnd; line < region.end; line += 1) {
        const candidate = realByLine.get(line);
        if (continued && candidate?.at === -1 && isNestedCommentLine(lines[line]?.text ?? "")) {
          throw new Error(nestedValueCommentError(lines[line]?.text ?? ""));
        }
      }
      const keyComment = realByLine.get(region.keyLine);
      if (deleted) {
        if (keyComment !== undefined) orphans.push(keyComment.text);
      } else {
        const replacement = dumpedRegionLines(key, data[key]);
        if (keyComment !== undefined) {
          if (commentInsideOpenCollection(lines, region.keyLine, keyComment.at, key)) {
            throw new Error(nestedValueCommentError(lines[region.keyLine]?.text ?? ""));
          }
          const first = replacement[0];
          if (first === undefined) throw new Error(unregionedKeyError(key));
          replacement[0] = `${first} ${keyComment.text}`;
        }
        let tailComments = false;
        for (let line = region.valueEnd; line < region.end; line += 1) {
          if (realByLine.get(line)?.at === -1) tailComments = true;
        }
        // The tail comments lead the NEXT entry while this key's value sits on one line, and they trail
        // THIS key while it continues below; a shape change would move them to the other entry. An
        // appended key is emitted before those comments, so it never takes them over.
        const hasFollowingEntry = regions.slice(index + 1).some((candidate) => !isDeleted(candidate.key));
        if (tailComments && !tailOrphans && hasFollowingEntry && continued !== replacement.length > 1) {
          const flow = !continued && replacement.length > 1 ? flowRegionLine(key, data) : null;
          if (flow === null) throw new Error(reattachedCommentError(key));
          replacement.splice(0, replacement.length, keyComment === undefined ? flow : `${flow} ${keyComment.text}`);
        }
        emitSynthesized(replacement);
      }
      const insertion = appends ? appendInsertionPoint(region.valueEnd, region.end) : region.valueEnd;
      for (let line = region.valueEnd; line < region.end; line += 1) {
        if (appends && line === insertion) emitAppended();
        const candidate = realByLine.get(line);
        if (tailOrphans && candidate?.at === -1) {
          orphans.push(candidate.text);
          continue;
        }
        pushRaw(line);
      }
      if (appends && insertion === region.end) emitAppended();
      continue;
    }
    if (nextDeleted && !regionContinues(region)) {
      pushRaw(region.keyLine);
      for (let line = region.keyLine + 1; line < region.end; line += 1) {
        const text = lines[line]?.text ?? "";
        if (isTopLevelCommentLine(text)) {
          orphans.push(text.trim());
          continue;
        }
        pushRaw(line);
      }
      continue;
    }
    if (appends) {
      const insertion = appendInsertionPoint(region.keyLine + 1, region.end);
      for (let line = region.keyLine; line < insertion; line += 1) pushRaw(line);
      emitAppended();
      for (let line = insertion; line < region.end; line += 1) pushRaw(line);
      continue;
    }
    for (let line = region.keyLine; line < region.end; line += 1) pushRaw(line);
  }
  if (regions.length === 0) emitAppended();
  for (const text of orphans) out.push(`${rootIndent}${text}${eol}`);

  const newBlock = out.join("");
  const newDoc = `${bom}${input.slice(0, matterStart)}${newBlock}${input.slice(closeStart)}`;
  let reparsed: Frontmatter;
  try {
    reparsed = parseFrontmatter(newDoc);
  } catch {
    throw new Error(
      "Refusing to rewrite frontmatter — the rewritten block is not valid YAML, so an untouched key keeps " +
        "text this edit cannot keep (an alias whose anchor the edit removes)"
    );
  }
  if (reparsed.coerced || JSON.stringify(reparsed.data) !== JSON.stringify(normalizeDateOnly(data))) {
    throw new Error(
      "Refusing to rewrite frontmatter — the rewritten block does not parse back to the requested frontmatter"
    );
  }
  if (reparsed.content !== body) {
    throw new Error("Refusing to rewrite frontmatter — the rewrite would change the note body");
  }
  // A1-01 — an alias two untouched keys share must still be ONE object after the rewrite.
  const shared = new Map<unknown, string[]>();
  for (const region of regions) {
    const key = region.key;
    if (key === null || isDeleted(key) || isTouched(key)) continue;
    const value = sourceMapping[key];
    if (value === null || typeof value !== "object") continue;
    const group = shared.get(value);
    if (group === undefined) shared.set(value, [key]);
    else group.push(key);
  }
  for (const group of shared.values()) {
    const [firstKey, ...rest] = group;
    if (firstKey === undefined || rest.length === 0) continue;
    const reference = reparsed.data[firstKey];
    for (const key of rest) {
      if (reparsed.data[key] !== reference) {
        throw new Error(
          `Refusing to rewrite frontmatter — an alias shared by untouched keys would be split: ${group.join(", ")}`
        );
      }
    }
  }
  if (realByLine.size > 0) {
    const available = new Map<string, number>();
    for (const candidate of commentCandidates(blockLogicalLines(newBlock))) {
      available.set(candidate.text, (available.get(candidate.text) ?? 0) + 1);
    }
    for (const comment of realByLine.values()) {
      const left = available.get(comment.text) ?? 0;
      if (left === 0) throw new Error(`Refusing to rewrite frontmatter — this comment would be lost: ${comment.text}`);
      available.set(comment.text, left - 1);
    }
  }
  return newDoc;
}

/**
 * Serialize `data` over the frontmatter block of `source` while keeping every key this edit does not
 * change in the bytes the author wrote (A1-01 / GLM-01 / M4-NEW-01).
 *
 * `stringifyFrontmatter` re-emits the whole block from a canonical dump, which silently rewrote keys
 * the edit never touched: an unquoted integer beyond 2^53 lost its digits (GLM-01), a numeric scalar
 * lost its spelling (`1.10` → `1.1`, `+79991234567` → `79991234567`, `0x1A` → `26`, `1e3` → `1000` —
 * M4-NEW-01), and YAML anchors and aliases lost the link between them (A1-01). This rebuild keeps such
 * a key's own lines verbatim — comments, anchors, aliases, quoting and numeric spelling included — and
 * re-serializes ONLY the keys whose value differs from the block's own mapping; a key this edit deletes
 * is removed, and a key it adds is appended after the lines that belong to the last value (its
 * trailing blank lines and a nested comment included) and before the top-level comments that stay in
 * the block footer. A key the caller names in `explicitKeys` is also re-serialized when its own bytes
 * may spell an integer other than the one `data` carries for it (A1-35), and a blank line that only
 * separates a changed or deleted key from the entry below it is kept (A1-37).
 *
 * A comment that belongs to a key this edit does not change is preserved with that key, and a key the
 * edit keeps verbatim is never classified, so no classification ceiling bounds what an untouched key
 * may contain. A comment inside a key this edit changes cannot be preserved — one that closes a value
 * continuing below the key line included — so the edit is refused before any write; a comment on the
 * changed key's own line stays on that line, a comment that follows a value the key line completes
 * stays where it is, and a comment whose key this edit deletes moves to the block footer in source
 * order.
 *
 * A top-level entry written in a spelling this rebuild cannot resolve to one of the block's keys (a
 * quoted key that contains a colon, an explicit `? key`) bounds the region above it and is never
 * replaced, so a key such an entry declares can be neither changed nor deleted by this edit. The
 * block's own root indentation is honoured: an entry line is one at that indentation, and a deeper
 * line continues the entry above it. A note that opens no block is held to the same rule before its
 * canonical document is written: a key whose canonical dump has no key line this rebuild can resolve
 * is refused instead of created (A1-36), and the BOM the note opened with is preserved (GLM-24 /
 * M4-26).
 *
 * The result is verified before it is returned: the rebuilt document must re-parse to exactly `data`
 * with `coerced === false`, its body must equal `body`, every alias shared by untouched keys must still
 * be one object, every classified comment must still be present, and rebuilding the result once more
 * must return it unchanged. Any failure throws, so the caller refuses without writing.
 *
 * @param source - Raw note text whose frontmatter block is rebuilt (a leading BOM is preserved).
 * @param body - The exact post-frontmatter body the result must end with.
 * @param data - Target frontmatter object.
 * @param explicitKeys - The keys the caller requested explicitly; an explicitly requested key whose
 *   own bytes may spell an integer other than the one `data` carries for it is re-serialized even
 *   though the parsed values are equal (A1-35, see {@link explicitKeysNeedingRewrite}).
 * @returns The rebuilt document; the canonical {@link stringifyFrontmatter} document when `source`
 *   opens no frontmatter block (there is nothing to preserve).
 * @throws {Error} When the block is never closed or is not a YAML mapping, when a key this edit changes
 *   or deletes has no key line the rebuild can resolve, when a key would be created in a spelling a
 *   later edit cannot recognize, when a comment sits inside a key this edit
 *   changes (including one that closes a value continuing below the key line), when a neighbouring
 *   comment would come back attached to another entry, when a key this edit changes needs more than
 *   {@link MAX_CLASSIFIED_COMMENTS} classifications or its block is longer than
 *   {@link MAX_COMMENT_BLOCK_CHARS} UTF-16 code units, or when the rebuilt document fails verification.
 * @example
 * ```ts
 * const doc = stringifyFrontmatterPreservingUntouchedKeys(
 *   "---\nid: 1234567890123456789\nstatus: draft\n---\nBody.\n",
 *   "Body.\n",
 *   { id: 1234567890123456800, status: "published" } // `id` parses to the Number the edit reports
 * );
 * // → "---\nid: 1234567890123456789\nstatus: published\n---\nBody.\n"
 * ```
 */
export function stringifyFrontmatterPreservingUntouchedKeys(
  source: string,
  body: string,
  data: Record<string, unknown>,
  explicitKeys?: ReadonlySet<string>
): string {
  const rebuilt = rebuildFrontmatterPreservingUntouched(source, body, data, explicitKeys);
  const input = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  if (input === "" || frontmatterBounds(input) === null) return rebuilt;
  let reread: string;
  try {
    reread = rebuildFrontmatterPreservingUntouched(rebuilt, body, data, explicitKeys);
  } catch (err) {
    throw new Error(
      "Refusing to rewrite frontmatter — the rewritten block could not be read back: " +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (reread !== rebuilt) {
    throw new Error("Refusing to rewrite frontmatter — the rewritten block would be read back differently");
  }
  return rebuilt;
}
