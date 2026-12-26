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
// in. A block-quote / Obsidian-callout marker (`>`) is stripped before a delimiter is
// recognized, and so is a list marker on an OPENER line, so `> ```js`, `> - ```md` and
// `- ~~~` open a fence at their own container; the opening quote depth and the opening list
// item's content column become part of the state, and a fence closes only on a delimiter at
// that same depth and at or below that column. A line that leaves the container ends the
// fence and is read again at its own depth, which is what CommonMark does. A walker over the
// whole note passes its first line through `fenceInputLine`, so a leading UTF-8 BOM can no
// longer hide an opener. Pre-fix, `> ```js` was ordinary text, so `replace_in_notes` and
// `rename_note` rewrote the code inside a callout or quote. Where a note's frontmatter block
// ends is a `src/frontmatter.ts` question (`acceptedFrontmatterLineCount`), not a fence one.

/**
 * Is `line` a valid BLOCK code-fence opener when the parser is currently
 * outside a fence? Backtick info strings may not contain another backtick, so
 * a line-leading self-contained span such as `` ```code``` text `` is not an
 * opener. Closing admission is stateful and handled by {@link advanceFence}.
 *
 * Leading whitespace is allowed (CommonMark permits up to 3 spaces of indent), and so are
 * block-quote / callout markers and one list marker: `> ```js`, `> - ```md` and `- ~~~` open
 * a fence in their own container. Returns `false` for a plain line, an inline code span
 * (`` `x` ``), or a bare non-fence line.
 *
 * @example
 * opensBlockFence("```");                 // true  (bare open/close)
 * opensBlockFence("```js");               // true  (info-string open)
 * opensBlockFence("   ~~~");              // true  (indented fence)
 * opensBlockFence("> ```js");             // true  (callout / block-quote fence)
 * opensBlockFence("- ```md");             // true  (fence opening a list item)
 * opensBlockFence("```inline``` text");   // false (self-contained inline span)
 * opensBlockFence("plain text");          // false
 */
export function opensBlockFence(line: string): boolean {
  return blockFenceDelimiter(line) !== null;
}

/** Fence marker character. */
export type FenceChar = "`" | "~";

/** Exact opening marker required to recognize its matching close. */
export interface FenceState {
  char: FenceChar;
  runLength: number;
  /**
   * How many block-quote / callout markers (`>`) the opener was written inside. Omitted at
   * the top level, so a top-level marker keeps exactly the shape every existing caller and
   * assertion already uses; a container fence closes only at the same depth (see
   * {@link advanceFence}).
   */
  quoteDepth?: number;
  /**
   * The column the list item's content starts at when the opener was written inside a list
   * item. Omitted when the opener opened no list item; a delimiter below this column leaves
   * the item, so it opens a new fence instead of closing this one.
   */
  listColumn?: number;
}

const BOM = 0xfeff;
const SPACE = 0x20;
const TAB = 0x09;
const QUOTE_MARKER = 0x3e;
const HYPHEN = 0x2d;
const ASTERISK = 0x2a;
const PLUS = 0x2b;
const DOT = 0x2e;
const PAREN = 0x29;
const ZERO = 0x30;
const NINE = 0x39;
const TAB_STOP = 4;

interface ContainerLine {
  /** How many block-quote / callout markers precede the content. */
  depth: number;
  /** Offset in the original line where `content` starts. */
  contentStart: number;
  /** Column the list item's content starts at (0 when no list marker was consumed). */
  listColumn: number;
  /** The line without the consumed container markers. */
  content: string;
}

