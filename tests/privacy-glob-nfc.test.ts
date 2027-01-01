// M4-01 / GLM-02 — the privacy globs (`--exclude-glob` denylist, `--read-paths`
// allowlist) must compare CANONICALLY EQUIVALENT Unicode forms. A vault can hold a
// directory whose name is stored decomposed (NFD — `й` as `и` + U+0306), while the
// operator types the pattern composed (NFC). A byte-for-byte comparison let an excluded
// note stay readable, listable, indexable and searchable, because `userExclusionReason`
// returned `null` when no pattern matched.
//
// These registrations pin the NFC-normalized comparison on BOTH sides (pattern and
// path), keep the case registry's split (`--exclude-glob` folds case, `--read-paths` and
// the bare `compileGlob` matcher do not) and the `*` / `**` / `?` semantics unchanged,
// pin the `doctor` warning for a privacy pattern that matches no note together with the
// conditions under which that warning is not produced, and keep the negative controls
// that pass on any correct implementation.

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { compileGlob, Vault } from "../src/vault.js";

// "Личный" carries the Cyrillic й (U+0439), which decomposes to и (U+0438) + U+0306.
// Both constants are derived at runtime so the file's own stored form cannot decide
// the outcome of these controls.
const FOLDER_NFC = "Личный".normalize("NFC");
const FOLDER_NFD = FOLDER_NFC.normalize("NFD");
const NOTE_NFC = `${FOLDER_NFC}/дневник.md`.normalize("NFC");
const NOTE_NFD = NOTE_NFC.normalize("NFD");

