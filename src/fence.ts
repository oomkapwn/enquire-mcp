// Shared block-code-fence delimiter detection, used by every line-by-line `inFence`
// walker in the codebase (write.ts backlink/replace rewriters, read.ts heading map,
// fts5.ts breadcrumb enrichment). Extracted to one leaf so a fix lands everywhere and
// no walker can drift back to a naive `/^\s*(```|~~~)/` toggle (enforced by
// tests/fence-toggle-invariant.test.ts).
//
// v3.11.5-rc.2 (post-rc.1 re-sweep) — rc.1 fixed the WRITE-FENCE-TOGGLE-INLINE-SPAN MED
// in write.ts but left two read-path siblings live: readNote(format:"map") dropped every
// heading after a line-leading inline span, and fts5 breadcrumb attribution was frozen.
// Same class, so the fix is a shared primitive + an inventory invariant, not three edits.
//
// v4.0.0 (audit A2-08 / A1-02) — the automaton now reads the CONTAINER a fence is written
// in. A block-quote / callout marker (`>`) is stripped before a delimiter is
// recognized, and so is a list marker on an OPENER line, so `> ```js`, `> - ```md` and
// `- ~~~` open a fence at their own container; the opening quote depth and the opening list
// item's content column become part of the state, and a fence closes only on a delimiter at
// that same depth and at or below that column. A line that leaves the container ends the
// fence and is read again at its own depth, which is what CommonMark does. A walker over the
// whole note passes its first line through `fenceInputLine`, so a leading UTF-8 BOM can no
// longer hide an opener. Pre-fix, `> ```js` was ordinary text, so `replace_in_notes` and
// `rename_note` rewrote the code inside a callout or quote. Where a note's frontmatter block
// ends is a `src/frontmatter.ts` question (`acceptedFrontmatterLineCount`), not a fence one.
//
// v4.0.1 (audit A2-14 / A2-15 / GLM-25 / M4-22 — plan PR 1) — the opener's containers are an
// ORDERED CHAIN (outermost first) and every line is read with its tabs expanded to the next stop
// of four, which is how CommonMark reads block structure. The v4.0.0 state kept one quote depth
// plus one ABSOLUTE content column, and every defect this revision closes came from comparing
// that column in the wrong coordinate system: a delimiter indented to the item's content column
// was indented code and never closed the fence, a fence opened on a continuation line of an open
// item carried no marker of its own and was never recognized, a tab after a quote or list marker
// was not consumed by the marker, an item inside a quote was measured from the line start instead
// of from the quote's content (so a differing outer indent before `>` ended it), and a delimiter
// that left an outer item before its quote marker closed the fence it had left. A walker carries
// the containers it is inside in a {@link FenceContainerContext}; the state keeps the chain the
// fence was opened in. The chain keeps the container rules CommonMark applies around a fence as
// well: a thematic break opens no item, a marker with nothing behind it opens an empty item that
// ends at the next blank line and cannot interrupt a paragraph, and a line may omit the prefixes
// around it only while a paragraph is open and the line continues it — a blank line, a heading, a
// fence, a thematic break, a list item, a block quote or an HTML block that can interrupt a
// paragraph ends it. A line that omits a prefix keeps every container inside the one it omitted,
// unread. Where no paragraph is open, a complete tag on its own opens an HTML block (type 7)
// instead of a paragraph. A raw-text tag starts a block as CommonMark §4.6 says; where no paragraph
// is open, a lone `<pre/>` and a closing `</pre>` open one too, as GitHub's cmark-gfm renderer read
// it through the Markdown API on 2026-12-31 — two starts the letter does not have and, like a
// type-7 tag, neither closes an open paragraph. Top-level behaviour is unchanged:
// `opensBlockFence("    ```")` and `opensBlockFence("\t```")` stay `false`, and a top-level state
// keeps the `{ char, runLength }` shape every existing caller and assertion already uses. Two boundaries
// stay as they were in v4.0.0: the lifetime of an HTML block is not tracked, so a fence-shaped line
// inside an HTML comment is still read as a fence, and a line that carries no container prefix is
// never read as a fence opener.

/**
 * Is `line` a valid BLOCK code-fence opener when the parser is currently
 * outside a fence? Backtick info strings may not contain another backtick, so
 * a line-leading self-contained span such as `` ```code``` text `` is not an
 * opener. Closing admission is stateful and handled by {@link advanceFence}.
 *
 * Leading whitespace is allowed (CommonMark permits up to 3 spaces of indent), and so are
 * block-quote / callout markers and one list marker: `> ```js`, `> - ```md` and `- ~~~` open
 * a fence in their own container. Tabs are read as the columns they expand to, so a tab after
 * a marker belongs to the marker (`>\t```js`, `-\t```js`) while two tabs after it leave six
 * columns of indentation and stay indented code. Returns `false` for a plain line, an inline
 * code span (`` `x` ``), or a bare non-fence line.
 *
 * @example
 * opensBlockFence("```");                 // true  (bare open/close)
 * opensBlockFence("```js");               // true  (info-string open)
 * opensBlockFence("   ~~~");              // true  (indented fence)
 * opensBlockFence("> ```js");             // true  (callout / block-quote fence)
 * opensBlockFence("- ```md");             // true  (fence opening a list item)
 * opensBlockFence(">\t```js");            // true  (tab consumed by the quote marker)
 * opensBlockFence("    ```");             // false (indented code)
 * opensBlockFence("\t```");               // false (indented code)
 * opensBlockFence("```inline``` text");   // false (self-contained inline span)
 * opensBlockFence("plain text");          // false
 */
