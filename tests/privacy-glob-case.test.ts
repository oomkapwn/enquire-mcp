// GLM-02 remainder — the privacy pattern registry (variant A). `--exclude-glob` is a
// denylist: on a case-insensitive volume the filesystem itself resolves `personal/` and
// `Personal/` to the same directory, so a pattern that differs only by case must hide the
// note. `--read-paths` is an allowlist and keeps the case-sensitive comparison, so a
// mis-cased allowlist pattern admits nothing — both directions stay fail-closed. The
// shared matcher in `src/wildcard-match.ts` is untouched, so DQL `LIKE` keeps its own
// case-insensitive contract.
//
// These registrations pin the boundary through the public `Vault` / `runDoctor` surface.
// The denylist fold is `String.prototype.toLowerCase()` per code point on BOTH sides after
// NFC normalization, so an ordinary case variant of a path is hidden; it is not Unicode full
// case folding, so a character whose full case folding differs from its lowercase mapping
// still does not match (documented in `SECURITY.md`).

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { Vault } from "../src/vault.js";
import { compileGlobTokens, compileLikeTokens, matchWildcardTokens } from "../src/wildcard-match.js";

describe("privacy glob case registry (GLM-02 remainder, variant A)", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "enquire-privacy-case-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("denylist — a lower-cased --exclude-glob hides a note that differs only by case", async () => {
    await fs.mkdir(path.join(root, "Personal", "Inbox"), { recursive: true });
    await fs.writeFile(path.join(root, "Personal", "Inbox", "x.md"), "# secret\n");
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const vault = new Vault(root, { excludeGlobs: ["personal/**"] });
    await vault.ensureExists();
    expect(vault.isExcluded("Personal/Inbox/x.md")).toBe(true);
    expect(vault.exclusionReason("Personal/Inbox/x.md")).toBe("--exclude-glob denylist");
    const listed = await vault.listMarkdown();
    expect(listed.map((entry) => entry.relPath)).toEqual(["public.md"]);
    await expect(vault.readNote("Personal/Inbox/x.md")).rejects.toThrow(/--exclude-glob denylist/);
  });

  it("NEGATIVE control — a --read-paths allowlist stays case-sensitive", async () => {
    await fs.mkdir(path.join(root, "notes"), { recursive: true });
    await fs.writeFile(path.join(root, "notes", "x.md"), "# note\n");
    const vault = new Vault(root, { readPaths: ["Notes/**"] });
    await vault.ensureExists();
    expect(vault.isExcluded("notes/x.md")).toBe(true);
    const reason = vault.exclusionReason("notes/x.md");
    expect(reason).toBe("--read-paths allowlist (path doesn't match any allow-glob)");
    const listed = await vault.listMarkdown();
    expect(listed.map((entry) => entry.relPath)).toEqual([]);
  });

  it("NEGATIVE control — the folded denylist still respects segment boundaries", () => {
    const vault = new Vault(root, { excludeGlobs: ["private/**"] });
    expect(vault.isExcluded("Private/Inbox/x.md")).toBe(true);
    expect(vault.isExcluded("PrivateWork/x.md")).toBe(false);
    expect(vault.isExcluded("Work/private.md")).toBe(false);
    expect(vault.isExcluded("public.md")).toBe(false);
  });

  it("NEGATIVE control — the shared matcher stays case-sensitive, so DQL LIKE is unchanged", () => {
    const tokens = compileGlobTokens("private/**");
    expect(matchWildcardTokens(tokens, "Private/x.md")).toBe(false);
    expect(matchWildcardTokens(tokens, "private/x.md")).toBe(true);
    const like = compileLikeTokens("Dr*ft");
    expect(matchWildcardTokens(like, "draft", { caseInsensitive: true })).toBe(true);
    expect(matchWildcardTokens(like, "draft")).toBe(false);
  });

  it("doctor — a denylist pattern that differs only by case counts as matched", async () => {
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      excludeGlobs: ["PUBLIC.md"],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check?.status).toBe("ok");
  });

  it("doctor — a --read-paths pattern that differs only by case is still unmatched", async () => {
    await fs.writeFile(path.join(root, "public.md"), "# public\n");
    const result = await runDoctor({
      vault: root,
      tier: "basic",
      modelCacheRoot: root,
      readPaths: ["PUBLIC.md"],
      dependencyProbe: async () => false
    });
    const check = result.checks.find((candidate) => candidate.id === "privacy:unmatched-patterns");
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("--read-paths");
  });
});
