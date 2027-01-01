#!/usr/bin/env node
// v3.10.0-rc.50 — scoped `npm audit` gate (replaces the bare `npm audit --audit-level`
// calls in package.json#prepublishOnly + ci.yml + release.yml).
//
// WHY: a bare `npm audit --audit-level=moderate` cannot allow a single, documented,
// can't-fix-yet advisory without lowering the bar for EVERYTHING. This wrapper keeps the
// exact same thresholds (prod ≥ moderate, dev ≥ high), audits both the source checkout
// and the graph a registry consumer resolves, and fails on every advisory EXCEPT the
// ones in the scope-specific allowlists below. A NEW advisory still fails CI.
//
// The GitHub-only release line changed the PUBLICATION target, not this gate: npm
// remains an internal build tool (lockfile, `npm ci`, `npm pack` for the canonical
// tarball), so the consumer scope below still audits the exact graph that installing
// the packed artifact resolves. Only the "npm publication is a live channel" wording
// was corrected; the thresholds, the allowlists and the RC-only boundary are intact.
//
// This is the project's documented-rejection pattern (CHANGELOG, since v3.5.14) applied
// to supply-chain: accept with reasoning, in a visible, reviewable place, not by
// weakening the gate.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isEntrypoint } from "./lib/entrypoint.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Resolve a cross-platform executable spec for npm. Prefer the npm CLI
 * JavaScript entrypoint exposed to npm lifecycle scripts so paths containing
 * Windows shell metacharacters never pass through `cmd.exe`.
 *
 * @param {NodeJS.Platform} platform - Target platform.
 * @param {NodeJS.ProcessEnv} env - Process environment.
 * @param {string} execPath - Current Node executable.
 * @returns {{command:string,argsPrefix:string[]}} Executable and fixed argv prefix.
 */
export function npmProcessSpec(platform = process.platform, env = process.env, execPath = process.execPath) {
  if (typeof env.npm_execpath === "string" && env.npm_execpath.length > 0) {
    return { command: execPath, argsPrefix: [env.npm_execpath] };
  }
  if (platform === "win32") {
    throw new Error("npm CLI path unavailable on Windows; run this gate through `npm run check:audit`");
  }
  return { command: "npm", argsPrefix: [] };
}

/**
 * Advisories accepted with reasoning. Keyed by GHSA id. Removing an entry re-arms the
 * gate for that advisory; adding one REQUIRES a rationale + a path to resolution.
 */
export const ALLOWLIST = {
  // v3.10.0-rc.53 — GHSA-h67p-54hq-rp68 (js-yaml merge-key DoS, accepted rc.50) is now
  // RESOLVED, not allowlisted: gray-matter was dropped (it pinned the vulnerable js-yaml@3)
  // and frontmatter parsing migrated to js-yaml@4.2.0 (see src/frontmatter.ts). The tree
  // no longer contains a vulnerable js-yaml, so the entry was removed and the gate re-armed.
  //
  // 2026-12-04 — GHSA-86w9-cpqp-85rv (CVE-2026-85393, high, node-forge) is RESOLVED too. The
  // advisory was updated on 2026-12-01: the vulnerable range is `<= 1.4.0` and the first
  // patched version is 1.4.1, so the waiver's own premise — "the advisory declares no patched
  // version and 1.4.0 is the newest node-forge on the registry" — is no longer true. The
  // dependency is transitive (the dev-only @anthropic-ai/mcpb build gate), so the tree moves it
  // with a root override, and this entry is deleted as its own comment instructed:
  // "Remove this entry the moment upstream ships a release that validates the element count."
  // The published package was never affected — the affected primitive is signature verification
  // inside a build-time tool, and node-forge is not reachable from the package.
  //
  // Upstream tracker, kept for the record: https://github.com/digitalbazaar/forge/issues/1149
  //
  // 2026-12-05 — GHSA-mrhx-c7xc-m3w5 (high, zod). The advisory's range is `< 4.6.6`, and the
  // tree carries zod 4.6.7 at the root, so the report that reaches this gate is about a
  // DIFFERENT copy: `node_modules/@anthropic-ai/mcpb/node_modules/zod` at 3.25.76, which the
  // dev-only MCPB packaging gate pulls in through its own `zod: ^3.25.67` range. npm reports
  // `fixAvailable: false` — no 3.x release can satisfy a `< 4.6.6` range, and the dependent is
  // already at its newest release (2.1.2), so there is no version to bump to.
  //
  // The affected primitive is memory exhaustion while validating oversized constrained
  // collections, inside a build-time packaging tool; the published package neither ships zod 3
  // nor runs this code, so the production threshold (prod >= moderate) is untouched and only the
  // dev threshold (dev >= high) trips.
  //
  // Remove this entry the moment @anthropic-ai/mcpb drops its zod 3 range, or once an override
  // to zod 4 is proven against the MCPB packaging gates in hosted CI. Do not let it outlive
  // that: the staleness check reports a waiver whose advisory left the report, and the exact
  // key list is pinned in the test.
  "GHSA-mrhx-c7xc-m3w5":
    "The tree carries zod 4.6.7; the advisory is reported for the zod 3.25.76 copy that the " +
    "dev-only @anthropic-ai/mcpb packaging gate requires (`zod: ^3.25.67`), and npm reports " +
    "fixAvailable: false because no 3.x release satisfies the `< 4.6.6` range while the " +
    "dependent is at its newest release. The published package neither ships zod 3 nor runs " +
    "this code, so only the dev threshold trips. Remove when @anthropic-ai/mcpb drops zod 3, " +
    "or once a zod-4 override is proven against the MCPB gates in hosted CI. Upstream tracker " +
    "for the advisory itself: https://github.com/colinhacks/zod/issues/1872"
};