export function opensBlockFence(line: string): boolean {
  return blockFenceDelimiter(line) !== null;
}

/** Fence marker character. */
export type FenceChar = "`" | "~";

/** One container a fence opener was written in. */
export interface FenceContainer {
  /** `"quote"` for a block-quote / callout marker, `"list"` for a list item. */
  kind: "quote" | "list";
  /**
   * For a list item: the column its content starts at, measured from the content of the
   * container around it. `0` for a quote marker, which carries no indentation of its own.
   */
  column: number;
  /**
   * For a list item that has no content line yet: a marker followed by nothing but spaces. Such
   * an item ends at the next blank line and cannot interrupt a paragraph (CommonMark §5.2).
   */
  empty?: true;
  /** For an ordered list item: the number its marker spells. Omitted for a bullet. */
  number?: number;
}

/** Exact opening marker required to recognize its matching close. */
export interface FenceState {
  char: FenceChar;
  runLength: number;
  /**
   * The containers the opener was written in, outermost first. Omitted at the top level, so a
   * top-level marker keeps exactly the shape every existing caller and assertion already uses;
   * a fence inside a container closes only on a delimiter that is still inside every container
   * of this chain (see {@link advanceFence}).
   */
  containers?: FenceContainer[];
}

const BOM = 0xfeff;
const SPACE = 0x20;
const TAB = 0x09;
const QUOTE_MARKER = 0x3e;
const HYPHEN = 0x2d;
const ASTERISK = 0x2a;
const PLUS = 0x2b;
const HASH = 0x23;
const LESS_THAN = 0x3c;
const UNDERSCORE = 0x5f;
const BACKTICK = 0x60;
const TILDE = 0x7e;
const BANG = 0x21;
const QUESTION = 0x3f;
const SLASH = 0x2f;
const GREATER_THAN = 0x3e;
const EQUALS = 0x3d;
const DOT = 0x2e;
const PAREN = 0x29;
const COLON = 0x3a;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const ZERO = 0x30;
const NINE = 0x39;
const TAB_STOP = 4;

const NO_CONTAINERS: readonly FenceContainer[] = [];

interface ContainerLine {
  /** The containers consumed from the line, outermost first. */
  containers: FenceContainer[];
  /** Offset in the tab-expanded line where the content after every consumed container starts. */
  contentStart: number;
  /** The line without the consumed container prefixes. */
  content: string;
}

interface FenceRun {
  char: FenceChar;
  runLength: number;
  rest: string;
}

interface ContainerWalk {
  /** How many of the walked containers still contain the line. */
  kept: number;
  /** Offset in the tab-expanded line where the content of the `kept` containers starts. */
  offset: number;
}

/**
 * Offset just past a CommonMark list marker (`-`, `*`, `+`, or up to nine digits followed by
 * `.` or `)`) at `at`, or -1 when the line does not open a list item there.
 */
function listMarkerEnd(line: string, at: number): number {
  const code = line.charCodeAt(at);
  if (code === HYPHEN || code === ASTERISK || code === PLUS) return at + 1;
  let cursor = at;
  let digits = 0;
  while (cursor < line.length && digits < 9 && line.charCodeAt(cursor) >= ZERO && line.charCodeAt(cursor) <= NINE) {
    cursor += 1;
    digits += 1;
  }
  if (digits === 0) return -1;
  const next = line.charCodeAt(cursor);
  if (next !== DOT && next !== PAREN) return -1;
  return cursor + 1;
}

/**
 * The line as CommonMark reads block structure: every tab expanded to the next stop of four.
 *
 * A tab a container prefix consumes only partly leaves its remaining columns as spaces, which is
 * exactly what a whole-line expansion produces, so every column below is a plain character count.
 * A line without a tab is returned unchanged.
 */
function visualLine(line: string): string {
  if (line.indexOf("\t") === -1) return line;
  let out = "";
  let column = 0;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (code === TAB) {
      const width = TAB_STOP - (column % TAB_STOP);
      out += " ".repeat(width);
      column += width;
    } else {
      out += line[index] ?? "";
      column += 1;
    }
  }
  return out;
}

/**
 * True when `line` from `from` on is a thematic break: three or more matching `-`, `_` or `*`
 * with only spaces between them (CommonMark §4.1). The whole line is the break, so the list
 * markers the same characters could spell never open an item. The scan stops at the first
 * character that is not a marker or a space, so an ordinary line costs a few comparisons.
 */
function isThematicBreakAt(line: string, from: number): boolean {
  const first = line.charCodeAt(from);
  if (first !== HYPHEN && first !== ASTERISK && first !== UNDERSCORE) return false;
  let count = 0;
  for (let index = from; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (code === SPACE || code === TAB) continue;
    if (code !== first) return false;
    count += 1;
  }
  return count >= 3;
}

/** The raw-text tags whose OPENING tag starts an HTML block (CommonMark §4.6, type 1). */
const HTML_RAW_TAGS: ReadonlySet<string> = new Set(["pre", "script", "style", "textarea"]);

