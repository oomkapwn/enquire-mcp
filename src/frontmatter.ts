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
// NOT byte-identical on SCALAR RESOLUTION (v3.10.0-rc.54 audit FM-1/SC-2; re-verified UNCHANGED
// on js-yaml@5 in rc.6): the engine is js-yaml@5 (YAML 1.2 core), whereas gray-matter used
// js-yaml@3 (YAML 1.1). They resolve some scalar shapes DIFFERENTLY from the old gray-matter
// behavior, so a `frontmatter_set` edit re-persists them per YAML 1.2 (identical on @4 and @5):
//   • bare octal `0755` → 755 (v3: 493)    • leading-zero `0888` → 888 (v3: "0888")
//   • sexagesimal `12:34:56` / `1:30` → string (v3: 45296 / 90 ints)
//   • underscore ints `1_000` → "1_000" string (v3: 1000)
// These are pinned in `tests/frontmatter.test.ts` as the documented contract, not silently
// re-asserted as "byte-identical". Common frontmatter (tags, plain strings/ints) is unaffected.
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
// COMMENTS (L4-07) — `stringifyFrontmatter` re-emits the whole block from a canonical dump and
// drops every comment, so a `frontmatter_set` edit silently deleted author comments.
// `stringifyFrontmatterPreservingComments` rebuilds that same canonical dump and re-attaches the
// block's REAL comments (each comment-looking occurrence is classified by re-parsing the block
// without it), or refuses without writing when that cannot be verified. A comment keeps its
// attachment or the rewrite refuses: the key it belongs to is derived in the canonical spelling
// the parsed mapping uses, a key line whose key is not one of the block's own keys refuses, and a
// comment whose key still exists in the target data is never moved to the block footer.
// FM-01…FM-04 (re-audit of the 4.0.0 comment closure) — a comment also keeps its FORM (an inline
// comment stays on its key's own line), a column-0 line that declares one of the block's keys in
// a spelling the key-line recognizer cannot resolve refuses while the block carries a real
// comment, so does a top-level key the loader reads that no recognized key line declares (an
// alias value, `"z:code": *name`, is the shape that line-level test cannot parse alone), the
// "value continues below" test is taken in the block's own context, and the rebuild must be a
// fixed point of its own re-read.
// D-73 — the classification variant never repeats the line it replaces (a `#` line inside a block
// scalar stays CONTENT), and a key line whose spelling resolves to a key the canonical form does
// not name refuses while a real comment is attached to that line.
// DI-02 / DI-03 (audit of cb45ba1) — the candidate scan collects every whitespace-preceded `#` of a
// line that the line's own full-line candidate does not already own, so a real comment that follows
// a `#` inside a value is reached, classified and protected instead of being dropped by the
// canonical dump; an occurrence whose variant does not parse is CONTENT (the block parses as
// written, and a comment never changes whether it parses); and a comment whose key survives must
// come back attached to the same key in the same form when the rebuilt block is read again. A blank
// line does not break the contiguity between a comment and the key below it, and a comment that
// belongs to no key keeps its place above every key.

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
 * @param content - Body (no leading `---` delimiter).
 * @param data - Frontmatter object.
 */
export function stringifyFrontmatter(content: string, data: Record<string, unknown>): string {
  // rc.58 (FM-DATE-SILENT-MUTATION) — render bare/date-only Dates as YYYY-MM-DD, not full ISO.
  const dumped = dump(normalizeDateOnly(data) as Record<string, unknown>).trim();
  const block = dumped !== "{}" ? withNewline(OPEN) + withNewline(dumped) + withNewline(OPEN) : "";
  return block + withNewline(content);
}

/** One comment occurrence collected from a raw frontmatter block. */
interface FrontmatterComment {
  /** Comment text with surrounding whitespace removed; always starts with `#`. */
  text: string;
  /** Top-level key it was attached to, or `null` when it belongs to no key. */
  key: string | null;
  /** True when it followed that key's line instead of preceding it. */
  trailing: boolean;
  /** True when it sat on that key's own line instead of on a line of its own. */
  inline: boolean;
  /** True when it sits on a line BEFORE the block's first key line (a comment on that key's own line is not). */
  header: boolean;
  /** Position in the original block, so re-emitted comments keep their order. */
  seq: number;
}

/**
 * A column-0 `key:` / `key: value` logical line (the captured key is canonicalized by
 * {@link canonicalYamlKey}).
 *
 * L4-07 — a block-sequence entry is NOT a top-level key line, even when it carries a colon:
 * `- name: Анна` starts a mapping INSIDE a sequence item, so treating it as a top-level key
 * would both re-attach its inline comment to a key that never exists and hide the content
 * that follows a comment from the nested-attachment test.
 */