interface FenceRun {
  char: FenceChar;
  runLength: number;
  rest: string;
  /** Leading spaces skipped inside the container-stripped content. */
  indent: number;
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
 * Split the container markers off `line`.
 *
 * CommonMark allows 0-3 spaces before each `>` and one optional space after it; a list marker
 * must be followed by 1-4 spaces, and a fifth space makes the remainder indented code, so
 * only one space belongs to the marker. The probe never consumes spaces it cannot attribute
 * to a marker, so a fourth leading space stays indented code and is still rejected by
 * {@link leadingFenceRun}. A UTF-8 BOM is NOT read here: only the first line of a whole-note
 * walk can carry one, and {@link fenceInputLine} handles it.
 *
 * @param line - The line to split.
 * @param listMarkers - Consume list markers too. Only an OPENER may: a delimiter inside a
 *   fence is literal text, so a `- ``` ` line never closes one.
 */
function splitContainers(line: string, listMarkers: boolean): ContainerLine {
  let offset = 0;
  let depth = 0;
  let listColumn = 0;
  for (;;) {
    let probe = offset;
    let spaces = 0;
    while (probe < line.length && spaces < 3 && line.charCodeAt(probe) === SPACE) {
      probe += 1;
      spaces += 1;
    }
    if (line.charCodeAt(probe) === QUOTE_MARKER) {
      offset = probe + 1;
      depth += 1;
      if (line.charCodeAt(offset) === SPACE) offset += 1;
      continue;
    }
    if (!listMarkers) break;
    const markerEnd = listMarkerEnd(line, probe);
    if (markerEnd === -1) break;
    let after = markerEnd;
    let consumed = 0;
    while (after < line.length && line.charCodeAt(after) === SPACE && consumed < 4) {
      after += 1;
      consumed += 1;
    }
    if (consumed === 0) break;
    if (line.charCodeAt(after) === SPACE) after = markerEnd + 1;
    offset = after;
    listColumn = visualColumnAt(line, after);
  }
  return { depth, contentStart: offset, listColumn, content: line.slice(offset) };
}

function leadingFenceRun(content: string): FenceRun | null {
  let offset = 0;
  while (offset < content.length && offset < 3 && content.charCodeAt(offset) === SPACE) offset += 1;
  // CommonMark permits at most three literal spaces here. A tab or fourth
  // leading space is indented code/text, not a fenced-code delimiter.
  const first = content[offset];
  if (first !== "`" && first !== "~") return null;
  let end = offset;
  while (content[end] === first) end += 1;
  const runLength = end - offset;
  if (runLength < 3) return null;
  return { char: first, runLength, rest: content.slice(end), indent: offset };
}

/** Parse a valid fenced-code opener out of one container-split line. */
function fenceDelimiterAt(container: ContainerLine): FenceState | null {
  const run = leadingFenceRun(container.content);
  if (!run) return null;
  // Backtick info strings cannot contain a backtick.
  if (run.char === "`" && run.rest.includes("`")) return null;
  const state: FenceState = { char: run.char, runLength: run.runLength };
  if (container.depth > 0) state.quoteDepth = container.depth;
  if (container.listColumn > 0) state.listColumn = container.listColumn;
  return state;
}

/** Parse a valid fenced-code opener, container markers included. */
export function blockFenceDelimiter(line: string): FenceState | null {
  return fenceDelimiterAt(splitContainers(line, true));
}

function closesRun(run: FenceRun, marker: FenceState): boolean {
  if (run.char !== marker.char || run.runLength < marker.runLength) return false;
  for (let i = 0; i < run.rest.length; i += 1) {
    const code = run.rest.charCodeAt(i);
    if (code !== SPACE && code !== TAB) return false;
  }
  return true;
}

/** Column `index` sits at once every tab before it is expanded to the next multiple of four. */
function visualColumnAt(line: string, index: number): number {
  let column = 0;
  for (let i = 0; i < index; i += 1) {
    column += line.charCodeAt(i) === TAB ? TAB_STOP - (column % TAB_STOP) : 1;
  }
  return column;
}

/** Index of the first character of `line` at or after `from` that is neither a space nor a tab. */
function firstTextIndex(line: string, from: number): number {
  let index = from;
  while (index < line.length) {
    const code = line.charCodeAt(index);
    if (code !== SPACE && code !== TAB) break;
    index += 1;
  }
  return index;
}

/** Offset just past the first `depth` block-quote markers of `line`; the line's end when it has fewer. */
function offsetAfterQuoteMarkers(line: string, depth: number): number {
  let offset = 0;
  for (let consumed = 0; consumed < depth; consumed += 1) {
    let probe = offset;
    let spaces = 0;
    while (probe < line.length && spaces < 3 && line.charCodeAt(probe) === SPACE) {
      probe += 1;
      spaces += 1;
    }
    if (line.charCodeAt(probe) !== QUOTE_MARKER) break;
    offset = probe + 1;
    if (line.charCodeAt(offset) === SPACE) offset += 1;
  }
  return offset;
}