/** The block-level tags whose opening or closing tag starts an HTML block (CommonMark §4.6, type 6). */
const HTML_BLOCK_TAGS: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hr",
  "html",
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "menu",
  "menuitem",
  "nav",
  "noframes",
  "ol",
  "optgroup",
  "option",
  "p",
  "param",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul"
]);

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiAlphanumeric(code: number): boolean {
  return isAsciiLetter(code) || (code >= ZERO && code <= NINE);
}

/**
 * True when `line` at `at` starts an HTML block that can interrupt a paragraph (CommonMark §4.6,
 * types 1-6). A type-7 block cannot interrupt one, so a complete tag on its own is paragraph text
 * there; where no paragraph is open, {@link startsHtmlBlockFresh} reads it as the block it starts.
 *
 * A raw-text tag (type 1) starts a block behind a space, a tab, `>` or the end of the line, as the
 * letter of §4.6 says: `<pre>x` and `<pre/> text` are read accordingly. The two starts GitHub's
 * cmark-gfm renderer adds — a lone `<pre/>` and a closing `</pre>`, read through the Markdown API on
 * 2026-12-31 — do not interrupt a paragraph there, so {@link startsHtmlBlockFresh} reads them at a
 * fresh block start only.
 */
function startsHtmlBlock(line: string, at: number): boolean {
  const next = line.charCodeAt(at + 1);
  if (next === BANG) {
    if (line.startsWith("<!--", at) || line.startsWith("<![CDATA[", at)) return true;
    return isAsciiLetter(line.charCodeAt(at + 2));
  }
  if (next === QUESTION) return true;
  const closing = next === SLASH;
  const nameStart = at + (closing ? 2 : 1);
  let cursor = nameStart;
  while (cursor < line.length && isAsciiAlphanumeric(line.charCodeAt(cursor))) cursor += 1;
  if (cursor === nameStart) return false;
  const after = line.charCodeAt(cursor);
  const endsTag = Number.isNaN(after) || after === SPACE || after === TAB || after === GREATER_THAN;
  const selfClosing = after === SLASH && line.charCodeAt(cursor + 1) === GREATER_THAN;
  const name = line.slice(nameStart, cursor).toLowerCase();
  // Type 1 is an OPENING raw-text tag behind a space, a tab, `>` or the end of the line. The lone
  // `<pre/>` and the closing `</pre>` that GitHub's renderer adds start a block only where no
  // paragraph is open ({@link startsHtmlBlockFresh}), as a type-7 tag does.
  if (HTML_RAW_TAGS.has(name)) return !closing && endsTag;
  // Type 6 takes an opening or a closing block tag; GitHub's renderer admits `/>` behind the name.
  return (endsTag || selfClosing) && HTML_BLOCK_TAGS.has(name);
}

function isSpaceOrTab(code: number): boolean {
  return code === SPACE || code === TAB;
}

/** The first offset at `from` or after it that is not a space or a tab. */
function skipSpacesAndTabs(line: string, from: number): number {
  let probe = from;
  while (probe < line.length && isSpaceOrTab(line.charCodeAt(probe))) probe += 1;
  return probe;
}

/** True for a character an attribute NAME carries after its first one (CommonMark §7.6). */
function isAttributeNameChar(code: number): boolean {
  return isAsciiAlphanumeric(code) || code === UNDERSCORE || code === DOT || code === COLON || code === HYPHEN;
}

/** True for a character an UNQUOTED attribute value may not carry (CommonMark §7.6). */
function isUnquotedValueStop(code: number): boolean {
  return (
    isSpaceOrTab(code) ||
    code === DOUBLE_QUOTE ||
    code === SINGLE_QUOTE ||
    code === EQUALS ||
    code === GREATER_THAN ||
    code === LESS_THAN ||
    code === BACKTICK
  );
}

/**
 * True when `line` at `at` starts an HTML block that only a fresh block start reads, because it
 * cannot interrupt a paragraph: a COMPLETE open tag or closing tag followed by nothing but
 * whitespace, type 7 of CommonMark §4.6 — or, as GitHub's cmark-gfm renderer read it through the
 * Markdown API on 2026-12-31, a lone self-closing raw-text tag (`<pre/>`) or a closing raw-text tag
 * (`</pre>`), two starts the letter does not have. There it opens an HTML block where
 * {@link opensParagraph} would otherwise open a paragraph, and the line behind it that omits its
 * prefixes is then no paragraph continuation.
 *
 * The scan is linear: every pass over the attributes advances the cursor past at least one
 * character, and a quoted value ends at its quote or at the end of the line.
 */