const TOP_LEVEL_KEY_RE = /^(?!-(?:\s|$))([^\s#][^:]*):(?:\s|$)/;

/** One logical line of a raw frontmatter block. */
interface BlockLine {
  /** The line without its terminator. */
  text: string;
  /** The line exactly as it appears in the block, terminator included. */
  raw: string;
}

/** Hard ceiling on a frontmatter block whose comments the rebuild preserves. */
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
 * A wrong result no longer moves a comment silently: {@link canonicalYamlKey} is validated against
 * the block's own mapping, so a spelling that does not resolve to one of its keys refuses the
 * rewrite instead of letting the comment fall to the block footer.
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
 * Collect the REAL comments of a raw frontmatter block, each attached to the
 * top-level key it belongs to.
 *
 * A full-line comment directly above a key leads that key; a comment that
 * follows a key's line (or follows content) trails it; a comment with no key
 * at all keeps `key: null` and is re-emitted at the TOP of the block.
 *
 * DI-03 — a BLANK line carries no content, so it does not break the contiguity between a comment and
 * the key below it: a comment separated from that key by blank lines alone leads it, exactly like a
 * comment directly above it. The canonical dump drops blank lines, so treating one as content made a
 * comment read as trailing the key ABOVE it while the rebuilt block read it as leading the key BELOW
 * it — an ordinary edit then refused (GLM A-01), or, for a comment above the first key, moved it to
 * the block footer with no refusal at all.
 *
 * L4-07 — a comment whose attachment is a NESTED element cannot be re-attached
 * by a canonical dump, so it is refused instead of moved: an indented
 * full-line comment, a full-line comment that still has content after it
 * before the next top-level key line (it sits inside a nested block — indented
 * OR compact, whose items are at column 0), an inline comment on a line that
 * is not a top-level key line, and an inline comment on a key line whose value
 * leaves a flow collection open. Top-level comments — leading, trailing on a
 * key line, and footer — are unchanged.
 *
 * The key a comment belongs to is the canonical spelling {@link canonicalYamlKey} derives, and a
 * line that looks like a top-level key line but whose key is not one of the block's own keys
 * refuses the rewrite: such a line sits inside a flow collection that continues from above (or
 * spells a key the canonical form does not resolve), so a comment on it would silently fall to
 * the block footer.
 *
 * FM-01 — a column-0 line the recognizer cannot resolve that still declares one of the block's own
 * top-level keys (`"z:code": A`) refuses the rewrite as well: every comment around it would be
 * placed by rules that do not see that key. The same refusal covers a top-level key the loader
 * reads that NO recognized key line declares — a line whose value is an alias (`"z:code": *name`)
 * does not parse on its own, so the line-level test above cannot see it. That refusal protects
 * comment PLACEMENT, so it runs
 * only in a block that carries a REAL comment — a block whose `#` occurrences are all classified
 * as content has nothing to place around that line. FM-04 — the "value continues below" test is
 * taken in the block's own context ({@link commentInsideOpenCollection}), so an alias whose anchor
 * is defined above is a complete value. Each comment records whether it sat on its key's own line
 * (`inline`), because the rebuild keeps that form. D-73 — a key line whose spelling resolves to a
 * key the canonical form does not name ({@link loaderKeyOf}) refuses too: next to the literal
 * spelling of the same escape it would otherwise satisfy the membership check and take that key's
 * comments with it. That check protects comment ATTACHMENT, so it runs only for a key line whose
 * OWN region carries a REAL comment — its own inline comment, a full-line comment that flushes onto
 * it, or a comment that trails it; a block whose `#` occurrences are all classified as content and
 * a comment that belongs to ANOTHER key do not trigger it. M-03 — the membership check that a key
 * line's canonical spelling names one of the block's keys protects attachment as well: it refuses
 * only while that line's own region carries a real comment, so an escaped spelling the loader
 * resolves to one of the block's own keys lands when nothing is attached to it.
 *
 * @param rawBlock - The original frontmatter block (no delimiters).
 * @returns Comments in source order; empty when the block carries none.
 * @throws {Error} When the block is too long to classify, needs more
 *   classifications than {@link MAX_CLASSIFIED_COMMENTS}, a real comment is attached to a nested
 *   element (L4-07), a key line's key is not one of the block's keys while a real comment is
 *   attached to that line's own region (L4-07, M-03), a line declares one of the block's keys in a
 *   spelling the recognizer cannot resolve while the block carries a real comment, or a top-level key
 *   of the block is declared by no line the recognizer resolves while the block carries a real
 *   comment (FM-01), or a key line's spelling resolves to a key the canonical form does not name
 *   while a real comment is attached to that line's own region (D-73).
 */
function collectFrontmatterComments(rawBlock: string): FrontmatterComment[] {
  const lines = blockLogicalLines(rawBlock);
  const candidates = commentCandidates(lines);
  if (candidates.length === 0) return [];
  if (rawBlock.length > MAX_COMMENT_BLOCK_CHARS) {
    throw new Error(`the block is longer than ${MAX_COMMENT_BLOCK_CHARS} characters`);
  }
  const real = classifyComments(rawBlock, lines, candidates);
  const mapping = parseBlockMapping(rawBlock);
  const realByLine = new Map<number, CommentCandidate>();
  for (const [index, candidate] of candidates.entries()) {
    if (real[index] === true) realByLine.set(candidate.line, candidate);
  }
  // L4-07 — for every line: does CONTENT follow it before the next top-level
  // key line (or the end of the block)? A comment that still has content after
  // it sits INSIDE a nested block, so it belongs to a nested element (a list
  // item, a nested mapping entry) — an attachment a canonical dump cannot
  // restore. Indentation alone is NOT the test: a compact block sequence keeps
  // every item at column 0, so a comment between two of its items has no
  // indented line after it and would otherwise be re-emitted after the whole
  // list, silently losing the item it describes.
  const nestedContentFollows = new Array<boolean>(lines.length).fill(false);
  {
    let sawContent = false;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (line === undefined) continue;
      nestedContentFollows[index] = sawContent;
      if (TOP_LEVEL_KEY_RE.test(line.text)) {
        sawContent = false;
        continue;
      }
      const isFullLineComment = realByLine.get(index)?.at === -1;
      if (!isFullLineComment && line.text.trim() !== "") {
        sawContent = true;
      }
    }
  }
  const comments: FrontmatterComment[] = [];
  let currentKey: string | null = null;
  // D-73 — the current key line's text when its spelling resolves to a key the canonical form does
  // not name; a comment that trails that line would attach to the key the loader never reads.
  let mismatchedLine: string | null = null;
  let pending: FrontmatterComment[] = [];
  let contentSinceKey = false;
  // DI-03 — whether a key line was already seen; a comment pushed before the first one keeps
  // `header: true`, which is the position a key-less comment must come back to.
  let sawKeyLine = false;
  let seq = 0;
  // FM-01 — the keys the lines the recognizer RESOLVED declare (the canonical key and the key the
  // loader reads from that spelling); every top-level key the loader reads from the block must be
  // among them (the coverage refusal after the loop).
  const declaredKeys = new Set<string>();
  const flush = (nextKey: string | null): void => {
    const contiguous = !contentSinceKey;
    for (const comment of pending) {
      if (contiguous && nextKey !== null) {
        comments.push({ ...comment, key: nextKey, trailing: false });
      } else {
        // D-73 — a comment that trails the CURRENT key line attaches to the key that line's spelling
        // canonicalizes to; when the loader reads another key from that spelling it would land on
        // the wrong key, so the rewrite refuses before writing anything.
        if (mismatchedLine !== null) throw new Error(unrecognizedKeySpellingError(mismatchedLine));
        comments.push({ ...comment, key: currentKey, trailing: currentKey !== null });
      }
    }
    pending = [];
    contentSinceKey = false;
  };
  for (const [index, line] of lines.entries()) {
    const candidate = realByLine.get(index);
    if (candidate?.at === -1) {
      // L4-07 — a full-line comment keeps its attachment only at column 0 and
      // outside a nested block. An indented comment, or one with content still
      // after it, belongs to a nested element: re-emitting it next to the
      // top-level key would keep its text and lose its meaning (`- Анна # не
      // звонить` and `- Борис # не звонить` would both become one footer note),
      // so the rewrite refuses before writing anything.
      if (line.text !== line.text.trimStart() || nestedContentFollows[index] === true) {
        throw new Error(nestedCommentAttachmentError(line.text));
      }
      seq += 1;
      pending.push({ text: candidate.text, key: null, trailing: false, inline: false, header: !sawKeyLine, seq });
      continue;
    }
    const keyMatch = TOP_LEVEL_KEY_RE.exec(line.text);
    if (keyMatch?.[1] !== undefined) {
      const key = canonicalYamlKey(keyMatch[1]);
      // D-73 — the canonical form must name the key the LOADER reads from this spelling; see
      // {@link loaderKeyOf}. The check protects comment attachment, so it applies only to a key line
      // whose OWN region carries a REAL comment: its own inline comment, or a full-line comment that
      // flushes onto it. A block whose `#` occurrences are all content has nothing to re-attach, and
      // a comment that belongs to ANOTHER key is placed by rules that spelling cannot disturb.
      const loaderKey = loaderKeyOf(keyMatch[1]);
      const spellingMismatch = loaderKey !== key;
      const ownsComment = candidate !== undefined || (pending.length > 0 && !contentSinceKey);
      // M-03 — the membership refusal protects comment ATTACHMENT too, so it fires only for a key line
      // whose own region carries a REAL comment. A line the loader reads as one of the block's own
      // keys (an escaped spelling the canonical form does not decode) with nothing attached to it is
      // an ordinary key line, and the edit lands.
      const loaderNamesBlockKey = loaderKey !== null && Object.hasOwn(mapping, loaderKey);
      if (!Object.hasOwn(mapping, key) && !(loaderNamesBlockKey && !ownsComment)) {
        throw new Error(unmatchedKeyLineError(line.text));
      }
      // FM-01 — a resolved key line declares BOTH keys: the one its canonical form names and the one
      // the loader reads from that spelling (D-73 — `"\x74itle"` canonicalizes to a raw key while the
      // loader reads `title` from that same line), so the coverage refusal after the loop never counts
      // a key this line owns as undeclared.
      declaredKeys.add(key);
      if (loaderKey !== null) declaredKeys.add(loaderKey);
      if (spellingMismatch && ownsComment) {
        throw new Error(unrecognizedKeySpellingError(line.text));
      }
      flush(key);
      currentKey = key;
      mismatchedLine = spellingMismatch ? line.text : null;
      sawKeyLine = true;
    } else {
      // FM-01 — a column-0 line the recognizer cannot resolve that the loader still reads as ONE of
      // the block's own top-level keys: every comment placed around it would be positioned by
      // rules that do not see that key, so the rewrite refuses before writing anything. That
      // refusal protects comment placement, so it applies only in a block that carries a REAL
      // comment: a block whose `#` occurrences are all content has nothing to place around it.
      if (realByLine.size > 0 && declaresBlockKey(line.text, mapping)) {
        throw new Error(unrecognizedKeyLineError(line.text));
      }
      // DI-03 — a blank line is not content, so it must not break the contiguity between a comment
      // and the key below it (see the function TSDoc).
      if (!isBlankYamlLine(line.text)) contentSinceKey = true;
      if (candidate !== undefined) {
        // L4-07 — an inline comment on a line that is not a top-level key line
        // belongs to a nested element; refuse rather than move it.
        throw new Error(nestedCommentAttachmentError(line.text));
      }
    }
    if (candidate !== undefined) {
      // L4-07 / FM-04 — an inline comment on a key line whose value continues below sits INSIDE
      // that collection and describes one of its elements; re-emitting it after the key's region
      // would keep its text and lose which element it describes. The test is taken in the block's
      // own context, so an alias whose anchor is defined above is a complete value.
      if (commentInsideOpenCollection(lines, index, candidate.at, currentKey)) {
        throw new Error(nestedCommentAttachmentError(line.text));
      }
      seq += 1;
      comments.push({
        text: candidate.text,
        key: currentKey,
        trailing: true,
        inline: true,
        header: !sawKeyLine,
        seq
      });
    }
  }
  flush(null);
  // FM-01 — every top-level key the LOADER reads from this block must be declared by a line the
  // recognizer resolved. A line it cannot resolve is read as a continuation of the previous key, so a
  // comment after it attaches to that key and moves when the key is deleted; {@link declaresBlockKey}
  // cannot see the shape whose VALUE is an alias (`"z:code": *name` has no anchor on its own line).
  // A resolved line counts for the key its canonical form names AND for the key the loader reads from
  // its spelling (D-73), so a comment that belongs to another key around such a line still lands.
  // The refusal protects comment PLACEMENT, so it applies only to a block that carries a REAL comment.
  if (realByLine.size > 0) {
    for (const key of Object.keys(mapping)) {
      if (!declaredKeys.has(key)) throw new Error(undeclaredBlockKeyError(key));
    }
  }
  return comments;
}

/**
 * L4-07 — the refusal for a comment whose attachment to a nested element cannot be preserved.
 *
 * @param lineText - The logical line the comment sits on.
 * @returns The refusal message; the caller throws it before any write.
 */
function nestedCommentAttachmentError(lineText: string): string {
  return (
    "a comment is attached to a nested element, and re-emitting it next to the top-level key would lose that " +
    `attachment: ${lineText.trim()}`
  );
}

/**
 * L4-07 — the refusal for a line that looks like a top-level key line but whose key is not one of
 * the block's own keys, so a comment on it cannot be re-attached to a key.
 *
 * @param lineText - The logical line the key was derived from.
 * @returns The refusal message; the caller throws it before any write.
 */
function unmatchedKeyLineError(lineText: string): string {
  return (
    "this line looks like a top-level key line, but its key is not one of the block's keys, so a " +
    `comment on it cannot be re-attached: ${lineText.trim()}`
  );
}

/**
 * FM-01 — does `lineText`, taken alone, declare ONE of the block's own top-level keys?
 *
 * A column-0 line the key-line recognizer cannot resolve is still a top-level key of the block for
 * the loader when its own spelling carries the separator (`"z:code": A`, whose quoted key contains
 * a colon). Only that exact shape counts: the line must start at column 0, parse on its own to a
 * mapping, and declare exactly one key the block's own mapping has. A line whose VALUE is an alias
 * (`"z:code": *name`) has no anchor on its own and does not parse alone, so this test cannot see it;
 * the coverage refusal in {@link collectFrontmatterComments} covers that shape.
 *
 * @param lineText - The logical line, without its terminator.
 * @param mapping - The block's own top-level mapping.
 * @returns True when the line alone declares one of the block's keys.
 */
function declaresBlockKey(lineText: string, mapping: Record<string, unknown>): boolean {
  if (isYamlSpace(lineText.charCodeAt(0))) return false;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseBlockMapping(lineText);
  } catch {
    return false;
  }
  const keys = Object.keys(parsed);
  const [firstKey] = keys;
  return keys.length === 1 && firstKey !== undefined && Object.hasOwn(mapping, firstKey);
}

