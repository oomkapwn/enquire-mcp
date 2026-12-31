// v2.3.0: frontmatter atomic ops.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendToNote, frontmatterGet, frontmatterSearch, frontmatterSet } from "../src/tools/index.js";
import { Vault } from "../src/vault.js";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-fm-"));
  await fs.writeFile(path.join(root, "draft.md"), "---\nstatus: draft\ntags: [project, idea]\n---\n\nDraft body.\n");
  await fs.writeFile(path.join(root, "no-fm.md"), "Just a body, no frontmatter.\n");
  await fs.writeFile(
    path.join(root, "published.md"),
    "---\nstatus: published\ntags: [project]\n---\n\nPublished body.\n"
  );
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** The frontmatter block lines of `note` without the delimiters; throws when the block is absent. */
function frontmatterBlockLines(note: string): string[] {
  const lines = note.split("\n");
  if (lines[0] !== "---") throw new Error("the note does not open a frontmatter block");
  const close = lines.indexOf("---", 1);
  if (close === -1) throw new Error("the note never closes its frontmatter block");
  return lines.slice(1, close);
}

/** Index of the first block line that starts with `prefix` at column 0; throws when there is none. */
function blockLineIndex(lines: readonly string[], prefix: string): number {
  const index = lines.findIndex((line) => line.startsWith(prefix));
  if (index === -1) throw new Error(`no block line starts with ${prefix}`);
  return index;
}

/**
 * Run one case of a registration: a failure is collected in `failures` instead of aborting the
 * registration, so one case cannot hide the behaviour of the rest.
 */
async function runCase(failures: string[], label: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Full-line comments of a block, read by an oracle that does not import the serializer: a line whose
 * first non-space character is `#`. The cases below compare this multiset with the comments they
 * expect, so a comment the rebuild drops AND a comment it fabricates both fail the case.
 */
function fullLineCommentTexts(lines: readonly string[]): string[] {
  return lines.filter((line) => line.trimStart().startsWith("#")).map((line) => line.trim());
}

/** How many times `needle` occurs in `text`. */
function occurrenceCount(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("frontmatter_get", () => {
  it("returns full frontmatter object without `key`", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    const result = await frontmatterGet(v, { path: "draft.md" });
    expect(result.frontmatter).toEqual({ status: "draft", tags: ["project", "idea"] });
    expect(result).toMatchObject({ path: "draft.md", title: "draft" });
    expect("value" in result).toBe(false);
  });

  it("returns single-key value with `key`", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    const result = await frontmatterGet(v, { path: "draft.md", key: "status" });
    expect(result).toEqual({ path: "draft.md", title: "draft", key: "status", value: "draft" });
    expect("frontmatter" in result).toBe(false);
  });

  it("returns explicit null for a missing keyed value without duplicating the full map", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    const result = await frontmatterGet(v, { path: "draft.md", key: "missing" });
    expect(result).toEqual({ path: "draft.md", title: "draft", key: "missing", value: null });
    expect("frontmatter" in result).toBe(false);
  });

  it("rejects an empty direct key before touching the vault", async () => {
    let touched = false;
    const fake = {
      ensureExists: async () => {
        touched = true;
      }
    } as unknown as Vault;
    await expect(frontmatterGet(fake, { path: "draft.md", key: "" })).rejects.toThrow(/must be non-empty/);
    expect(touched).toBe(false);
  });

  it("returns empty frontmatter for note without one", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    const result = await frontmatterGet(v, { path: "no-fm.md" });
    expect(result.frontmatter).toEqual({});
  });
});