function startsHtmlBlockFresh(line: string, at: number): boolean {
  if (line.charCodeAt(at) !== LESS_THAN) return false;
  const closing = line.charCodeAt(at + 1) === SLASH;
  const nameStart = at + (closing ? 2 : 1);
  // A tag name starts with an ASCII letter and continues with letters, digits and hyphens.
  if (!isAsciiLetter(line.charCodeAt(nameStart))) return false;
  let cursor = nameStart + 1;
  while (cursor < line.length) {
    const code = line.charCodeAt(cursor);
    if (!isAsciiAlphanumeric(code) && code !== HYPHEN) break;
    cursor += 1;
  }
  if (HTML_RAW_TAGS.has(line.slice(nameStart, cursor).toLowerCase())) {
    const after = line.charCodeAt(cursor);
    if (!closing) {
      return (
        after === SLASH &&
        line.charCodeAt(cursor + 1) === GREATER_THAN &&
        skipSpacesAndTabs(line, cursor + 2) === line.length
      );
    }
    const end = skipSpacesAndTabs(line, cursor);
    return line.charCodeAt(end) === GREATER_THAN && skipSpacesAndTabs(line, end + 1) === line.length;
  }
  if (closing) {
    const end = skipSpacesAndTabs(line, cursor);
    return line.charCodeAt(end) === GREATER_THAN && skipSpacesAndTabs(line, end + 1) === line.length;
  }
  for (;;) {
    const before = cursor;
    cursor = skipSpacesAndTabs(line, cursor);
    const code = line.charCodeAt(cursor);
    if (code === GREATER_THAN) return skipSpacesAndTabs(line, cursor + 1) === line.length;
    if (code === SLASH && line.charCodeAt(cursor + 1) === GREATER_THAN) {
      return skipSpacesAndTabs(line, cursor + 2) === line.length;
    }
    if (cursor === before || (!isAsciiLetter(code) && code !== UNDERSCORE && code !== COLON)) return false;
    cursor += 1;
    while (cursor < line.length && isAttributeNameChar(line.charCodeAt(cursor))) cursor += 1;
    // An attribute without a value: the cursor stays at the name's end, so the next pass skips the
    // spaces and reads the next attribute or the `>` that closes the tag.
    if (line.charCodeAt(skipSpacesAndTabs(line, cursor)) !== EQUALS) continue;
    const equals = skipSpacesAndTabs(line, cursor);
    let value = skipSpacesAndTabs(line, equals + 1);
    const quote = line.charCodeAt(value);
    if (quote === DOUBLE_QUOTE || quote === SINGLE_QUOTE) {
      value += 1;
      while (value < line.length && line.charCodeAt(value) !== quote) value += 1;
      if (value >= line.length) return false;
      cursor = value + 1;
      continue;
    }
    const valueStart = value;
    while (value < line.length && !isUnquotedValueStop(line.charCodeAt(value))) value += 1;
    if (value === valueStart) return false;
    cursor = value;
  }
}

/** The number an ordered list marker spells at `at`, or undefined for a bullet. */
function orderedNumberAt(line: string, at: number): number | undefined {
  const first = line.charCodeAt(at);
  if (first < ZERO || first > NINE) return undefined;
  let cursor = at;
  let digits = 0;
  let value = 0;
  while (cursor < line.length && digits < 9 && line.charCodeAt(cursor) >= ZERO && line.charCodeAt(cursor) <= NINE) {
    value = value * 10 + (line.charCodeAt(cursor) - ZERO);
    cursor += 1;
    digits += 1;
  }
  const next = line.charCodeAt(cursor);
  if (next !== DOT && next !== PAREN) return undefined;
  return value;
}

/** The list frame for a marker at `column`, with its number and emptiness when it has them. */
function listFrame(column: number, number: number | undefined, empty: boolean): FenceContainer {
  const frame: FenceContainer = { kind: "list", column };
  if (empty) frame.empty = true;
  if (number !== undefined) frame.number = number;
  return frame;
}

/** True when the marker behind `frame` may interrupt an open paragraph (CommonMark §5.2). */
function canInterruptParagraph(frame: FenceContainer): boolean {
  if (frame.empty === true) return false;
  return frame.number === undefined || frame.number === 1;
}

/**
 * True when the rest of `line` from `from` is a Setext heading underline: a contiguous run of `=`
 * or a contiguous run of `-`, followed by nothing but spaces (CommonMark §4.3). It closes the
 * paragraph above it, so it only means anything while one is open.
 */
function isSetextUnderlineAt(line: string, from: number): boolean {
  const first = line.charCodeAt(from);
  if (first !== EQUALS && first !== HYPHEN) return false;
  let cursor = from;
  while (cursor < line.length && line.charCodeAt(cursor) === first) cursor += 1;
  while (cursor < line.length && (line.charCodeAt(cursor) === SPACE || line.charCodeAt(cursor) === TAB)) cursor += 1;
  return cursor === line.length;
}

/**
 * True when `line` at `probe` starts a block of its own. `paragraphOpen` decides the two list
 * rules that depend on it: an empty marker, and an ordered marker that does not start with 1,
 * cannot interrupt an open paragraph.
 */
function startsBlock(line: string, probe: number, paragraphOpen: boolean): boolean {
  const first = line.charCodeAt(probe);
  if (first === QUOTE_MARKER) return true;
  if (first === LESS_THAN && startsHtmlBlock(line, probe)) return true;
  if (first === HASH) {
    let hashes = probe;
    while (hashes < line.length && line.charCodeAt(hashes) === HASH) hashes += 1;
    const next = line.charCodeAt(hashes);
    if (hashes - probe <= 6 && (Number.isNaN(next) || next === SPACE)) return true;
  }
  if (first === BACKTICK || first === TILDE) {
    let end = probe;
    while (end < line.length && line.charCodeAt(end) === first) end += 1;
    // A backtick info string may not contain a backtick, so a self-contained inline span is not
    // a fence opener.
    if (end - probe >= 3 && (first === TILDE || line.indexOf("`", end) === -1)) return true;
  }
  if (isThematicBreakAt(line, probe)) return true;
  const markerEnd = listMarkerEnd(line, probe);
  if (markerEnd === -1) return false;
  const next = line.charCodeAt(markerEnd);
  if (!(Number.isNaN(next) || next === SPACE)) return false;
  if (!paragraphOpen) return true;
  let tail = markerEnd;
  while (tail < line.length && line.charCodeAt(tail) === SPACE) tail += 1;
  if (tail === line.length) return false;
  const number = orderedNumberAt(line, probe);
  return number === undefined || number === 1;
}

