// v3.10.0-rc.50 — unit test for the scoped npm-audit gate (scripts/check-audit.mjs).
// Proves the allowlist logic isn't vacuous: an un-allowlisted advisory at/above the
// threshold fails; the documented one passes; below-threshold is ignored.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error — .mjs script, no types; we exercise the pure exported core.
import {
  ALLOWLIST,
  auditAttemptCompletedOutput,
  auditAttemptTimeoutPayload,
  CONSUMER_ALLOWLIST,
  consumerAllowlistForVersion,
  evaluateAuditGate,
  invalidAllowlistEntries,
  npmProcessSpec,
  offendingAdvisories,
  packedConsumerManifest,
  releaseChannelForVersion,
  reportedAdvisories,
  retryableAuditError,
  staleAllowlistEntries,
  validateAuditReport,
  validateAuditReportWithRetry
} from "../scripts/check-audit.mjs";

const sample = {
  vulnerabilities: {
    "js-yaml": {
      severity: "moderate",
      via: [
        {
          url: "https://github.com/advisories/GHSA-h67p-54hq-rp68",
          severity: "moderate",
          title: "merge-key DoS",
          name: "js-yaml"
        }
      ]
    },
    "gray-matter": { severity: "moderate", via: ["js-yaml"] }, // inherited (string via — no own GHSA)
    "evil-pkg": {
      severity: "high",
      via: [
        { url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", severity: "high", title: "RCE", name: "evil-pkg" }
      ]
    },
    "non-ghsa-pkg": {
      severity: "high",
      via: [{ source: 4242, severity: "high", title: "Future npm advisory", name: "non-ghsa-pkg" }]
    },
    "unknown-severity-pkg": {
      severity: "severe",
      via: [{ source: 4243, severity: "severe", title: "Future severity", name: "unknown-severity-pkg" }]
    },
    "noisy-pkg": {
      severity: "low",
      via: [
        { url: "https://github.com/advisories/GHSA-dddd-eeee-ffff", severity: "low", title: "minor", name: "noisy-pkg" }
      ]
    }
  }
};

// The gate LOGIC is exercised with an explicit local allowlist (decoupled from
// both live source/consumer policies).
const TEST_ALLOW = { "GHSA-h67p-54hq-rp68": "test-only documented entry" };

// The GitHub-only release line renamed the channel step (it no longer resolves an
// npm dist-tag — npm stays an internal build tool and the GitHub Release is the
// only publication channel). The resolver itself is still the shared one, so the
// step must keep importing it instead of re-deriving the channel inline.
function releaseWorkflowUsesSharedChannelResolver(source: string): boolean {
  const step = /- name: Resolve release channel from version[\s\S]*?(?=\n {6}- name:)/.exec(source)?.[0] ?? "";
  return (
    step.includes("import { releaseChannelForVersion } from './scripts/check-audit.mjs';") &&
    step.includes("console.log(releaseChannelForVersion(v));") &&
    !step.includes(".match(")
  );
}

describe("check-audit scoped gate (rc.50)", () => {
  it("flags an un-allowlisted advisory at/above threshold (NEGATIVE control — not vacuous)", () => {
    const offenders = offendingAdvisories(sample, { minSeverity: "moderate", allowlist: TEST_ALLOW });
    const ids = offenders.map((o: { id: string }) => o.id);
    expect(ids).toContain("GHSA-aaaa-bbbb-cccc"); // the un-allowlisted high MUST fail the gate
    expect(ids).toContain("npm:4242"); // a non-GHSA advisory MUST NOT disappear from the gate
    expect(ids).toContain("npm:4243"); // a future severity MUST fail closed, not rank below the floor
    expect(ids).not.toContain("GHSA-h67p-54hq-rp68"); // an allowlisted advisory is allowed
    expect(ids).not.toContain("GHSA-dddd-eeee-ffff"); // below threshold (low < moderate) ignored
  });

  it("passes clean once only the (locally-)allowlisted advisory remains (POSITIVE)", () => {
    const onlyAllowlisted = { vulnerabilities: { "js-yaml": sample.vulnerabilities["js-yaml"] } };
    expect(offendingAdvisories(onlyAllowlisted, { minSeverity: "moderate", allowlist: TEST_ALLOW })).toEqual([]);
  });

  it("keeps both allowlists minimal and rejects stale or invalid exceptions (drift guard)", () => {
    // v3.10.0-rc.53 — the js-yaml advisory was RESOLVED (gray-matter dropped), so the
    // source-tree allowlist returned to empty. Published consumers cannot inherit this
    // package's root overrides, so their exact temporary exceptions are tracked
    // separately and may neither grow nor silently outlive the current audit evidence.
    //
    // 2026-12-04 — the node-forge exception (GHSA-86w9-cpqp-85rv) is retired: the advisory was
    // updated on 2026-12-01 with a first patched version (1.4.1, vulnerable range `<= 1.4.0`), so
    // the waiver's premise was false and the tree carries a root override instead.
    //
    // 2026-12-05 — ONE source exception is carried again, and it is a different one:
    // GHSA-mrhx-c7xc-m3w5 is reported for the zod 3.25.76 copy the dev-only @anthropic-ai/mcpb
    // packaging gate requires, and npm reports `fixAvailable: false`. Pinning the EXACT key list
    // is what keeps this a drift guard in both directions: a second, unplanned waiver fails here,
    // and so does a waiver that outlives its advisory.
    expect(Object.keys(ALLOWLIST)).toEqual(["GHSA-mrhx-c7xc-m3w5"]);
    expect(Object.keys(CONSUMER_ALLOWLIST)).toEqual([]);
    // The source allowlist was empty until now, so the "rationale + upstream tracker" rule was
    // vacuously satisfied for it and never asserted. With a live entry it must be checked, or the
    // rule the gate documents is unenforced exactly where it now matters.
    expect(invalidAllowlistEntries(ALLOWLIST)).toEqual([]);
    expect(invalidAllowlistEntries(CONSUMER_ALLOWLIST)).toEqual([]);
    expect(
      staleAllowlistEntries(
        Object.keys(CONSUMER_ALLOWLIST).map((id) => ({ id })),
        CONSUMER_ALLOWLIST
      )
    ).toEqual([]);
    expect(
      staleAllowlistEntries([{ id: "GHSA-still-observed" }], {
        "GHSA-still-observed": "Remove at upstream URL",
        "GHSA-now-fixed": "Remove at upstream URL"
      })
    ).toEqual(["GHSA-now-fixed"]);

    // A live dev-only waiver below the dev threshold (high) is NOT stale: it is
    // merely under the floor. Before this, the staleness check consumed the
    // THRESHOLDED set, so "disappeared" and "below threshold" were
    // indistinguishable and the gate demanded removal of a valid exception.
    const belowFloorDev = {
      vulnerabilities: {
        "dev-only": {
          name: "dev-only",
          severity: "moderate",
          via: [
            {
              source: 1094,
              name: "dev-only",
              severity: "moderate",
              title: "moderate dev advisory",
              url: "https://github.com/advisories/GHSA-below-below-below"
            }
          ]
        }
      }
    };
    const belowFloorAllow = { "GHSA-below-below-below": "Remove at https://github.com/o/r/issues/1" };
    expect(offendingAdvisories(belowFloorDev, { minSeverity: "high", allowlist: {} })).toEqual([]);
    expect(reportedAdvisories(belowFloorDev).map((a) => a.id)).toEqual(["GHSA-below-below-below"]);
    expect(staleAllowlistEntries(reportedAdvisories(belowFloorDev), belowFloorAllow)).toEqual([]);
    // NOT weakened: an entry whose advisory really left the report is still stale.
    expect(staleAllowlistEntries([], belowFloorAllow)).toEqual(["GHSA-below-below-below"]);
    expect(
      invalidAllowlistEntries({
        "GHSA-no-removal": "https://github.com/upstream/issues/1",
        "GHSA-no-url": "Remove when upstream fixes it",
        "GHSA-spoofed-host": "Remove when https://evil.example/?next=https://github.com/org/repo/issues/1"
      })
    ).toEqual(["GHSA-no-removal", "GHSA-no-url", "GHSA-spoofed-host"]);

    const published = packedConsumerManifest("@oomkapwn/enquire-mcp", "file:///tmp/enquire-mcp.tgz");
    expect(published).toEqual({
      name: "enquire-mcp-published-consumer-audit",
      version: "0.0.0",
      private: true,
      dependencies: { "@oomkapwn/enquire-mcp": "file:///tmp/enquire-mcp.tgz" }
    });
    expect(published).not.toHaveProperty("devDependencies");
    expect(published).not.toHaveProperty("overrides");

    expect(() =>
      validateAuditReport({
        message: "request failed",
        error: { code: "E503" }
      })
    ).toThrow(/refusing to treat it as clean/);
    expect(() =>
      validateAuditReport({
        auditReportVersion: 2,
        vulnerabilities: [],
        metadata: { vulnerabilities: [] }
      })
    ).toThrow(/malformed report/);
    expect(
      validateAuditReport({
        auditReportVersion: 2,
        vulnerabilities: {},
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } }
      })
    ).toHaveProperty("auditReportVersion", 2);
    expect(() =>
      validateAuditReport({
        auditReportVersion: 2,
        vulnerabilities: {
          broken: { severity: "critical", via: [] }
        },
        metadata: { vulnerabilities: { critical: 1, total: 1 } }
      })
    ).toThrow(/incomplete advisory trace/);
    expect(() =>
      validateAuditReport({
        auditReportVersion: 2,
        vulnerabilities: {
          broken: {
            severity: "critical",
            via: [{ source: 1, severity: "low", title: "severity mismatch" }]
          }
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 1, total: 1 } }
      })
    ).toThrow(/incomplete advisory trace/);

    // npm reports a package and the sub-package that depends on it as each
    // other's `via` (vitest and @vitest/coverage-v8, for one). That CYCLE is
    // a fixed point, not an incomplete trace: the report must be accepted
    // when every other branch of the chain agrees with the declared severity.
    const cyclicReport = {
      auditReportVersion: 2,
      vulnerabilities: {
        "@vitest/coverage-v8": { severity: "moderate", via: ["vitest"] },
        "@vitest/mocker": {
          severity: "moderate",
          via: [{ source: 1, severity: "moderate", title: "mock registration advisory" }]
        },
        vitest: { severity: "moderate", via: ["@vitest/coverage-v8", "@vitest/mocker"] }
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 3, high: 0, critical: 0, total: 3 } }
    };
    expect(validateAuditReport(cyclicReport)).toHaveProperty("auditReportVersion", 2);
    // The cycle is accepted, and the gate still COUNTS the advisory it
    // carries: accepting the graph never lowers the severity bar.
    expect(
      offendingAdvisories(cyclicReport, { minSeverity: "moderate", allowlist: {} }).map(
        (offender: { id: string; severity: string }) => [offender.id, offender.severity]
      )
    ).toEqual([["npm:1", "moderate"]]);
    // NEGATIVE: the cycle resolves, but the OTHER branch of the chain
    // disagrees with the declared severity — the report must still fail closed.
    expect(() =>
      validateAuditReport({
        auditReportVersion: 2,
        vulnerabilities: {
          "@vitest/coverage-v8": { severity: "moderate", via: ["vitest"] },
          "@vitest/mocker": {
            severity: "high",
            via: [{ source: 1, severity: "high", title: "mock registration advisory" }]
          },
          vitest: { severity: "moderate", via: ["@vitest/coverage-v8", "@vitest/mocker"] }
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 2, high: 1, critical: 0, total: 3 } }
      })
    ).toThrow(/incomplete advisory trace/);

    // A cycle whose members DECLARE DIFFERENT severities is not a graph npm
    // produces, so it is refused like any other inconsistency — without that
    // comparison the check would be a tautology for the cycle's own members.
    expect(() =>
      validateAuditReport({
        auditReportVersion: 2,
        vulnerabilities: {
          "@vitest/coverage-v8": { severity: "high", via: ["vitest"] },
          vitest: { severity: "moderate", via: ["@vitest/coverage-v8"] }
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 1, critical: 0, total: 2 } }
      })
    ).toThrow(/incomplete advisory trace/);

    // C01 — a cycle with no advisory object in its closure has no severity an
    // advisory backs, so the report is refused instead of being read as a
    // consistent graph, and the collector still reports the declared severity.
    const unanchoredCycle = {
      auditReportVersion: 2,
      vulnerabilities: {
        "@vitest/coverage-v8": { severity: "moderate", via: ["vitest"] },
        vitest: { severity: "moderate", via: ["@vitest/coverage-v8"] }
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 2, high: 0, critical: 0, total: 2 } }
    };
    expect(() => validateAuditReport(unanchoredCycle)).toThrow(/incomplete advisory trace/);
    // Both members are reported with the severity the report declares for them,
    // not only a package that points at itself.
    const cycleAdvisories = reportedAdvisories(unanchoredCycle);
    expect(cycleAdvisories).toHaveLength(2);
    expect(cycleAdvisories[0]).toMatchObject({ id: "unanchored:@vitest/coverage-v8", severity: "moderate" });
    expect(cycleAdvisories[1]).toMatchObject({ id: "unanchored:vitest", severity: "moderate" });
    expect(offendingAdvisories(unanchoredCycle, { minSeverity: "moderate", allowlist: {} })).toHaveLength(2);

    // C01 — a package that points at itself is the degenerate cycle: it is
    // refused, and the collector reports its declared severity instead of
    // returning an empty list.
    const selfViaReport = {
      auditReportVersion: 2,
      vulnerabilities: {
        vitest: { severity: "critical", via: ["vitest"] }
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 1, total: 1 } }
    };
    expect(() => validateAuditReport(selfViaReport)).toThrow(/incomplete advisory trace/);
    const selfViaAdvisories = reportedAdvisories(selfViaReport);
    expect(selfViaAdvisories).toHaveLength(1);
    expect(selfViaAdvisories[0]).toMatchObject({ severity: "critical", module: "vitest" });

    const cleanAuditReport = {
      auditReportVersion: 2,
      vulnerabilities: {},
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } }
    };
    expect(
      retryableAuditError({
        message: "503 Service Unavailable",
        method: "POST",
        uri: "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk",
        headers: {},
        statusCode: 503,
        body: "upstream unavailable"
      })
    ).toMatchObject({ statusCode: 503 });
    expect(retryableAuditError({ error: { code: "EAI_AGAIN" } })).toMatchObject({ code: "EAI_AGAIN" });
    expect(retryableAuditError({ auditReportVersion: 2, statusCode: 503 })).toBeUndefined();

    let transientAttempts = 0;
    const retrySleeps: number[] = [];
    const retryWarnings: Array<{ number: number; attempts: number; delayMs: number; diagnostic: string }> = [];
    const recoveredAudit = validateAuditReportWithRetry(
      () => {
        transientAttempts++;
        return transientAttempts < 3
          ? {
              message: "registry response contains SECRET-MESSAGE",
              method: "POST",
              uri: "https://token@registry.npmjs.org/-/npm/v1/security/advisories/bulk",
              headers: { authorization: "SECRET-HEADER" },
              statusCode: 503,
              body: "SECRET-BODY"
            }
          : cleanAuditReport;
      },
      {
        backoffMs: 5,
        sleep: (ms: number) => retrySleeps.push(ms),
        onRetry: (event: { number: number; attempts: number; delayMs: number; diagnostic: string }) =>
          retryWarnings.push(event),
        label: "published-consumer"
      }
    );
    expect(recoveredAudit).toEqual(cleanAuditReport);
    expect(transientAttempts).toBe(3);
    expect(retrySleeps).toEqual([5, 10]);
    expect(retryWarnings.map((event) => event.diagnostic)).toEqual(["status=503", "status=503"]);

    // A silent hang: execFileSync kills the attempt, there is no stdout. That is a
    // transient with a NAME, not "no JSON" and not a bare exit 124 from the job.
    const hang = auditAttemptTimeoutPayload({ killed: true, signal: "SIGKILL", stdout: "" }, 40_000);
    expect(retryableAuditError(hang)).toMatchObject({ code: "ETIMEDOUT" });
    expect(() =>
      validateAuditReportWithRetry(() => hang, { attempts: 2, backoffMs: 1, sleep: () => {}, label: "source" })
    ).toThrow(/after 2 attempts \(code=ETIMEDOUT \(npm audit produced no output within 40 s/);
    // NEGATIVE: output present (vulnerabilities make npm exit non-zero) is a report,
    // and an unrelated failure is not a timeout — both keep the fail-closed path.
    expect(auditAttemptTimeoutPayload({ status: 1, stdout: '{"auditReportVersion":2}' }, 40_000)).toBeUndefined();
    expect(auditAttemptTimeoutPayload({ code: "ENOENT", stdout: "" }, 40_000)).toBeUndefined();
    expect(JSON.stringify(retryWarnings)).not.toMatch(/SECRET|registry\.npmjs\.org/);

    let exhaustedAttempts = 0;
    expect(() =>
      validateAuditReportWithRetry(
        () => {
          exhaustedAttempts++;
          return { statusCode: 503, message: "SECRET-FINAL" };
        },
        { attempts: 3, backoffMs: 0, sleep: () => {}, label: "published-consumer" }
      )
    ).toThrow(/after 3 attempts \(status=503\); refusing to treat it as clean/);
    expect(exhaustedAttempts).toBe(3);

    const advisoryReport = {
      auditReportVersion: 2,
      vulnerabilities: {
        "evil-pkg": {
          severity: "high",
          via: [
            {
              url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
              severity: "high",
              title: "RCE",
              name: "evil-pkg"
            }
          ]
        }
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } }
    };
    let advisoryAttempts = 0;
    let advisorySleeps = 0;
    const validatedAdvisory = validateAuditReportWithRetry(
      () => {
        advisoryAttempts++;
        return advisoryReport;
      },
      { sleep: () => advisorySleeps++ }
    );
    expect(advisoryAttempts).toBe(1);
    expect(advisorySleeps).toBe(0);
    expect(
      offendingAdvisories(validatedAdvisory, { minSeverity: "moderate", allowlist: {} }).map(
        (advisory: { id: string }) => advisory.id
      )
    ).toContain("GHSA-aaaa-bbbb-cccc");

    const immediateFailures = [
      { name: "permanent status", value: { statusCode: 401, message: "not authorized" } },
      { name: "unknown code", value: { error: { code: "EUNKNOWN", summary: "SECRET-UNKNOWN" } } },
      { name: "contradictory signals", value: { error: { code: "E503", statusCode: 401 } } },
      {
        name: "report-shaped error",
        value: {
          ...cleanAuditReport,
          error: { code: "E503", statusCode: 503 }
        }
      },
      { name: "malformed payload", value: {} }
    ];
    for (const { name, value } of immediateFailures) {
      let calls = 0;
      const failure = (() => {
        try {
          validateAuditReportWithRetry(
            () => {
              calls++;
              return value;
            },
            { sleep: () => expect.fail(`${name} must not sleep`) }
          );
          return null;
        } catch (error) {
          return error;
        }
      })();
      expect(calls, name).toBe(1);
      expect(failure, name).toBeInstanceOf(Error);
      expect((failure as Error).message, name).toMatch(/refusing to treat it as clean/);
      expect((failure as Error).message, name).not.toMatch(/SECRET|registry\.npmjs\.org/);
    }

    expect(npmProcessSpec("linux", {}, "/usr/bin/node")).toEqual({ command: "npm", argsPrefix: [] });
    expect(
      npmProcessSpec(
        "win32",
        { npm_execpath: "C:\\Users\\A&B\\node_modules\\npm\\bin\\npm-cli.js" },
        "C:\\Program Files\\nodejs\\node.exe"
      )
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      argsPrefix: ["C:\\Users\\A&B\\node_modules\\npm\\bin\\npm-cli.js"]
    });
    expect(() => npmProcessSpec("win32", {}, "C:\\node.exe")).toThrow(/npm CLI path unavailable/);

    expect(consumerAllowlistForVersion("3.11.7-rc.8", CONSUMER_ALLOWLIST)).toBe(CONSUMER_ALLOWLIST);
    expect(consumerAllowlistForVersion("4.0.0-rc.1", CONSUMER_ALLOWLIST)).toBe(CONSUMER_ALLOWLIST);
    expect(consumerAllowlistForVersion("3.11.7", CONSUMER_ALLOWLIST)).toEqual({});
    expect(consumerAllowlistForVersion("3.11.7+build.1", CONSUMER_ALLOWLIST)).toEqual({});
    expect(consumerAllowlistForVersion("3.11.7-beta.1", CONSUMER_ALLOWLIST)).toEqual({});
    // The shipped CONSUMER_ALLOWLIST is empty, so the assertions above cannot
    // distinguish "granted on rc" from "never granted". The RC-only boundary must
    // survive the GitHub-only release line (npm is now an internal build tool and
    // publishes nothing), so it is exercised against a NON-EMPTY exception list:
    // granted on the rc channel, withheld on every other channel.
    const nonEmptyConsumerAllowlist = { "GHSA-test-only": "Remove at https://github.com/o/r/issues/1" };
    expect(consumerAllowlistForVersion("3.11.7-rc.8", nonEmptyConsumerAllowlist)).toBe(nonEmptyConsumerAllowlist);
    expect(consumerAllowlistForVersion("3.11.7", nonEmptyConsumerAllowlist)).toEqual({});
    expect(consumerAllowlistForVersion("3.11.7-beta.1", nonEmptyConsumerAllowlist)).toEqual({});
    expect(consumerAllowlistForVersion("3.11.7+build.1", nonEmptyConsumerAllowlist)).toEqual({});
    expect(() => consumerAllowlistForVersion("3.11.7-latest.1", CONSUMER_ALLOWLIST)).toThrow(
      /cannot target the stable release channel/
    );
    expect(() => consumerAllowlistForVersion("not-semver", CONSUMER_ALLOWLIST)).toThrow(/invalid package version/);

    expect(releaseChannelForVersion("3.11.7")).toBe("latest");
    expect(releaseChannelForVersion("3.11.7+build.1")).toBe("latest");
    expect(releaseChannelForVersion("3.11.7-rc")).toBe("rc");
    expect(releaseChannelForVersion("3.11.7-rc.8+build.1")).toBe("rc");
    expect(releaseChannelForVersion("3.11.7-alpha-3")).toBe("alpha-3");
    expect(() => releaseChannelForVersion("03.11.7-rc.8")).toThrow(/invalid package version/);

    const releaseWorkflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    expect(releaseWorkflowUsesSharedChannelResolver(releaseWorkflow)).toBe(true);
    const preFixInlineResolver = releaseWorkflow.replace(
      "console.log(releaseChannelForVersion(v));",
      "console.log(v.match(/-([a-z]+)/)?.[1] ?? 'latest');"
    );
    expect(releaseWorkflowUsesSharedChannelResolver(preFixInlineResolver)).toBe(false);
    // NEGATIVE: the helper must also fail when the channel step itself is renamed
    // away, so a workflow that stops using the shared resolver cannot pass by
    // dropping the step the helper looks for.
    expect(
      releaseWorkflowUsesSharedChannelResolver(
        releaseWorkflow.replace("Resolve release channel from version", "Resolve npm dist-tag from version")
      )
    ).toBe(false);
  });
});