/**
 * FM-01 — the refusal for a line that declares one of the block's own top-level keys in a spelling
 * the key-line recognizer cannot resolve, so a comment next to it cannot be placed reliably.
 *
 * @param lineText - The logical line the key was derived from.
 * @returns The refusal message; the caller throws it before any write.
 */
function unrecognizedKeyLineError(lineText: string): string {
  return (
    "this line declares one of the block's top-level keys in a spelling that cannot be recognized, so a " +
    `comment next to it cannot be re-attached: ${lineText.trim()}`
  );
}

/**
 * FM-01 — the refusal for a top-level key of the block that NO line the key-line recognizer resolves
 * declares, so a comment next to it cannot be placed reliably.
 *
 * @param key - The block's own top-level key no recognized key line declares.
 * @returns The refusal message; the caller throws it before any write.
 */
function undeclaredBlockKeyError(key: string): string {
  return (
    "this block declares a top-level key that no recognizable key line declares, so a comment next " +
    `to it cannot be re-attached: ${key}`
  );
}

/**
 * D-73 — the key the LOADER reads from a captured key spelling, or `null` when that spelling does not
 * parse to exactly one key on its own.
 *
 * {@link unquoteYamlKey} decodes only the two escapes it can prove (`\"` and `\\`), so a spelling
 * that carries any other YAML escape (`"\x74itle"`, which the loader reads as `title`) canonicalizes
 * to a string the loader never produces. A block that ALSO carries the literal spelling
 * (`'\x74itle'`) then satisfies the membership check for both lines, and a comment on the escaped
 * line would be re-attached to the literal key. Parsing the captured spelling on its own settles what
 * the loader reads; a spelling that does not parse to exactly one key is treated as unresolvable.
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
 * D-73 — the refusal for a key line whose spelling resolves to a key the canonical form does not
 * name, so a comment attached to it would land on another key.
 *
 * @param lineText - The logical line the key was derived from.
 * @returns The refusal message; the caller throws it before any write.
 */