/**
 * Temporary exceptions that apply only to the dependency graph a registry
 * consumer resolves. npm ignores an installed package's `overrides`, so this
 * list is intentionally separate from the source-tree allowlist above: that one
 * covers the source checkout's own graph, this one the graph a consumer resolves.
 * Every entry must name the unreachable surface and an upstream removal trigger.
 */
// 2026-10-01: registry consumers can resolve Transformers 4.3.0, whose
// sharp ^0.35.4 and onnxruntime-node 1.30.0 admit the patched dependencies.
// The hosted clean-consumer audit must prove the graph; do not retain the
// superseded 4.2.0 exceptions or allow new advisories to pass unnoticed.
export const CONSUMER_ALLOWLIST = {};

const SEV_RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const AUDIT_RETRY_ATTEMPTS = 3;
const AUDIT_RETRY_BACKOFF_MS = 5_000;
/** Per-attempt wall-clock bound on one `npm audit` call.
 *
 *  On 2026-09-03/04 the registry's advisory endpoint accepted connections and
 *  never answered. `npm audit` has no output until it answers, so the only
 *  bound was the job's outer `timeout 300s`, which killed the whole gate with a
 *  bare exit 124 — indistinguishable from a broken audit. With a per-attempt
 *  bound the hang becomes a recognized transient: it is retried like a 503, and
 *  when the retries run out the failure names the endpoint. 40 s × 3 attempts
 *  plus backoff is 135 s per scope; the entrypoint runs THREE scopes
 *  (source-prod, source-dev and published-consumer), so the audit bound alone
 *  is 405 s — plus the consumer scope's `npm pack` and
 *  `npm install --package-lock-only`.
 *
 *  A11-3a — the three scopes did NOT fit under the outer 300 s bound, so when
 *  the registry hung (the 2026-09-03 incident) the third scope was killed by
 *  the outer timeout with a bare exit 124 — exactly the "indistinguishable
 *  from a broken audit" ambiguity the per-attempt bound exists to remove. The
 *  outer bound is a REVIEWED literal npm command in both workflows; it is 600 s
 *  since 2026-12-05, which covers the 405 s of attempts plus the consumer
 *  scope's `npm pack` and `npm install --package-lock-only`, and the literal
 *  moved in both workflows together with the reviewed digests that pin it. */
