// GLM-10 — a minimum-version security floor for the transitive runtime dependency `hono`.
//
// `hono` is not declared in package.json: it arrives through `@modelcontextprotocol/node`
// (`hono ^4.11.4`) and the root override pins its line. The `audit` gate fails a PRODUCTION
// advisory only from `moderate` upward (scripts/check-audit.mjs), and GHSA-fchq-xxfc-3c5m —
// the advisory open on hono 4.13.23 — is `low`, so that gate stayed green on the 4.13.23 tree.
// These registrations read the lockfile and the root override instead of the registry: every
// hono the lockfile resolves must sit at or above the reviewed floor, whatever the severity of
// the advisory that raised it.
//
// The 4.x floor is hono 4.13.28, the first release of that line that closes every advisory
// honojs/hono published for a range covering 4.13.23: GHSA-fchq-xxfc-3c5m (fixed in 4.13.26);
// GHSA-35wx-x9pq-979x, GHSA-4g8q-x826-x59j, GHSA-j3r2-rrfw-mq2r, GHSA-w7f3-43qv-6mx9 and
// GHSA-wc4m-2pcm-27j4 (fixed in 4.13.27); GHSA-c3fr-c59r-vjqg and GHSA-mw99-gmf7-9h45 (fixed in
// 4.13.28). The ranges were read from the repository advisories of honojs/hono on 2026-12-27.
// GHSA-fp85-3h2p-83r3 covers 4.13.27 alone, which is why the floor does not stop at 4.13.27.
//
// A new advisory on a line raises the floor here together with the bump. A hono major line
// with no reviewed floor fails closed instead of passing unnoticed.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..");

/** One reviewed floor: the first release of a line that closes every advisory named with it. */
interface SecurityFloor {
  readonly major: number;
  readonly minimum: string;
  readonly advisories: readonly string[];
}

interface Release {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const HONO_FLOORS: readonly SecurityFloor[] = [
  {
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
    ]
  }
];

const STABLE_RELEASE = /^(\d+)\.(\d+)\.(\d+)$/u;
/** The only override shape the floor can read a minimum out of: an exact `^major.minor.patch`. */
const EXACT_MINIMUM_OVERRIDE = /^\^(\d+\.\d+\.\d+)$/u;
const HONO_PACKAGE_PATH = /(?:^|\/)node_modules\/hono$/u;
const LOCK_SUBJECT = "package-lock.json ";
const OVERRIDE_SUBJECT = "package.json overrides.hono";
const EXACT_MINIMUM_HINT = "(^major.minor.patch)";
/** The head of every problem the 4.13.28 floor raises, up to its first advisory. */
const BELOW_FLOOR = ", below the 4.x security floor 4.13.28 (GHSA-fchq-xxfc-3c5m";
const LOCK_ENTRY = `${LOCK_SUBJECT}node_modules/hono resolves hono 4.13.23${BELOW_FLOOR}`;
const OVERRIDE_ENTRY = `${OVERRIDE_SUBJECT} admits hono 4.13.18${BELOW_FLOOR}`;

/** The head of the problem the floor raises for a resolved release below it. */
function reportedHead(version: string): string {
  return `hono resolves hono ${version}${BELOW_FLOOR}`;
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

/**
 * The problem a resolved `version` raises against the reviewed floors, or `undefined` when it
 * sits at or above the floor of its own major line.
 *
 * @param subject - Where the version was read from, for the message.
 * @param version - A resolved release, or the minimum of an override range.
 * @param verb - `resolves` for a lockfile entry, `admits` for an override range.
 * @returns The problem, or `undefined` when the version meets its floor.
 * @example
 * releaseProblem("hono", "4.13.23", "resolves"); // "hono resolves hono 4.13.23, below the …"
 * releaseProblem("hono", "4.13.28", "resolves"); // undefined
 */
function releaseProblem(subject: string, version: string, verb: string): string | undefined {
  const release = parseRelease(version);
  if (!release) {
    return `${subject} ${verb} hono ${version}, which is not a stable major.minor.patch release`;
  }
  const floor = HONO_FLOORS.find((candidate) => candidate.major === release.major);
  if (!floor) {
    return `${subject} ${verb} hono ${version}: the ${release.major}.x line has no reviewed floor`;
  }
  const minimum = parseRelease(floor.minimum);
  if (minimum && compareRelease(release, minimum) >= 0) return undefined;
  return (
    `${subject} ${verb} hono ${version}, below the ${floor.major}.x security floor ` +
    `${floor.minimum} (${floor.advisories.join(", ")})`
  );
}

/**
 * Every way the tree can carry a hono below its reviewed floor.
 *
 * @param lockfile - Parsed `package-lock.json`.
 * @param rootManifest - Parsed root `package.json`.
 * @returns One message per violation; empty when the tree meets the floor.
 * @example
 * honoFloorProblems(lockWith({ "node_modules/hono": "4.13.28" }), withOverride("^4.13.28")); // []
 */
function honoFloorProblems(lockfile: unknown, rootManifest: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(lockfile) || !isRecord(lockfile.packages)) {
    return [`${LOCK_SUBJECT}carries no packages record`];
  }
  let honoCopies = 0;
  for (const [packagePath, entry] of Object.entries(lockfile.packages)) {
    if (!HONO_PACKAGE_PATH.test(packagePath)) continue;
    honoCopies += 1;
    if (!isRecord(entry) || typeof entry.version !== "string") {
      problems.push(`${LOCK_SUBJECT}${packagePath} carries no version`);
      continue;
    }
    const problem = releaseProblem(`${LOCK_SUBJECT}${packagePath}`, entry.version, "resolves");
    if (problem) problems.push(problem);
  }
  if (honoCopies === 0) {
    problems.push(`${LOCK_SUBJECT}resolves no hono, so the security floor guards nothing`);
  }
  const overrides = isRecord(rootManifest) ? rootManifest.overrides : undefined;
  const honoOverride = isRecord(overrides) ? overrides.hono : undefined;
  if (typeof honoOverride !== "string") {
    problems.push(`${OVERRIDE_SUBJECT} must pin an exact minimum ${EXACT_MINIMUM_HINT}`);
    return problems;
  }
  const minimum = EXACT_MINIMUM_OVERRIDE.exec(honoOverride)?.[1];
  if (minimum === undefined) {
    const reason = `it must pin an exact minimum ${EXACT_MINIMUM_HINT}`;
    problems.push(`${OVERRIDE_SUBJECT} is ${honoOverride}; ${reason}`);
    return problems;
  }
  const problem = releaseProblem(OVERRIDE_SUBJECT, minimum, "admits");
  if (problem) problems.push(problem);
  return problems;
}

