import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import ts from "typescript";
import { describe, expect, it } from "vitest";

type YamlRecord = Record<string, unknown>;

const repoRoot = resolve(__dirname, "..");
const publishDocsPath = resolve(repoRoot, ".github/workflows/publish-docs.yml");
const releasePath = resolve(repoRoot, ".github/workflows/release.yml");
const regenerateLockPath = resolve(repoRoot, ".github/workflows/regenerate-lock.yml");
const MAIN_REF_GUARD = `\${{ github.ref == 'refs/heads/main' }}`;
const PAGES_URL = `\${{ steps.deployment.outputs.page_url }}`;
const SHA_ARTIFACT_NAME = `pages-\${{ github.sha }}`;
// D-98 (2026-12-11): the only reviewed job-level condition on the release chain. It is
// pinned exactly so a future edit cannot widen the publication path without failing this
// invariant.
const GITHUB_RELEASE_GUARD = `\${{ !cancelled() && needs.verify.result == 'success' }}`;
// The GitHub-only release line removes every external publication path, so a publish
// credential must never reappear in the release workflow. The expression is kept as a
// named constant because the NEGATIVE controls inject it.
const NPM_TOKEN_SECRET = `\${{ secrets.NPM_TOKEN }}`;
// PR A (GitHub-only stable): the release workflow's external publication paths. Each entry
// is a FAIL-CLOSED prohibition over the whole workflow source, so a publication path that
// reappears in ANY job is reported instead of silently becoming a second live channel.
const EXTERNAL_PUBLICATION_PATTERNS: ReadonlyArray<{ pattern: RegExp; problem: string }> = [
  { pattern: /\bnpm\s+publish\b/u, problem: "release-external-npm-publish" },
  {
    pattern: /(?:^|\s)--provenance(?=\s|$)|\bNPM_CONFIG_PROVENANCE\b/u,
    problem: "release-external-npm-provenance"
  },
  { pattern: /id-token:\s*write/u, problem: "release-external-oidc-id-token" },
  { pattern: /\bsecrets\./u, problem: "release-external-publish-secret" },
  { pattern: /mcp-publisher|registry\.modelcontextprotocol\.io/u, problem: "release-external-mcp-registry" }
];

function fileSha256(relativePath: string): string {
  return createHash("sha256")
    .update(readFileSync(resolve(repoRoot, relativePath)))
    .digest("hex");
}

function record(value: unknown): YamlRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as YamlRecord) : null;
}

function steps(job: YamlRecord | null): YamlRecord[] {
  const value = job?.steps;
  if (!Array.isArray(value)) return [];
  return value.map(record).filter((step): step is YamlRecord => step !== null);
}

function exactRecord(value: unknown, expected: Readonly<Record<string, unknown>>): boolean {
  const actual = record(value);
  if (actual === null) return false;
  const keys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  return (
    JSON.stringify(keys) === JSON.stringify(expectedKeys) && expectedKeys.every((key) => actual[key] === expected[key])
  );
}

function workflow(source: string): YamlRecord | null {
  try {
    return record(load(source));
  } catch {
    return null;
  }
}

function namedStep(jobSteps: readonly YamlRecord[], name: string): YamlRecord | undefined {
  return jobSteps.find((step) => step.name === name);
}

function run(step: YamlRecord | undefined): string {
  return typeof step?.run === "string" ? step.run.trimEnd() : "";
}

function pinnedAction(step: YamlRecord, action: string): boolean {
  return typeof step.uses === "string" && new RegExp(`^${action}@[0-9a-f]{40}$`, "u").test(step.uses);
}