// FA-06 — `auditAttemptTimeoutPayload` counted ANY string signal as the
// per-attempt deadline, so an audit process that died on SIGSEGV with empty
// stdout was reported as ETIMEDOUT "the registry advisory endpoint did not
// answer" and spent the retry budget on attempts that would die identically.
// The shapes below are what `execFileSync` ACTUALLY throws (probed on
// Node 25.9.0): a deadline kill carries errno ETIMEDOUT and the pinned
// SIGKILL with NO `killed` flag, while a crash carries the signal it died on
// with `code`/`errno` null. `killed` does not exist on a sync spawn result at
// all — the fixture asserting it covers a shape the runtime never emits, so
// both shapes are asserted here.
describe("FA-06: a process crash is not impersonated as the endpoint timeout", () => {
  it("the deadline's real shape is still a retryable timeout", () => {
    // Positive, taken from a real execFileSync timeout rather than from memory.
    const real = auditAttemptTimeoutPayload(
      { code: "ETIMEDOUT", errno: -60, signal: "SIGKILL", status: null, stdout: "" },
      40_000
    );
    expect(retryableAuditError(real)).toMatchObject({ code: "ETIMEDOUT" });
    // The pre-existing `killed: true` fixture is kept: it still maps to a
    // timeout, so narrowing the signal branch cannot regress that shape.
    const killed = auditAttemptTimeoutPayload({ killed: true, signal: "SIGKILL", stdout: "" }, 40_000);
    expect(retryableAuditError(killed)).toMatchObject({ code: "ETIMEDOUT" });
  });

  it("NEGATIVE: fault signals never become a retryable timeout", () => {
    for (const signal of ["SIGSEGV", "SIGABRT", "SIGBUS", "SIGILL", "SIGFPE", "SIGTRAP", "SIGSYS"]) {
      const payload = auditAttemptTimeoutPayload({ code: null, errno: null, signal, status: null, stdout: "" }, 40_000);
      expect(payload, signal).toBeUndefined();
      expect(retryableAuditError(payload), signal).toBeUndefined();
    }
  });

  it("a crash keeps the caller's fail-closed path instead of burning retries", () => {
    // What readAuditPayload does with a failure of this kind (a crash): no
    // timeout payload, and no completed output either, so it refuses instead
    // of parsing.
    const crash = { code: null, errno: null, signal: "SIGSEGV", status: null, stdout: "" };
    expect(auditAttemptTimeoutPayload(crash, 40_000)).toBeUndefined();
    expect(auditAttemptCompletedOutput(crash)).toBeUndefined();
  });

  it("an unclassifiable kill stays retryable — SIGKILL is what OUR deadline sends", () => {
    // The regression guard for this fix: SIGKILL is our own killSignal
    // (readAuditPayload pins it), so it must stay OUT of the fault set, and an
    // external SIGTERM/SIGKILL we cannot attribute keeps its retries rather
    // than silently becoming fail-closed.
    for (const signal of ["SIGKILL", "SIGTERM"]) {
      const payload = auditAttemptTimeoutPayload({ code: null, errno: null, signal, status: null, stdout: "" }, 40_000);
      expect(retryableAuditError(payload), signal).toMatchObject({ code: "ETIMEDOUT" });
    }
  });
});