const AUDIT_ATTEMPT_TIMEOUT_MS = 40_000;
const AUDIT_ATTEMPT_TIMEOUT_SOURCE = "check-audit-attempt-timeout";
const RETRYABLE_AUDIT_CODES = new Set([
  "E408",
  "E425",
  "E429",
  "E500",
  "E502",
  "E503",
  "E504",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "EPIPE",
  "ESOCKETTIMEDOUT",
  "ETIMEDOUT"
]);
const RETRYABLE_AUDIT_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const SAFE_AUDIT_CODE = /^[A-Z][A-Z0-9_]{0,31}$/u;
// FA-06 — a process that died on a fault signal never reached the deadline:
// Node reports the signal the child died on and leaves `code`/`errno` null, so
// "any string signal" was enough to impersonate the per-attempt timeout. The
// per-attempt kill is pinned to SIGKILL (see readAuditPayload), so SIGKILL is
// deliberately ABSENT here — it is what our own deadline produces, and an
// external SIGKILL is indistinguishable from it, which is why that family stays
// retryable rather than silently becoming fail-closed.
const AUDIT_FAULT_SIGNALS = new Set(["SIGABRT", "SIGBUS", "SIGFPE", "SIGILL", "SIGSEGV", "SIGSYS", "SIGTRAP"]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeAuditStatus(value) {
  if (Number.isInteger(value) && value >= 100 && value <= 599) return value;
  if (typeof value === "string" && /^[1-5]\d\d$/u.test(value)) return Number(value);
  return undefined;
}

function auditErrorFields(value) {
  if (!isRecord(value)) return undefined;
  const nestedError = isRecord(value.error) ? value.error : undefined;
  const rawCode = nestedError?.code ?? value.code;
  const code = typeof rawCode === "string" && SAFE_AUDIT_CODE.test(rawCode) ? rawCode : undefined;
  const statusCode = normalizeAuditStatus(
    nestedError?.statusCode ?? nestedError?.status ?? value.statusCode ?? value.status
  );
  return { code, statusCode };
}

function auditErrorDiagnostic(value) {
  const fields = auditErrorFields(value);
  if (!fields) return undefined;
  const parts = [fields.code ? `code=${fields.code}` : "", fields.statusCode ? `status=${fields.statusCode}` : ""];
  let diagnostic = parts.filter(Boolean).join(" ");
  // Only OUR synthetic timeout payload may add prose: registry payloads are
  // never echoed beyond a validated code/status (they can carry secrets).
  const error = isRecord(value.error) ? value.error : undefined;
  if (error?.source === AUDIT_ATTEMPT_TIMEOUT_SOURCE && typeof error.summary === "string") {
    diagnostic = `${diagnostic || "code=ETIMEDOUT"} (${error.summary})`;
  }
  if (diagnostic) return diagnostic;
  return Object.hasOwn(value, "error") ? "structured-error" : undefined;
}

/**
 * Read the stdout an `execFileSync` failure carries, without trusting its shape.
 * Only a string and a Buffer are read; anything else is refused rather than
 * coerced through a `toString` that may not be a function.
 *
 * @param {unknown} err - The thrown execFileSync error.
 * @returns {string|undefined} The stdout text, `""` when the child wrote none, `undefined` when the
 *   shape cannot be read.
 */
function auditOutputText(err) {
  const value = err.stdout;
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString();
  return undefined;
}

/**
 * Map an `execFileSync` failure whose child was KILLED onto a retryable
 * transient payload, whether or not that child wrote output before it died.
 *
 * A kill is never a report: the per-attempt deadline (the SIGKILL
 * `readAuditPayload` pins) and any signal name we cannot attribute produce a
 * payload the caller retries while attempts remain, and whatever partial
 * stdout such an attempt wrote is discarded instead of being parsed. Output
 * alone no longer decides this: an attempt that wrote half a report and was
 * then killed used to fall through to the caller, which read that output as
 * if the child had exited normally.
 *
 * A fault signal (SIGSEGV, SIGABRT, …) is explicitly NOT one of those reasons:
 * it is never attributed to the deadline. Reporting it as `ETIMEDOUT` would
 * mislabel the cause, and a retry would spend the budget on an attempt that
 * may die the same way. It returns `undefined`, and so does a child that
 * exited normally with a non-zero status — npm audit exits 1 when it finds
 * vulnerabilities, and that stdout is output to be validated, not a timeout.
 * An output shape that cannot be read is not a timeout either: the caller
 * fails closed instead of retrying something it cannot explain.
 *
 * The summary names the registry endpoint as an assumption, not a finding. For
 * a failure record that carries no fault-signal string, the code `ETIMEDOUT`,
 * `killed === true` or any string signal (the empty one included) makes a
 * retryable timeout whatever ended the child — an external signal or a
 * capture overflow included — provided stdout is a string, a Buffer or
 * absent; its content then only selects the summary. Anything else is not a
 * timeout, a kill whose stdout cannot be read included.
 *
 * @param {unknown} err - The thrown execFileSync error.
 * @param {number} timeoutMs - The bound that was applied.
 * @returns {object|undefined} A payload `retryableAuditError` recognizes.
 * @example
 * auditAttemptTimeoutPayload({ code: "ETIMEDOUT", signal: "SIGKILL", status: null, stdout: "" }, 40_000);
 * auditAttemptTimeoutPayload({ signal: "SIGSEGV", status: null, stdout: "" }, 40_000); // undefined
 * auditAttemptTimeoutPayload({ status: 1, stdout: '{"auditReportVersion":2}' }, 40_000); // undefined
 */
export function auditAttemptTimeoutPayload(err, timeoutMs) {
  if (!isRecord(err)) return undefined;
  const signal = typeof err.signal === "string" ? err.signal : undefined;
  if (signal !== undefined && AUDIT_FAULT_SIGNALS.has(signal)) return undefined;
  const timedOut = err.code === "ETIMEDOUT" || err.killed === true || signal !== undefined;
  if (!timedOut) return undefined;
  const output = auditOutputText(err);
  if (output === undefined) return undefined;
  const seconds = Math.round(timeoutMs / 1000);
  return {
    error: {
      code: "ETIMEDOUT",
      source: AUDIT_ATTEMPT_TIMEOUT_SOURCE,
      summary: output.trim()
        ? `npm audit was killed after writing partial output within ${seconds} s — ` +
          "the registry advisory endpoint did not finish answering"
        : `npm audit produced no output within ${seconds} s — ` + "the registry advisory endpoint did not answer"
    }
  };
}

/**
 * Return the stdout of an `execFileSync` failure only when the child EXITED
 * NORMALLY, so the output of a killed attempt is never taken as a report.
 *
 * A report is admitted only from a child that ran to its own exit: any signal
 * at all (the per-attempt deadline's SIGKILL, a fault signal, an unnamed or
 * numeric signal), a missing, non-integer or negative status, `killed === true`,
 * or a non-empty string error code (`ENOBUFS`, `ENOENT`, …) means the output may
 * be truncated, and a truncated report that happens to parse must not reach the
 * gate as evidence.
 *
 * @param {unknown} err - The thrown execFileSync error.
 * @returns {string|undefined} The stdout of a child that exited normally (absent stdout reads as
 *   empty), or `undefined` when the value is not a record, a signal of any kind is present, the
 *   status is not a non-negative integer, `killed` is `true`, a non-empty string `code` is set, or
 *   stdout is neither absent, a string nor a Buffer. Completeness is not checked here: a normal
 *   exit is necessary, not proof.
 * @example
 * auditAttemptCompletedOutput({ status: 1, signal: null, stdout: '{"auditReportVersion":2}' });
 * auditAttemptCompletedOutput({ status: null, signal: "SIGSEGV", stdout: '{"audit' }); // undefined
 */
export function auditAttemptCompletedOutput(err) {
  if (!isRecord(err)) return undefined;
  if (err.signal !== null && err.signal !== undefined) return undefined;
  if (!Number.isInteger(err.status) || err.status < 0) return undefined;
  if (err.killed === true) return undefined;
  if (typeof err.code === "string" && err.code.length > 0) return undefined;
  return auditOutputText(err);
}

/**
 * Identify only an explicit transient npm registry/transport error payload.
 * Report-shaped, contradictory, permanent and unknown payloads are never
 * retried. npm's own JSON audit-error renderer emits a top-level
 * `statusCode`; some transport paths instead expose a normalized error code.
 *
 * @param {unknown} value - Parsed `npm audit --json` payload.
 * @returns {{code?:string,statusCode?:number}|undefined} Safe retry signal.
 * @example
 * retryableAuditError({ statusCode: 503 }); // { statusCode: 503 }
 */
export function retryableAuditError(value) {
  if (
    !isRecord(value) ||
    Object.hasOwn(value, "auditReportVersion") ||
    Object.hasOwn(value, "vulnerabilities") ||
    Object.hasOwn(value, "metadata")
  ) {
    return undefined;
  }
  const fields = auditErrorFields(value);
  if (!fields || (!fields.code && fields.statusCode === undefined)) return undefined;

  const statusFromCode = fields.code && /^E([1-5]\d\d)$/u.test(fields.code) ? Number(fields.code.slice(1)) : undefined;
  if (statusFromCode !== undefined && fields.statusCode !== undefined && statusFromCode !== fields.statusCode) {
    return undefined;
  }
  if (fields.statusCode !== undefined && !RETRYABLE_AUDIT_STATUSES.has(fields.statusCode)) {
    return undefined;
  }

  const retryableCode = fields.code ? RETRYABLE_AUDIT_CODES.has(fields.code) : false;
  const retryableStatus = fields.statusCode !== undefined && RETRYABLE_AUDIT_STATUSES.has(fields.statusCode);
  if (fields.code && !retryableCode) return undefined;
  return retryableCode || retryableStatus ? fields : undefined;
}

function sleepMs(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Rank a severity string exactly: only a string that names a known severity
 * ranks, so an array or an inherited property key can never stand in for one.
 *
 * @param {unknown} severity - Severity as the report wrote it.
 * @returns {number|undefined} The rank, or `undefined` for an unknown severity.
 */
function severityRank(severity) {
  return typeof severity === "string" && Object.hasOwn(SEV_RANK, severity) ? SEV_RANK[severity] : undefined;
}

function advisoryTraceRank(packageName, vulnerabilities, visiting = new Set(), referrerSeverity = undefined) {
  if (visiting.has(packageName)) {
    // A CYCLE is not an incomplete trace. npm reports a package and the
    // sub-package that depends on it as each other's `via` (vitest and
    // @vitest/coverage-v8, for one), and every package of such a pair
    // carries the severity of the advisory that reaches them.
    //
    // The revisited member and the member that points at it must therefore
    // DECLARE THE SAME severity. Without that comparison the consistency
    // check would be a tautology for exactly the members it exists to
    // judge: the derived rank would contain the declared severity and
    // could never disagree with it. A cycle whose members disagree is not a
    // graph npm produces, so it is refused like any other inconsistency.
    // The cycle still has to reach an advisory object somewhere in its
    // closure; `traceReachesAdvisoryObject` is what refuses the ones that
    // never do.
    const revisited = vulnerabilities[packageName];
    const revisitedRank = isRecord(revisited) ? severityRank(revisited.severity) : undefined;
    if (revisitedRank === undefined || referrerSeverity === undefined) return undefined;
    return revisitedRank === referrerSeverity ? revisitedRank : undefined;
  }
  const vulnerability = vulnerabilities[packageName];
  if (!isRecord(vulnerability) || !Array.isArray(vulnerability.via) || vulnerability.via.length === 0) {
    return undefined;
  }
  const nextVisiting = new Set(visiting).add(packageName);
  let maximum = -1;
  for (const via of vulnerability.via) {
    const rank = isRecord(via)
      ? severityRank(via.severity)
      : typeof via === "string" && Object.hasOwn(vulnerabilities, via)
        ? advisoryTraceRank(via, vulnerabilities, nextVisiting, severityRank(vulnerability.severity))
        : undefined;
    if (rank === undefined) return undefined;
    maximum = Math.max(maximum, rank);
  }
  return maximum >= 0 ? maximum : undefined;
}

/**
 * Whether the `via` closure of `packageName` reaches at least one advisory
 * object. A report that declares a vulnerability and never reaches an advisory
 * carries no evidence for the severity it declares (C01). Any `via` entry that
 * is an object counts as one; its identity and severity are read by the
 * collector and the rank walk, not here.
 *
 * @param {string} packageName - Package whose closure is walked.
 * @param {Record<string, unknown>} vulnerabilities - The report's `vulnerabilities` map.
 * @param {Set<string>} [visiting] - Packages already on the current path.
 * @returns {boolean} True when an advisory object is reachable from the package.
 */
function traceReachesAdvisoryObject(packageName, vulnerabilities, visiting = new Set()) {
  if (visiting.has(packageName)) return false;
  const vulnerability = vulnerabilities[packageName];
  if (!isRecord(vulnerability) || !Array.isArray(vulnerability.via)) return false;
  const nextVisiting = new Set(visiting).add(packageName);
  for (const via of vulnerability.via) {
    if (isRecord(via)) return true;
    if (typeof via !== "string" || !Object.hasOwn(vulnerabilities, via)) continue;
    if (traceReachesAdvisoryObject(via, vulnerabilities, nextVisiting)) return true;
  }
  return false;
}

/**
 * Rank a severity for merging. An unrecognised severity ranks above every
 * known one, so a future severity still fails closed instead of being hidden by
 * a lower entry of the same advisory id.
 *
 * @param {unknown} severity - Severity string as the report wrote it.
 * @returns {number} Merge rank; `Number.POSITIVE_INFINITY` for an unknown severity.
 */
function advisoryMergeRank(severity) {
  const known = severityRank(severity);
  return known === undefined ? Number.POSITIVE_INFINITY : known;
}

/**
 * Record one advisory, keeping the HIGHEST severity seen for its id.
 *
 * C03 — the collector used to overwrite an id with the last entry it saw, so a
 * `critical` advisory followed by a `low` copy of the same id disappeared below
 * the threshold. A strictly LOWER severity is now refused, and a strictly
 * HIGHER one replaces the recorded entry; equal severities still collapse to a
 * single entry with the last title and module, exactly as before.
 *
 * @param {Map<string, {id: string, severity: string, title: string, module: string}>} found - Accumulator by id.
 * @param {{id: string, severity: string, title: string, module: string}} advisory - Candidate entry.
 * @returns {void}
 */
function recordAdvisory(found, advisory) {
  const previous = found.get(advisory.id);
  if (previous !== undefined && advisoryMergeRank(previous.severity) > advisoryMergeRank(advisory.severity)) {
    return;
  }
  found.set(advisory.id, advisory);
}

/**
 * Pure core — given an `npm audit --json` payload, return EVERY distinct
 * advisory it reports, with no severity floor and no allowlist applied.
 *
 * The staleness check needs this wider view: an allowlisted advisory that is
 * still reported is not stale, it is merely below the gate's threshold for its
 * graph. Filtering first made "disappeared" and "below threshold"
 * indistinguishable, so a legitimate dev-only waiver on a moderate advisory
 * was reported stale and the gate demanded its removal.
 *
 * Two losses are closed here. C01: a package whose whole `via` closure carries
 * no advisory object has nothing to collect, so it is reported under its own
 * `unanchored:<package>` key with the severity the report declares for it, `unknown` when that is
 * not a string —
 * that is what let a `critical` package inside a string-`via` cycle reach the
 * gate with an empty list. C03: one id at conflicting severities keeps the
 * highest entry in either order.
 *
 * @param {object} auditJson - parsed `npm audit --json`
 * @returns {Array<{id:string, severity:string, title:string, module:string}>}
 */
export function reportedAdvisories(auditJson) {
  const found = new Map();
  const vulnerabilities = auditJson?.vulnerabilities ?? {};
  for (const [pkg, v] of Object.entries(vulnerabilities)) {
    for (const via of v?.via ?? []) {
      if (via && typeof via === "object") {
        const url = typeof via.url === "string" ? via.url : "";
        const ghsa = /GHSA-[\w-]+/.exec(url)?.[0];
        const source =
          typeof via.source === "number" || typeof via.source === "string" ? `npm:${via.source}` : undefined;
        // GHSA is the stable allowlist key when present. A future non-GHSA npm
        // advisory must still fail closed instead of disappearing from the gate.
        const id = ghsa ?? source ?? (url ? `url:${url}` : `unidentified:${pkg}:${via.title ?? "advisory"}`);
        const sev = typeof (via.severity ?? v.severity) === "string" ? (via.severity ?? v.severity) : "unknown";
        recordAdvisory(found, { id, severity: sev, title: via.title ?? "", module: via.name ?? pkg });
      }
    }
  }
  for (const [pkg, v] of Object.entries(vulnerabilities)) {
    if (traceReachesAdvisoryObject(pkg, vulnerabilities)) continue;
    const severity = typeof v?.severity === "string" ? v.severity : "unknown";
    recordAdvisory(found, {
      id: `unanchored:${pkg}`,
      severity,
      title: "no advisory object in the via closure",
      module: pkg
    });
  }
  return [...found.values()];
}

/**
 * Pure core — given an `npm audit --json` payload, return the distinct advisories at or
 * above `minSeverity` that are NOT allowlisted. Exported so the test can prove the gate
 * isn't vacuous (a real advisory id fails; the allowlisted id passes).
 * @param {object} auditJson - parsed `npm audit --json`
 * @param {{minSeverity: keyof typeof SEV_RANK, allowlist: Record<string,string>}} opts
 * @returns {Array<{id:string, severity:string, title:string, module:string}>}
 */
export function offendingAdvisories(auditJson, { minSeverity, allowlist }) {
  const floor = SEV_RANK[minSeverity] ?? 2;
  return reportedAdvisories(auditJson).filter((advisory) => {
    const rank = severityRank(advisory.severity);
    // Unknown future severities fail closed. Known severities below the
    // configured floor retain the existing scoped behavior.
    if (rank !== undefined && rank < floor) return false;
    return !allowlist[advisory.id];
  });
}

/**
 * Reject npm error payloads and malformed/truncated output before advisory
 * extraction. npm may exit non-zero with JSON for either real findings or a
 * registry/network failure; only an audit report is safe to inspect.
 *
 * A report is also refused when a vulnerability's `via` closure never reaches
 * an advisory object (C01): the severity such a package declares has no
 * evidence behind it, and accepting the graph used to leave the gate with an
 * empty advisory list. A cycle whose members DO reach an advisory object stays
 * eligible here; the rank and metadata checks below still apply to it.
 *
 * @param {unknown} value - Parsed npm JSON output.
 * @returns {object} Valid npm audit report.
 */
export function validateAuditReport(value) {
  if (
    !isRecord(value) ||
    value.auditReportVersion !== 2 ||
    Object.hasOwn(value, "error") ||
    !isRecord(value.vulnerabilities) ||
    !isRecord(value.metadata) ||
    !isRecord(value.metadata.vulnerabilities)
  ) {
    const diagnostic = auditErrorDiagnostic(value);
    const suffix = diagnostic ? ` (${diagnostic})` : "";
    throw new Error(`npm audit returned an error or malformed report${suffix}; refusing to treat it as clean`);
  }
  const vulnerabilityNames = Object.keys(value.vulnerabilities);
  const severityCounts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  let traceIsValid = true;
  for (const name of vulnerabilityNames) {
    const vulnerability = value.vulnerabilities[name];
    const declaredRank = isRecord(vulnerability) ? severityRank(vulnerability.severity) : undefined;
    if (
      declaredRank === undefined ||
      advisoryTraceRank(name, value.vulnerabilities) !== declaredRank ||
      !traceReachesAdvisoryObject(name, value.vulnerabilities)
    ) {
      traceIsValid = false;
      break;
    }
    severityCounts[vulnerability.severity] += 1;
  }
  const metadataMatches =
    Number.isInteger(value.metadata.vulnerabilities.total) &&
    value.metadata.vulnerabilities.total === vulnerabilityNames.length &&
    Object.entries(severityCounts).every(([severity, count]) => value.metadata.vulnerabilities[severity] === count);
  if (!traceIsValid || !metadataMatches) {
    throw new Error("npm audit returned an incomplete advisory trace; refusing to treat it as clean");
  }
  return value;
}

/**
 * Validate an npm audit report, retrying only narrowly recognized transient
 * registry/transport payloads. Invalid JSON, schema drift, real reports and
 * permanent/unknown errors are evaluated once and fail closed.
 *
 * @param {() => unknown} attempt - Produce one already-parsed npm payload.
 * @param {object} options - Retry controls; injection points keep tests fast.
 * @param {number} [options.attempts=3] - Maximum payload attempts.
 * @param {number} [options.backoffMs=5000] - Linear backoff unit.
 * @param {(ms:number) => void} [options.sleep] - Synchronous delay function.
 * @param {(event:object) => void} [options.onRetry] - Sanitized retry observer.
 * @param {string} [options.label="audit"] - Fixed non-secret scope label.
 * @returns {object} A validated npm audit report.
 * @example
 * validateAuditReportWithRetry(() => cleanReport, { attempts: 1 });
 */
export function validateAuditReportWithRetry(
  attempt,
  {
    attempts = AUDIT_RETRY_ATTEMPTS,
    backoffMs = AUDIT_RETRY_BACKOFF_MS,
    sleep = sleepMs,
    onRetry = () => {},
    label = "audit"
  } = {}
) {
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new Error("npm audit retry attempts must be a positive integer");
  }
  for (let number = 1; number <= attempts; number++) {
    const value = attempt();
    const transient = retryableAuditError(value);
    if (!transient) return validateAuditReport(value);

    const diagnostic = auditErrorDiagnostic(value) ?? "transient-error";
    if (number === attempts) {
      throw new Error(
        `npm audit ${label} returned a retryable registry/transport error after ${attempts} attempts ` +
          `(${diagnostic}); refusing to treat it as clean`
      );
    }
    const delayMs = backoffMs * number;
    onRetry({ number, attempts, delayMs, diagnostic });
    sleep(delayMs);
  }
  throw new Error("unreachable npm audit retry state");
}

/**
 * Build a clean consumer manifest that installs the actual packed artifact.
 * All resolution-affecting fields come from that tarball's package.json;
 * the consumer root contributes no overrides.
 *
 * @param {string} packageName - Name reported by `npm pack --json`.
 * @param {string} tarballSpec - Absolute file: URL for the tarball.
 * @returns {object} A private clean-consumer manifest.
 */
export function packedConsumerManifest(packageName, tarballSpec) {
  return {
    name: "enquire-mcp-published-consumer-audit",
    version: "0.0.0",
    private: true,
    dependencies: { [packageName]: tarballSpec }
  };
}

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * Resolve the release channel from a strict SemVer package version.
 *
 * A prerelease identifier named `latest` is rejected rather than allowed to
 * alias the stable release channel. The release workflow imports this same
 * resolver, keeping release routing and consumer-exception policy in one
 * semantic space.
 *
 * This is NOT an npm dist-tag resolver: the GitHub-only release line publishes
 * to the GitHub Release, and npm remains an INTERNAL build tool (lockfile, `npm
 * ci`, `npm pack` for the canonical tarball). The channel name still routes the
 * release and still gates the consumer allowlist below, so the resolver keeps
 * its name and its semantics; only the publication target it used to name
 * changed.
 *
 * @param {string} version - Packed or source package version.
 * @returns {string} `latest` for stable versions, otherwise the first prerelease identifier.
 */
export function releaseChannelForVersion(version) {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) throw new Error(`invalid package version in packed artifact: ${version}`);
  const prerelease = match[4];
  if (!prerelease) return "latest";
  const channel = prerelease.split(".")[0];
  if (channel === "latest") {
    throw new Error(`prerelease version cannot target the stable release channel: ${version}`);
  }
  return channel;
}