function publishDocsWorkflowProblems(source: string): string[] {
  const document = workflow(source);
  if (document === null) return ["docs-invalid-yaml"];
  const problems: string[] = [];
  const trigger = record(document.on);
  const push = record(trigger?.push);
  if (
    trigger === null ||
    JSON.stringify(Object.keys(trigger).sort()) !== JSON.stringify(["push", "workflow_dispatch"]) ||
    !Array.isArray(push?.branches) ||
    JSON.stringify(push.branches) !== JSON.stringify(["main"])
  ) {
    problems.push("docs-trigger");
  }
  if (!exactRecord(document.permissions, {})) problems.push("docs-root-permissions");
  if (document.env !== undefined || document.defaults !== undefined) problems.push("docs-root-execution-expansion");

  const jobs = record(document.jobs);
  const build = record(jobs?.build);
  const deploy = record(jobs?.deploy);
  if (build === null || deploy === null) return [...problems, "docs-job-inventory"];
  if (build.if !== MAIN_REF_GUARD || deploy.if !== MAIN_REF_GUARD) problems.push("docs-main-ref-guards");
  if (!exactRecord(build.permissions, { contents: "read" })) problems.push("docs-build-least-privilege");
  if (!exactRecord(deploy.permissions, { pages: "write", "id-token": "write" })) {
    problems.push("docs-deploy-privilege");
  }
  if (build.environment !== undefined) problems.push("docs-build-environment");
  if (
    !exactRecord(deploy.environment, {
      name: "github-pages",
      url: PAGES_URL
    })
  ) {
    problems.push("docs-protected-environment");
  }
  if (deploy.needs !== "build") problems.push("docs-deploy-dependency");

  const buildSteps = steps(build);
  const deploySteps = steps(deploy);
  const checkout = buildSteps.find(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@")
  );
  if (
    checkout === undefined ||
    !pinnedAction(checkout, "actions/checkout") ||
    !exactRecord(checkout.with, { "persist-credentials": false })
  ) {
    problems.push("docs-checkout-credentials");
  }
  const allSteps = [...buildSteps, ...deploySteps];
  if (allSteps.some((step) => typeof step.uses === "string" && !/@[0-9a-f]{40}$/u.test(step.uses))) {
    problems.push("docs-unpinned-action");
  }

  const upload = buildSteps.find(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/upload-pages-artifact@")
  );
  if (
    upload === undefined ||
    !pinnedAction(upload, "actions/upload-pages-artifact") ||
    !exactRecord(upload.with, { name: SHA_ARTIFACT_NAME, path: ".pages-dist", "retention-days": 1 })
  ) {
    problems.push("docs-exact-upload-artifact");
  }
  const configureSteps = allSteps.filter(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/configure-pages@")
  );
  if (
    configureSteps.length !== 1 ||
    !buildSteps.includes(configureSteps[0] as YamlRecord) ||
    !pinnedAction(configureSteps[0] as YamlRecord, "actions/configure-pages")
  ) {
    problems.push("docs-configure-build-boundary");
  }
  const deployment = deploySteps.find((step) => step.id === "deployment");
  if (
    deployment === undefined ||
    !pinnedAction(deployment, "actions/deploy-pages") ||
    !exactRecord(deployment.with, { artifact_name: SHA_ARTIFACT_NAME })
  ) {
    problems.push("docs-exact-deploy-artifact");
  }
  if (deploySteps.some((step) => typeof step.run === "string") || deploySteps.length !== 1) {
    problems.push("docs-privileged-code-execution");
  }
  return problems;
}

