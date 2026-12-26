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