/**
 * Consumer exceptions are permitted only on the explicit `rc` prerelease
 * channel. Stable versions and other prerelease channels receive an empty
 * effective allowlist, so neither a version bump nor a channel-shaped
 * prerelease can promote a known advisory to the stable release channel.
 *
 * The boundary is unchanged by the GitHub-only release line: the channel gate
 * is what keeps a temporary upstream exception off a stable release, and npm
 * publication is not what grants it.
 *
 * @param {string} version - Packed package version.
 * @param {Record<string,string>} allowlist - Configured RC-only exceptions.
 * @returns {Record<string,string>} Effective allowlist for this release channel.
 */
export function consumerAllowlistForVersion(version, allowlist) {
  return releaseChannelForVersion(version) === "rc" ? allowlist : {};
}

/**
 * Find exceptions whose advisory has disappeared from the resolved graph.
 *
 * @param {Array<{id:string}>} advisories - Every advisory the reports carry, unfiltered by threshold.
 * @param {Record<string,string>} allowlist - Expected temporary exceptions.
 * @returns {string[]} Stale GHSA ids that must be removed.
 */
export function staleAllowlistEntries(advisories, allowlist) {
  const observed = new Set(advisories.map((advisory) => advisory.id));
  return Object.keys(allowlist).filter((id) => !observed.has(id));
}

