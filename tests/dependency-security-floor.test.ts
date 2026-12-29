// GLM-10 — a minimum-version security floor for the transitive runtime dependency `hono`,
// extended on 2026-12-29 to the dev-only build dependency `node-forge`.
//
// `hono` is not declared in package.json: it arrives through `@modelcontextprotocol/node`
// (`hono ^4.11.4`) and the root override pins its line. The `audit` gate fails a PRODUCTION
// advisory only from `moderate` upward (scripts/check-audit.mjs), and GHSA-fchq-xxfc-3c5m —
// the advisory open on hono 4.13.23 — is `low`, so that gate stayed green on the 4.13.23 tree.
//
// `node-forge` is not declared either: it arrives through the dev-only build tool
// `@anthropic-ai/mcpb` (`node-forge ^1.3.2`) under the root override. The same gate fails a
// DEVELOPMENT advisory only from `high` upward, so the 1.4.4 tree carried five advisories the
// gate never saw, and the gate went red on every run only once the two `high` entries of
// 2026-12-28 were published. These registrations read the lockfile and the root override instead
// of the registry: every copy the lockfile resolves must sit at or above the reviewed floor,
// whatever the severity of the advisory that raised it.
//
// Each floor is the first release of its line that closes every advisory the database lists for a
// range covering the release the tree carried before the bump:
// - hono 4.x, 4.13.28: GHSA-fchq-xxfc-3c5m (fixed in 4.13.26); GHSA-35wx-x9pq-979x,
//   GHSA-4g8q-x826-x59j, GHSA-j3r2-rrfw-mq2r, GHSA-w7f3-43qv-6mx9 and GHSA-wc4m-2pcm-27j4 (fixed
//   in 4.13.27); GHSA-c3fr-c59r-vjqg and GHSA-mw99-gmf7-9h45 (fixed in 4.13.28). The ranges were
//   read from the repository advisories of honojs/hono on 2026-12-27. GHSA-fp85-3h2p-83r3 covers
//   4.13.27 alone, which is why the floor does not stop at 4.13.27.
// - node-forge 1.x, 1.5.0: GHSA-v27q-xm59-5w47, GHSA-cr65-7wx4-q5vw and GHSA-q5xr-2c22-5qfr
//   (fixed in 1.4.6); GHSA-4f24-j528-49r3, GHSA-8vcw-c7rf-mfwq, GHSA-j9p8-jr9h-jf4f and
//   GHSA-9qhm-wq3j-j774 (fixed in 1.5.0). The two `high` entries are named first: they are what
//   turned the gate red. The ranges were read from the GitHub advisory database and from the npm
//   advisory endpoint `npm audit` queries on 2026-12-29. 1.4.6 closes the first `high` entry
//   alone and does not reach the floor.
//
// A new advisory on a line raises the floor here together with the bump. A major line with no
// reviewed floor fails closed instead of passing unnoticed.
//
// How the root override is held to its floor is a property of the floor, because the two packages
// arrived at theirs differently:
// - `minimum` (hono): the override is the reviewed carrier of the floor — the owner moved it with
//   the bump — so its own minimum must sit at or above the floor.
// - `admits` (node-forge): the owner kept the manifest unchanged on 2026-12-29. The override
//   `^1.4.3` predates the floor, the committed lockfile is what `npm ci` installs, and the
//   override is required only to leave the floor reachable: an exact `^major.minor.patch` on the
//   floor's major line whose minimum does not exceed the floor.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..");

/**
 * How the root override of a floored package is held to its floor.
 *
 * - `minimum` — the override carries the floor: its own minimum must sit at or above it.
 * - `admits` — the lockfile alone is the resolution authority: the override must still reach the
 *   floor release.
 */
type OverrideRule = "minimum" | "admits";

/** One reviewed floor: the first release of a line that closes every advisory named with it. */
interface SecurityFloor {
  readonly packageName: string;
  readonly major: number;
  readonly minimum: string;
  /** Every advisory the floor closes; the first is the head of every message the floor raises. */
  readonly advisories: readonly [string, ...string[]];
  readonly override: OverrideRule;
}

