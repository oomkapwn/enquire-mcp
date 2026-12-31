// A2-08 / A1-02 — a code fence written inside a block quote or an Obsidian callout was not
// recognized as a fence, and neither was a fence hidden behind a leading UTF-8 BOM or a
// fence-shaped line inside YAML frontmatter. Every line walker routes through
// `src/fence.ts` `advanceFence`, so `replace_in_notes` and `rename_note` treated the code
// inside such a block as ordinary text and rewrote it, although `docs/api.md` promises that
// example snippets and code documentation stay verbatim.
//
// These registrations pin the intended boundary behaviour — a fence opens and closes at its
// own container depth, a closed frontmatter block never takes part in the fence walk, and a
// leading BOM does not hide an opener — next to the negative controls that pass on any
// correct implementation.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { advanceFence, opensBlockFence } from "../src/fence.js";
import { computeBreadcrumbsByLine } from "../src/fts5.js";
import { parseNote, stripCodeAndInline } from "../src/parser.js";
import { noteHeadings } from "../src/structure.js";
import { renameNote, replaceInNotes } from "../src/tools/index.js";
import { replaceStringOutsideCodeFences, rewriteOutsideCodeFences } from "../src/tools/write.js";
import { Vault } from "../src/vault.js";

describe("code-fence boundaries — containers, BOM and frontmatter (A2-08 / A1-02)", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-code-fence-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("opensBlockFence recognizes a fence written inside a block quote or callout", () => {
    for (const line of ["> ```", ">```", "> ```js", "> > ~~~", ">   ```", "- ```md", "> - ~~~", "1. ```"]) {
      expect(opensBlockFence(line), JSON.stringify(line)).toBe(true);
    }
    for (const line of [">     ```", "> ```inline``` text", "> text", "> ```js ```", "- item", "-     ```"]) {
      expect(opensBlockFence(line), JSON.stringify(line)).toBe(false);
    }
    // GLM-25 ≡ M4-21(3) — a tab after the marker belongs to the marker (CommonMark reads a tab as
    // the columns it expands to, up to the next stop of four), so the delimiter behind it opens a
    // fence at its own container.
    for (const line of [">\t```js", "-\t```js", "> \t```js"]) {
      expect(opensBlockFence(line), JSON.stringify(line)).toBe(true);
    }
    // Two tabs after the marker leave six columns of indentation, and a tab in front of the quote
    // marker leaves four: indented code, not a delimiter.
    for (const line of [">\t\t```js", "-\t\t```js", "\t> ```js"]) {
      expect(opensBlockFence(line), JSON.stringify(line)).toBe(false);
    }
  });

  it("advanceFence closes a container fence only at its own quote depth", () => {
    const open = advanceFence("> ```js", null);
    expect(open.delimiter).toBe(true);
    expect(open.marker).not.toBeNull();
    // A line at a deeper depth is literal code.
    const deeper = advanceFence("> > ```", open.marker);
    expect(deeper).toEqual({ marker: open.marker, delimiter: false });
    // A shallower line ends the container that held the fence and is read again at its own depth.
    const shallower = advanceFence("```", open.marker);
    expect(shallower).toEqual({ marker: { char: "`", runLength: 3 }, delimiter: true });
    // The same depth closes it.
    const closed = advanceFence("> ```", open.marker);
    expect(closed).toEqual({ marker: null, delimiter: true });
    // A shallower blank line ends the container without opening anything.
    const blank = advanceFence("", open.marker);
    expect(blank).toEqual({ marker: null, delimiter: false });
    // A top-level fence keeps its own shape, and a quoted line inside it stays literal code.
    const top = advanceFence("```js", null);
    expect(top.marker).toEqual({ char: "`", runLength: 3 });
    expect(advanceFence("> ```", top.marker)).toEqual({ marker: top.marker, delimiter: false });
    expect(advanceFence("```", top.marker)).toEqual({ marker: null, delimiter: true });
    // A fence that opens a list item ends where the item ends: indented text stays code, a
    // non-blank line above the item's content column leaves the item and is read afresh.
    const item = advanceFence("- ```js", null);
    expect(item.delimiter).toBe(true);
    expect(advanceFence("  code", item.marker)).toEqual({ marker: item.marker, delimiter: false });
    expect(advanceFence("", item.marker)).toEqual({ marker: item.marker, delimiter: false });
    expect(advanceFence("Plain text", item.marker)).toEqual({ marker: null, delimiter: false });
    // A tab expands to the next stop of four, so its text is not above the item's content column.
    expect(advanceFence("\tTOKEN", item.marker)).toEqual({ marker: item.marker, delimiter: false });
    expect(advanceFence(" \tTOKEN", item.marker)).toEqual({ marker: item.marker, delimiter: false });
    // A quote marker that starts above the item's content column leaves the item too.
    expect(advanceFence("> quote TOKEN", item.marker)).toEqual({ marker: null, delimiter: false });
    // A2-14 ≡ M4-21 — a delimiter indented to the item's content column closes the fence; the
    // item's column is no longer compared as an absolute column of the raw line.
    const numbered = advanceFence("10. ```js", null);
    expect(numbered.delimiter).toBe(true);
    expect(advanceFence("    ```", numbered.marker)).toEqual({ marker: null, delimiter: true });
    // GLM-25 — a tab after the list marker opens the item at the column the tab expands to, and a
    // delimiter indented to that column closes it.
    const tabbed = advanceFence("-\t```js", null);
    expect(tabbed.delimiter).toBe(true);
    expect(advanceFence("\t```", tabbed.marker)).toEqual({ marker: null, delimiter: true });
    // A2-15 — an item inside a quote is measured from the quote's own content, so a differing
    // outer indent before `>` no longer ends it.
    const quoted = advanceFence(" > - ~~~text", null);
    expect(quoted.delimiter).toBe(true);
    expect(advanceFence(">   TOKEN", quoted.marker)).toEqual({ marker: quoted.marker, delimiter: false });
    expect(advanceFence(">   ~~~", quoted.marker)).toEqual({ marker: null, delimiter: true });
    // M4-22 ≡ GLM-26 — a delimiter that leaves the outer item before its quote marker opens a new
    // fence instead of closing the one inside the item.
    const nested = advanceFence("- > ```js", null);
    expect(nested.delimiter).toBe(true);
    const reopened = advanceFence("> ```", nested.marker);
    expect(reopened.delimiter).toBe(true);
    expect(reopened.marker).not.toBeNull();
    expect(advanceFence("> TOKEN", reopened.marker)).toEqual({ marker: reopened.marker, delimiter: false });
  });

  it("replace_in_notes leaves the code inside a callout fence verbatim and still replaces ordinary text", async () => {
    const vault = new Vault(root, { enableWrite: true });
    await vault.ensureExists();
    const note = ["> [!note] Example", "> ```js", '> const value = "TOKEN";', "> ```", "", "Plain TOKEN here."].join(
      "\n"
    );
    await fs.writeFile(path.join(root, "callout.md"), note);
    const out = await replaceInNotes(vault, { search: "TOKEN", replace: "RENAMED" });
    expect(out.total_replacements).toBe(1);
    const written = await fs.readFile(path.join(root, "callout.md"), "utf8");
    const expected = [
      "> [!note] Example",
      "> ```js",
      '> const value = "TOKEN";',
      "> ```",
      "",
      "Plain RENAMED here."
    ].join("\n");
    expect(written).toBe(expected);
    // A fence that opens a plain list item shields its own content and nothing else.
    const listed = ["- ```js", '  const value = "TOKEN";', "  ```", "Plain TOKEN here."].join("\n");
    await fs.writeFile(path.join(root, "listed.md"), listed);
    const listedOut = await replaceInNotes(vault, { search: "TOKEN", replace: "RENAMED" });
    expect(listedOut.total_replacements).toBe(1);
    const listedWritten = await fs.readFile(path.join(root, "listed.md"), "utf8");
    expect(listedWritten).toContain('  const value = "TOKEN";');
    expect(listedWritten).toContain("Plain RENAMED here.");
    // A tab inside a list item's fence expands to the next stop of four, so its line stays code.
    const tabbed = ["- ```js", '\tconst value = "TOKEN";', "  ```", "Plain TOKEN here."].join("\n");
    await fs.writeFile(path.join(root, "tabbed.md"), tabbed);
    const tabbedOut = await replaceInNotes(vault, { search: "TOKEN", replace: "RENAMED" });
    expect(tabbedOut.total_replacements).toBe(1);
    const tabbedWritten = await fs.readFile(path.join(root, "tabbed.md"), "utf8");
    expect(tabbedWritten).toContain('\tconst value = "TOKEN";');
    expect(tabbedWritten).toContain("Plain RENAMED here.");
    // A2-14 ≡ M4-21 — a fence opened on a CONTINUATION line of a list item, indented to that
    // item's content column, shields the code inside it: the opener carries no marker of its own,
    // so the walk has to read it inside the item the blank line kept open.
    const continued = ["- intro", "", "    ```js", '    const value = "TOKEN";', "    ```"].join("\n");
    await fs.writeFile(path.join(root, "continued.md"), continued);
    const continuedOut = await replaceInNotes(vault, { search: "TOKEN", replace: "" });
    expect(continuedOut.total_replacements).toBe(0);
    expect(await fs.readFile(path.join(root, "continued.md"), "utf8")).toBe(continued);
    // GLM-25 ≡ M4-21(3) — a tab after the quote or list marker belongs to the marker, so the
    // delimiter behind it opens a fence and the code inside it is never rewritten.
    const tabQuote = [">\t```js", '>\tconst value = "TOKEN";', ">\t```"].join("\n");
    await fs.writeFile(path.join(root, "tab-quote.md"), tabQuote);
    expect((await replaceInNotes(vault, { search: "TOKEN", replace: "" })).total_replacements).toBe(0);
    const tabItem = ["-\t```js", '\tconst value = "TOKEN";', "\t```"].join("\n");
    await fs.writeFile(path.join(root, "tab-item.md"), tabItem);
    expect((await replaceInNotes(vault, { search: "TOKEN", replace: "" })).total_replacements).toBe(0);
  });

  it("replace_in_notes leaves the code inside a block-quote fence verbatim", async () => {
    const vault = new Vault(root, { enableWrite: true });
    await vault.ensureExists();
    await fs.writeFile(path.join(root, "quote.md"), "> ```\n> TOKEN inside\n> ```\nTOKEN outside\n");
    const out = await replaceInNotes(vault, { search: "TOKEN", replace: "RENAMED" });
    expect(out.total_replacements).toBe(1);
    const written = await fs.readFile(path.join(root, "quote.md"), "utf8");
    expect(written).toBe("> ```\n> TOKEN inside\n> ```\nRENAMED outside\n");
    // A fence that opens a list item inside a quote shields its own content and nothing else.
    const listed = ["> - ```md", ">   TOKEN inside", ">   ```", ">   TOKEN outside"].join("\n");
    const listedOut = replaceStringOutsideCodeFences(listed, "TOKEN", "NEW", true);
    expect(listedOut.count).toBe(1);
    expect(listedOut.content).toContain(">   TOKEN inside");
    expect(listedOut.content).toContain(">   NEW outside");
    // A fence opened on a CONTINUATION line of a list item inherits that item's content column,
    // so the prose that leaves the item ends the fence and is ordinary text again.
    const continued = ["- intro", "  ```js", "  code", "Plain TOKEN"].join("\n");
    const continuedOut = replaceStringOutsideCodeFences(continued, "TOKEN", "NEW", true);
    expect(continuedOut.count).toBe(1);
    expect(continuedOut.content).toContain("Plain NEW");
    // A tab inside the item expands to the next stop of four, so its line stays code.
    const tabbed = ["- ```js", "\tTOKEN", "  ```", "Plain TOKEN"].join("\n");
    const tabbedOut = replaceStringOutsideCodeFences(tabbed, "TOKEN", "NEW", true);
    expect(tabbedOut.count).toBe(1);
    expect(tabbedOut.content).toContain("\tTOKEN");
    expect(tabbedOut.content).toContain("Plain NEW");
    // A quote marker above the item's content column leaves the item, so its line is ordinary text.
    const quoted = ["- ```js", "  code", "> quote TOKEN"].join("\n");
    const quotedOut = replaceStringOutsideCodeFences(quoted, "TOKEN", "NEW", true);
    expect(quotedOut.count).toBe(1);
    expect(quotedOut.content).toContain("> quote NEW");
    // A BOM on the note's first line must not hide the item a later fence belongs to.
    const bomListed = ["\uFEFF- intro", "  ```js", "  code", "Plain TOKEN"].join("\n");
    const bomOut = replaceStringOutsideCodeFences(bomListed, "TOKEN", "NEW", true);
    expect(bomOut.count).toBe(1);
    expect(bomOut.content).toContain("Plain NEW");
    // Leaving a nested item falls back to the item around it, so a fence opened on that item's
    // continuation line still belongs to it and the prose below ends it.
    const nested = ["- outer", "  - inner", "    text", "  ```js", "  code", "Plain TOKEN"].join("\n");
    const nestedOut = replaceStringOutsideCodeFences(nested, "TOKEN", "NEW", true);
    expect(nestedOut.count).toBe(1);
    expect(nestedOut.content).toContain("Plain NEW");
    // A2-15 — an item inside a quote is measured from the quote's own content, so a differing
    // outer indent before `>` no longer ends the item: only the plain line below is ordinary text.
    const mismatched = [" > - ~~~text", ">   TOKEN inside", ">   ~~~", "TOKEN outside"].join("\n");
    const mismatchedOut = replaceStringOutsideCodeFences(mismatched, "TOKEN", "NEW", true);
    expect(mismatchedOut.count).toBe(1);
    expect(mismatchedOut.content).toContain(">   TOKEN inside");
    expect(mismatchedOut.content).toContain("NEW outside");
    // A blank line ends a block quote, so an item opened after it is not inside the quote the
    // walk was in: its continuation fence belongs to the item, and the code inside it stays code.
    const afterQuote = ["> quote", "", "- intro", "", "    ```js", "    TOKEN inside", "    ```"].join("\n");
    const afterQuoteOut = replaceStringOutsideCodeFences(afterQuote, "TOKEN", "NEW", true);
    expect(afterQuoteOut.count).toBe(0);
    expect(afterQuoteOut.content).toContain("    TOKEN inside");
    // A paragraph continuation line may omit the item's indentation, so the item stays open and a
    // fence indented past its content column belongs to it; the fence closes where the item ends.
    const lazy = ["- item", "lazy text", "    ~~~js", "    TOKEN inside", "    ~~~", "prose TOKEN"].join("\n");
    const lazyOut = replaceStringOutsideCodeFences(lazy, "TOKEN", "NEW", true);
    expect(lazyOut.count).toBe(1);
    expect(lazyOut.content).toContain("    TOKEN inside");
    expect(lazyOut.content).toContain("prose NEW");
    // A thematic break takes precedence over a list marker, so `* * *` opens no item and the
    // fence behind it is a top-level fence whose content is never rewritten.
    const separated = ["* * *", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const separatedOut = replaceStringOutsideCodeFences(separated, "TOKEN", "NEW", true);
    expect(separatedOut.count).toBe(1);
    expect(separatedOut.content).toContain("TOKEN inside");
    expect(separatedOut.content).toContain("after NEW");
    // A marker at the end of a line opens an empty item, whose content column is the marker's
    // width plus one, so a fence indented past it is inside the item.
    const empty = ["-", "    ~~~js", "    TOKEN inside", "    ~~~"].join("\n");
    const emptyOut = replaceStringOutsideCodeFences(empty, "TOKEN", "NEW", true);
    expect(emptyOut.count).toBe(0);
    expect(emptyOut.content).toContain("    TOKEN inside");
  });

  it("rename_note does not rewrite a wikilink inside a callout fence", async () => {
    const vault = new Vault(root, { enableWrite: true });
    await vault.ensureExists();
    await fs.writeFile(path.join(root, "Apollo.md"), "Apollo body.\n");
    const peer = ["> [!note] Example", "> ~~~md", "> [[Apollo]]", "> ~~~", "", "Real [[Apollo]] link."].join("\n");
    await fs.writeFile(path.join(root, "Peer.md"), peer);
    const out = await renameNote(vault, { from: "Apollo.md", to: "Apollo Project.md" });
    expect(out.total_links_rewritten).toBe(1);
    const written = await fs.readFile(path.join(root, "Peer.md"), "utf8");
    const expected = [
      "> [!note] Example",
      "> ~~~md",
      "> [[Apollo]]",
      "> ~~~",
      "",
      "Real [[Apollo Project]] link."
    ].join("\n");
    expect(written).toBe(expected);
    // The same holds for a fence that opens a plain list item: code inside, link outside.
    await fs.writeFile(path.join(root, "Zeus.md"), "Zeus body.\n");
    const listedPeer = ["- ```md", "  [[Zeus]]", "  ```", "Real [[Zeus]] link."].join("\n");
    await fs.writeFile(path.join(root, "ListedPeer.md"), listedPeer);
    const listedOut = await renameNote(vault, { from: "Zeus.md", to: "Zeus Project.md" });
    expect(listedOut.total_links_rewritten).toBe(1);
    const listedWritten = await fs.readFile(path.join(root, "ListedPeer.md"), "utf8");
    expect(listedWritten).toContain("  [[Zeus]]");
    expect(listedWritten).toContain("Real [[Zeus Project]] link.");
    // A quote marker above the list item's content column leaves the item, so the link on that
    // line is a real backlink and is rewritten.
    await fs.writeFile(path.join(root, "Hera.md"), "Hera body.\n");
    const quotedPeer = ["- ```md", "  [[Hera]]", "> quote [[Hera]] link."].join("\n");
    await fs.writeFile(path.join(root, "QuotedPeer.md"), quotedPeer);
    const quotedOut = await renameNote(vault, { from: "Hera.md", to: "Hera Project.md" });
    expect(quotedOut.total_links_rewritten).toBe(1);
    const quotedWritten = await fs.readFile(path.join(root, "QuotedPeer.md"), "utf8");
    expect(quotedWritten).toContain("  [[Hera]]");
    expect(quotedWritten).toContain("> quote [[Hera Project]] link.");
  });

  it("the parser does not admit a wikilink inside a callout fence", () => {
    const parsed = parseNote(["> [!note]", "> ~~~md", "> [[Apollo]]", "> ~~~", "", "Real [[Apollo]]."].join("\n"));
    expect(parsed.wikilinks.map((link) => link.target)).toEqual(["Apollo"]);
    expect(stripCodeAndInline("> ~~~\n> [[Apollo]]\n> ~~~\n")).not.toContain("[[Apollo]]");
    // A fence that opens a list item inside a quote masks its own content and nothing else.
    const listed = parseNote(["> - ~~~md", ">   [[Apollo]]", ">   ~~~", ">   Real [[Apollo]]."].join("\n"));
    expect(listed.wikilinks.map((link) => link.target)).toEqual(["Apollo"]);
    // Leaving a nested item falls back to the item around it, so the link below the fence that
    // item's continuation line opened is a real backlink.
    const nestedSource = ["- outer", "  - inner", "    text", "  ~~~md", "  [[Apollo]]", "Plain [[Apollo]]."];
    const nested = parseNote(nestedSource.join("\n"));
    expect(nested.wikilinks.map((link) => link.target)).toEqual(["Apollo"]);
    // M4-22 ≡ GLM-26 — a delimiter that leaves the outer item before its quote marker opens a new
    // fence instead of closing the one inside the item, so the link behind it stays inside code.
    const reopened = parseNote(
      ["- item", "  > ```js", "  > [[Apollo]]", "> ```", "> [[Apollo]]", "Real [[Apollo]]."].join("\n")
    );
    expect(reopened.wikilinks.map((link) => link.target)).toEqual(["Apollo"]);
  });

  it("a fence-shaped line inside YAML frontmatter does not freeze the breadcrumb walk", () => {
    const content = ["---", "example: |", "  ~~~", "  sample", "---", "# Top", "body"].join("\n");
    expect(computeBreadcrumbsByLine(content)[6]).toBe("Top");
    // A callout fence that closes at its own depth does not swallow the heading below it.
    const callout = ["> [!note]", "> ~~~md", "> # Fenced", "> ~~~", "", "# Real"].join("\n");
    expect(computeBreadcrumbsByLine(callout)[5]).toBe("Real");
  });

  it("replace_in_notes reads a note that starts with a UTF-8 BOM before its opening fence (A1-02)", async () => {
    const vault = new Vault(root, { enableWrite: true });
    await vault.ensureExists();
    await fs.writeFile(path.join(root, "bom.md"), "\uFEFF~~~\nTOKEN inside\n~~~\nTOKEN outside\n");
    const out = await replaceInNotes(vault, { search: "TOKEN", replace: "RENAMED" });
    expect(out.total_replacements).toBe(1);
    const written = await fs.readFile(path.join(root, "bom.md"), "utf8");
    expect(written).toBe("\uFEFF~~~\nTOKEN inside\n~~~\nRENAMED outside\n");
  });

  it("a fence-shaped line inside YAML frontmatter does not shift the body walk (A1-02)", async () => {
    const vault = new Vault(root, { enableWrite: true });
    await vault.ensureExists();
    const note = [
      "---",
      "example: |",
      "  ~~~",
      "  sample line",
      "---",
      "Real TOKEN outside",
      "",
      "```js",
      'const value = "TOKEN";',
      "```",
      "",
      "More TOKEN."
    ].join("\n");
    await fs.writeFile(path.join(root, "yaml.md"), note);
    const out = await replaceInNotes(vault, { search: "TOKEN", replace: "RENAMED" });
    expect(out.total_replacements).toBe(2);
    const written = await fs.readFile(path.join(root, "yaml.md"), "utf8");
    expect(written).toContain('const value = "TOKEN";');
    expect(written).toContain("Real RENAMED outside");
    expect(written).toContain("More RENAMED.");
    // The same-character inversion: a literal inside frontmatter must not pair with a body fence.
    const inverted = ["---", "example: |", "  ~~~", "---", "~~~", "TOKEN inside", "~~~", "TOKEN outside"].join("\n");
    const invertedOut = replaceStringOutsideCodeFences(inverted, "TOKEN", "NEW", true);
    expect(invertedOut.count).toBe(1);
    expect(invertedOut.content).toContain("~~~\nTOKEN inside\n~~~");
    expect(invertedOut.content).toContain("NEW outside");
  });

  it("the write rewriters never take a frontmatter line for a fence delimiter", () => {
    const content = ["---", "example: |", "  ~~~", "  sample", "---", "[[A]]", "```", "[[A]]", "```"].join("\n");
    const replaced = replaceStringOutsideCodeFences(content, "[[A]]", "[[B]]", true);
    expect(replaced.count).toBe(1);
    expect(replaced.content).toContain("[[B]]");
    expect(replaced.content).toContain("```\n[[A]]\n```");
    const rewritten = rewriteOutsideCodeFences(content, new Map([["A", { kind: "wikilink", newRaw: "B" }]]));
    expect(rewritten.count).toBe(1);
    expect(rewritten.content).toContain("[[B]]");
    // A BOM in front of the opening delimiter does not hide the block.
    const bom = ["\uFEFF---", "a: 1", "---", "[[A]]"].join("\n");
    expect(replaceStringOutsideCodeFences(bom, "[[A]]", "[[B]]", true).content).toBe("\uFEFF---\na: 1\n---\n[[B]]");
    // A block that is never closed is walked as Markdown, so its fence-shaped line still shields.
    const unterminated = ["---", "example: |", "  ~~~", "[[A]]"].join("\n");
    expect(replaceStringOutsideCodeFences(unterminated, "[[A]]", "[[B]]", true).content).toBe(unterminated);
    // A2-14 — a delimiter indented up to three columns past the item's content column still closes
    // the fence, so the prose behind it is rewritten (the write rewriters read the same boundary).
    const deeper = ["- intro", "  ```js", "  code", "    ```", "  prose [[A]]"].join("\n");
    const deeperOut = replaceStringOutsideCodeFences(deeper, "[[A]]", "[[B]]", true);
    expect(deeperOut.count).toBe(1);
    expect(deeperOut.content).toContain("  prose [[B]]");
  });

  it("NEGATIVE control — ordinary text outside a fence is still replaced and a top-level fence still shields", () => {
    const replaced = replaceStringOutsideCodeFences("plain TOKEN\n```\nTOKEN\n```\nafter TOKEN", "TOKEN", "NEW", true);
    expect(replaced.count).toBe(2);
    expect(replaced.content).toBe("plain NEW\n```\nTOKEN\n```\nafter NEW");
    const parsed = parseNote("> [!note]\n> ```md\n> ## Fenced\n> ```\n\n## Real\n");
    expect(noteHeadings(parsed).map((heading) => heading.text)).toEqual(["Real"]);
    // A quote whose closing delimiter lost its marker re-opens at the top level, so the tail stays code.
    const terminated = ["> ~~~", "> code", "~~~", "", "TOKEN", "~~~"].join("\n");
    expect(replaceStringOutsideCodeFences(terminated, "TOKEN", "NEW", true).count).toBe(0);
    // Ordinary prose after a quote ends is still ordinary text.
    const prose = ["> ~~~", "> code", "# Heading", "Plain TOKEN"].join("\n");
    expect(replaceStringOutsideCodeFences(prose, "TOKEN", "NEW", true).count).toBe(1);
    // A content line that lost its marker ends the quote, exactly as CommonMark reads it.
    const lazy = ["> ~~~", "code TOKEN", "> ~~~"].join("\n");
    expect(replaceStringOutsideCodeFences(lazy, "TOKEN", "NEW", true).count).toBe(1);
    // An unclosed fence inside a list item ends where the item ends, so the prose below is ordinary text.
    const exited = ["- ```js", "  code", "Plain TOKEN"].join("\n");
    expect(replaceStringOutsideCodeFences(exited, "TOKEN", "NEW", true).count).toBe(1);
    // A malformed block is read as Markdown, so a fence that crosses it keeps shielding its code.
    const malformed = [
      "---",
      "key: : : broken",
      "  bad: [unclosed",
      "~~~",
      "---",
      "TOKEN inside",
      "~~~",
      "TOKEN outside"
    ];
    const malformedOut = replaceStringOutsideCodeFences(malformed.join("\n"), "TOKEN", "NEW", true);
    expect(malformedOut.content).toContain("~~~\n---\nTOKEN inside\n~~~");
    // A YAML literal is not Markdown, so its own lines stay ordinary text.
    const literal = ["---", "description: |", "  > ~~~", "  > TOKEN", "  > ~~~", "---", "TOKEN"].join("\n");
    expect(replaceStringOutsideCodeFences(literal, "TOKEN", "NEW", true).count).toBe(2);
    // A BOM at the start of a body is an interior byte, not the document's, so the heading stays visible.
    const bodyBom = parseNote(["---", "a: 1", "---", "\uFEFF~~~", "## Visible", "~~~"].join("\n"));
    expect(noteHeadings(bodyBom).map((heading) => heading.text)).toEqual(["Visible"]);
    // A2-14 — the delimiter that closes an item's fence may sit at the item's content column, and
    // the prose that follows inside the item is ordinary text again.
    const numbered = ["10. ```js", "    code TOKEN", "    ```", "    prose TOKEN"].join("\n");
    const numberedOut = replaceStringOutsideCodeFences(numbered, "TOKEN", "NEW", true);
    expect(numberedOut.count).toBe(1);
    expect(numberedOut.content).toContain("    code TOKEN");
    expect(numberedOut.content).toContain("    prose NEW");
    // A blank line closes the paragraph, so the line behind it is no continuation: the item ends
    // and the fence that follows is a top-level fence whose content stays code.
    const stale = ["- item", "", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const staleOut = replaceStringOutsideCodeFences(stale, "TOKEN", "NEW", true);
    expect(staleOut.count).toBe(1);
    expect(staleOut.content).toContain("TOKEN inside");
    expect(staleOut.content).toContain("after NEW");
    // A line of nothing but whitespace is a blank line: it ends the quote and the item inside it.
    const spaced = ["> - item", "\t", ">   ~~~js", "> TOKEN inside", ">   ~~~"].join("\n");
    const spacedOut = replaceStringOutsideCodeFences(spaced, "TOKEN", "NEW", true);
    expect(spacedOut.count).toBe(0);
    expect(spacedOut.content).toContain("> TOKEN inside");
    // A line that starts no HTML block (`<3`) continues the paragraph, so the item stays open and
    // a fence indented past its content column belongs to it.
    const tagged = ["- item", "<3", "    ~~~js", "    TOKEN inside", "    ~~~"].join("\n");
    const taggedOut = replaceStringOutsideCodeFences(tagged, "TOKEN", "NEW", true);
    expect(taggedOut.count).toBe(0);
    expect(taggedOut.content).toContain("    TOKEN inside");
    // A marker whose only remainder is spaces opens an empty item whose content column is the
    // marker's width plus one, whatever spaces trail the marker.
    const trailing = ["-    ", "    ~~~js", "    TOKEN inside", "    ~~~"].join("\n");
    const trailingOut = replaceStringOutsideCodeFences(trailing, "TOKEN", "NEW", true);
    expect(trailingOut.count).toBe(0);
    expect(trailingOut.content).toContain("    TOKEN inside");
    // An empty item ends at the next blank line, so the fence behind it is a top-level fence.
    const hollow = ["-", "", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const hollowOut = replaceStringOutsideCodeFences(hollow, "TOKEN", "NEW", true);
    expect(hollowOut.count).toBe(1);
    expect(hollowOut.content).toContain("TOKEN inside");
    expect(hollowOut.content).toContain("after NEW");
    // An empty marker cannot interrupt a paragraph, so it opens no item at all.
    const marker = ["Title", "*", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const markerOut = replaceStringOutsideCodeFences(marker, "TOKEN", "NEW", true);
    expect(markerOut.count).toBe(1);
    expect(markerOut.content).toContain("TOKEN inside");
    expect(markerOut.content).toContain("after NEW");
    // An ordered marker that does not start with 1 cannot interrupt a paragraph either, so the
    // fence behind it is a top-level fence whose content stays code.
    const ordered = ["intro", "2. text", "   ~~~js", "TOKEN inside", "   ~~~", "after TOKEN"].join("\n");
    const orderedOut = replaceStringOutsideCodeFences(ordered, "TOKEN", "NEW", true);
    expect(orderedOut.count).toBe(1);
    expect(orderedOut.content).toContain("TOKEN inside");
    expect(orderedOut.content).toContain("after NEW");
    // Indented code is not a paragraph, so the line behind it does not continue the item.
    const indented = ["-     indented", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const indentedOut = replaceStringOutsideCodeFences(indented, "TOKEN", "NEW", true);
    expect(indentedOut.count).toBe(1);
    expect(indentedOut.content).toContain("TOKEN inside");
    expect(indentedOut.content).toContain("after NEW");
    // A Setext underline closes the paragraph, so the line behind it does not continue the item.
    const underlined = ["- Title", "  ===", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const underlinedOut = replaceStringOutsideCodeFences(underlined, "TOKEN", "NEW", true);
    expect(underlinedOut.count).toBe(1);
    expect(underlinedOut.content).toContain("TOKEN inside");
    expect(underlinedOut.content).toContain("after NEW");
    // An empty marker inside a block quote the line opens is not interrupting the paragraph above.
    const quoted = ["intro", "> -", ">     ~~~js", ">     TOKEN inside", ">     ~~~"].join("\n");
    const quotedOut = replaceStringOutsideCodeFences(quoted, "TOKEN", "NEW", true);
    expect(quotedOut.count).toBe(0);
    expect(quotedOut.content).toContain(">     TOKEN inside");
    // A marker the paragraph keeps stays paragraph text, so a second one opens no item either.
    const twice = ["Title", "*", "*", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const twiceOut = replaceStringOutsideCodeFences(twice, "TOKEN", "NEW", true);
    expect(twiceOut.count).toBe(1);
    expect(twiceOut.content).toContain("TOKEN inside");
    expect(twiceOut.content).toContain("after NEW");
    // A marker at the level of the item above is a SIBLING, not an interruption of its paragraph,
    // so the empty item behind it opens and a fence indented past its column belongs to it.
    const sibling = ["- first", "-", "    ~~~js", "    TOKEN inside", "    ~~~"].join("\n");
    const siblingOut = replaceStringOutsideCodeFences(sibling, "TOKEN", "NEW", true);
    expect(siblingOut.count).toBe(0);
    expect(siblingOut.content).toContain("    TOKEN inside");
    // A marker that cannot interrupt the paragraph opens no fence either, so the delimiter behind
    // it opens a top-level fence.
    const marked = ["intro", "2. ~~~js", "   ~~~", "TOKEN inside", "~~~", "after TOKEN"].join("\n");
    const markedOut = replaceStringOutsideCodeFences(marked, "TOKEN", "NEW", true);
    expect(markedOut.count).toBe(1);
    expect(markedOut.content).toContain("TOKEN inside");
    expect(markedOut.content).toContain("after NEW");
    // A Setext underline needs a contiguous run, so `= =` stays paragraph text and the item keeps
    // the fence that follows it.
    const spaced2 = ["- Title", "  = =", "lazy", "    ~~~js", "    TOKEN inside", "    ~~~"].join("\n");
    const spaced2Out = replaceStringOutsideCodeFences(spaced2, "TOKEN", "NEW", true);
    expect(spaced2Out.count).toBe(0);
    expect(spaced2Out.content).toContain("    TOKEN inside");
    // Without a paragraph above it, a run of `=` is paragraph text, so the item keeps the fence.
    const alone = ["- ===", "lazy", "    ~~~js", "    TOKEN inside", "    ~~~"].join("\n");
    const aloneOut = replaceStringOutsideCodeFences(alone, "TOKEN", "NEW", true);
    expect(aloneOut.count).toBe(0);
    expect(aloneOut.content).toContain("    TOKEN inside");
    // A SIBLING measured from its own marker replaces the item above it, however wide that item's
    // marker was padded; an empty sibling opens too. The fence indented to the sibling's content
    // column belongs to it.
    const resibling = ["1.    first", "2. second", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    const emptied = ["*    first", "*", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    // A continuation line that omits the quote marker keeps the item it was written in, and it
    // keeps EVERY container down to the innermost one: a heading-shaped line behind it opens
    // nothing, and the fence indented to the innermost item's content column is read there.
    const omitted = ["> - item", "    # text", "> lazy", ">     ~~~js", ">     TOKEN", ">     ~~~"].join("\n");
    const nestedOmitted = ["> - 1. item", "    # text", ">       ~~~js", ">       TOKEN", ">       ~~~"].join("\n");
    // An unprefixed run of `=` is a continuation line, not an underline, and a tag name with no
    // boundary behind it starts no HTML block: the item keeps the fence that follows either line.
    const equals = ["- Title", "===", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    const unbounded = ["- item", "<prefix", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    // `/>` ends no raw-text tag name, so the tag stays inline and the line continues the paragraph.
    const inlineRaw = ["- item", "<pre/> text", "plain", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    const selfClosed = ["- item", "  <pre/>x</pre>", "plain", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    const keptNotes = [resibling, emptied, omitted, nestedOmitted, equals, unbounded, inlineRaw, selfClosed];
    // One list carries every diverging input, so a red run names them all.
    const diverged: string[] = [];
    const check = (note: string, holds: (out: { content: string; count: number }) => boolean): void => {
      const out = replaceStringOutsideCodeFences(note, "TOKEN", "NEW", true);
      if (!holds(out)) diverged.push(`${JSON.stringify(note)} -> ${out.count} ${JSON.stringify(out.content)}`);
    };
    for (const note of keptNotes) check(note, (out) => out.count === 0 && out.content.includes("TOKEN"));
    // Over an OPEN paragraph those two starts change nothing, as a type-7 tag changes nothing: the
    // line continues the paragraph, the item stays, and the fence indented past its content column
    // belongs to it.
    const loneRawOpen = ["- item", "  <pre/>", "plain", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    const loneRawClose = ["- item", "  </pre>", "plain", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    const loneRawScript = ["- item", "  <script/>", "plain", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    for (const note of [loneRawOpen, loneRawClose, loneRawScript]) {
      check(note, (out) => out.count === 0 && out.content.includes("TOKEN"));
    }
    // A Setext underline may sit up to three columns past the item's content column, and it closes
    // the paragraph it follows: the line behind it is no continuation, the item ends, and the fence
    // that follows is a top-level fence whose content stays code.
    const dashed = ["- Title", "   -", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    // A complete tag on its own opens an HTML block where no paragraph is open — a closing tag, a
    // self-closing one and one with attributes, valued or not — and a block tag inside the item closes
    // the paragraph the same way. So the unprefixed line behind it ends the item instead of
    // continuing a paragraph, and the fence that follows is a top-level fence. A lone `<pre/>` and
    // a closing `</pre>` open one too, as GitHub's renderer reads it.
    const complete = ["- <b>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const selfClosedTag = ["- <b/>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const attributed = ['- <b class="x" data-y>', "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join(
      "\n"
    );
    const closer = ["- </b>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const blocked = ["- item", "  <div>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const rawCloser = ["- </pre>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const bareRaw = ["- <pre/>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    // `<pre` followed by `>` and text is the letter's type 1: it opens a block there too.
    const rawText = ["- <pre>x", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    // Two attributes without values in a row are still a complete tag.
    const bareAttrs = ["- <input disabled checked>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join(
      "\n"
    );
    const mixedAttrs = [
      '- <input checked disabled data-x="1">',
      "plain",
      "  ~~~js",
      "TOKEN inside",
      "  ~~~",
      "after TOKEN"
    ].join("\n");
    const bareNotes = [bareAttrs, mixedAttrs];
    const blockNotes = [dashed, complete, selfClosedTag, attributed, closer, blocked, rawCloser, bareRaw, rawText];
    for (const note of [...blockNotes, ...bareNotes]) {
      check(
        note,
        (out) => out.count === 1 && out.content.includes("TOKEN inside") && out.content.includes("after NEW")
      );
    }
    // A tag with text behind it, and a tag whose attribute starts with `=`, stay paragraph text:
    // the unprefixed line continues the item, the fence indented to its content column belongs to
    // it, and the line that leaves the item ends it.
    const inlineTag = ["- <b>x</b>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const invalidTag = ["- <b =c>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    // Behind a raw-text tag name only a space, a tab, `>` or the end of the line starts a block: a
    // dot, text after `/>` and a no-break space leave the tag inline and the line a paragraph.
    const dotted = ["- <pre.>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const noGap = ["- <pre/>text", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    const noBreak = ["- <pre\u00a0>", "plain", "  ~~~js", "TOKEN inside", "  ~~~", "after TOKEN"].join("\n");
    for (const note of [inlineTag, invalidTag, dotted, noGap, noBreak]) {
      check(
        note,
        (out) => out.count === 1 && out.content.includes("NEW inside") && out.content.includes("after TOKEN")
      );
    }
    // An image tag on its own opens an HTML block too, so the unprefixed line ends the item, and
    // the fence-shaped lines behind it are paragraph text that indented code cannot interrupt.
    const pictured = ['- <img src="x" alt="y">', "lazy", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    check(pictured, (out) => out.count === 1 && out.content.includes("    NEW"));
    // A block tag that ends in `/>`, opening or closing, closes the paragraph on GitHub's renderer
    // as its plain form does, and so does a raw-text tag with its `>`: the unprefixed line behind
    // it ends the item, and the fence-shaped lines behind it are paragraph text.
    const selfClosedBlock = ["- item", "  <div/>", "plain", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    const closedBlock = ["- item", "  </div/>", "plain", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    const rawOpen = ["- item", "  <pre>", "plain", "    ~~~js", "    TOKEN", "    ~~~"].join("\n");
    for (const note of [selfClosedBlock, closedBlock, rawOpen]) {
      check(note, (out) => out.count === 1 && out.content.includes("    NEW"));
    }
    expect(diverged).toEqual([]);
  });

  it("NEGATIVE control — the char-aware, inline-span and indentation rules are unchanged", () => {
    const replaced = replaceStringOutsideCodeFences("```\nTOKEN\n~~~\nTOKEN\n```\nTOKEN", "TOKEN", "NEW", true);
    expect(replaced.count).toBe(1);
    for (const line of ["    ```", "\t```", "```inline``` text", "text ```x```"]) {
      expect(opensBlockFence(line), JSON.stringify(line)).toBe(false);
    }
    for (const line of ["```", "   ~~~", "~~~ruby"]) {
      expect(opensBlockFence(line), JSON.stringify(line)).toBe(true);
    }
  });
});
