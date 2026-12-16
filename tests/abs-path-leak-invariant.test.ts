// v3.10.0-rc.49 — ABS-PATH-LEAK INVENTORY INVARIANT (P0 structural defense).
//
// Closes the abs-path information-disclosure class at the apparatus level. rc.45
// added `Vault.sanitizeFsError` and wired it into 3 read sinks (readFile,
// readBinaryFile, stat) — and CLAIMED the class was closed "at the SOURCE every
// caller funnels through". The rc45-48 re-audit proved that FALSE: the write path
// (writeNote/renameFile/appendNote — HIGH) and readNote (the primary read funnel —
// MEDIUM) still threw RAW fs errors embedding the host's absolute vault/home path,
// reaching any bearer-token serve-http client as the tool's isError text. Classic
// "audit-driven fix recurs its own class in the next surface" (cf. rc.40/rc.41).
//
// WHY THE GATES MISSED IT: the CI apparatus is drift/claim-driven; it has no lens
// for "does a thrown error reaching an MCP client embed an absolute path?". rc.45
// was an INSTANCE fix (3 named sinks); nothing enforced completeness.
//
// This invariant converts "did we sanitize every fs sink?" (recursion-prone) into
// a self-checking gate: every raw `fs.<sink>(` in src/vault.ts must sit in a method
// that also references `sanitizeFsError` (the *Safe wrappers and the inline
// try/catch methods both satisfy this), OR carry an explicit `abs-path-safe`
// exemption marker for a genuinely non-client-reachable / error-swallowed site.
// A NEW unsanitized fs sink fails CI — the next surface cannot escape.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { replaceExactly } from "./helpers/exact-source-mutation.js";

const repoRoot = path.resolve(__dirname, "..");

