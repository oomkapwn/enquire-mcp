// v3.11.6-rc.20 (external audit L-1) + rc.21 (rc.20 re-sweep F2) — script CLI
// entrypoint guards must survive BOTH a checkout path with a SPACE and a
// SYMLINKED invocation path.
//
// L-1 (rc.20): `check-audit.mjs` / `scope-completeness-audit.mjs` compared
// `import.meta.url` with a RAW `` `file://${process.argv[1]}` `` string. A space
// is percent-encoded in `import.meta.url` (`%20`) but literal in `process.argv[1]`,
// so the compare was false in any path with a space — the gate silently no-op'd
// (exit 0, no audit): a false-green in a local/prepublish run.
//
// F2 (rc.21): the L-1 fix replaced the raw form with `path.resolve(...)` on both
// sides. `path.resolve` normalizes `.`/`..`/separators + the space but does NOT
// resolve SYMLINKS — so under a symlinked checkout (macOS `/tmp`→`/private/tmp`,
// a symlinked repo) the two spellings still differ and the gate silently skips.
// A latent recursion of L-1, and a false-green AUDIT gate is exactly what L-1 was.
//
// The class is closed by routing EVERY script through ONE shared realpath-both-
// sides guard — `scripts/lib/entrypoint.mjs` (mirrors src/index.ts). This
// invariant forbids (a) the raw-URL form and (b) any hand-rolled symlink-weak
// inline guard (argv[1] compared to import.meta.url WITHOUT realpath), pins the
// shared helper to the realpath form, and proves behaviorally that the realpath
// guard fires through a symlink while the `path.resolve` form silently skips.
//
// C10 / M4-09 (2026-12): the line detector (b) needs every token on ONE line, so it
// missed the three hand-rolled guards that stayed in the tree — the `SCRIPT_PATH`
// compare in `check-version-consistency.mjs` and `sync-version.mjs`, and the
// `invokedPath` compare in `render-social-preview.mjs`. The file-level detector (c)
// reads whole statements and follows constants on both sides, and a second behavioral
// test runs the REAL `check-version-consistency.mjs` through a symlinked directory:
// on the unmodified tree that gate exits 0 without a single line of output.

import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const scriptsDir = path.resolve(__dirname, "../scripts");

/** Strip `//` line comments + block comments so a documented mention of a broken
 *  pattern (e.g. inside a fix's explanatory comment) isn't a false offender. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

// (a) the raw `file://${process.argv[1]}` template compare (the L-1 bug).
const RAW_URL_GUARD = /file:\/\/\$\{\s*process\.argv\[1\]\s*\}/;
// (b) an inline entrypoint compare of process.argv[1] against this module's URL
//     that does NOT go through realpath (the F2 symlink-weak form). Matches a
//     single line holding both `process.argv[1]` and an `import.meta.url` /
//     `fileURLToPath` / `__filename` token joined by `===`.
function isSymlinkWeakGuardLine(line: string): boolean {
  if (!/process\.argv\[1\]/.test(line)) return false;
  if (!/===/.test(line)) return false;
  if (!/(import\.meta\.url|fileURLToPath|__filename)/.test(line)) return false;
  return !/realpath/i.test(line);
}

// (c) the same compare when its tokens are NOT on one line: a statement (any layout,
//     comment-stripped) that compares the invocation path — `process.argv[1]` itself or
//     an identifier declared from it — with this module's own path — `import.meta.url`,
//     `__filename`, `fileURLToPath(import.meta.url)` or an identifier declared from
//     those — and holds neither `realpath` nor the shared `isEntrypoint`. Constants are
//     followed on both sides, alias chains included. Accepted over-flag: an unrelated
//     comparison that merely shares a statement with an argv[1] read and a self-path
//     mention; an entrypoint guard errs toward flagging.
const ARGV1_TOKEN = /\bprocess\.argv\[1\]/;
const SELF_PATH_TOKEN = /\b(?:import\.meta\.url|__filename)\b|\bfileURLToPath\s*\(\s*import\.meta\.url\s*\)/;
const COMPARISON_TOKEN = /===|!==|==|!=/;
const IDENTIFIER_TOKEN = /[A-Za-z_$][\w$]*/g;
const REALPATH_OR_DELEGATION_TOKEN = /realpath|isEntrypoint/i;