function unrecognizedKeySpellingError(lineText: string): string {
  return (
    "this key line's spelling resolves to a key the canonical form does not name, so a comment on it " +
    `cannot be re-attached: ${lineText.trim()}`
  );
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
 * Split a canonical dump into its top-level key regions (one region per column-0 key line).
 *
 * The region key goes through {@link canonicalYamlKey}, the same canonicalization the collector
 * applies to the original block, so a comment and the region it must land in always name one key.
 */
function splitTopLevelRegions(text: string): Array<{ key: string | null; lines: string[] }> {
  const regions: Array<{ key: string | null; lines: string[] }> = [];
  for (const line of blockLines(text)) {
    const match = TOP_LEVEL_KEY_RE.exec(line);
    const last = regions[regions.length - 1];
    if (match?.[1] !== undefined || last === undefined) {
      regions.push({ key: match?.[1] !== undefined ? canonicalYamlKey(match[1]) : null, lines: [line] });
    } else {
      last.lines.push(line);
    }
  }
  return regions;
}

/**
 * M-04 — the canonical key of the LAST top-level key line of `block`, or `null` when the block
 * declares none. A full-line comment that trails that key is a block FOOTER comment: it documents
 * the end of the block, so it stays there when an edit appends a key (the owner's footer decision of
 * 21.12.2026 — a comment never lands above the neighbouring field the edit added).
 *
 * @param block - Raw frontmatter block (no delimiters).
 * @returns The last key line's canonical key, or `null`.
 */
function lastKeyLineKey(block: string): string | null {
  let last: string | null = null;
  for (const line of blockLines(block)) {
    const match = TOP_LEVEL_KEY_RE.exec(line);
    if (match?.[1] !== undefined) last = canonicalYamlKey(match[1]);
  }
  return last;
}

/**
 * M-04 — true for a full-line comment that trails the last key line of its block.
 *
 * @param comment - One collected comment.
 * @param lastKey - {@link lastKeyLineKey} of the block the comment was collected from.
 * @returns True when the comment is a block footer comment.
 */
function isFooterComment(comment: FrontmatterComment, lastKey: string | null): boolean {
  return lastKey !== null && comment.trailing && !comment.inline && comment.key === lastKey;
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

/**
 * Serialize `data` over the frontmatter block of `source` while preserving the
 * block's author comments (L4-07).
 *
 * `stringifyFrontmatter` re-emits the whole block from a canonical dump, which
 * silently drops every comment. This rebuild emits that same canonical dump —
 * so the data is identical — and re-attaches each REAL comment of the ORIGINAL
 * block to the key it was attached to, in the FORM it had: an inline comment
 * stays on its key's own line (FM-02 — a separate line would be read as leading
 * the NEXT key), a full-line comment stays a line of its own. Comments whose key
 * no longer exists go to the block footer, in source order; a comment whose key
 * still exists in `data` is never moved there — the rewrite refuses instead.
 * A comment that belongs to no key (a block whose lines declare no key at all)
 * keeps its place ABOVE every key: it is emitted before the first region, never
 * in the footer (DI-03).
 * Nothing is written by this function; the caller writes only what it returns.
 *
 * A `#` inside a block scalar or a multi-line quoted scalar is CONTENT, not a
 * comment: every comment-looking occurrence the scan reaches is classified by
 * re-parsing the block without it (an identical mapping proves it is a
 * comment), so no comment it reaches is ever fabricated or dropped. DI-02 — the
 * scan reaches every whitespace-preceded `#` of a line that the line's own
 * full-line candidate does not already own, so a real comment that follows a
 * `#` inside a value is classified and protected like any other; the
 * occurrences after a proven comment belong to that comment's own text. M-05 —
 * an occurrence whose variant does not parse is content, not an ambiguity.
 *
 * A comment attached to a NESTED element is refused for the same reason: the
 * rebuild can keep its text, but not which list item, flow element or nested
 * entry it describes, so preserving it would silently move it (L4-07).
 *
 * The result is verified before it is returned: the rebuilt document must
 * re-parse to exactly `data` with `coerced === false`, its body must equal
 * `body`, every classified comment must still be present, every region of the
 * dump must be exactly one requested key, rebuilding the result once more
 * must return it unchanged — a representation the serializer would read back
 * differently is never written (FM-02) — and every comment whose key survives
 * in `data` must come back attached to that key, on the same side of it and in
 * the same form when the rebuilt block is read again, while a comment that
 * belongs to no key must come back above every key line (DI-03). Any failure
 * throws, so the caller refuses without writing.
 *
 * @param source - Raw note text whose frontmatter block is rebuilt (a leading BOM is preserved).
 * @param body - The exact post-frontmatter body the result must end with.
 * @param data - Target frontmatter object.
 * @returns The rebuilt document, or `null` when `source` has no frontmatter
 *   block or that block carries no comment — the caller then uses
 *   {@link stringifyFrontmatter}.
 * @throws {Error} When the block's comments cannot be preserved verifiably: a
 *   comment attached to a nested element, a key line whose key is not one of
 *   the block's keys while a comment is attached to that line (M-03), a line that
 *   declares one of the block's keys in a spelling the recognizer cannot
 *   resolve, or a top-level key of the block that no recognizable key line
 *   declares, while the block carries a real comment (FM-01), a key line whose
 *   spelling resolves to a key the canonical form does not name while a comment
 *   is attached to that line (D-73), a comment whose key still exists in `data`
 *   but got no region in the dump, a dump that does not expose one region per
 *   requested key, a block that is never closed, a block longer than
 *   {@link MAX_COMMENT_BLOCK_CHARS} or needing more than
 *   {@link MAX_CLASSIFIED_COMMENTS} classifications, a rebuild that
 *   fails re-parse, data, body or comment-retention verification, a rebuild
 *   its own re-read refuses or changes (FM-02), a comment whose key survives
 *   in `data` but comes back attached to another key, or a comment that
 *   belongs to no key that would come back below a key line (DI-03).
 * @example
 * ```ts
 * const doc = stringifyFrontmatterPreservingComments(
 *   "---\n# keep me\nstatus: draft\n---\nBody.\n",
 *   "Body.\n",
 *   { status: "published" }
 * );
 * // → "---\n# keep me\nstatus: published\n---\nBody.\n"
 * ```
 */
export function stringifyFrontmatterPreservingComments(
  source: string,
  body: string,
  data: Record<string, unknown>
): string | null {
  const rebuilt = rebuildFrontmatterPreservingComments(source, body, data);
  if (rebuilt === null) return null;
  // FM-02 — the rebuild must be a fixed point of its own re-read: a block the serializer would
  // interpret differently on the NEXT edit (a comment it would attach to another key, or refuse)
  // is never written.
  let reread: string | null;
  try {
    reread = rebuildFrontmatterPreservingComments(rebuilt, body, data);
  } catch (err) {
    throw new Error(
      "Refusing to rewrite frontmatter — the rebuilt block could not be read back: " +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (reread !== rebuilt) {
    throw new Error("Refusing to rewrite frontmatter — the rebuilt block would be read back differently");
  }
  // DI-03 — a byte-identical fixed point can still move a comment to another key: the canonical dump
  // drops the blank line that made the comment trail its key, so the NEXT read attaches it to the
  // following key. The attachment is compared between the block the rebuild started from and the
  // block it produced.
  verifyCommentAttachmentPreserved(source, rebuilt, data);
  return rebuilt;
}

/**
 * DI-03 — every comment of `source` whose key survives in `data` must come back attached to that
 * key, on the same side of it and in the same form when the rebuilt block is read again, and a
 * comment that belongs to no key must come back ABOVE every key line.
 *
 * A comment whose key no longer exists in `data` moves to the block footer by design and is not
 * required to keep an attachment; whatever place it gets, the NEXT read attaches it to a surviving
 * key, because a block that carries keys has no position that leaves a comment unattached. A
 * comment that belongs to no key keeps `key: null` in its own block, but the rebuilt block may give
 * it the first key the target data adds — what it must never do is put a key line above it. The
 * comparison is a multiset of attachments, so two comments with the same text on different keys
 * cannot satisfy each other.
 *
 * M-04 — a block FOOTER comment (a full-line comment that trailed the last key line of its block)
 * must come back as a block footer comment, whatever key the rebuilt block ends with: it stays at
 * the end of the block, and the next read attaches it to the last key the edit left there.
 *
 * @param source - The document the rebuild started from.
 * @param rebuilt - The rebuilt document.
 * @param data - Target frontmatter object.
 * @throws {Error} When a comment of `source` whose key survives in `data` does not come back
 *   attached to that key in the same form, a block footer comment does not come back as one, or a
 *   comment that belongs to no key comes back below a key line.
 */
function verifyCommentAttachmentPreserved(source: string, rebuilt: string, data: Record<string, unknown>): void {
  const beforeBlock = rawBlockOf(source);
  const afterBlock = rawBlockOf(rebuilt);
  if (beforeBlock === null || afterBlock === null) return;
  const beforeFooterKey = lastKeyLineKey(beforeBlock);
  const afterFooterKey = lastKeyLineKey(afterBlock);
  const available = new Map<string, number>();
  const availableAboveKeys = new Map<string, number>();
  for (const comment of collectFrontmatterComments(afterBlock)) {
    const signature = commentAttachment(comment, isFooterComment(comment, afterFooterKey));
    available.set(signature, (available.get(signature) ?? 0) + 1);
    if (comment.header) availableAboveKeys.set(comment.text, (availableAboveKeys.get(comment.text) ?? 0) + 1);
  }
  for (const comment of collectFrontmatterComments(beforeBlock)) {
    if (comment.key === null) {
      const above = availableAboveKeys.get(comment.text) ?? 0;
      if (above === 0) {
        throw new Error(
          `Refusing to rewrite frontmatter — this comment would not stay above every key on the next read: ${comment.text}`
        );
      }
      availableAboveKeys.set(comment.text, above - 1);
      continue;
    }
    if (!Object.hasOwn(data, comment.key)) continue;
    const signature = commentAttachment(comment, isFooterComment(comment, beforeFooterKey));
    const left = available.get(signature) ?? 0;
    if (left === 0) {
      throw new Error(
        `Refusing to rewrite frontmatter — this comment would not stay attached to its key on the next read: ${comment.text}`
      );
    }
    available.set(signature, left - 1);
  }
}

/**
 * Stable signature of one comment's attachment — its text, the key it belongs to, the side of that
 * key it sits on and the form it takes. A block FOOTER comment (M-04) signs with `null` instead of
 * its key, so it must come back as a footer comment whatever key the rebuilt block ends with; it
 * still signs `trailing: true`, which no key-less comment carries.
 *
 * @param comment - One collected comment.
 * @param footer - True when the comment is a block footer comment.
 * @returns A signature two comments share exactly when their attachments are identical.
 */
function commentAttachment(comment: FrontmatterComment, footer: boolean): string {
  return JSON.stringify([comment.text, footer ? null : comment.key, comment.trailing, comment.inline]);
}

/**
 * The raw frontmatter block of `doc` — no delimiters, no BOM — or `null` when `doc` opens no block.
 *
 * @param doc - Raw note text.
 * @returns The block exactly as it appears in `doc`, or `null`.
 */
function rawBlockOf(doc: string): string | null {
  const input = doc.charCodeAt(0) === 0xfeff ? doc.slice(1) : doc;
  if (input === "") return null;
  const bounds = frontmatterBounds(input);
  if (bounds === null) return null;
  return input.slice(bounds.matterStart, bounds.closeStart === -1 ? input.length : bounds.closeStart);
}

/**
 * One comment-preserving rebuild of `source`; {@link stringifyFrontmatterPreservingComments} runs it
 * twice, so the result is a fixed point of its own re-read.
 *
 * M-02 — a region whose canonical dump carries continuation lines while the NEXT region has leading
 * comments is re-emitted as one verified flow line, so the expansion cannot turn those comments into
 * trailing comments of this key. M-04 — a full-line comment that trailed the last key line of the
 * source block is emitted in the block footer, so appending a key keeps it at the end of the block.
 *
 * @param source - Raw note text whose frontmatter block is rebuilt (a leading BOM is preserved).
 * @param body - The exact post-frontmatter body the result must end with.
 * @param data - Target frontmatter object.
 * @returns The rebuilt document, or `null` when `source` has no frontmatter block or that block
 *   carries no comment.
 * @throws {Error} When the block's comments cannot be preserved verifiably.
 */
function rebuildFrontmatterPreservingComments(
  source: string,
  body: string,
  data: Record<string, unknown>
): string | null {
  const bom = source.charCodeAt(0) === 0xfeff ? "\ufeff" : "";
  const input = bom === "" ? source : source.slice(1);
  if (input === "") return null;
  const bounds = frontmatterBounds(input);
  if (bounds === null) return null;
  const { matterStart, closeStart } = bounds;
  const rawBlock = input.slice(matterStart, closeStart === -1 ? input.length : closeStart);
  let collected: FrontmatterComment[];
  try {
    collected = collectFrontmatterComments(rawBlock);
  } catch (err) {
    throw new Error(
      "Refusing to rewrite frontmatter — its comments cannot be preserved verifiably: " +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (collected.length === 0) return null;
  if (closeStart === -1) {
    throw new Error("Refusing to rewrite frontmatter — the block is never closed, so its comments cannot be preserved");
  }
  const openingLine = logicalLineAt(input, 0);
  const eol = input.slice(openingLine.textEnd, matterStart);
  const dumped = dump(normalizeDateOnly(data) as Record<string, unknown>).trim();
  const regions = dumped === "{}" ? [] : splitTopLevelRegions(dumped);
  // FM-01 — the regions must be exactly the requested keys, one region each, in the dump's own
  // order: a key line the recognizer cannot resolve would otherwise be absorbed into the previous
  // key's region and move that key's comments past it.
  const requestedKeys = Object.keys(data);
  const regionKeys = regions.map((region) => region.key);
  if (regionKeys.length !== requestedKeys.length || regionKeys.some((key, index) => key !== requestedKeys[index])) {
    throw new Error("Refusing to rewrite frontmatter — the canonical dump has no region for every requested key");
  }

  const byKey = new Map<string, { leading: FrontmatterComment[]; trailing: FrontmatterComment[] }>();
  // DI-03 — a comment that belongs to no key sat before every key line of its block (a block whose
  // lines declare no key at all), so it is emitted BEFORE the first region. Moving it to the block
  // footer would put it below a key line and change what it documents on the next read.
  const top: FrontmatterComment[] = [];
  // M-04 — a full-line comment that trailed the LAST key line of the source block is a block FOOTER
  // comment: it stays at the end of the block when the edit appends a key, so the next read never
  // turns it into the leading comment of the key the edit added.
  const footer: FrontmatterComment[] = [];
  const lastSourceKey = lastKeyLineKey(rawBlock);
  for (const comment of collected) {
    if (comment.key === null) {
      top.push(comment);
      continue;
    }
    if (isFooterComment(comment, lastSourceKey)) {
      footer.push(comment);
      continue;
    }
    const bucket = byKey.get(comment.key) ?? { leading: [], trailing: [] };
    if (comment.trailing) bucket.trailing.push(comment);
    else bucket.leading.push(comment);
    byKey.set(comment.key, bucket);
  }

  // M-02 — a re-emitted region cannot name an anchor the canonical dump defined elsewhere, so the
  // flow form is only attempted while the dump carries no anchor or alias.
  const allowFlow = !dumped.includes("&ref_") && !dumped.includes("*ref_");
  const emittedKeys = new Set<string>();
  const dumpLines: string[] = [];
  for (const [index, region] of regions.entries()) {
    const bucket = region.key === null ? undefined : byKey.get(region.key);
    if (region.key !== null && bucket !== undefined) {
      for (const comment of bucket.leading) dumpLines.push(comment.text);
      emittedKeys.add(region.key);
    }
    const regionLines = [...region.lines];
    // M-02 — a comment that LEADS the next region sat directly under this key's line in the source
    // (the collector attached it to the next key because nothing content-bearing lay between them).
    // The canonical dump expands a flow collection into continuation lines, which the next read
    // would count as content and re-attach that comment to THIS key, so this region is re-emitted
    // as one flow line and the attachment the source had survives.
    const nextRegion = regions[index + 1];
    const nextKey = nextRegion === undefined ? null : nextRegion.key;
    const nextBucket = nextKey === null ? undefined : byKey.get(nextKey);
    const nextLeads = nextBucket === undefined ? [] : nextBucket.leading;
    if (allowFlow && regionLines.length > 1 && nextLeads.length > 0) {
      const flowLine = flowRegionLine(region.key, data);
      if (flowLine !== null) regionLines.splice(0, regionLines.length, flowLine);
    }
    for (const comment of bucket?.trailing ?? []) {
      // FM-02 — a comment keeps the FORM it had. An inline comment stays on its key's own line: as
      // a line of its own it would be read as leading the NEXT key, and deleting that key would
      // then move it to the block footer. A full-line comment stays a line of its own.
      if (comment.inline) {
        const keyLine = regionLines[0];
        if (keyLine === undefined) {
          throw new Error("Refusing to rewrite frontmatter — a region of the canonical dump has no key line");
        }
        regionLines[0] = `${keyLine} ${comment.text}`;
      } else {
        regionLines.push(comment.text);
      }
    }
    dumpLines.push(...regionLines);
  }
  const leftovers: FrontmatterComment[] = [];
  for (const [key, bucket] of byKey) {
    if (emittedKeys.has(key)) continue;
    // L4-07 — a comment whose key still exists in the target data must land in that key's region;
    // the canonical dump emitted no region for it, so its attachment cannot be restored and the
    // rewrite refuses instead of moving it to the block footer.
    if (Object.hasOwn(data, key)) {
      throw new Error(`Refusing to rewrite frontmatter — a comment cannot stay attached to its key: ${key}`);
    }
    leftovers.push(...bucket.leading, ...bucket.trailing);
  }
  top.sort((left, right) => left.seq - right.seq);
  const tail = [...leftovers, ...footer];
  tail.sort((left, right) => left.seq - right.seq);
  const lines: string[] = [];
  for (const comment of top) lines.push(comment.text);
  lines.push(...dumpLines);
  for (const comment of tail) lines.push(comment.text);

  const newBlock = lines.length === 0 ? "" : `${lines.join(eol)}${eol}`;
  const newDoc = `${bom}${input.slice(0, matterStart)}${newBlock}${input.slice(closeStart)}`;

  let reparsed: Frontmatter;
  try {
    reparsed = parseFrontmatter(newDoc);
  } catch {
    throw new Error("Refusing to rewrite frontmatter — the comment-preserving rebuild is not valid YAML");
  }
  if (reparsed.coerced || JSON.stringify(reparsed.data) !== JSON.stringify(normalizeDateOnly(data))) {
    throw new Error(
      "Refusing to rewrite frontmatter — the comment-preserving rebuild does not parse back to the requested frontmatter"
    );
  }
  if (reparsed.content !== body) {
    throw new Error("Refusing to rewrite frontmatter — the comment-preserving rebuild would change the note body");
  }
  const available = new Map<string, number>();
  for (const candidate of commentCandidates(blockLogicalLines(newBlock))) {
    available.set(candidate.text, (available.get(candidate.text) ?? 0) + 1);
  }
  for (const comment of collected) {
    const left = available.get(comment.text) ?? 0;
    if (left === 0) {
      throw new Error(`Refusing to rewrite frontmatter — this comment would be lost: ${comment.text}`);
    }
    available.set(comment.text, left - 1);
  }
  return newDoc;
}
