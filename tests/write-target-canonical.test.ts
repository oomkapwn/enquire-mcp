import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatThreadAppend } from "../src/tools/read.js";
import { appendToNote, createNote, frontmatterSet, resolvePeriodicAlias } from "../src/tools/write.js";
import { Vault } from "../src/vault.js";

// FA-11 — a write path that is not the canonical path of its own file.
//
// `writeNoteContent` TRIMMED the relative path it was given, while the read
// side (`resolveInside`, `toRel`) did not. A target whose name carries a
// leading or trailing space (` Dest.md`) was therefore READ through its exact
// name and WRITTEN through the trimmed one — two different files. The write
// landed on the unrelated `Dest.md` and replaced its content, and the tool
// answered with the padded name it never wrote.
//
// The MCP input schemas do not trim either (`z.string()` /
// `z.string().min(1)`), so the padded path reached the tool intact:
// `obsidian_frontmatter_set({ path: " Dest.md", set: { … } })` was enough.
//
// The guard lives in the write PRIMITIVE, not in one caller: a name the write
// path cannot address is refused loudly there, so no caller can read one file
// and write another. The controls below pin that refusal, pin that the
// addresses the two sides used to disagree, and pin that the guard does not
// over-refuse a name whose space is INSIDE the path.

const SPACED = " Dest.md";
const PLAIN = "Dest.md";
const SPACED_BYTES = "# Spaced\n\nSPACED-SENTINEL\n";
const PLAIN_BYTES = "# Plain\n\nPLAIN-SENTINEL\n";
const NOT_CANONICAL = /Refusing to write — the target path is not canonical/u;

let root = "";

function vaultFor(): Vault {
  // `**/*.md` admits the padded name too, so the pre-fix write was never
  // blocked by the privacy filter — it was the write path itself that
  // redirected it.
  return new Vault(root, { enableWrite: true, readPaths: ["**/*.md"] });
}