describe("frontmatter_set", () => {
  it("sets a key, returns before/after diff", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const result = await frontmatterSet(v, { path: "draft.md", set: { status: "published" } });
    expect(result.changed_keys).toContain("~status");
    expect(result.before.status).toBe("draft");
    expect(result.after.status).toBe("published");
    expect(result.dry_run).toBe(false);
    // Verify on disk
    const body = await fs.readFile(path.join(root, "draft.md"), "utf8");
    expect(body).toContain("status: published");
    expect(body).toContain("Draft body.");
  });

  it("removes a key when value is null", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const result = await frontmatterSet(v, { path: "draft.md", set: { status: null } });
    expect(result.changed_keys).toContain("-status");
    expect(result.after.status).toBeUndefined();

    // DI-01 — a note whose BODY opens a frontmatter block of its own. Deleting the last key must
    // never turn that body block into frontmatter: before the guard the canonical serializer wrote
    // the document without delimiters, so the next ordinary edit replaced text that had silently
    // become frontmatter. Either the edit refuses and the note stays byte-identical, or two real
    // writes keep the body's own text — the empty block keeps its delimiters, so the body block stays
    // body and the next edit ADDS the key the frontmatter block does not carry.
    const bodyBlock = "---\nstatus: draft\n---\n---\ntitle: Example\n---\nrest\n";
    await fs.writeFile(path.join(root, "body-block.md"), bodyBlock);
    let bodyLanded: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
    let bodyRefusal: unknown = null;
    try {
      bodyLanded = await frontmatterSet(v, { path: "body-block.md", set: { status: null } });
    } catch (err) {
      bodyRefusal = err;
    }
    if (bodyLanded === null) {
      expect(String(bodyRefusal)).toMatch(/frontmatter_set: refusing/u);
      expect(await fs.readFile(path.join(root, "body-block.md"), "utf8")).toBe(bodyBlock);
    } else {
      const secondWrite = await frontmatterSet(v, { path: "body-block.md", set: { title: "Other" } });
      expect(secondWrite.changed_keys).toEqual(["+title"]);
      const bodyAfter = await fs.readFile(path.join(root, "body-block.md"), "utf8");
      expect(bodyAfter).toContain("title: Example");
      expect(bodyAfter).toContain("rest");
    }

    // DI-01 (the same shape without a closing delimiter in the body) — the written note must never
    // become a block that is never closed.
    const unterminatedBody = "---\nstatus: draft\n---\n---\nrest\n";
    await fs.writeFile(path.join(root, "unterminated-body.md"), unterminatedBody);
    let unterminatedLanded: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
    let unterminatedRefusal: unknown = null;
    try {
      unterminatedLanded = await frontmatterSet(v, { path: "unterminated-body.md", set: { status: null } });
    } catch (err) {
      unterminatedRefusal = err;
    }
    if (unterminatedLanded === null) {
      expect(String(unterminatedRefusal)).toMatch(/frontmatter_set: refusing/u);
      expect(await fs.readFile(path.join(root, "unterminated-body.md"), "utf8")).toBe(unterminatedBody);
    } else {
      const unterminatedAfter = await fs.readFile(path.join(root, "unterminated-body.md"), "utf8");
      expect(unterminatedAfter).toContain("rest");
      expect(frontmatterBlockLines(unterminatedAfter)).toEqual([]);
    }

    // POSITIVE control — a body that does not open a block still loses its last key and keeps its text.
    await fs.writeFile(path.join(root, "plain-body.md"), "---\nstatus: draft\n---\nBody text.\n");
    const plainDelete = await frontmatterSet(v, { path: "plain-body.md", set: { status: null } });
    expect(plainDelete.changed_keys).toEqual(["-status"]);
    const plainAfter = await fs.readFile(path.join(root, "plain-body.md"), "utf8");
    expect(plainAfter).toContain("Body text.");
  });

  it("dry_run shows diff without writing", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const result = await frontmatterSet(v, {
      path: "draft.md",
      set: { status: "published" },
      dry_run: true
    });
    expect(result.dry_run).toBe(true);
    expect(result.changed_keys).toContain("~status");
    // Disk untouched.
    const body = await fs.readFile(path.join(root, "draft.md"), "utf8");
    expect(body).toContain("status: draft");
  });

  it("rejects empty `set` object", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    await expect(frontmatterSet(v, { path: "draft.md", set: {} })).rejects.toThrow(/non-empty/);
  });

  // v3.10.0-rc.48 (roundtrip-serialization-fidelity) — a frontmatter-only edit must
  // not alter the body's trailing-newline state. `matter.stringify` always appends a
  // "\n"; pre-rc.48 that silently added one to a body saved without it.
  it("preserves the body's trailing-newline state", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    // No trailing newline → must NOT gain one.
    await fs.writeFile(path.join(root, "no-nl.md"), "---\nstatus: draft\n---\nBody no newline");
    await frontmatterSet(v, { path: "no-nl.md", set: { status: "done" } });
    const noNl = await fs.readFile(path.join(root, "no-nl.md"), "utf8");
    expect(noNl.endsWith("Body no newline")).toBe(true);
    expect(noNl.endsWith("\n")).toBe(false); // NEGATIVE: no spurious newline introduced
    expect(noNl).toContain("status: done");
    // Single trailing newline → must stay exactly one (not doubled).
    await fs.writeFile(path.join(root, "one-nl.md"), "---\nstatus: draft\n---\nBody with newline\n");
    await frontmatterSet(v, { path: "one-nl.md", set: { status: "done" } });
    const oneNl = await fs.readFile(path.join(root, "one-nl.md"), "utf8");
    expect(oneNl.endsWith("Body with newline\n")).toBe(true);
    expect(oneNl.endsWith("\n\n")).toBe(false);

    // DI-05 — a last value written as `|+` keeps its trailing blank lines, or the edit refuses. The
    // canonical dump is trimmed, so an unrelated edit silently dropped those newlines.
    const keepNewlines = "---\nstatus: draft\nnote: |+\n  Текст\n\n\n---\nBody.\n";
    await fs.writeFile(path.join(root, "keep-newlines.md"), keepNewlines);
    const beforeKeep = await frontmatterGet(v, { path: "keep-newlines.md" });
    let keepLanded: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
    let keepRefusal: unknown = null;
    try {
      keepLanded = await frontmatterSet(v, { path: "keep-newlines.md", set: { status: "done" } });
    } catch (err) {
      keepRefusal = err;
    }
    if (keepLanded === null) {
      expect(String(keepRefusal)).toMatch(/frontmatter_set: refusing/u);
      expect(await fs.readFile(path.join(root, "keep-newlines.md"), "utf8")).toBe(keepNewlines);
    } else {
      const rereadKeep = await frontmatterGet(v, { path: "keep-newlines.md" });
      expect(rereadKeep.frontmatter.note).toBe(beforeKeep.frontmatter.note);
      // The criterion holds across a REPEATED write too: a second ordinary edit must keep the value.
      const secondKeep = await frontmatterSet(v, { path: "keep-newlines.md", set: { status: "archived" } });
      expect(secondKeep.changed_keys).toEqual(["~status"]);
      const secondReread = await frontmatterGet(v, { path: "keep-newlines.md" });
      expect(secondReread.frontmatter.note).toBe(beforeKeep.frontmatter.note);
    }

    // POSITIVE control — a last value with a single trailing newline still lands.
    await fs.writeFile(
      path.join(root, "one-trailing-newline.md"),
      "---\nstatus: draft\nnote: |\n  Текст\n---\nBody.\n"
    );
    const oneTrailing = await frontmatterSet(v, { path: "one-trailing-newline.md", set: { status: "done" } });
    expect(oneTrailing.changed_keys).toEqual(["~status"]);
    const oneTrailingReread = await frontmatterGet(v, { path: "one-trailing-newline.md" });
    expect(oneTrailingReread.frontmatter.note).toBe("Текст\n");

    // M4-23 / A1-04 — a note that is nothing but frontmatter keeps the terminator of its closing
    // delimiter. The rebuild keeps everything from the closing delimiter onwards verbatim, so
    // that terminator is the document's last byte and belongs to the delimiter line, not to the
    // body. Cutting it left `---` with no line break at all for LF, and the next append with an
    // empty separator glued its text onto the delimiter line, so the block stopped closing the
    // frontmatter and every key vanished from reads; for CRLF it left a bare CR, which this
    // parser still reads as a line break — the keys survived there, but the file lost the
    // terminator it was written with.
    await fs.writeFile(path.join(root, "fm-only.md"), "---\nstatus: draft\n---\n");
    await frontmatterSet(v, { path: "fm-only.md", set: { status: "done" } });
    expect(await fs.readFile(path.join(root, "fm-only.md"), "utf8")).toBe("---\nstatus: done\n---\n");
    await appendToNote(v, { path: "fm-only.md", content: "Text", separator: "" });
    expect((await frontmatterGet(v, { path: "fm-only.md" })).frontmatter.status).toBe("done");

    // The same note written with CRLF terminators keeps them: the delimiter's own `\r\n` is not
    // a body newline either, and a lone CR is not the terminator the file was written with.
    await fs.writeFile(path.join(root, "fm-only-crlf.md"), "---\r\nstatus: draft\r\n---\r\n");
    await frontmatterSet(v, { path: "fm-only-crlf.md", set: { status: "done" } });
    expect(await fs.readFile(path.join(root, "fm-only-crlf.md"), "utf8")).toBe("---\r\nstatus: done\r\n---\r\n");

    // NEGATIVE control — a frontmatter-only note saved WITHOUT a final terminator must not gain
    // one: the edit writes back exactly the bytes it read, and the document it rebuilt already
    // ends with the delimiter line itself.
    await fs.writeFile(path.join(root, "fm-only-no-nl.md"), "---\nstatus: draft\n---");
    await frontmatterSet(v, { path: "fm-only-no-nl.md", set: { status: "done" } });
    expect(await fs.readFile(path.join(root, "fm-only-no-nl.md"), "utf8")).toBe("---\nstatus: done\n---");
  });

  it("refuses to edit a note whose existing frontmatter is malformed YAML (rc.61 WRITE-2)", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    // TAB-indented frontmatter — js-yaml@5 rejects it, so parseNote falls back to whole-file
    // body. Pre-rc.61 frontmatterSet blindly prepended a 2nd `---` block, doubling/corrupting it.
    const malformed = "---\nstatus: draft\n\tbad: indent\n---\n# Title\n\nBody.\n";
    await fs.writeFile(path.join(root, "bad-fm.md"), malformed);
    await expect(frontmatterSet(v, { path: "bad-fm.md", set: { reviewed: true } })).rejects.toThrow(/not valid YAML/i);
    // File must be untouched (no doubled `---` block written).
    const after = await fs.readFile(path.join(root, "bad-fm.md"), "utf8");
    expect(after).toBe(malformed);
    expect(after.match(/^---$/gm)?.length).toBe(2); // still exactly one frontmatter block (2 fences)
  });

  it("still ADDS frontmatter to a clean no-frontmatter note (rc.61 NEGATIVE control — not over-refusing)", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    // no-fm.md (created in beforeEach) has NO frontmatter → parses cleanly → adding is allowed.
    await frontmatterSet(v, { path: "no-fm.md", set: { status: "new" } });
    const out = await fs.readFile(path.join(root, "no-fm.md"), "utf8");
    expect(out).toMatch(/^---\nstatus: new\n---/);
  });

  it("refuses to edit a note whose frontmatter is a valid-YAML NON-MAPPING (rc.64 round-3 audit)", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    // A sequence frontmatter block is valid YAML but not a mapping. Pre-rc.64 frontmatterSet
    // saw note.parsed.frontmatter={} (coerced), built after={...set}, and REPLACED the block —
    // destroying the sequence while reporting before:{} (a phantom success).
    const seqNote = "---\n- important item 1\n- important item 2\n---\nBody text.\n";
    await fs.writeFile(path.join(root, "seq-fm.md"), seqNote);
    await expect(frontmatterSet(v, { path: "seq-fm.md", set: { status: "done" } })).rejects.toThrow(
      /not a YAML mapping/i
    );
    // File must be BYTE-unchanged (the sequence survives).
    expect(await fs.readFile(path.join(root, "seq-fm.md"), "utf8")).toBe(seqNote);

    // A bare-scalar frontmatter block is the same class.
    const scalarNote = "---\njust a scalar\n---\nBody.\n";
    await fs.writeFile(path.join(root, "scalar-fm.md"), scalarNote);
    await expect(frontmatterSet(v, { path: "scalar-fm.md", set: { x: 1 } })).rejects.toThrow(/not a YAML mapping/i);
    expect(await fs.readFile(path.join(root, "scalar-fm.md"), "utf8")).toBe(scalarNote);

    // v4.0.0 (audit № 1, finding 6) — an UNTERMINATED block is the third write-back
    // data-loss shape: parseFrontmatter keeps gray-matter parity, so the rest of the file
    // becomes the YAML block and `content` comes back EMPTY. With a comment-only rest
    // neither the malformed-YAML nor the non-mapping guard fires, and the edit would
    // rewrite the note as a bare frontmatter block, dropping every heading.
    const unterminated = "---\n# Заголовок\n## Раздел\n";
    await fs.writeFile(path.join(root, "unterminated-fm.md"), unterminated);
    await expect(frontmatterSet(v, { path: "unterminated-fm.md", set: { status: "done" } })).rejects.toThrow(
      /never closed/i
    );
    expect(await fs.readFile(path.join(root, "unterminated-fm.md"), "utf8")).toBe(unterminated);

    // POSITIVE control — a CLOSED comment-only block must NOT be over-refused: the guard keys
    // on the MISSING closing delimiter, never on "the block has no mapping". The edit lands
    // and the BODY survives.
    const closedComments = "---\n# only a comment\n---\nBody.\n";
    await fs.writeFile(path.join(root, "closed-comments.md"), closedComments);
    await frontmatterSet(v, { path: "closed-comments.md", set: { status: "done" } });
    const closedAfter = await fs.readFile(path.join(root, "closed-comments.md"), "utf8");
    expect(closedAfter).toContain("status: done");
    expect(closedAfter).toContain("Body.");
    // L4-07 — the canonical dump used to drop every comment; the rebuild keeps
    // this one (it belongs to no key, so it stays above every key).
    expect(closedAfter).toContain("# only a comment");
    const closedLines = frontmatterBlockLines(closedAfter);
    expect(closedLines.indexOf("# only a comment")).toBeLessThan(blockLineIndex(closedLines, "status:"));

    // G-01 (cycle 4): a target that is not valid UTF-8 can never re-encode to
    // the bytes this tool read, so the refusal must name THAT cause. Before the
    // distinction it was reported as "changed on disk", whose re-run advice
    // could never succeed.
    const invalidUtf8 = Buffer.from([0x23, 0x20, 0x62, 0x69, 0x6e, 0xff, 0xfe, 0x0a]);
    await fs.writeFile(path.join(root, "binary.md"), invalidUtf8);
    await expect(frontmatterSet(v, { path: "binary.md", set: { status: "done" } })).rejects.toThrow(
      /it is not valid UTF-8/
    );
    const binaryAfter = await fs.readFile(path.join(root, "binary.md"));
    expect(binaryAfter.equals(invalidUtf8)).toBe(true);

    // L4-07 — author comments must survive a frontmatter_set edit. The
    // canonical dump re-emits the whole block and dropped every comment; the
    // rebuild keeps the same data and re-attaches each REAL comment next to the
    // key it belongs to. (Pre-fix, both comment assertions below fail.)
    const commented = "---\n# keep me\nstatus: draft # inline note\ntags: [project]\n---\nBody.\n";
    await fs.writeFile(path.join(root, "commented.md"), commented);
    const commentedResult = await frontmatterSet(v, { path: "commented.md", set: { status: "done" } });
    expect(commentedResult.changed_keys).toEqual(["~status"]);
    const commentedAfter = await fs.readFile(path.join(root, "commented.md"), "utf8");
    expect(commentedAfter).toContain("# keep me");
    expect(commentedAfter).toContain("# inline note");
    expect(commentedAfter).toContain("status: done");
    expect(commentedAfter).toContain("Body.");

    // A `#` inside a block scalar is CONTENT, not a comment: it must stay part
    // of the value and must never be re-emitted as a comment the author never
    // wrote.
    const scalarHash = "---\n# real comment\nnote: |\n  # not a comment\nstatus: draft\n---\nBody.\n";
    await fs.writeFile(path.join(root, "scalar-hash.md"), scalarHash);
    const scalarResult = await frontmatterSet(v, { path: "scalar-hash.md", set: { status: "done" } });
    expect(scalarResult.after.note).toBe("# not a comment\n");
    const scalarAfter = await fs.readFile(path.join(root, "scalar-hash.md"), "utf8");
    expect(scalarAfter).toContain("# real comment");
    expect(scalarAfter).not.toMatch(/^# not a comment$/mu);

    // M-05 — a `#` inside a PROVABLY quoted scalar is CONTENT: the block parses as written and the
    // parser ignores a comment, so removing the tail from that `#` can only stop the block parsing
    // because the `#` never started a comment. The edit lands and keeps the value and the comment;
    // the nested-element refusals above stay the negative control for a comment that really sits
    // inside a collection.
    const quotedHash = "---\n# keep\ntitle: 'Issue # 5'\n---\nBody.\n";
    await fs.writeFile(path.join(root, "quoted-hash.md"), quotedHash);
    const quotedHashResult = await frontmatterSet(v, { path: "quoted-hash.md", set: { status: "done" } });
    expect(quotedHashResult.changed_keys).toEqual(["+status"]);
    const quotedHashReread = await frontmatterGet(v, { path: "quoted-hash.md" });
    expect(quotedHashReread.frontmatter).toEqual({ title: "Issue # 5", status: "done" });
    const quotedHashLines = frontmatterBlockLines(await fs.readFile(path.join(root, "quoted-hash.md"), "utf8"));
    expect(fullLineCommentTexts(quotedHashLines)).toEqual(["# keep"]);
    // A repeated ordinary edit keeps the value and the comment.
    const quotedHashSecond = await frontmatterSet(v, { path: "quoted-hash.md", set: { status: "archived" } });
    expect(quotedHashSecond.changed_keys).toEqual(["~status"]);
    const quotedHashSecondReread = await frontmatterGet(v, { path: "quoted-hash.md" });
    expect(quotedHashSecondReread.frontmatter).toEqual({ title: "Issue # 5", status: "archived" });

    // A1 — a key line whose RAW spelling differs from the parsed key (YAML separation before
    // the colon, node properties on the key) found no region in the canonical dump, so its
    // comment silently moved to the block footer. The key this edit does not change keeps its own
    // line, so the comment stays in the key's own region with the spelling the author wrote.
    // Every case below reports independently, so one failure cannot hide the behaviour of the rest.
    const failures: string[] = [];
    const keepsTitleRegion = async (name: string, note: string, leading: boolean): Promise<void> => {
      await runCase(failures, name, async () => {
        await fs.writeFile(path.join(root, name), note);
        const result = await frontmatterSet(v, { path: name, set: { status: "done" } });
        expect(result.after.title).toBe("draft");
        const lines = frontmatterBlockLines(await fs.readFile(path.join(root, name), "utf8"));
        // A1-01 — the key this edit does not change keeps the line the author wrote, so the title line is
        // found by its own spelling (`title :`, `!!str title`, `&anchor title`, `"title"`) and not by the
        // canonical `title:` the dump used to emit.
        const titleIndex = lines.findIndex((line) => /^(?:!!str\s+|&anchor\s+)?"?title"?\s*:/.test(line));
        expect(titleIndex).toBeGreaterThanOrEqual(0);
        const ownLine = lines.findIndex((line) => line.trim() === "# keep");
        if (leading) {
          expect(ownLine).toBeGreaterThanOrEqual(0);
          expect(ownLine).toBeLessThan(titleIndex);
        } else {
          // FM-02 — a comment that sat on its key's own line keeps that FORM: as a line of its own
          // the next read would attach it to the FOLLOWING key.
          expect(lines[titleIndex]?.trimEnd().endsWith("# keep")).toBe(true);
          expect(ownLine).toBe(-1);
        }
        expect(titleIndex).toBeLessThan(blockLineIndex(lines, "tags:"));
      });
    };
    const keySeparation = "---\ntitle : draft # keep\ntags: [a]\nstatus: draft\n---\nBody.\n";
    await keepsTitleRegion("key-separation.md", keySeparation, false);
    const keyTag = "---\n!!str title: draft # keep\ntags: [a]\nstatus: draft\n---\nBody.\n";
    await keepsTitleRegion("key-tag.md", keyTag, false);
    const keyAnchor = "---\n&anchor title: draft # keep\ntags: [a]\nstatus: draft\n---\nBody.\n";
    await keepsTitleRegion("key-anchor.md", keyAnchor, false);
    const keyLeading = "---\n# keep\ntitle : draft\ntags: [a]\nstatus: draft\n---\nBody.\n";
    await keepsTitleRegion("key-leading.md", keyLeading, true);
    // POSITIVE control — an ordinary quoted key still resolves, so the edit lands.
    const keyQuoted = '---\n"title": draft # keep\ntags: [a]\nstatus: draft\n---\nBody.\n';
    await keepsTitleRegion("key-quoted.md", keyQuoted, false);
    // A key spelling the canonical form does not decode (`"\x74itle"`, which the loader reads as `title`)
    // is a key this edit does not change, so its own line — the comment on it included — survives byte
    // for byte instead of being refused for a re-attachment that no longer happens.
    const keyEscape = '---\n"\\x74itle": draft # keep\ntags: [a]\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "key-escape.md", async () => {
      await fs.writeFile(path.join(root, "key-escape.md"), keyEscape);
      const landed = await frontmatterSet(v, { path: "key-escape.md", set: { status: "done" } });
      expect(landed.changed_keys).toEqual(["~status"]);
      expect(await fs.readFile(path.join(root, "key-escape.md"), "utf8")).toBe(
        keyEscape.replace("status: draft", "status: done")
      );
      const reread = await frontmatterGet(v, { path: "key-escape.md" });
      expect(reread.frontmatter).toEqual({ title: "draft", tags: ["a"], status: "done" });
    });

    // FM-01 (re-audit of #700) — a key whose NAME carries a colon (`"z:code"`) is one of the block's
    // own top-level keys, but the key-line recognizer cannot resolve that spelling, so the comment on
    // the neighbouring key was emitted after it. The rewrite refuses before writing anything.
    const fm01ColonKey = '---\ntitle: "only [" # не публиковать\n"z:code": A\n---\nBody.\n';
    await runCase(failures, "fm01-colon-key.md", async () => {
      await fs.writeFile(path.join(root, "fm01-colon-key.md"), fm01ColonKey);
      await expect(frontmatterSet(v, { path: "fm01-colon-key.md", set: { "z:code": "B" } })).rejects.toThrow(
        /Refusing to rewrite frontmatter[\s\S]*spelling that cannot be recognized/u
      );
      expect(await fs.readFile(path.join(root, "fm01-colon-key.md"), "utf8")).toBe(fm01ColonKey);
    });

    // FM-01 (the other half) — a key the edit ADDS whose name carries a colon gets no region of its
    // own in the canonical dump, so the block's comments could not be placed around it: the rewrite
    // refuses before writing anything. This control did not exist on the pre-fix tree.
    const fm01AddedColonKey = "---\n# заголовок\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "fm01-added-colon-key.md", async () => {
      await fs.writeFile(path.join(root, "fm01-added-colon-key.md"), fm01AddedColonKey);
      await expect(frontmatterSet(v, { path: "fm01-added-colon-key.md", set: { "z:code": "B" } })).rejects.toThrow(
        /Refusing to rewrite frontmatter[\s\S]*no region for every requested key/u
      );
      expect(await fs.readFile(path.join(root, "fm01-added-colon-key.md"), "utf8")).toBe(fm01AddedColonKey);
    });

    // FM-01 (D-73, fourth pass) — the FM-01 refusal protects comment PLACEMENT, so a block whose only
    // `#` is scalar content has nothing to place around an unresolvable key line: the edit must land
    // through the canonical serializer instead of refusing.
    const fm01ColonNoComment = '---\n"z:code": C\nnote: |\n  # data\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "fm01-colon-no-comment.md", async () => {
      await fs.writeFile(path.join(root, "fm01-colon-no-comment.md"), fm01ColonNoComment);
      const colonLanded = await frontmatterSet(v, { path: "fm01-colon-no-comment.md", set: { status: "done" } });
      expect(colonLanded.changed_keys).toEqual(["~status"]);
      const colonReread = await frontmatterGet(v, { path: "fm01-colon-no-comment.md" });
      expect(colonReread.frontmatter).toEqual({ "z:code": "C", note: "# data\n", status: "done" });
      const colonAfter = await fs.readFile(path.join(root, "fm01-colon-no-comment.md"), "utf8");
      expect(colonAfter.endsWith("Body.\n")).toBe(true);
    });

    // FM-04 (re-audit of #700) — an alias whose anchor is defined ABOVE is a complete value in the
    // block's own context, so the inline comment belongs to the top-level key and the edit lands.
    const fm04Alias = "---\noriginal: &name Анна\ncontact: *name # основной контакт\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "fm04-alias.md", async () => {
      await fs.writeFile(path.join(root, "fm04-alias.md"), fm04Alias);
      const aliasResult = await frontmatterSet(v, { path: "fm04-alias.md", set: { status: "done" } });
      expect(aliasResult.changed_keys).toEqual(["~status"]);
      const aliasReread = await frontmatterGet(v, { path: "fm04-alias.md" });
      expect(aliasReread.frontmatter).toEqual({ original: "Анна", contact: "Анна", status: "done" });
      const aliasAfter = await fs.readFile(path.join(root, "fm04-alias.md"), "utf8");
      expect(aliasAfter.endsWith("Body.\n")).toBe(true);
      const aliasLines = frontmatterBlockLines(aliasAfter);
      const contactIndex = blockLineIndex(aliasLines, "contact:");
      expect(aliasLines.findIndex((line) => line.includes("# основной контакт"))).toBe(contactIndex);
      expect(aliasLines[contactIndex]?.trimEnd().endsWith("# основной контакт")).toBe(true);
    });

    // FM-04 (D-73) — a key spelling whose escape the canonical form does not decode (`"\x74itle"`,
    // which the loader reads as `title`) next to the LITERAL spelling of the same characters
    // (`'\x74itle'`): deleting the literal key removes the anchor the escaped line's alias points at,
    // so that untouched line cannot be kept and the rewrite refuses before writing anything.
    const fm04EscapeCollision =
      "---\n'\\x74itle': &name Анна\n\"\\x74itle\": *name # keep\nstatus: draft\n---\nBody.\n";
    const fm04EscapeSet = { "\\x74itle": null, status: "done" };
    await runCase(failures, "fm04-escape-collision.md", async () => {
      await fs.writeFile(path.join(root, "fm04-escape-collision.md"), fm04EscapeCollision);
      const edit = frontmatterSet(v, { path: "fm04-escape-collision.md", set: fm04EscapeSet });
      // The escaped line keeps an alias whose anchor sat on the line this edit deletes, so the rebuilt
      // block is not valid YAML and the edit refuses before any write.
      await expect(edit).rejects.toThrow(/Refusing to rewrite frontmatter/u);
      expect(await fs.readFile(path.join(root, "fm04-escape-collision.md"), "utf8")).toBe(fm04EscapeCollision);
    });

    // FM-04 (D-73, second pass) — the spelling check protects comment attachment, so a block whose
    // only `#` is scalar content has nothing to re-attach: the edit must still land through the
    // canonical serializer instead of refusing.
    const fm04EscapeNoComment = "---\n'\\x74itle': A\n\"\\x74itle\": B\nnote: |\n  # data\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "fm04-escape-no-comment.md", async () => {
      await fs.writeFile(path.join(root, "fm04-escape-no-comment.md"), fm04EscapeNoComment);
      const landed = await frontmatterSet(v, { path: "fm04-escape-no-comment.md", set: { status: "done" } });
      expect(landed.changed_keys).toEqual(["~status"]);
      const reread = await frontmatterGet(v, { path: "fm04-escape-no-comment.md" });
      expect(reread.frontmatter).toEqual({ "\\x74itle": "A", title: "B", note: "# data\n", status: "done" });
      const noCommentAfter = await fs.readFile(path.join(root, "fm04-escape-no-comment.md"), "utf8");
      expect(noCommentAfter.endsWith("Body.\n")).toBe(true);
    });

    // FM-04 (D-73, third pass) — the spelling check protects comment ATTACHMENT, so a comment that
    // belongs to ANOTHER key must not refuse the edit: the escaped line carries no comment of its own
    // and no comment trails it. The edit lands and the comment stays on `status`'s own line.
    const fm04EscapeForeign = "---\n'\\x74itle': A\n\"\\x74itle\": B\nstatus: draft # keep\n---\nBody.\n";
    await runCase(failures, "fm04-escape-foreign-comment.md", async () => {
      await fs.writeFile(path.join(root, "fm04-escape-foreign-comment.md"), fm04EscapeForeign);
      const foreign = await frontmatterSet(v, { path: "fm04-escape-foreign-comment.md", set: { status: "done" } });
      expect(foreign.changed_keys).toEqual(["~status"]);
      const foreignReread = await frontmatterGet(v, { path: "fm04-escape-foreign-comment.md" });
      expect(foreignReread.frontmatter).toEqual({ "\\x74itle": "A", title: "B", status: "done" });
      const foreignAfter = await fs.readFile(path.join(root, "fm04-escape-foreign-comment.md"), "utf8");
      const foreignLines = frontmatterBlockLines(foreignAfter);
      const foreignStatus = blockLineIndex(foreignLines, "status:");
      expect(foreignLines[foreignStatus]?.trimEnd().endsWith("# keep")).toBe(true);
      expect(foreignLines.findIndex((line) => line.trim() === "# keep")).toBe(-1);
    });

    // L4-11 — a non-breaking space is CONTENT, not YAML separation. Trimming it while the
    // comment variant was built made a real comment look like content, so the canonical dump
    // dropped it: the data must survive and the comment must stay in the key's own region.
    const nbspTrailing = "---\ntitle: draft\u00A0 # keep\ntags: [a]\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "nbsp-trailing.md", async () => {
      await fs.writeFile(path.join(root, "nbsp-trailing.md"), nbspTrailing);
      const trailingResult = await frontmatterSet(v, { path: "nbsp-trailing.md", set: { status: "done" } });
      expect(trailingResult.after.title).toBe(trailingResult.before.title);
      const tailReread = await frontmatterSet(v, { path: "nbsp-trailing.md", set: { status: "done" }, dry_run: true });
      expect(tailReread.before.title).toBe(trailingResult.before.title);
      const trailingLines = frontmatterBlockLines(await fs.readFile(path.join(root, "nbsp-trailing.md"), "utf8"));
      const trailingTitle = blockLineIndex(trailingLines, "title:");
      // FM-02 — the comment sat on `title`'s own line, so it stays on that line.
      expect(trailingLines[trailingTitle]?.trimEnd().endsWith("# keep")).toBe(true);
      expect(trailingLines.findIndex((line) => line.trim() === "# keep")).toBe(-1);
      expect(trailingTitle).toBeLessThan(blockLineIndex(trailingLines, "tags:"));
    });

    // L4-11 shape A — a `#` that directly follows a non-breaking space is the loader's call
    // (content on one version, a comment on another), so the criterion is version-free: the
    // edit either refuses and leaves the note byte-identical, or it lands with the data
    // unchanged and the text `# keep` still attached to `title`.
    const nbspInline = "---\ntitle: draft\u00A0# keep\ntags: [a]\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "nbsp-inline.md", async () => {
      await fs.writeFile(path.join(root, "nbsp-inline.md"), nbspInline);
      let landed: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let refusal: unknown = null;
      try {
        landed = await frontmatterSet(v, { path: "nbsp-inline.md", set: { status: "done" } });
      } catch (err) {
        refusal = err;
      }
      if (landed !== null) {
        expect(landed.after.title).toBe(landed.before.title);
        const reread = await frontmatterSet(v, { path: "nbsp-inline.md", set: { status: "done" }, dry_run: true });
        expect(reread.before.title).toBe(landed.before.title);
        const inlineLines = frontmatterBlockLines(await fs.readFile(path.join(root, "nbsp-inline.md"), "utf8"));
        const inlineKeep = inlineLines.findIndex((line) => line.includes("# keep"));
        expect(inlineKeep).toBeGreaterThanOrEqual(blockLineIndex(inlineLines, "title:"));
        expect(inlineKeep).toBeLessThan(blockLineIndex(inlineLines, "tags:"));
      } else {
        expect(String(refusal)).toMatch(/Refusing to rewrite frontmatter/u);
        expect(await fs.readFile(path.join(root, "nbsp-inline.md"), "utf8")).toBe(nbspInline);
      }
    });
    // M-01 — one physical `#` used to yield TWO candidates when the line was indented (the full-line
    // candidate plus the same `#` again as a whitespace-preceded occurrence), so a block scalar of 33
    // indented `#` lines exceeded the 64-classification ceiling. Each occurrence is classified once
    // now, so 33 lines land; the ceiling itself is unchanged.
    const indentedHashNote = (count: number): string => {
      const lines = Array.from({ length: count }, (_, index) => `  # line ${index}`).join("\n");
      return `---\nnote: |\n${lines}\nstatus: draft\n---\nBody.\n`;
    };
    await runCase(failures, "m01-indented-hashes-33.md", async () => {
      await fs.writeFile(path.join(root, "m01-indented-hashes-33.md"), indentedHashNote(33));
      const landed = await frontmatterSet(v, { path: "m01-indented-hashes-33.md", set: { status: "done" } });
      expect(landed.changed_keys).toEqual(["~status"]);
      const reread = await frontmatterGet(v, { path: "m01-indented-hashes-33.md" });
      expect(reread.frontmatter.status).toBe("done");
      const note = reread.frontmatter.note;
      expect(typeof note).toBe("string");
      expect(
        String(note)
          .split("\n")
          .filter((line) => line.startsWith("# line ")).length
      ).toBe(33);
    });
    // NEGATIVE control — the ceiling still refuses a block that really needs more than 64
    // classifications (DI-11 stays open): the key the edit CHANGES carries the 65 occurrences, so the
    // rebuild has to classify them; 65 occurrences refuse and nothing is written.
    await runCase(failures, "m01-indented-hashes-65.md", async () => {
      const note = indentedHashNote(65);
      await fs.writeFile(path.join(root, "m01-indented-hashes-65.md"), note);
      await expect(frontmatterSet(v, { path: "m01-indented-hashes-65.md", set: { note: "x" } })).rejects.toThrow(
        /too many comment-looking occurrences/u
      );
      expect(await fs.readFile(path.join(root, "m01-indented-hashes-65.md"), "utf8")).toBe(note);
    });

    // M-03 — a key line whose spelling carries an escape the canonical form does not decode resolves to
    // one of the block's own keys for the LOADER, and nothing is attached to that line, so the edit
    // lands: the membership refusal protects comment attachment only. The neighbouring control is
    // `key-escape.md` above, where the same spelling WITH a comment of its own lands as well, because
    // the key this edit does not change keeps its own line.
    await runCase(failures, "m03-escaped-key-content.md", async () => {
      const note = '---\n"\\x74itle": draft\nnote: |\n  # data\nstatus: draft\n---\nBody.\n';
      await fs.writeFile(path.join(root, "m03-escaped-key-content.md"), note);
      const landed = await frontmatterSet(v, { path: "m03-escaped-key-content.md", set: { status: "done" } });
      expect(landed.changed_keys).toEqual(["~status"]);
      const reread = await frontmatterGet(v, { path: "m03-escaped-key-content.md" });
      expect(reread.frontmatter).toEqual({ title: "draft", note: "# data\n", status: "done" });
    });
    expect(failures).toEqual([]);
  });

  it("L4-07: a nested comment is refused inside a key this edit changes and kept inside an untouched key", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    // Re-emitting such a comment next to the top-level key keeps its text and
    // loses which element it describes: `- Анна # не звонить` and
    // `- Борис # не звонить` would collapse into one footer note, so a key the edit CHANGES refuses
    // before any write.
    const refuse = async (name: string, note: string, key: string, value: unknown): Promise<void> => {
      await fs.writeFile(path.join(root, name), note);
      await expect(frontmatterSet(v, { path: name, set: { [key]: value } })).rejects.toThrow(
        /attached to a nested element/u
      );
      expect(await fs.readFile(path.join(root, name), "utf8")).toBe(note);
    };
    // A key the edit does NOT change keeps its own lines, so the nested comment survives in place.
    const keep = async (name: string, note: string): Promise<void> => {
      await fs.writeFile(path.join(root, name), note);
      const landed = await frontmatterSet(v, { path: name, set: { status: "done" } });
      expect(landed.changed_keys).toEqual(["~status"]);
      expect(await fs.readFile(path.join(root, name), "utf8")).toBe(note.replace("status: draft", "status: done"));
    };
    const nestedInline = "---\npeople:\n  - Анна # не звонить\n  - Борис\nstatus: draft\n---\nBody.\n";
    const nestedIndented = "---\npeople:\n  # не звонить\n  - Анна\nstatus: draft\n---\nBody.\n";
    const nestedColumn0 = "---\npeople:\n# не звонить\n  - Анна\nstatus: draft\n---\nBody.\n";
    await refuse("nested-inline.md", nestedInline, "people", ["Вера"]);
    // An indented full-line comment inside a nested block.
    await refuse("nested-indented.md", nestedIndented, "people", ["Вера"]);
    // A column-0 comment that still has nested content after it sits INSIDE a
    // nested block, so it belongs to a nested element too.
    await refuse("nested-column0.md", nestedColumn0, "people", ["Вера"]);
    await keep("nested-inline-untouched.md", nestedInline);
    await keep("nested-indented-untouched.md", nestedIndented);
    await keep("nested-column0-untouched.md", nestedColumn0);
    // A flow mapping that continues at column 0 is not valid YAML for js-yaml 5.4.3, so the edit
    // refuses before the block is read line by line; the criterion is version-free — the operation
    // refuses and the note stays byte-identical, whatever the reason (on a loader that accepts such a
    // block the continuation line's key is not one of the block's keys, so that line cannot be read
    // as a key line of its own).
    const flowContinuation = "---\nmeta: {a: 1,\nb: 2} # не звонить\nstatus: draft\n---\nBody.\n";
    await fs.writeFile(path.join(root, "flow-continuation.md"), flowContinuation);
    await expect(frontmatterSet(v, { path: "flow-continuation.md", set: { status: "done" } })).rejects.toThrow(
      /refusing to edit|Refusing to rewrite frontmatter/u
    );
    expect(await fs.readFile(path.join(root, "flow-continuation.md"), "utf8")).toBe(flowContinuation);

    // POSITIVE control — top-level comments (leading, trailing on a key line,
    // footer) are unchanged: the edit lands and every comment survives.
    const topLevel = "---\n# keep me\nstatus: draft # inline note\ntags: [project]\n# footer\n---\nBody.\n";
    await fs.writeFile(path.join(root, "top-level.md"), topLevel);
    const result = await frontmatterSet(v, { path: "top-level.md", set: { status: "done" } });
    expect(result.changed_keys).toEqual(["~status"]);
    const after = await fs.readFile(path.join(root, "top-level.md"), "utf8");
    expect(after).toContain("# keep me");
    expect(after).toContain("# inline note");
    expect(after).toContain("# footer");
    expect(after).toContain("status: done");
    expect(after).toContain("Body.");

    // Every case below reports independently, so one failure cannot hide the behaviour of the rest.
    const failures: string[] = [];

    // Control — an ordinary note with a leading, an inline and a footer comment: the edit lands, the
    // data on disk is what was requested, and the body is untouched.
    const normalWrite = "---\n# заголовок\nstatus: draft # черновик\ntags: [project]\n# подвал\n---\nBody.\n";
    await runCase(failures, "normal-write.md", async () => {
      await fs.writeFile(path.join(root, "normal-write.md"), normalWrite);
      const written = await frontmatterSet(v, { path: "normal-write.md", set: { status: "done" } });
      expect(written.changed_keys).toEqual(["~status"]);
      const reread = await frontmatterGet(v, { path: "normal-write.md" });
      expect(reread.frontmatter).toEqual({ status: "done", tags: ["project"] });
      const normalAfter = await fs.readFile(path.join(root, "normal-write.md"), "utf8");
      expect(normalAfter.endsWith("Body.\n")).toBe(true);
      expect(normalAfter).toContain("# заголовок");
      expect(normalAfter).toContain("# черновик");
      expect(normalAfter).toContain("# подвал");
    });

    // FM-02 (re-audit of #700) — the rebuild used to turn an inline comment into a full-line one,
    // which the next read attached to the FOLLOWING key; deleting that key then moved the comment to
    // the block footer. Two real writes must leave it on its own key's line.
    const fm02Rebind = "---\nprimary: Анна # не звонить\nbackup: Борис\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "fm02-rebind.md", async () => {
      await fs.writeFile(path.join(root, "fm02-rebind.md"), fm02Rebind);
      const first = await frontmatterSet(v, { path: "fm02-rebind.md", set: { status: "done" } });
      expect(first.changed_keys).toEqual(["~status"]);
      const second = await frontmatterSet(v, { path: "fm02-rebind.md", set: { backup: null } });
      expect(second.changed_keys).toEqual(["-backup"]);
      const reread = await frontmatterGet(v, { path: "fm02-rebind.md" });
      expect(reread.frontmatter).toEqual({ primary: "Анна", status: "done" });
      const rebindAfter = await fs.readFile(path.join(root, "fm02-rebind.md"), "utf8");
      expect(rebindAfter.endsWith("Body.\n")).toBe(true);
      const rebindLines = frontmatterBlockLines(rebindAfter);
      const primaryIndex = blockLineIndex(rebindLines, "primary:");
      expect(rebindLines.findIndex((line) => line.includes("# не звонить"))).toBe(primaryIndex);
      expect(primaryIndex).toBeLessThan(blockLineIndex(rebindLines, "status:"));
      expect(rebindLines.some((line) => line.trim() === "# не звонить")).toBe(false);
    });

    // FM-03 (re-audit of #700) — the classifier removed a full-line comment, which turned it into an
    // empty line; a `|+` block scalar absorbs that line as trailing content, so a REAL comment looked
    // like content and the canonical dump dropped it.
    const fm03Keep = "---\ndescription: |+\n  Текст\n# сохранить пояснение\n\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "fm03-keep-scalar.md", async () => {
      await fs.writeFile(path.join(root, "fm03-keep-scalar.md"), fm03Keep);
      const keep = await frontmatterSet(v, { path: "fm03-keep-scalar.md", set: { status: "done" } });
      expect(keep.changed_keys).toEqual(["~status"]);
      const reread = await frontmatterGet(v, { path: "fm03-keep-scalar.md" });
      expect(reread.frontmatter).toEqual({ description: "Текст\n", status: "done" });
      const keepAfter = await fs.readFile(path.join(root, "fm03-keep-scalar.md"), "utf8");
      expect(keepAfter.endsWith("Body.\n")).toBe(true);
      const keepLines = frontmatterBlockLines(keepAfter);
      const keepIndex = keepLines.findIndex((line) => line.includes("# сохранить пояснение"));
      expect(keepIndex).toBeGreaterThan(blockLineIndex(keepLines, "description:"));
      expect(keepIndex).toBeLessThan(blockLineIndex(keepLines, "status:"));
      expect(keepLines[keepIndex]?.trim()).toBe("# сохранить пояснение");
    });

    // FM-03 (D-73) — a block-scalar line that is exactly `#` is CONTENT. The classification variant
    // must differ from the line it replaces, or the identical variant proves nothing and the edit is
    // refused as a nested comment. The value and the real comment above it must both survive.
    const fm03BareHash = "---\n# real comment\nnote: |\n  #\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "fm03-bare-hash-scalar.md", async () => {
      await fs.writeFile(path.join(root, "fm03-bare-hash-scalar.md"), fm03BareHash);
      const bare = await frontmatterSet(v, { path: "fm03-bare-hash-scalar.md", set: { status: "done" } });
      expect(bare.changed_keys).toEqual(["~status"]);
      const reread = await frontmatterGet(v, { path: "fm03-bare-hash-scalar.md" });
      expect(reread.frontmatter).toEqual({ note: "#\n", status: "done" });
      const bareAfter = await fs.readFile(path.join(root, "fm03-bare-hash-scalar.md"), "utf8");
      expect(bareAfter.endsWith("Body.\n")).toBe(true);
      const bareLines = frontmatterBlockLines(bareAfter);
      expect(bareLines.some((line) => line.trim() === "# real comment")).toBe(true);
      // The scalar's `#` stays indented scalar content — it is never re-emitted as a column-0 comment.
      expect(bareLines).toContain("  #");
      expect(bareLines.some((line) => line === "#")).toBe(false);
    });

    // DI-02 — a real comment that follows a SECOND `#` on the same line must never disappear. The
    // pre-fix scan kept the first whitespace-preceded `#` of a line, so the real comment was never
    // classified and the canonical dump dropped it without any refusal.
    const secondHash = '---\nsizes: ["Box #7", # сохранить указание\n  12"]\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "second-hash-comment.md", async () => {
      await fs.writeFile(path.join(root, "second-hash-comment.md"), secondHash);
      let landed: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let refusal: unknown = null;
      try {
        landed = await frontmatterSet(v, { path: "second-hash-comment.md", set: { status: "done" } });
      } catch (err) {
        refusal = err;
      }
      const after = await fs.readFile(path.join(root, "second-hash-comment.md"), "utf8");
      if (landed !== null) {
        expect(after).toContain("# сохранить указание");
      } else {
        expect(String(refusal)).toMatch(/Refusing to rewrite frontmatter|frontmatter_set: refusing/u);
        expect(after).toBe(secondHash);
      }
    });

    // POSITIVE control — a single real comment on a key line still lands and stays on that line.
    const singleHash = "---\nsizes: [Box, 12] # сохранить указание\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "single-hash-comment.md", async () => {
      await fs.writeFile(path.join(root, "single-hash-comment.md"), singleHash);
      const singleResult = await frontmatterSet(v, { path: "single-hash-comment.md", set: { status: "done" } });
      expect(singleResult.changed_keys).toEqual(["~status"]);
      const singleLines = frontmatterBlockLines(await fs.readFile(path.join(root, "single-hash-comment.md"), "utf8"));
      const sizesIndex = blockLineIndex(singleLines, "sizes:");
      expect(singleLines[sizesIndex]?.trimEnd().endsWith("# сохранить указание")).toBe(true);
    });

    // POSITIVE control — a `#` inside a real comment's own text stays part of that comment.
    const commentWithHash = "---\nstatus: draft # note # 5\ntags: [a]\n---\nBody.\n";
    await runCase(failures, "comment-with-hash.md", async () => {
      await fs.writeFile(path.join(root, "comment-with-hash.md"), commentWithHash);
      const hashResult = await frontmatterSet(v, { path: "comment-with-hash.md", set: { status: "done" } });
      expect(hashResult.changed_keys).toEqual(["~status"]);
      const hashAfter = await fs.readFile(path.join(root, "comment-with-hash.md"), "utf8");
      expect(hashAfter).toContain("# note # 5");
      expect(hashAfter).not.toMatch(/^# 5$/mu);
    });

    // A-01 (GLM) — key → blank line → comment → key. The comment documents `b`, and the canonical
    // dump drops the blank line, so the previous read attached it to `a` while the rebuild's own
    // read attached it to `b`: an ordinary edit refused although nothing was ambiguous. The edit must
    // land, the comment must lead `b` across a repeated write, and deleting the OTHER key must not
    // move it.
    const driftNote = "---\na: 1\n\n# c\nb: 2\n---\nBody.\n";
    await runCase(failures, "attachment-drift.md", async () => {
      await fs.writeFile(path.join(root, "attachment-drift.md"), driftNote);
      const driftFirst = await frontmatterSet(v, { path: "attachment-drift.md", set: { a: 2 } });
      expect(driftFirst.changed_keys).toEqual(["~a"]);
      const driftSecond = await frontmatterSet(v, { path: "attachment-drift.md", set: { a: null } });
      expect(driftSecond.changed_keys).toEqual(["-a"]);
      const driftAfter = await fs.readFile(path.join(root, "attachment-drift.md"), "utf8");
      const driftReread = await frontmatterGet(v, { path: "attachment-drift.md" });
      expect(driftReread.frontmatter).toEqual({ b: 2 });
      expect(driftAfter.endsWith("Body.\n")).toBe(true);
      const driftLines = frontmatterBlockLines(driftAfter);
      expect(fullLineCommentTexts(driftLines)).toEqual(["# c"]);
      // A comment that is GONE answers -1, which a `<` comparison accepts: the multiset above proves it exists.
      expect(driftLines.indexOf("# c")).toBeLessThan(blockLineIndex(driftLines, "b:"));
    });

    // DI-03 (the second mechanism, the FM-01 residue) — a key the recognizer cannot resolve whose
    // VALUE is an alias (`"z:code": *name`): `declaresBlockKey` cannot parse that line on its own, so
    // the line became a continuation of `primary` and the comment above `backup` was attached to
    // `primary` on the FIRST read. Deleting `primary` and `z:code` together then sent that comment to
    // the block footer, below `backup`, and the attachment check skipped it because its key was gone.
    // Either the edit refuses and the note stays byte-identical, or the comment stays on `backup`'s
    // leading side across a repeated ordinary write.
    const aliasNote =
      '---\nprimary: &name Анна\n"z:code": *name\n# не звонить\nbackup: Борис\nstatus: draft\n---\nBody.\n';
    const aliasSet = { primary: null, "z:code": null };
    const leadingOfBackup = (lines: readonly string[]): void => {
      const comment = lines.findIndex((line) => line.trim() === "# не звонить");
      // A comment that is GONE answers -1, which every side test below would accept: it must exist.
      expect(comment).toBeGreaterThanOrEqual(0);
      const backup = blockLineIndex(lines, "backup:");
      expect(comment).toBeLessThan(backup);
      expect(lines.slice(comment + 1, backup).every((line) => line.trim() === "")).toBe(true);
    };
    await runCase(failures, "alias-key-comment.md", async () => {
      await fs.writeFile(path.join(root, "alias-key-comment.md"), aliasNote);
      let aliasLanded: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let aliasRefusal: unknown = null;
      try {
        aliasLanded = await frontmatterSet(v, { path: "alias-key-comment.md", set: aliasSet });
      } catch (err) {
        aliasRefusal = err;
      }
      const aliasAfter = await fs.readFile(path.join(root, "alias-key-comment.md"), "utf8");
      if (aliasLanded === null) {
        expect(String(aliasRefusal)).toMatch(/Refusing to rewrite frontmatter|frontmatter_set: refusing/u);
        expect(aliasAfter).toBe(aliasNote);
        return;
      }
      expect(aliasAfter.match(/# не звонить/gu)).toHaveLength(1);
      leadingOfBackup(frontmatterBlockLines(aliasAfter));
      const aliasSecond = await frontmatterSet(v, { path: "alias-key-comment.md", set: { status: "done" } });
      expect(aliasSecond.changed_keys).toEqual(["~status"]);
      leadingOfBackup(frontmatterBlockLines(await fs.readFile(path.join(root, "alias-key-comment.md"), "utf8")));
    });

    // The same note on an ORDINARY edit — the comment must not move there either.
    await runCase(failures, "alias-key-ordinary.md", async () => {
      await fs.writeFile(path.join(root, "alias-key-ordinary.md"), aliasNote);
      let ordinaryLanded: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let ordinaryRefusal: unknown = null;
      try {
        ordinaryLanded = await frontmatterSet(v, { path: "alias-key-ordinary.md", set: { status: "done" } });
      } catch (err) {
        ordinaryRefusal = err;
      }
      const ordinaryAfter = await fs.readFile(path.join(root, "alias-key-ordinary.md"), "utf8");
      if (ordinaryLanded === null) {
        expect(String(ordinaryRefusal)).toMatch(/Refusing to rewrite frontmatter|frontmatter_set: refusing/u);
        expect(ordinaryAfter).toBe(aliasNote);
        return;
      }
      expect(ordinaryAfter.match(/# не звонить/gu)).toHaveLength(1);
      leadingOfBackup(frontmatterBlockLines(ordinaryAfter));
    });

    // POSITIVE control for that shape — the block's only `#` is scalar CONTENT (a block scalar, which
    // the classifier proves is content), so there is no comment to place around the unresolvable
    // alias key: the edit must land and keep every value.
    const aliasContent =
      '---\nprimary: &name Анна\n"z:code": *name\nnote: |\n  # data\nbackup: Борис\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "alias-key-content.md", async () => {
      await fs.writeFile(path.join(root, "alias-key-content.md"), aliasContent);
      const contentResult = await frontmatterSet(v, { path: "alias-key-content.md", set: { status: "done" } });
      expect(contentResult.changed_keys).toEqual(["~status"]);
      const contentReread = await frontmatterGet(v, { path: "alias-key-content.md" });
      expect(contentReread.frontmatter.primary).toBe("Анна");
      expect(contentReread.frontmatter["z:code"]).toBe("Анна");
      expect(contentReread.frontmatter.note).toBe("# data\n");
      expect(contentReread.frontmatter.backup).toBe("Борис");
      expect(contentReread.frontmatter.status).toBe("done");
    });

    // POSITIVE control — a comment that leads its key keeps that key across two real writes.
    const stableNote = "---\n# c\na: 1\nb: 2\n---\nBody.\n";
    await runCase(failures, "attachment-stable.md", async () => {
      await fs.writeFile(path.join(root, "attachment-stable.md"), stableNote);
      const firstWrite = await frontmatterSet(v, { path: "attachment-stable.md", set: { a: 2 } });
      expect(firstWrite.changed_keys).toEqual(["~a"]);
      const secondWrite = await frontmatterSet(v, { path: "attachment-stable.md", set: { b: 3 } });
      expect(secondWrite.changed_keys).toEqual(["~b"]);
      const stableLines = frontmatterBlockLines(await fs.readFile(path.join(root, "attachment-stable.md"), "utf8"));
      const stableComment = stableLines.findIndex((line) => line.trim() === "# c");
      // A comment that is GONE answers -1, which a `<` comparison accepts: it must exist first.
      expect(stableComment).toBeGreaterThanOrEqual(0);
      expect(stableComment).toBeLessThan(blockLineIndex(stableLines, "a:"));
    });

    // DI-02 (the continuation line of a quoted scalar) — a real comment that follows a `#` INSIDE the
    // value on the same line must never disappear. The scan stopped at the first `#` of a line whose
    // first non-space character is `#`, so this comment was never classified, the rebuild collected
    // no comment at all and the canonical dump dropped it without any refusal. The second entry of
    // this note's flow sequence is the plain scalar `12"`: the quote inside it is what closes the
    // scalar in a variant that drops the line's tail, which is why the pre-fix read landed. Either the
    // edit refuses with the nested-element reason and the note stays byte-identical, or it lands and
    // the comment survives with the data and the body unchanged.
    const continuationNote = '---\nsizes: ["Box\n  #7", # сохранить указание\n  12"]\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "continuation-comment.md", async () => {
      await fs.writeFile(path.join(root, "continuation-comment.md"), continuationNote);
      let landed: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let refusal: unknown = null;
      try {
        landed = await frontmatterSet(v, { path: "continuation-comment.md", set: { status: "done" } });
      } catch (err) {
        refusal = err;
      }
      const after = await fs.readFile(path.join(root, "continuation-comment.md"), "utf8");
      if (landed === null) {
        expect(String(refusal)).toMatch(/attached to a nested element/u);
        expect(after).toBe(continuationNote);
        return;
      }
      expect(occurrenceCount(after, "# сохранить указание")).toBe(1);
      const reread = await frontmatterGet(v, { path: "continuation-comment.md" });
      expect(reread.frontmatter).toEqual({ sizes: ["Box #7", '12"'], status: "done" });
      expect(after.endsWith("Body.\n")).toBe(true);
    });

    // The same class with SEVERAL `#` occurrences on the continuation line: every occurrence before
    // the real comment is classified as content first, so the comment is still reached and protected.
    const twoHashNote = '---\nsizes: ["Box\n  #7 # 9", # сохранить указание\n  12"]\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "continuation-two-hashes.md", async () => {
      await fs.writeFile(path.join(root, "continuation-two-hashes.md"), twoHashNote);
      let landed: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let refusal: unknown = null;
      try {
        landed = await frontmatterSet(v, { path: "continuation-two-hashes.md", set: { status: "done" } });
      } catch (err) {
        refusal = err;
      }
      const after = await fs.readFile(path.join(root, "continuation-two-hashes.md"), "utf8");
      if (landed === null) {
        expect(String(refusal)).toMatch(/attached to a nested element/u);
        expect(after).toBe(twoHashNote);
        return;
      }
      expect(occurrenceCount(after, "# сохранить указание")).toBe(1);
      const reread = await frontmatterGet(v, { path: "continuation-two-hashes.md" });
      expect(reread.frontmatter).toEqual({ sizes: ["Box #7 # 9", '12"'], status: "done" });
      expect(after.endsWith("Body.\n")).toBe(true);
    });

    // CONTROL — the same continuation line when it does NOT start with `#`: both occurrences are
    // already classified today, so the real comment is found and the nested-element refusal stands.
    const noLeadNote = '---\nsizes: ["Box\n  7 #7", # сохранить указание\n  12"]\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "continuation-no-lead.md", async () => {
      await fs.writeFile(path.join(root, "continuation-no-lead.md"), noLeadNote);
      let landed: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let refusal: unknown = null;
      try {
        landed = await frontmatterSet(v, { path: "continuation-no-lead.md", set: { status: "done" } });
      } catch (err) {
        refusal = err;
      }
      const after = await fs.readFile(path.join(root, "continuation-no-lead.md"), "utf8");
      if (landed === null) {
        expect(String(refusal)).toMatch(/attached to a nested element/u);
        expect(after).toBe(noLeadNote);
        return;
      }
      expect(occurrenceCount(after, "# сохранить указание")).toBe(1);
      const reread = await frontmatterGet(v, { path: "continuation-no-lead.md" });
      expect(reread.frontmatter).toEqual({ sizes: ["Box 7 #7", '12"'], status: "done" });
      expect(after.endsWith("Body.\n")).toBe(true);
    });

    // DI-02 (the audited form) — the flow sequence closes on the NEXT line, so no variant of the
    // continuation line parses on its own: replacing it by `#` or dropping its tail leaves the quoted
    // scalar open. The scan stopped at the first `#`, so the line was refused as "may or may not be a
    // comment" although the comment to its right is provably real, and nothing was written. Either the
    // nested-element refusal stands and the note stays byte-identical, or it lands and the comment
    // survives with the data and the body unchanged.
    const bracketNote = '---\nsizes: ["Box\n  #7", # сохранить указание\n  12]\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "continuation-bracket.md", async () => {
      await fs.writeFile(path.join(root, "continuation-bracket.md"), bracketNote);
      let landed: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let refusal: unknown = null;
      try {
        landed = await frontmatterSet(v, { path: "continuation-bracket.md", set: { status: "done" } });
      } catch (err) {
        refusal = err;
      }
      const after = await fs.readFile(path.join(root, "continuation-bracket.md"), "utf8");
      if (landed === null) {
        expect(String(refusal)).toMatch(/attached to a nested element/u);
        expect(after).toBe(bracketNote);
        return;
      }
      expect(occurrenceCount(after, "# сохранить указание")).toBe(1);
      const reread = await frontmatterGet(v, { path: "continuation-bracket.md" });
      expect(reread.frontmatter).toEqual({ sizes: ["Box #7", 12], status: "done" });
      expect(after.endsWith("Body.\n")).toBe(true);
    });

    // The same form with SEVERAL `#` occurrences before the real comment: every variant that drops one
    // of them leaves the scalar open, so none of them parses and the comment further right is the only
    // occurrence that can settle the line.
    const bracketTwoHash = '---\nsizes: ["Box\n  #7 # 9", # сохранить указание\n  12]\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "continuation-bracket-two-hashes.md", async () => {
      await fs.writeFile(path.join(root, "continuation-bracket-two-hashes.md"), bracketTwoHash);
      let landed: Awaited<ReturnType<typeof frontmatterSet>> | null = null;
      let refusal: unknown = null;
      try {
        landed = await frontmatterSet(v, { path: "continuation-bracket-two-hashes.md", set: { status: "done" } });
      } catch (err) {
        refusal = err;
      }
      const after = await fs.readFile(path.join(root, "continuation-bracket-two-hashes.md"), "utf8");
      if (landed === null) {
        expect(String(refusal)).toMatch(/attached to a nested element/u);
        expect(after).toBe(bracketTwoHash);
        return;
      }
      expect(occurrenceCount(after, "# сохранить указание")).toBe(1);
      const reread = await frontmatterGet(v, { path: "continuation-bracket-two-hashes.md" });
      expect(reread.frontmatter).toEqual({ sizes: ["Box #7 # 9", 12], status: "done" });
      expect(after.endsWith("Body.\n")).toBe(true);
    });

    // DI-03 (a block header separated by a blank line) — a comment above the FIRST key with a blank
    // line above it must keep that key. The canonical dump drops blank lines, so the previous read
    // attached it to no key and the rebuild moved it to the block footer, below the key the edit
    // changed. Nothing is ambiguous here, so the edit must land and the comment must stay above
    // `primary` across a repeated write.
    const headerBlank = "---\n\n# не звонить\nprimary: Анна\nbackup: Борис\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "header-blank.md", async () => {
      await fs.writeFile(path.join(root, "header-blank.md"), headerBlank);
      const headerFirst = await frontmatterSet(v, { path: "header-blank.md", set: { status: "done" } });
      expect(headerFirst.changed_keys).toEqual(["~status"]);
      const headerSecond = await frontmatterSet(v, { path: "header-blank.md", set: { backup: "Вера" } });
      expect(headerSecond.changed_keys).toEqual(["~backup"]);
      const headerAfter = await fs.readFile(path.join(root, "header-blank.md"), "utf8");
      const headerReread = await frontmatterGet(v, { path: "header-blank.md" });
      expect(headerReread.frontmatter).toEqual({ primary: "Анна", backup: "Вера", status: "done" });
      expect(headerAfter.endsWith("Body.\n")).toBe(true);
      const headerLines = frontmatterBlockLines(headerAfter);
      expect(fullLineCommentTexts(headerLines)).toEqual(["# не звонить"]);
      expect(headerLines.indexOf("# не звонить")).toBeLessThan(blockLineIndex(headerLines, "primary:"));
    });

    // The same shape with the blank line AFTER the comment.
    const headerBlankAfter = "---\n# Header\n\ntitle: X\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "header-blank-after.md", async () => {
      await fs.writeFile(path.join(root, "header-blank-after.md"), headerBlankAfter);
      const afterResult = await frontmatterSet(v, { path: "header-blank-after.md", set: { status: "done" } });
      expect(afterResult.changed_keys).toEqual(["~status"]);
      const blankAfterText = await fs.readFile(path.join(root, "header-blank-after.md"), "utf8");
      const blankAfterReread = await frontmatterGet(v, { path: "header-blank-after.md" });
      expect(blankAfterReread.frontmatter).toEqual({ title: "X", status: "done" });
      expect(blankAfterText.endsWith("Body.\n")).toBe(true);
      const blankAfterLines = frontmatterBlockLines(blankAfterText);
      expect(fullLineCommentTexts(blankAfterLines)).toEqual(["# Header"]);
      expect(blankAfterLines.indexOf("# Header")).toBeLessThan(blockLineIndex(blankAfterLines, "title:"));
    });

    // Blank lines on BOTH sides of the comment: it still leads the key below it.
    const blankBothSides = "---\na: 1\n\n# c\n\nb: 2\n---\nBody.\n";
    await runCase(failures, "blank-both-sides.md", async () => {
      await fs.writeFile(path.join(root, "blank-both-sides.md"), blankBothSides);
      const bothFirst = await frontmatterSet(v, { path: "blank-both-sides.md", set: { a: 2 } });
      expect(bothFirst.changed_keys).toEqual(["~a"]);
      const bothSecond = await frontmatterSet(v, { path: "blank-both-sides.md", set: { b: 3 } });
      expect(bothSecond.changed_keys).toEqual(["~b"]);
      const bothAfter = await fs.readFile(path.join(root, "blank-both-sides.md"), "utf8");
      const bothReread = await frontmatterGet(v, { path: "blank-both-sides.md" });
      expect(bothReread.frontmatter).toEqual({ a: 2, b: 3 });
      expect(bothAfter.endsWith("Body.\n")).toBe(true);
      const bothLines = frontmatterBlockLines(bothAfter);
      expect(fullLineCommentTexts(bothLines)).toEqual(["# c"]);
      expect(bothLines.indexOf("# c")).toBeGreaterThan(blockLineIndex(bothLines, "a:"));
      expect(bothLines.indexOf("# c")).toBeLessThan(blockLineIndex(bothLines, "b:"));
    });

    // Neighbouring keys and a REPEATED ordinary edit: the comment keeps the key it documents, and the
    // key above it keeps its own value.
    const neighbourNote = "---\nstatus: draft\n\n# не звонить\nprimary: Анна\nbackup: Борис\n---\nBody.\n";
    await runCase(failures, "neighbour-keys.md", async () => {
      await fs.writeFile(path.join(root, "neighbour-keys.md"), neighbourNote);
      const neighbourFirst = await frontmatterSet(v, { path: "neighbour-keys.md", set: { status: "done" } });
      expect(neighbourFirst.changed_keys).toEqual(["~status"]);
      const neighbourSecond = await frontmatterSet(v, { path: "neighbour-keys.md", set: { status: "archived" } });
      expect(neighbourSecond.changed_keys).toEqual(["~status"]);
      const neighbourAfter = await fs.readFile(path.join(root, "neighbour-keys.md"), "utf8");
      const neighbourReread = await frontmatterGet(v, { path: "neighbour-keys.md" });
      expect(neighbourReread.frontmatter).toEqual({ status: "archived", primary: "Анна", backup: "Борис" });
      expect(neighbourAfter.endsWith("Body.\n")).toBe(true);
      const neighbourLines = frontmatterBlockLines(neighbourAfter);
      expect(fullLineCommentTexts(neighbourLines)).toEqual(["# не звонить"]);
      expect(neighbourLines.indexOf("# не звонить")).toBeLessThan(blockLineIndex(neighbourLines, "primary:"));
    });

    // DI-09 — a block that carries a comment and no key keeps that comment at the TOP when a key is
    // added, and a second ordinary add must not refuse.
    const memoOnly = "---\n# memo\n---\nBody.\n";
    await runCase(failures, "memo-only.md", async () => {
      await fs.writeFile(path.join(root, "memo-only.md"), memoOnly);
      const memoFirst = await frontmatterSet(v, { path: "memo-only.md", set: { a: 1 } });
      expect(memoFirst.changed_keys).toEqual(["+a"]);
      const memoSecond = await frontmatterSet(v, { path: "memo-only.md", set: { b: 2 } });
      expect(memoSecond.changed_keys).toEqual(["+b"]);
      const memoAfter = await fs.readFile(path.join(root, "memo-only.md"), "utf8");
      const memoReread = await frontmatterGet(v, { path: "memo-only.md" });
      expect(memoReread.frontmatter).toEqual({ a: 1, b: 2 });
      expect(memoAfter.endsWith("Body.\n")).toBe(true);
      const memoLines = frontmatterBlockLines(memoAfter);
      expect(fullLineCommentTexts(memoLines)).toEqual(["# memo"]);
      expect(memoLines.indexOf("# memo")).toBeLessThan(blockLineIndex(memoLines, "a:"));
    });

    // CONTROL — a comment that follows CONTENT keeps its key's trailing side even when a blank line
    // separates it from the next key: the items above it are content, the blank line is not.
    const trailingAfterContent = "---\npeople:\n  - Анна\n  - Борис\n\n# список\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "trailing-after-content.md", async () => {
      await fs.writeFile(path.join(root, "trailing-after-content.md"), trailingAfterContent);
      const trailingResult = await frontmatterSet(v, { path: "trailing-after-content.md", set: { status: "done" } });
      expect(trailingResult.changed_keys).toEqual(["~status"]);
      const trailingText = await fs.readFile(path.join(root, "trailing-after-content.md"), "utf8");
      const trailingReread = await frontmatterGet(v, { path: "trailing-after-content.md" });
      expect(trailingReread.frontmatter).toEqual({ people: ["Анна", "Борис"], status: "done" });
      expect(trailingText.endsWith("Body.\n")).toBe(true);
      const trailingLines = frontmatterBlockLines(trailingText);
      expect(fullLineCommentTexts(trailingLines)).toEqual(["# список"]);
      expect(trailingLines.indexOf("# список")).toBeGreaterThan(blockLineIndex(trailingLines, "people:"));
      expect(trailingLines.indexOf("# список")).toBeLessThan(blockLineIndex(trailingLines, "status:"));
    });

    // Neighbour — SEVERAL comments above one key with blank lines between them keep their order and
    // still lead that key.
    const twoComments = "---\na: 1\n\n# c1\n\n# c2\nb: 2\n---\nBody.\n";
    await runCase(failures, "two-comments.md", async () => {
      await fs.writeFile(path.join(root, "two-comments.md"), twoComments);
      const twoResult = await frontmatterSet(v, { path: "two-comments.md", set: { a: 2 } });
      expect(twoResult.changed_keys).toEqual(["~a"]);
      const twoAfter = await fs.readFile(path.join(root, "two-comments.md"), "utf8");
      const twoReread = await frontmatterGet(v, { path: "two-comments.md" });
      expect(twoReread.frontmatter).toEqual({ a: 2, b: 2 });
      expect(twoAfter.endsWith("Body.\n")).toBe(true);
      const twoLines = frontmatterBlockLines(twoAfter);
      expect(fullLineCommentTexts(twoLines)).toEqual(["# c1", "# c2"]);
      expect(twoLines.indexOf("# c1")).toBeGreaterThan(blockLineIndex(twoLines, "a:"));
      expect(twoLines.indexOf("# c2")).toBeLessThan(blockLineIndex(twoLines, "b:"));
    });

    // Neighbour — the key a comment leads is DELETED: the comment is not lost, it moves to the block
    // footer (the documented place for a comment whose key is gone) and the edit lands.
    const deletedLead = "---\na: 1\n\n# c\nb: 2\n---\nBody.\n";
    await runCase(failures, "deleted-lead.md", async () => {
      await fs.writeFile(path.join(root, "deleted-lead.md"), deletedLead);
      const deleted = await frontmatterSet(v, { path: "deleted-lead.md", set: { b: null } });
      expect(deleted.changed_keys).toEqual(["-b"]);
      const deletedAfter = await fs.readFile(path.join(root, "deleted-lead.md"), "utf8");
      const deletedReread = await frontmatterGet(v, { path: "deleted-lead.md" });
      expect(deletedReread.frontmatter).toEqual({ a: 1 });
      expect(deletedAfter.endsWith("Body.\n")).toBe(true);
      const deletedLines = frontmatterBlockLines(deletedAfter);
      expect(fullLineCommentTexts(deletedLines)).toEqual(["# c"]);
      expect(deletedLines.indexOf("# c")).toBeGreaterThan(blockLineIndex(deletedLines, "a:"));
    });

    // Neighbour (owner's decision of 21.12.2026) — the key a comment leads is the FIRST key of the
    // block and it is deleted. An orphaned comment goes to the block footer, exactly as in
    // `deleted-lead.md`: the edit lands, the comment is not lost, and a repeated ordinary edit keeps
    // it there. The next read attaches it to the last surviving property — a block that carries keys
    // has no position that leaves a comment unattached, so no placement can keep the link to a
    // property that no longer exists.
    const deletedHeader = "---\n# не звонить\nprimary: Анна\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "deleted-header.md", async () => {
      await fs.writeFile(path.join(root, "deleted-header.md"), deletedHeader);
      const headerDeleted = await frontmatterSet(v, { path: "deleted-header.md", set: { primary: null } });
      expect(headerDeleted.changed_keys).toEqual(["-primary"]);
      const headerDeletedAfter = await fs.readFile(path.join(root, "deleted-header.md"), "utf8");
      const headerDeletedReread = await frontmatterGet(v, { path: "deleted-header.md" });
      expect(headerDeletedReread.frontmatter).toEqual({ status: "draft" });
      expect(headerDeletedAfter.endsWith("Body.\n")).toBe(true);
      const headerDeletedLines = frontmatterBlockLines(headerDeletedAfter);
      expect(fullLineCommentTexts(headerDeletedLines)).toEqual(["# не звонить"]);
      const headerDeletedAt = headerDeletedLines.indexOf("# не звонить");
      expect(headerDeletedAt).toBeGreaterThan(blockLineIndex(headerDeletedLines, "status:"));
      const headerSecond = await frontmatterSet(v, { path: "deleted-header.md", set: { status: "done" } });
      expect(headerSecond.changed_keys).toEqual(["~status"]);
      const headerSecondAfter = await fs.readFile(path.join(root, "deleted-header.md"), "utf8");
      expect(headerSecondAfter.endsWith("Body.\n")).toBe(true);
      const headerSecondLines = frontmatterBlockLines(headerSecondAfter);
      expect(fullLineCommentTexts(headerSecondLines)).toEqual(["# не звонить"]);
      const headerSecondAt = headerSecondLines.indexOf("# не звонить");
      expect(headerSecondAt).toBeGreaterThan(blockLineIndex(headerSecondLines, "status:"));
    });
    // M-02 — a comment that leads the NEXT key while the key above it carries a flow collection: the
    // canonical dump expands that collection into continuation lines, and the next read would then
    // attach the comment to the key ABOVE it. The rebuild keeps that region on one flow line, so the
    // attachment survives the expansion and a following property addition. The negative controls are
    // `trailing-after-content.md` and `compact-trailing.md` above, where a comment that follows
    // CONTENT keeps the key above it.
    const flowLead = "---\ntags: [project, idea]\n# note\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "m02-flow-lead.md", async () => {
      await fs.writeFile(path.join(root, "m02-flow-lead.md"), flowLead);
      const first = await frontmatterSet(v, { path: "m02-flow-lead.md", set: { status: "done" } });
      expect(first.changed_keys).toEqual(["~status"]);
      const firstLines = frontmatterBlockLines(await fs.readFile(path.join(root, "m02-flow-lead.md"), "utf8"));
      const firstStatus = blockLineIndex(firstLines, "status:");
      expect(firstLines[firstStatus - 1]?.trim()).toBe("# note");
      const firstReread = await frontmatterGet(v, { path: "m02-flow-lead.md" });
      expect(firstReread.frontmatter).toEqual({ tags: ["project", "idea"], status: "done" });
      const second = await frontmatterSet(v, { path: "m02-flow-lead.md", set: { priority: 1 } });
      expect(second.changed_keys).toEqual(["+priority"]);
      const secondLines = frontmatterBlockLines(await fs.readFile(path.join(root, "m02-flow-lead.md"), "utf8"));
      const secondStatus = blockLineIndex(secondLines, "status:");
      expect(secondLines[secondStatus - 1]?.trim()).toBe("# note");
      const secondReread = await frontmatterGet(v, { path: "m02-flow-lead.md" });
      expect(secondReread.frontmatter).toEqual({ tags: ["project", "idea"], status: "done", priority: 1 });
    });

    // M-04 — a comment that trailed the LAST key of its block stays in the block footer when the edit
    // appends a property: the next read must not turn it into the leading comment of the key the edit
    // added (the owner's footer decision of 21.12.2026). The first case is the owner's own sequence:
    // delete the first key, then add a property. The negative control is `deleted-lead.md` above,
    // where a comment whose key is deleted still moves to the footer.
    const footerNote = "---\n# не звонить\nprimary: Анна\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "m04-footer-append.md", async () => {
      await fs.writeFile(path.join(root, "m04-footer-append.md"), footerNote);
      const deleted = await frontmatterSet(v, { path: "m04-footer-append.md", set: { primary: null } });
      expect(deleted.changed_keys).toEqual(["-primary"]);
      const afterDelete = frontmatterBlockLines(await fs.readFile(path.join(root, "m04-footer-append.md"), "utf8"));
      expect(afterDelete.indexOf("# не звонить")).toBeGreaterThan(blockLineIndex(afterDelete, "status:"));
      const added = await frontmatterSet(v, { path: "m04-footer-append.md", set: { backup: "Борис" } });
      expect(added.changed_keys).toEqual(["+backup"]);
      const afterAdd = frontmatterBlockLines(await fs.readFile(path.join(root, "m04-footer-append.md"), "utf8"));
      expect(fullLineCommentTexts(afterAdd)).toEqual(["# не звонить"]);
      expect(afterAdd.indexOf("# не звонить")).toBeGreaterThan(blockLineIndex(afterAdd, "backup:"));
      const reread = await frontmatterGet(v, { path: "m04-footer-append.md" });
      expect(reread.frontmatter).toEqual({ status: "draft", backup: "Борис" });
      const again = await frontmatterSet(v, { path: "m04-footer-append.md", set: { status: "done" } });
      expect(again.changed_keys).toEqual(["~status"]);
      const afterAgain = frontmatterBlockLines(await fs.readFile(path.join(root, "m04-footer-append.md"), "utf8"));
      expect(afterAgain.indexOf("# не звонить")).toBeGreaterThan(blockLineIndex(afterAgain, "backup:"));
    });
    // The same shape without a deletion: a footer comment above an appended property stays in the footer.
    const footerPlain = "---\nstatus: draft\n# footer\n---\nBody.\n";
    await runCase(failures, "m04-footer-plain.md", async () => {
      await fs.writeFile(path.join(root, "m04-footer-plain.md"), footerPlain);
      const added = await frontmatterSet(v, { path: "m04-footer-plain.md", set: { priority: 1 } });
      expect(added.changed_keys).toEqual(["+priority"]);
      const lines = frontmatterBlockLines(await fs.readFile(path.join(root, "m04-footer-plain.md"), "utf8"));
      expect(fullLineCommentTexts(lines)).toEqual(["# footer"]);
      expect(lines.indexOf("# footer")).toBeGreaterThan(blockLineIndex(lines, "priority:"));
    });
    expect(failures).toEqual([]);
  });

  it("L4-07: an indentless and flow-inline comment is refused in a changed key, kept in an untouched one", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    // Every case below reports independently, so one failure cannot hide the behaviour of the rest.
    const failures: string[] = [];
    const refuse = async (name: string, note: string, key: string, value: unknown): Promise<void> => {
      await runCase(failures, name, async () => {
        await fs.writeFile(path.join(root, name), note);
        await expect(frontmatterSet(v, { path: name, set: { [key]: value } })).rejects.toThrow(
          /attached to a nested element/u
        );
        expect(await fs.readFile(path.join(root, name), "utf8")).toBe(note);
      });
    };
    const keep = async (name: string, note: string): Promise<void> => {
      await runCase(failures, name, async () => {
        await fs.writeFile(path.join(root, name), note);
        const landed = await frontmatterSet(v, { path: name, set: { status: "done" } });
        expect(landed.changed_keys).toEqual(["~status"]);
        expect(await fs.readFile(path.join(root, name), "utf8")).toBe(note.replace("status: draft", "status: done"));
      });
    };
    // An indentless block sequence keeps every item at column 0, so a comment
    // between two of its items has no INDENTED line after it — it still sits
    // INSIDE the nested block and must refuse instead of moving to the end.
    const compactBetween = "---\npeople:\n- Анна\n# не звонить\n- Борис\nstatus: draft\n---\nBody.\n";
    await refuse("compact-between.md", compactBetween, "people", ["Вера"]);
    await keep("compact-between-untouched.md", compactBetween);
    // The same for a comment before the FIRST item of an indentless sequence.
    const compactLeading = "---\npeople:\n# не звонить\n- Анна\n- Борис\nstatus: draft\n---\nBody.\n";
    await refuse("compact-leading.md", compactLeading, "people", ["Вера"]);
    await keep("compact-leading-untouched.md", compactLeading);
    // A sequence item that starts a mapping is not a top-level key line.
    const compactItemMapping = "---\npeople:\n- name: Анна # не звонить\n- name: Борис\nstatus: draft\n---\nBody.\n";
    await refuse("compact-item-mapping.md", compactItemMapping, "people", [{ name: "Вера" }]);
    await keep("compact-item-mapping-untouched.md", compactItemMapping);
    // An inline comment inside a flow collection that continues below.
    const flowInline = "---\ntags: [a, # не звонить\n  b]\nstatus: draft\n---\nBody.\n";
    await refuse("flow-inline.md", flowInline, "tags", ["c"]);
    await keep("flow-inline-untouched.md", flowInline);
    // The same when the bracket that LOOKS like the closing one is quoted content: a literal
    // bracket count saw a balanced line and moved the comment to the key.
    const quotedDouble = '---\ntags: [a, "]" # не звонить\n  , b]\nstatus: draft\n---\nBody.\n';
    await refuse("flow-quoted-double.md", quotedDouble, "tags", ["c"]);
    await keep("flow-quoted-double-untouched.md", quotedDouble);
    const quotedSingle = "---\ntags: [a, ']' # не звонить\n  , b]\nstatus: draft\n---\nBody.\n";
    await refuse("flow-quoted-single.md", quotedSingle, "tags", ["c"]);
    await keep("flow-quoted-single-untouched.md", quotedSingle);
    const quotedMapping = '---\nmeta: {a: "}", # не звонить\n  b: 2}\nstatus: draft\n---\nBody.\n';
    await refuse("flow-quoted-mapping.md", quotedMapping, "meta", { a: 1, b: 2 });
    await keep("flow-quoted-mapping-untouched.md", quotedMapping);

    // POSITIVE control — a comment AFTER the last item of an indentless
    // sequence keeps its position, so the edit still lands.
    const trailing = "---\npeople:\n- Анна\n- Борис\n# список\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "compact-trailing.md", async () => {
      await fs.writeFile(path.join(root, "compact-trailing.md"), trailing);
      const result = await frontmatterSet(v, { path: "compact-trailing.md", set: { status: "done" } });
      expect(result.changed_keys).toEqual(["~status"]);
      const after = await fs.readFile(path.join(root, "compact-trailing.md"), "utf8");
      expect(after).toContain("# список");
      expect(after).toContain("status: done");
      expect(after).toContain("Body.");
    });

    // POSITIVE control — a bracket that is CONTENT of a value the line completes must not be
    // refused: the text before the comment parses on its own, so the comment belongs to `title`.
    const quotedBracket = '---\ntitle: "only [" # note\ntags: [a]\nstatus: draft\n---\nBody.\n';
    await runCase(failures, "quoted-bracket.md", async () => {
      await fs.writeFile(path.join(root, "quoted-bracket.md"), quotedBracket);
      const quotedResult = await frontmatterSet(v, { path: "quoted-bracket.md", set: { status: "done" } });
      expect(quotedResult.after.title).toBe("only [");
      const quotedLines = frontmatterBlockLines(await fs.readFile(path.join(root, "quoted-bracket.md"), "utf8"));
      const quotedTitle = blockLineIndex(quotedLines, "title:");
      // FM-02 — the comment sat on `title`'s own line, so it stays on that line.
      expect(quotedLines[quotedTitle]?.trimEnd().endsWith("# note")).toBe(true);
      expect(quotedLines.findIndex((line) => line.trim() === "# note")).toBe(-1);
      expect(quotedTitle).toBeLessThan(blockLineIndex(quotedLines, "tags:"));
    });

    const plainBracket = "---\ntitle: see [1 # note\ntags: [a]\nstatus: draft\n---\nBody.\n";
    await runCase(failures, "plain-bracket.md", async () => {
      await fs.writeFile(path.join(root, "plain-bracket.md"), plainBracket);
      const plainResult = await frontmatterSet(v, { path: "plain-bracket.md", set: { status: "done" } });
      expect(plainResult.after.title).toBe("see [1");
      const plainLines = frontmatterBlockLines(await fs.readFile(path.join(root, "plain-bracket.md"), "utf8"));
      const plainTitle = blockLineIndex(plainLines, "title:");
      // FM-02 — the comment sat on `title`'s own line, so it stays on that line.
      expect(plainLines[plainTitle]?.trimEnd().endsWith("# note")).toBe(true);
      expect(plainLines.findIndex((line) => line.trim() === "# note")).toBe(-1);
      expect(plainTitle).toBeLessThan(blockLineIndex(plainLines, "tags:"));
    });
    expect(failures).toEqual([]);
  });
});

