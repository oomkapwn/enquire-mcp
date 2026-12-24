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
  });
});