describe("privacy globs compare canonical Unicode forms (M4-01 / GLM-02)", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-privacy-nfc-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("denylist — an NFC --exclude-glob excludes a note whose path is stored in NFD", () => {
    expect(FOLDER_NFD, "the decomposed form must differ from the composed one").not.toBe(FOLDER_NFC);
    const vault = new Vault(root, { excludeGlobs: [`${FOLDER_NFC}/**`] });
    expect(vault.isExcluded(NOTE_NFD)).toBe(true);
    expect(vault.exclusionReason(NOTE_NFD)).toBe("--exclude-glob denylist");
  });

  it("allowlist — an NFC --read-paths pattern admits a note whose path is stored in NFD", () => {
    const vault = new Vault(root, { readPaths: [`${FOLDER_NFC}/**`] });
    expect(vault.isExcluded(NOTE_NFD)).toBe(false);
    expect(vault.isExcluded("Другое/заметка.md")).toBe(true);
  });

  it("compileGlob matches canonically equivalent forms on both sides", () => {
    const composed = compileGlob(`${FOLDER_NFC}/**`);
    expect(composed.test(NOTE_NFD)).toBe(true);
    const decomposed = compileGlob(`${FOLDER_NFD}/**`);
    expect(decomposed.test(NOTE_NFC)).toBe(true);
    expect(decomposed.test(NOTE_NFD)).toBe(true);
  });

  it("NEGATIVE control — the allowlist and the bare matcher stay case-sensitive", () => {
    // The bare matcher stays case-sensitive: a lower-cased pattern still does not match.
    expect(compileGlob(`${FOLDER_NFC.toLowerCase()}/**`).test(NOTE_NFC)).toBe(false);
    // The allowlist keeps that strict comparison, so a mis-cased pattern admits nothing.
    const strict = new Vault(root, { readPaths: [`${FOLDER_NFC.toLowerCase()}/**`] });
    expect(strict.isExcluded(NOTE_NFC)).toBe(true);
    // A different name that merely looks similar is still not matched.
    expect(compileGlob("Личные/**").test(NOTE_NFC)).toBe(false);
    // Ordinary ASCII paths and the documented glob grammar are untouched.
    expect(compileGlob("Personal/**").test("Personal/Inbox/x.md")).toBe(true);
    expect(compileGlob("Personal/**").test("Other/Inbox/x.md")).toBe(false);
    expect(compileGlob("private/*.md").test("private/sub/x.md")).toBe(false);
    expect(compileGlob("a/**/b").test("a/b")).toBe(true);
    expect(compileGlob("?_temp.md").test("x_temp.md")).toBe(true);
    const vault = new Vault(root, { excludeGlobs: ["Personal/**"] });
    expect(vault.isExcluded("Personal/Inbox/x.md")).toBe(true);
    expect(vault.isExcluded("Work/x.md")).toBe(false);
  });

  it("a note inside an NFD directory on disk stays out of the filtered listing", async () => {
    await fs.mkdir(path.join(root, FOLDER_NFD), { recursive: true });
    await fs.writeFile(path.join(root, FOLDER_NFD, "дневник.md"), "# secret\n");
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const stored = (await fs.readdir(root)).find((name) => name.normalize("NFC") === FOLDER_NFC);
    expect(stored, "the filesystem must preserve the decomposed directory name").toBe(FOLDER_NFD);
    const vault = new Vault(root, { excludeGlobs: [`${FOLDER_NFC}/**`] });
    await vault.ensureExists();
    const listed = await vault.listMarkdown();
    expect(listed.map((entry) => entry.relPath)).toEqual(["public.md"]);
  });

  it("doctor warns when a privacy pattern matches no note", async () => {
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: [`${FOLDER_NFC}/**`],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check?.status).toBe("warn");
    expect(check?.required).toBe(false);
    expect(check?.detail).toContain("--exclude-glob");
    // D-12 — both sides are NFC-normalized, so a Unicode-form mismatch is never the cause.
    expect(check?.hint).not.toContain("NFC");
    expect(check?.hint).not.toContain("NFD");
  });

  it("doctor reports the coverage check as ok when every pattern matches a note", async () => {
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: ["public.md"],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check?.status).toBe("ok");
  });

  it("NEGATIVE control — doctor adds no coverage check when no privacy filter is configured", async () => {
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      dependencyProbe: async () => false
    });
    expect(result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns")).toBeUndefined();
  });

  it("doctor — the coverage check is absent when the vault is unreadable", async () => {
    const result = await runDoctor({
      vault: path.join(root, "missing"),
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: ["public.md"],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check).toBeUndefined();
  });

  it("doctor — the coverage check is absent when the filter configuration is invalid", async () => {
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: ["   "],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check).toBeUndefined();
    const privacy = result.checks.find((candidate) => candidate.id === "privacy");
    expect(privacy?.status).toBe("error");
  });

  it("doctor — the coverage check is unverified when the inventory cannot be completed", async () => {
    // A tree deeper than the walk bound makes the exact inventory incomplete — the same
    // branch an unreadable subtree or an oversized vault reaches.
    const segments = Array.from({ length: 70 }, () => "d");
    await fs.mkdir(path.join(root, ...segments), { recursive: true });
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: ["missing/**"],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check?.status).toBe("unverified");
    expect(check?.required).toBe(false);
    expect(check?.detail).toContain("Markdown inventory is incomplete");
    // D-14 — the hint names the underlying failure instead of prescribing the envelope.
    expect(check?.hint).not.toContain("bounded listing envelope");
  });

  it("doctor — the active-filter diagnostic counts the patterns the Vault applies (D-13)", async () => {
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: ["public.md", "   "],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy");
    expect(check?.status).toBe("ok");
    expect(check?.detail).toBe("1 exclude-glob denylist · 0 read-path allowlist pattern(s)");
  });

  it("doctor — a pattern that targets only non-markdown files is explained (M4-28 / E2-22)", async () => {
    await fs.writeFile(path.join(root, "contract.pdf"), "%PDF-1.4\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: ["**/*.pdf"],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("ends in a non-markdown extension");
    // A pattern that could match a note but matches none is reported with the typo reason.
    const typo = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: ["missing/**"],
      dependencyProbe: async () => false
    });
    const typoCheck = typo.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(typoCheck?.detail).toContain("check the pattern for a typo");
    expect(typoCheck?.detail).not.toContain("ends in a non-markdown extension");
  });

  it("doctor — a --read-paths pattern whose notes are all excluded is reported (M4-29)", async () => {
    await fs.mkdir(path.join(root, "private"), { recursive: true });
    await fs.writeFile(path.join(root, "private", "secret.md"), "# secret\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      readPaths: ["private/**"],
      excludeGlobs: ["private/**"],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("--read-paths");
    expect(check?.detail).toContain("every matching markdown note is excluded by --exclude-glob");
  });
});