// C01 (F-01) / C03 (F-02) — two ways an advisory could reach the gate and still
// leave it without a violation. C02 (F-03) — the stdout of a killed attempt was
// taken as if the child had exited normally. The first assertion of C01, C02
// and C03 is the red control: it fails on the unmodified gate, and the positive
// controls that follow must keep passing. The full-gate registration pins
// C03 and the cross-scope merge through `evaluateAuditGate`, an export the
// unmodified gate lacks.
describe("a lost advisory can no longer pass the gate (C01 / C02 / C03)", () => {
  it("C01: a trace with no advisory object is refused and still counts as a violation (NEGATIVE control)", () => {
    const moderate = { minSeverity: "moderate", allowlist: {} };
    const selfVia = {
      auditReportVersion: 2,
      vulnerabilities: { vitest: { severity: "critical", via: ["vitest"] } },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 1, total: 1 } }
    };
    expect(() => validateAuditReport(selfVia)).toThrow(/incomplete advisory trace/);
    const selfViaOffenders = offendingAdvisories(selfVia, moderate);
    expect(selfViaOffenders).toHaveLength(1);
    expect(selfViaOffenders[0]).toMatchObject({ severity: "critical", module: "vitest" });
    // The synthetic key is pinned: it must never collide with a real advisory id.
    const lostIds = reportedAdvisories(selfVia).map((advisory: { id: string }) => advisory.id);
    expect(lostIds).toEqual(["unanchored:vitest"]);

    // POSITIVE: a cycle that does reach an advisory object stays a valid
    // report, and that advisory is still counted exactly once.
    const anchored = {
      auditReportVersion: 2,
      vulnerabilities: {
        "@vitest/coverage-v8": { severity: "critical", via: ["vitest"] },
        vitest: {
          severity: "critical",
          via: ["@vitest/coverage-v8", { source: 7, severity: "critical", title: "reachable", name: "vitest" }]
        }
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 2, total: 2 } }
    };
    expect(validateAuditReport(anchored)).toHaveProperty("auditReportVersion", 2);
    const anchoredOffenders = offendingAdvisories(anchored, moderate);
    expect(anchoredOffenders).toHaveLength(1);
    expect(anchoredOffenders[0]).toMatchObject({ id: "npm:7", severity: "critical" });

    // A severity that is not a known string can never stand in for one, even
    // when it coerces to a known key.
    const arraySeverity = {
      auditReportVersion: 2,
      vulnerabilities: {
        "array-severity": { severity: ["low"], via: [{ source: 9, severity: "low", title: "array" }] }
      },
      metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 0, critical: 0, total: 1 } }
    };
    expect(() => validateAuditReport(arraySeverity)).toThrow(/incomplete advisory trace/);
  });

  it("C03: one advisory id at conflicting severities keeps the highest in both orders (NEGATIVE control)", () => {
    const moderate = { minSeverity: "moderate", allowlist: {} };
    const advisoryVia = (severity: string, name: string, title = "RCE") => ({
      url: "https://github.com/advisories/GHSA-cccc-bbbb-aaaa",
      severity,
      title,
      name
    });
    const conflicting = (first: string, second: string) => ({
      vulnerabilities: {
        "pkg-first": { severity: first, via: [advisoryVia(first, "pkg-first")] },
        "pkg-second": { severity: second, via: [advisoryVia(second, "pkg-second")] }
      }
    });
    const criticalThenLow = offendingAdvisories(conflicting("critical", "low"), moderate);
    const lowThenCritical = offendingAdvisories(conflicting("low", "critical"), moderate);
    expect(criticalThenLow).toHaveLength(1);
    expect(criticalThenLow[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "critical" });
    expect(lowThenCritical).toHaveLength(1);
    expect(lowThenCritical[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "critical" });

    // POSITIVE: duplicates with the same id and severity still collapse to one
    // entry, and an advisory below the floor is still ignored.
    const duplicates = offendingAdvisories(conflicting("high", "high"), moderate);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "high" });
    expect(offendingAdvisories(conflicting("low", "low"), moderate)).toEqual([]);

    // An unrecognised severity outranks every known one, `critical` included,
    // so another entry of the same id can never lower it.
    const unknownOrders = [
      offendingAdvisories(conflicting("severe", "low"), moderate),
      offendingAdvisories(conflicting("low", "severe"), moderate),
      offendingAdvisories(conflicting("severe", "critical"), moderate),
      offendingAdvisories(conflicting("critical", "severe"), moderate)
    ];
    for (const offenders of unknownOrders) {
      expect(offenders).toHaveLength(1);
      expect(offenders[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "severe" });
    }

    // Equal severities keep the LAST title and module, exactly as before.
    const duplicateTitles = {
      vulnerabilities: {
        "pkg-first": { severity: "high", via: [advisoryVia("high", "pkg-first", "first title")] },
        "pkg-second": { severity: "high", via: [advisoryVia("high", "pkg-second", "second title")] }
      }
    };
    const titled = offendingAdvisories(duplicateTitles, moderate);
    expect(titled).toHaveLength(1);
    expect(titled[0]).toMatchObject({
      id: "GHSA-cccc-bbbb-aaaa",
      severity: "high",
      title: "second title",
      module: "pkg-second"
    });
  });

  it("C02: an attempt killed after writing partial output stays a retryable timeout (NEGATIVE control)", () => {
    const partial = '{"auditReportVersion":2,"vulnerabilities":{"vitest":{"severity":"critical"';
    const deadlineKill = { code: "ETIMEDOUT", errno: -60, signal: "SIGKILL", status: null, stdout: partial };
    const killed = auditAttemptTimeoutPayload(deadlineKill, 40_000);
    expect(retryableAuditError(killed)).toMatchObject({ code: "ETIMEDOUT" });

    // POSITIVE: a normal non-zero exit that wrote output is still not a
    // timeout, and a fault signal is still not one either.
    const faultWithOutput = { code: null, errno: null, signal: "SIGSEGV", status: null, stdout: partial };
    expect(auditAttemptTimeoutPayload({ status: 1, stdout: '{"auditReportVersion":2}' }, 40_000)).toBeUndefined();
    expect(auditAttemptTimeoutPayload(faultWithOutput, 40_000)).toBeUndefined();

    // The caller must never take the output of an attempt that did not exit
    // normally as a report, complete bytes included: the gate trusts a report
    // only from a child that ran to its own exit.
    const completedText = { status: 1, signal: null, stdout: '{"auditReportVersion":2}' };
    const completedBuffer = { status: 1, stdout: Buffer.from('{"auditReportVersion":2}') };
    expect(auditAttemptCompletedOutput(completedText)).toBe('{"auditReportVersion":2}');
    expect(auditAttemptCompletedOutput(completedBuffer)).toBe('{"auditReportVersion":2}');
    expect(auditAttemptCompletedOutput({ status: null, signal: "SIGKILL", stdout: partial })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: null, signal: "SIGSEGV", stdout: partial })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ code: "ENOENT", stdout: "" })).toBeUndefined();

    // An integer status alone does not make a report: a killed, faulted or
    // independently failed attempt is refused, and so is an output shape that
    // cannot be read without coercion.
    const complete = JSON.stringify({
      auditReportVersion: 2,
      vulnerabilities: {},
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } }
    });
    expect(validateAuditReport(JSON.parse(complete))).toHaveProperty("auditReportVersion", 2);
    const captureError = { status: 1, signal: null, code: "ENOBUFS", stdout: complete };
    expect(auditAttemptCompletedOutput(captureError)).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: 1, signal: "SIGSEGV", stdout: complete })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: null, signal: "SIGKILL", stdout: complete })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: 1, signal: null, killed: true, stdout: complete })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: -1, signal: null, stdout: complete })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: null, signal: null, stdout: complete })).toBeUndefined();
    // A missing status refuses on its own: no signal, no error code, readable output.
    expect(auditAttemptCompletedOutput({ signal: null, stdout: complete })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: 1, signal: 9, stdout: complete })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: 1, signal: "", stdout: complete })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: 1, signal: null, stdout: [complete] })).toBeUndefined();
    expect(auditAttemptCompletedOutput({ status: 1, signal: null, stdout: { toString: 5 } })).toBeUndefined();
    const unreadableKill = { killed: true, signal: "SIGKILL", status: null, stdout: { toString: 5 } };
    expect(auditAttemptTimeoutPayload(unreadableKill, 40_000)).toBeUndefined();
    // An unnamed kill is still a kill: it keeps its retries and is never a report.
    const unnamedKill = auditAttemptTimeoutPayload({ signal: "", status: null, stdout: "" }, 40_000);
    expect(retryableAuditError(unnamedKill)).toMatchObject({ code: "ETIMEDOUT" });
  });

  it("the full gate refuses a report whose lost advisory would otherwise pass (C03 end to end)", () => {
    const clean = {
      auditReportVersion: 2,
      vulnerabilities: {},
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } }
    };
    const lostAdvisory = (severity: string, name: string) => ({
      url: "https://github.com/advisories/GHSA-cccc-bbbb-aaaa",
      severity,
      title: "RCE",
      name
    });
    const allowlistedAdvisory = {
      url: "https://github.com/advisories/GHSA-mrhx-c7xc-m3w5",
      severity: "high",
      title: "zod",
      name: "zod-dev"
    };
    const devAudit = validateAuditReport({
      auditReportVersion: 2,
      vulnerabilities: {
        "pkg-critical": { severity: "critical", via: [lostAdvisory("critical", "pkg-critical")] },
        "pkg-low": { severity: "low", via: [lostAdvisory("low", "pkg-low")] },
        "zod-dev": { severity: "high", via: [allowlistedAdvisory] }
      },
      metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 1, critical: 1, total: 3 } }
    });
    const verdict = evaluateAuditGate({
      prodAudit: clean,
      devAudit,
      consumerAudit: clean,
      consumerVersion: "4.0.0"
    });
    // The gate must fail for the lost advisory alone: the allowlisted entry is
    // observed and valid, so nothing is stale and nothing is invalid.
    expect(verdict.offenders).toHaveLength(1);
    expect(verdict.offenders[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "critical" });
    expect(verdict.staleSourceAllowlist).toEqual([]);
    expect(verdict.staleConsumerAllowlist).toEqual([]);
    expect(verdict.invalidSourceAllowlist).toEqual([]);
    expect(verdict.invalidConsumerAllowlist).toEqual([]);
    expect(verdict.allowed).toEqual([]);

    // The same id at a lower severity in another scope must not lower the
    // reported one: the gate keeps the highest surviving entry across scopes
    // too.
    const consumerAudit = validateAuditReport({
      auditReportVersion: 2,
      vulnerabilities: {
        "pkg-consumer": { severity: "moderate", via: [lostAdvisory("moderate", "pkg-consumer")] }
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 } }
    });
    const acrossScopes = evaluateAuditGate({
      prodAudit: clean,
      devAudit,
      consumerAudit,
      consumerVersion: "4.0.0"
    });
    expect(acrossScopes.offenders).toHaveLength(1);
    expect(acrossScopes.offenders[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "critical" });

    // POSITIVE: the same scopes carrying only the allowlisted advisory pass.
    const cleanDev = validateAuditReport({
      auditReportVersion: 2,
      vulnerabilities: { "zod-dev": { severity: "high", via: [allowlistedAdvisory] } },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } }
    });
    const passing = evaluateAuditGate({
      prodAudit: clean,
      devAudit: cleanDev,
      consumerAudit: clean,
      consumerVersion: "4.0.0"
    });
    expect(passing.offenders).toEqual([]);
    expect(passing.staleSourceAllowlist).toEqual([]);
    expect(passing.staleConsumerAllowlist).toEqual([]);
    expect(passing.invalidSourceAllowlist).toEqual([]);
    expect(passing.invalidConsumerAllowlist).toEqual([]);

    // A lower severity in an EARLIER scope must not win over a higher one
    // later: the merge is by rank, not by position.
    const prodAudit = validateAuditReport({
      auditReportVersion: 2,
      vulnerabilities: { "pkg-prod": { severity: "moderate", via: [lostAdvisory("moderate", "pkg-prod")] } },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 } }
    });
    const acrossOrder = evaluateAuditGate({
      prodAudit,
      devAudit,
      consumerAudit: clean,
      consumerVersion: "4.0.0"
    });
    expect(acrossOrder.offenders).toHaveLength(1);
    expect(acrossOrder.offenders[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "critical" });

    // An offender that only the consumer scope reports must reach the verdict.
    const consumerOnly = validateAuditReport({
      auditReportVersion: 2,
      vulnerabilities: {
        "pkg-consumer-only": { severity: "moderate", via: [lostAdvisory("moderate", "pkg-consumer-only")] }
      },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0, total: 1 } }
    });
    const consumerVerdict = evaluateAuditGate({
      prodAudit: clean,
      devAudit: cleanDev,
      consumerAudit: consumerOnly,
      consumerVersion: "4.0.0"
    });
    expect(consumerVerdict.offenders).toHaveLength(1);
    expect(consumerVerdict.offenders[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "moderate" });

    // An offender that only the production scope reports must reach the verdict.
    const prodVerdict = evaluateAuditGate({
      prodAudit,
      devAudit: cleanDev,
      consumerAudit: clean,
      consumerVersion: "4.0.0"
    });
    expect(prodVerdict.offenders).toHaveLength(1);
    expect(prodVerdict.offenders[0]).toMatchObject({ id: "GHSA-cccc-bbbb-aaaa", severity: "moderate" });
  });
});