/**
 * Find exceptions missing either a removal instruction or upstream tracker URL.
 *
 * @param {Record<string,string>} allowlist - Temporary exception policy.
 * @returns {string[]} Invalid GHSA ids.
 */
export function invalidAllowlistEntries(allowlist) {
  return Object.entries(allowlist)
    .filter(([, reason]) => {
      const hasRemovalInstruction = /\bRemove\b/.test(reason);
      const hasGitHubIssue = (reason.match(/https:\/\/\S+/g) ?? []).some((candidate) => {
        try {
          const tracker = new URL(candidate.replace(/[),.;]+$/, ""));
          const segments = tracker.pathname.split("/").filter(Boolean);
          return (
            tracker.origin === "https://github.com" &&
            tracker.username === "" &&
            tracker.password === "" &&
            segments.length === 4 &&
            segments[2] === "issues" &&
            /^\d+$/.test(segments[3] ?? "")
          );
        } catch {
          return false;
        }
      });
      return !hasRemovalInstruction || !hasGitHubIssue;
    })
    .map(([id]) => id);
}

/**
 * Pure core — decide the whole gate from three already-validated reports.
 *
 * The entrypoint prints and exits from this verdict, so the thresholds, the
 * dev-only source allowlist and the RC-only consumer allowlist have exactly one
 * definition. Exported so a test can prove that a lost advisory fails the gate
 * for its own reason and not for a stale or invalid exception.
 *
 * @param {{prodAudit: object, devAudit: object, consumerAudit: object, consumerVersion: string}} scopes - Validated
 *   reports.
 * @returns {{offenders: Array<{id: string, severity: string, title: string, module: string}>, allowed: string[],
 *   staleSourceAllowlist: string[], staleConsumerAllowlist: string[], invalidSourceAllowlist: string[],
 *   invalidConsumerAllowlist: string[]}} The verdict.
 * @example
 * // `clean` is any report `validateAuditReport` already accepted.
 * evaluateAuditGate({ prodAudit: clean, devAudit: clean, consumerAudit: clean, consumerVersion: "4.0.0" });
 */