async function fileExists(absolutePath: string): Promise<boolean> {
  try {
    await fs.stat(absolutePath);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-write-target-"));
  await fs.writeFile(path.join(root, SPACED), SPACED_BYTES);
  await fs.writeFile(path.join(root, PLAIN), PLAIN_BYTES);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("FA-11: a write path that is not the canonical path of its own file", () => {
  it("CAUSE: the read side keeps the padded name, and the write side names the file it would have written", async () => {
    const vault = vaultFor();
    // The read side resolves and reports the padded name EXACTLY — this is
    // what made the two sides disagree.
    const abs = vault.resolveInside(SPACED);
    expect(path.basename(abs)).toBe(SPACED);
    expect(vault.toRel(abs)).toBe(SPACED);
    // The write side trims — that IS the defect — so it now refuses and says
    // which other file the old code would have replaced.
    const failure = await frontmatterSet(vault, { path: SPACED, set: { status: "changed" } }).then(
      () => "resolved",
      (error: Error) => error.message
    );
    expect(failure).toContain('" Dest.md"');
    expect(failure).toContain('"Dest.md"');

    // v4.0.0 (external audit № 1, finding 1) — the SAME class from a different
    // cause. `resolveTarget` tried the BARE `path` before `path + ".md"`, so a
    // write caller resolved `Sibling`, READ `Sibling`, and then handed `relPath`
    // to `writeNote`, which appends `.md` to any name that does not already end
    // in `.md`. The write therefore landed in `Sibling.md` — a DIFFERENT file —
    // and replaced that note's own content with the transformed bytes of the
    // non-Markdown file, while the response named `Sibling`. No concurrency was
    // required. The wide allowlist is what makes the non-Markdown file reachable.
    const wide = new Vault(root, { enableWrite: true, readPaths: ["**/*"] });
    await fs.writeFile(path.join(root, "Sibling"), "NON-MARKDOWN-SENTINEL\n");
    await fs.writeFile(path.join(root, "Sibling.md"), "# Sibling\n\nMARKDOWN-SENTINEL\n");

    const setResult = await frontmatterSet(wide, { path: "Sibling", set: { status: "changed" } });
    expect(setResult.path).toBe("Sibling.md");
    const markdownAfter = await fs.readFile(path.join(root, "Sibling.md"), "utf8");
    expect(markdownAfter).toContain("MARKDOWN-SENTINEL"); // its OWN body survived
    expect(markdownAfter).toContain("status: changed");
    expect(markdownAfter).not.toContain("NON-MARKDOWN-SENTINEL"); // the other file's bytes never landed here
    expect(await fs.readFile(path.join(root, "Sibling"), "utf8")).toBe("NON-MARKDOWN-SENTINEL\n");

    // The second write caller resolves the same way.
    const appendResult = await appendToNote(wide, { path: "Sibling", content: "APPENDED" });
    expect(appendResult.path).toBe("Sibling.md");
    expect(await fs.readFile(path.join(root, "Sibling"), "utf8")).toBe("NON-MARKDOWN-SENTINEL\n");
    expect(await fs.readFile(path.join(root, "Sibling.md"), "utf8")).toContain("APPENDED");

    // Fail-closed half: with NO Markdown sibling, the write must refuse and must
    // not create `Lonely.md` out of a foreign file's bytes.
    await fs.writeFile(path.join(root, "Lonely"), "LONELY-SENTINEL\n");
    await expect(frontmatterSet(wide, { path: "Lonely", set: { status: "changed" } })).rejects.toThrow(
      /is not a Markdown note/u
    );
    expect(await fs.readFile(path.join(root, "Lonely"), "utf8")).toBe("LONELY-SENTINEL\n");
    expect(await fileExists(path.join(root, "Lonely.md"))).toBe(false);

    // L4-06 — a WRITE through a periodic alias must never land in a note the
    // user did not configure. `resolveTarget` resolved the legacy
    // `today` / `weekly` / `monthly` alias by BASENAME anywhere in the vault,
    // so when the configured periodic path did not exist the write mutated
    // whichever same-basename note the walk returned first.
    const today = resolvePeriodicAlias("today");
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    await fs.mkdir(path.join(root, ".obsidian"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".obsidian", "daily-notes.json"),
      JSON.stringify({ folder: "Daily", format: "YYYY-MM-DD" })
    );
    await fs.mkdir(path.join(root, "Archive"), { recursive: true });
    const foreign = path.join(root, "Archive", `${today}.md`);
    await fs.writeFile(foreign, "# Foreign\n\nFOREIGN-SENTINEL\n");
    const periodic = new Vault(root, { enableWrite: true, readPaths: ["**/*"] });
    // NEGATIVE control: the configured periodic path does not exist, so the
    // pre-fix legacy alias resolved by basename and mutated this foreign note.
    await expect(frontmatterSet(periodic, { title: "today", set: { status: "changed" } })).rejects.toThrow(
      /No note found with title: today/u
    );
    expect(await fs.readFile(foreign, "utf8")).toBe("# Foreign\n\nFOREIGN-SENTINEL\n");
    // POSITIVE control: the configured path itself still resolves and is written.
    await fs.mkdir(path.join(root, "Daily"), { recursive: true });
    await fs.writeFile(path.join(root, "Daily", `${today}.md`), "# Daily\n\nDAILY-SENTINEL\n");
    const dailyResult = await frontmatterSet(periodic, { title: "today", set: { status: "changed" } });
    expect(dailyResult.path).toBe(`Daily/${today}.md`);
    const dailyAfter = await fs.readFile(path.join(root, "Daily", `${today}.md`), "utf8");
    expect(dailyAfter).toContain("status: changed");
    expect(dailyAfter).toContain("DAILY-SENTINEL");
    expect(await fs.readFile(foreign, "utf8")).toBe("# Foreign\n\nFOREIGN-SENTINEL\n");

    // The other half: with no configured FOLDER the legacy alias is still
    // reachable, and a write must refuse an ambiguous basename instead of
    // mutating whichever note the walk returned first.
    await fs.writeFile(
      path.join(root, ".obsidian", "daily-notes.json"),
      JSON.stringify({ folder: "", format: "DD-MM-YYYY" })
    );
    await fs.mkdir(path.join(root, "Inbox"), { recursive: true });
    const inbox = path.join(root, "Inbox", `${today}.md`);
    await fs.writeFile(inbox, "# Inbox\n\nINBOX-SENTINEL\n");
    const legacy = new Vault(root, { enableWrite: true, readPaths: ["**/*"] });
    await expect(frontmatterSet(legacy, { title: "today", set: { status: "changed" } })).rejects.toThrow(
      /Ambiguous title/u
    );
    expect(await fs.readFile(foreign, "utf8")).toBe("# Foreign\n\nFOREIGN-SENTINEL\n");
    expect(await fs.readFile(inbox, "utf8")).toBe("# Inbox\n\nINBOX-SENTINEL\n");
  });

  it("NEGATIVE: the write primitive refuses a padded path instead of replacing the trimmed file", async () => {
    const vault = vaultFor();
    await expect(vault.writeNote(SPACED, "# clobber\n", { overwrite: true })).rejects.toThrow(NOT_CANONICAL);
    // The point of the control: the file the old code would have written kept
    // its own bytes.
    expect(await fs.readFile(path.join(root, PLAIN), "utf8")).toBe(PLAIN_BYTES);
    expect(await fs.readFile(path.join(root, SPACED), "utf8")).toBe(SPACED_BYTES);
  });

  it("NEGATIVE: frontmatter_set on a padded name refuses instead of replacing the trimmed file", async () => {
    const vault = vaultFor();
    await expect(frontmatterSet(vault, { path: SPACED, set: { status: "changed" } })).rejects.toThrow(NOT_CANONICAL);
    expect(await fs.readFile(path.join(root, SPACED), "utf8")).toBe(SPACED_BYTES);
    expect(await fs.readFile(path.join(root, PLAIN), "utf8")).toBe(PLAIN_BYTES);
    // A refusal must not leave a transport file behind either.
    expect((await fs.readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("NEGATIVE: chat_thread_append on a padded name refuses instead of appending into the trimmed file", async () => {
    const vault = vaultFor();
    await expect(chatThreadAppend(vault, { note_path: SPACED, role: "user", content: "hello" })).rejects.toThrow(
      NOT_CANONICAL
    );
    expect(await fs.readFile(path.join(root, SPACED), "utf8")).toBe(SPACED_BYTES);
    expect(await fs.readFile(path.join(root, PLAIN), "utf8")).toBe(PLAIN_BYTES);
  });

  it("NEGATIVE: a trailing space is refused as well — the LAST segment moves too", async () => {
    await fs.writeFile(path.join(root, "Trailing.md "), "# Trailing\n\nTRAILING-SENTINEL\n");
    await fs.writeFile(path.join(root, "Trailing.md"), "# Trimmed\n\nTRIMMED-SENTINEL\n");
    // A name that ENDS in a space is not admitted by a `*.md` allowlist, so the
    // broad allowlist is what makes the trailing-space shape reachable at all —
    // which is why the realistic case is the LEADING space, and why this
    // control says so instead of pretending both are equally easy to reach.
    // The resolver classifies Markdown-ness exactly as the write primitive does
    // (on the trimmed name), so this padded note resolves to ITSELF and the
    // primitive's own refusal is the one the caller sees.
    const vault = new Vault(root, { enableWrite: true, readPaths: ["**/*"] });
    await expect(frontmatterSet(vault, { path: "Trailing.md ", set: { status: "changed" } })).rejects.toThrow(
      NOT_CANONICAL
    );
    expect(await fs.readFile(path.join(root, "Trailing.md "), "utf8")).toBe("# Trailing\n\nTRAILING-SENTINEL\n");
    expect(await fs.readFile(path.join(root, "Trailing.md"), "utf8")).toBe("# Trimmed\n\nTRIMMED-SENTINEL\n");

    // A padded name that is not Markdown at all takes the other refusal, and it
    // must not claim an address the write path never reaches: the primitive
    // refuses a padded name before it would address `"Bare .md"`.
    await fs.writeFile(path.join(root, "Bare "), "BARE-SENTINEL\n");
    const bareFailure = await frontmatterSet(vault, { path: "Bare ", set: { status: "changed" } }).then(
      () => "resolved",
      (error: Error) => error.message
    );
    expect(bareFailure).toContain("is not a Markdown note");
    expect(bareFailure).not.toContain('addresses "Bare .md"');
    expect(await fs.readFile(path.join(root, "Bare "), "utf8")).toBe("BARE-SENTINEL\n");
    expect(await fileExists(path.join(root, "Bare .md"))).toBe(false);
  });

  it("NEGATIVE: create_note refuses a padded name instead of silently creating the trimmed one", async () => {
    const vault = vaultFor();
    await expect(createNote(vault, { path: " New.md", content: "# New\n" })).rejects.toThrow(NOT_CANONICAL);
    expect(await fileExists(path.join(root, " New.md"))).toBe(false);
    expect(await fileExists(path.join(root, "New.md"))).toBe(false);
  });

  it("NEGATIVE: a padded name with no trimmed sibling is refused and creates nothing", async () => {
    // The other half of the shape: with no `Dest.md` beside it, the old write
    // CREATED `Dest.md` out of the padded note's content, left the padded note
    // itself untouched, and answered with a change report for a file it never
    // changed. The refusal leaves no stray file either.
    await fs.rm(path.join(root, PLAIN));
    const vault = vaultFor();
    await expect(frontmatterSet(vault, { path: SPACED, set: { status: "changed" } })).rejects.toThrow(NOT_CANONICAL);
    expect(await fs.readFile(path.join(root, SPACED), "utf8")).toBe(SPACED_BYTES);
    expect(await fileExists(path.join(root, PLAIN))).toBe(false);
  });

  it("POSITIVE: a canonical name is still written, by the primitive and by the tool", async () => {
    const vault = vaultFor();
    await vault.writeNote(PLAIN, "# Plain\n\nWRITTEN-SENTINEL\n", { overwrite: true });
    expect(await fs.readFile(path.join(root, PLAIN), "utf8")).toBe("# Plain\n\nWRITTEN-SENTINEL\n");

    const result = await frontmatterSet(vault, { path: PLAIN, set: { status: "changed" } });
    expect(result.path).toBe(PLAIN);
    expect(result.changed_keys).toEqual(["+status"]);
    const written = await fs.readFile(path.join(root, PLAIN), "utf8");
    expect(written).toContain("status: changed");
    expect(written).toContain("WRITTEN-SENTINEL");
    // The padded neighbour is still untouched by a canonical write.
    expect(await fs.readFile(path.join(root, SPACED), "utf8")).toBe(SPACED_BYTES);
  });

  it("POSITIVE: a space INSIDE the path is a different file, and it is edited exactly", async () => {
    await fs.mkdir(path.join(root, "Notes"));
    await fs.writeFile(path.join(root, "Notes", SPACED), "# Interior\n\nINTERIOR-SENTINEL\n");
    const vault = vaultFor();
    // The whole path's EDGES carry the name, so an interior space is not a
    // padded name: the trim does not move it and the read and write sides
    // agree. The guard must not over-refuse it.
    const result = await frontmatterSet(vault, { path: `Notes/${SPACED}`, set: { status: "changed" } });
    expect(result.path).toBe(`Notes/${SPACED}`);
    const written = await fs.readFile(path.join(root, "Notes", SPACED), "utf8");
    expect(written).toContain("status: changed");
    expect(written).toContain("INTERIOR-SENTINEL");
  });

  it("L4-06 / L4-09: a write through a periodic alias refuses the ONLY foreign same-named note", async () => {
    // The configured periodic path does not exist and exactly ONE note in the
    // vault carries the basename the alias resolves to. Pre-fix both fallback
    // branches — the configured basename and the legacy v0.11 alias — accepted
    // that single foreign match, so `today` mutated an archive note the user
    // never configured. L4-06 and L4-09 are two numbers of that one defect, so
    // one control set covers both branches.
    const today = resolvePeriodicAlias("today");
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    const foreignBytes = "# Foreign\n\nFOREIGN-SENTINEL\n";
    await fs.mkdir(path.join(root, ".obsidian"), { recursive: true });
    await fs.mkdir(path.join(root, "Archive"), { recursive: true });

    // (a) folder-less configuration, format YYYY-MM-DD — the configured
    // basename branch and the legacy alias branch both resolve to this note.
    await fs.writeFile(
      path.join(root, ".obsidian", "daily-notes.json"),
      JSON.stringify({ folder: "", format: "YYYY-MM-DD" })
    );
    const foreign = path.join(root, "Archive", `${today}.md`);
    await fs.writeFile(foreign, foreignBytes);
    const vaultA = new Vault(root, { enableWrite: true, readPaths: ["**/*"] });
    const refusal = await frontmatterSet(vaultA, { title: "today", set: { status: "changed" } }).then(
      () => "resolved",
      (error: Error) => error.message
    );
    expect(refusal).toMatch(/Refusing to resolve the periodic alias "today" for a write operation/u);
    expect(refusal).toContain(`Archive/${today}.md`);
    expect(await fs.readFile(foreign, "utf8")).toBe(foreignBytes);
    // The second write caller refuses identically.
    await expect(appendToNote(vaultA, { title: "today", content: "APPENDED" })).rejects.toThrow(
      /Refusing to resolve the periodic alias "today"/u
    );
    expect(await fs.readFile(foreign, "utf8")).toBe(foreignBytes);

    // (b) folder-less configuration, legacy format DD-MM-YYYY — only the
    // configured basename branch matches, and it is still exactly one note.
    const [year, month, day] = today.split("-");
    const legacyName = `${day}-${month}-${year}`;
    await fs.rm(foreign);
    await fs.writeFile(
      path.join(root, ".obsidian", "daily-notes.json"),
      JSON.stringify({ folder: "", format: "DD-MM-YYYY" })
    );
    const legacyForeign = path.join(root, "Archive", `${legacyName}.md`);
    await fs.writeFile(legacyForeign, foreignBytes);
    const vaultB = new Vault(root, { enableWrite: true, readPaths: ["**/*"] });
    const legacyRefusal = await frontmatterSet(vaultB, { title: "today", set: { status: "changed" } }).then(
      () => "resolved",
      (error: Error) => error.message
    );
    expect(legacyRefusal).toMatch(/Refusing to resolve the periodic alias "today" for a write operation/u);
    expect(legacyRefusal).toContain(`Archive/${legacyName}.md`);
    expect(await fs.readFile(legacyForeign, "utf8")).toBe(foreignBytes);

    // POSITIVE control — the alias resolves to the vault-root note once that
    // note exists, and the write lands there and nowhere else.
    await fs.writeFile(path.join(root, `${legacyName}.md`), "# Root\n\nROOT-SENTINEL\n");
    const vaultC = new Vault(root, { enableWrite: true, readPaths: ["**/*"] });
    const result = await frontmatterSet(vaultC, { title: "today", set: { status: "changed" } });
    expect(result.path).toBe(`${legacyName}.md`);
    const rootAfter = await fs.readFile(path.join(root, `${legacyName}.md`), "utf8");
    expect(rootAfter).toContain("status: changed");
    expect(rootAfter).toContain("ROOT-SENTINEL");
    expect(await fs.readFile(legacyForeign, "utf8")).toBe(foreignBytes);
  });
});
