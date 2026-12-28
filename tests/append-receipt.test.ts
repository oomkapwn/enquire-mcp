// A2-01: change the name between the last identity check and the append, not
// on a timer. Exercise the real tool, descriptor writes and recovery files.
import { promises as fs, constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FtsIndex, syncFtsIndex } from "../src/fts5.js";
import { appendToNote } from "../src/tools/index.js";
import { Vault } from "../src/vault.js";

const note = "Journal/Note.md";
const addition = "\n\nappended line";
let root: string;
let target: string;
let vault: Vault;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-append-receipt-")));
  target = path.join(root, note);
  await fs.mkdir(path.dirname(target));
  await fs.writeFile(target, "ORIGINAL");
  vault = new Vault(root, { enableWrite: true });
  await vault.ensureExists();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function replaceNote(text = "REPLACEMENT"): Promise<void> {
  const staged = path.join(root, "Journal", ".external-writer.tmp");
  await fs.writeFile(staged, text);
  await fs.rename(staged, target);
}

// As in write.test.ts, intercept only Vault's own opens. The identity, writer
// and validation handles are the first three write-mode opens of this file.
async function appendWithWriter(
  action: () => Promise<void>,
  timing: "after validation" | "after write" = "after validation",
  args: { content: string; separator?: string } = { content: "appended line" },
  onCopyClose?: (file: string) => Promise<void>
): Promise<Record<string, unknown>> {
  const internals = vault as unknown as {
    openSafe(p: string, flags: string | number, mode?: number): Promise<FileHandle>;
  };
  const openSafe = internals.openSafe.bind(vault);
  let writeOpens = 0;
  const writer = vi.fn(action);
  const spy = vi.spyOn(internals, "openSafe").mockImplementation(async (p, flags, mode) => {
    const handle = await openSafe(p, flags, mode);
    if (flags === "wx" && onCopyClose && p.startsWith(path.join(root, ".enquire-rollback") + path.sep)) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await onCopyClose(p);
      };
    }
    if (p !== target || typeof flags !== "number" || !(flags & fsConstants.O_WRONLY)) return handle;
    writeOpens++;
    if (writeOpens === 3 && timing === "after validation") {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await writer();
      };
    }
    if (writeOpens === 2 && timing === "after write") {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (...params) => {
        await write(...params);
        await writer();
      };
    }
    return handle;
  });
  try {
    const result = await appendToNote(vault, { path: note, ...args });
    expect(writer, "the injection must run exactly once").toHaveBeenCalledTimes(1);
    return result;
  } finally {
    spy.mockRestore();
  }
}

async function expectRecovered(result: Record<string, unknown>, bytes = addition): Promise<string> {
  expect(result).toMatchObject({ path: note, outcome: "indeterminate", reason: expect.any(String) });
  expect(result).not.toHaveProperty("mtime");
  expect(result).not.toHaveProperty("appended_bytes");
  expect(result).not.toHaveProperty("recovery_error");
  const rel = result.recovery_path;
  expect(rel).toMatch(/^\.enquire-rollback\/[0-9a-f]{32}\/Note\.md$/u);
  expect(await fs.readFile(path.join(root, String(rel)))).toEqual(Buffer.from(bytes));
  return String(rel);
}