interface Release {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const HONO: SecurityFloor = {
  packageName: "hono",
  major: 4,
  minimum: "4.13.28",
  advisories: [
    "GHSA-fchq-xxfc-3c5m",
    "GHSA-35wx-x9pq-979x",
    "GHSA-4g8q-x826-x59j",
    "GHSA-j3r2-rrfw-mq2r",
    "GHSA-w7f3-43qv-6mx9",
    "GHSA-wc4m-2pcm-27j4",
    "GHSA-c3fr-c59r-vjqg",
    "GHSA-mw99-gmf7-9h45"
  ],
  override: "minimum"
};

const NODE_FORGE: SecurityFloor = {
  packageName: "node-forge",
  major: 1,
  minimum: "1.5.0",
  advisories: [
    "GHSA-q5xr-2c22-5qfr",
    "GHSA-9qhm-wq3j-j774",
    "GHSA-v27q-xm59-5w47",
    "GHSA-cr65-7wx4-q5vw",
    "GHSA-4f24-j528-49r3",
    "GHSA-8vcw-c7rf-mfwq",
    "GHSA-j9p8-jr9h-jf4f"
  ],
  override: "admits"
};

const STABLE_RELEASE = /^(\d+)\.(\d+)\.(\d+)$/u;
/** The only override shape the floor can read a minimum out of: an exact `^major.minor.patch`. */
const EXACT_MINIMUM_OVERRIDE = /^\^(\d+\.\d+\.\d+)$/u;
const LOCK_SUBJECT = "package-lock.json ";
const OVERRIDE_SUBJECT = "package.json overrides.hono";
const NODE_FORGE_OVERRIDE_SUBJECT = "package.json overrides.node-forge";
const EXACT_MINIMUM_HINT = "(^major.minor.patch)";

/** The head of every problem a floor raises for a release below it, up to its first advisory. */
function belowFloorHead(floor: SecurityFloor): string {
  return `, below the ${floor.major}.x security floor ${floor.minimum} (${floor.advisories[0]}`;
}

const HONO_BELOW_FLOOR = belowFloorHead(HONO);
const NODE_FORGE_BELOW_FLOOR = belowFloorHead(NODE_FORGE);
const LOCK_ENTRY = `${LOCK_SUBJECT}node_modules/hono resolves hono 4.13.23${HONO_BELOW_FLOOR}`;
const OVERRIDE_ENTRY = `${OVERRIDE_SUBJECT} admits hono 4.13.18${HONO_BELOW_FLOOR}`;
const NODE_FORGE_LOCK_ENTRY = `${LOCK_SUBJECT}node_modules/node-forge resolves node-forge 1.4.4${NODE_FORGE_BELOW_FLOOR}`;

/** The head of the problem the floor raises for a resolved release below it. */
function reportedHead(floor: SecurityFloor, version: string): string {
  return `${floor.packageName} resolves ${floor.packageName} ${version}${belowFloorHead(floor)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRelease(value: string): Release | undefined {
  const match = STABLE_RELEASE.exec(value);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compareRelease(left: Release, right: Release): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

/** Whether a lockfile `packages` key is a `node_modules` entry of the package, top-level or nested. */
function isPackagePath(packagePath: string, packageName: string): boolean {
  return packagePath === `node_modules/${packageName}` || packagePath.endsWith(`/node_modules/${packageName}`);
}

/**
 * The problem a resolved `version` raises against a reviewed floor, or `undefined` when it sits
 * at or above that floor.
 *
 * @param subject - Where the version was read from, for the message.
 * @param floor - The reviewed floor the version is measured against.
 * @param version - A resolved release, or the minimum of an override range.
 * @param verb - `resolves` for a lockfile entry, `admits` for an override range.
 * @returns The problem, or `undefined` when the version meets its floor.
 * @example
 * releaseProblem("hono", HONO, "4.13.23", "resolves"); // "hono resolves hono 4.13.23, below the …"
 * releaseProblem("hono", HONO, "4.13.28", "resolves"); // undefined
 */
function releaseProblem(subject: string, floor: SecurityFloor, version: string, verb: string): string | undefined {
  const release = parseRelease(version);
  if (!release) {
    return `${subject} ${verb} ${floor.packageName} ${version}, which is not a stable major.minor.patch release`;
  }
  if (release.major !== floor.major) {
    return `${subject} ${verb} ${floor.packageName} ${version}: the ${release.major}.x line has no reviewed floor`;
  }
  const minimum = parseRelease(floor.minimum);
  if (minimum && compareRelease(release, minimum) >= 0) return undefined;
  return (
    `${subject} ${verb} ${floor.packageName} ${version}, below the ${floor.major}.x security floor ` +
    `${floor.minimum} (${floor.advisories.join(", ")})`
  );
}

/**
 * Every way the tree can carry a floored package below its reviewed floor.
 *
 * @param lockfile - Parsed `package-lock.json`.
 * @param rootManifest - Parsed root `package.json`.
 * @param floor - The reviewed floor the tree is measured against.
 * @returns One message per violation; empty when the tree meets the floor.
 * @example
 * floorProblems(lockWith({ "node_modules/hono": "4.13.28" }), withOverride(HONO, "^4.13.28"), HONO); // []
 */
function floorProblems(lockfile: unknown, rootManifest: unknown, floor: SecurityFloor): string[] {
  const { packageName } = floor;
  const overrideSubject = `package.json overrides.${packageName}`;
  const problems: string[] = [];
  if (!isRecord(lockfile) || !isRecord(lockfile.packages)) {
    return [`${LOCK_SUBJECT}carries no packages record`];
  }
  let copies = 0;
  for (const [packagePath, entry] of Object.entries(lockfile.packages)) {
    if (!isPackagePath(packagePath, packageName)) continue;
    copies += 1;
    if (!isRecord(entry) || typeof entry.version !== "string") {
      problems.push(`${LOCK_SUBJECT}${packagePath} carries no version`);
      continue;
    }
    const problem = releaseProblem(`${LOCK_SUBJECT}${packagePath}`, floor, entry.version, "resolves");
    if (problem) problems.push(problem);
  }
  if (copies === 0) {
    problems.push(`${LOCK_SUBJECT}resolves no ${packageName}, so the security floor guards nothing`);
  }
  const overrides = isRecord(rootManifest) ? rootManifest.overrides : undefined;
  const override = isRecord(overrides) ? overrides[packageName] : undefined;
  if (typeof override !== "string") {
    problems.push(`${overrideSubject} must pin an exact minimum ${EXACT_MINIMUM_HINT}`);
    return problems;
  }
  const minimum = EXACT_MINIMUM_OVERRIDE.exec(override)?.[1];
  if (minimum === undefined) {
    const reason = `it must pin an exact minimum ${EXACT_MINIMUM_HINT}`;
    problems.push(`${overrideSubject} is ${override}; ${reason}`);
    return problems;
  }
  if (floor.override === "minimum") {
    const problem = releaseProblem(overrideSubject, floor, minimum, "admits");
    if (problem) problems.push(problem);
    return problems;
  }
  // `admits`: the floor release itself must satisfy the override, or no tree can ever reach it.
  const overrideMinimum = parseRelease(minimum);
  const floorRelease = parseRelease(floor.minimum);
  if (
    !overrideMinimum ||
    !floorRelease ||
    overrideMinimum.major !== floor.major ||
    compareRelease(floorRelease, overrideMinimum) < 0
  ) {
    problems.push(
      `${overrideSubject} admits ${packageName} ${minimum}, which does not reach the ` +
        `${floor.major}.x security floor ${floor.minimum} (${floor.advisories.join(", ")})`
    );
  }
  return problems;
}

/** A parsed lockfile whose `packages` holds the root plus the given copies of a floored package. */
function lockWith(copies: Record<string, string>): unknown {
  const packages: Record<string, { version: string }> = { "": { version: "4.0.0" } };
  for (const [packagePath, version] of Object.entries(copies)) {
    packages[packagePath] = { version };
  }
  return { packages };
}

/** A parsed root manifest whose only override is the given range for the floored package. */
function withOverride(floor: SecurityFloor, range: string): unknown {
  return { overrides: { [floor.packageName]: range } };
}

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(path.join(repoRoot, name), "utf8"));
}

/** The comparison behind every floor, for the registrations that pin it release by release. */
function verdictFor(floor: SecurityFloor): (version: string) => string | undefined {
  return (version) => releaseProblem(floor.packageName, floor, version, "resolves");
}

describe("hono security floor", () => {
  it("the lockfile and the root override keep hono at or above the reviewed floor", () => {
    expect(floorProblems(readJson("package-lock.json"), readJson("package.json"), HONO)).toEqual([]);
  });

  it("reports every hono below the floor and an override that admits it (NEGATIVE control)", () => {
    // The tree main carried before the bump: one copy on 4.13.23 under an override from 4.13.18.
    const before = floorProblems(lockWith({ "node_modules/hono": "4.13.23" }), withOverride(HONO, "^4.13.18"), HONO);
    expect(before).toHaveLength(2);
    expect(before[0]?.startsWith(LOCK_ENTRY)).toBe(true);
    expect(before[1]?.startsWith(OVERRIDE_ENTRY)).toBe(true);

    // A patched copy at the top does not cover for a nested one below the floor.
    const copies = { "node_modules/hono": "4.13.28", "node_modules/x/node_modules/hono": "4.13.27" };
    const nested = floorProblems(lockWith(copies), withOverride(HONO, "^4.13.28"), HONO);
    expect(nested).toHaveLength(1);
    const nestedPath = "node_modules/x/node_modules/hono resolves hono 4.13.27";
    expect(nested[0]?.startsWith(`${LOCK_SUBJECT}${nestedPath}`)).toBe(true);

    // A tree with nothing to guard is a finding, not a pass.
    const unguarded = floorProblems(lockWith({}), withOverride(HONO, "^4.13.28"), HONO);
    expect(unguarded).toEqual([`${LOCK_SUBJECT}resolves no hono, so the security floor guards nothing`]);

    // An override the floor cannot read a minimum out of fails closed.
    const patched = lockWith({ "node_modules/hono": "4.13.28" });
    const loose = floorProblems(patched, withOverride(HONO, "^4"), HONO);
    expect(loose).toEqual([`${OVERRIDE_SUBJECT} is ^4; it must pin an exact minimum ${EXACT_MINIMUM_HINT}`]);
    const missing = floorProblems(patched, { overrides: {} }, HONO);
    expect(missing).toEqual([`${OVERRIDE_SUBJECT} must pin an exact minimum ${EXACT_MINIMUM_HINT}`]);
  });

  it("the comparison passes a patched or later release, reports an earlier one, fails closed elsewhere", () => {
    const verdict = verdictFor(HONO);
    expect(verdict("4.13.28")).toBeUndefined();
    expect(verdict("4.14.0")).toBeUndefined();
    expect(verdict("4.99.99")).toBeUndefined();
    expect(verdict("4.13.27")?.startsWith(reportedHead(HONO, "4.13.27"))).toBe(true);
    expect(verdict("4.0.0")?.startsWith(reportedHead(HONO, "4.0.0"))).toBe(true);
    // A major line nobody reviewed yet, and a prerelease: both fail closed rather than slip through.
    expect(verdict("5.0.6")).toBe("hono resolves hono 5.0.6: the 5.x line has no reviewed floor");
    expect(verdict("4.13.28-rc.1")).toMatch(/is not a stable major\.minor\.patch release$/u);
  });
});

describe("node-forge security floor", () => {
  it("the lockfile resolves node-forge at or above the reviewed floor, and the override still reaches it", () => {
    expect(floorProblems(readJson("package-lock.json"), readJson("package.json"), NODE_FORGE)).toEqual([]);
  });

  it("reports every node-forge below the floor and an override that cannot reach it (NEGATIVE control)", () => {
    // The tree main carried before the bump: one copy on 1.4.4. The override `^1.4.3` already
    // reaches 1.5.0, so under the `admits` rule it is not reported.
    const before = floorProblems(
      lockWith({ "node_modules/node-forge": "1.4.4" }),
      withOverride(NODE_FORGE, "^1.4.3"),
      NODE_FORGE
    );
    expect(before).toHaveLength(1);
    expect(before[0]?.startsWith(NODE_FORGE_LOCK_ENTRY)).toBe(true);

    // 1.4.6 closes GHSA-q5xr-2c22-5qfr alone and is still below the floor.
    const partial = floorProblems(
      lockWith({ "node_modules/node-forge": "1.4.6" }),
      withOverride(NODE_FORGE, "^1.4.3"),
      NODE_FORGE
    );
    expect(partial).toHaveLength(1);
    const partialHead = `${LOCK_SUBJECT}node_modules/node-forge resolves node-forge 1.4.6`;
    expect(partial[0]?.startsWith(partialHead)).toBe(true);
    expect(partial[0]?.includes(NODE_FORGE_BELOW_FLOOR)).toBe(true);

    // A patched copy at the top does not cover for a nested one below the floor.
    const copies = { "node_modules/node-forge": "1.5.0", "node_modules/x/node_modules/node-forge": "1.4.4" };
    const nested = floorProblems(lockWith(copies), withOverride(NODE_FORGE, "^1.4.3"), NODE_FORGE);
    expect(nested).toHaveLength(1);
    const nestedPath = "node_modules/x/node_modules/node-forge resolves node-forge 1.4.4";
    expect(nested[0]?.startsWith(`${LOCK_SUBJECT}${nestedPath}`)).toBe(true);

    // A tree with nothing to guard is a finding, not a pass.
    const unguarded = floorProblems(lockWith({}), withOverride(NODE_FORGE, "^1.4.3"), NODE_FORGE);
    expect(unguarded).toEqual([`${LOCK_SUBJECT}resolves no node-forge, so the security floor guards nothing`]);

    // An override the floor cannot read a minimum out of fails closed.
    const patched = lockWith({ "node_modules/node-forge": "1.5.0" });
    const tilde = floorProblems(patched, withOverride(NODE_FORGE, "~1.4.3"), NODE_FORGE);
    const unreadable = `${NODE_FORGE_OVERRIDE_SUBJECT} is ~1.4.3; it must pin an exact minimum ${EXACT_MINIMUM_HINT}`;
    expect(tilde).toEqual([unreadable]);
    const missing = floorProblems(patched, { overrides: {} }, NODE_FORGE);
    expect(missing).toEqual([`${NODE_FORGE_OVERRIDE_SUBJECT} must pin an exact minimum ${EXACT_MINIMUM_HINT}`]);

    // A readable override whose range no longer includes the floor fails closed too: one that
    // starts above the floor, and one on another major line.
    const listed = NODE_FORGE.advisories.join(", ");
    const above = floorProblems(patched, withOverride(NODE_FORGE, "^1.6.0"), NODE_FORGE);
    expect(above).toHaveLength(1);
    const unreachable = `${NODE_FORGE_OVERRIDE_SUBJECT} admits node-forge 1.6.0, which does not reach the`;
    expect(above[0]?.startsWith(unreachable)).toBe(true);
    expect(above[0]?.endsWith(`1.x security floor 1.5.0 (${listed})`)).toBe(true);
    const otherLine = floorProblems(patched, withOverride(NODE_FORGE, "^2.0.0"), NODE_FORGE);
    expect(otherLine).toHaveLength(1);
    const onAnotherLine = `${NODE_FORGE_OVERRIDE_SUBJECT} admits node-forge 2.0.0, which does not reach the`;
    expect(otherLine[0]?.startsWith(onAnotherLine)).toBe(true);
    expect(otherLine[0]?.endsWith(`1.x security floor 1.5.0 (${listed})`)).toBe(true);
  });

  it("the comparison passes the floor release or a later one, reports an earlier one, fails closed elsewhere", () => {
    const verdict = verdictFor(NODE_FORGE);
    expect(verdict("1.5.0")).toBeUndefined();
    expect(verdict("1.6.0")).toBeUndefined();
    expect(verdict("1.99.99")).toBeUndefined();
    expect(verdict("1.4.6")?.startsWith(reportedHead(NODE_FORGE, "1.4.6"))).toBe(true);
    expect(verdict("1.4.4")?.startsWith(reportedHead(NODE_FORGE, "1.4.4"))).toBe(true);
    expect(verdict("1.0.0")?.startsWith(reportedHead(NODE_FORGE, "1.0.0"))).toBe(true);
    // Another major line, and hono's own floor release read as node-forge: both fail closed
    // rather than borrow a floor.
    expect(verdict("2.0.0")).toBe("node-forge resolves node-forge 2.0.0: the 2.x line has no reviewed floor");
    expect(verdict("4.13.28")).toBe("node-forge resolves node-forge 4.13.28: the 4.x line has no reviewed floor");
    expect(verdict("1.5.0-rc.1")).toMatch(/is not a stable major\.minor\.patch release$/u);
  });
});