/**
 * True when a line that OMITTED the prefixes at `from` continues the paragraph behind them.
 *
 * Such a line is paragraph text in the containers it omitted: it must not be blank and must not
 * start a block of its own, and four or more columns of indentation stay continuation text
 * because indented code cannot interrupt a paragraph. A Setext underline is paragraph text here
 * too — it can only close a paragraph whose prefixes the line itself carries.
 */
function continuesLazy(line: string, from: number): boolean {
  let probe = from;
  while (probe < line.length && line.charCodeAt(probe) === SPACE) probe += 1;
  if (probe >= line.length) return false;
  if (probe - from >= 4) return true;
  return !startsBlock(line, probe, false);
}

/** The offset of the first character within three columns of `from`. */
function skipIndent(line: string, from: number): number {
  let probe = from;
  const limit = Math.min(line.length, from + 3);
  while (probe < limit && line.charCodeAt(probe) === SPACE) probe += 1;
  return probe;
}

/**
 * True when `line` from `from` on can only continue a paragraph: it is not blank, it is not a
 * Setext underline, and it starts no block that can interrupt a paragraph.
 *
 * A paragraph continuation line may omit the container prefixes around it, and only such a line
 * may. Four or more columns of indentation stay continuation text, because indented code cannot
 * interrupt a paragraph, and so does a marker that cannot interrupt one.
 */
function continuesParagraph(line: string, from: number): boolean {
  let probe = from;
  while (probe < line.length && line.charCodeAt(probe) === SPACE) probe += 1;
  if (probe >= line.length) return false;
  if (probe - from >= 4) return true;
  if (isSetextUnderlineAt(line, probe)) return false;
  return !startsBlock(line, probe, true);
}

/**
 * True when `line` from `from` on leaves a paragraph open. Indented code and every block start
 * close it instead; without a paragraph above it, a run of `=` or `-` is paragraph text.
 *
 * An HTML block of type 7 cannot interrupt a paragraph, so {@link startsBlock} never reads it;
 * here, at a fresh block start, a complete tag on its own opens that block instead of a paragraph
 * (CommonMark §4.6), and so do the two starts GitHub's renderer adds, a lone `<pre/>` and a
 * closing `</pre>`.
 */
function opensParagraph(line: string, from: number): boolean {
  let probe = from;
  while (probe < line.length && line.charCodeAt(probe) === SPACE) probe += 1;
  if (probe >= line.length) return false;
  if (probe - from >= 4) return false;
  if (startsHtmlBlockFresh(line, probe)) return false;
  return !startsBlock(line, probe, false);
}

/**
 * Split the container prefixes off `line`, a tab-expanded line, starting at `from`.
 *
 * CommonMark allows 0-3 spaces before each `>` and one optional space after it; a list marker
 * must be followed by 1-4 spaces, and a fifth space makes the remainder indented code, so
 * only one space belongs to the marker. A marker at the end of the line opens an EMPTY item,
 * whose content column is the marker's width plus one. A thematic break takes precedence over a
 * list marker, so `* * *` opens no item. Each list item records the column its content starts
 * at, measured from the content of the container around it, which is what makes a chain
 * comparable line by line: a quote marker may be written with a different outer indent on every
 * line, and the item's column does not move with it. The probe never consumes spaces it cannot
 * attribute to a marker, so a fourth leading space stays indented code and is still rejected by
 * {@link leadingFenceRun}. A UTF-8 BOM is NOT read here: only the first line of a whole-note
 * walk can carry one, and {@link fenceInputLine} handles it.
 *
 * @param line - The tab-expanded line to split.
 * @param from - Offset the first container starts at; a walker's context supplies it when the
 *   line continues containers the walk is already inside.
 */
function splitContainers(line: string, from: number): ContainerLine {
  const containers: FenceContainer[] = [];
  let offset = from;
  for (;;) {
    let probe = offset;
    let spaces = 0;
    while (probe < line.length && spaces < 3 && line.charCodeAt(probe) === SPACE) {
      probe += 1;
      spaces += 1;
    }
    if (line.charCodeAt(probe) === QUOTE_MARKER) {
      containers.push({ kind: "quote", column: 0 });
      offset = probe + 1;
      if (line.charCodeAt(offset) === SPACE) offset += 1;
      continue;
    }
    if (isThematicBreakAt(line, probe)) break;
    const markerEnd = listMarkerEnd(line, probe);
    if (markerEnd === -1) break;
    const number = orderedNumberAt(line, probe);
    let tail = markerEnd;
    while (tail < line.length && line.charCodeAt(tail) === SPACE) tail += 1;
    if (tail === line.length) {
      // A marker followed by nothing but spaces opens an EMPTY item: its content column is the
      // marker's width plus one, whatever spaces trail the marker (CommonMark §5.2).
      containers.push(listFrame(markerEnd - offset + 1, number, true));
      offset = line.length;
      break;
    }
    let after = markerEnd;
    let consumed = 0;
    while (after < line.length && line.charCodeAt(after) === SPACE && consumed < 4) {
      after += 1;
      consumed += 1;
    }
    if (consumed === 0) break;
    if (line.charCodeAt(after) === SPACE) after = markerEnd + 1;
    containers.push(listFrame(after - offset, number, false));
    offset = after;
  }
  return { containers, contentStart: offset, content: line.slice(offset) };
}