/**
 * True when `line` has left the list item whose content starts at `column` inside `depth` quotes.
 *
 * The item's own quote markers are part of the prefix, so the test is taken after them; a tab
 * counts as the columns it expands to (CommonMark expands tabs to a stop of four), and a blank
 * line never leaves the item.
 */
function leavesListItem(line: string, depth: number, column: number): boolean {
  const index = firstTextIndex(line, offsetAfterQuoteMarkers(line, depth));
  if (index >= line.length) return false;
  return visualColumnAt(line, index) < column;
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
 * opener/closer. A close must use the same character, a run at least as long as
 * the opener, and no trailing text beyond spaces/tabs.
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
 */
export function advanceFence(
  line: string,
  marker: FenceState | null
): { marker: FenceState | null; delimiter: boolean } {
  if (marker !== null) {
    const container = splitContainers(line, false);
    const openDepth = marker.quoteDepth ?? 0;
    const openColumn = marker.listColumn ?? 0;
    const leftContainer = container.depth < openDepth;
    const leftItem = !leftContainer && openColumn > 0 && leavesListItem(line, openDepth, openColumn);
    if (!leftContainer && !leftItem) {
      if (container.depth > openDepth) return { marker, delimiter: false };
      const run = leadingFenceRun(container.content);
      if (run === null) return { marker, delimiter: false };
      return closesRun(run, marker) ? { marker: null, delimiter: true } : { marker, delimiter: false };
    }
    // A shallower quote depth, or a line that left the list item: the fence ended; read the line afresh.
  }
  const opener = fenceDelimiterAt(splitContainers(line, true));
  return opener ? { marker: opener, delimiter: true } : { marker: null, delimiter: false };
}

/** One open list item a whole-line walk carries from line to line. */
export interface FenceListItem {
  /** Column this item's content starts at. */
  column: number;
  /** How many block-quote markers this item lives inside. */
  depth: number;
}

/** The open list items a whole-line walk carries from line to line, outermost first. */
export interface FenceListContext {
  /** Empty when no item is open. */
  items: FenceListItem[];
}

/** A context with no list item open. */
export function createFenceListContext(): FenceListContext {
  return { items: [] };
}

/**
 * The items that still contain `line`, plus the item `line` itself opens.
 *
 * v4.0.0 (audit A2-08 / A1-02, review M1) — a line that leaves the innermost item falls back to
 * the item around it instead of to no item at all, so a fence opened on that item's continuation
 * line still belongs to it.
 */
function nextListItems(line: string, items: readonly FenceListItem[]): FenceListItem[] {
  const kept = [...items];
  while (kept.length > 0) {
    const top = kept[kept.length - 1];
    if (top === undefined || !leavesListItem(line, top.depth, top.column)) break;
    kept.pop();
  }
  const container = splitContainers(line, true);
  if (container.listColumn > 0) kept.push({ column: container.listColumn, depth: container.depth });
  return kept;
}

/**
 * Fold one line into `context`, and give a fence this line opened the enclosing item's column.
 *
 * v4.0.0 (audit A2-08 / A1-02, review M1) — a fence opened on a CONTINUATION line of a list item
 * (`- intro` then `` ```js ``) carries no marker of its own, so `advanceFence` cannot see which
 * item it belongs to; the walker's context can, and the opened marker inherits that column.
 * Lines inside a fence are code, not Markdown, so they never move the context; an opening and a
 * closing line both re-derive it, and the stack keeps the items a line has not left.
 *
 * @param line - The line `advanceFence` read for this step, byte for byte.
 * @param before - The marker in force before this line.
 * @param after - The marker `advanceFence` returned for this line.
 * @param context - The walk's context; updated in place.
 */
export function foldFenceListContext(
  line: string,
  before: FenceState | null,
  after: FenceState | null,
  context: FenceListContext
): void {
  if (after !== null) {
    if (after !== before) {
      // A fence opened on this line: it belongs to the innermost item that still contains the line.
      const items = nextListItems(line, context.items);
      const inner = items.length > 0 ? items[items.length - 1] : undefined;
      if (after.listColumn === undefined && inner !== undefined) after.listColumn = inner.column;
      context.items = items;
    }
    return;
  }
  context.items = nextListItems(line, context.items);
}