export function evaluateAuditGate({ prodAudit, devAudit, consumerAudit, consumerVersion }) {
  // A source exception is DEV-ONLY by construction. Passing ALLOWLIST to the prod
  // call too (it used to) let a waiver silently cover the production graph as well, so a
  // dependency that later became production-reachable would have been allowed without
  // anyone changing the allowlist.
  const prod = offendingAdvisories(prodAudit, { minSeverity: "moderate", allowlist: {} });
  const dev = offendingAdvisories(devAudit, { minSeverity: "high", allowlist: ALLOWLIST });
  const effectiveConsumerAllowlist = consumerAllowlistForVersion(consumerVersion, CONSUMER_ALLOWLIST);
  const consumer = offendingAdvisories(consumerAudit, {
    minSeverity: "moderate",
    allowlist: effectiveConsumerAllowlist
  });
  // One id that survives two scopes' filters keeps its highest severity here too (C03).
  const merged = new Map();
  for (const advisory of [...prod, ...dev, ...consumer]) recordAdvisory(merged, advisory);
  // Staleness asks "did this advisory disappear?", so it must see every reported
  // advisory, not only the ones at or above each graph's threshold: a dev-only
  // waiver on a moderate advisory is still live and must not be reported stale.
  const sourceReported = [...reportedAdvisories(prodAudit), ...reportedAdvisories(devAudit)];
  const consumerReported = reportedAdvisories(consumerAudit);
  return {
    offenders: [...merged.values()],
    allowed: Object.keys(effectiveConsumerAllowlist),
    staleSourceAllowlist: staleAllowlistEntries(sourceReported, ALLOWLIST),
    staleConsumerAllowlist: staleAllowlistEntries(consumerReported, CONSUMER_ALLOWLIST),
    invalidSourceAllowlist: invalidAllowlistEntries(ALLOWLIST),
    invalidConsumerAllowlist: invalidAllowlistEntries(CONSUMER_ALLOWLIST)
  };
}