function identifiersIn(text: string): string[] {
  return [...text.matchAll(IDENTIFIER_TOKEN)].map((match) => match[0]);
}

/** Split a `const`/`let`/`var` declaration list at the commas that separate its declarators. */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") depth -= 1;
    else if (character === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Identifiers whose declaration initializer is seeded by `seeds`, directly or through
 * another identifier already derived this way.
 */
function identifiersDerivedFrom(code: string, seeds: (initializer: string) => boolean): Set<string> {
  const bindings: { initializer: string; name: string }[] = [];
  for (const declaration of code.matchAll(/\b(?:const|let|var)\s+([^;]+);/g)) {
    for (const declarator of splitTopLevelCommas(declaration[1] ?? "")) {
      const binding = /^\s*([A-Za-z_$][\w$]*)\s*=\s*([\s\S]*)$/.exec(declarator);
      if (binding) bindings.push({ initializer: binding[2] ?? "", name: binding[1] ?? "" });
    }
  }
  const names = new Set<string>();
  for (let pass = 0; pass <= bindings.length; pass += 1) {
    let grew = false;
    for (const { initializer, name } of bindings) {
      if (names.has(name)) continue;
      if (!seeds(initializer) && !identifiersIn(initializer).some((identifier) => names.has(identifier))) continue;
      names.add(name);
      grew = true;
    }
    if (!grew) break;
  }
  return names;
}

/** The statements of a script that compare the invocation path with the module's own path. */
function handRolledEntrypointGuards(code: string): string[] {
  const fromArgv1 = identifiersDerivedFrom(code, (initializer) => ARGV1_TOKEN.test(initializer));
  const fromSelfPath = identifiersDerivedFrom(code, (initializer) => SELF_PATH_TOKEN.test(initializer));
  const guards: string[] = [];
  for (const statement of code.split(/[;{}]/)) {
    if (!COMPARISON_TOKEN.test(statement) || REALPATH_OR_DELEGATION_TOKEN.test(statement)) continue;
    const identifiers = identifiersIn(statement);
    const readsInvocation = ARGV1_TOKEN.test(statement) || identifiers.some((identifier) => fromArgv1.has(identifier));
    const referencesSelfPath =
      SELF_PATH_TOKEN.test(statement) || identifiers.some((identifier) => fromSelfPath.has(identifier));
    if (readsInvocation && referencesSelfPath) guards.push(statement.trim());
  }
  return guards;
}

// The raw literal, assembled so `${` never appears in a plain string (biome's
// noTemplateCurlyInString would flag it). `CURLY` = the two chars `$` + `{`.
const CURLY = `$${"{"}`;
const RAW_LITERAL = `file://${CURLY}process.argv[1]}`;

/** The `.mjs` files directly inside a directory. */
async function scriptFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(directory)) {
    if (entry.endsWith(".mjs")) files.push(path.join(directory, entry));
  }
  return files;
}