function leadingFenceRun(content: string): FenceRun | null {
  let offset = 0;
  while (offset < content.length && offset < 3 && content.charCodeAt(offset) === SPACE) offset += 1;
  // CommonMark permits at most three spaces of indentation here. The caller reads a tab-expanded
  // line, so a tab in front of the delimiter has already become four columns or more.
  const first = content[offset];
  if (first !== "`" && first !== "~") return null;
  let end = offset;
  while (content[end] === first) end += 1;
  const runLength = end - offset;
  if (runLength < 3) return null;
  return { char: first, runLength, rest: content.slice(end) };
}

/** True when `content` starts a block quote of its own: up to three spaces, then `>`. */
function opensQuote(content: string): boolean {
  let probe = 0;
  while (probe < content.length && probe < 3 && content.charCodeAt(probe) === SPACE) probe += 1;
  return content.charCodeAt(probe) === QUOTE_MARKER;
}

/**
 * How far `line` stays inside `containers`, outermost first.
 *
 * A list item needs the indentation of its own content column before the line's first text; a
 * blank line never leaves an item that has content, and it ends one that has none. A quote needs
 * its `>` marker. `lazy` decides what a line that satisfies neither means: inside a fence, or on
 * a line that opens one, every frame is strict, because fenced code has no lazy continuation;
 * while a paragraph is open, a PARAGRAPH CONTINUATION line may omit the prefixes around it, so
 * such a line keeps the frames it omits. The first frame it omits decides that for the whole
 * chain: the frames inside it are kept unread, because the rest of the line is the paragraph's
 * text in the deepest open container and none of it is a prefix (CommonMark §5.1).
 */
function walkContainers(line: string, containers: readonly FenceContainer[], lazy: boolean): ContainerWalk {
  let offset = 0;
  let continuing = false;
  for (let index = 0; index < containers.length; index += 1) {
    const frame = containers[index];
    if (frame === undefined) break;
    if (continuing) continue;
    if (frame.kind === "list") {
      let probe = offset;
      while (probe < line.length && line.charCodeAt(probe) === SPACE) probe += 1;
      if (probe >= line.length) {
        if (frame.empty === true) return { kept: index, offset };
        offset = Math.min(offset + frame.column, line.length);
        continue;
      }
      if (probe - offset < frame.column) {
        if (lazy && continuesLazy(line, offset)) {
          continuing = true;
          continue;
        }
        return { kept: index, offset };
      }
      offset = Math.min(offset + frame.column, line.length);
      continue;
    }
    let probe = offset;
    let spaces = 0;
    while (probe < line.length && spaces < 3 && line.charCodeAt(probe) === SPACE) {
      probe += 1;
      spaces += 1;
    }
    if (line.charCodeAt(probe) !== QUOTE_MARKER) {
      if (lazy && continuesLazy(line, offset)) {
        continuing = true;
        continue;
      }
      return { kept: index, offset };
    }
    offset = probe + 1;
    if (line.charCodeAt(offset) === SPACE) offset += 1;
  }
  return { kept: containers.length, offset };
}

/** The frame once its item has a content line: an empty item stops being empty. */
function started(frame: FenceContainer): FenceContainer {
  if (frame.empty !== true) return frame;
  const next: FenceContainer = { kind: frame.kind, column: frame.column };
  if (frame.number !== undefined) next.number = frame.number;
  return next;
}

/** The valid delimiter run `content` opens a fence with, or null. */
function fenceRun(content: string): FenceRun | null {
  const run = leadingFenceRun(content);
  if (run === null) return null;
  // Backtick info strings cannot contain a backtick.
  return run.char === "`" && run.rest.includes("`") ? null : run;
}

/** The state a delimiter run opens; `chain` is empty at the top level. */
function fenceState(run: FenceRun, chain: readonly FenceContainer[]): FenceState {
  const state: FenceState = { char: run.char, runLength: run.runLength };
  if (chain.length > 0) state.containers = [...chain];
  return state;
}

/** Parse a valid fenced-code opener that starts at `from` of a tab-expanded line. */
function openFence(line: string, from: number, enclosing: readonly FenceContainer[]): FenceState | null {
  const split = splitContainers(line, from);
  const run = fenceRun(split.content);
  if (run === null) return null;
  // A delimiter line is a content line, so every item it is inside has started.
  return fenceState(run, [...enclosing, ...split.containers].map(started));
}

/** Parse a valid fenced-code opener, container markers included. */
export function blockFenceDelimiter(line: string): FenceState | null {
  return openFence(visualLine(line), 0, NO_CONTAINERS);
}

function closesRun(run: FenceRun, marker: FenceState): boolean {
  if (run.char !== marker.char || run.runLength < marker.runLength) return false;
  for (let i = 0; i < run.rest.length; i += 1) {
    const code = run.rest.charCodeAt(i);
    if (code !== SPACE && code !== TAB) return false;
  }
  return true;
}