function runNpm(args, options) {
  const { command, argsPrefix } = npmProcessSpec();
  return execFileSync(command, [...argsPrefix, ...args], {
    ...options,
    // `npm publish --dry-run` exports npm_config_dry_run=true to child
    // processes. The audit's throwaway pack/install must still materialize.
    env: { ...process.env, ...options?.env, npm_config_dry_run: "false" }
  });
}

function readAuditPayload(scopeFlag, cwd) {
  let output;
  try {
    output = runNpm(["audit", scopeFlag, "--json"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: AUDIT_ATTEMPT_TIMEOUT_MS,
      killSignal: "SIGKILL"
    });
  } catch (err) {
    // A silent hang killed by the per-attempt bound is a transient, not a report
    // — and so is a non-fault kill that already wrote partial output (C02).
    const timedOut = auditAttemptTimeoutPayload(err, AUDIT_ATTEMPT_TIMEOUT_MS);
    if (timedOut) return timedOut;
    // npm audit exits non-zero when vulns exist; the JSON is still on stdout —
    // but only the output of a child that exited normally is trusted as complete.
    const completed = auditAttemptCompletedOutput(err);
    if (completed === undefined) {
      // Only validated fields are echoed — a safe code, a string signal, an integer status:
      // the raw failure may carry registry text.
      const code = isRecord(err) && typeof err.code === "string" && SAFE_AUDIT_CODE.test(err.code) ? err.code : "none";
      const signal = isRecord(err) && typeof err.signal === "string" ? err.signal : "none";
      const status = isRecord(err) && Number.isInteger(err.status) ? err.status : "none";
      throw new Error(
        `npm audit did not exit normally (code=${code}, signal=${signal}, status=${status}); ` +
          "refusing to treat its output as a report"
      );
    }
    output = completed;
    if (!output.trim()) throw new Error(`npm audit produced no JSON: ${err?.message ?? err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch (err) {
    throw new Error(`npm audit produced invalid JSON: ${err?.message ?? err}`);
  }
  return parsed;
}

function runAudit(scopeFlag, cwd = REPO_ROOT, label = "audit") {
  return validateAuditReportWithRetry(() => readAuditPayload(scopeFlag, cwd), {
    label,
    onRetry: ({ number, attempts, delayMs, diagnostic }) => {
      console.error(
        `[check-audit] WARN — ${label} ${diagnostic}; retrying after ${delayMs} ms (${number}/${attempts})`
      );
    }
  });
}

function runPublishedConsumerAudit() {
  const dir = mkdtempSync(path.join(tmpdir(), "enquire-consumer-audit-"));
  try {
    const packed = JSON.parse(
      runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", dir], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      })
    )?.[0];
    if (
      !packed ||
      typeof packed.name !== "string" ||
      typeof packed.version !== "string" ||
      typeof packed.filename !== "string" ||
      path.basename(packed.filename) !== packed.filename ||
      !packed.filename.endsWith(".tgz")
    ) {
      throw new Error("npm pack returned an invalid artifact description");
    }
    const tarballPath = path.join(dir, packed.filename);
    const consumerDir = path.join(dir, "consumer");
    mkdirSync(consumerDir);
    writeFileSync(
      path.join(consumerDir, "package.json"),
      `${JSON.stringify(packedConsumerManifest(packed.name, pathToFileURL(tarballPath).href), null, 2)}\n`
    );
    runNpm(["install", "--package-lock-only", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund"], {
      cwd: consumerDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { audit: runAudit("--omit=dev", consumerDir, "published-consumer"), version: packed.version };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (isEntrypoint(import.meta.url)) {
  // Same thresholds as the bare gate this replaces: prod ≥ moderate, dev ≥ high.
  const prodAudit = runAudit("--omit=dev", REPO_ROOT, "source-prod");
  const devAudit = runAudit("--include=dev", REPO_ROOT, "source-dev");
  const { audit: consumerAudit, version: consumerVersion } = runPublishedConsumerAudit();
  const verdict = evaluateAuditGate({ prodAudit, devAudit, consumerAudit, consumerVersion });
  if (verdict.offenders.length > 0) {
    console.error("[check-audit] FAIL — advisories not in the documented allowlist:");
    for (const a of verdict.offenders) console.error(`  ${a.id} (${a.severity}) ${a.module} — ${a.title}`);
    console.error(
      "\nFix the dependency, or add the advisory ID to the source allowlist or RC-only consumer allowlist."
    );
    process.exit(1);
  }
  if (verdict.staleSourceAllowlist.length > 0 || verdict.staleConsumerAllowlist.length > 0) {
    console.error(
      `[check-audit] FAIL — stale allowlist entries (advisory absent from current audit report): ` +
        [
          verdict.staleSourceAllowlist.length ? `source=${verdict.staleSourceAllowlist.join(",")}` : "",
          verdict.staleConsumerAllowlist.length ? `consumer=${verdict.staleConsumerAllowlist.join(",")}` : ""
        ]
          .filter(Boolean)
          .join(" ")
    );
    console.error("Remove the currently unobserved exception instead of carrying a silent permanent waiver.");
    process.exit(1);
  }
  if (verdict.invalidSourceAllowlist.length > 0 || verdict.invalidConsumerAllowlist.length > 0) {
    console.error(
      `[check-audit] FAIL — exceptions lack a removal instruction or upstream URL: ` +
        [
          verdict.invalidSourceAllowlist.length ? `source=${verdict.invalidSourceAllowlist.join(",")}` : "",
          verdict.invalidConsumerAllowlist.length ? `consumer=${verdict.invalidConsumerAllowlist.join(",")}` : ""
        ]
          .filter(Boolean)
          .join(" ")
    );
    process.exit(1);
  }
  console.log(
    `[check-audit] OK — source tree and published-consumer resolution have no un-allowlisted advisories ` +
      `(prod ≥ moderate, dev ≥ high). Temporary consumer-only upstream exceptions: ${verdict.allowed.join(", ")}.`
  );
}