describe("append receipt (A2-01)", () => {
  it("POSITIVE control — an addition lost to a replaced file is never reported as appended", async () => {
    const result = await appendWithWriter(replaceNote);
    expect(await fs.readFile(target, "utf8")).toBe("REPLACEMENT");
    expect(
      result.appended_bytes,
      "append reported success (appended_bytes) for bytes that are not in the current file"
    ).toBeUndefined();
    await expectRecovered(result);
    expect(await fs.readdir(path.dirname(target))).toEqual(["Note.md"]);
  });

  it("checks identity even when the replacing file has exactly the expected bytes", async () => {
    const result = await appendWithWriter(() => replaceNote(`ORIGINAL${addition}`));
    expect(await fs.readFile(target, "utf8")).toBe(`ORIGINAL${addition}`);
    await expectRecovered(result);
  });

  it("checks the bytes even when a same-size overwrite keeps the inode", async () => {
    const changed = `ORIGINAL${addition.replace("line", "edit")}`;
    const result = await appendWithWriter(() => fs.writeFile(target, changed), "after write");
    expect(await fs.readFile(target, "utf8")).toBe(changed);
    await expectRecovered(result);
  });

  it("keeps just the addition when the writer moves the note away without replacing it", async () => {
    const moved = path.join(root, "Moved.md");
    const args = { content: "запись", separator: "\n" };
    const result = await appendWithWriter(() => fs.rename(target, moved), "after validation", args);
    expect(await fs.readFile(moved, "utf8")).toBe("ORIGINAL\nзапись");
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    await expectRecovered(result, "\nзапись");
  });

  it("NEGATIVE control — an addition that stays in the current file keeps the ordinary receipt", async () => {
    const result = await appendWithWriter(async () => {});
    expect(result).toEqual({ path: note, mtime: expect.any(String), appended_bytes: Buffer.byteLength(addition) });
    expect(new Date(String(result.mtime)).toISOString()).toBe(result.mtime);
    expect(await fs.readFile(target, "utf8")).toBe(`ORIGINAL${addition}`);
    await expect(fs.stat(path.join(root, ".enquire-rollback"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("NEGATIVE control — an empty addition to an unchanged file needs no recovery", async () => {
    const result = await appendToNote(vault, { path: note, content: "", separator: "" });
    expect(result).toEqual({ path: note, mtime: expect.any(String), appended_bytes: 0 });
    expect(await fs.readFile(target, "utf8")).toBe("ORIGINAL");
    await expect(fs.stat(path.join(root, ".enquire-rollback"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("saves under restrictive filters but does not expose the copy even without those filters", async () => {
    const unrestricted = vault;
    vault = new Vault(root, { enableWrite: true, readPaths: ["Journal/**"], excludeGlobs: [".enquire-rollback/**"] });
    const rel = await expectRecovered(await appendWithWriter(replaceNote));
    for (const reader of [vault, unrestricted]) {
      expect((await reader.listMarkdown()).map((entry) => entry.relPath)).toEqual([note]);
      await expect(reader.readNote(rel)).rejects.toThrow();
      await expect(reader.readNote(path.join(root, rel))).rejects.toThrow();
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-append-fts-"));
    const index = new FtsIndex({ file: path.join(dir, "index.fts5.db"), vaultRoot: root });
    try {
      await index.open();
      await syncFtsIndex(unrestricted, index, { mode: "strict" });
      expect(index.search("replacement").map((hit) => hit.rel_path)).toEqual([note]);
      expect(index.search("appended")).toEqual([]);
    } finally {
      index.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("HOSTILE control — never claim recovery on a failed close, corrupted bytes or a planted root", async () => {
    const failures = [
      async (file: string) => {
        throw new Error(`delayed I/O failure: ${file}`);
      },
      async (file: string) => fs.writeFile(file, addition.replace("line", "edit"))
    ];
    for (const failure of failures) {
      const onClose = vi.fn(failure);
      const result = await appendWithWriter(replaceNote, "after validation", undefined, onClose);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ outcome: "indeterminate", recovery_error: expect.any(String) });
      expect(result).not.toHaveProperty("recovery_path");
      expect(result).not.toHaveProperty("appended_bytes");
      expect(JSON.stringify(result)).not.toContain(root);
    }
    await fs.rename(path.join(root, ".enquire-rollback"), path.join(root, ".previous"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-append-receipt-outside-"));
    try {
      const kind = process.platform === "win32" ? "junction" : "dir";
      await fs.symlink(outside, path.join(root, ".enquire-rollback"), kind);
      const result = await appendWithWriter(replaceNote);
      expect(result).toMatchObject({ path: note, outcome: "indeterminate", recovery_error: expect.any(String) });
      expect(result).not.toHaveProperty("appended_bytes");
      expect(result).not.toHaveProperty("mtime");
      expect(result).not.toHaveProperty("recovery_path");
      expect(JSON.stringify(result)).not.toContain(root);
      expect(JSON.stringify(result)).not.toContain(outside);
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