/**
 * The line the fence machine reads at `index` of a walk that starts at the note's first byte.
 *
 * Only the first line of a document may carry a UTF-8 BOM, and a BOM in front of an opening
 * delimiter used to hide it (audit A1-02). Stripping it on every line would instead turn an
 * interior `\uFEFF~~~` into a false closer, and a walk over a note BODY must not strip
 * anything, so the strip is positional and the caller keeps writing the original line back.
 *
 * @param lines - The walked lines, terminators stripped (as `splitLinesWithEnds` returns).
 * @param index - 0-based line index.
 * @returns The line as {@link advanceFence} must read it.
 * @example
 * fenceInputLine(["\uFEFF~~~", "code"], 0);  // "~~~"
 * fenceInputLine(["\uFEFF~~~", "code"], 1);  // "code"
 */
export function fenceInputLine(lines: readonly string[], index: number): string {
  const line = lines[index] ?? "";
  return index === 0 && line.charCodeAt(0) === BOM ? line.slice(1) : line;
}

/**
 * Advance a char-and-run-length-aware fence state machine by one line. Returns
 * the exact open marker (or null when outside) and whether this line is a valid
 * opener/closer. A close must use the same character, a run at least as long as the
 * opener, and no trailing text beyond spaces/tabs.
 *
 * v3.11.5-rc.5 (meta-audit) — the correct pattern to replace the char-BLIND `inFence =
 * !inFence` toggle: a `` ``` `` line inside a `~~~` block (or vice versa) is LITERAL code,
 * NOT a delimiter, so it must not flip the state — matching CommonMark + the parser's
 * `stripCodeAndInline` (which pairs ``` with ``` and ~~~ with ~~~ independently). Only
 * fts5's breadcrumb walker tracked this; write.ts/read.ts/meta.ts used the blind toggle,
 * so a mismatched inner fence corrupted rename/replace edits, the heading map, and
 * open-questions. Callers: `const s = advanceFence(line, marker); marker = s.marker; if
 * (s.delimiter) {…continue…} if (marker !== null) {…in-fence…}`.
 *
 * v4.0.0 (audit A2-08 / A1-02) — container-aware, and exactly as protective as CommonMark:
 * a fence opened at quote depth `n` inside a list item whose content starts at column `c` closes
 * only on a delimiter at that same depth whose line has not left the item; a line at a DEEPER
 * depth is literal code; a line that leaves the container ends the fence that lived in it, and is
 * then read again at its own depth — a shallower quote depth, or a non-blank line whose text
 * starts above `c` once its own quote markers and every tab are expanded. So a quote whose
 * closing delimiter lost its `>` marker opens a new top-level fence instead of un-shielding the
 * text below it, an unclosed fence inside a list item ends where the item ends, and ordinary
 * prose after a quote or a list item stays ordinary text. A top-level fence is untouched by this
 * rule: no line can be shallower than depth 0 or below column 0.
 *
 * v4.0.1 (audit A2-14 / A2-15 / GLM-25 / M4-22 — plan PR 1) — the state carries the ORDERED chain
 * of containers the opener was written in, and the line is read with its tabs expanded. A line
 * stays inside the fence only while it is inside every container of that chain: a list item needs
 * the indentation of its own content column before the line's first text, a quote needs its
 * marker, and a line at a deeper quote is literal code. A delimiter is read after those prefixes,
 * so a delimiter indented to the item's content column closes the fence and one indented up to
 * three columns past it does too, while a delimiter is never read through a list marker. A line
 * that leaves a container ends the fence and is read again from the containers that still contain
 * it — so a delimiter that leaves an outer item before its quote marker opens a new fence. This
 * function is stateless: a fence opened on a CONTINUATION line of an open item is admitted by
 * {@link foldFenceContainerContext}, which knows the containers the walk is inside.
 *
 * @param line - The line to read, byte for byte.
 * @param marker - The marker in force before this line, or null outside a fence.
 * @returns The marker in force after this line, and whether this line was a delimiter.
 */
export function advanceFence(
  line: string,
  marker: FenceState | null
): { marker: FenceState | null; delimiter: boolean } {
  const visual = visualLine(line);
  if (marker !== null) {
    const open = marker.containers ?? NO_CONTAINERS;
    const walk = walkContainers(visual, open, false);
    if (walk.kept === open.length) {
      const content = visual.slice(walk.offset);
      // A line at a deeper quote depth is literal code, not a delimiter.
      if (opensQuote(content)) return { marker, delimiter: false };
      const run = leadingFenceRun(content);
      if (run === null) return { marker, delimiter: false };
      return closesRun(run, marker) ? { marker: null, delimiter: true } : { marker, delimiter: false };
    }
    // The line left a container: the fence ended, and the line is read again from the containers
    // that still contain it.
    const opener = openFence(visual, walk.offset, open.slice(0, walk.kept));
    return opener ? { marker: opener, delimiter: true } : { marker: null, delimiter: false };
  }
  const opener = openFence(visual, 0, NO_CONTAINERS);
  return opener ? { marker: opener, delimiter: true } : { marker: null, delimiter: false };
}

interface LineRead {
  /** The fence this line opens inside its containers, when it opens one. */
  opener: FenceState | null;
  /** The containers this line itself opens. */
  opened: FenceContainer[];
  /** Whether the line leaves a paragraph open inside the containers it read. */
  paragraphOpen: boolean;
}