function releaseWorkflowProblems(source: string): string[] {
  const document = workflow(source);
  if (document === null) return ["release-invalid-yaml"];
  const problems: string[] = [];
  const trigger = record(document.on);
  const push = record(trigger?.push);
  if (
    trigger === null ||
    JSON.stringify(Object.keys(trigger)) !== JSON.stringify(["push"]) ||
    !Array.isArray(push?.tags) ||
    JSON.stringify(push.tags) !== JSON.stringify(["v*"])
  ) {
    problems.push("release-tag-trigger");
  }
  if (!exactRecord(document.permissions, {})) problems.push("release-root-permissions");

  const jobs = record(document.jobs);
  const jobIds = jobs === null ? [] : Object.keys(jobs).sort();
  if (JSON.stringify(jobIds) !== JSON.stringify(["github_release", "verify"])) {
    return [...problems, "release-job-inventory"];
  }
  const verify = record(jobs?.verify);
  const githubRelease = record(jobs?.github_release);
  if (verify === null || githubRelease === null) {
    return [...problems, "release-job-inventory"];
  }
  if (!exactRecord(verify.permissions, { actions: "read", contents: "read" }) || verify.environment !== undefined) {
    problems.push("release-verify-read-only");
  }
  // The verify job is the only reader in the chain: it must stay unconditional, on one
  // runner, inside one bounded deadline, and must not gain a dependency of its own.
  if (
    verify["runs-on"] !== "ubuntu-latest" ||
    verify["timeout-minutes"] !== 240 ||
    "if" in verify ||
    "needs" in verify ||
    "continue-on-error" in verify
  ) {
    problems.push("release-verify-execution-boundary");
  }
  if (
    !exactRecord(githubRelease.permissions, { actions: "read", contents: "write" }) ||
    !exactRecord(githubRelease.environment, { name: "github-release" }) ||
    githubRelease["runs-on"] !== "ubuntu-latest" ||
    githubRelease["timeout-minutes"] !== 120 ||
    "continue-on-error" in githubRelease
  ) {
    problems.push("release-github-write-boundary");
  }
  if (JSON.stringify(githubRelease.needs) !== JSON.stringify(["verify"])) {
    problems.push("release-publication-order");
  }
  if (githubRelease.if !== GITHUB_RELEASE_GUARD) {
    problems.push("release-channel-boundary");
  }

  const verifySteps = steps(verify);
  const githubSteps = steps(githubRelease);
  const privilegedSteps = [...githubSteps];
  const checkout = verifySteps.find(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout@")
  );
  if (
    checkout === undefined ||
    !pinnedAction(checkout, "actions/checkout") ||
    !exactRecord(checkout.with, { "fetch-depth": 0, "persist-credentials": false, ref: `\${{ github.ref }}` })
  ) {
    problems.push("release-verify-exact-checkout");
  }
  const upload = namedStep(verifySteps, "Upload exact verified release handoff");
  const uploadWith = record(upload?.with);
  if (
    upload === undefined ||
    !pinnedAction(upload, "actions/upload-artifact") ||
    upload?.id !== "handoff_upload" ||
    uploadWith?.name !== `release-handoff-\${{ github.sha }}-\${{ github.run_attempt }}` ||
    uploadWith?.path !== `\${{ runner.temp }}/release-handoff` ||
    uploadWith?.["compression-level"] !== 0 ||
    uploadWith?.["include-hidden-files"] !== true ||
    uploadWith?.["if-no-files-found"] !== "error"
  ) {
    problems.push("release-exact-handoff-upload");
  }
  const verifyRuns = verifySteps.map((step) => run(step)).join("\n");
  if (
    !verifyRuns.includes('candidate "$SOURCE_SHA"') ||
    !verifyRuns.includes('npm-candidate "$SOURCE_SHA"') ||
    !verifyRuns.includes('"$ACTUAL_ARTIFACT_DIGEST" != "$PINNED_ARTIFACT_DIGEST"') ||
    !verifyRuns.includes('"$ACTUAL_NPM_ARTIFACT_DIGEST" != "$PINNED_NPM_ARTIFACT_DIGEST"')
  ) {
    problems.push("release-canonical-ci-artifacts");
  }

  // GATE-04: the CI jobs list is read with filter=all, so one run carries every attempt of every
  // job and that list can exceed the per-argument limit (MAX_ARG_STRLEN), which makes jq exit 126.
  // No release step may hand that list to jq through argv; it travels through stdin and the
  // stream length stays checked.
  const githubRuns = githubSteps.map((step) => run(step)).join("\n");
  if (verifyRuns.includes('--argjson jobs "$JOBS"') || githubRuns.includes('--argjson jobs "$JOBS"')) {
    problems.push("release-gate-argv-payload");
  }
  const stdinPayloads: ReadonlyArray<readonly [string, string]> = [
    [verifyRuns, `JSON=$(printf '%s\\n' "$JOBS" | jq -s --argjson workflow_run "$WORKFLOW_RUN"`],
    [verifyRuns, `if length != 1 then error("release gate payload must be exactly one jobs list") end`],
    [verifyRuns, `CANDIDATE_PAYLOAD=$(printf '%s\\n%s\\n' "$JOBS" "$CANDIDATE_ARTIFACTS" | jq -s`],
    [verifyRuns, `if length != 2 then error("candidate payload must be one jobs list and one artifact list") end`]
  ];
  if (stdinPayloads.some(([body, needle]) => !body.includes(needle))) {
    problems.push("release-gate-stdin-payload");
  }
  // The release snapshot carries the release body, so it can also exceed the per-argument limit
  // (MAX_ARG_STRLEN) and make jq exit 126. No release step may hand it to jq through argv; the
  // three release-state sites travel through stdin and keep their stream length checked.
  if (verifyRuns.includes('--argjson release "') || githubRuns.includes('--argjson release "')) {
    problems.push("release-state-argv-payload");
  }
  const releaseStatePayloads: ReadonlyArray<readonly [string, string]> = [
    [verifyRuns, 'RELEASE_STATE=$(jq -s --argjson assets "$REMOTE_ASSETS" <<< "$RELEASE_JSON"'],
    [verifyRuns, 'if length != 1 then error("preflight release snapshot must be one JSON value") end'],
    [githubRuns, 'RELEASE_STATE=$(jq -s --argjson assets "$REMOTE_ASSETS" <<< "$RELEASE_JSON"'],
    [githubRuns, 'if length != 1 then error("prepare release snapshot must be one JSON value") end'],
    [githubRuns, 'RECOVERY_STATE=$(jq -s --argjson assets "$RECOVERY_ASSETS" <<< "$RECOVERY_RELEASE"'],
    [githubRuns, 'if length != 1 then error("recovery release snapshot must be one JSON value") end']
  ];
  if (releaseStatePayloads.some(([body, needle]) => !body.includes(needle))) {
    problems.push("release-state-stdin-payload");
  }

  const privilegedSource = JSON.stringify({ githubRelease });
  if (
    privilegedSource.includes("$GITHUB_WORKSPACE") ||
    privilegedSteps.some(
      (step) =>
        (typeof step.uses === "string" && (step.uses.startsWith("actions/checkout@") || step.uses.startsWith("./"))) ||
        run(step).includes("npm ci") ||
        run(step).includes("npm run ")
    )
  ) {
    problems.push("release-privileged-untrusted-code");
  }
  const tokenEnvExposed = [githubRelease, ...privilegedSteps].some((owner) => {
    const env = record(owner.env);
    return ["NPM_TOKEN", "NODE_AUTH_TOKEN"].some((key) => env?.[key] !== undefined && env[key] !== "");
  });
  if (privilegedSource.includes("secrets.") || tokenEnvExposed) {
    problems.push("release-long-lived-secret");
  }
  // PR A (GitHub-only stable): the GitHub Release is the ONLY publication channel and npm
  // remains an internal build tool (lockfile, `npm ci`, `npm pack` for the canonical
  // tarball). Every external publication path the workflow used to carry must therefore
  // fail closed here instead of merely being absent today: an npm publish command, an npm
  // provenance flag, an OIDC id-token grant, a publish secret, or an MCP Registry publish
  // step. The scan runs over the whole workflow source, so a publication path in ANY job
  // is reported.
  for (const { pattern, problem } of EXTERNAL_PUBLICATION_PATTERNS) {
    if (pattern.test(source)) problems.push(problem);
  }

  const expectedReviewedCode = new Map([
    [
      ".github/scripts/release-mcpb-github-transaction.sh",
      fileSha256(".github/scripts/release-mcpb-github-transaction.sh")
    ],
    ["scripts/check-release-integrity.mjs", fileSha256("scripts/check-release-integrity.mjs")],
    ["scripts/lib/entrypoint.mjs", fileSha256("scripts/lib/entrypoint.mjs")]
  ]);
  for (const [label, jobSteps] of [["github", githubSteps]] as const) {
    const handoff = namedStep(jobSteps, "Download and verify exact release handoff");
    const handoffRun = run(handoff);
    if (
      !handoffRun.includes("actions/artifacts/$HANDOFF_ARTIFACT_ID/zip") ||
      !handoffRun.includes('[[ ! "$EXPECTED_HANDOFF_DIGEST" =~ ^[0-9a-f]{64}$ ]]') ||
      !handoffRun.includes('ACTUAL_HANDOFF_DIGEST="$(sha256sum "$HANDOFF_ZIP"') ||
      handoffRun.includes('ACTUAL_HANDOFF_DIGEST="sha256:$(sha256sum "$HANDOFF_ZIP"') ||
      !handoffRun.includes('"$ACTUAL_HANDOFF_DIGEST" != "$EXPECTED_HANDOFF_DIGEST"') ||
      !handoffRun.includes("unexpected release handoff inventory") ||
      !handoffRun.includes("sha256sum -c release-files.sha256")
    ) {
      problems.push(`release-${label}-exact-handoff`);
    }
    const codeIdentity = run(namedStep(jobSteps, "Assert reviewed privileged code identity"));
    const reviewedEntries = [...codeIdentity.matchAll(/printf '%s {2}%s\\n' '([0-9a-f]{64})' '([^']+)'/gu)].map(
      (match) => [match[2], match[1]] as const
    );
    const expectedEntries = [...expectedReviewedCode.entries()];
    if (
      !codeIdentity.includes("{\n") ||
      !codeIdentity.includes("} | sha256sum -c -") ||
      JSON.stringify(reviewedEntries) !== JSON.stringify(expectedEntries)
    ) {
      problems.push(`release-${label}-reviewed-code`);
    }
  }
  if (privilegedSteps.some((step) => typeof step.uses === "string" && !/@[0-9a-f]{40}$/u.test(step.uses))) {
    problems.push("release-unpinned-action");
  }
  return problems;
}

