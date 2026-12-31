#!/usr/bin/env node
/**
 * v3.5.12 — CHANGELOG coverage drift guard.
 *
 * Background: v3.5.10 release notes claimed `lines 91.81% / statements 87.61%`
 * but the actual coverage was `lines 89.53% / statements 86.06%`. The wrong
 * numbers were copy-pasted from a sub-agent's report rather than measured
 * against the final committed state. The external re-audit caught it.
 *
 * This script gates the class of bug: the CHANGELOG section of the current
 * version, when it claims coverage stats, must match what `npm run test:coverage`
 * actually produces, within 0.5 percentage points (tolerance for rounding +
 * minor reordering).
 *
 * The section it reads is the one whose heading equals the package.json version. A heading is a
 * `## [X]` line that sits outside a top-level fenced code block, as `changelogHeadings` in
 * `scripts/check-version-consistency.mjs` reads them. The version grammar is the one
 * `scripts/check-version-consistency.mjs` accepts (`isCanonicalVersion`), so a `+build` version that
 * passes the version gate also opens its coverage section, and a CHANGELOG without the current
 * version's section fails instead of comparing an older release's numbers or reporting nothing (C13).
 *
 * Usage:
 *   1. Run `npm run test:coverage` first — generates `coverage/coverage-summary.json`.
 *   2. Run `node scripts/check-changelog-coverage.mjs` — compares with the
 *      coverage claims of the current version's CHANGELOG section.
 *
 * Exit codes:
 *   0 — match (within tolerance), OR the current version's section makes no
 *       coverage claim (printed explicitly, so an empty comparison is not silent)
 *   1 — mismatch, no `## [<package.json version>]` section, or a version that is
 *       not one canonical SemVer string
 *   2 — coverage-summary.json missing (skip, with a warning)
 *
 * Integration:
 *   - CI `coverage` job runs both, fails on exit 1.
 *   - Local: `npm run check:changelog-coverage` (NOT `coverage-drift` — the
 *     latter never existed; round-19 audit caught the stale reference).
 *     Run after `npm run test:coverage` to refresh `coverage-summary.json`.
 *   - `prepublishOnly` adds it to the safety net (so we never publish a
 *     release tag whose CHANGELOG has wrong stats).
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { changelogHeadings, isCanonicalVersion, parseJsonStrict } from "./check-version-consistency.mjs";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

const SUMMARY_PATH = resolve(repoRoot, "coverage/coverage-summary.json");
const CHANGELOG_PATH = resolve(repoRoot, "CHANGELOG.md");
const PACKAGE_PATH = resolve(repoRoot, "package.json");
const TOLERANCE_PP = 0.5;
const COVERAGE_METRICS = ["lines", "statements", "functions", "branches"];
const OWN = Object.prototype.hasOwnProperty;
// A metric name counts only when it stands alone: the character before it is not a letter, a mark, a
// number, a format character (soft hyphen, zero-width space and joiners, word joiner, byte-order mark,
// directional marks), an underscore or a hyphen (ASCII, U+2010 or U+2011), so `pipelines 100%` and
// `pre-lines 100%` are not claims (B-21 / C26 / F-17). The `u` flag folds `ſ` (U+017F) onto `s`, so the
// loop keeps a match only when its lowercased name is one of the four metrics.
const CLAIM_RE = /(?<![\p{L}\p{M}\p{N}\p{Cf}_\u2010\u2011-])(lines|statements|functions|branches)\s+([^\s%]+)%/giu;
const CANONICAL_PERCENT_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate the exact coverage-summary metrics consumed by this release gate.
 *
 * @param {unknown} summary Parsed coverage-summary.json value.
 * @returns {Record<string, number>} Validated percentages by metric.
 */
export function validateCoverageSummary(summary) {
  if (!isRecord(summary)) throw new Error("coverage-summary.json root must be an object");
  if (!OWN.call(summary, "total") || !isRecord(summary.total)) {
    throw new Error("coverage-summary.json must contain an object `total` field");
  }

  const actual = Object.create(null);
  for (const metric of COVERAGE_METRICS) {
    const metricValue = summary.total[metric];
    if (!OWN.call(summary.total, metric) || !isRecord(metricValue)) {
      throw new Error(`coverage-summary.json total.${metric} must be an object`);
    }
    if (!OWN.call(metricValue, "pct")) {
      throw new Error(`coverage-summary.json total.${metric}.pct is missing`);
    }
    const percentage = metricValue.pct;
    if (typeof percentage !== "number" || !Number.isFinite(percentage)) {
      throw new Error(`coverage-summary.json total.${metric}.pct must be a finite number`);
    }
    if (percentage < 0 || percentage > 100) {
      throw new Error(`coverage-summary.json total.${metric}.pct must be within 0..100`);
    }
    actual[metric] = percentage;
  }
  return actual;
}

/**
 * Extract strict, unique metric claims from the CHANGELOG section that names `version`.
 *
 * The section runs from the `## [<version>]` heading to the next `## [` heading that sits outside a
 * top-level fenced code block, or the end of the file. Every such heading bounds a section; only a
 * heading equal to `version` is selected, so a `## [Unreleased]` or older heading never stands in for
 * the current version. A metric name is read only when it stands alone and is one of the four metrics,
 * so a word that merely ends in one is not a claim; a claim inside a fenced block of the section is
 * still read, because only headings are fence-aware.
 *
 * @param {string} changelog CHANGELOG source.
 * @param {string} version The current package.json version; one canonical SemVer string.
 * @returns {{ foundSection: boolean, claims: Map<string, number> }} Parsed claims.
 * @throws {TypeError} When `version` is not one canonical SemVer string.
 */
