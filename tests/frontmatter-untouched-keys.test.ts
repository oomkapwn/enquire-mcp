// A1-01 / GLM-01 / M4-NEW-01 — an ordinary `frontmatter_set` edit must not rewrite a key it does not
// change. The canonical dump the edit used to write rounded an unquoted integer beyond 2^53
// (GLM-01), re-spelled numeric scalars such as `1.10`, `+79991234567`, `0x1A` and `1e3` (M4-NEW-01),
// and split YAML anchors from the aliases that referenced them (A1-01) — all in keys the edit never
// touched, with no refusal and no copy of the original bytes.
//
// These registrations pin that preservation, the narrow refusals that remain (a comment inside a key
// the edit CHANGES cannot be kept, a key whose own line cannot be located cannot be replaced, and an
// alias whose anchor the edit removes cannot survive), and the controls that pass on any correct
// implementation.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFrontmatter } from "../src/frontmatter.js";
import { frontmatterGet, frontmatterSet } from "../src/tools/index.js";
import { Vault } from "../src/vault.js";

describe("frontmatter_set keeps the keys it does not change (A1-01 / GLM-01 / M4-NEW-01)", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-fm-untouched-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("keeps an untouched integer beyond 2^53 byte-identical when another key changes (GLM-01)", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = "---\nid: 1234567890123456789\nk: 1\n---\nBody.\n";
    await fs.writeFile(path.join(root, "unsafe-integer.md"), original);
    const result = await frontmatterSet(v, { path: "unsafe-integer.md", set: { k: 2 } });
    expect(result.changed_keys).toEqual(["~k"]);
    const after = await fs.readFile(path.join(root, "unsafe-integer.md"), "utf8");
    expect(after).toBe("---\nid: 1234567890123456789\nk: 2\n---\nBody.\n");
    const reread = await frontmatterGet(v, { path: "unsafe-integer.md" });
    expect(reread.frontmatter.k).toBe(2);
  });

  it("keeps a quoted huge integer and a safe integer on their own lines (GLM-01 controls)", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = '---\nquoted: "1234567890123456789"\nsafe: 123456789\nk: 1\n---\nBody.\n';
    await fs.writeFile(path.join(root, "integer-controls.md"), original);
    await frontmatterSet(v, { path: "integer-controls.md", set: { k: 2 } });
    const after = await fs.readFile(path.join(root, "integer-controls.md"), "utf8");
    expect(after).toBe(original.replace("k: 1", "k: 2"));
  });

  it("keeps the original spelling of untouched numeric scalars (M4-NEW-01)", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original =
      "---\nversion: 1.10\nratio: 10.50\nphone: +79991234567\nhex: 0x1A\nexp: 1e3\nplain: 1.0\nk: 1\n---\nBody.\n";
    await fs.writeFile(path.join(root, "numeric-scalars.md"), original);
    await frontmatterSet(v, { path: "numeric-scalars.md", set: { k: 2 } });
    const after = await fs.readFile(path.join(root, "numeric-scalars.md"), "utf8");
    expect(after).toBe(original.replace("k: 1", "k: 2"));
  });

  it("keeps YAML anchors and aliases of untouched keys linked (A1-01)", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original =
      "---\nshared: &shared\n  nested: ORIGINAL\nleft: *shared\nright: *shared\nstatus: draft\n---\nBody.\n";
    await fs.writeFile(path.join(root, "aliases.md"), original);
    const result = await frontmatterSet(v, { path: "aliases.md", set: { status: "done" } });
    expect(result.changed_keys).toEqual(["~status"]);
    const after = await fs.readFile(path.join(root, "aliases.md"), "utf8");
    expect(after).toBe(original.replace("status: draft", "status: done"));
    const parsed = parseFrontmatter(after);
    const left = parsed.data.left as { nested: string };
    const right = parsed.data.right as { nested: string };
    expect(left).toBe(right);
    expect(left.nested).toBe("ORIGINAL");
  });

  it("keeps a comment inside an untouched key's nested value", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = "---\npeople:\n  - Анна # не звонить\n  - Борис\nstatus: draft\n---\nBody.\n";
    await fs.writeFile(path.join(root, "nested-comment.md"), original);
    const result = await frontmatterSet(v, { path: "nested-comment.md", set: { status: "done" } });
    expect(result.changed_keys).toEqual(["~status"]);
    const after = await fs.readFile(path.join(root, "nested-comment.md"), "utf8");
    expect(after).toBe(original.replace("status: draft", "status: done"));
  });

  it("keeps an untouched key's raw spelling and the comment on its own line", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = '---\ntitle : draft # keep\n"quoted": value\n!!str tagged: value\nstatus: draft\n---\nBody.\n';
    await fs.writeFile(path.join(root, "raw-spelling.md"), original);
    await frontmatterSet(v, { path: "raw-spelling.md", set: { status: "done" } });
    const after = await fs.readFile(path.join(root, "raw-spelling.md"), "utf8");
    expect(after).toBe(original.replace("status: draft", "status: done"));
  });

  it("keeps the untouched keys' own lines when a neighbouring key is deleted", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = "---\nid: 1234567890123456789\nstatus: draft\nversion: 1.10\n---\nBody.\n";
    await fs.writeFile(path.join(root, "delete-neighbour.md"), original);
    const result = await frontmatterSet(v, { path: "delete-neighbour.md", set: { status: null } });
    expect(result.changed_keys).toEqual(["-status"]);
    const after = await fs.readFile(path.join(root, "delete-neighbour.md"), "utf8");
    expect(after).toBe("---\nid: 1234567890123456789\nversion: 1.10\n---\nBody.\n");
  });

  it("appends a new key after the untouched keys and before the block footer", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = "---\nid: 1234567890123456789\n# footer\n---\nBody.\n";
    await fs.writeFile(path.join(root, "append.md"), original);
    const result = await frontmatterSet(v, { path: "append.md", set: { status: "done" } });
    expect(result.changed_keys).toEqual(["+status"]);
    const after = await fs.readFile(path.join(root, "append.md"), "utf8");
    expect(after).toBe("---\nid: 1234567890123456789\nstatus: done\n# footer\n---\nBody.\n");
    // An untouched key that ends with a NESTED comment keeps that comment inside its own block: the
    // appended key goes after it, never between the value and the comment that describes it.
    const nestedTail = "---\npeople:\n  - Анна\n  # note\n---\nBody.\n";
    await fs.writeFile(path.join(root, "append-nested-tail.md"), nestedTail);
    await frontmatterSet(v, { path: "append-nested-tail.md", set: { status: "done" } });
    expect(await fs.readFile(path.join(root, "append-nested-tail.md"), "utf8")).toBe(
      "---\npeople:\n  - Анна\n  # note\nstatus: done\n---\nBody.\n"
    );
    // A `|+` scalar whose trailing blank lines belong to its value keeps them: the appended key goes
    // after them, so the value survives byte for byte instead of losing its trailing newlines.
    const keepBlanks = "---\nnote: |+\n  Текст\n\n\n---\nBody.\n";
    await fs.writeFile(path.join(root, "append-keep-blanks.md"), keepBlanks);
    await frontmatterSet(v, { path: "append-keep-blanks.md", set: { status: "done" } });
    expect(await fs.readFile(path.join(root, "append-keep-blanks.md"), "utf8")).toBe(
      "---\nnote: |+\n  Текст\n\n\nstatus: done\n---\nBody.\n"
    );
    const keepBlanksReread = await frontmatterGet(v, { path: "append-keep-blanks.md" });
    expect(keepBlanksReread.frontmatter.note).toBe("Текст\n\n\n");
  });

  it("refuses when an untouched alias loses the anchor this edit removes", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = "---\nshared: &shared\n  nested: ORIGINAL\nleft: *shared\nstatus: draft\n---\nBody.\n";
    const file = path.join(root, "anchor-removed.md");
    await fs.writeFile(file, original);
    const write = vi.spyOn(v, "writeNote");
    try {
      const edit = frontmatterSet(v, { path: "anchor-removed.md", set: { shared: { nested: "CHANGED" } } });
      await expect(edit).rejects.toThrow(/Refusing to rewrite frontmatter/u);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it("refuses when a comment sits inside the key this edit changes", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = "---\npeople:\n  - Анна # не звонить\n  - Борис\nstatus: draft\n---\nBody.\n";
    const file = path.join(root, "nested-comment-changed.md");
    await fs.writeFile(file, original);
    const write = vi.spyOn(v, "writeNote");
    try {
      const edit = frontmatterSet(v, { path: "nested-comment-changed.md", set: { people: ["Вера"] } });
      await expect(edit).rejects.toThrow(/attached to a nested element/u);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
    expect(await fs.readFile(file, "utf8")).toBe(original);
    // A comment that CLOSES the value of the key this edit changes sits inside that value as well, so
    // the edit refuses instead of leaving it under the new value or beside the deleted key.
    const closing = "---\npeople:\n  - Анна\n  # note\nstatus: draft\n---\nBody.\n";
    const closingFile = path.join(root, "nested-comment-closing.md");
    await fs.writeFile(closingFile, closing);
    const closingChanged = frontmatterSet(v, { path: "nested-comment-closing.md", set: { people: ["Вера"] } });
    await expect(closingChanged).rejects.toThrow(/attached to a nested element/u);
    expect(await fs.readFile(closingFile, "utf8")).toBe(closing);
    const closingDeleted = frontmatterSet(v, { path: "nested-comment-closing.md", set: { people: null } });
    await expect(closingDeleted).rejects.toThrow(/attached to a nested element/u);
    expect(await fs.readFile(closingFile, "utf8")).toBe(closing);
    // The other outcome of the attachment protection: a value that continues below the key line and
    // shrinks to one line would move a comment that trails it onto the key below, so the edit refuses.
    const shrinkTail = "---\npeople:\n  - Анна\n# tail\ntitle: x\n---\nBody.\n";
    const shrinkTailFile = path.join(root, "shrink-tail.md");
    await fs.writeFile(shrinkTailFile, shrinkTail);
    const shrinkRefused = frontmatterSet(v, { path: "shrink-tail.md", set: { people: "Вера" } });
    await expect(shrinkRefused).rejects.toThrow(/would come back attached to another key/u);
    expect(await fs.readFile(shrinkTailFile, "utf8")).toBe(shrinkTail);
  });

  it("refuses when a key this edit changes has no key line the rebuild can resolve", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = '---\ntitle: "only [" # не публиковать\n"z:code": A\n---\nBody.\n';
    const file = path.join(root, "unresolved-key.md");
    await fs.writeFile(file, original);
    const write = vi.spyOn(v, "writeNote");
    try {
      const edit = frontmatterSet(v, { path: "unresolved-key.md", set: { "z:code": "B" } });
      await expect(edit).rejects.toThrow(/spelling that cannot be recognized/u);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
    expect(await fs.readFile(file, "utf8")).toBe(original);
    // An entry the rebuild cannot resolve bounds the region above it, so a key BEFORE it can still be
    // changed or deleted without touching it.
    const neighbour = '---\na: 1\n"z:code": A\nstatus: draft\n---\nBody.\n';
    const neighbourFile = path.join(root, "opaque-neighbour.md");
    await fs.writeFile(neighbourFile, neighbour);
    const landed = await frontmatterSet(v, { path: "opaque-neighbour.md", set: { a: 2 } });
    expect(landed.changed_keys).toEqual(["~a"]);
    expect(await fs.readFile(neighbourFile, "utf8")).toBe(neighbour.replace("a: 1", "a: 2"));
    const removed = await frontmatterSet(v, { path: "opaque-neighbour.md", set: { a: null } });
    expect(removed.changed_keys).toEqual(["-a"]);
    expect(await fs.readFile(neighbourFile, "utf8")).toBe('---\n"z:code": A\nstatus: draft\n---\nBody.\n');
    // A comment above such an entry belongs to that entry, so deleting the key below it keeps it there.
    const headerNote = '---\n# comment for zcode\n"z:code": A\ntitle: draft\n---\nBody.\n';
    const headerFile = path.join(root, "opaque-header.md");
    await fs.writeFile(headerFile, headerNote);
    const headerEdit = await frontmatterSet(v, { path: "opaque-header.md", set: { title: null } });
    expect(headerEdit.changed_keys).toEqual(["-title"]);
    expect(await fs.readFile(headerFile, "utf8")).toBe('---\n# comment for zcode\n"z:code": A\n---\nBody.\n');
    // A comment that leads a DELETED key moves to the footer even when such an entry sits above it, and
    // an appended key lands before that footer.
    const orphanNote = '---\na: 1\n"z:code": A\n# c\nb: 2\n---\nBody.\n';
    const orphanFile = path.join(root, "opaque-orphan.md");
    await fs.writeFile(orphanFile, orphanNote);
    const orphanEdit = await frontmatterSet(v, { path: "opaque-orphan.md", set: { b: null, c: 1 } });
    expect(orphanEdit.changed_keys).toEqual(["-b", "+c"]);
    expect(await fs.readFile(orphanFile, "utf8")).toBe('---\na: 1\n"z:code": A\nc: 1\n# c\n---\nBody.\n');
    // A block whose only entry is such an entry still takes an appended key before its footer comment.
    const onlyOpaque = '---\n"z:code": A\n# footer\n---\nBody.\n';
    const onlyOpaqueFile = path.join(root, "opaque-only.md");
    await fs.writeFile(onlyOpaqueFile, onlyOpaque);
    await frontmatterSet(v, { path: "opaque-only.md", set: { status: "x" } });
    expect(await fs.readFile(onlyOpaqueFile, "utf8")).toBe('---\n"z:code": A\nstatus: x\n# footer\n---\nBody.\n');
  });

  it("POSITIVE control — an ordinary edit lands and every other key reads back unchanged", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const original = "---\nstatus: draft\ntags: [project, idea]\n---\n\nDraft body.\n";
    await fs.writeFile(path.join(root, "draft.md"), original);
    const result = await frontmatterSet(v, { path: "draft.md", set: { status: "published" } });
    expect(result.changed_keys).toEqual(["~status"]);
    expect(result.before.status).toBe("draft");
    expect(result.after.status).toBe("published");
    const after = await fs.readFile(path.join(root, "draft.md"), "utf8");
    expect(after).toBe("---\nstatus: published\ntags: [project, idea]\n---\n\nDraft body.\n");
    const reread = await frontmatterGet(v, { path: "draft.md" });
    expect(reread.frontmatter).toEqual({ status: "published", tags: ["project", "idea"] });
    // A changed LAST key may change shape while a footer comment stays in the footer: nothing follows
    // the comment, so no attachment can flip.
    const shrink = "---\npeople:\n  - Анна\n# footer\n---\nBody.\n";
    await fs.writeFile(path.join(root, "shrink-last.md"), shrink);
    const shrunk = await frontmatterSet(v, { path: "shrink-last.md", set: { people: "Вера" } });
    expect(shrunk.changed_keys).toEqual(["~people"]);
    expect(await fs.readFile(path.join(root, "shrink-last.md"), "utf8")).toBe(
      "---\npeople: Вера\n# footer\n---\nBody.\n"
    );
    // The same edit may also APPEND a key: the appended key is emitted before the footer comment, so no
    // attachment can flip because the changed key lost its continuation lines.
    const shrinkSet = { people: "Вера", status: "x" };
    await fs.writeFile(path.join(root, "shrink-append.md"), shrink);
    const shrinkAppended = await frontmatterSet(v, { path: "shrink-append.md", set: shrinkSet });
    expect(shrinkAppended.changed_keys).toEqual(["~people", "+status"]);
    expect(await fs.readFile(path.join(root, "shrink-append.md"), "utf8")).toBe(
      "---\npeople: Вера\nstatus: x\n# footer\n---\nBody.\n"
    );
    // A root mapping written with one uniform indentation is read at that indentation, so its keys
    // change, append and delete like any other.
    const indentedFile = path.join(root, "indented-root.md");
    await fs.writeFile(indentedFile, "---\n  a: 1\n  b: 2\n---\nBody.\n");
    const indentedSet = await frontmatterSet(v, { path: "indented-root.md", set: { a: 2 } });
    expect(indentedSet.changed_keys).toEqual(["~a"]);
    expect(await fs.readFile(indentedFile, "utf8")).toBe("---\n  a: 2\n  b: 2\n---\nBody.\n");
    const indentedAppend = await frontmatterSet(v, { path: "indented-root.md", set: { c: 3 } });
    expect(indentedAppend.changed_keys).toEqual(["+c"]);
    expect(await fs.readFile(indentedFile, "utf8")).toBe("---\n  a: 2\n  b: 2\n  c: 3\n---\nBody.\n");
    const indentedDelete = await frontmatterSet(v, { path: "indented-root.md", set: { a: null } });
    expect(indentedDelete.changed_keys).toEqual(["-a"]);
    expect(await fs.readFile(indentedFile, "utf8")).toBe("---\n  b: 2\n  c: 3\n---\nBody.\n");
    // A comment that follows a value the key line COMPLETES is outside that value, so an ordinary
    // change or delete keeps it in place instead of refusing.
    const tailNote = "---\nstatus: draft\n  # n\ntitle: x\n---\nBody.\n";
    const tailNoteFile = path.join(root, "tail-note.md");
    await fs.writeFile(tailNoteFile, tailNote);
    const tailChanged = await frontmatterSet(v, { path: "tail-note.md", set: { status: "done" } });
    expect(tailChanged.changed_keys).toEqual(["~status"]);
    expect(await fs.readFile(tailNoteFile, "utf8")).toBe("---\nstatus: done\n  # n\ntitle: x\n---\nBody.\n");
    const tailDeleted = await frontmatterSet(v, { path: "tail-note.md", set: { status: null } });
    expect(tailDeleted.changed_keys).toEqual(["-status"]);
    expect(await fs.readFile(tailNoteFile, "utf8")).toBe("---\n  # n\ntitle: x\n---\nBody.\n");
    // A shape change of a value the key line completes keeps a comment that follows it when NOTHING
    // follows the key: the comment lands inside the new multi-line value, and the data and the fixed
    // point stay correct.
    const lastKey = "---\nstatus: draft\n  # n\n---\nBody.\n";
    const lastKeyFile = path.join(root, "last-key-shape.md");
    await fs.writeFile(lastKeyFile, lastKey);
    const lastKeyChanged = await frontmatterSet(v, { path: "last-key-shape.md", set: { status: ["a", "b"] } });
    expect(lastKeyChanged.changed_keys).toEqual(["~status"]);
    expect(await fs.readFile(lastKeyFile, "utf8")).toBe("---\nstatus:\n  - a\n  - b\n  # n\n---\nBody.\n");
    const lastKeyReread = await frontmatterGet(v, { path: "last-key-shape.md" });
    expect(lastKeyReread.frontmatter).toEqual({ status: ["a", "b"] });
    // The same holds for the delete of that key, and when the edit deletes every key below it.
    const lastKeyDelete = "---\nstatus: draft\n  # n\n---\nBody.\n";
    const lastKeyDeleteFile = path.join(root, "last-key-delete.md");
    await fs.writeFile(lastKeyDeleteFile, lastKeyDelete);
    const lastKeyDeleted = await frontmatterSet(v, { path: "last-key-delete.md", set: { status: null } });
    expect(lastKeyDeleted.changed_keys).toEqual(["-status"]);
    expect(await fs.readFile(lastKeyDeleteFile, "utf8")).toBe("---\n  # n\n---\nBody.\n");
    const tailSet = { status: ["a", "b"], title: null };
    const tailAfterDelete = "---\nstatus: draft\n  # n\ntitle: x\n---\nBody.\n";
    const tailAfterDeleteFile = path.join(root, "tail-after-delete.md");
    await fs.writeFile(tailAfterDeleteFile, tailAfterDelete);
    const tailBoth = await frontmatterSet(v, { path: "tail-after-delete.md", set: tailSet });
    expect(tailBoth.changed_keys).toEqual(["~status", "-title"]);
    expect(await fs.readFile(tailAfterDeleteFile, "utf8")).toBe("---\nstatus:\n  - a\n  - b\n  # n\n---\nBody.\n");
    // With a key BELOW it the same shape change cannot leave the comment where it was: the region is
    // collapsed into one flow line, so the comment keeps leading the next key.
    const flowTail = "---\nstatus: draft\n# tail\ntitle: x\n---\nBody.\n";
    const flowTailFile = path.join(root, "flow-tail.md");
    await fs.writeFile(flowTailFile, flowTail);
    const flowChanged = await frontmatterSet(v, { path: "flow-tail.md", set: { status: ["a", "b"] } });
    expect(flowChanged.changed_keys).toEqual(["~status"]);
    const flowExpected = '---\nstatus: ["a", "b"]\n# tail\ntitle: x\n---\nBody.\n';
    expect(await fs.readFile(flowTailFile, "utf8")).toBe(flowExpected);
    const flowReread = await frontmatterGet(v, { path: "flow-tail.md" });
    expect(flowReread.frontmatter).toEqual({ status: ["a", "b"], title: "x" });
  });

  it("NEGATIVE control — an untouched block scalar above the classifier ceiling still lands", async () => {
    const v = new Vault(root, { enableWrite: true });
    await v.ensureExists();
    const scalarLines = Array.from({ length: 65 }, (_, index) => `  # line ${index}`).join("\n");
    const original = `---\nnote: |\n${scalarLines}\nstatus: draft\n---\nBody.\n`;
    await fs.writeFile(path.join(root, "many-hashes.md"), original);
    const result = await frontmatterSet(v, { path: "many-hashes.md", set: { status: "done" } });
    expect(result.changed_keys).toEqual(["~status"]);
    const after = await fs.readFile(path.join(root, "many-hashes.md"), "utf8");
    expect(after).toBe(original.replace("status: draft", "status: done"));
    // An untouched LAST key that carries more comment-looking lines than the ceiling still takes an
    // appended key: a key the edit keeps verbatim is never classified.
    const scalarLast = `---\nnote: |\n${scalarLines}\n---\nBody.\n`;
    await fs.writeFile(path.join(root, "many-hashes-last.md"), scalarLast);
    const appended = await frontmatterSet(v, { path: "many-hashes-last.md", set: { status: "done" } });
    expect(appended.changed_keys).toEqual(["+status"]);
    expect(await fs.readFile(path.join(root, "many-hashes-last.md"), "utf8")).toBe(
      `---\nnote: |\n${scalarLines}\nstatus: done\n---\nBody.\n`
    );
    // The same key followed by a key the edit deletes keeps its own lines as well.
    const scalarNext = `---\nnote: |\n${scalarLines}\nstatus: draft\n---\nBody.\n`;
    await fs.writeFile(path.join(root, "many-hashes-next.md"), scalarNext);
    const deleted = await frontmatterSet(v, { path: "many-hashes-next.md", set: { status: null } });
    expect(deleted.changed_keys).toEqual(["-status"]);
    expect(await fs.readFile(path.join(root, "many-hashes-next.md"), "utf8")).toBe(
      `---\nnote: |\n${scalarLines}\n---\nBody.\n`
    );
    // The block-size ceiling still refuses a key the edit CHANGES inside a block longer than 64 KiB.
    const padding = "x".repeat(70 * 1024);
    const huge = `---\nstatus: draft # note\npad: ${padding}\n---\nBody.\n`;
    const hugeFile = path.join(root, "huge-block.md");
    await fs.writeFile(hugeFile, huge);
    const hugeEdit = frontmatterSet(v, { path: "huge-block.md", set: { status: "done" } });
    await expect(hugeEdit).rejects.toThrow(/longer than 65536 characters/u);
    expect(await fs.readFile(hugeFile, "utf8")).toBe(huge);
  });
});