function regenerateLockWorkflowProblems(source: string): string[] {
  const document = workflow(source);
  if (document === null) return ["regenerate-lock-invalid-yaml"];
  const problems: string[] = [];
  const job = record(record(document.jobs)?.regenerate);
  if (job === null) return ["regenerate-lock-job-missing"];
  if (job["runs-on"] !== "ubuntu-latest") problems.push("regenerate-lock-execution-boundary");

  const jobSteps = steps(job);
  const indexOf = (name: string): number => jobSteps.findIndex((step) => step.name === name);
  const applyIndex = indexOf("Apply the emitted transition authority");
  const repinIndex = indexOf("Repin the owner digests the applied authority moved");
  const stageIndex = indexOf("Stage the regenerated files at their repository paths");
  const uploadIndex = indexOf("Upload the regenerated dependency inputs");
  const apply = jobSteps[applyIndex];
  const repin = jobSteps[repinIndex];
  const stage = jobSteps[stageIndex];
  const upload = jobSteps[uploadIndex];
  if (apply === undefined || repin === undefined || stage === undefined || upload === undefined) {
    return [...problems, "regenerate-lock-step-inventory"];
  }
  if (!(applyIndex < repinIndex && repinIndex < stageIndex && stageIndex < uploadIndex)) {
    problems.push("regenerate-lock-step-order");
  }
  if (!run(apply).includes('cp -- tests/release-mutation-identity-audit.ts "$RUNNER_TEMP/audit-before.ts"')) {
    problems.push("regenerate-lock-audit-snapshot");
  }
  if (run(repin) !== 'node scripts/repin-release-mutation-owner-digests.mjs --before "$RUNNER_TEMP/audit-before.ts"') {
    problems.push("regenerate-lock-owner-repin-command");
  }

  const stageBody = run(stage);
  if (stage.id !== "regenerated") problems.push("regenerate-lock-staging-id");
  if (stageBody.includes("< <(")) problems.push("regenerate-lock-staging-listing-status");
  for (const [needle, problem] of [
    ['listing="$RUNNER_TEMP/regenerated-files.txt"', "regenerate-lock-staging-listing"],
    ['git diff --name-only > "$listing"', "regenerate-lock-staging-source"],
    ['staging="$RUNNER_TEMP/regenerated-tree"', "regenerate-lock-staging-root"],
    ['rm -rf "$staging"', "regenerate-lock-staging-reset"],
    ['mkdir -p "$staging/$(dirname "$path")"', "regenerate-lock-staging-relative-paths"],
    ['cp -- "$path" "$staging/$path"', "regenerate-lock-staging-copy"],
    ['done < "$listing"', "regenerate-lock-staging-listing-status"],
    ['echo "staging=$staging"', "regenerate-lock-staging-output"],
    ['echo "count=$count"', "regenerate-lock-staging-count"],
    ['} >> "$GITHUB_OUTPUT"', "regenerate-lock-staging-output-redirect"]
  ] as const) {
    if (!stageBody.includes(needle)) problems.push(problem);
  }

  if (!pinnedAction(upload, "actions/upload-artifact")) problems.push("regenerate-lock-upload-unpinned-action");
  if (upload.if !== "steps.regenerated.outputs.count != '0'") problems.push("regenerate-lock-upload-condition");
  const inputs = record(upload.with);
  if (inputs?.name !== "regenerated-lock-inputs") problems.push("regenerate-lock-upload-name");
  if (inputs?.path !== `\${{ steps.regenerated.outputs.staging }}`) problems.push("regenerate-lock-upload-path");
  if (inputs?.["include-hidden-files"] !== true) problems.push("regenerate-lock-upload-hidden-files");
  if (inputs?.["if-no-files-found"] !== "error") problems.push("regenerate-lock-upload-empty");
  return problems;
}