// The fs ops that can throw a raw Error embedding the absolute path. `realpath` is
// INCLUDED — rc.49 found resolveSafePath's realpath leaked ENOTDIR with the abs path,
// and rc.23 found mutation-target lstat probes swallowed every error as "absent".
// chmod stays excluded; `.catch`-guarded read-only probes are skipped explicitly.
const SINK = /\bfs\.(stat|lstat|realpath|readFile|writeFile|mkdir|open|rename|link|copyFile|unlink|readdir)\(/;
// A class member at exactly 2-space indent. Control-flow keywords at that indent
// (`if (`, `for (`, …) are NOT methods — exclude them so block bodies aren't
// mis-attributed.
const METHOD_SIG =
  /^ {2}(?:public |private |protected |static |readonly |async |get |set )*[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\(/;
const CONTROL_KW = new Set(["if", "for", "while", "switch", "catch", "return", "await", "throw", "else", "do", "with"]);
const EXEMPT = /abs-path-safe/; // documented marker for a non-leaking / swallowed sink

type Method = { name: string; start: number; lines: string[] };

/** The `Vault` class body only — module-level helpers (walk/walkAnyExt) are
 *  separately safe (they swallow readdir errors + `.catch`-guard probes) and
 *  can't use `this.sanitizeFsError`, so they're out of scope for this invariant. */
function vaultClassBody(src: string): { body: string; offset: number } {
  const start = src.indexOf("export class Vault");
  const afterClass = src.slice(start).search(/\n(?:export )?(?:async )?function /);
  const end = afterClass < 0 ? src.length : start + afterClass;
  const offset = src.slice(0, start).split("\n").length - 1; // line number of class start (0-based)
  return { body: src.slice(start, end), offset };
}

/** Split a TS class source into its 2-space-indent member bodies. */
function splitMethods(src: string): Method[] {
  const lines = src.split("\n");
  const methods: Method[] = [];
  let cur: Method | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const name = /^ {2}(?:[a-z]+ )*([A-Za-z_$][\w$]*)\s*[(<]/.exec(line)?.[1];
    if (METHOD_SIG.test(line) && name && !CONTROL_KW.has(name)) {
      if (cur) methods.push(cur);
      cur = { name, start: i + 1, lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) methods.push(cur);
  return methods;
}

/**
 * Pure detector — returns the names+lines of methods that contain a RAW (non-
 * `.catch`-guarded) fs sink but neither reference `sanitizeFsError` nor an
 * `abs-path-safe` exemption marker. Exported shape lets the NEGATIVE control
 * prove it isn't vacuous.
 */
function findUnsanitizedFsSinks(src: string): Array<{ method: string; line: number; code: string }> {
  const out: Array<{ method: string; line: number; code: string }> = [];
  const { body: classBody, offset } = vaultClassBody(src);
  for (const m of splitMethods(classBody)) {
    const body = m.lines.join("\n");
    const sanitizes = body.includes("sanitizeFsError") || EXEMPT.test(body);
    if (sanitizes) continue;
    for (let j = 0; j < m.lines.length; j++) {
      const raw = m.lines[j] ?? "";
      // Strip line-comments + skip block-comment lines so a `fs.x(` inside a
      // TSDoc/`//` comment isn't mistaken for a real sink.
      const code = raw.split("//")[0] ?? "";
      if (raw.trimStart().startsWith("*") || raw.trimStart().startsWith("/*")) continue;
      if (SINK.test(code) && !code.includes(".catch(")) {
        out.push({ method: m.name, line: offset + m.start + j, code: raw.trim() });
      }
    }
  }
  return out;
}

function methodBody(src: string, name: string): string {
  const method = splitMethods(vaultClassBody(src).body).find((candidate) => candidate.name === name);
  return method?.lines.join("\n") ?? "";
}

function mutationLeafProbeProblems(src: string): string[] {
  const problems: string[] = [];
  const lstat = methodBody(src, "lstatIfExistsSafe");
  if (
    !lstat.includes("await fs.lstat(p)") ||
    !lstat.includes('err.code === "ENOENT"') ||
    !lstat.includes("throw this.sanitizeFsError(err)") ||
    lstat.includes(".catch(") ||
    lstat.includes('err.code === "ENOTDIR"')
  ) {
    problems.push("lstatIfExistsSafe must return missing only for ENOENT and sanitize every other error");
  }

  const assertLeaf = methodBody(src, "assertMutationLeafNotSymlink");
  if (!assertLeaf.includes("await this.lstatIfExistsSafe(p)") || !assertLeaf.includes(".isSymbolicLink()")) {
    problems.push("mutation leaf assertion must route through the fail-closed lstat helper");
  }

  const requiredCalls = new Map([
    ["writeNoteContent", 3],
    ["canonicalRenameDestinationRelPublic", 1],
    ["renameFile", 1]
  ]);
  for (const [name, minimum] of requiredCalls) {
    const body = methodBody(src, name);
    const calls = body.match(/\bassertMutationLeafNotSymlink\(/g)?.length ?? 0;
    if (calls < minimum || body.includes("fs.lstat(")) {
      problems.push(`${name} must use the mutation leaf assertion at every required phase`);
    }
  }
  if (
    !methodBody(src, "writeNote").includes(
      "return this.writeNoteContent(relPath, content, { overwrite: opts.overwrite })"
    ) ||
    methodBody(src, "writeNote").includes("rollbackRecovery")
  ) {
    problems.push("writeNote must remain a thin delegate to the shared guarded write core");
  }
  if (
    !methodBody(src, "restoreFileBytesPublic").includes(
      "return this.writeNoteContent(relPath, content, { overwrite: opts.exclusive !== true })"
    )
  ) {
    problems.push(
      "binary rollback must remain a delegate to the shared guarded write core, overwriting unless the caller demands exclusive recreation"
    );
  }
  if (!methodBody(src, "renameFile").includes("canonicalRenameDestinationRelPublic(toAbs)")) {
    problems.push("renameFile must use the operation-aware canonical destination preflight");
  }
  return problems;
}

function appendIdentityProblems(src: string): string[] {
  const problems: string[] = [];
  const append = methodBody(src, "appendNote");
  const descriptorStats = append.match(/\b(?:identityHandle|handle|validationHandle)\.stat\(\)/g)?.length ?? 0;
  if (
    !append.includes("const initialType = await this.lstatIfExistsSafe(initialAbs)") ||
    !append.includes("initialType && !initialType.isFile()") ||
    !append.includes("fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK") ||
    !append.includes("const identityHandle = await this.openSafe(initialAbs, appendFlags)") ||
    !append.includes("initialStat = await identityHandle.stat()") ||
    !append.includes("const lockKey = appendIdentityKey(initialStat)") ||
    !append.includes("appendIdentityKey(before) !== lockKey") ||
    !append.includes("appendIdentityKey(pathIdentity) !== appendIdentityKey(before)") ||
    descriptorStats < 3
  ) {
    problems.push(
      "append must preflight type without identity, open nonblocking and use descriptor stats for every identity decision"
    );
  }
  if (
    append.includes("this.statSafe(initialAbs)") ||
    append.includes("this.statSafe(realAfterOpen)") ||
    /\b(?:before|pathIdentity)\.dev\b/.test(append)
  ) {
    problems.push("append identity must not compare path stat with descriptor stat or bypass appendIdentityKey");
  }
  return problems;
}

describe("abs-path-leak inventory invariant (rc.49)", () => {
  it("every raw fs sink in src/vault.ts sits in a sanitizing (or exempt) method", () => {
    const src = readFileSync(path.join(repoRoot, "src/vault.ts"), "utf8");
    const offenders = findUnsanitizedFsSinks(src);
    const detail = offenders.map((o) => `  ${o.method}() @vault.ts:${o.line}  ${o.code}`).join("\n");
    expect(
      offenders,
      `Raw fs sinks not funnelled through sanitizeFsError (leak the host abs path):\n${detail}`
    ).toEqual([]);
    expect(mutationLeafProbeProblems(src)).toEqual([]);
    expect(appendIdentityProblems(src)).toEqual([]);
  });

  it("detector flags a raw sink in a non-sanitizing method (NEGATIVE control)", () => {
    const bad = `export class Vault {\n  async leaky(p) {\n    return await fs.readFile(p, "utf8");\n  }\n}`;
    expect(findUnsanitizedFsSinks(bad)).toHaveLength(1);
    // A method that sanitizes is NOT flagged.
    const good = `export class Vault {\n  async safe(p) {\n    try { return await fs.readFile(p); } catch (e) { throw this.sanitizeFsError(e); }\n  }\n}`;
    expect(findUnsanitizedFsSinks(good)).toHaveLength(0);
    // A \`.catch\`-guarded probe is NOT flagged (it swallows the error).
    const probe = `export class Vault {\n  async probe(p) {\n    return await fs.lstat(p).catch(() => null) ?? (await fs.stat(p).catch(() => null));\n  }\n}`;
    expect(findUnsanitizedFsSinks(probe)).toHaveLength(0);
    // An explicit exemption marker suppresses the flag.
    const exempt = `export class Vault {\n  async internal(p) {\n    // abs-path-safe(rc.49): startup-only\n    return await fs.mkdir(p, { recursive: true });\n  }\n}`;
    expect(findUnsanitizedFsSinks(exempt)).toHaveLength(0);

    const realVault = readFileSync(path.join(repoRoot, "src/vault.ts"), "utf8");
    const lstatHelper = methodBody(realVault, "lstatIfExistsSafe");
    const failOpenHelper = replaceExactly(lstatHelper, "throw this.sanitizeFsError(err);", "return null;");
    expect(mutationLeafProbeProblems(replaceExactly(realVault, lstatHelper, failOpenHelper))).toContain(
      "lstatIfExistsSafe must return missing only for ENOENT and sanitize every other error"
    );
    const rawWriteProbe = replaceExactly(
      realVault,
      'await this.assertMutationLeafNotSymlink(abs, "write");',
      "await fs.lstat(abs).catch(() => null);",
      3
    );
    expect(mutationLeafProbeProblems(rawWriteProbe)).toContain(
      "writeNoteContent must use the mutation leaf assertion at every required phase"
    );
    const writeDelegateBypass = replaceExactly(
      realVault,
      "return this.writeNoteContent(relPath, content, { overwrite: opts.overwrite });",
      "return this.writeNoteContent(relPath, content, opts);"
    );
    expect(mutationLeafProbeProblems(writeDelegateBypass)).toContain(
      "writeNote must remain a thin delegate to the shared guarded write core"
    );
    const rollbackDelegateBypass = replaceExactly(
      realVault,
      "return this.writeNoteContent(relPath, content, { overwrite: opts.exclusive !== true });",
      "return this.writeNoteContent(relPath, content, { overwrite: false });"
    );
    expect(mutationLeafProbeProblems(rollbackDelegateBypass)).toContain(
      "binary rollback must remain a delegate to the shared guarded write core, overwriting unless the caller demands exclusive recreation"
    );

    const appendBody = methodBody(realVault, "appendNote");
    const pathStatIdentity = replaceExactly(
      appendBody,
      "initialStat = await identityHandle.stat();",
      "initialStat = await this.statSafe(initialAbs);"
    );
    expect(appendIdentityProblems(replaceExactly(realVault, appendBody, pathStatIdentity))).toContain(
      "append must preflight type without identity, open nonblocking and use descriptor stats for every identity decision"
    );
    const blockingSpecialFileOpen = replaceExactly(
      appendBody,
      "fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK",
      "fsConstants.O_NOFOLLOW"
    );
    expect(appendIdentityProblems(replaceExactly(realVault, appendBody, blockingSpecialFileOpen))).toContain(
      "append must preflight type without identity, open nonblocking and use descriptor stats for every identity decision"
    );
  });
});