describe("script CLI entrypoint-guard invariant (audit L-1 rc.20 + F2 rc.21)", () => {
  it("no scripts/*.mjs uses the raw file-URL + process.argv[1] compare (POSITIVE, L-1)", async () => {
    const files = (await fs.readdir(scriptsDir)).filter((f) => f.endsWith(".mjs"));
    expect(files.length, "sanity: scripts/ has .mjs files").toBeGreaterThan(5);
    const offenders: string[] = [];
    for (const f of files) {
      const code = stripComments(await fs.readFile(path.join(scriptsDir, f), "utf8"));
      if (RAW_URL_GUARD.test(code)) offenders.push(f);
    }
    expect(
      offenders,
      `route the entrypoint guard through scripts/lib/entrypoint.mjs:\n${offenders.join("\n")}`
    ).toEqual([]);
  });

  it("no scripts/*.mjs hand-rolls a symlink-weak inline entrypoint guard (POSITIVE, F2)", async () => {
    const files = (await fs.readdir(scriptsDir)).filter((f) => f.endsWith(".mjs"));
    const offenders: string[] = [];
    for (const f of files) {
      const code = stripComments(await fs.readFile(path.join(scriptsDir, f), "utf8"));
      for (const line of code.split("\n")) {
        if (isSymlinkWeakGuardLine(line)) offenders.push(`${f}: ${line.trim()}`);
      }
    }
    expect(
      offenders,
      `compare argv[1] to import.meta.url via realpath (use isEntrypoint(import.meta.url)); path.resolve is symlink-blind:\n${offenders.join(
        "\n"
      )}`
    ).toEqual([]);
  });

  it("no script hand-rolls a symlink-weak guard via a constant or across lines (POSITIVE, C10 / M4-09)", async () => {
    const files = [...(await scriptFiles(scriptsDir)), ...(await scriptFiles(path.join(scriptsDir, "lib")))];
    const offenders: string[] = [];
    for (const file of files) {
      const code = stripComments(await fs.readFile(file, "utf8"));
      for (const guard of handRolledEntrypointGuards(code))
        offenders.push(`${path.relative(scriptsDir, file)}: ${guard}`);
    }
    expect(
      offenders,
      `route the entrypoint guard through scripts/lib/entrypoint.mjs (isEntrypoint(import.meta.url)); path.resolve is symlink-blind:\n${offenders.join(
        "\n"
      )}`
    ).toEqual([]);
  });

  it("the shared scripts/lib/entrypoint.mjs guard realpaths BOTH sides (STRUCTURAL)", async () => {
    const helper = await fs.readFile(path.join(scriptsDir, "lib", "entrypoint.mjs"), "utf8");
    expect(helper, "helper must export isEntrypoint").toMatch(/export function isEntrypoint/);
    // realpathSync applied to process.argv[1] AND to the fileURLToPath(importMetaUrl).
    expect(helper).toMatch(/realpathSync\(\s*process\.argv\[1\]\s*\)/);
    expect(helper).toMatch(/realpathSync\(\s*fileURLToPath\(/);
  });

  it("NEGATIVE control — detectors fire on the weak forms and NOT on the realpath/delegating forms", () => {
    // raw-URL detector
    expect(RAW_URL_GUARD.test(`if (import.meta.url === \`${RAW_LITERAL}\`) main();`)).toBe(true);
    expect(RAW_URL_GUARD.test("if (isEntrypoint(import.meta.url)) main();")).toBe(false);
    // symlink-weak detector
    expect(
      isSymlinkWeakGuardLine(
        "process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))"
      )
    ).toBe(true);
    expect(isSymlinkWeakGuardLine("process.argv[1] && path.resolve(process.argv[1]) === __filename")).toBe(true);
    // the realpath form and the delegating form are NOT weak
    expect(
      isSymlinkWeakGuardLine("realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))")
    ).toBe(false);
    expect(isSymlinkWeakGuardLine("if (isEntrypoint(import.meta.url)) {")).toBe(false);
    // an unrelated argv[2] read that merely mentions import.meta.url elsewhere isn't a guard
    expect(isSymlinkWeakGuardLine("const target = resolve(repoRoot, process.argv[2] ?? 'x')")).toBe(false);
    // the stripper removes a comment that merely MENTIONS the raw pattern
    expect(RAW_URL_GUARD.test(stripComments(`  // beware \`${RAW_LITERAL}\` breaks on spaces`))).toBe(false);
  });

  it("NEGATIVE control — the file-level detector fires on the weak forms only", () => {
    const source = (...lines: string[]): string => lines.join("\n");
    const selfPath = "const SCRIPT_PATH = fileURLToPath(import.meta.url);";
    const repoRoot = 'const ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");';
    const splitCompare =
      "if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) process.exitCode = await main()";
    const invokedPath = 'const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";';
    const invokedCompare = "if (invokedPath === fileURLToPath(import.meta.url))";
    // the shapes that stayed in the tree: the self path or the invocation path through a constant
    const throughSelfConstant = handRolledEntrypointGuards(source(selfPath, repoRoot, `${splitCompare};`));
    expect(throughSelfConstant).toEqual([splitCompare]);
    const throughInvokedConstant = handRolledEntrypointGuards(source(invokedPath, `${invokedCompare} {`, "}"));
    expect(throughInvokedConstant).toEqual([invokedCompare]);
    // inverted operands and a loose, negated comparison are still a guard
    const inverted = handRolledEntrypointGuards(
      source(selfPath, "if (__filename != path.resolve(process.argv[1])) quit();")
    );
    expect(inverted).toHaveLength(1);
    // so is an alias chain: both sides reach the compare through further constants
    const aliasChain = source(selfPath, "const here = SCRIPT_PATH;", "const invoked = process.argv[1];");
    const aliased = handRolledEntrypointGuards(source(aliasChain, "if (path.resolve(invoked) === here) main();"));
    expect(aliased).toHaveLength(1);
    // the delegating form and the realpath form are NOT weak, whatever the line layout
    const delegating = handRolledEntrypointGuards(
      source(
        'import { isEntrypoint } from "./lib/entrypoint.mjs";',
        selfPath,
        "if (isEntrypoint(import.meta.url)) process.exitCode = await main();"
      )
    );
    expect(delegating).toEqual([]);
    const realpathForm = source(
      selfPath,
      "if (process.argv[1] &&",
      "    realpathSync(process.argv[1]) === realpathSync(SCRIPT_PATH)) main();"
    );
    expect(handRolledEntrypointGuards(realpathForm)).toEqual([]);
    // a comment that merely MENTIONS the weak compare is stripped before the detector runs
    expect(handRolledEntrypointGuards(stripComments(`// ${splitCompare}`))).toEqual([]);
    // an argv[1] read that is compared with something else, and a self path that is never compared with it
    const unrelated = handRolledEntrypointGuards(
      source(
        "const here = path.dirname(fileURLToPath(import.meta.url));",
        "const target = process.argv[1] ? path.resolve(process.argv[1]) : here;",
        'const scope = resolve(repoRoot, process.argv[2] ?? ".");'
      )
    );
    expect(unrelated).toEqual([]);
    const otherComparison = handRolledEntrypointGuards(
      source(selfPath, 'const flag = process.argv[1] ?? "--verbose";')
    );
    expect(otherComparison).toEqual([]);
  });

  it("behavioral — the REAL check-version-consistency.mjs gate runs or fails loudly through a SYMLINK", async () => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "enquireguard-real-")));
    const linkDir = path.join(base, "scripts-link"); // a symlink pointing at the real scripts/ directory
    await fs.symlink(scriptsDir, linkDir);
    try {
      const run = spawnSync(process.execPath, [path.join(linkDir, "check-version-consistency.mjs")], {
        encoding: "utf8"
      });
      // The gate either validates the real repository (it is consistent in CI) or reports its errors.
      const ranGate = run.status === 0 && run.stdout.includes("OK — version");
      const failedLoudly = run.status !== 0 && run.stderr.trim().length > 0;
      const observed = JSON.stringify({ status: run.status, stderr: run.stderr, stdout: run.stdout });
      expect(
        ranGate || failedLoudly,
        `the real gate must not exit 0 in silence through a symlinked invocation path; observed ${observed}`
      ).toBe(true);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("behavioral — the realpath guard FIRES through a SYMLINK; the path.resolve form silently SKIPS", async () => {
    const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "enquireguard-")));
    const realDir = path.join(base, "with space real");
    await fs.mkdir(realDir);
    const linkDir = path.join(base, "link"); // a symlink pointing at realDir
    await fs.symlink(realDir, linkDir);
    try {
      const strong = path.join(realDir, "strong.mjs");
      const weak = path.join(realDir, "weak.mjs");
      await fs.writeFile(
        strong,
        'import { realpathSync } from "node:fs";\nimport { fileURLToPath } from "node:url";\n' +
          'if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) console.log("RAN");\nelse console.log("SKIP");\n'
      );
      await fs.writeFile(
        weak,
        'import * as path from "node:path";\nimport { fileURLToPath } from "node:url";\n' +
          'if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) console.log("RAN");\nelse console.log("SKIP");\n'
      );
      // Invoke via the SYMLINKED spelling of the directory.
      const ran = spawnSync(process.execPath, [path.join(linkDir, "strong.mjs")], { encoding: "utf8" }).stdout.trim();
      const skipped = spawnSync(process.execPath, [path.join(linkDir, "weak.mjs")], { encoding: "utf8" }).stdout.trim();
      expect(ran, "the realpath guard must fire through a symlinked invocation path").toBe("RAN");
      expect(skipped, "the path.resolve guard silently skips through a symlink — the F2 bug").toBe("SKIP");
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