function replaceOnce(source: string, needle: string, replacement: string): string {
  const first = source.indexOf(needle);
  if (first < 0 || source.indexOf(needle, first + needle.length) >= 0) {
    throw new Error(`test mutation target must occur exactly once: ${needle}`);
  }
  const mutated = `${source.slice(0, first)}${replacement}${source.slice(first + needle.length)}`;
  if (mutated === source) throw new Error("test mutation did not change its source");
  return mutated;
}

function replaceOccurrence(
  source: string,
  needle: string,
  replacement: string,
  occurrence: number,
  expectedOccurrences: number
): string {
  if (needle.length === 0) throw new Error("test mutation target must not be empty");
  if (!Number.isSafeInteger(occurrence) || occurrence < 1) {
    throw new Error(`test mutation occurrence must be a positive safe integer: ${occurrence}`);
  }
  if (!Number.isSafeInteger(expectedOccurrences) || expectedOccurrences < 1) {
    throw new Error(`test mutation expected occurrences must be a positive safe integer: ${expectedOccurrences}`);
  }
  if (occurrence > expectedOccurrences) {
    throw new Error(`test mutation occurrence ${occurrence} exceeds expected census ${expectedOccurrences}`);
  }
  const offsets: number[] = [];
  let searchFrom = 0;
  while (searchFrom <= source.length) {
    const offset = source.indexOf(needle, searchFrom);
    if (offset < 0) break;
    offsets.push(offset);
    searchFrom = offset + needle.length;
  }
  if (offsets.length !== expectedOccurrences) {
    throw new Error(
      `test mutation target expected ${expectedOccurrences} occurrence(s), found ${offsets.length}: ${needle}`
    );
  }
  const offset = offsets[occurrence - 1];
  if (offset === undefined) throw new Error(`test mutation occurrence ${occurrence} is missing: ${needle}`);
  const mutated = `${source.slice(0, offset)}${replacement}${source.slice(offset + needle.length)}`;
  if (mutated === source) throw new Error(`test mutation occurrence ${occurrence} did not change its source`);
  return mutated;
}