/**
 * Read `line` from `offset` on: the containers it opens, the fence it opens inside them, and
 * whether it leaves a paragraph open. `paragraphHere` says a paragraph is open in the containers
 * around `offset`, and `prefixesMatched` says the line itself carries those prefixes: a line that
 * omits them is the paragraph's continuation text, while a line that carries them keeps a marker
 * that cannot interrupt the paragraph and closes at a Setext underline.
 */
function readLine(
  visual: string,
  offset: number,
  enclosing: readonly FenceContainer[],
  paragraphHere: boolean,
  prefixesMatched: boolean
): LineRead {
  if (paragraphHere && !prefixesMatched) {
    // The line omitted the prefixes around an open paragraph: it is that paragraph's continuation
    // text, so it opens no container and no fence, and the paragraph stays open.
    return { opener: null, opened: [], paragraphOpen: true };
  }
  if (paragraphHere && isSetextUnderlineAt(visual, skipIndent(visual, offset))) {
    // A Setext underline closes the paragraph above it and opens no container.
    return { opener: null, opened: [], paragraphOpen: false };
  }
  const own = splitContainers(visual, offset);
  const opened: FenceContainer[] = [];
  let stillOpen = paragraphHere;
  for (const frame of own.containers) {
    if (frame.kind === "list" && stillOpen && !canInterruptParagraph(frame)) {
      // The marker cannot interrupt the open paragraph: the whole line stays paragraph text.
      return { opener: null, opened: [], paragraphOpen: true };
    }
    opened.push(frame);
    stillOpen = false;
  }
  const run = fenceRun(own.content);
  const opener = run === null ? null : fenceState(run, [...enclosing, ...opened].map(started));
  const paragraphOpen =
    opened.length > 0 || !paragraphHere
      ? opensParagraph(visual, own.contentStart)
      : continuesParagraph(visual, own.contentStart);
  return { opener, opened, paragraphOpen };
}

/** The containers a whole-line walk is currently inside, outermost first. */
export interface FenceContainerContext {
  /** Empty when the walk is at the top level. */
  containers: FenceContainer[];
  /**
   * True while the last line left a paragraph open inside the containers the walk is in. Only
   * then may a line omit their prefixes (CommonMark §5.1).
   */
  paragraphOpen: boolean;
}

/** A context with no container open. */
export function createFenceContainerContext(): FenceContainerContext {
  return { containers: [], paragraphOpen: false };
}

/**
 * Fold one line into `context`, and read the line again with the containers the walk is inside.
 *
 * v4.0.0 (audit A2-08 / A1-02, review M1) — a fence opened on a CONTINUATION line of a list item
 * (`- intro` then `` ```js ``) carries no marker of its own, so `advanceFence` cannot see which
 * item it belongs to; the walker's context can, and the opened marker inherits that item's column.
 * Lines inside a fence are code, not Markdown, so they never move the context; an opening and a
 * closing line both re-derive it, and the chain keeps the containers a line has not left.
 *
 * v4.0.1 (audit A2-14 / A2-15 / GLM-25 / M4-22 — plan PR 1) — for a line outside a fence this
 * read is authoritative: the line is parsed again from the containers that still contain it, so a
 * delimiter indented to an open item's content column opens a fence INSIDE that item, and an item
 * inside a quote is measured from the quote's own content. `step` is the result `advanceFence`
 * returned for this line and is amended in place when the context admits an opener the stateless
 * read did not. A line that opens no fence keeps the frames it omits only while a paragraph is
 * open in them and the line continues it; a marker that cannot interrupt that paragraph opens no
 * container, and a Setext underline closes it.
 *
 * @param line - The line `advanceFence` read for this step, byte for byte.
 * @param before - The marker in force before this line.
 * @param step - The result `advanceFence` returned for this line; amended in place.
 * @param context - The walk's context; updated in place.
 */
export function foldFenceContainerContext(
  line: string,
  before: FenceState | null,
  step: { marker: FenceState | null; delimiter: boolean },
  context: FenceContainerContext
): void {
  if (before !== null && step.marker === before) return;
  const visual = visualLine(line);
  if (before !== null && step.marker === null && step.delimiter) {
    // The fence closed on this line; the walk continues inside the containers that held it, and
    // a fence leaves no paragraph open behind it.
    context.containers = [...(before.containers ?? NO_CONTAINERS)];
    context.paragraphOpen = false;
    return;
  }
  const frames = before !== null ? (before.containers ?? NO_CONTAINERS) : context.containers;
  const paragraphLive = before === null && context.paragraphOpen;
  const strict = walkContainers(visual, frames, false);
  const matched = strict.kept === frames.length;
  const strictRead = readLine(visual, strict.offset, frames.slice(0, strict.kept), paragraphLive && matched, matched);
  if (strictRead.opener !== null) {
    step.marker = strictRead.opener;
    step.delimiter = true;
    context.containers = [...(strictRead.opener.containers ?? NO_CONTAINERS)];
    context.paragraphOpen = false;
    return;
  }
  const walk = paragraphLive ? walkContainers(visual, frames, true) : strict;
  const settled = readLine(
    visual,
    walk.offset,
    frames.slice(0, walk.kept),
    paragraphLive && walk.kept === frames.length,
    matched
  );
  // The context-aware read is authoritative: an opener the stateless read admitted without the
  // containers the walk is inside does not survive a read that rejects it.
  step.marker = null;
  step.delimiter = false;
  context.containers = [...frames.slice(0, walk.kept).map(started), ...settled.opened];
  context.paragraphOpen = settled.paragraphOpen;
}