describe("frontmatter_search", () => {
  it("`equals` finds notes with exact value match", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    const result = await frontmatterSearch(v, { key: "status", equals: "draft" });
    expect(result.total_matches).toBe(1);
    expect(result.matches[0]?.path).toBe("draft.md");
  });

  it("`exists: true` finds all notes that have the key set", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    const result = await frontmatterSearch(v, { key: "status", exists: true });
    expect(result.total_matches).toBe(2);
    expect(result.returned_count).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it("counts the complete admitted corpus while retaining only the requested rows", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    const result = await frontmatterSearch(v, { key: "status", exists: true, limit: 1 });
    expect(result.total_matches).toBe(2);
    expect(result.returned_count).toBe(1);
    expect(result.matches).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  it("rejects exists:false before touching the vault instead of silently matching nothing", async () => {
    let touched = false;
    const fake = {
      ensureExists: async () => {
        touched = true;
        throw new Error("vault must not be touched");
      }
    } as unknown as Vault;
    await expect(
      frontmatterSearch(fake, { key: "status", exists: false } as unknown as Parameters<typeof frontmatterSearch>[1])
    ).rejects.toThrow(/exactly true/);
    expect(touched).toBe(false);
  });

  it("refuses an incomplete bounded inventory before reading any note", async () => {
    let reads = 0;
    // Supplies an ENTRY, so `reads === 0` proves the guard ran ahead of the read loop.
    // With an empty listing the counter stays at zero whether the guard exists or not.
    const fake = {
      ensureExists: async () => undefined,
      listFilesByExtensionsBounded: async () => ({
        entries: [{ absPath: "/x/a.md", relPath: "a.md", basename: "a.md", mtimeMs: 1, size: 1 }],
        visitedEntries: 7,
        complete: false
      }),
      readNote: async () => {
        reads += 1;
        throw new Error("unreachable");
      }
    } as unknown as Vault;
    await expect(frontmatterSearch(fake, { key: "status", exists: true })).rejects.toThrow(/inventory is incomplete/);
    expect(reads).toBe(0);
  });

  it("`contains` finds array-typed values that contain the target", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    const result = await frontmatterSearch(v, { key: "tags", contains: "idea" });
    expect(result.total_matches).toBe(1);
    expect(result.matches[0]?.path).toBe("draft.md");
  });

  it("rejects 0 or 2+ predicates", async () => {
    const v = new Vault(root);
    await v.ensureExists();
    await expect(frontmatterSearch(v, { key: "status" })).rejects.toThrow(/exactly one/);
    await expect(frontmatterSearch(v, { key: "status", equals: "draft", exists: true })).rejects.toThrow(/exactly one/);
  });
});