describe("privileged workflow invariants", () => {
  const docs = readFileSync(publishDocsPath, "utf8");
  const release = readFileSync(releasePath, "utf8");
  const regenerateLock = readFileSync(regenerateLockPath, "utf8");

  it("keeps source execution read-only and Pages/OIDC authority in the protected deploy job", () => {
    expect(publishDocsWorkflowProblems(docs)).toEqual([]);
  });

  it("detects docs ref, credential, privilege and exact-artifact regressions", () => {
    expect(
      publishDocsWorkflowProblems(
        replaceOnce(
          docs,
          `  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    if: ${MAIN_REF_GUARD}\n`,
          "  build:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n"
        )
      )
    ).toContain("docs-main-ref-guards");
    expect(
      publishDocsWorkflowProblems(
        replaceOnce(docs, "          persist-credentials: false", "          persist-credentials: true")
      )
    ).toContain("docs-checkout-credentials");
    expect(
      publishDocsWorkflowProblems(
        replaceOnce(docs, "      contents: read", "      contents: read\n      id-token: write")
      )
    ).toContain("docs-build-least-privilege");
    expect(
      publishDocsWorkflowProblems(
        replaceOnce(docs, `          artifact_name: ${SHA_ARTIFACT_NAME}`, "          artifact_name: github-pages")
      )
    ).toContain("docs-exact-deploy-artifact");
    expect(
      publishDocsWorkflowProblems(
        replaceOnce(docs, "      - uses: actions/configure-pages@45bfe0192ca1faeb007ade9deae92b16b8254a0d # v6\n", "")
      )
    ).toContain("docs-configure-build-boundary");
  });

  it("keeps the GitHub-only release chain: one verify job and one GitHub Release job around one exact handoff", () => {
    expect(releaseWorkflowProblems(release)).toEqual([]);
  });

  it("detects release privilege, secret and unreviewed-code regressions", () => {
    expect(() => replaceOnce("alpha", "alpha", "alpha")).toThrow(/did not change its source/);
    expect(() => replaceOccurrence("alpha", "alpha", "alpha", 1, 1)).toThrow(/did not change its source/);
    expect(() => replaceOccurrence("alpha", "alpha", "omega", 0, 1)).toThrow(/positive safe integer/);
    expect(() => replaceOccurrence("alpha", "alpha", "omega", 1, 0)).toThrow(/positive safe integer/);
    expect(() => replaceOccurrence("alpha alpha", "alpha", "omega", 1, 1)).toThrow(
      /expected 1 occurrence\(s\), found 2/
    );
    expect(() => replaceOccurrence("alpha", "alpha", "omega", 1, 2)).toThrow(/expected 2 occurrence\(s\), found 1/);
    expect(
      releaseWorkflowProblems(replaceOnce(release, "permissions: {}", "permissions:\n  contents: write"))
    ).toContain("release-root-permissions");
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          "    environment:\n      name: github-release",
          `    environment:\n      name: github-release\n    env:\n      NODE_AUTH_TOKEN: ${NPM_TOKEN_SECRET}`
        )
      )
    ).toContain("release-long-lived-secret");
    expect(
      releaseWorkflowProblems(
        replaceOccurrence(
          release,
          "      - name: Assert reviewed privileged code identity",
          "      - name: Assert reviewed privileged code identity\n        env:\n          SOURCE: $GITHUB_WORKSPACE",
          1,
          1
        )
      )
    ).toContain("release-privileged-untrusted-code");
    const transactionDigest = fileSha256(".github/scripts/release-mcpb-github-transaction.sh");
    const transactionIdentity = `'${transactionDigest}' '.github/scripts/release-mcpb-github-transaction.sh'`;
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          transactionIdentity,
          `'${"0".repeat(64)}' '.github/scripts/release-mcpb-github-transaction.sh'`
        )
      )
    ).toContain("release-github-reviewed-code");
    expect(releaseWorkflowProblems(replaceOnce(release, transactionIdentity, ""))).toContain(
      "release-github-reviewed-code"
    );
  });

  // PR A (GitHub-only stable): the GitHub Release is the only publication channel and npm
  // stays an internal build tool. Each mutant below re-introduces exactly ONE external
  // publication path; the invariant must reject every one of them, so a future edit cannot
  // silently restore npm or MCP Registry publication while the "GitHub-only" claim stands.
  it("NEGATIVE: rejects every re-introduced external publication path in the release workflow", () => {
    const stepAnchor = "      - name: Prepare draft GitHub Release\n";
    const insertStep = (body: string): string =>
      replaceOnce(release, stepAnchor, `      - name: Reintroduced external publication\n${body}${stepAnchor}`);

    // 1. A whole npm_publish job comes back: the two-job inventory must reject it.
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          "  github_release:\n",
          [
            "  npm_publish:",
            "    name: Publish exact npm tarball",
            "    runs-on: ubuntu-latest",
            "    permissions:",
            "      contents: write",
            "    steps:",
            "      - name: Publish",
            "        run: npm publish --access public",
            "  github_release:",
            ""
          ].join("\n")
        )
      )
    ).toEqual(["release-job-inventory"]);
    // 2. An npm publish command comes back.
    expect(releaseWorkflowProblems(insertStep("        run: npm publish --access public --tag latest\n"))).toContain(
      "release-external-npm-publish"
    );
    // 3. An npm provenance flag comes back.
    expect(
      releaseWorkflowProblems(
        insertStep("        run: node scripts/publish-with-provenance.mjs --provenance --access public\n")
      )
    ).toContain("release-external-npm-provenance");
    // 4. The OIDC id-token grant comes back.
    expect(
      releaseWorkflowProblems(
        replaceOnce(release, "      contents: write\n", "      contents: write\n      id-token: write\n")
      )
    ).toContain("release-external-oidc-id-token");
    // 5. A publish secret comes back.
    expect(
      releaseWorkflowProblems(
        insertStep(`        env:\n          NPM_TOKEN: ${NPM_TOKEN_SECRET}\n        run: node scripts/publish.mjs\n`)
      )
    ).toContain("release-external-publish-secret");
    // 6. An MCP Registry publish step comes back.
    expect(
      releaseWorkflowProblems(
        insertStep(
          "        run: mcp-publisher login github-oidc --registry=https://registry.modelcontextprotocol.io\n"
        )
      )
    ).toContain("release-external-mcp-registry");
  });

  it("detects release environment, dependency, OIDC and artifact-digest regressions", { timeout: 60_000 }, () => {
    expect(
      releaseWorkflowProblems(replaceOnce(release, "      name: github-release", "      name: unprotected-github"))
    ).toContain("release-github-write-boundary");
    expect(releaseWorkflowProblems(replaceOnce(release, "          include-hidden-files: true\n", ""))).toContain(
      "release-exact-handoff-upload"
    );
    expect(
      releaseWorkflowProblems(
        replaceOccurrence(
          release,
          '"$ACTUAL_HANDOFF_DIGEST" != "$EXPECTED_HANDOFF_DIGEST"',
          '"$ACTUAL_HANDOFF_DIGEST" = "$EXPECTED_HANDOFF_DIGEST"',
          1,
          1
        )
      )
    ).toContain("release-github-exact-handoff");
    expect(
      releaseWorkflowProblems(
        replaceOccurrence(
          release,
          'ACTUAL_HANDOFF_DIGEST="$(sha256sum "$HANDOFF_ZIP"',
          'ACTUAL_HANDOFF_DIGEST="sha256:$(sha256sum "$HANDOFF_ZIP"',
          1,
          1
        )
      )
    ).toContain("release-github-exact-handoff");
    expect(
      releaseWorkflowProblems(
        replaceOccurrence(
          release,
          '[[ ! "$EXPECTED_HANDOFF_DIGEST" =~ ^[0-9a-f]{64}$ ]]',
          '[[ -z "$EXPECTED_HANDOFF_DIGEST" ]]',
          1,
          1
        )
      )
    ).toContain("release-github-exact-handoff");
    // The canonical CI-gated artifacts must stay digest-bound: a flipped comparison
    // in either the MCPB candidate or the npm candidate is a release-integrity defect.
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          '"$ACTUAL_ARTIFACT_DIGEST" != "$PINNED_ARTIFACT_DIGEST"',
          '"$ACTUAL_ARTIFACT_DIGEST" = "$PINNED_ARTIFACT_DIGEST"'
        )
      )
    ).toContain("release-canonical-ci-artifacts");
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          '"$ACTUAL_NPM_ARTIFACT_DIGEST" != "$PINNED_NPM_ARTIFACT_DIGEST"',
          '"$ACTUAL_NPM_ARTIFACT_DIGEST" = "$PINNED_NPM_ARTIFACT_DIGEST"'
        )
      )
    ).toContain("release-canonical-ci-artifacts");
    expect(
      releaseWorkflowProblems(
        replaceOnce(release, "    needs:\n      - verify\n", "    needs:\n      - verify\n      - npm_publish\n")
      )
    ).toContain("release-publication-order");
    expect(
      releaseWorkflowProblems(replaceOnce(release, `    if: ${GITHUB_RELEASE_GUARD}\n`, ""))
    ).toContain("release-channel-boundary");
    expect(
      releaseWorkflowProblems(
        replaceOnce(release, `    if: ${GITHUB_RELEASE_GUARD}\n`, "    if: \${{ always() }}\n")
      )
    ).toContain("release-channel-boundary");
    // GATE-04: a jobs list that returns to argv, and a stdin payload whose stream length is no
    // longer checked, must both be reported.
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          `JSON=$(printf '%s\\n' "$JOBS" | jq -s --argjson workflow_run "$WORKFLOW_RUN"`,
          `jq -n --argjson workflow_run "$WORKFLOW_RUN" --argjson jobs "$JOBS"`
        )
      )
    ).toContain("release-gate-argv-payload");
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          `CANDIDATE_PAYLOAD=$(printf '%s\\n%s\\n' "$JOBS" "$CANDIDATE_ARTIFACTS" | jq -s`,
          `CANDIDATE_PAYLOAD=$(jq -n --argjson jobs "$JOBS"`
        )
      )
    ).toContain("release-gate-argv-payload");
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          `if length != 1 then error("release gate payload must be exactly one jobs list") end`,
          `true`
        )
      )
    ).toContain("release-gate-stdin-payload");
    // The release snapshot must stay off argv as well: a payload that returns to argv, and a
    // stream length that is no longer checked, must both be reported.
    expect(
      releaseWorkflowProblems(
        replaceOccurrence(
          release,
          'RELEASE_STATE=$(jq -s --argjson assets "$REMOTE_ASSETS" <<< "$RELEASE_JSON"',
          'RELEASE_STATE=$(jq -n --argjson release "$RELEASE_JSON" --argjson assets "$REMOTE_ASSETS"',
          1,
          2
        )
      )
    ).toContain("release-state-argv-payload");
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          'RECOVERY_STATE=$(jq -s --argjson assets "$RECOVERY_ASSETS" <<< "$RECOVERY_RELEASE"',
          'RECOVERY_STATE=$(jq -n --argjson release "$RECOVERY_RELEASE" --argjson assets "$RECOVERY_ASSETS"'
        )
      )
    ).toContain("release-state-argv-payload");
    expect(
      releaseWorkflowProblems(
        replaceOnce(
          release,
          'if length != 1 then error("recovery release snapshot must be one JSON value") end',
          "true"
        )
      )
    ).toContain("release-state-stdin-payload");
    expect(
      releaseWorkflowProblems(replaceOnce(release, "    timeout-minutes: 120", "    timeout-minutes: 60"))
    ).toContain("release-github-write-boundary");
    expect(
      releaseWorkflowProblems(replaceOnce(release, "    timeout-minutes: 240", "    timeout-minutes: 60"))
    ).toContain("release-verify-execution-boundary");

    // The lockfile regeneration workflow uploads repository-relative paths, keeps hidden files, repins
    // the owner digests the applied authority moved, and fails when its own file listing fails.
    expect(regenerateLockWorkflowProblems(regenerateLock)).toEqual([]);
    expect(
      regenerateLockWorkflowProblems(replaceOnce(regenerateLock, "          include-hidden-files: true\n", ""))
    ).toContain("regenerate-lock-upload-hidden-files");
    expect(
      regenerateLockWorkflowProblems(
        replaceOnce(
          regenerateLock,
          `          path: \${{ steps.regenerated.outputs.staging }}`,
          `          path: \${{ steps.regenerated.outputs.files }}`
        )
      )
    ).toContain("regenerate-lock-upload-path");
    expect(
      regenerateLockWorkflowProblems(
        replaceOnce(regenerateLock, "        if: steps.regenerated.outputs.count != '0'\n", "")
      )
    ).toContain("regenerate-lock-upload-condition");
    expect(
      regenerateLockWorkflowProblems(
        replaceOnce(regenerateLock, '          mkdir -p "$staging/$(dirname "$path")"\n', "")
      )
    ).toContain("regenerate-lock-staging-relative-paths");
    expect(
      regenerateLockWorkflowProblems(
        replaceOnce(regenerateLock, '          done < "$listing"', "          done < <(git diff --name-only)")
      )
    ).toContain("regenerate-lock-staging-listing-status");
    expect(
      regenerateLockWorkflowProblems(replaceOnce(regenerateLock, ' --before "$RUNNER_TEMP/audit-before.ts"', ""))
    ).toContain("regenerate-lock-owner-repin-command");
    expect(
      regenerateLockWorkflowProblems(
        replaceOnce(
          regenerateLock,
          '          cp -- tests/release-mutation-identity-audit.ts "$RUNNER_TEMP/audit-before.ts"\n',
          ""
        )
      )
    ).toContain("regenerate-lock-audit-snapshot");

    // The owner repinner itself: it rewrites only the live pins of the named array, and only for the
    // authorized matrix-pin delta.
    const repinScript = resolve(repoRoot, "scripts/repin-release-mutation-owner-digests.mjs");
    const auditSource = readFileSync(resolve(repoRoot, "tests/release-mutation-identity-audit.ts"), "utf8");
    const metaSource = readFileSync(resolve(repoRoot, "tests/meta-invariant-coverage.test.ts"), "utf8");
    const ownerIds = ["function:releaseCaseId", "function:releaseExpectationId", "function:releaseRootId"] as const;
    const ownerDigest = (id: string, source: string): string => {
      const sourceFile = ts.createSourceFile(
        "release-mutation-identity-audit.ts",
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS
      );
      return createHash("sha256")
        .update(
          JSON.stringify({ id, source: sourceFile.getFullText(), start: sourceFile.getStart(sourceFile) }),
          "utf8"
        )
        .digest("hex");
    };
    const runRepin = (
      audit: string,
      meta: string,
      before: string
    ): { status: number | null; stdout: string; meta: string } => {
      const root = mkdtempSync(join(tmpdir(), "repin-owner-"));
      try {
        mkdirSync(join(root, "tests"), { recursive: true });
        writeFileSync(join(root, "tests/release-mutation-identity-audit.ts"), audit);
        writeFileSync(join(root, "tests/meta-invariant-coverage.test.ts"), meta);
        const beforePath = join(root, "audit-before.ts");
        writeFileSync(beforePath, before);
        const result = spawnSync(process.execPath, [repinScript, "--before", beforePath, root], { encoding: "utf8" });
        return {
          status: result.status,
          stdout: result.stdout,
          meta: readFileSync(join(root, "tests/meta-invariant-coverage.test.ts"), "utf8")
        };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const matrixPinLine = /^const CURRENT_HYBRID_SOURCE_SHA256 = "[0-9a-f]{64}";$/mu.exec(auditSource)?.[0];
    expect(matrixPinLine, "the audit file must declare the matrix pin exactly once").toBeDefined();
    const movedAudit = replaceOnce(
      auditSource,
      matrixPinLine ?? "",
      `const CURRENT_HYBRID_SOURCE_SHA256 = "${"0".repeat(64)}";`
    );
    expect(movedAudit, "the control must actually move the matrix pin").not.toBe(auditSource);
    const liveCaseTuple = `["release case-id normalization", "${ownerDigest(ownerIds[0], auditSource)}"]`;

    const unchanged = runRepin(auditSource, metaSource, auditSource);
    expect(unchanged.status).toBe(0);
    expect(unchanged.stdout.trim()).toBe("unchanged");
    expect(unchanged.meta).toBe(metaSource);

    const authorized = runRepin(movedAudit, metaSource, auditSource);
    expect(authorized.status).toBe(0);
    for (const id of ownerIds) expect(authorized.meta).toContain(`"${ownerDigest(id, movedAudit)}"`);
    expect(authorized.meta).not.toContain(ownerDigest(ownerIds[0], auditSource));

    // A comment holding the old tuple plus a reformatted live tuple must not capture the repin.
    const decoyMeta = replaceOnce(
      metaSource,
      liveCaseTuple,
      `// ${liveCaseTuple}\n  ["release case-id normalization",  "${ownerDigest(ownerIds[0], auditSource)}"]`
    );
    expect(decoyMeta, "the decoy control must actually change the meta source").not.toBe(metaSource);
    const decoy = runRepin(movedAudit, decoyMeta, auditSource);
    expect(decoy.status).toBe(0);
    expect(decoy.meta).toContain(`["release case-id normalization",  "${ownerDigest(ownerIds[0], movedAudit)}"]`);
    expect(decoy.meta).toContain(`// ${liveCaseTuple}`);

    const stray = runRepin(`${movedAudit}\n// stray\n`, metaSource, auditSource);
    expect(stray.status).toBe(1);
    expect(stray.meta).toBe(metaSource);

    const staleMeta = replaceOnce(metaSource, liveCaseTuple, `["release case-id normalization", "${"0".repeat(64)}"]`);
    const stale = runRepin(movedAudit, staleMeta, auditSource);
    expect(stale.status).toBe(1);
    expect(stale.meta).toBe(staleMeta);

    const missingMeta = replaceOnce(metaSource, liveCaseTuple, "");
    const missing = runRepin(movedAudit, missingMeta, auditSource);
    expect(missing.status).toBe(1);
    expect(missing.meta).toBe(missingMeta);
  });
});