/** A parsed lockfile whose `packages` holds the root plus the given `hono` copies. */
function lockWith(copies: Record<string, string>): unknown {
  const packages: Record<string, { version: string }> = { "": { version: "4.0.0" } };
  for (const [packagePath, version] of Object.entries(copies)) {
    packages[packagePath] = { version };
  }
  return { packages };
}

/** A parsed root manifest whose only override is the given `hono` range. */
function withOverride(hono: string): unknown {
  return { overrides: { hono } };
}

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(path.join(repoRoot, name), "utf8"));
}

describe("hono security floor", () => {
  it("the lockfile and the root override keep hono at or above the reviewed floor", () => {
    expect(honoFloorProblems(readJson("package-lock.json"), readJson("package.json"))).toEqual([]);
  });

  it("reports every hono below the floor and an override that admits it (NEGATIVE control)", () => {
    // The tree main carried before the bump: one copy on 4.13.23 under an override from 4.13.18.
    const before = honoFloorProblems(lockWith({ "node_modules/hono": "4.13.23" }), withOverride("^4.13.18"));
    expect(before).toHaveLength(2);
    expect(before[0]?.startsWith(LOCK_ENTRY)).toBe(true);
    expect(before[1]?.startsWith(OVERRIDE_ENTRY)).toBe(true);

    // A patched copy at the top does not cover for a nested one below the floor.
    const copies = { "node_modules/hono": "4.13.28", "node_modules/x/node_modules/hono": "4.13.27" };
    const nested = honoFloorProblems(lockWith(copies), withOverride("^4.13.28"));
    expect(nested).toHaveLength(1);
    const nestedPath = "node_modules/x/node_modules/hono resolves hono 4.13.27";
    expect(nested[0]?.startsWith(`${LOCK_SUBJECT}${nestedPath}`)).toBe(true);

    // A tree with nothing to guard is a finding, not a pass.
    const unguarded = honoFloorProblems(lockWith({}), withOverride("^4.13.28"));
    expect(unguarded).toEqual([`${LOCK_SUBJECT}resolves no hono, so the security floor guards nothing`]);

    // An override the floor cannot read a minimum out of fails closed.
    const patched = lockWith({ "node_modules/hono": "4.13.28" });
    const loose = honoFloorProblems(patched, withOverride("^4"));
    expect(loose).toEqual([`${OVERRIDE_SUBJECT} is ^4; it must pin an exact minimum ${EXACT_MINIMUM_HINT}`]);
    const missing = honoFloorProblems(patched, { overrides: {} });
    expect(missing).toEqual([`${OVERRIDE_SUBJECT} must pin an exact minimum ${EXACT_MINIMUM_HINT}`]);
  });

  it("the comparison passes a patched or later release, reports an earlier one, fails closed elsewhere", () => {
    const verdict = (version: string) => releaseProblem("hono", version, "resolves");
    expect(verdict("4.13.28")).toBeUndefined();
    expect(verdict("4.14.0")).toBeUndefined();
    expect(verdict("4.99.99")).toBeUndefined();
    expect(verdict("4.13.27")?.startsWith(reportedHead("4.13.27"))).toBe(true);
    expect(verdict("4.0.0")?.startsWith(reportedHead("4.0.0"))).toBe(true);
    // A major line nobody reviewed yet, and a prerelease: both fail closed rather than slip through.
    expect(verdict("5.0.6")).toBe("hono resolves hono 5.0.6: the 5.x line has no reviewed floor");
    expect(verdict("4.13.28-rc.1")).toMatch(/is not a stable major\.minor\.patch release$/u);
  });
});