export function parseCoverageClaims(changelog, version) {
  if (typeof changelog !== "string") throw new TypeError("CHANGELOG source must be a string");
  if (!isCanonicalVersion(version)) {
    throw new TypeError(
      `coverage changelog version must be one canonical SemVer string, got ${JSON.stringify(version)}`
    );
  }

  let sectionStart = -1;
  let sectionEnd = changelog.length;
  for (const heading of changelogHeadings(changelog)) {
    if (sectionStart >= 0) {
      sectionEnd = heading.index;
      break;
    }
    if (heading.version === version) sectionStart = heading.index;
  }
  if (sectionStart < 0) return { foundSection: false, claims: new Map() };

  const section = changelog.slice(sectionStart, sectionEnd);
  const claims = new Map();

  for (const claim of section.matchAll(CLAIM_RE)) {
    const metric = claim[1]?.toLowerCase();
    const token = claim[2] ?? "";
    if (!metric || !COVERAGE_METRICS.includes(metric)) continue;
    if (!CANONICAL_PERCENT_RE.test(token)) {
      throw new Error(
        `CHANGELOG coverage claim ${metric ?? "(unknown)"} has a non-canonical percentage ${JSON.stringify(token)}`
      );
    }
    const percentage = Number(token);
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
      throw new Error(`CHANGELOG coverage claim ${metric} must be a finite number within 0..100`);
    }
    if (claims.has(metric)) throw new Error(`CHANGELOG coverage claim ${metric} is duplicated in the current section`);
    claims.set(metric, percentage);
  }
  return { foundSection: true, claims };
}

/**
 * Compare validated coverage data with the coverage claims of the `version` CHANGELOG section.
 *
 * A missing section is reported in `errors`, not as an empty comparison.
 *
 * @param {unknown} summary Parsed coverage summary.
 * @param {string} changelog CHANGELOG source.
 * @param {number} tolerancePp Allowed absolute percentage-point difference.
 * @param {string} version The current package.json version; one canonical SemVer string.
 * @returns {{ actual: Record<string, number>, claims: Map<string, number>, foundSection: boolean, errors: string[] }} Result.
 */
export function evaluateChangelogCoverage(summary, changelog, tolerancePp = TOLERANCE_PP, version) {
  if (typeof tolerancePp !== "number" || !Number.isFinite(tolerancePp) || tolerancePp < 0) {
    throw new TypeError("coverage tolerance must be a finite non-negative number");
  }
  const actual = validateCoverageSummary(summary);
  const { claims, foundSection } = parseCoverageClaims(changelog, version);
  const errors = [];
  if (!foundSection) {
    errors.push(
      `CHANGELOG.md has no \`## [${version}]\` section for the current package.json version, so its coverage claims cannot be checked`
    );
  }
  for (const [metric, claimed] of claims) {
    const real = actual[metric];
    const difference = Math.abs(claimed - real);
    if (difference > tolerancePp) {
      errors.push(
        `${metric}: CHANGELOG says ${claimed}%, actual ${real}% (diff ${difference.toFixed(2)}pp > tolerance ${tolerancePp}pp)`
      );
    }
  }
  return { actual, claims, foundSection, errors };
}

// The heading grammar lives in `changelogHeadings` (scripts/check-version-consistency.mjs): a `## [X]`
// line outside a fenced code block opens a section (v3.6.0-rc.4, C13, B-17 / C24).

function main() {
  if (!existsSync(SUMMARY_PATH)) {
    console.warn(
      `[changelog-coverage] coverage-summary.json not found at ${SUMMARY_PATH}. ` +
        "Run `npm run test:coverage` first. Skipping check."
    );
    return 2;
  }

  try {
    const summarySource = readFileSync(SUMMARY_PATH, "utf8");
    const summary = parseJsonStrict(summarySource, "coverage-summary.json").value;
    const pkg = parseJsonStrict(readFileSync(PACKAGE_PATH, "utf8"), "package.json").value;
    const version = pkg?.version;
    const changelog = readFileSync(CHANGELOG_PATH, "utf8");
    const result = evaluateChangelogCoverage(summary, changelog, TOLERANCE_PP, version);
    const { actual, claims, foundSection } = result;
    console.log(
      `[changelog-coverage] actual: lines ${actual.lines}% · statements ${actual.statements}% · functions ${actual.functions}% · branches ${actual.branches}%`
    );

    if (!foundSection) {
      for (const error of result.errors) console.error(`[changelog-coverage] ERROR — ${error}`);
      console.error(
        `\n[changelog-coverage] package.json is ${String(version)}. Add that version's section to CHANGELOG.md before publishing.`
      );
      return 1;
    }
    if (claims.size === 0) {
      console.log(
        `[changelog-coverage] NOTE — the [${version}] section makes no coverage claims: nothing was compared, and this run proves nothing about coverage.`
      );
      return 0;
    }

    console.log(
      `[changelog-coverage] CHANGELOG claims: ${[...claims.entries()].map(([metric, value]) => `${metric} ${value}%`).join(" · ")}`
    );
    if (result.errors.length > 0) {
      for (const error of result.errors) console.error(`[changelog-coverage] ERROR — ${error}`);
      console.error(
        "\n[changelog-coverage] CHANGELOG coverage stats drift from reality. Fix the numbers in the current version's section before publishing."
      );
      return 1;
    }

    console.log(`[changelog-coverage] OK — all claims within ${TOLERANCE_PP}pp of actual.`);
    return 0;
  } catch (error) {
    console.error(`[changelog-coverage] ERROR — ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (isEntrypoint(import.meta.url)) process.exitCode = main();
